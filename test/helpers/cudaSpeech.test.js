const test = require("node:test");
const { EventEmitter } = require("node:events");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { CudaSpeech, MODELS } = require("../../src/helpers/cudaSpeech");
const { LocalSpeechModel } = require("../../src/helpers/localModel");
const { GpuSpeech } = require("../../src/helpers/gpuSpeech");

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cuda-speech-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const model = new LocalSpeechModel(dir);
  model.cuda ??= new CudaSpeech(dir);
  model.gpu ??= new GpuSpeech(dir);
  model.cleanup = { checkGpu: async () => ({}) };
  t.mock.method(model.gpu, "warm", () => {});
  return model;
}

test("unavailable CUDA cannot change the active model or start a download", async (t) => {
  const model = await setup(t);
  const prepare = t.mock.method(model.cuda, "prepare", async () => {});
  model.cleanup.checkGpu = async () => ({ unsupported: "driver" });
  await assert.rejects(model.chooseSpeech("kiita"), /NVIDIA/);
  await assert.rejects(model.chooseSpeech("constructor"), /Cannot change/);
  assert.equal(prepare.mock.callCount(), 0);
  assert.equal(model.cuda.selected, "parakeet");
  assert.equal((await model.gpuStatus()).cuda.unsupported, "driver");
});

test("incomplete CUDA files require repair, without fetching on reopen or using Parakeet", async (t) => {
  const model = await setup(t);
  await model.cuda.select("nano");
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail());
  const parakeet = t.mock.method(model, "installedModel", async () => assert.fail());
  await assert.rejects(model.warm(), /Repair/);
  await assert.rejects(model.transcribe("file"), /Repair/);
  assert.equal(parakeet.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
  const status = (await model.gpuStatus()).cuda;
  assert.equal(status.problem, "runtime");
  assert.equal(status.ready, false);
  assert.equal(status.models.nano, 407687033 + 391443627 + 89564544 + 383457888);
});

test("downloads leave speech free, a failed switch restores Nano, and Parakeet persists", async (t) => {
  const model = await setup(t);
  const { cuda } = model;
  const gate = Promise.withResolvers();
  const idle = model.queue;
  t.mock.method(cuda, "prepare", async () => gate.promise);
  t.mock.method(cuda, "start", async (key) => {
    assert.equal(cuda.ready, false);
    if (key === "kiita") throw new Error("failed load");
    cuda.ready = key;
  });
  const result = model.chooseSpeech("nano");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(model.queue, idle);
  assert.equal(cuda.selected, "parakeet");
  await assert.rejects(model.chooseSpeech("kiita"), /Cannot change/);
  gate.resolve();
  assert.equal((await result).cuda.ready, true);
  await assert.rejects(model.chooseSpeech("kiita"), /failed load/);
  assert.equal(cuda.ready, "nano");
  assert.equal((await model.gpuStatus()).cuda.failedChoice, "kiita");
  assert.equal(new CudaSpeech(model.userDataPath).selected, "nano");
  await model.chooseSpeech("parakeet");
  assert.equal(cuda.ready, false);
  assert.equal(new CudaSpeech(model.userDataPath).selected, "parakeet");
});

test("only Kiita receives the full saved list, refreshed between recordings", async (t) => {
  const model = await setup(t);
  let entries = Array.from({ length: 300 }, (_, i) => String(i));
  model.getDictionary = t.mock.fn(() => entries);
  t.mock.method(
    model,
    "decode",
    async (_input, _ffmpeg, _live, _signal, _dir, gpu, _timing, terms) => {
      assert.deepEqual(gpu, { cuda: true });
      assert.ok(
        terms.equals(Buffer.from(model.cuda.selected === "kiita" ? entries.join("\n") : ""))
      );
      return { text: "ok" };
    }
  );
  for (const key of ["kiita", "kiita", "nano"]) {
    model.cuda.ready = model.cuda.selected = key;
    const timing = {};
    const reply = await model.run("file", undefined, timing, true);
    assert.equal(reply.source, key);
    assert.equal(reply.model, MODELS[key].model);
    assert.equal(reply.modelRevision, MODELS[key].revision);
    assert.equal(timing.speechModel, reply.model);
    assert.equal(timing.speechRevision, reply.modelRevision);
    entries = [String(entries.length)];
  }
  assert.equal(model.getDictionary.mock.callCount(), 2);
});

