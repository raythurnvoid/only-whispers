// CI only. Build the same launcher with a single fixed startup request.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");

function main() {
  if (process.argv.length !== 2 || process.platform !== "linux" || process.arch !== "x64" || !process.getuid()) {
    throw Error();
  }
  const ffmpeg = fs.realpathSync("node_modules/ffmpeg-static/ffmpeg");
  const source = fs.readFileSync("resources/linux-phone-import.c", "utf8");
  const hash = (text) => createHash("sha256").update(text).digest("hex");
  if (hash(source) !== "f6910fde85cc33e6d8f2288c3e4652ba3a43a3ade23b93b87e235cbbe3b18124") throw Error();
  const start = source.indexOf("    char *const args[] = {");
  const end = source.indexOf("    char *const env[] = {NULL};");
  const startup = source.slice(0, start) +
    '    char *const args[] = {"ffmpeg", "-version", NULL};\n' + source.slice(end);
  if (hash(startup) !== "bee22ba97304c886742238af637d02535573fb41a1fddfa242c8bfbbf08dc156") throw Error();

  // The job has checked the exact FFmpeg hash. Never print a matching line.
  const check = spawnSync("/usr/bin/grep", ["-aFq", "FATAL: cannot determine kernel version", ffmpeg], {
    env: { LC_ALL: "C" }, stdio: "ignore", timeout: 5000, killSignal: "SIGKILL",
  });
  if (check.status === 0 || check.status === 1) {
    console.log("Kernel check string present", check.status === 0);
  } else {
    console.log("Kernel check string inconclusive");
    process.exitCode = 1;
  }

  const cwd = fs.mkdtempSync(path.join(fs.realpathSync(process.env.RUNNER_TEMP), "startup-"));
  const file = path.join(cwd, "empty");
  const helper = path.join(cwd, "startup");

  // Add only denials to the direct -version control. No media or external arguments.
  const control = path.join(cwd, "control");
  const sourceControl = `
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

int main(int argc, char **argv) {
    (void)argv;
    if (argc != 1 || fcntl(3, F_SETFD, FD_CLOEXEC) < 0) return 125;
    struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#if BLOCK_UNAME
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_uname, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#if BLOCK_OPENAT
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_openat, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog program = {sizeof(filter) / sizeof(filter[0]), filter};
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) ||
        prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program, 0, 0)) return 125;
    char *const args[] = {"ffmpeg", "-version", NULL};
    char *const env[] = {NULL};
    execveat(3, "", args, env, AT_EMPTY_PATH);
    return 126;
}
`;
  function compare(name, uname, openat) {
    const build = spawnSync("cc", [
      "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror",
      "-DBLOCK_UNAME=" + uname, "-DBLOCK_OPENAT=" + openat, "-x", "c", "-", "-o", control,
    ], { input: sourceControl, stdio: ["pipe", "ignore", "ignore"], cwd, timeout: 10000 });
    if (build.status !== 0) throw Error();
    const fd = fs.openSync(file, "r");
    const binary = fs.openSync(ffmpeg, "r");
    try {
      const result = spawnSync(control, [], {
        cwd, env: {}, stdio: [fd, "pipe", fd, binary],
        timeout: 5000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
      });
      const nonempty = Boolean(result.stdout?.length);
      const pass = !result.error && result.status === 0 && nonempty;
      console.log("Control", name, "pass", pass, "signal", result.signal, "nonempty", nonempty);
      if (!pass) process.exitCode = 1;
    } finally {
      fs.closeSync(binary);
      fs.closeSync(fd);
    }
  }

  function version(direct) {
    const fd = fs.openSync(file, "r");
    try {
      const result = spawnSync(direct ? ffmpeg : helper, direct ? ["-version"] : [ffmpeg], {
        argv0: direct ? "ffmpeg" : helper,
        cwd, env: {}, stdio: [fd, "pipe", direct ? fd : "pipe"],
        timeout: 5000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
      });
      const nonempty = Boolean(result.stdout?.length);
      console.log("Startup", direct ? "direct" : "protected", "exit", result.status,
        "signal", result.signal, "nonempty", nonempty, "error", Boolean(result.error));
      if (result.error || result.signal || result.status !== 0 || !nonempty || result.stderr?.length) {
        process.exitCode = 1;
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  try {
    fs.closeSync(fs.openSync(file, "wx", 0o600));
    const build = spawnSync("cc", [
      "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-x", "c", "-", "-o", helper,
    ], { input: startup, stdio: ["pipe", "ignore", "ignore"], cwd, timeout: 30000 });
    if (build.status !== 0) throw Error();
    console.log("Fixed startup build passed");
    version(true);
    version(false);
    compare("wrapper", 0, 0);
    compare("deny-uname", 1, 0);
    compare("deny-openat", 0, 1);
    compare("deny-both", 1, 1);
  } finally {
    fs.rmSync(control, { force: true });
    fs.rmSync(helper, { force: true });
    fs.rmSync(file, { force: true });
    fs.rmdirSync(cwd);
  }
}

try {
  main();
} catch {
  console.log("Startup comparison incomplete");
  process.exitCode = 1;
}
