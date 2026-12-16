const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "../..");

// Builds linux-text-monitor against test/native/fakeAtspi.c, a fake AT-SPI
// desktop. Returns the binary path, or null once the test is skipped.
function buildMonitor(t) {
  if (process.platform !== "linux") {
    t.skip("Linux only");
    return null;
  }
  const cflags = spawnSync("pkg-config", ["--cflags", "atspi-2"], { encoding: "utf8" });
  const libs = spawnSync("pkg-config", ["--libs", "gobject-2.0"], { encoding: "utf8" });
  if (cflags.status !== 0 || libs.status !== 0) {
    t.skip("pkg-config or the AT-SPI development files are missing");
    return null;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "only-whispers-text-monitor-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const binary = path.join(directory, "linux-text-monitor");
  const compiled = spawnSync(
    "gcc",
    [
      path.join(ROOT, "resources/linux-text-monitor.c"),
      path.join(ROOT, "test/native/fakeAtspi.c"),
      "-o",
      binary,
      ...cflags.stdout.trim().split(/\s+/),
      ...libs.stdout.trim().split(/\s+/),
    ],
    { encoding: "utf8", timeout: 30_000 }
  );
  if (compiled.error?.code === "ENOENT") {
    t.skip("gcc is not installed");
    return null;
  }
  assert.equal(compiled.status, 0, compiled.stderr);
  return binary;
}

// The fake desktop lists apps as "pid:active:field".
function probe(binary, desktop) {
  const run = spawnSync(
    binary,
    ["--probe-editable", "42", "--allow-selection", "--field-context", "10", "5"],
    { encoding: "utf8", timeout: 5000, env: { ...process.env, FAKE_ATSPI: desktop } }
  );
  return run.stdout.split("\n").find((line) => line.startsWith("PID "));
}

// The field read reports the app that owns the active window, so the caller
// can tell when focus left the app it captured at record start.
test("linux-text-monitor reports the active app's pid with the field context", (t) => {
  const binary = buildMonitor(t);
  if (!binary) return;
  assert.equal(probe(binary, "42:1:1"), "PID 42");
  assert.equal(probe(binary, "77:0:0,42:1:1"), "PID 42");
  // Two apps with an active window: no single owner, so no pid to trust.
  assert.equal(probe(binary, "42:1:1,77:1:0"), "PID -1");
});