test("a failed recording retires the worker waiting for a late draft reply", async (t) => {
  const model = await setup(t);
  const late = Promise.withResolvers();
  t.mock.method(model.cuda, "decode", () => late.promise);
  model.cuda.ready = model.cuda.selected = "nano";
  const worker = new EventEmitter();
  worker.ref = worker.unref = () => {};
  worker.channel = { ref() {}, unref() {} };
  worker.kill = t.mock.fn();
  worker.send = () => {
    worker.emit("message", { cudaPcm: Buffer.alloc(1280) });
    worker.emit("message", { error: "FFmpeg failed" });
  };
  t.mock.method(model, "getWorker", () => (model.worker = worker));
  await assert.rejects(model.transcribe("file"), /FFmpeg failed/);
  late.resolve("late");
  assert.equal(worker.kill.mock.callCount(), 1);
  assert.equal(model.worker, null);
  t.mock.method(model.cuda, "prepare", async () => {});
  t.mock.method(model.cuda, "start", async (key) => (model.cuda.ready = key));
  worker.send = () => worker.emit("message", { text: "ok" });
  assert.equal((await model.transcribe("file")).text, "ok");
});

test("cancelling an active CUDA request stops its pipe without a CPU retry", async (t) => {
  const model = await setup(t);
  model.cuda.ready = model.cuda.selected = "nano";
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  t.mock.method(model.cuda, "decode", () => {
    started.resolve();
    return reply.promise;
  });
  const worker = new EventEmitter();
  worker.ref = worker.unref = worker.kill = () => {};
  worker.channel = { ref() {}, unref() {} };
  worker.send = () => worker.emit("message", { cudaPcm: Buffer.alloc(1280) });
  t.mock.method(model, "getWorker", () => (model.worker = worker));
  const local = t.mock.method(model, "installedModel", async () => null);
  const controller = new AbortController();
  const run = model.transcribe("file", { signal: controller.signal });
  await started.promise;
  controller.abort();
  await assert.rejects(run, { name: "AbortError" });
  reply.resolve("late");
  assert.equal(model.cuda.ready, false);
  assert.equal(model.cuda.problem, undefined);
  assert.equal(local.mock.callCount(), 0);
});

test("GPU protocol keeps UTF-8 bytes intact and rejects a malformed reply", async (t) => {
  const { cuda } = await setup(t);
  const write = t.mock.fn();
  cuda.child = { stdin: { write } };
  t.mock.method(cuda, "read", async () => "OUT c3a9");
  const terms = Buffer.from("é");
  const pcm = Buffer.alloc(320 * 4);
  assert.equal(await cuda.decode(pcm, terms), "é");
  const [data] = write.mock.calls[0].arguments;
  assert.equal(data.readUInt32LE(), 320);
  assert.equal(data.readUInt32LE(4), 2);
  assert.ok(data.subarray(8).equals(Buffer.concat([terms, pcm])));
  cuda.read = async () => "OUT bad";
  await assert.rejects(cuda.decode(pcm, terms), /Invalid/);
});

test("Nano and Kiita leave Qwen running and give no drafts", async (t) => {
  const model = await setup(t);
  const cleanup = { checkGpu: async () => ({}), install: t.mock.fn(), stop: t.mock.fn() };
  model.cleanup = cleanup;
  model.getDictionary = () => [];
  t.mock.method(model.cuda, "prepare", async () => {});
  t.mock.method(model.cuda, "start", async (key) => {
    model.cuda.ready = key;
  });
  t.mock.method(model, "retireWorker", async () => {});
  const worker = new EventEmitter();
  worker.ref = worker.unref = worker.kill = () => {};
  worker.channel = { ref() {}, unref() {} };
  worker.send = t.mock.fn(({ chunk, finish }) => {
    if (chunk) worker.emit("message", { written: true });
    if (finish) worker.emit("message", { text: "done" });
  });
  t.mock.method(model, "getWorker", () => worker);
  for (const key of ["nano", "kiita"]) {
    await model.chooseSpeech(key);
    const recording = model.startRecording();
    await recording.write(Buffer.alloc(96 * 1024));
    assert.equal(recording.draft(), null, "a draft would delay the final text");
    assert.equal((await recording.finish()).text, "done");
    assert.ok(worker.send.mock.calls.every(({ arguments: [message] }) => !message.draftId));
  }
  assert.equal(cleanup.stop.mock.callCount(), 0);
});
