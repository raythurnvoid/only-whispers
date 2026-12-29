const test = require("node:test");
const { EventEmitter } = require("node:events");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { CudaSpeech, MODEL, REVISION } = require("../../src/helpers/cudaSpeech");
const { spawnSync } = require("node:child_process");
const { getFFmpegPath } = require("../../src/helpers/ffmpegUtils");
const { LocalSpeechModel } = require("../../src/helpers/localModel");

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cuda-speech-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // Only Windows x64 has these parts. Build them on every system.
  const { platform, arch } = process;
  Object.defineProperty(process, "platform", { value: "win32" });
  Object.defineProperty(process, "arch", { value: "x64" });
  const model = new LocalSpeechModel(dir);
  Object.defineProperty(process, "platform", { value: platform });
  Object.defineProperty(process, "arch", { value: arch });
  t.mock.method(model.cleanup, "checkGpu", async () => ({}));
  t.mock.method(model.gpu, "warm", () => {});
  model.getDictionary = () => [];
  return model;
}

function fakeWorker(t, model, send) {
  const worker = new EventEmitter();
  worker.ref = worker.unref = () => {};
  worker.channel = { ref() {}, unref() {} };
  worker.kill = t.mock.fn();
  worker.send = t.mock.fn((message) => send(worker, message));
  t.mock.method(model, "getWorker", () => (model.worker = worker));
  return worker;
}

test("a PC without a supported card keeps Parakeet, also after Kiita was used", async (t) => {
  const model = await setup(t);
  model.cleanup.checkGpu.mock.mockImplementation(async () => ({ unsupported: "driver" }));
  const prepare = t.mock.method(model.cuda, "prepare", async () => {});
  const files = t.mock.method(model, "installFiles", async () => {});
  await model.cuda.select("kiita");
  await model.install();
  assert.equal(model.usesCuda, false);
  assert.equal(files.mock.callCount(), 1);
  assert.equal(prepare.mock.callCount(), 0);
});

test("a card that is gone never leaves Speech at Starting when the choice can't be saved", async (t) => {
  const model = await setup(t);
  await model.cuda.select("kiita");
  model.cleanup.checkGpu.mock.mockImplementation(async () => ({ unsupported: "gpu" }));
  t.mock.method(model.cuda, "select", async () => {
    throw new Error("ENOSPC");
  });
  const files = t.mock.method(model, "installFiles", async () => {
    throw new Error("ENOSPC");
  });
  await assert.rejects(model.install(), /ENOSPC/);
  assert.equal((await model.getStatus()).state, "error", "Settings shows Try again");
  files.mock.mockImplementation(async () => {});
  await model.install();
  assert.equal(files.mock.callCount(), 2);
  assert.equal(model.usesCuda, false, "Parakeet writes the next text");
});

test("the old model works until Kiita gave its first text", async (t) => {
  const model = await setup(t);
  const { cuda, gpu } = model;
  const saved = () => new CudaSpeech(model.userDataPath, model.cleanup).selected;
  t.mock.method(model, "installedModel", async () => ({ directory: "old", model: "parakeet" }));
  const downloaded = Promise.withResolvers();
  t.mock.method(cuda, "prepare", async () => {
    cuda.download = { bytes: 42, total: 100 };
    await downloaded.promise;
    cuda.download = null;
  });
  const started = Promise.withResolvers();
  t.mock.method(cuda, "start", async () => {
    await started.promise;
    cuda.ready = true;
  });
  const stop = t.mock.method(gpu, "stop", async () => {});
  let text = "";
  const decode = t.mock.method(model, "decode", async () => ({ text }));
  const source = async () => (await model.transcribe("file")).source ?? "parakeet";
  const turn = () => new Promise(setImmediate);

  const install = model.install();
  await turn();
  assert.deepEqual(await model.getStatus(), {
    state: "downloading",
    percent: 42,
    problem: undefined,
    usable: true,
    provider: "parakeet",
    retries: false,
  });
  assert.equal(model.cleanup.speechUsesRuntime(), true, "Remove must not take the files now");
  assert.equal(gpu.canStart(), true);
  assert.equal(await source(), "parakeet");

  // The old GPU model leaves the card only after the active recording.
  const recording = Promise.withResolvers();
  decode.mock.mockImplementationOnce(() => recording.promise);
  const active = model.transcribe("file");
  await turn();
  downloaded.resolve();
  await turn();
  assert.equal(stop.mock.callCount(), 0);
  recording.resolve({ text: "old" });
  await active;
  await turn();
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(gpu.canStart(), false, "Kiita gets the card");
  assert.equal(await source(), "parakeet");
  assert.equal((await model.getStatus()).state, "starting");

  started.resolve();
  assert.deepEqual(await install, {
    state: "ready",
    percent: undefined,
    problem: undefined,
    usable: false,
    provider: "kiita",
    retries: true,
  });
  assert.equal(await source(), "kiita");
  assert.equal(saved(), "parakeet", "silence proves nothing");
  text = "ok";
  assert.equal(await source(), "kiita");
  assert.equal(saved(), "kiita");
});

