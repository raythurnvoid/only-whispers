/*
 * linux-phone-import /absolute/path/to/ffmpeg
 * The parent verifies both binaries and opens one private input file.
 * Run the static decoder in this process so cancellation kills all its threads.
 */
#define _GNU_SOURCE
#include <elf.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <unistd.h>

#if !defined(__x86_64__) || defined(__ILP32__)
#error "The phone decoder filter requires Linux x86-64"
#endif

static int output_pipe(int fd) {
    struct stat st;
    if (fstat(fd, &st) < 0) return 0;
    if (S_ISFIFO(st.st_mode)) return (fcntl(fd, F_GETFL) & O_ACCMODE) == O_WRONLY;

    /* Node uses an unnamed Unix socket pair for a child pipe. */
    struct sockaddr_un peer;
    socklen_t len = sizeof(peer);
    return S_ISSOCK(st.st_mode) && getpeername(fd, (struct sockaddr *)&peer, &len) == 0 &&
           peer.sun_family == AF_UNIX && len == offsetof(struct sockaddr_un, sun_path);
}

static int static_decoder(int fd, const struct stat *input) {
    struct stat st;
    Elf64_Ehdr elf;
    if (fstat(fd, &st) < 0 || !S_ISREG(st.st_mode) || (st.st_mode & (S_ISUID | S_ISGID)) ||
        (st.st_dev == input->st_dev && st.st_ino == input->st_ino) ||
        pread(fd, &elf, sizeof(elf), 0) != sizeof(elf) ||
        memcmp(elf.e_ident, ELFMAG, SELFMAG) || elf.e_ident[EI_CLASS] != ELFCLASS64 ||
        elf.e_ident[EI_DATA] != ELFDATA2LSB || elf.e_machine != EM_X86_64 ||
        (elf.e_type != ET_EXEC && elf.e_type != ET_DYN) ||
        elf.e_phentsize != sizeof(Elf64_Phdr) || !elf.e_phnum ||
        elf.e_phoff > (Elf64_Off)st.st_size ||
        elf.e_phnum * sizeof(Elf64_Phdr) > (Elf64_Off)st.st_size - elf.e_phoff) return 0;

    /* Never grant a loader, library directory or cache access to make it start. */
    for (int i = 0; i < elf.e_phnum; i++) {
        Elf64_Phdr ph;
        if (pread(fd, &ph, sizeof(ph), elf.e_phoff + i * sizeof(ph)) != sizeof(ph) ||
            ph.p_type == PT_INTERP) return 0;
    }
    return 1;
}

static int restrict_files(int decoder) {
    /* Landlock ABI 1. Seccomp also blocks opens, truncation and all path edits. */
    const struct landlock_ruleset_attr rules = {
        .handled_access_fs = LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE |
                             LANDLOCK_ACCESS_FS_READ_DIR | LANDLOCK_ACCESS_FS_WRITE_FILE |
                             LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE |
                             LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_DIR |
                             LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_SOCK |
                             LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_BLOCK |
                             LANDLOCK_ACCESS_FS_MAKE_SYM,
    };
    const struct landlock_path_beneath_attr executable = {
        .allowed_access = LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE,
        .parent_fd = decoder,
    };
    int fd = syscall(SYS_landlock_create_ruleset, &rules, sizeof(rules), 0);
    return fd >= 0 && syscall(SYS_landlock_add_rule, fd, LANDLOCK_RULE_PATH_BENEATH,
                              &executable, 0) == 0 &&
           syscall(SYS_landlock_restrict_self, fd, 0) == 0 && close(fd) == 0;
}

#define LOAD_AT(offset) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offset)
#define LOAD(field) LOAD_AT(offsetof(struct seccomp_data, field))
#define LOAD_HIGH(arg) LOAD_AT(offsetof(struct seccomp_data, args[arg]) + 4)
#define MATCH(value, yes, no) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, value, yes, no)
#define RETURN(value) BPF_STMT(BPF_RET | BPF_K, value)
#define ALLOW(name) MATCH(SYS_##name, 0, 1), RETURN(SECCOMP_RET_ALLOW)
#define DENY RETURN(SECCOMP_RET_ERRNO | EPERM)

