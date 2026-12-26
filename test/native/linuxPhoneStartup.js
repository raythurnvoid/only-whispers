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
  } finally {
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
