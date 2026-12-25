const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("the key listener skips exactly the mark that the paste helper puts on its keys", () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, "../../resources", file), "utf8");
  const helper = read("windows-fast-paste.c");
  const listener = read("windows-key-listener.c");
  const mark = (source) => source.match(/#define OWN_KEY_MARK (0x[0-9A-F]+)/)?.[1];

  assert.ok(mark(helper), "the helper has a mark");
  assert.equal(mark(listener), mark(helper), "both files have the same mark");
  assert.match(helper, /input->ki\.dwExtraInfo = OWN_KEY_MARK;/);
  assert.match(listener, /dwExtraInfo != OWN_KEY_MARK/);
});

test("a build takes only a paste helper that marks its keys and checks the window", () => {
  for (const file of [
    "resources/windows-fast-paste.c",
    "scripts/build-windows-fast-paste.js",
    "scripts/download-windows-fast-paste.js",
  ]) {
    const source = fs.readFileSync(path.join(__dirname, "../..", file), "utf8");
    assert.match(source, /own-key-mark-v1/, file);
    assert.match(source, /only-window-v1/, file);
  }
});
