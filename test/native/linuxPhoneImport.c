/* A static stand-in for FFmpeg. Use only with linuxPhoneImport.js. */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <pthread.h>
#include <signal.h>
#include <stddef.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

/* Make one required setup call fail before the launcher can run the probe. */
static int block_setup(char **argv) {
    unsigned int call = !strcmp(argv[1], "landlock") ? SYS_landlock_create_ruleset : SYS_seccomp;
    struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, call, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog program = { .len = sizeof(filter) / sizeof(filter[0]), .filter = filter };
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0 ||
        syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &program) < 0) return 10;
    execv(argv[2], &argv[2]);
    return 11;
}

static void *worker(void *arg) {
    if (*(char *)arg == 'H') {
        pid_t pid = getpid();
        if (write(1, &pid, sizeof(pid)) != sizeof(pid)) _exit(12);
        for (;;) sleep(1);
    }
    return arg;
}

int main(int argc, char **argv) {
    if (argc == 4) return block_setup(argv);
    if (argc == 2 && !strcmp(argv[1], "target")) return 0;
    int control = argc == 2 && !strcmp(argv[1], "control");
    if (!control && (strcmp(argv[0], "ffmpeg") || environ[0])) return 13;

    /* The fixture stores the port, a second executable path and a final marker. */
    struct sockaddr_in loop = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    char target[PATH_MAX], mode;
    off_t end = lseek(0, -1, SEEK_END);
    if (end < 4 || end > PATH_MAX || read(0, &mode, 1) != 1 || lseek(0, 0, SEEK_SET) != 0 ||
        read(0, &loop.sin_port, 2) != 2 || read(0, target, end - 2) != end - 2 ||
        target[end - 3] != 0 || target[0] != '/' || !loop.sin_port) return 14;
    if ((fcntl(0, F_GETFL) & O_ACCMODE) != O_RDONLY ||
        write(0, "x", 1) != -1 || errno != EBADF) return 15;
    if (control) {
        if (fcntl(3, F_GETFD) < 0) return 16;
    } else {
        if (fcntl(3, F_GETFD) != -1 || errno != EBADF) return 17;
        if (write(2, "private", 7) != -1) return 18;
        if (syscall(SYS_clone3, NULL, 0) != -1 || errno != ENOSYS) return 19;
    }

    pthread_t thread;
    void *result;
    if (pthread_create(&thread, NULL, worker, &mode) ||
        pthread_join(thread, &result) || result != &mode) return 20;

    int other = open("other", O_RDONLY);
    if (control) {
        char ch;
        if (other < 0 || read(other, &ch, 1) != 1 || ch != 'A') return 21;
        close(other);
    } else if (other != -1 || errno != EPERM) return 22;
    other = open("other", O_WRONLY);
    if (control) {
        if (other < 0 || write(other, "B", 1) != 1) return 23;
        close(other);
    } else if (other != -1 || errno != EPERM) return 24;

    int sock = socket(AF_INET, SOCK_STREAM, 0);
    if (control) {
        if (sock < 0 || connect(sock, (struct sockaddr *)&loop, sizeof(loop)) < 0) return 25;
        close(sock);
    } else if (sock != -1 || errno != EPERM) return 26;

    pid_t child = fork();
    if (child == 0) _exit(0);
    if (control) {
        int status;
        if (child < 0 || waitpid(child, &status, 0) != child || status != 0) return 27;
    } else if (child != -1 || errno != EPERM) return 28;

    /* This call matches the launcher's seccomp rule. Landlock must still stop it. */
    char *const args[] = {target, "target", NULL};
    syscall(SYS_execveat, 3, target, args, environ, AT_EMPTY_PATH);
    if (control || errno != EACCES) return 29;
    return write(1, "OK", 2) == 2 ? 0 : 30;
}
