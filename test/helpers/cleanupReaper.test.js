const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

test("Unix cleanup verifies the PID and the executable again before escalation", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-pid-"));
  const root = path.join(dir, "local-cleanup");
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  require.cache[require.resolve("electron")] = {
    exports: { app: { getPath: () => dir, isReady: () => false } },
  };
  const pidFile = require("../../src/helpers/sidecarPidFile");
  const { reapStaleSidecars } = require("../../src/helpers/sidecarReaper");
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  t.after(() => Object.defineProperty(process, "platform", platform));
  Object.defineProperty(process, "platform", { value: "linux" });
  const signals = [];
  // A Mac temp directory can use /var while the process path starts at /private/var.
  const realpath = fs.realpathSync;
  t.mock.method(fs, "realpathSync", (target, ...args) =>
    target === root ? path.join(dir, "canonical", "local-cleanup") : realpath(target, ...args)
  );
  const file = path.join(
    fs.realpathSync(root),
    "runtimes",
    "llama-b13146-bin-ubuntu-x64",
    "llama-server"
  );
  let executable = file,
    birth = "123",
    replaced = false;
  t.mock.method(pidFile, "processStart", () => birth);
  t.mock.method(pidFile, "readAll", () => [{ name: "local-cleanup", pid: 4321, start: "123" }]);
  t.mock.method(fs, "readlinkSync", () => executable);
  t.mock.method(process, "kill", (_pid, signal) => {
    if (signal) signals.push(signal);
    if (signal === "SIGTERM" && replaced) birth = "456";
    if (signals.includes("SIGKILL")) throw Object.assign(Error(), { code: "ESRCH" });
  });
  const reap = () => reapStaleSidecars({ sigtermGraceMs: 0, sigkillGraceMs: 0 });
  executable = path.join(dir, "other", "llama-server");
  await reap();
  assert.deepEqual(signals, [], "never signal a different llama-server");
  executable = file;
  birth = "456";
  await reap();
  assert.deepEqual(signals, [], "never signal a reused PID");
  birth = "123";
  replaced = true;
  await reap();
  assert.deepEqual(signals, ["SIGTERM"], "do not escalate after PID reuse");
  signals.length = 0;
  replaced = false;
  birth = "123";
  await reap();
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
});
