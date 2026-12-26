// Future disposable Windows CI only. No user media, caller-supplied paths or network targets.
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");

const { GITHUB_ACTIONS, GITHUB_EVENT_NAME, RUNNER_ENVIRONMENT, RUNNER_TEMP, OW_DISPOSABLE_LAB } = process.env;
assert.ok(process.platform === "win32" && process.arch === "x64" && GITHUB_ACTIONS === "true" &&
  GITHUB_EVENT_NAME === "workflow_dispatch" && RUNNER_ENVIRONMENT === "self-hosted" &&
  OW_DISPOSABLE_LAB === "one-job-windows-vm" && path.isAbsolute(RUNNER_TEMP), "wrong runner");
const root = fs.realpathSync(RUNNER_TEMP);
const helper = path.join(root, "native-win-lab-compare.exe");
const probe = path.join(root, "native-win-lab-probe.exe");
const ffmpeg = fs.realpathSync(path.resolve("node_modules/ffmpeg-static/ffmpeg.exe"));
const cwd = fs.mkdtempSync(path.join(root, "native-win-lab-"));
const movie = path.join(cwd, "movie.mp4");
const fake = path.join(cwd, "ffmpeg.exe");
const input = path.join(cwd, "native-win-input");
const other = path.join(cwd, "native-win-other");
const env = { SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd };
const opts = { cwd, env, windowsHide: true, timeout: 6000, maxBuffer: 256 * 1024 };

