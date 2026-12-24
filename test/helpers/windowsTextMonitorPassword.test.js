const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

// The watch after a paste starts on the field that has the focus then, which
// can be a password field the user just moved to.
test("windows-text-monitor never watches a password field", (t) => {
  if (process.platform !== "win32") return t.skip("Windows only");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "only-whispers-text-monitor-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const source = path.join(__dirname, "../native/windowsPasswordField.c");
  const binary = path.join(directory, "field.exe");
  const compiled = spawnSync(
    "cl",
    ["/nologo", source, `/Fe:${binary}`, "ole32.lib", "oleaut32.lib"],
    { cwd: directory, encoding: "utf8", timeout: 60_000 }
  );
  if (compiled.error?.code === "ENOENT") return t.skip("the Visual Studio compiler is missing");
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);

  const watch = (...args) =>
    spawnSync(binary, args, { encoding: "utf8", input: "", timeout: 10_000 });
  assert.equal(watch().stdout.trim(), "INITIAL_VALUE:made-up words");
  assert.equal(watch("password").stdout.trim(), "NO_VALUE");
});
