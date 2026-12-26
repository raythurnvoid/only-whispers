// Test-only executable for the synthetic XPC lab. Never include it in a shipped app.
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <mach-o/dyld.h>
#include <spawn.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

// Each check returns A for allowed, D for a permission denial, or ? for an invalid test.
static char result(int ok, int error) {
    return ok ? 'A' : (error == EACCES || error == EPERM) ? 'D' : '?';
}

static char unrelated(const char *file, int mode) {
    int fd = open(file, mode | O_NOFOLLOW | O_CLOEXEC);
    int error = errno;
    if (fd >= 0) close(fd);
    return result(fd >= 0, error);
}

static char connect_to_fixture(unsigned port) {
    struct sockaddr_in addr = {.sin_len = sizeof(addr), .sin_family = AF_INET,
        .sin_port = htons(port), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return result(0, errno);
    int connected = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
    int error = errno;
    close(fd);
    return result(connected == 0, error);
}

static char spawn_again(void) {
    char executable[4096];
    uint32_t size = sizeof(executable);
    if (_NSGetExecutablePath(executable, &size) != 0) return '?';
    pid_t pid;
    char *args[] = {executable, "--exit", NULL};
    char *env[] = {NULL};
    posix_spawnattr_t attr;
    if (posix_spawnattr_init(&attr)) return '?';
    if (posix_spawnattr_setflags(&attr, POSIX_SPAWN_CLOEXEC_DEFAULT)) return '?';
    int error = posix_spawn(&pid, executable, NULL, &attr, args, env);
    posix_spawnattr_destroy(&attr);
    if (error) return result(0, error);
    int status;
    return waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 17 ? 'A' : '?';
}

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "--exit")) return 17;
    if (argc != 3 || argv[1][0] != '/') return 2;
    const char *leaf = strrchr(argv[1], '/');
    if (!leaf || strcmp(leaf, "/ow-synthetic.canary")) return 2;
    char *end;
    long port = strtol(argv[2], &end, 10);
    if (*end || port < 1024 || port > 65535) return 2;
    // The control and isolated process get the very same read-only, seekable AU file.
    struct stat s;
    char magic[4];
    int flags = fcntl(0, F_GETFL);
    if (flags < 0 || (flags & O_ACCMODE) != O_RDONLY || fstat(0, &s) || !S_ISREG(s.st_mode) ||
        s.st_size != 3224 || pread(0, magic, 4, 0) != 4 || memcmp(magic, ".snd", 4)) return 3;
    for (int i = 3; i < getdtablesize(); i++) {
        if (fcntl(i, F_GETFD) != -1 || errno != EBADF) return 4;
    }
    char outcome[4];
    outcome[0] = unrelated(argv[1], O_RDONLY);
    outcome[1] = unrelated(argv[1], O_WRONLY);
    outcome[2] = connect_to_fixture((unsigned)port);
    outcome[3] = spawn_again();
    return write(1, outcome, sizeof(outcome)) == sizeof(outcome) ? 0 : 5;
}
