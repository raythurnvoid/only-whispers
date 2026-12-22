const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { verifyAppPlugin } = require("../../scripts/afterPack");

test("a build without a file of the T3 Code plugin stops", (t) => {
  const unpacked = fs.mkdtempSync(path.join(os.tmpdir(), "afterpack-plugin-"));
  t.after(() => fs.rmSync(unpacked, { recursive: true, force: true }));
  const from = path.join(__dirname, "../../examples/plugins/t3code");
  const to = path.join(unpacked, "examples/plugins/t3code");
  fs.cpSync(from, to, { recursive: true });
  assert.doesNotThrow(() => verifyAppPlugin(unpacked));
  for (const file of ["only-whispers-plugin.json", "plugin.mjs", "page.html"]) {
    fs.renameSync(path.join(to, file), path.join(to, "away"));
    assert.throws(() => verifyAppPlugin(unpacked), new RegExp(`missing ${file}`));
    fs.renameSync(path.join(to, "away"), path.join(to, file));
  }
});
