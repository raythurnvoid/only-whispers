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

  // Match the static decoder's argv, empty environment and read-only stderr.
  const args = [
    "-hide_banner -nostdin -nostats -loglevel quiet -threads 1 -filter_threads 1",
    "-xerror -abort_on empty_output -protocol_whitelist fd -format_whitelist",
    "aac,ac3,aiff,amr,amrnb,amrwb,ape,asf,au,avi,caf,flac,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mp3,mpeg,mpegts,ogg,wav,wv",
    "-i fd: -map 0:a:0 -vn -sn -dn -map_metadata -1 -map_metadata:s:a -1",
    "-map_chapters -1 -threads 1 -ac 1 -ar 16000 -c:a pcm_s16be -f s16be pipe:1",
  ].join(" ").split(" ");

  function decode(direct, stats) {
    const fd = fs.openSync(input, "r");
    try {
      const file = direct ? ffmpeg : helper;
      const params = direct ? args : [ffmpeg];
      const options = {
        cwd, env: {}, stdio: [fd, "pipe", direct ? fd : "pipe"],
        timeout: 5000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
      };
      if (!stats) return spawnSync(file, params, { ...options, argv0: "ffmpeg" });
      const flags = ["-qq", "-f", "-c", "-Z", "-U", "errors,name", "--kill-on-exit", "-o", stats];
      if (direct) flags.push("--argv0=ffmpeg");
      return spawnSync("/usr/bin/strace", [...flags, file, ...params], options);
    } finally {
      fs.closeSync(fd);
    }
  }

  function failedCalls(direct, pcm) {
    const fifo = path.join(cwd, "counts");
    const made = spawnSync("/usr/bin/mkfifo", ["-m", "600", fifo], {
      env: {}, cwd, stdio: "ignore", timeout: 5000,
    });
    if (made.status !== 0) return null;
    let fd;
    try {
      fd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      const child = decode(direct, fifo);
      if (child.error) return null;
      if (direct ? child.status !== 0 || !child.stdout.equals(pcm) : child.signal !== "SIGSEGV") {
        return null;
      }
      const table = fs.readFileSync(fd, "ascii");
      if (!/^[ \t]*errors[ \t]+syscall$/m.test(table)) return null;
      if (/^[ \t]+total$/m.test(table) && !/^[ \t]*\d+/m.test(table)) return "none";
      const counts = [];
      let sum = 0;
      for (const [, number, name] of table.matchAll(/^[ \t]*(\d+)[ \t]+([a-z][a-z0-9_]*)$/gm)) {
        if (name === "total") return sum === Number(number) ? counts.join(" ") : null;
        sum += Number(number);
        counts.push(name + "=" + number);
      }
      return null;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      fs.unlinkSync(fifo);
    }
  }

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
    let matched = false;
    try {
      const result = decode(true);
      matched = !result.error && result.status === 0 && result.stdout.equals(pcm);
      console.log("Direct AU", result.signal || result.status, "all 3200 bytes matched", matched);
    } catch {
      console.log("Direct AU failed to start");
    }
    try {
      const decoded = run(helper, [ffmpeg]);
      assert.equal(decoded.status, 0, "static FFmpeg decoded AU");
      assert.ok(decoded.stdout.equals(pcm), "mono 16 kHz signed big-endian samples match");
    } catch (error) {
      // Only count failed calls for this exact crash. Always return the original failure.
      if (matched && error.actual === "SIGSEGV") {
        try {
          if (!fs.existsSync("/usr/bin/strace")) {
            console.log("Counts inconclusive. No installed strace.");
          } else {
            const direct = failedCalls(true, pcm);
            const protectedCounts = direct && failedCalls(false, pcm);
            if (protectedCounts) {
              console.log("Failed calls direct", direct);
              console.log("Failed calls protected including launcher", protectedCounts);
            } else {
              console.log("Counts inconclusive. No matching pair of summaries.");
            }
          }
        } catch {
          console.log("Counts inconclusive. Diagnostic unavailable.");
        }
      }
      throw error;
    }
    fs.writeFileSync(input, "invalid media");
    const invalid = run(helper, [ffmpeg]);
    assert.notEqual(invalid.status, 0);
    assert.equal(invalid.stdout.length, 0);
    assert.ok(matched, "direct FFmpeg must decode every sample");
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