function run(exe, args, extra) {
  const result = spawnSync(exe, args, { ...opts, ...extra });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function decode(exe, args, file) {
  const fd = fs.openSync(file, "r");
  try {
    return run(exe, args, { stdio: [fd, "pipe", "pipe"] });
  } finally {
    fs.closeSync(fd);
  }
}

// The owner keeps the profile name in memory. It deletes on D or loss of this pipe.
async function withOwner(simulateLoss, test) {
  const ownerEnv = { ...env, GITHUB_ACTIONS, GITHUB_EVENT_NAME, RUNNER_ENVIRONMENT, OW_DISPOSABLE_LAB };
  for (const key of ["SystemDrive", "windir", "APPDATA", "LOCALAPPDATA", "USERPROFILE"]) {
    if (process.env[key]) ownerEnv[key] = process.env[key];
  }
  const owner = spawn(helper, ["--owner"], { cwd, env: ownerEnv, windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  const done = once(owner, "close");
  const lines = createInterface({ input: owner.stdout })[Symbol.asyncIterator]();
  let ready = false;
  try {
    const name = (await lines.next()).value;
    assert.ok(/^OnlyWhispers\.[a-f0-9]{32}$/.test(name), "owner rejected the runner");
    env.OW_LAB_NAME = name;
    await test(async () => {
      owner.stdin.write("C");
      assert.equal((await lines.next()).value, "ready", "fresh profile and matching identity");
      ready = true;
    });
  } finally {
    delete env.OW_LAB_NAME;
    owner.stdin.end(ready && !simulateLoss ? "D" : undefined);
    const [exit] = await done;
    console.log("Owner exit", exit);
    if (ready) assert.equal(exit, simulateLoss ? 26 : 0, "profile cleanup or owner failed");
    else assert.equal(exit, 23, "owner exited without creating a profile");
  }
}

function rights(direct, port) {
  fs.writeFileSync(other, Buffer.of(1));
  const result = run(probe, ["--launch", direct ? "direct" : helper, fake, String(port)], { timeout: 34000 });
  assert.equal(result.status, 0, "probe must run and confirm the inherited event state");
  fs.unlinkSync(input);
  assert.equal(result.stdout.length, 20);
  assert.equal(result.stderr.length, direct ? 131072 : 0, "diagnostic pipe");
  const [read, write, child, spare, socket] = [0, 4, 8, 12, 16].map(i => result.stdout.readUInt32LE(i));
  console.log(direct ? "Ordinary probe" : "Restricted probe", { read, write, child, spare, socket });
  assert.equal(read, direct ? 0 : 5, "unrelated read");
  assert.equal(write, direct ? 0 : 5, "unrelated write");
  assert.equal(fs.readFileSync(other)[0], direct ? 2 : 1, "unrelated content");
  assert.ok(direct ? child === 0 : child === 5 || child === 367, "child creation");
  assert.equal(spare, direct ? 0 : 6, "spare event");
  assert.equal(socket, direct ? 0 : 10013, "require WSAEACCES, a timeout is inconclusive");
}

async function checkRights() {
  fs.copyFileSync(probe, fake, fs.constants.COPYFILE_EXCL);
  let accepted = 0;
  const server = net.createServer(socket => { accepted++; socket.destroy(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address();
    rights(true, port);
    for (let i = 0; i < 50 && !accepted; i++) await delay(20);
    assert.equal(accepted, 1, "listener received the control");
    rights(false, port);
    await delay(100);
    assert.ok(server.listening && accepted === 1, "no second connection");
  } finally {
    server.close();
  }
}

async function checkKill() {
  fs.writeFileSync(input, Buffer.alloc(16), { flag: "wx" });
  const fd = fs.openSync(input, "r");
  const app = spawn(helper, [fake], { ...opts, stdio: [fd, "pipe", "pipe"] });
  fs.closeSync(fd);
  const closed = once(app, "close");
  function imageBusy() {
    try {
      fs.closeSync(fs.openSync(fake, "r+"));
      return false;
    } catch (error) {
      if (!["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
      return true;
    }
  }
  try {
    const [ready] = await Promise.race([once(app.stdout, "data"), closed]);
    assert.ok(Buffer.isBuffer(ready) && ready.toString() === "ok" && imageBusy(), "decoder live");
  } finally {
    app.kill();
    await closed;
  }
  for (let i = 0; i < 100 && imageBusy(); i++) await delay(20);
  assert.ok(!imageBusy(), "held decoder must exit with its launcher");
}

async function compare(create) {
  // Same checkout dependency as the local control. No PATH lookup or overrides.
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(ffmpeg)) hash.update(chunk);
  assert.equal(hash.digest("hex"), "04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00");
  const base = ["-nostdin", "-loglevel", "error", "-filter_threads", "1", "-threads", "1"];
  const movieResult = run(ffmpeg, [...base,
    "-f", "lavfi", "-i", "testsrc2=s=160x90:r=15:d=4",
    "-f", "lavfi", "-i", "sine=frequency=210:duration=4", "-threads", "1",
    "-c:v", "mpeg4", "-c:a", "aac", "-n", movie]);
  assert.equal(movieResult.status, 0, "generate movie");
  const bytes = fs.readFileSync(movie);
  assert.ok(bytes.indexOf("mdat") >= 0 && bytes.indexOf("moov") - bytes.indexOf("mdat") > 65536);
  const control = decode(ffmpeg, [...base, "-i", "fd:", "-map", "0:a:0", "-ac", "1",
    "-ar", "16000", "-f", "s16be", "pipe:1"], movie);
  assert.ok(control.status === 0 && control.stdout.length >= 128000 && !(control.stdout.length % 2));
  function trial(label) {
    const r = decode(helper, [ffmpeg], movie);
    console.log(label, "exit", r.status, "samples in bytes", r.stdout.length, "errors in bytes", r.stderr.length);
    assert.equal(r.stderr.length, 0);
    return r;
  }
  const a = trial("A derived");
  if (a.status === 0) {
    console.log("A started. Error 2 not reproduced. No profile and no B comparison.");
    assert.ok(a.stdout.equals(control.stdout), "A signed big-endian samples match");
  } else {
    assert.equal(a.status, 32, "must reproduce CreateProcessW error 2 before creating a profile");
    assert.equal(a.stdout.length, 0);
    await create();
    const b = trial("B created");
    assert.equal(b.status, 0, "protected launch and decode");
    assert.ok(b.stdout.equals(control.stdout), "B signed big-endian samples match");
  }
  fs.writeFileSync(input, "ffconcat version 1.0\nfile native-win-other\n", { flag: "wx" });
  const bad = decode(helper, [ffmpeg], input);
  assert.equal(bad.status, 34, "decoder resumed and rejected playlist");
  assert.equal(bad.stdout.length + bad.stderr.length, 0);
  fs.unlinkSync(input);
  await checkRights();
  await checkKill();
}

async function main() {
  try {
    assert.ok(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === "--pipe-loss"));
    await withOwner(process.argv[2] === "--pipe-loss", compare);
    console.log("PASS sample match, denials and kill. Only B tests profile cleanup.");
  } finally {
    for (const file of [movie, fake, input, other]) fs.rmSync(file, { force: true });
    fs.rmdirSync(cwd);
  }
}

main().catch(error => {
  console.error(error.code === "ERR_ASSERTION" ? error.message : "Lab setup or I/O failed");
  process.exitCode = 1;
});
