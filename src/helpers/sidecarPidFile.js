const fs = require("fs");
const path = require("path");
const { app } = require("electron");

const SUBDIR = "sidecar-pids";

// A PID can be reused before the next launch.
function processStart(pid) {
  try {
    if (process.platform === "linux") {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    }
    return require("child_process")
      .execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
        encoding: "utf8",
        timeout: 1000,
      })
      .trim();
  } catch {
    return "";
  }
}

function pidDir() {
  return path.join(app.getPath("userData"), SUBDIR);
}

function pidPath(name) {
  return path.join(pidDir(), `${name}.pid`);
}

function write(name, pid) {
  if (!Number.isInteger(pid)) return;
  try {
    fs.mkdirSync(pidDir(), { recursive: true });
    const start = name === "local-cleanup" && process.platform !== "win32" ? processStart(pid) : "";
    fs.writeFileSync(pidPath(name), start ? pid + "\n" + start : String(pid), "utf-8");
  } catch {
    // Best-effort; the registry is the primary shutdown path.
  }
}

function clear(name) {
  try {
    fs.unlinkSync(pidPath(name));
  } catch {
    // Already gone.
  }
}

function readAll() {
  const dir = pidDir();
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }

  const entries = [];
  for (const file of files) {
    if (!file.endsWith(".pid")) continue;
    try {
      const name = path.basename(file, ".pid");
      const raw = fs.readFileSync(path.join(dir, file), "utf-8").trim();
      const [id, start] = raw.split("\n");
      const pid = Number(id);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      entries.push(start ? { name, pid, start } : { name, pid });
    } catch {
      // Best-effort recovery metadata; skip entries that vanished or cannot be read.
    }
  }
  return entries;
}

module.exports = { write, clear, readAll, processStart };
