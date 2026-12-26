// Standalone lab run. The two positive paths are separate. A failed launcher never selects a substitute.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const { createHash } = require("node:crypto");
const { crc32 } = require("node:zlib");
const { convert } = require("../../src/helpers/phoneConverter");
const { UPLOAD_AUDIO_EXTENSIONS } = require("../../src/constants/uploadAudioFormats.json");

const [helper, ffmpeg, scratch, mode] = process.argv.slice(2);
assert(["--samples", "--strict", "--refusal"].includes(mode));
for (const file of [helper, ffmpeg, scratch]) assert(path.isAbsolute(file));
const root = fs.realpathSync(scratch);
const cwd = fs.mkdtempSync(path.join(root, "converter-"));
const resources = path.join(cwd, "resources");
const input = path.join(cwd, "source");
const output = path.join(cwd, "audio.webm");
const windows = process.platform === "win32";
const launcher = path.join(
  resources,
  "bin",
  windows ? "windows-phone-import.exe" : "linux-phone-import"
);
const tool = path.join(
  resources,
  "app.asar.unpacked",
  "node_modules",
  "ffmpeg-static",
  windows ? "ffmpeg.exe" : "ffmpeg"
);
const pins = {};
const base = [
  "-nostdin",
  "-hide_banner",
  "-loglevel",
  "error",
  "-filter_threads",
  "1",
  "-threads",
  "1",
];
const env = windows ? { SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd } : {};
async function install(source, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
  const hash = createHash("sha256");
  for await (const part of fs.createReadStream(source)) hash.update(part);
  return hash.digest("hex");
}