static int restrict_calls(void) {
    const unsigned int thread = CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND |
                                CLONE_THREAD | CLONE_SYSVSEM | CLONE_SETTLS |
                                CLONE_PARENT_SETTID | CLONE_CHILD_CLEARTID;
    struct sock_filter filter[] = {
        LOAD(arch), MATCH(AUDIT_ARCH_X86_64, 1, 0), RETURN(SECCOMP_RET_KILL_PROCESS),
        LOAD(nr),
        ALLOW(read), ALLOW(write), ALLOW(close), ALLOW(fstat), ALLOW(lseek),
        ALLOW(brk), ALLOW(mmap), ALLOW(munmap), ALLOW(mprotect), ALLOW(mremap), ALLOW(madvise),
        ALLOW(arch_prctl), ALLOW(set_tid_address), ALLOW(set_robust_list), ALLOW(rseq),
        ALLOW(rt_sigaction), ALLOW(rt_sigprocmask), ALLOW(rt_sigreturn), ALLOW(sigaltstack),
        ALLOW(futex), ALLOW(sched_yield), ALLOW(getpid), ALLOW(gettid), ALLOW(getrandom),
        ALLOW(clock_gettime), ALLOW(gettimeofday), ALLOW(clock_nanosleep), ALLOW(nanosleep),
        ALLOW(exit), ALLOW(exit_group),

        /* FFmpeg duplicates the input and output for fd: and pipe:1. */
        MATCH(SYS_fcntl, 0, 7),
            LOAD(args[1]),
            MATCH(F_DUPFD_CLOEXEC, 4, 0), MATCH(F_GETFD, 3, 0),
            MATCH(F_SETFD, 2, 0), MATCH(F_GETFL, 1, 0), DENY, RETURN(SECCOMP_RET_ALLOW),
        MATCH(SYS_sched_getaffinity, 0, 4),
            LOAD(args[0]), MATCH(0, 1, 0), DENY, RETURN(SECCOMP_RET_ALLOW),
        MATCH(SYS_prlimit64, 0, 10),
            LOAD(args[0]), MATCH(0, 1, 0), DENY,
            LOAD_HIGH(2), MATCH(0, 1, 0), DENY,
            LOAD(args[2]), MATCH(0, 1, 0), DENY, RETURN(SECCOMP_RET_ALLOW),

        /* clone3 hides flags behind a pointer. Ask glibc to use clone instead. */
        MATCH(SYS_clone3, 0, 1), RETURN(SECCOMP_RET_ERRNO | ENOSYS),
        MATCH(SYS_clone, 0, 7),
            LOAD_HIGH(0), MATCH(0, 1, 0), DENY,
            LOAD(args[0]), MATCH(thread, 1, 0), DENY, RETURN(SECCOMP_RET_ALLOW),

        /* Landlock checks the inode even if execveat is given an absolute path. */
        MATCH(SYS_execveat, 0, 7),
            LOAD(args[0]), MATCH(3, 1, 0), DENY,
            LOAD(args[4]), MATCH(AT_EMPTY_PATH, 1, 0), DENY, RETURN(SECCOMP_RET_ALLOW),
        DENY,
    };
    struct sock_fprog program = { .len = sizeof(filter) / sizeof(filter[0]), .filter = filter };
    return syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &program) == 0;
}

int main(int argc, char **argv) {
    const pid_t parent = getppid();
    const struct rlimit no_core = {0, 0};
    struct stat input;
    if (argc != 2 || argv[0][0] != '/' || argv[1][0] != '/' || geteuid() == 0 ||
        getuid() != geteuid() || getgid() != getegid() ||
        parent <= 1 || prctl(PR_SET_PDEATHSIG, SIGKILL) < 0 || getppid() != parent ||
        prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0 || setrlimit(RLIMIT_CORE, &no_core) < 0 ||
        syscall(SYS_close_range, 3u, UINT_MAX, 0) < 0 ||
        fstat(0, &input) < 0 || !S_ISREG(input.st_mode) ||
        (fcntl(0, F_GETFL) & O_ACCMODE) != O_RDONLY || lseek(0, 0, SEEK_CUR) != 0 ||
        !output_pipe(1) || !output_pipe(2)) return 125;

    /* Keep fd 2 occupied but read-only. Decoder errors cannot reach either pipe. */
    if (dup2(0, 2) != 2) return 125;
    int decoder = open(argv[1], O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (decoder != 3 || !static_decoder(decoder, &input) ||
        !restrict_files(decoder) || !restrict_calls()) return 125;

    char *const args[] = {
        "ffmpeg", "-hide_banner", "-nostdin", "-nostats", "-loglevel", "quiet",
        "-threads", "1", "-filter_threads", "1", "-xerror", "-abort_on", "empty_output",
        "-protocol_whitelist", "fd", "-format_whitelist",
        "aac,ac3,aiff,amr,amrnb,amrwb,ape,asf,au,avi,caf,flac,matroska,webm,"
        "mov,mp4,m4a,3gp,3g2,mj2,mp3,mpeg,mpegts,ogg,wav,wv",
        "-i", "fd:", "-map", "0:a:0", "-vn", "-sn", "-dn", "-map_metadata", "-1",
        "-map_metadata:s:a", "-1", "-map_chapters", "-1", "-threads", "1",
        "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16be", "-f", "s16be", "pipe:1", NULL,
    };
    char *const env[] = {NULL};
    syscall(SYS_execveat, decoder, "", args, env, AT_EMPTY_PATH);
    return 125;
}
