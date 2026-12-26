// Compile as two separate test programs. The actual decoder receives no fixture arguments.
#import <Foundation/Foundation.h>
#include <fcntl.h>
#include <spawn.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
#include <xpc/xpc.h>

#define HOST_ID "org.example.owfixture"
#define SERVICE_ID HOST_ID ".Decode"

#ifdef SERVICE
static bool decode(xpc_object_t request, int input, int output) {
    struct stat source, pipeInfo;
    if (input < 0 || output < 0 || fstat(input, &source) || !S_ISREG(source.st_mode) ||
        source.st_size != 3224 || (fcntl(input,F_GETFL) & O_ACCMODE) != O_RDONLY ||
        lseek(input, 0, SEEK_CUR) != 0 || fstat(output, &pipeInfo) || !S_ISFIFO(pipeInfo.st_mode) ||
        (fcntl(output, F_GETFL) & O_ACCMODE) != O_WRONLY) return false;

    bool test = xpc_dictionary_get_bool(request, "probe");
    NSString *leaf = test ? @"Fixture" : @"ffmpeg";
    NSString *exe = [NSBundle.mainBundle.executablePath.stringByDeletingLastPathComponent
                          stringByAppendingPathComponent:leaf];
    char *program = (char *)exe.fileSystemRepresentation;
    char *file = (char *)xpc_dictionary_get_string(request, "canary");
    char *port = (char *)xpc_dictionary_get_string(request, "port");
    if (test && (!file || !port)) return false;
    char *probe[] = {program, file, port, NULL};
    char *args[] = {program, "-hide_banner", "-nostdin", "-nostats", "-loglevel", "quiet",
        "-threads", "1", "-filter_threads", "1", "-xerror", "-abort_on", "empty_output",
        "-protocol_whitelist", "fd", "-format_whitelist",
        "aac,ac3,aiff,amr,amrnb,amrwb,ape,asf,au,avi,caf,flac,matroska,webm,"
        "mov,mp4,m4a,3gp,3g2,mj2,mp3,mpeg,mpegts,ogg,wav,wv",
        "-i", "fd:", "-map", "0:a:0", "-vn", "-sn", "-dn", "-map_metadata", "-1",
        "-map_metadata:s:a", "-1", "-map_chapters", "-1", "-threads", "1",
        "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16be", "-f", "s16be", "pipe:1", NULL};
    char *env[] = {NULL};
    posix_spawnattr_t attr;
    posix_spawn_file_actions_t files;
    if (posix_spawnattr_init(&attr)) return false;
    if (posix_spawn_file_actions_init(&files)) {
        posix_spawnattr_destroy(&attr);
        return false;
    }
    pid_t pid;
    bool started = !posix_spawnattr_setflags(&attr, POSIX_SPAWN_CLOEXEC_DEFAULT) &&
        !posix_spawn_file_actions_adddup2(&files, input, 0) &&
        !posix_spawn_file_actions_adddup2(&files, output, 1) &&
        !posix_spawn_file_actions_addopen(&files, 2, "/dev/null", O_WRONLY, 0) &&
        !posix_spawn(&pid, program, &files, &attr, test ? probe : args, env);
    posix_spawn_file_actions_destroy(&files);
    posix_spawnattr_destroy(&attr);
    int status;
    return started && waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0;
}

int main(void) {
    xpc_main(^(xpc_connection_t peer) {
        if (xpc_connection_set_peer_team_identity_requirement(peer, HOST_ID)) {
            xpc_connection_cancel(peer);
            return;
        }
        xpc_connection_set_event_handler(peer, ^(xpc_object_t event) {
            if (xpc_get_type(event) != XPC_TYPE_DICTIONARY) return;
            @autoreleasepool {
                xpc_object_t response = xpc_dictionary_create_reply(event);
                if (!response) return;
                int in = xpc_dictionary_dup_fd(event, "in");
                int out = xpc_dictionary_dup_fd(event, "out");
                bool ok = decode(event, in, out);
                if (in >= 0) close(in);
                if (out >= 0) close(out);
                xpc_dictionary_set_bool(response, "ok", ok);
                xpc_connection_send_message(peer, response);
            }
        });
        xpc_connection_resume(peer);
    });
}
#else
int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc != 1 && argc != 3) return 2;
        // libuv's socket pair is not an output-only handle. Make an anonymous pipe here.
        int pipefd[2];
        if (pipe(pipefd)) return 3;
        xpc_connection_t conn = xpc_connection_create(SERVICE_ID, NULL);
        if (!conn || xpc_connection_set_peer_team_identity_requirement(conn, SERVICE_ID)) return 4;
        xpc_connection_set_event_handler(conn, ^(xpc_object_t event) { (void)event; });
        xpc_connection_resume(conn);
        xpc_object_t q = xpc_dictionary_create(NULL, NULL, 0);
        xpc_dictionary_set_fd(q, "in", 0);
        xpc_dictionary_set_fd(q, "out", pipefd[1]);
        xpc_dictionary_set_bool(q, "probe", argc == 3);
        if (argc == 3) {
            xpc_dictionary_set_string(q, "canary", argv[1]);
            xpc_dictionary_set_string(q, "port", argv[2]);
        }
        close(pipefd[1]);
        // Only this tiny fixture fits in the pipe before the reply.
        xpc_object_t answer = xpc_connection_send_message_with_reply_sync(conn, q);
        xpc_connection_cancel(conn);
        if (xpc_get_type(answer) != XPC_TYPE_DICTIONARY || !xpc_dictionary_get_bool(answer, "ok")) return 5;
        char data[3201];
        ssize_t size = read(pipefd[0], data, sizeof(data));
        close(pipefd[0]);
        if (size != (argc == 3 ? 4 : 3200)) return 6;
        return write(1, data, size) == size ? 0 : 7;
    }
}
#endif
