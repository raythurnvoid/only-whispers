const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { installElectronStub, setUserDataDir } = require("./harness/electronStub.js");

installElectronStub();
const AudioStorageManager = require("../../src/helpers/audioStorage.js");
const ffmpegUtils = require("../../src/helpers/ffmpegUtils.js");

const ffmpeg = ffmpegUtils.getFFmpegPath();
const past = new Date("2026-01-02T03:04:05Z");

// A stereo 128k Opus WebM, like a Chrome MediaRecorder recording.
function makeRecording(
  t,
  { seconds = 5, encoding = ["-ac", "2", "-c:a", "libopus", "-b:a", "128k"] } = {}
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-compress-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setUserDataDir(dir);
  const storage = new AudioStorageManager();
  const file = path.join(storage.audioDir, "only-whispers-2026-01-02-03-04-05-7.webm");
  const made = spawnSync(ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=440:duration=${seconds}`,
    ...encoding,
    file,
  ]);
  assert.equal(made.status, 0, String(made.stderr));
  fs.utimesSync(file, past, past);
  return { storage, file };
}

function channels(file) {
  const stderr = String(spawnSync(ffmpeg, ["-hide_banner", "-i", file]).stderr);
  return stderr.match(/Audio: opus, \d+ Hz, (\w+)/)?.[1];
}

test("compresses a saved recording to mono, smaller, with the same modified time", async (t) => {
  const { storage, file } = makeRecording(t);
  const before = fs.statSync(file).size;
  assert.equal(channels(file), "stereo");

  await storage.compressAudio(file);

  assert.equal(channels(file), "mono");
  assert.ok(fs.statSync(file).size < before, "the file is smaller");
  assert.equal(Math.floor(fs.statSync(file).mtimeMs / 1000), past.getTime() / 1000);
  assert.deepEqual(fs.readdirSync(storage.audioDir), [path.basename(file)], "no temp file left");
});

test("keeps a recording that is already smaller than the result", async (t) => {
  const { storage, file } = makeRecording(t, {
    encoding: ["-ac", "1", "-c:a", "libopus", "-b:a", "16k"],
  });
  const original = fs.readFileSync(file);

  await storage.compressAudio(file);

  assert.ok(fs.readFileSync(file).equals(original), "the file is unchanged");
  assert.deepEqual(fs.readdirSync(storage.audioDir), [path.basename(file)], "no temp file left");
});

test("keeps the original when ffmpeg fails", async (t) => {
  const { storage, file } = makeRecording(t);
  fs.writeFileSync(file, "not audio");

  await storage.compressAudio(file);

  assert.equal(fs.readFileSync(file, "utf8"), "not audio");
  assert.deepEqual(fs.readdirSync(storage.audioDir), [path.basename(file)], "no temp file left");
});

test("a recording can be deleted while ffmpeg runs, and stays deleted", async (t) => {
  const { storage, file } = makeRecording(t, { seconds: 150 });
  let finished = false;
  const done = storage.compressAudio(file).then(() => (finished = true));
  // Wait until ffmpeg writes its output, so it is still running.
  while (!fs.existsSync(`${file}.tmp`)) {
    assert.equal(finished, false, "ffmpeg finished before the test could delete");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.deepEqual(storage.deleteAudio(7), { success: true });
  await done;

  assert.deepEqual(fs.readdirSync(storage.audioDir), []);
});

test("removes leftover temp files when it starts", (t) => {
  const { storage, file } = makeRecording(t);
  fs.writeFileSync(`${file}.tmp`, "partial");
  fs.writeFileSync(`${file}.in.tmp`, "copy");

  new AudioStorageManager();

  assert.deepEqual(fs.readdirSync(storage.audioDir), [path.basename(file)]);
});

test("one locked temp file does not stop the others from being removed", (t) => {
  const { storage, file } = makeRecording(t);
  fs.writeFileSync(`${file}.in.tmp`, "locked");
  fs.writeFileSync(`${file}.tmp`, "partial");
  const rmSync = fs.rmSync;
  t.mock.method(fs, "rmSync", (target, options) => {
    if (target.endsWith(".in.tmp")) throw Object.assign(new Error("locked"), { code: "EPERM" });
    return rmSync(target, options);
  });

  new AudioStorageManager();

  assert.deepEqual(fs.readdirSync(storage.audioDir).sort(), [
    path.basename(file),
    `${path.basename(file)}.in.tmp`,
  ]);
});

test("does not bring back a recording deleted before the rename", async (t) => {
  const { storage, file } = makeRecording(t);
  const convert = ffmpegUtils.convertToWebm;
  t.mock.method(ffmpegUtils, "convertToWebm", async (...args) => {
    await convert(...args);
    fs.unlinkSync(file);
  });

  await storage.compressAudio(file);

  assert.deepEqual(fs.readdirSync(storage.audioDir), []);
});