test("Kiita's first recording fails: the old model writes it, and Try again starts Kiita", async (t) => {
  const model = await setup(t);
  const { cuda } = model;
  t.mock.method(model, "installedModel", async () => ({ directory: "old" }));
  t.mock.method(cuda, "prepare", async () => {});
  t.mock.method(model.cleanup, "checkRuntime", async () => false);
  t.mock.method(cuda, "start", async () => {
    running(t, cuda);
  });
  const decode = async (_input, _ffmpeg, _live, _signal, directory) => {
    if (directory === cuda.directory) {
      throw Object.assign(new Error("no text"), { code: "NO_TRANSCRIPT" });
    }
    return { text: "old" };
  };
  t.mock.method(model, "decode", decode);
  await model.install();
  assert.equal((await model.transcribe("file")).text, "old");
  assert.equal(cuda.ready, false);
  assert.deepEqual(await model.getStatus(), {
    state: "error",
    percent: undefined,
    problem: "runtime",
    usable: true,
    provider: "parakeet",
    retries: false,
  });

  await model.install();
  assert.equal(model.usesCuda, true);
  // A live recording is sent again as a whole, so its error has no code that says "no text".
  const live = model.startRecording().finish();
  await assert.rejects(live, (error) => !error.code && /first recording/.test(error.message));
  assert.equal((await model.transcribe("file")).text, "old");

  await cuda.select("kiita");
  cuda.ready = true;
  await assert.rejects(model.transcribe("file"), { code: "NO_TRANSCRIPT" });
  assert.equal(model.usesCuda, true, "after its first text, Kiita stays");
});

test("a new install gets only Kiita, and says what went wrong", async (t) => {
  const model = await setup(t);
  const { cuda } = model;
  const parakeet = t.mock.method(model, "installFiles", async () => assert.fail());
  const fetched = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 503 }));
  await assert.rejects(model.install(), /HTTP 503/);
  assert.match(fetched.mock.calls[0].arguments[0], /kiita-nano-gguf/);
  assert.equal(model.usesCuda, true);
  const status = await model.getStatus();
  assert.equal(status.state, "error");
  assert.equal(status.problem, "download");
  assert.equal(status.usable, false);
  t.mock.method(cuda, "prepare", async () => {});
  t.mock.method(cuda, "start", async () => {
    cuda.problem = "memory";
    throw new Error("Not enough free NVIDIA memory for speech.");
  });
  await assert.rejects(model.install(), /memory/);
  assert.equal((await model.getStatus()).problem, "memory");
  assert.equal(parakeet.mock.callCount(), 0);
});

test("a choice of Kiita that could not be saved waits for Try again", async (t) => {
  const model = await setup(t);
  t.mock.method(model.cuda, "select", async () => {
    throw new Error("ENOSPC");
  });
  t.mock.method(model.cleanup, "checkRuntime", async () => false);
  await assert.rejects(model.install(), /ENOSPC/);
  const { state, problem, usable, retries } = await model.getStatus();
  assert.deepEqual({ state, usable, retries }, { state: "error", usable: false, retries: false });
  assert.equal(problem, "download", "nothing is installed yet");
  assert.equal(await model.warm(), false, "a dictation does not start it");
});

test("Kiita takes the place of Nano only when its model and the CUDA files are on the PC", async (t) => {
  const { cuda, cleanup, userDataPath } = await setup(t);
  await cuda.select("nano");
  assert.equal(new CudaSpeech(userDataPath, cleanup).selected, "parakeet");
  await fs.mkdir(path.dirname(cuda.oldModel));
  await fs.writeFile(cuda.oldModel, "model");
  assert.equal(new CudaSpeech(userDataPath, cleanup).selected, "parakeet");
  await fs.mkdir(cleanup.directory, { recursive: true });
  await fs.writeFile(cleanup.executable, "");
  assert.equal(new CudaSpeech(userDataPath, cleanup).selected, "kiita");
});

test("a download fetches the model and lets cleanup install the shared CUDA files", async (t) => {
  const { cuda, cleanup } = await setup(t);
  const fetched = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 503 }));
  const install = t.mock.method(cleanup, "installRuntime", async () => {});
  await assert.rejects(cuda.prepare(), /HTTP 503/);
  assert.match(fetched.mock.calls[0].arguments[0], /kiita-nano-gguf\/resolve\/3be067a8/);
  assert.equal(install.mock.callCount(), 0);
  // An older copy with wrong bytes is not trusted.
  await fs.mkdir(path.dirname(cuda.oldModel));
  await fs.writeFile(cuda.oldModel, "wrong bytes");
  await assert.rejects(cuda.prepare(), /HTTP 503/);
  assert.equal(fetched.mock.callCount(), 2);
  assert.equal(await fs.readFile(cuda.oldModel, "utf8"), "wrong bytes", "0.1.57 keeps its file");
});

test("Kiita receives the full saved list, refreshed between recordings", async (t) => {
  const model = await setup(t);
  let entries = Array.from({ length: 300 }, (_, i) => String(i));
  model.getDictionary = t.mock.fn(() => entries);
  t.mock.method(
    model,
    "decode",
    async (_input, _ffmpeg, _live, _signal, _dir, gpu, _timing, terms) => {
      assert.deepEqual(gpu, { cuda: true });
      assert.ok(terms.equals(Buffer.from(entries.join("\n"))));
      return { text: "ok" };
    }
  );
  model.cuda.selected = "kiita";
  model.cuda.ready = true;
  for (let i = 0; i < 2; i++) {
    const timing = {};
    const reply = await model.run("file", undefined, timing, true);
    assert.equal(reply.source, "kiita");
    assert.equal(reply.model, MODEL);
    assert.equal(reply.modelRevision, REVISION);
    assert.equal(timing.speechModel, reply.model);
    assert.equal(timing.speechRevision, reply.modelRevision);
    entries = [String(entries.length)];
  }
  assert.equal(model.getDictionary.mock.callCount(), 2);
});

