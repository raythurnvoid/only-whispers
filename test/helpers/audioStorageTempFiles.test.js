const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { installElectronStub, setUserDataDir } = require("./harness/electronStub.js");

installElectronStub();
const AudioStorageManager = require("../../src/helpers/audioStorage.js");

// 0.1.38 could leave these temp files beside a saved recording.
function makeLeftovers(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-audio-tmp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setUserDataDir(dir);
  const audioDir = path.join(dir, "audio");
  fs.mkdirSync(audioDir);
  const file = path.join(audioDir, "only-whispers-2026-01-02-03-04-05-7.webm");
  fs.writeFileSync(file, "audio");
  fs.writeFileSync(`${file}.in.tmp`, "copy");
  fs.writeFileSync(`${file}.tmp`, "partial");
  return { audioDir, file };
}

test("removes leftover temp files when it starts", (t) => {
  const { audioDir, file } = makeLeftovers(t);

  new AudioStorageManager();

  assert.deepEqual(fs.readdirSync(audioDir), [path.basename(file)]);
});

test("one locked temp file does not stop the others from being removed", (t) => {
  const { audioDir, file } = makeLeftovers(t);
  const rmSync = fs.rmSync;
  t.mock.method(fs, "rmSync", (target, options) => {
    if (target.endsWith(".in.tmp")) throw Object.assign(new Error("locked"), { code: "EPERM" });
    return rmSync(target, options);
  });

  new AudioStorageManager();

  assert.deepEqual(fs.readdirSync(audioDir).sort(), [
    path.basename(file),
    `${path.basename(file)}.in.tmp`,
  ]);
});
