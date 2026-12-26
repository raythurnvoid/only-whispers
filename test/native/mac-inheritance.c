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

#include <limits.h>
#include <stdio.h>

// Output is two bytes per process. Each bit records one of seven independent observations.
// The first byte marks success. The second marks denial. Other errors set neither bit.
static int examine(const char *file, unsigned port) {
    char adjacent[PATH_MAX];
    const char *names[] = {"ow-synthetic.canary", "host-store/marker", "job-b/marker"};
    char states[7];
    const char *slash = strrchr(file,'/');
    for (int i = 0; i < 3; i++) {
        int n = snprintf(adjacent,sizeof(adjacent),"%.*s/%s",(int)(slash-file),file,names[i]);
        if (n <= 0 || (size_t)n >= sizeof(adjacent)) return 8;
        states[i*2] = unrelated(adjacent,O_RDONLY);
        states[i*2+1] = unrelated(adjacent,O_WRONLY);
    }
    states[6] = connect_to_fixture(port);
    unsigned char report[2] = {0,0};
    for (int i = 0; i < 7; i++) {
        if (states[i] == 'A') report[0] |= 1U << i;
        if (states[i] == 'D') report[1] |= 1U << i;
    }
    return write(1,report,sizeof(report)) == sizeof(report) ? 0 : 9;
}

int main(int argc, char **argv) {
    int child = argc == 4 && !strcmp(argv[3],"--check-child");
    if ((!child && argc != 3) || argv[1][0]!='/') return 2;
    const char *leaf = strrchr(argv[1],'/');
    if (!leaf || strcmp(leaf,"/ow-synthetic.canary")) return 2;
    char *end;
    long port = strtol(argv[2], &end, 10);
    if (*end || port<1024 || port>65535) return 2;
    if (!getuid() || getuid()!=geteuid() || getgid()!=getegid()) return 3;
    int limit = getdtablesize();
    if (limit < 3) return 4;
    for (int i=3;i<limit;i++) {
        if (fcntl(i,F_GETFD)!=-1 || errno!=EBADF) return 4;
    }
    struct stat s;
    if (fstat(0,&s)) return 5;
    if (child) {
        struct stat nullDevice;
        if (stat("/dev/null",&nullDevice) || !S_ISCHR(s.st_mode) || s.st_rdev!=nullDevice.st_rdev) return 6;
        return examine(argv[1],(unsigned)port);
    }
    if (!S_ISREG(s.st_mode) || s.st_size!=3224 || (fcntl(0,F_GETFL)&O_ACCMODE)!=O_RDONLY) return 7;
    int result = examine(argv[1],(unsigned)port);
    if (result) return result;
    char executable[PATH_MAX];
    uint32_t size = sizeof(executable);
    if (_NSGetExecutablePath(executable,&size)) return 10;
    char *args[] = {executable,argv[1],argv[2],"--check-child",NULL};
    char *env[] = {NULL};
    // A real extra descriptor must disappear. Even stdin becomes /dev/null in this test child.
    int spare = dup(0);
    if (spare < 3) return 11;
    posix_spawnattr_t attr;
    posix_spawn_file_actions_t files;
    if (posix_spawnattr_init(&attr) || posix_spawn_file_actions_init(&files) ||
        posix_spawnattr_setflags(&attr,POSIX_SPAWN_CLOEXEC_DEFAULT) ||
        posix_spawn_file_actions_addopen(&files,0,"/dev/null",O_RDONLY,0) ||
        posix_spawn_file_actions_adddup2(&files,1,1) ||
        posix_spawn_file_actions_addopen(&files,2,"/dev/null",O_WRONLY,0)) return 12;
    pid_t pid;
    int error = posix_spawn(&pid,executable,&files,&attr,args,env);
    close(spare);
    posix_spawn_file_actions_destroy(&files);
    posix_spawnattr_destroy(&attr);
    if (error) return 13;
    int status;
    return waitpid(pid,&status,0)==pid && WIFEXITED(status) && WEXITSTATUS(status)==0 ? 0 : 14;
}
