const fs = require("node:fs");
const path = require("node:path");

function missing() {
  throw Object.assign(new Error("Recording unavailable"), { code: "audio_gone" });
}

// Never use a name from a phone. An unreadable directory is a failure, not a missing file.
function locate(storage, id) {
  if (!Number.isSafeInteger(id) || id < 1) missing();
  const dir = fs.realpathSync(storage.audioDir);
  const names = fs
    .readdirSync(dir)
    .filter(
      (name) =>
        name === `${id}.webm` ||
        name === `only-whispers-${id}.webm` ||
        (/^only-whispers-\d{4}(?:-\d{2}){5}-\d+\.webm$/.test(name) && name.endsWith(`-${id}.webm`))
    );
  if (names.length === 0) return null;
  if (names.length !== 1) missing();
  const file = path.join(dir, names[0]);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(file) !== file) missing();
  return { file, stat };
}

function removeSound(storage, id) {
  const match = locate(storage, id);
  if (!match) return false;
  fs.unlinkSync(match.file);
  return true;
}

function openSound(storage, entry) {
  const match = locate(storage, entry.id);
  if (!match) missing();
  const { file, stat } = match;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  const size = stat.size;
  function sameFile(now) {
    return (
      now.isFile() &&
      now.nlink === 1 &&
      now.dev === stat.dev &&
      now.ino === stat.ino &&
      now.size === size &&
      now.mtimeMs === stat.mtimeMs &&
      now.ctimeMs === stat.ctimeMs
    );
  }
  // Review can span many parts. Check the same path even after closing the reader.
  function recheck() {
    try {
      return sameFile(fs.lstatSync(file));
    } catch {
      return false;
    }
  }
  function verify() {
    if (!recheck() || !sameFile(fs.fstatSync(fd))) missing();
  }
  function read(offset, count) {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > size ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > 65536
    )
      missing();
    verify();
    const data = Buffer.alloc(Math.min(size - offset, count));
    let done = 0;
    while (done < data.length) {
      const n = fs.readSync(fd, data, done, data.length - done, offset + done);
      if (!n) missing();
      done += n;
    }
    verify();
    return data;
  }
  try {
    const head = read(0, 4096);
    let format;
    if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WAVE") {
      format = "wav";
    } else if (head.length >= 4 && head.readUInt32BE() === 0x1a45dfa3 && head.includes("webm")) {
      format = "webm";
    } else missing();
    return { size, format, read, verify, recheck, fd, close: () => fs.closeSync(fd) };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

// The speech engines need a path. Copy from the checked handle, so a replacement
// cannot change what goes to speech. Remove the private input after every outcome.
async function retrySound(storage, entry, check, transcribe) {
  const sound = openSound(storage, entry);
  let directory;
  try {
    directory = await fs.promises.mkdtemp(path.join(storage.audioDir, "retry-"));
    const file = path.join(directory, `audio.${sound.format}`);
    const out = await fs.promises.open(file, "wx", 0o600);
    try {
      for (let offset = 0; offset < sound.size; offset += 65536) {
        check();
        await out.writeFile(sound.read(offset, 65536));
      }
    } finally {
      await out.close();
    }
    return await transcribe(file, () => {
      check();
      sound.verify();
    });
  } finally {
    sound.close();
    if (directory) {
      try {
        await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 2 });
      } catch {
        // A locked private copy is retried in AudioStorageManager at startup.
      }
    }
  }
}

module.exports = { openSound, removeSound, retrySound };
