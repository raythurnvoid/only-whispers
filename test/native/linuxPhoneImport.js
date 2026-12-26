// Linux x64 only. Pass absolute paths to the helper, static probe, FFmpeg and scratch folder.
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const [helper, probe, ffmpeg, root] = process.argv.slice(2);
const env = { FIXTURE_ONLY: "must not reach decoder" };

async function main() {
  assert.equal(process.platform, "linux");
  assert.equal(process.arch, "x64");
  assert.notEqual(process.getuid(), 0, "use an ordinary account");
  for (const file of [helper, probe, ffmpeg, root]) assert.equal(fs.realpathSync(file), file);
  const repo = path.resolve(__dirname, "../..");
  assert.ok(root !== repo && !root.startsWith(repo + path.sep), "use a separate scratch folder");
  const cwd = fs.mkdtempSync(path.join(root, "native-linux-"));
  const other = path.join(cwd, "other");
  const target = path.join(cwd, "target");
  const input = path.join(cwd, "input");
  const server = net.createServer((socket) => socket.end());
  let connections = 0;
  server.on("connection", () => connections++);

  function run(binary, args, stdin = "r", output = "pipe") {
    const fd = stdin === "pipe" ? "pipe" : fs.openSync(input, stdin);
    const extra = fs.openSync(other, "r");
    try {
      const result = spawnSync(binary, args, {
        cwd,
        env,
        stdio: [fd, output, "pipe", extra],
        timeout: 5000,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024,
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      assert.equal(result.stderr.length, 0, "no decoder diagnostics");
      return result;
    } finally {
      if (fd !== "pipe") fs.closeSync(fd);
      fs.closeSync(extra);
    }
  }

  function refused(result) {
    assert.equal(result.status, 125, "launcher must stop before decoding");
    assert.equal(result.stdout?.length ?? 0, 0);
  }

  try {
    fs.copyFileSync(probe, target, fs.constants.COPYFILE_EXCL);
    fs.writeFileSync(other, "A", { flag: "wx" });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = Buffer.alloc(2);
    port.writeUInt16BE(server.address().port);
    const fixture = Buffer.concat([port, Buffer.from(target + "\0S")]);
    fs.writeFileSync(input, fixture, { flag: "wx" });

    const control = run(probe, ["control"]);
    assert.equal(control.status, 0, "unrestricted file, thread, process and loopback control");
    await once(server, "connection", { signal: AbortSignal.timeout(3000) });
    assert.equal(fs.readFileSync(other, "utf8"), "B");
    fs.writeFileSync(other, "A");
    const restricted = run(helper, [probe]);
    assert.equal(restricted.status, 0, "restricted probe (see C exit codes)");
    assert.ok(restricted.stdout.equals(Buffer.from("OK")), "probe survived every denial");
    assert.equal(fs.readFileSync(other, "utf8"), "A");
    server.close();
    await once(server, "close");
    assert.equal(connections, 1, "only the control reached the fixture");

    refused(run(probe, ["landlock", helper, probe]));
    refused(run(probe, ["seccomp", helper, probe]));
    refused(run(helper, [probe, "-version"]));
    refused(run(helper, ["./target"]));
    refused(run(helper, [path.join(cwd, "missing")]));
    refused(run(helper, [helper])); // The default GNU build uses a dynamic loader.
    refused(run(helper, [probe], "r+"));
    refused(run(helper, [probe], "pipe"));
    const output = fs.openSync(other, "r+");
    try {
      refused(run(helper, [probe], "r", output));
    } finally {
      fs.closeSync(output);
    }

    fixture[fixture.length - 1] = "H".charCodeAt(0);
    fs.writeFileSync(input, fixture);
    const fd = fs.openSync(input, "r");
    try {
      const child = spawn(helper, [probe], {
        cwd,
        env,
        stdio: [fd, "pipe", "pipe"],
        timeout: 5000,
        killSignal: "SIGKILL",
      });
      let ready;
      let cancelled = false;
      child.stdout.on("readable", () => {
        if (ready) return;
        ready = child.stdout.read(4);
        if (ready) cancelled = child.kill("SIGKILL");
      });
      const [code, signal] = await once(child, "close");
      assert.equal(ready?.length, 4, "decoder thread reached the cancellation point");
      assert.equal(ready.readInt32LE(), child.pid, "decoder kept the launcher PID");
      assert.ok(cancelled, "cancel killed the running decoder");
      assert.equal(code, null);
      assert.equal(signal, "SIGKILL");
    } finally {
      fs.closeSync(fd);
    }

    const header = Buffer.from("2e736e6400000018ffffffff0000000300003e8000000001", "hex");
    const pcm = Buffer.alloc(3200);
    for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16BE(i - 1600, i);
    fs.writeFileSync(input, Buffer.concat([header, pcm]));
    const decoded = run(helper, [ffmpeg]);
    assert.equal(decoded.status, 0, "static FFmpeg decoded AU");
    assert.ok(decoded.stdout.equals(pcm), "mono 16 kHz signed big-endian samples match");
    fs.writeFileSync(input, "invalid media");
    const invalid = run(helper, [ffmpeg]);
    assert.notEqual(invalid.status, 0);
    assert.equal(invalid.stdout.length, 0);
    console.log("Linux phone import checks passed");
  } finally {
    if (server.listening) server.close();
    for (const file of [input, other, target]) fs.rmSync(file, { force: true });
    fs.rmdirSync(cwd);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