function run(args) {
  const result = cp.spawnSync(tool, [...base, ...args], {
    cwd,
    env,
    windowsHide: true,
    timeout: 5000,
    maxBuffer: 512 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, "generated fixture command");
  return result.stdout;
}

const formats = {
  mp3: ["mp3", "libmp3lame"],
  wav: ["wav", "pcm_s16le"],
  m4a: ["ipod", "aac"],
  webm: ["webm", "libopus"],
  ogg: ["ogg", "libvorbis"],
  oga: ["ogg", "libvorbis"],
  flac: ["flac", "flac"],
  aac: ["adts", "aac"],
  opus: ["opus", "libopus"],
  mpeg: ["mpeg", "mp2", "mpeg1video"],
  mpg: ["mpeg", "mp2", "mpeg1video"],
  mpga: ["mp3", "libmp3lame"],
  mp2: ["mp2", "mp2"],
  mp4: ["mp4", "aac", "mpeg4"],
  m4v: ["mp4", "aac", "mpeg4"],
  m4b: ["ipod", "aac"],
  mov: ["mov", "aac", "mpeg4"],
  mkv: ["matroska", "libopus", "mpeg4"],
  mka: ["matroska", "libopus"],
  "3gp": ["3gp", "aac", "mpeg4"],
  avi: ["avi", "libmp3lame", "mpeg4"],
  wmv: ["asf", "wmav2", "wmv2"],
  wma: ["asf", "wmav2"],
  aiff: ["aiff", "pcm_s16be"],
  aif: ["aiff", "pcm_s16be"],
  aifc: ["aiff", "pcm_s16le"],
  caf: ["caf", "pcm_s16le"],
  amr: ["amr", "libopencore_amrnb"],
  ac3: ["ac3", "ac3"],
  au: ["au", "pcm_s16be"],
  snd: ["au", "pcm_s16be"],
  wv: ["wv", "wavpack"],
  ape: ["ape", "ape"],
};

// One 0.1 s silent frame in a Monkey's Audio v3.99 file. FFmpeg has no APE encoder.
function silence() {
  const b = Buffer.alloc(96);
  b.write("MAC ");
  b.writeUInt16LE(3990, 4);
  b.writeUInt32LE(52, 8);
  b.writeUInt32LE(24, 12);
  b.writeUInt32LE(4, 16);
  b.writeUInt32LE(16, 24);
  b.writeUInt16LE(2000, 52);
  b.writeUInt16LE(32, 54);
  b.writeUInt32LE(73728, 56);
  b.writeUInt32LE(4410, 60);
  b.writeUInt32LE(1, 64);
  b.writeUInt16LE(16, 68);
  b.writeUInt16LE(1, 70);
  b.writeUInt32LE(44100, 72);
  b.writeUInt32LE(80, 76);
  b.writeUInt32LE((crc32(Buffer.alloc(8820)) >>> 1) + 0x80000000, 80);
  b.writeUInt32LE(1, 84);
  return b;
}

function generate(ext) {
  if (ext === "ape") return fs.writeFileSync(input, silence(), { flag: "wx" });
  const [muxer, audio, video] = formats[ext];
  const duration = ext === "mp4" ? "4" : "0.4";
  run([
    ...(video ? ["-f", "lavfi", "-i", "color=size=64x64:rate=25:duration=" + duration] : []),
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=210:duration=" + duration,
    "-threads",
    "1",
    ...(video ? ["-c:v", video] : []),
    "-c:a",
    audio,
    ...(ext === "amr" ? ["-ar", "8000", "-b:a", "12.2k"] : []),
    "-f",
    muxer,
    "-metadata",
    "title=FIXTURE_ONLY",
    "-n",
    input,
  ]);
  if (ext === "mp4") {
    const bytes = fs.readFileSync(input);
    assert(
      bytes.indexOf("mdat") > 0 && bytes.indexOf("moov") > bytes.indexOf("mdat"),
      "movie index at end"
    );
  }
  if (ext === "aifc") assert(fs.readFileSync(input).includes("AIFC"));
}

async function convertOne(signal = AbortSignal.timeout(10000), expected = pins) {
  let progress = 0;
  await convert(resources, expected, input, output, {
    signal,
    onProgress(size) {
      assert(size > progress);
      progress = size;
    },
  });
  assert.equal(progress, fs.statSync(output).size);
}
function verify() {
  const bytes = fs.readFileSync(output);
  assert(bytes.includes("webm") && bytes.includes("OpusHead"));
  assert(bytes.includes(Buffer.from([0x1c, 0x53, 0xbb, 0x6b])), "has seek cues");
  assert(!bytes.includes("FIXTURE_ONLY"), "no imported tags");
  return run(["-i", output, "-map", "0:a:0", "-ar", "16000", "-ac", "1", "-f", "s16le", "pipe:1"]);
}

async function sampleChecks() {
  // Only test data goes to this stand-in. The real encoder always runs.
  const real = cp.spawn;
  const samples = Buffer.alloc(32000);
  for (let n = 0; n < samples.length; n += 2)
    samples.writeInt16BE(Math.round(Math.sin(n / 16) * 6000), n);
  samples.fill(0, 0, 64);
  samples.set([73, 68, 51, 3, 0, 0, 0, 0, 0, 54]);
  samples.write("TIT2", 10);
  samples.writeUInt32BE(13, 14);
  samples.write("FIXTURE_ONLY", 21);
  samples.write("TAGFIXTURE_ONLY", samples.length - 128);
  let length = samples.length;
  let reader;
  const abort = new AbortController();
  cp.spawn = (exe, args, options) => {
    if (exe !== launcher) return real(exe, args, options);
    assert.deepEqual(args, [tool]);
    assert.deepEqual(options.stdio.slice(1), ["pipe", "pipe"]);
    assert.equal(fs.fstatSync(options.stdio[0]).size, 4);
    reader = real(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
      ...options,
      stdio: ["pipe", "pipe", "pipe"],
    });
    reader.stdin.on("error", () => {});
    if (length < 0) setImmediate(() => abort.abort());
    else reader.stdin.end(samples.subarray(0, length));
    return reader;
  };
  try {
    fs.writeFileSync(input, "fake", { flag: "wx" });
    for (const key of ["decoder", "helper"]) {
      await assert.rejects(convertOne(undefined, { ...pins, [key]: "wrong" }), {
        code: "not_ready",
      });
      assert(!reader && !fs.existsSync(output), "no process before both hashes match");
    }
    console.log("PASS reject both mismatched hashes before launch");
    fs.writeFileSync(output, "owned", { flag: "wx" });
    await assert.rejects(convertOne(), { code: "not_ready" });
    assert.equal(fs.readFileSync(output, "utf8"), "owned");
    fs.unlinkSync(output);
    console.log("PASS existing output preserved");
    await convertOne();
    assert.equal(verify().length, samples.length, "all tag-shaped samples survive encoding");
    console.log("PASS 16000 samples with tag-shaped ends and seek cues");
    fs.unlinkSync(output);
    const statfs = fs.promises.statfs;
    let checks = 0;
    try {
      fs.promises.statfs = async (dir) => {
        if (++checks === 1) return statfs(dir);
        return { bavail: 512 * 1024, bsize: 1024 };
      };
      await assert.rejects(convertOne(), { code: "no_space" });
      assert(!fs.existsSync(output), "remove incomplete output at the reserve");
      console.log("PASS free space fell to the reserve during transfer");
    } finally {
      fs.promises.statfs = statfs;
    }
    for (length of [0, 31999, -1]) {
      await assert.rejects(convertOne(abort.signal), {
        code: length < 0 ? "cancelled" : "bad_media",
      });
      assert(!fs.existsSync(output), "no partial file");
      assert(reader.exitCode != null || reader.signalCode != null, "wait for exit");
      console.log("PASS", length < 0 ? "cancel" : length ? "odd" : "empty");
    }
  } finally {
    cp.spawn = real;
  }
}

async function main() {
  pins.helper = await install(helper, launcher);
  pins.decoder = await install(ffmpeg, tool);
  if (mode === "--samples") return sampleChecks();
  if (mode === "--refusal") {
    generate("wav");
    await assert.rejects(convertOne(), { code: "bad_media" });
    assert(!fs.existsSync(output), "no file after helper refusal");
    console.log("PASS refusal only, no saved output");
    return;
  }
  assert.deepEqual(new Set(Object.keys(formats)), new Set(UPLOAD_AUDIO_EXTENSIONS));
  for (const ext of UPLOAD_AUDIO_EXTENSIONS) {
    generate(ext);
    await convertOne();
    const pcm = verify();
    assert(pcm.length >= 3000);
    if (ext === "mp4") assert(pcm.length >= 4 * 32000, "tail-index movie");
    if (ext === "ape") assert(!pcm.some((x) => x), "APE silence");
    console.log("PASS", ext, pcm.length / 2);
    fs.unlinkSync(input);
    fs.unlinkSync(output);
  }
  fs.writeFileSync(input, "bad media", { flag: "wx" });
  await assert.rejects(convertOne(), { code: "bad_media" });
  assert(!fs.existsSync(output));
}
main()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => {
    assert.equal(fs.realpathSync(cwd), cwd);
    assert.equal(path.dirname(cwd), root);
    fs.rmSync(cwd, { recursive: true });
  });
