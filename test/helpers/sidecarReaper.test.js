const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

let userDataDir;
const electronPath = require.resolve("electron");
require.cache[electronPath] = {
  exports: {
    app: {
      getPath: () => userDataDir,
      isReady: () => false,
    },
  },
};

const sidecarPidFile = require("../../src/helpers/sidecarPidFile");
const { reapStaleSidecars, waitForExit } = require("../../src/helpers/sidecarReaper");

// Short graces keep the escalation path fast; the poll interval is 200ms so
// anything comfortably above that works.
// Starting PowerShell can take over four seconds during a full Windows test run.
const GRACES = { sigtermGraceMs: 1000, sigkillGraceMs: 1000, ownershipTimeoutMs: 12000 };

// The reaper matches processes by command line, which tasklist on Windows
// reports as the bare image name — these process-identity tests are POSIX-only.
const posixOnly = { skip: process.platform === "win32" };

function createUserDataDir(t) {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "only-whispers-sidecar-reaper-"));
  const dir = userDataDir;
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The script filename must contain "llama-server" so processCommand() matches the
// expected binary fragment for the llama sidecar.
function spawnFakeSidecar(t, { scriptName, ignoreSigterm }) {
  const handler = ignoreSigterm ? 'process.on("SIGTERM", () => {});' : "";
  const scriptPath = path.join(userDataDir, scriptName);
  fs.writeFileSync(scriptPath, `${handler}console.log("ready");setInterval(() => {}, 1000);`);
  const child = spawn(process.execPath, [scriptPath], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => {
    try {
      process.kill(child.pid, "SIGKILL");
    } catch {
      // Already dead.
    }
  });
  return new Promise((resolve) => {
    child.stdout.once("data", () => resolve(child));
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDead(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (isAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !isAlive(pid);
}

test("kills a responsive stale sidecar and clears its entry", posixOnly, async (t) => {
  createUserDataDir(t);
  const child = await spawnFakeSidecar(t, {
    scriptName: "llama-server-fake.js",
    ignoreSigterm: false,
  });
  sidecarPidFile.write("llama", child.pid);

  await reapStaleSidecars(GRACES);

  assert.equal(await waitUntilDead(child.pid), true);
  assert.deepEqual(sidecarPidFile.readAll(), []);
});

test("escalates to SIGKILL when a stale sidecar ignores SIGTERM", posixOnly, async (t) => {
  createUserDataDir(t);
  const child = await spawnFakeSidecar(t, {
    scriptName: "llama-server-stuck.js",
    ignoreSigterm: true,
  });
  sidecarPidFile.write("llama", child.pid);

  await reapStaleSidecars(GRACES);

  assert.equal(await waitUntilDead(child.pid), true);
  assert.deepEqual(sidecarPidFile.readAll(), []);
});

test("does not kill a reused PID that is no longer the sidecar binary", posixOnly, async (t) => {
  createUserDataDir(t);
  const child = await spawnFakeSidecar(t, { scriptName: "other-app.js", ignoreSigterm: false });
  sidecarPidFile.write("llama", child.pid);

  await reapStaleSidecars(GRACES);

  assert.equal(isAlive(child.pid), true);
  assert.deepEqual(sidecarPidFile.readAll(), []);
});

test("waitForExit distinguishes a live process from a dead one", async (t) => {
  createUserDataDir(t);
  const child = await spawnFakeSidecar(t, {
    scriptName: "llama-server-wait.js",
    ignoreSigterm: false,
  });

  assert.equal(await waitForExit(child.pid, 400), false);

  process.kill(child.pid, "SIGKILL");
  assert.equal(await waitForExit(child.pid, 2000), true);
});

test("clears entries for processes that already exited", async (t) => {
  createUserDataDir(t);
  const child = await spawnFakeSidecar(t, {
    scriptName: "llama-server-gone.js",
    ignoreSigterm: false,
  });
  sidecarPidFile.write("llama", child.pid);
  process.kill(child.pid, "SIGKILL");
  assert.equal(await waitUntilDead(child.pid), true);

  await reapStaleSidecars(GRACES);

  assert.deepEqual(sidecarPidFile.readAll(), []);
});

// Local cleanup runs llama-server.exe from userData/local-cleanup. Another copy
// of llama-server (another app, or a reused PID) must never be stopped.
const windowsOnly = { skip: process.platform !== "win32" };

async function spawnFakeLlamaServer(t, folder, name = "llama-server.exe") {
  const dir = path.join(userDataDir, folder);
  fs.mkdirSync(dir, { recursive: true });
  const executable = path.join(dir, name);
  try {
    fs.linkSync(process.execPath, executable);
  } catch {
    fs.copyFileSync(process.execPath, executable);
  }
  const script = path.join(userDataDir, "sidecar.js");
  fs.writeFileSync(script, 'console.log("ready");setInterval(() => {}, 1000);');
  const child = spawn(executable, [script], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => {
    try {
      process.kill(child.pid, "SIGKILL");
    } catch {
      // Already dead.
    }
  });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  return child;
}

test("stops a local-cleanup runner only from its own folder", windowsOnly, async (t) => {
  createUserDataDir(t);
  const other = await spawnFakeLlamaServer(t, path.join("other-app", "bin"));
  sidecarPidFile.write("local-cleanup", other.pid);
  await reapStaleSidecars(GRACES);
  assert.equal(isAlive(other.pid), true, "another app's llama-server keeps running");
  assert.deepEqual(sidecarPidFile.readAll(), []);

  const own = await spawnFakeLlamaServer(t, path.join("local-cleanup", "b13146-test"));
  sidecarPidFile.write("local-cleanup", own.pid);
  await reapStaleSidecars({ ...GRACES, ownershipTimeoutMs: 1 });
  assert.equal(isAlive(own.pid), true, "a timed-out lookup cannot prove ownership");
  assert.deepEqual(
    sidecarPidFile.readAll(),
    [{ name: "local-cleanup", pid: own.pid }],
    "retry after a timeout"
  );

  await reapStaleSidecars(GRACES);
  assert.equal(await waitUntilDead(own.pid), true, "the stale runner is stopped");
  assert.deepEqual(sidecarPidFile.readAll(), []);
});

test("stops a Kiita that hung when the app ended", windowsOnly, async (t) => {
  createUserDataDir(t);
  const folder = path.join("local-cleanup", "b13146-test");
  const kiita = await spawnFakeLlamaServer(t, folder, "kiita.exe");
  sidecarPidFile.write("cuda-speech", kiita.pid);
  await reapStaleSidecars(GRACES);
  assert.equal(await waitUntilDead(kiita.pid), true);
  assert.deepEqual(sidecarPidFile.readAll(), []);
});

test("never stops a local-cleanup entry where ownership can't be checked", posixOnly, async (t) => {
  createUserDataDir(t);
  const child = await spawnFakeSidecar(t, {
    scriptName: "llama-server-local.js",
    ignoreSigterm: false,
  });
  sidecarPidFile.write("local-cleanup", child.pid);
  await reapStaleSidecars(GRACES);
  assert.equal(isAlive(child.pid), true);
  assert.deepEqual(sidecarPidFile.readAll(), []);
});
