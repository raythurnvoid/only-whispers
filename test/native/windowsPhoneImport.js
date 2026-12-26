// Pass absolute paths to the launcher, FFmpeg, test probe and a private scratch folder.
// Add --loopback only in a lab that permits the local socket check.
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const [helper, ffmpeg, probe, scratch, option] = process.argv.slice(2);
for (const name of [helper, ffmpeg, probe, scratch]) assert.ok(path.isAbsolute(name));
const cwd = fs.mkdtempSync(path.join(fs.realpathSync(scratch), "native-win-"));
const movie = path.join(cwd, "native-win-tail.mp4");
const fake = path.join(cwd, "ffmpeg.exe");
const input = path.join(cwd, "native-win-input");
const other = path.join(cwd, "native-win-other");
const options = {
  cwd,
  env: { SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd },
  windowsHide: true,
  timeout: 5000,
  maxBuffer: 256 * 1024,
};

function run(exe, args, extra) {
  const result = spawnSync(exe, args, { ...options, ...extra });
  assert.ifError(result.error);
  return result;
}

function decode(exe, args, file, flags = "r") {
  const fd = fs.openSync(file, flags);
  try {
    return run(exe, args, { stdio: [fd, "pipe", "pipe"] });
  } finally {
    fs.closeSync(fd);
  }
}

function checkDecoder() {
  const base = ["-nostdin", "-loglevel", "error", "-filter_threads", "1", "-threads", "1"];
  const fixture = run(ffmpeg, [
    ...base,
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=160x90:r=15:d=4",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=210:duration=4",
    "-threads",
    "1",
    "-c:v",
    "mpeg4",
    "-c:a",
    "aac",
    "-n",
    movie,
  ]);
  assert.equal(fixture.status, 0, "generate movie");
  const bytes = fs.readFileSync(movie);
  assert.ok(bytes.indexOf("moov") - bytes.indexOf("mdat") > 65536, "index at end");
  const control = decode(
    ffmpeg,
    [...base, "-i", "fd:", "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-f", "s16be", "pipe:1"],
    movie
  );
  assert.equal(control.status, 0);
  assert.ok(control.stdout.length >= 128000);
  const result = decode(helper, [ffmpeg], movie);
  assert.equal(result.status, 0, "restricted decoder must run");
  assert.ok(result.stdout.equals(control.stdout), "all sample bytes match the control");
  assert.equal(result.stderr.length, 0);
  console.log("Tail-index movie matched", result.stdout.length, "sample bytes");

  for (const bad of [
    decode(helper, [ffmpeg], movie, "r+"),
    decode(helper, [ffmpeg, "-version"], movie),
    decode(helper, ["ffmpeg.exe"], movie),
    decode(helper, [probe], movie),
    run(helper, [ffmpeg], { input: bytes }),
  ]) {
    assert.equal(bad.status, 1, "reject wrong arguments or handles");
    assert.equal(bad.stdout.length + bad.stderr.length, 0);
  }
  fs.writeFileSync(movie, "ffconcat version 1.0\nfile native-win-other\n");
  const bad = decode(helper, [ffmpeg], movie);
  assert.equal(bad.status, 1, "reject a playlist");
  assert.equal(bad.stdout.length + bad.stderr.length, 0, "discard decoder diagnostics");
  console.log("Unsafe inputs rejected");
}

function checkRights(direct, port) {
  fs.writeFileSync(other, Buffer.of(1));
  const result = run(probe, ["--launch", direct ? "direct" : helper, fake, String(port)], {
    timeout: 34000,
  });
  assert.equal(result.status, 0, "probe must finish with the expected event state");
  fs.unlinkSync(input);
  assert.equal(result.stdout.length, 20);
  assert.equal(result.stderr.length, direct ? 131072 : 0, "no diagnostics escape the launcher");
  const [read, write, child, spare, socket] = [0, 4, 8, 12, 16].map((i) =>
    result.stdout.readUInt32LE(i)
  );
  console.log(direct ? "Control" : "Restricted", {
    read,
    write,
    child,
    spare,
    socket: port ? socket : "off",
  });
  assert.equal(read, direct ? 0 : 5, "unrelated read");
  assert.equal(write, direct ? 0 : 5, "unrelated write");
  assert.equal(fs.readFileSync(other)[0], direct ? 2 : 1);
  assert.ok(direct ? child === 0 : [5, 367].includes(child), "child process");
  assert.equal(spare, direct ? 0 : 6, "spare event handle");
  if (port) assert.ok(direct ? socket === 0 : [10013, 10060].includes(socket), "loopback connect");
}

async function checkLoopback() {
  let accepted = 0;
  const server = net.createServer((socket) => {
    accepted++;
    socket.destroy();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address();
    checkRights(true, port);
    for (let i = 0; i < 50 && !accepted; i++) await delay(20);
    assert.equal(accepted, 1, "control reached the fixture");
    checkRights(false, port);
    await delay(100);
    assert.equal(accepted, 1, "restricted child did not reach the live fixture");
  } finally {
    server.close();
  }
}

async function checkKill() {
  fs.writeFileSync(input, Buffer.alloc(16), { flag: "wx" });
  const fd = fs.openSync(input, "r");
  const app = spawn(helper, [fake], { ...options, stdio: [fd, "pipe", "pipe"] });
  fs.closeSync(fd);
  const closed = once(app, "close");
  try {
    const ready = await Promise.race([once(app.stdout, "data"), closed]);
    assert.ok(Buffer.isBuffer(ready[0]), "test decoder is running");
    // Windows blocks write access while the executable is mapped.
    assert.throws(() => fs.closeSync(fs.openSync(fake, "r+")), { code: "EBUSY" });
  } finally {
    app.kill();
    await closed;
  }
  for (let i = 0; ; i++) {
    try {
      fs.closeSync(fs.openSync(fake, "r+"));
      break;
    } catch (error) {
      if (error.code !== "EBUSY" || i >= 50) throw error;
      await delay(20);
    }
  }
  console.log("Decoder stopped when the launcher was killed");
}

async function main() {
  try {
    checkDecoder();
    fs.copyFileSync(probe, fake, fs.constants.COPYFILE_EXCL);
    if (option === "--loopback") await checkLoopback();
    else {
      checkRights(true, 0);
      checkRights(false, 0);
    }
    await checkKill();
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
