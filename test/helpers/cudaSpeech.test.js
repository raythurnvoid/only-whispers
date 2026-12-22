const test = require("node:test");
const { EventEmitter } = require("node:events");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { CudaSpeech, MODEL, REVISION } = require("../../src/helpers/cudaSpeech");
const { LocalSpeechModel } = require("../../src/helpers/localModel");
const { LocalCleanup, RUNTIME_BYTES } = require("../../src/helpers/localCleanup");
const { GpuSpeech } = require("../../src/helpers/gpuSpeech");

const MODEL_BYTES = 367251072;

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cuda-speech-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const model = new LocalSpeechModel(dir);
  model.cleanup ??= new LocalCleanup(dir);
  model.cuda ??= new CudaSpeech(dir, model.cleanup);
  model.gpu ??= new GpuSpeech(dir);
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

test("unavailable CUDA cannot change the active model or start a download", async (t) => {
  const model = await setup(t);
  const prepare = t.mock.method(model.cuda, "prepare", async () => {});
  model.cleanup.checkGpu.mock.mockImplementation(async () => ({ unsupported: "driver" }));
  await assert.rejects(model.chooseSpeech("kiita"), /NVIDIA/);
  await assert.rejects(model.chooseSpeech("constructor"), /Cannot change/);
  assert.equal(prepare.mock.callCount(), 0);
  assert.equal(model.cuda.selected, "parakeet");
  assert.equal((await model.gpuStatus()).cuda.unsupported, "driver");
});

test("incomplete CUDA files require repair, without fetching on reopen or using Parakeet", async (t) => {
  const model = await setup(t);
  await model.cuda.select("kiita");
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail());
  const parakeet = t.mock.method(model, "installedModel", async () => assert.fail());
  await assert.rejects(model.warm(), /Repair/);
  await assert.rejects(model.transcribe("file"), /Repair/);
  assert.equal(parakeet.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
  const status = (await model.gpuStatus()).cuda;
  assert.equal(status.problem, "runtime");
  assert.equal(status.ready, false);
  assert.equal(status.downloadBytes, RUNTIME_BYTES + MODEL_BYTES);
});

test("a download leaves speech free, a failed start keeps Parakeet, and the choice persists", async (t) => {
  const model = await setup(t);
  const { cuda } = model;
  const gate = Promise.withResolvers();
  const idle = model.queue;
  t.mock.method(cuda, "prepare", async () => gate.promise);
  const start = t.mock.method(cuda, "start", async () => {
    throw new Error("failed load");
  });
  const result = model.chooseSpeech("kiita");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(model.queue, idle);
  assert.equal(cuda.selected, "parakeet");
  assert.equal(model.cleanup.speechUsesRuntime(), true, "Remove must not take the files now");
  await assert.rejects(model.chooseSpeech("kiita"), /Cannot change/);
  gate.resolve();
  await assert.rejects(result, /failed load/);
  assert.equal(cuda.selected, "parakeet");
  assert.equal(model.cleanup.speechUsesRuntime(), false);
  assert.equal((await model.gpuStatus()).cuda.problem, "runtime");
  start.mock.mockImplementation(async () => (cuda.ready = true));
  assert.equal((await model.chooseSpeech("kiita")).cuda.ready, true);
  assert.equal(new CudaSpeech(model.userDataPath, model.cleanup).selected, "kiita");
  assert.equal(model.cleanup.speechUsesRuntime(), true);
  await model.chooseSpeech("parakeet");
  assert.equal(cuda.ready, false);
  assert.equal(new CudaSpeech(model.userDataPath, model.cleanup).selected, "parakeet");
});

test("Kiita takes the place of Nano only when its model and the CUDA files are on the PC", async (t) => {
  const { cuda, cleanup, userDataPath } = await setup(t);
  await cuda.select("nano");
  assert.equal(new CudaSpeech(userDataPath, cleanup).selected, "parakeet");
  await fs.mkdir(path.dirname(cuda.oldModel));
  await fs.writeFile(cuda.oldModel, "model");
  assert.equal(new CudaSpeech(userDataPath, cleanup).selected, "parakeet");
  assert.equal(
    (await cuda.status()).downloadBytes,
    RUNTIME_BYTES,
    "the model is not fetched again"
  );
  await fs.mkdir(cleanup.directory, { recursive: true });
  await fs.writeFile(cleanup.executable, "");
  assert.equal(new CudaSpeech(userDataPath, cleanup).selected, "kiita");
});

