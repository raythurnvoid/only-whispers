const test = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { createHash } = require("node:crypto");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { runInNewContext } = require("node:vm");

const ffmpeg = require("../../src/helpers/ffmpegUtils").getFFmpegPath();
const hash = (sound) => createHash("sha256").update(sound).digest("hex").slice(0, 12);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-ffmpeg-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8 }));

// A 35 s recording like the ones of our recorder, so it has two windows.
const recording = path.join(dir, "recording.audio");
const run = (...args) => {
  const done = childProcess.spawnSync(ffmpeg, ["-v", "error", ...args], { maxBuffer: 64 << 20 });
  assert.equal(done.status, 0, String(done.stderr));
  return done.stdout;
};
run("-f", "lavfi", "-i", "sine=duration=35", "-c:a", "libopus", "-f", "webm", recording);
const sound = fs.readFileSync(recording);

// The real worker with a real FFmpeg. Kiita answers each window with a hash of its sound.
function startWorker({ program = ffmpeg, spawn = childProcess.spawn } = {}) {
  const worker = Object.assign(new EventEmitter(), {
    argv: ["node", "worker", "model", "--gpu-only", program],
    platform: process.platform,
    exit: () => worker.emit("exit"),
  });
  const replies = new EventEmitter();
  worker.send = (reply) => {
    if (reply.cudaPcm) {
      const answer = { cudaResult: reply.cudaId, text: hash(reply.cudaPcm) };
      setImmediate(() => worker.emit("message", answer));
    } else if (reply.ffmpegStopped || !(reply.progress || reply.written)) {
      replies.emit("reply", reply);
    }
  };
  const children = [];
  const priorities = [];
  const modules = {
    fs,
    path,
    os: { ...os, setPriority: (...args) => priorities.push(args) },
    child_process: {
      spawn(file, args, options) {
        const child = spawn(file, args, options);
        children.push(Object.assign(child, { input: args[args.indexOf("-i") + 1] }));
        return child;
      },
    },
    "./recordedDictationCue": { removeRecordedDictationCues() {} },
  };
  let timer = null;
  const main = { exports: {} };
  runInNewContext(fs.readFileSync(require.resolve("../../src/helpers/parakeetWorker"), "utf8"), {
    require: Object.assign((name) => modules[name], { main }),
    module: main,
    process: worker,
    performance,
    setTimeout: (start) => (timer = start),
    clearTimeout: () => (timer = null),
    Buffer,
  });
  const ask = async (message) => {
    const reply = once(replies, "reply");
    worker.emit("message", { ffmpeg: program, gpu: { cuda: true }, queuedEpochMs: 1, ...message });
    return (await reply)[0];
  };
  return {
    worker,
    children,
    priorities,
    ask,
    // The pause after a text is over.
    startNext: () => timer?.(),
    // Sends a live recording in five pieces. `at` has work for the start, right before a piece
    // or right before the end.
    async live(at = {}) {
      const reply = once(replies, "reply");
      at.start?.();
      worker.emit("message", {
        live: true,
        ffmpeg: program,
        gpu: { cuda: true },
        queuedEpochMs: 1,
      });
      const size = Math.ceil(sound.length / 5);
      for (let i = 0; i < 5; i++) {
        at[i]?.();
        worker.emit("message", { chunk: sound.subarray(i * size, (i + 1) * size) });
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      at.finish?.();
      worker.emit("message", { finish: true });
      return (await reply)[0];
    },
  };
}

let expected;
test("a recording takes the FFmpeg that already waits, and the next one starts after its text", async (t) => {
  const { children, priorities, ask, live, startNext } = startWorker();
  t.after(() => children.forEach((child) => child.kill("SIGKILL")));
  assert.equal(children.length, 1, "it starts with the worker");
  if (process.platform === "win32") {
    assert.deepEqual(priorities, [[children[0].pid, os.constants.priority.PRIORITY_ABOVE_NORMAL]]);
  }
  // Another file goes through FFmpeg's own reader, as before.
  const file = path.join(dir, "upload.webm");
  fs.writeFileSync(file, sound);
  const upload = await ask({ input: file });
  expected = upload.text;
  assert.equal(expected.split(" ").length, 2, "two windows");
  assert.deepEqual(
    children.map((child) => child.input),
    ["pipe:0", file]
  );
  assert.equal(upload.timing.ffmpegWaited, undefined);
  startNext();
  assert.equal(children.length, 2, "one waits already");

  const first = await live();
  assert.equal(first.text, expected);
  assert.equal(first.timing.ffmpegWaited, true);
  assert.equal(children.length, 2, "no start during the recording or right after its text");
  startNext();
  assert.equal(children.length, 3);

  const whole = await ask({ input: recording });
  assert.equal(whole.text, expected);
  assert.equal(whole.timing.ffmpegWaited, true);
  assert.equal(children.length, 3);

  // A recording right after a text finds none and starts its own.
  const quick = await live();
  assert.equal(quick.text, expected);
  assert.equal(quick.timing.ffmpegWaited, false);
  assert.equal(children.length, 4);
});

test("a waiting FFmpeg that ended is not used", async (t) => {
  const { children, live, ask, startNext } = startWorker();
  t.after(() => children.forEach((child) => child.kill("SIGKILL")));
  children[0].kill("SIGKILL");
  await once(children[0], "exit");
  const { text, timing } = await live();
  assert.equal(text, expected);
  assert.equal(timing.ffmpegWaited, false);
  startNext();
  children.at(-1).kill("SIGKILL");
  await once(children.at(-1), "exit");
  assert.equal((await ask({ input: recording })).text, expected);
});

test("a waiting FFmpeg that dies when a live recording takes it gives no part of a text", async (t) => {
  for (const moment of ["start", 0, 1, 4]) {
    const { children, live, ask } = startWorker();
    t.after(() => children.forEach((child) => child.kill("SIGKILL")));
    const { text, error } = await live({ [moment]: () => children[0].kill("SIGKILL") });
    assert.equal(text, undefined, String(moment));
    assert.match(error, /FFmpeg could not read/);
    // After an error the app sends the whole recording.
    assert.equal((await ask({ input: recording })).text, expected, String(moment));
  }
});

test("a waiting FFmpeg that dies when a whole recording takes it is replaced, with one text", async (t) => {
  for (const ms of [-1, 0, 5, 20, 40]) {
    const { children, ask } = startWorker();
    t.after(() => children.forEach((child) => child.kill("SIGKILL")));
    if (ms < 0) children[0].kill("SIGKILL");
    const reply = ask({ input: recording });
    if (ms === 0) children[0].kill("SIGKILL");
    if (ms > 0) setTimeout(() => children[0].kill("SIGKILL"), ms);
    const { text, error, timing } = await reply;
    assert.equal(error, undefined);
    assert.equal(text, expected, `${ms} ms`);
    assert.equal(timing.ffmpegWaited, true);
    if (ms <= 0) assert.equal(children[1].input, recording, "read once more, from the file");
  }
});

test("a file that is no recording of ours goes through FFmpeg's own reader", async (t) => {
  const { children, ask } = startWorker();
  t.after(() => children.forEach((child) => child.kill("SIGKILL")));
  // FFmpeg must jump in this file, since its index is at the end.
  const file = path.join(dir, "foreign.audio");
  run("-i", recording, "-c:a", "aac", "-f", "mp4", file);
  assert.equal((await ask({ input: file })).text.split(" ").length, 2);
  assert.equal(children.at(-1).input, file);
  // A damaged recording gives an error, no text.
  const damaged = path.join(dir, "damaged.audio");
  fs.writeFileSync(damaged, sound.subarray(0, 40));
  const { error } = await ask({ input: damaged });
  assert.match(error, /FFmpeg could not read/);
  assert.deepEqual(
    children.map((child) => child.input),
    ["pipe:0", file, damaged]
  );
});

test("before an update no FFmpeg waits, also after a recording that still runs", async (t) => {
  const { children, ask, live, startNext } = startWorker();
  t.after(() => children.forEach((child) => child.kill("SIGKILL")));
  // Once it reads its input, FFmpeg does not obey a normal kill on macOS and Linux.
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal((await ask({ stopFfmpeg: true })).ffmpegStopped, true);
  assert.ok(children[0].signalCode || children[0].exitCode !== null, "it has ended");
  assert.equal((await live()).text, expected, "a recording still works");
  startNext();
  assert.equal(children.length, 2, "no new one waits");
});

test("the waiting FFmpeg ends with the worker", async (t) => {
  const { worker, children } = startWorker();
  t.after(() => children[0].kill("SIGKILL"));
  const exit = once(worker, "exit");
  const closed = once(children[0], "close");
  // By then FFmpeg reads its input and does not obey a normal kill on macOS and Linux.
  await new Promise((resolve) => setTimeout(resolve, 500));
  worker.emit("disconnect");
  await exit;
  assert.equal(children[0].killed, true);
  await closed;
});

test("an FFmpeg that can't start does not end the worker", async () => {
  const missing = path.join(dir, "no-such-ffmpeg");
  const { children, ask, startNext } = startWorker({ program: missing });
  await once(children[0], "error");
  assert.match((await ask({ input: recording })).error, /no-such-ffmpeg/);
  startNext();
  // Windows can refuse the start itself.
  const refused = startWorker({
    spawn() {
      throw new Error("spawn UNKNOWN");
    },
  });
  assert.match((await refused.ask({ input: recording })).error, /UNKNOWN/);
});
