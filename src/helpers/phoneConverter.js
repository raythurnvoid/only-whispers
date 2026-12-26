const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
const { createHash } = require("node:crypto");
const { pipeline } = require("node:stream/promises");

function failure(code) {
  return Object.assign(new Error("Cannot convert audio"), { code });
}

async function verify(file, expected, signal) {
  if (!expected || fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile()) {
    throw failure("not_ready");
  }
  const hash = createHash("sha256");
  for await (const data of fs.createReadStream(file, { signal })) hash.update(data);
  if (hash.digest("hex") !== expected) throw failure("not_ready");
}

// Only the parent supplies the AU header. Never let sample bytes select the parser or tags.
const header = Buffer.alloc(24);
header.write(".snd");
[24, 0xffffffff, 3, 16000, 1].forEach((value, i) => header.writeUInt32BE(value, 4 + 4 * i));

// Keep the output seekable so the encoder can finish the duration and seek table.
const encode = [
  "-nostdin -hide_banner -nostats -loglevel quiet -threads 1 -filter_threads 1",
  "-protocol_whitelist pipe -format_whitelist au -f au -c:a pcm_s16be -i pipe:0",
  "-xerror -abort_on empty_output -map 0:a:0 -map_metadata -1 -map_metadata:s:a -1",
  "-map_chapters -1 -threads 1 -c:a libopus -b:a 32k -ac 1 -ar 16000 -f webm fd:",
]
  .join(" ")
  .split(" ");

// For the standalone native checks. Do not register this converter before package approval.
async function convert(resources, pins, input, output, { signal, onProgress }) {
  const windows = process.platform === "win32";
  if ((!windows && process.platform !== "linux") || process.arch !== "x64") {
    throw failure("not_ready");
  }
  const helper = path.join(
    resources,
    "bin",
    windows ? "windows-phone-import.exe" : "linux-phone-import"
  );
  const decoder = path.join(
    resources,
    "app.asar.unpacked",
    "node_modules",
    "ffmpeg-static",
    windows ? "ffmpeg.exe" : "ffmpeg"
  );
  const cwd = path.dirname(input);
  const env = windows ? { SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd } : {};
  const children = [];
  let transfer;
  let source,
    target,
    progress = 0;
  let complete = false;

  function start(exe, args, stdio) {
    const child = childProcess.spawn(exe, args, { stdio, cwd, env, windowsHide: true });
    const closed = new Promise((resolve) => {
      let failed = false;
      child.once("error", () => {
        failed = true;
      });
      child.once("close", (code) => resolve(!failed && code === 0));
    });
    children.push({ child, closed });
    return child;
  }

  function stop() {
    for (const { child } of children) {
      if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
    }
  }

  async function check(bytes) {
    const { bavail, bsize } = await fs.promises.statfs(cwd);
    if (bavail * bsize <= 512 * 1024 * 1024 + bytes) throw failure("no_space");
    const size = fs.fstatSync(target).size;
    if (size > progress) {
      progress = size;
      onProgress(size);
    }
    signal.throwIfAborted();
  }

  async function* samples(stream) {
    yield header;
    let size = 0;
    for await (const chunk of stream) {
      await check(chunk.length);
      size += chunk.length;
      yield chunk;
    }
    if (!size || size % 2) throw failure("bad_media");
  }

  try {
    if (
      !path.isAbsolute(resources) ||
      input !== path.join(cwd, "source") ||
      output !== path.join(cwd, "audio.webm") ||
      fs.realpathSync(input) !== input ||
      !fs.lstatSync(input).isFile()
    )
      throw failure("not_ready");
    await verify(helper, pins.helper, signal);
    await verify(decoder, pins.decoder, signal);
    source = fs.openSync(input, "r");
    target = fs.openSync(output, "wx", 0o600);
    await check(0);
    signal.addEventListener("abort", stop, { once: true });
    const reader = start(helper, [decoder], [source, "pipe", "pipe"]);
    reader.stderr?.resume();
    const writer = start(decoder, encode, ["pipe", target, "ignore"]);
    if (!reader.stdout || !writer.stdin) throw failure("not_ready");
    transfer = pipeline(samples(reader.stdout), writer.stdin, { signal });
    await Promise.all([
      transfer,
      ...children.map(async ({ closed }) => {
        if (!(await closed)) throw failure("bad_media");
      }),
    ]);
    fs.fsyncSync(target);
    await check(0);
    if (!progress) throw failure("bad_media");
    complete = true;
  } catch (error) {
    if (signal.aborted) throw failure("cancelled");
    if (["not_ready", "no_space", "bad_media"].includes(error.code)) throw error;
    if (error.code === "ENOSPC") throw failure("no_space");
    throw failure(target == null ? "not_ready" : "failed");
  } finally {
    signal.removeEventListener("abort", stop);
    if (!complete) stop();
    await Promise.allSettled([transfer, ...children.map(({ closed }) => closed)]);
    if (source != null) fs.closeSync(source);
    if (target != null) {
      fs.closeSync(target);
      if (!complete) fs.unlinkSync(output);
    }
  }
}

module.exports = { convert };