test("a download fetches the model and lets cleanup install the shared CUDA files", async (t) => {
  const { cuda, cleanup } = await setup(t);
  const fetched = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 503 }));
  const install = t.mock.method(cleanup, "installRuntime", async () => {});
  await assert.rejects(cuda.prepare(true), /HTTP 503/);
  assert.match(fetched.mock.calls[0].arguments[0], /kiita-nano-gguf\/resolve\/3be067a8/);
  assert.equal(install.mock.callCount(), 0);
  // An older copy with wrong bytes is not trusted.
  await fs.mkdir(path.dirname(cuda.oldModel));
  await fs.writeFile(cuda.oldModel, "wrong bytes");
  await assert.rejects(cuda.prepare(true), /HTTP 503/);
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

test("choosing Kiita does not hold a recording longer, also right after a stopped start", async (t) => {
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
  const stopped = assert.rejects(model.startCuda(), /was stopped/);
  await model.chooseSpeech("parakeet");
  const choice = model.chooseSpeech("kiita");
  await new Promise((resolve) => setTimeout(resolve, 30));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const text = assert.rejects(model.transcribe("file"), /still starting/);
  await new Promise(setImmediate);
  t.mock.timers.tick(30000);
  await text;
  gate.resolve();
  await stopped;
  assert.equal((await choice).cuda.ready, true);
  assert.equal(cuda.selected, "kiita");
});

test("a start that fails on a damaged CUDA file downloads it once and starts again", async (t) => {
  const model = await setup(t);
  const { cuda, cleanup } = model;
  await cuda.select("kiita");
  const check = t.mock.method(cleanup, "checkRuntime", async () => cleanup.damaged);
  const prepare = t.mock.method(cuda, "prepare", async (allowDownload) => {
    if (!allowDownload) return;
    // The installer ends the program that uses the old files.
    await cleanup.stopSpeech();
    cleanup.damaged = false;
  });
  let failures = 2;
  t.mock.method(cuda, "start", async () => {
    if (cuda.closing) throw new Error("GPU speech was stopped.");
    if (failures-- > 0) throw new Error("CUDA speech startup failed.");
    cuda.ready = true;
  });
  const downloads = () => prepare.mock.calls.map((call) => call.arguments[0]);
  await assert.rejects(model.startCuda(), /startup failed/);
  assert.deepEqual(downloads(), [false], "good files are not downloaded again");
  cuda.problem = undefined;
  check.mock.mockImplementation(async () => (cleanup.damaged = true));
  await model.startCuda();
  assert.deepEqual(downloads(), [false, false, true]);
  assert.equal(cuda.ready, true);
  assert.equal(cuda.problem, undefined);
  // The program ended in a recording: look at the files before the next start.
  cuda.ready = false;
  cuda.problem = "runtime";
  await model.startCuda();
  assert.equal(downloads().at(-1), true);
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

// A running program: `line` is its next answer, undefined when it has ended.
function running(t, cuda, line) {
  const child = { stdin: { write: t.mock.fn() }, kill: t.mock.fn() };
  Object.assign(cuda, { child, ready: true, lines: { next: async () => ({ value: line }) } });
  return child;
}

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

test("a card that hangs gets 10 seconds plus half the length of the audio", async (t) => {
  const { cuda } = await setup(t);
  const child = running(t, cuda);
  const ended = Promise.withResolvers();
  cuda.lines.next = () => ended.promise;
  child.kill.mock.mockImplementation(() => ended.resolve({ value: undefined }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = cuda.decode(Buffer.alloc(20 * 64000), Buffer.alloc(0));
  t.mock.timers.tick(19999);
  assert.equal(child.kill.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await assert.rejects(result, /stopped/);
  assert.equal(cuda.ready, false);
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
  await model.chooseSpeech("kiita");
  const recording = model.startRecording();
  await recording.write(Buffer.alloc(96 * 1024));
  model.cuda.slow = true;
  assert.equal(recording.draft(), null, "no draft on a slow card");
  model.cuda.slow = false;
  assert.equal(await recording.draft(), null);
  assert.equal(decode.mock.calls[0].arguments[2], true);
  assert.equal((await recording.finish()).text, "done");
  assert.equal(worker.kill.mock.callCount(), 0);
  assert.equal(stop.mock.callCount(), 0);
});