test("a long first start holds a recording for 30 seconds, and a cancel ends the wait", async (t) => {
  const model = await setup(t);
  const { cuda } = model;
  cuda.selected = "kiita";
  t.mock.method(cuda, "prepare", async () => {});
  const started = Promise.withResolvers();
  const start = t.mock.method(cuda, "start", async () => {
    await started.promise;
    cuda.ready = true;
  });
  const idle = model.queue;
  const warm = model.warm();
  assert.equal(model.queue, idle, "the start does not hold the speech queue");
  const controller = new AbortController();
  const cancelled = model.transcribe("file", { signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waiting = model.transcribe("file");
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(29999);
  t.mock.timers.tick(1);
  await assert.rejects(waiting, /still starting/);
  assert.equal(start.mock.callCount(), 1, "the same start goes on");
  started.resolve();
  assert.equal(await warm, true);
});

test("a start does not hold a recording longer, also right after a stopped start", async (t) => {
  const model = await setup(t);
  const { cuda } = model;
  const gate = Promise.withResolvers();
  t.mock.method(cuda, "prepare", async () => {});
  t.mock.method(cuda, "start", async () => {
    await gate.promise;
    if (cuda.closing) throw new Error("GPU speech was stopped.");
    cuda.ready = true;
  });
  await cuda.select("kiita");
  const start = assert.rejects(model.startCuda(), /was stopped/);
  await new Promise(setImmediate);
  await cuda.close();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const text = assert.rejects(model.transcribe("file"), /still starting/);
  await new Promise(setImmediate);
  t.mock.timers.tick(30000);
  await text;
  gate.resolve();
  await start;
  await model.startCuda();
  assert.equal(cuda.ready, true);
});

test("a start that fails on a damaged CUDA file downloads it once and starts again", async (t) => {
  const model = await setup(t);
  const { cuda, cleanup } = model;
  await cuda.select("kiita");
  const check = t.mock.method(cleanup, "checkRuntime", async () => cleanup.damaged);
  t.mock.method(cuda, "hasModel", () => true);
  let downloads = 0;
  t.mock.method(cuda, "prepare", async () => {
    if (!cleanup.damaged) return;
    downloads++;
    // The installer ends the program that uses the old files.
    await cleanup.stopSpeech();
    cleanup.damaged = false;
  });
  let failures = 2;
  t.mock.method(cuda, "start", async () => {
    if (cuda.closing) throw new Error("GPU speech was stopped.");
    if (failures-- > 0) throw new Error("CUDA speech startup failed.");
    running(t, cuda);
  });
  await assert.rejects(model.startCuda(), /startup failed/);
  assert.equal(downloads, 0, "good files are not downloaded again");
  cuda.problem = undefined;
  check.mock.mockImplementation(async () => (cleanup.damaged = true));
  await model.startCuda();
  assert.equal(downloads, 1);
  assert.equal(cuda.ready, true);
  assert.equal(cuda.problem, undefined);
  // The program ended in a recording: look at the files before the next start.
  cuda.ready = false;
  cuda.problem = "runtime";
  await model.startCuda();
  assert.equal(downloads, 2);
  // Cleanup found the damage: it stops speech, puts the new files in place and starts it again.
  assert.equal(await cleanup.stopSpeech(), true);
  cleanup.damaged = false;
  cuda.ready = false;
  cleanup.startSpeech();
  await model.cudaStart;
  assert.equal(cuda.ready, true);
  assert.equal(downloads, 2);
});

test("a failed recording keeps its worker, and a late text keeps its own ID", async (t) => {
  const model = await setup(t);
  const late = Promise.withResolvers();
  t.mock.method(model.cuda, "decode", () => late.promise);
  t.mock.method(model, "retireWorker", async () => {});
  model.cuda.selected = "kiita";
  model.cuda.ready = true;
  const worker = fakeWorker(t, model, (worker) => {
    worker.emit("message", { cudaPcm: Buffer.alloc(1280), cudaId: 7 });
    worker.emit("message", { error: "FFmpeg failed" });
  });
  await assert.rejects(model.transcribe("file"), /FFmpeg failed/);
  worker.send = t.mock.fn();
  late.resolve("late");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(worker.send.mock.calls[0].arguments[0], { cudaResult: 7, text: "late" });
  assert.equal(worker.kill.mock.callCount(), 0);
  worker.send = () => worker.emit("message", { text: "ok" });
  assert.equal((await model.transcribe("file")).text, "ok");
});

test("a cancel leaves Kiita running", async (t) => {
  const model = await setup(t);
  model.cuda.selected = "kiita";
  model.cuda.ready = true;
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  t.mock.method(model.cuda, "decode", () => {
    started.resolve();
    return reply.promise;
  });
  const stop = t.mock.method(model.cuda, "stop");
  fakeWorker(t, model, (worker) => worker.emit("message", { cudaPcm: Buffer.alloc(1280) }));
  const controller = new AbortController();
  const run = model.transcribe("file", { signal: controller.signal });
  await started.promise;
  controller.abort();
  await assert.rejects(run, { name: "AbortError" });
  reply.resolve("late");
  assert.equal(stop.mock.callCount(), 0);
  assert.equal(model.cuda.ready, true, "the next recording needs no new start");
  assert.equal(model.cuda.problem, undefined);
});

test("a new worker that can't start after a cancel does not hold up the next recording", async (t) => {
  const model = await setup(t);
  model.cuda.selected = "kiita";
  model.cuda.ready = true;
  const started = Promise.withResolvers();
  fakeWorker(t, model, started.resolve);
  model.workerDirectory = model.cuda.directory;
  model.workerUsesGpu = true;
  const live = model.startRecording(true);
  await started.promise;
  model.getWorker.mock.mockImplementation(() => {
    throw new Error("spawn UNKNOWN");
  });
  live.cancel();
  await model.queue;
  await new Promise(setImmediate);
  assert.equal(model.getWorker.mock.callCount(), 2);
});

test("the next FFmpeg waits in the worker, also after a cancel, but not after the stop for an update", async (t) => {
  const model = await setup(t);
  model.cuda.selected = "kiita";
  model.cuda.ready = true;
  t.mock.method(model.cuda, "decode", async () => "Text.");
  t.after(() => model.worker?.kill());
  const made = spawnSync(
    getFFmpegPath(),
    "-v error -f lavfi -i sine=duration=1 -c:a libopus -f webm pipe:1".split(" ")
  );
  assert.equal(made.status, 0, String(made.stderr));
  const ffmpegWaited = async (audio) => {
    const recordingId = crypto.randomUUID();
    assert.equal((await model.transcribe(audio, { recordingId })).text, "Text.");
    const file = path.join(model.userDataPath, "logs", "dictation-timing.jsonl");
    for (;;) {
      const rows = await fs.readFile(file, "utf8").catch(() => "");
      const row = rows.split("\n").find((line) => line.includes(recordingId));
      if (row) return JSON.parse(row).ffmpegWaited;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const cancelInWorker = async (worker) => {
    const before = worker.listenerCount("message");
    const live = model.startRecording(true);
    while (worker.listenerCount("message") === before) await new Promise(setImmediate);
    live.cancel();
    await model.queue;
    await new Promise(setImmediate);
  };
  const first = model.getWorker(model.cuda.directory, true);
  assert.equal(await ffmpegWaited(made.stdout), true);

  await cancelInWorker(first);
  const second = model.worker;
  assert.ok(second && second !== first, "a new worker runs before the next recording");
  assert.equal(await ffmpegWaited(made.stdout), true);

  await model.stopWaitingFfmpeg();
  assert.equal(await ffmpegWaited(made.stdout), false, "a recording still works");
  // Kiita stops at the same time (stopGpuSpeech). Then a cancel starts nothing.
  model.cuda.ready = false;
  t.mock.method(model, "waitForCuda", async () => {});
  const start = t.mock.method(model, "startCuda", async () => {});
  await cancelInWorker(second);
  assert.equal(start.mock.callCount(), 0);
  assert.ok(model.worker === null);
  await model.stopWaitingFfmpeg();
});

// A running program: `line` is its next answer, undefined when it has ended.
function running(t, cuda, line) {
  const child = { stdin: { write: t.mock.fn(), end: t.mock.fn() }, kill: t.mock.fn() };
  Object.assign(cuda, { child, ready: true, lines: { next: async () => ({ value: line }) } });
  return child;
}

async function recovery(t, line) {
  const model = await setup(t);
  const { cuda, cleanup } = model;
  cuda.selected = "kiita";
  running(t, cuda, line);
  t.mock.method(model, "retireWorker", async () => {});
  t.mock.method(cleanup, "checkRuntime", async () => false);
  t.mock.method(cuda, "prepare", async () => {});
  t.mock.method(cuda, "hasModel", () => true);
  t.mock.method(cuda, "start", async (step) => {
    step("copyMs");
    step("readyMs");
    running(t, cuda, "OUT 6f6b");
  });
  return model;
}

test("idle loss starts once and waits for close outside the speech queue", async (t) => {
  const model = await recovery(t);
  const { cuda, cleanup } = model;
  const old = cuda.child;
  model.queue = new Promise(() => {});
  model.logger = { warn: t.mock.fn() };
  const closed = Promise.withResolvers();
  cuda.closed = closed.promise;
  cuda.fail(old);
  cuda.fail(old);
  assert.ok(model.cudaStart, "idle loss starts recovery at once");
  await new Promise(setImmediate);
  assert.equal(cuda.start.mock.callCount(), 0, "wait for the old process");
  closed.resolve();
  await model.cudaStart;
  cuda.fail(old);
  assert.equal(cuda.ready, true, "late close cannot stop the new process");
  assert.equal(cuda.start.mock.callCount(), 1);
  assert.equal(cleanup.checkRuntime.mock.callCount(), 0, "skip the shared hash on recovery");
  const log = model.logger.warn.mock.calls;
  assert.equal(log.length, 1);
  assert.equal(log[0].arguments[0], "Speech stopped and was started again");
  const data = log[0].arguments[1];
  assert.equal(data.reason, "exit");
  for (const key of ["filesMs", "closeMs", "memoryMs", "copyMs", "readyMs", "ms"])
    assert.ok(Number.isFinite(data[key]), key);
});

test("a normal start logs only if it takes over five seconds", async (t) => {
  const model = await recovery(t);
  const { cuda } = model;
  const warn = t.mock.fn();
  model.logger = { warn };
  let now = 0;
  t.mock.method(Date, "now", () => now);
  for (const ms of [5000, 5001]) {
    await cuda.stop();
    cuda.prepare.mock.mockImplementation(async () => {
      now += ms;
    });
    await model.startCuda();
  }
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(warn.mock.calls[0].arguments[0], "Speech took long to start");
  assert.equal(warn.mock.calls[0].arguments[1].reason, "slow");
  assert.equal(warn.mock.calls[0].arguments[1].filesMs, 5001);
});

test("closing during recovery leaves the log quiet", async (t) => {
  const model = await recovery(t);
  const { cuda } = model;
  model.logger = { warn: t.mock.fn() };
  cuda.start.mock.mockImplementation(async () => {
    await cuda.close();
    throw Error("GPU speech was stopped.");
  });
  cuda.fail(cuda.child);
  await assert.rejects(model.cudaStart, /stopped/);
  assert.equal(model.logger.warn.mock.callCount(), 0, "no warning on close");
});

test("quit during a file check cannot start a repair or log a failure", async (t) => {
  const model = await recovery(t);
  const { cuda, cleanup } = model;
  model.logger = { warn: t.mock.fn() };
  cuda.start.mock.mockImplementationOnce(async () => {
    throw Error("GPU unavailable");
  });
  cleanup.checkRuntime.mock.mockImplementation(async () => {
    cuda.controller.abort();
    await cuda.close();
    return true;
  });
  cuda.fail(cuda.child);
  await model.cudaStart.catch(() => {});
  assert.equal(cuda.prepare.mock.callCount(), 1, "quit prevents a second start");
  assert.equal(model.logger.warn.mock.callCount(), 0);
});

test("a broken draft starts recovery and only a final text allows another restart", async (t) => {
  const model = await recovery(t, "bad");
  const { cuda } = model;
  const pcm = Buffer.alloc(1280);
  const terms = Buffer.alloc(0);
  await assert.rejects(cuda.decode(pcm, terms, true), /Invalid/);
  await model.cudaStart;
  assert.equal(cuda.start.mock.callCount(), 1, "bad draft starts recovery");
  await cuda.decode(pcm, terms, true);
  cuda.lines.next = async () => ({ value: "OUT " });
  await cuda.decode(pcm, terms);
  cuda.fail(cuda.child);
  assert.equal(model.cudaStart, null, "draft and silence do not allow another restart");
  await model.startCuda();
  await cuda.decode(pcm, terms);
  cuda.fail(cuda.child);
  assert.ok(model.cudaStart, "speech allows recovery again");
  await model.cudaStart;
});

test("a final timeout starts recovery and a failed start still checks the shared files", async (t) => {
  const model = await recovery(t);
  const { cuda, cleanup } = model;
  model.logger = { warn: t.mock.fn() };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ended = Promise.withResolvers();
  cuda.lines.next = () => ended.promise;
  cuda.child.kill.mock.mockImplementation(() => ended.resolve({}));
  cuda.start.mock.mockImplementationOnce(async () => {
    throw Error("GPU unavailable");
  });
  const final = cuda.decode(Buffer.alloc(1280), Buffer.alloc(0), false, true);
  t.mock.timers.tick(14000);
  const restart = model.cudaStart;
  await assert.rejects(final, /stopped/);
  await assert.rejects(restart, /GPU unavailable/);
  assert.equal(cuda.start.mock.callCount(), 1);
  assert.equal(cleanup.checkRuntime.mock.callCount(), 1);
  assert.equal(model.logger.warn.mock.callCount(), 1);
  const [message, data] = model.logger.warn.mock.calls[0].arguments;
  assert.equal(message, "Speech could not start");
  assert.equal(data.problem, "runtime");
  assert.equal(data.error, "GPU unavailable");
  assert.ok(Number.isFinite(data.ms));
  assert.equal(data.reason, "timeout");
  assert.equal(data.failedAt, "memoryMs");
});

test("planned stops, quit, trial, repair, model switch and startup failure do not restart", async (t) => {
  for (const action of ["stop", "close", "quit", "trial", "repair", "switch", "startup"]) {
    const model = await recovery(t);
    const { cuda, cleanup } = model;
    const old = cuda.child;
    if (action === "stop") await cuda.stop();
    if (action === "close") await cuda.close();
    if (action === "quit") cuda.controller.abort();
    if (action === "trial") cuda.trial = true;
    if (action === "repair") cleanup.runtimeInstall = Promise.resolve();
    if (action === "switch") cuda.selected = "parakeet";
    if (action === "startup") cuda.ready = false;
    cuda.fail(old);
    assert.ok(!model.cudaStart, action);
  }
});

for (const cancel of [false, true]) {
  test(`file retry shares the live restart, cancel = ${cancel}`, async (t) => {
    const model = await recovery(t);
    const { cuda } = model;
    const closed = Promise.withResolvers();
    cuda.closed = closed.promise;
    fakeWorker(t, model, (worker, { finish, live, cudaResult, text }) => {
      if (cudaResult) worker.emit("message", { text });
      else if (finish || !live) worker.emit("message", { cudaPcm: Buffer.alloc(1280), cudaId: 1 });
    });
    const live = model.startRecording();
    const given = assert.rejects(live.finish(), { name: "AbortError" });
    await new Promise(setImmediate);
    const restart = model.cudaStart;
    assert.ok(restart, "live loss started recovery before the file retry");
    // The live sound waits for the restart. After 15 s the renderer sends the file instead.
    live.cancel();
    await given;
    const controller = new AbortController();
    const deliver = t.mock.fn();
    const saved = model.transcribe("file", { signal: controller.signal }).then(deliver);
    await new Promise(setImmediate);
    assert.equal(model.cudaStart, restart);
    if (cancel) {
      controller.abort();
      await assert.rejects(saved, { name: "AbortError" });
    }
    closed.resolve();
    await restart;
    if (!cancel) await saved;
    assert.equal(cuda.start.mock.callCount(), 1);
    assert.equal(cuda.child.stdin.write.mock.callCount(), cancel ? 0 : 1);
    assert.equal(deliver.mock.callCount(), cancel ? 0 : 1);
  });
}

test("a saved retry cannot hold up the repair it needs", async (t) => {
  const model = await recovery(t);
  const { cuda, cleanup } = model;
  model.logger = { warn: t.mock.fn() };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const queued = Promise.withResolvers();
  const wait = model.waitForCuda.bind(model);
  t.mock.method(model, "waitForCuda", (signal) => {
    queued.resolve();
    return wait(signal);
  });
  cuda.start.mock.mockImplementationOnce(async () => {
    throw Error("broken file");
  });
  cleanup.checkRuntime.mock.mockImplementation(async () => (cleanup.damaged = true));
  cuda.prepare.mock.mockImplementation(async () => {
    if (!cleanup.damaged) return;
    await queued.promise;
    await cleanup.stopSpeech();
    cleanup.damaged = false;
  });
  fakeWorker(t, model, (worker) => worker.emit("message", { text: "ok" }));
  cuda.fail(cuda.child);
  const saved = model.transcribe("file");
  await queued.promise;
  await new Promise(setImmediate);
  t.mock.timers.tick(30000);
  const result = await saved.catch(() => null);
  await model.cudaStart;
  assert.equal(result?.text, "ok", "repair finishes before the saved retry times out");
  assert.equal(model.logger.warn.mock.callCount(), 1);
  assert.equal(
    model.logger.warn.mock.calls[0].arguments[0],
    "Speech stopped and was started again"
  );
});

for (const fail of [false, true]) {
  test(`live timing only logs the three offsets from release, failure = ${fail}`, async (t) => {
    const model = await recovery(t, fail ? "bad" : "OUT 6f6b");
    // Nothing restarts during a repair of the files, so the lost sound is not sent again.
    model.cleanup.runtimeInstall = Promise.resolve();
    const { writeDictationTiming } = require("../../src/helpers/startTimingLog");
    t.mock.method(Date, "now", () => 1100);
    fakeWorker(t, model, (worker, { chunk, finish, cudaResult, text }) => {
      if (chunk) worker.emit("message", { written: true, writtenAt: 990 });
      if (finish)
        worker.emit("message", {
          cudaPcm: Buffer.alloc(1280),
          cudaId: 1,
          ffmpegClosedEpochMs: 1020,
        });
      if (cudaResult) worker.emit("message", { text, timing: { ffmpegClosedEpochMs: 1020 } });
    });
    const recordingId = crypto.randomUUID();
    const live = model.startRecording(true, recordingId);
    await live.write(Buffer.alloc(1280));
    if (fail) await assert.rejects(live.finish(1000), /Invalid/);
    else await live.finish(1000);
    await model.cudaStart;
    // Wait for the log queue to finish the first row.
    await writeDictationTiming(model.userDataPath, { recordingId, speech: "batch" });
    const log = path.join(model.userDataPath, "logs", "dictation-timing.jsonl");
    const row = JSON.parse((await fs.readFile(log, "utf8")).split("\n")[0]);
    assert.equal(row.lastAudioMs, -10);
    assert.equal(row.ffmpegClosedMs, 20);
    assert.equal(row.sentToKiitaMs, 100);
    assert.equal(row.lastAudioEpochMs, undefined);
    assert.equal(row.ffmpegClosedEpochMs, undefined);
  });
}

test("a lost card checks Qwen at once, and a hard failure schedules its retry", async (t) => {
  const model = await recovery(t);
  const { cuda, cleanup } = model;
  const turn = () => new Promise(setImmediate);
  cleanup.controller = new AbortController();
  cleanup.connection = {};
  const complete = t.mock.method(cleanup, "complete", async () => {});
  await cleanup.prime("rules", ["example"]);
  const waking = cleanup.prime("rules", ["example"]);
  assert.equal(complete.mock.callCount(), 2, "one call for each recording");
  assert.equal(cleanup.isReady(), true, "a normal call does not hold Qwen back");
  await waking;
  const checked = Promise.withResolvers();
  complete.mock.mockImplementation(() => checked.promise);
  cuda.fail(cuda.child);
  assert.equal(complete.mock.callCount(), 3, "without a new recording");
  const { arguments: sent } = complete.mock.calls[2];
  assert.deepEqual([sent[1], sent[6]], ["rules", ["example"]], "the rules stay in memory");
  assert.equal(cleanup.isReady(), false, "do not wait behind the check");
  checked.resolve();
  await turn();
  assert.equal(cleanup.isReady(), true);
  await model.cudaStart;

  // A check still runs. The next recording checks again.
  cleanup.connection.checking = true;
  cuda.fail(cuda.child);
  assert.equal(complete.mock.callCount(), 3);
  cleanup.connection.checking = false;
  const checking = cleanup.prime("rules");
  assert.equal(cleanup.isReady(), false);
  await checking;
  await cleanup.prime("rules");
  assert.equal(complete.mock.callCount(), 5);
  assert.equal(cleanup.isReady(), true);
  await model.startCuda();

  complete.mock.mockImplementation(async () => {
    throw Error("offline");
  });
  cuda.fail(cuda.child);
  await turn();
  assert.equal(cleanup.connection, null, "hard failure stops Qwen");
  assert.ok(cleanup.retryAt <= Date.now(), "it starts again at once");
  assert.equal(cleanup.retries, 0, "the normal waits are still to come");
  await cleanup.shutdown();
});

test("a cancelled, old or rejected Qwen check never stops the runner", async (t) => {
  for (const reason of ["abort", "shutdown", "400", "changed"]) {
    const { cleanup } = await setup(t);
    cleanup.controller = new AbortController();
    cleanup.connection = { checkAfterLoss: true };
    const stop = t.mock.method(cleanup, "stop");
    t.mock.method(cleanup, "complete", async () => {
      if (reason === "abort") cleanup.controller.abort();
      if (reason === "shutdown") cleanup.shuttingDown = true;
      if (reason === "changed") cleanup.connection = {};
      throw Object.assign(Error(reason), { runnerFailure: reason !== "400" });
    });
    await cleanup.prime("rules");
    assert.equal(stop.mock.callCount(), 0, reason);
    assert.equal(cleanup.retries, 0, reason);
  }
});

test("GPU protocol keeps UTF-8 bytes intact and rejects a malformed reply", async (t) => {
  const { cuda } = await setup(t);
  const { stdin } = running(t, cuda, "OUT c3a9");
  const terms = Buffer.from("é");
  const pcm = Buffer.alloc(320 * 4);
  assert.equal(await cuda.decode(pcm, terms), "é");
  const [data] = stdin.write.mock.calls[0].arguments;
  assert.equal(data.readUInt32LE(), 320);
  assert.equal(data.readUInt32LE(4), 2);
  assert.ok(data.subarray(8).equals(Buffer.concat([terms, pcm])));
  for (const [line, error] of [
    ["OUT bad", /Invalid/],
    [undefined, /stopped/],
  ]) {
    const child = running(t, cuda, line);
    await assert.rejects(cuda.decode(pcm, terms), error);
    if (line) {
      assert.equal(child.kill.mock.callCount(), 1);
      assert.equal(cuda.ready, false);
      assert.equal(cuda.problem, "runtime");
    }
  }
});

test("audio that the strict checks reject keeps its repaired text and the program", async (t) => {
  const { cuda } = await setup(t);
  cuda.logger = { warn: t.mock.fn() };
  const pcm = Buffer.alloc(64000);
  running(t, cuda, "FAIL " + Buffer.from("repaired").toString("hex"));
  assert.equal(await cuda.decode(pcm, Buffer.alloc(0)), "repaired");
  const child = running(t, cuda, "FAIL ");
  await assert.rejects(cuda.decode(pcm, Buffer.alloc(0)), { code: "NO_TRANSCRIPT" });
  assert.equal(child.kill.mock.callCount(), 0, "the audio failed, not the card");
  assert.equal(cuda.ready, true);
  assert.equal(cuda.problem, undefined);
  assert.deepEqual(
    cuda.logger.warn.mock.calls.map((call) => call.arguments[1]),
    [
      { seconds: 1, empty: false },
      { seconds: 1, empty: true },
    ],
    "the log never holds the text"
  );
});

test("a slow card gets a short limit for live audio and 60 seconds for saved audio", async (t) => {
  const { cuda } = await setup(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [seconds, live, limit] of [
    [2, true, 14000],
    [20, true, 20000],
    [2, false, 60000],
  ]) {
    const child = running(t, cuda);
    const ended = Promise.withResolvers();
    cuda.lines.next = () => ended.promise;
    child.kill.mock.mockImplementation(() => ended.resolve({ value: undefined }));
    const result = cuda.decode(Buffer.alloc(seconds * 64000), Buffer.alloc(0), false, live);
    t.mock.timers.tick(limit - 1);
    assert.equal(child.kill.mock.callCount(), 0);
    t.mock.timers.tick(1);
    assert.equal(child.kill.mock.callCount(), 1);
    await assert.rejects(result, /stopped/);
    assert.equal(cuda.ready, false);
  }
});

test("the saved audio waits for the cancelled live one, and starts Kiita again if it ended", async (t) => {
  const model = await setup(t);
  const { cuda } = model;
  cuda.selected = "kiita";
  cuda.ready = true;
  t.mock.method(cuda, "prepare", async () => {});
  t.mock.method(model.cleanup, "checkRuntime", async () => false);
  t.mock.method(model, "retireWorker", async () => {});
  const start = t.mock.method(cuda, "start", async () => {
    cuda.ready = true;
  });
  const hangs = Promise.withResolvers();
  const decode = t.mock.method(cuda, "decode", async () => "text");
  decode.mock.mockImplementationOnce(() => hangs.promise);
  fakeWorker(t, model, (worker, { cudaResult, text }) =>
    worker.emit("message", cudaResult ? { text } : { cudaPcm: Buffer.alloc(1280), cudaId: 1 })
  );
  const controller = new AbortController();
  const live = model.transcribe("file", { signal: controller.signal });
  const turn = () => new Promise(setImmediate);
  await turn();
  controller.abort();
  await assert.rejects(live, { name: "AbortError" });
  const saved = model.transcribe("file");
  await turn();
  assert.equal(decode.mock.callCount(), 1, "the card still works on the live one");
  // Its time limit ends the program.
  cuda.ready = false;
  hangs.reject(new Error("CUDA speech stopped."));
  assert.equal((await saved).text, "text");
  assert.equal(start.mock.callCount(), 1);
});

test("a recording start sends a silent job, and a slow answer never restarts Kiita", async (t) => {
  const model = await recovery(t);
  const { cuda } = model;
  const { child } = cuda;
  fakeWorker(t, model, () => {});
  model.getDictionary = () => ["Kiita"];
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await model.warm();
  await model.warm("waitForGpu");
  assert.equal(child.stdin.write.mock.callCount(), 0, "only for a new recording");
  // A card that slept needed 1.8 s. A full one can need longer.
  for (const ms of [3000, 13999]) {
    const answer = Promise.withResolvers();
    cuda.lines.next = () => answer.promise;
    assert.equal((await model.warm(true)).gpuReady, true, "the recording does not wait for it");
    const [data] = child.stdin.write.mock.calls.at(-1).arguments;
    assert.equal(data.readUInt32LE(), 16000);
    assert.equal(data.readUInt32LE(4), 0x80000005, "a draft, so a final text stops it");
    assert.equal(data.toString("utf8", 8, 13), "Kiita", "the list of the real text");
    assert.ok(data.subarray(13).every((byte) => !byte));
    now += ms;
    t.mock.timers.tick(ms);
    answer.resolve({ value: "OUT " });
    await new Promise(setImmediate);
    assert.equal(child.kill.mock.callCount(), 0, `an answer after ${ms} ms`);
    assert.equal(cuda.ready, true);
    assert.ok(!cuda.slow, "it does not hold back the drafts");
  }
  assert.equal(cuda.start.mock.callCount(), 0);
});

test("no silent job while Kiita starts, works or is on trial, or with Parakeet", async (t) => {
  for (const state of ["starts", "works", "trial", "parakeet"]) {
    const model = await recovery(t);
    const { cuda } = model;
    const { child } = cuda;
    t.mock.method(model, "installedModel", async () => ({ directory: "old" }));
    fakeWorker(t, model, () => {});
    if (state === "starts") cuda.ready = false;
    // For example an Upload on a full card, with a limit of 60 s.
    const answer = Promise.withResolvers();
    if (state === "works") {
      cuda.lines.next = () => answer.promise;
      cuda.decode(Buffer.alloc(1280), Buffer.alloc(0));
    }
    if (state === "trial") cuda.trial = true;
    if (state === "parakeet") cuda.selected = "parakeet";
    assert.ok(await model.warm(true));
    assert.equal(cuda.start.mock.callCount(), state === "starts" ? 1 : 0, state);
    const jobs = state === "works" ? 1 : 0;
    assert.equal(child.stdin.write.mock.callCount(), jobs, state);
    assert.equal(cuda.child.stdin.write.mock.callCount(), jobs, state);
    assert.equal(cuda.trial, state === "trial", "still waits for the first text");
    answer.resolve({ value: "OUT 6f6b" });
    await new Promise(setImmediate);
    if (state !== "works") continue;
    await model.warm(true);
    assert.equal(child.stdin.write.mock.callCount(), 2, "the next recording asks again");
  }
});

test("a draft ends Kiita in its trial: the old model writes the text and stays", async (t) => {
  const model = await recovery(t);
  const { cuda } = model;
  cuda.trial = true;
  t.mock.method(model, "installedModel", async () => ({ directory: "old", model: "parakeet" }));
  fakeWorker(t, model, (worker, { gpu, cudaResult, text = "old" }) => {
    const sound = { cudaPcm: Buffer.alloc(1280), cudaId: 1 };
    if (gpu?.cuda) worker.emit("message", { ...sound, isDraft: true });
    else if (cudaResult === 1) worker.emit("message", { ...sound, cudaId: 2 });
    else worker.emit("message", { text });
  });
  assert.equal((await model.transcribe("file")).text, "old");
  assert.equal(cuda.start.mock.callCount(), 0);
  assert.equal(model.usesCuda, false);
});

test("a sound is sent at most twice, also when new recordings allow more restarts", async (t) => {
  const model = await recovery(t);
  const { cuda } = model;
  cuda.start.mock.mockImplementation(async () => {
    cuda.retried = false;
    running(t, cuda, cuda.start.mock.callCount() ? "OUT 6f6b" : undefined);
  });
  fakeWorker(t, model, (worker, { cudaResult, text }) =>
    worker.emit("message", cudaResult ? { text } : { cudaPcm: Buffer.alloc(1280), cudaId: 1 })
  );
  await assert.rejects(model.transcribe("file"), /stopped/);
  await model.cudaStart;
  assert.equal((await model.transcribe("file")).text, "ok", "Retry");
});

test("a lost sound waits 30 seconds for the restart, then the recording fails", async (t) => {
  const model = await recovery(t);
  const { cuda } = model;
  const started = Promise.withResolvers();
  cuda.start.mock.mockImplementation(async () => {
    await started.promise;
    running(t, cuda, "OUT 6f6b");
  });
  fakeWorker(t, model, (worker, { cudaResult, text }) =>
    worker.emit("message", cudaResult ? { text } : { cudaPcm: Buffer.alloc(1280), cudaId: 1 })
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const failed = t.mock.fn();
  const recording = model.transcribe("file").catch(failed);
  const turn = () => new Promise(setImmediate);
  await turn();
  t.mock.timers.tick(29999);
  await turn();
  assert.equal(failed.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await recording;
  assert.match(failed.mock.calls[0].arguments[0].message, /still starting/);
  started.resolve();
  await model.cudaStart;
  assert.equal((await model.transcribe("file")).text, "ok", "Retry");
});

test("a draft is marked, never fails, and only finished work says if the card is slow", async (t) => {
  const { cuda } = await setup(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const pcm = Buffer.alloc(320 * 4);
  const ask = (line, ms, isDraft) => {
    const child = running(t, cuda, line);
    child.stdin.write.mock.mockImplementation(() => (now += ms));
    return cuda.decode(pcm, Buffer.from("é"), isDraft).then((text) => {
      const [data] = child.stdin.write.mock.calls[0].arguments;
      assert.equal(data.readUInt32LE(4), isDraft ? 0x80000002 : 2);
      return text;
    });
  };
  assert.equal(await ask("OUT 6f6b", 1001, true), "ok");
  assert.equal(cuda.slow, true);
  assert.equal(await ask("STOP", 5, true), null);
  assert.equal(cuda.slow, true, "a stopped draft says nothing about the card");
  assert.equal(await ask("OUT 6f6b", 1000, false), "ok");
  assert.equal(cuda.slow, false);
  assert.equal(await ask("FAIL 6f6b", 5, true), null, "Luna never reads a repaired draft");
  assert.equal(cuda.ready, true);
  await assert.rejects(ask("STOP", 5, false), /Invalid/, "only a draft can stop");
});

test("Kiita leaves Qwen running, and a slow or broken draft never hurts the recording", async (t) => {
  const model = await setup(t);
  const stop = t.mock.method(model.cleanup, "stop", async () => {});
  t.mock.method(model.cuda, "prepare", async () => {});
  t.mock.method(model.cuda, "start", async () => {
    model.cuda.ready = true;
  });
  t.mock.method(model, "retireWorker", async () => {});
  const decode = t.mock.method(model.cuda, "decode", async () => {
    throw new Error("The card failed.");
  });
  const worker = fakeWorker(t, model, (worker, { chunk, finish, draftId, cudaResult, text }) => {
    if (chunk) worker.emit("message", { written: true });
    if (draftId) {
      worker.draftId = draftId;
      worker.emit("message", { cudaPcm: Buffer.alloc(1280), cudaId: 1, isDraft: true });
    }
    if (cudaResult) worker.emit("message", { draftId: worker.draftId, draft: text });
    if (finish) worker.emit("message", { text: "done" });
  });
  await model.startCuda();
  const recording = model.startRecording();
  await recording.write(Buffer.alloc(96 * 1024));
  model.cuda.slow = true;
  assert.equal(recording.draft(), null, "no draft on a slow card");
  model.cuda.slow = false;
  assert.equal(await recording.draft(), null);
  assert.deepEqual(decode.mock.calls[0].arguments.slice(2, 4), [true, true], "a draft, live");
  assert.ok(decode.mock.calls[0].arguments[4] instanceof AbortSignal);
  assert.equal((await recording.finish()).text, "done");
  assert.equal(worker.kill.mock.callCount(), 0);
  assert.equal(stop.mock.callCount(), 0);
});
