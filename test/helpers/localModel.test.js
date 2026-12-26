const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { installElectronStub, setUserDataDir } = require("./harness/electronStub.js");

installElectronStub();
const { LocalSpeechModel, stopGpuSpeech } = require("../../src/helpers/localModel");
const { GpuSpeech, GPU_REVISION, V2_REVISION } = require("../../src/helpers/gpuSpeech");
const { writeDictationTiming } = require("../../src/helpers/startTimingLog");

test("queued speech jobs keep their own timing across GPU failure, cancellation and CPU fallback", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "speech-timing-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const model = new LocalSpeechModel(dir);
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const blocked = Promise.withResolvers();
  model.queue = blocked.promise;
  model.gpu = {
    connection: {},
    warm() {},
    retryLater() {},
    async stop() {
      this.connection = null;
    },
  };
  t.mock.method(model, "installedModel", async () => ({
    model: "test",
    directory: model.directory,
  }));
  const worker = new EventEmitter();
  worker.ref = worker.unref = worker.kill = () => {};
  worker.channel = { ref() {}, unref() {} };
  worker.send = ({ gpu }) => {
    now += 10;
    worker.emit(
      "message",
      gpu
        ? { error: "private", gpuFailure: true, timing: { gpuMs: 10 } }
        : { text: "private", timing: { cpuMs: 10, cpuState: "cold", cpuLoadMs: 20 } }
    );
  };
  t.mock.method(model, "getWorker", () => worker);
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  const batch = model.transcribe("clip.wav", { recordingId: first });
  now += 3;
  const live = model.startRecording(true, second);
  live.cancel();
  now += 29;
  blocked.resolve();
  assert.equal((await batch).text, "private");
  await model.queue;
  const started = Promise.withResolvers();
  worker.send = () => {
    worker.emit("message", { progress: true, timing: { cpuMs: 50, cpuState: "warm" } });
    started.resolve();
  };
  const third = crypto.randomUUID();
  const active = model.startRecording(false, third);
  await started.promise;
  active.cancel();
  await model.queue;
  // A final append drains the writer without making speech wait for disk.
  await writeDictationTiming(dir, { recordingId: first, delivery: "paste" });
  const [a, b, c] = (await fs.readFile(path.join(dir, "logs", "dictation-timing.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.equal(a.queueMs, 32, "queue wait ends before GPU work starts");
  assert.equal(a.recordingId, first);
  assert.equal(a.gpuState, "warm");
  assert.equal(a.gpuFailed, true);
  assert.equal(a.gpuMs, 10);
  assert.equal(a.cpuMs, 10);
  assert.equal(a.cpuLoadMs, 20);
  assert.equal(a.status, "completed");
  assert.equal(b.recordingId, second);
  assert.equal(b.status, "cancelled");
  assert.equal(b.speech, "live");
  assert.equal(b.gpuMs, undefined);
  assert.equal(b.cpuMs, undefined);
  assert.equal(c.recordingId, third);
  assert.equal(c.status, "cancelled");
  assert.equal(c.cpuMs, 50, "cancellation preserves the last completed window");
});

test("warm starts the installed recognizer before the first clip and skips a missing model", async (t) => {
  const model = new LocalSpeechModel(os.tmpdir());
  const installed = { model: "local", directory: model.directory };
  const available = t.mock.method(model, "installedModel", async () => null);
  const worker = t.mock.method(model, "getWorker", () => ({}));
  assert.equal(await model.warm(), false);
  assert.equal(worker.mock.callCount(), 0);

  available.mock.mockImplementation(async () => installed);
  assert.equal(await model.warm(), true);
  assert.deepEqual(
    worker.mock.calls.map(({ arguments: args }) => args),
    [[model.directory, false]]
  );
});

test("GPU results use the GPU revision, and a failed file decode retries with the CPU", async (t) => {
  const model = new LocalSpeechModel(os.tmpdir());
  const { directory } = model;
  const connection = { url: "http://127.0.0.1:55321", key: "test" };
  model.gpu = new GpuSpeech(os.tmpdir());
  model.gpu.connection = connection;
  t.mock.method(model.gpu, "warm", () => {});
  t.after(() => model.gpu.shutdown());
  t.mock.method(model, "installedModel", async () => ({ model: "parakeet", directory }));
  const decode = t.mock.method(model, "decode", async () => ({ text: "gpu" }));
  assert.equal((await model.transcribe("clip.wav")).modelRevision, GPU_REVISION);
  assert.equal(decode.mock.calls[0].arguments[5], connection);

  // The GPU worker's CPU model wrote this text (its second try).
  decode.mock.mockImplementation(async () => ({ text: "second try", cpuRetry: true }));
  const second = await model.transcribe("clip.wav");
  assert.equal(second.text, "second try");
  assert.equal(
    second.modelRevision,
    path.basename(directory),
    "a second try is saved under the CPU model"
  );

  decode.mock.mockImplementation(async (_input, _ffmpeg, _live, _signal, _directory, gpu) => {
    if (gpu) throw Object.assign(new Error("GPU stopped"), { gpuFailure: true });
    return { text: "cpu" };
  });
  model.gpu.english.connection = { key: "v2" };
  const result = await model.transcribe("clip.wav");
  assert.equal(model.gpu.english.connection, null, "v3 failure frees the v2 runner");
  assert.equal(result.text, "cpu");
  assert.equal(result.modelRevision, path.basename(directory));
  assert.equal(model.gpu.runtimeError, true);
  assert.equal(model.gpu.retries, 1, "retry the GPU after a failed decode");
  assert.deepEqual(
    decode.mock.calls.slice(2).map(({ arguments: args }) => args[5]),
    [connection, null]
  );
});

test("the English retry uses its own connection and history revision", async (t) => {
  const model = new LocalSpeechModel(os.tmpdir());
  const gpu = new GpuSpeech(os.tmpdir());
  model.gpu = gpu;
  gpu.connection = { key: "v3" };
  gpu.english.connection = { key: "v2" };
  t.mock.method(gpu, "warm", () => {});
  t.mock.method(model, "installedModel", async () => ({ directory: model.directory, model: "v3" }));
  const worker = new EventEmitter();
  worker.ref = worker.unref = () => {};
  worker.channel = { ref() {}, unref() {} };
  worker.send = ({ gpu }) => {
    assert.equal(gpu.english.key, "v2");
    worker.emit("message", { text: "English.", v2Retry: true });
  };
  t.mock.method(model, "getWorker", () => worker);
  const result = await model.transcribe("clip.wav");
  assert.equal(result.modelRevision, V2_REVISION, "history records the v2 revision");
  assert.equal(result.model, "parakeet-tdt-0.6b-v2");
});

test("cancelling live speech replaces the input worker and keeps the GPU ready", async (t) => {
  const model = new LocalSpeechModel(os.tmpdir());
  const connection = { key: "fake" };
  model.gpu = {
    connection,
    warm() {},
    stop() {
      this.connection = null;
    },
  };
  t.mock.method(model, "installedModel", async () => ({ directory: model.directory }));
  const started = Promise.withResolvers();
  const worker = new EventEmitter();
  worker.ref = worker.unref = worker.kill = () => {};
  worker.channel = { ref() {}, unref() {} };
  worker.send = () => started.resolve();
  model.worker = worker;
  model.workerDirectory = model.directory;
  model.workerUsesGpu = true;
  const get = t.mock.method(model, "getWorker", () => worker);
  const live = model.startRecording();
  await started.promise;
  live.cancel();
  await model.queue;
  assert.equal(model.gpu.connection, connection, "cancel keeps the verified GPU connection");
  await new Promise(setImmediate);
  assert.deepEqual(
    get.mock.calls.map((call) => call.arguments),
    [
      [model.directory, true],
      [model.directory, true],
    ],
    "cancel starts a replacement GPU worker for preload"
  );
  const next = t.mock.method(model, "decode", async () => ({ text: "Next." }));
  const reply = await model.transcribe("clip.wav");
  assert.equal(next.mock.calls[0].arguments[5], connection);
  assert.equal(reply.modelRevision, GPU_REVISION);
});

test("cancelling with Parakeet on the processor loads nothing before the next recording", async (t) => {
  const model = new LocalSpeechModel(os.tmpdir());
  t.mock.method(model, "installedModel", async () => ({ directory: model.directory }));
  const started = Promise.withResolvers();
  const worker = new EventEmitter();
  worker.ref = worker.unref = worker.kill = () => {};
  worker.channel = { ref() {}, unref() {} };
  worker.send = () => started.resolve();
  const get = t.mock.method(model, "getWorker", () => (model.worker = worker));
  model.workerDirectory = model.directory;
  model.workerUsesGpu = false;
  const live = model.startRecording();
  await started.promise;
  live.cancel();
  await model.queue;
  await new Promise(setImmediate);
  assert.equal(model.worker, null);
  assert.equal(get.mock.callCount(), 1);
});

test("the stop at quit and before an update ends the waiting FFmpeg, also one in a dead worker", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "speech-stop-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  setUserDataDir(dir);
  const worker = Object.assign(new EventEmitter(), { connected: true, send: t.mock.fn() });
  const stopWaiting = LocalSpeechModel.prototype.stopWaitingFfmpeg;
  t.mock.method(LocalSpeechModel.prototype, "stopWaitingFfmpeg", function () {
    this.worker = worker;
    return stopWaiting.call(this);
  });
  let stopped = false;
  const stop = async () => {
    stopped = false;
    await stopGpuSpeech();
    stopped = true;
  };
  for (const end of [
    () => worker.emit("message", { progress: true, ffmpegStopped: true }),
    () => worker.emit("exit"),
    () => worker.send.mock.calls.at(-1).arguments[1](new Error("The channel is closed.")),
  ]) {
    const done = stop();
    await new Promise(setImmediate);
    assert.deepEqual(worker.send.mock.calls.at(-1).arguments[0], { stopFfmpeg: true });
    worker.emit("message", { progress: true });
    await new Promise(setImmediate);
    assert.equal(stopped, false);
    end();
    await done;
  }
  worker.connected = false;
  await stopGpuSpeech();
  assert.equal(worker.send.mock.callCount(), 3);
});

test("a GPU worker that dies in its CPU second try still returns the GPU text", async (t) => {
  const model = new LocalSpeechModel(os.tmpdir());
  t.mock.method(model, "installedModel", async () => ({
    model: "local",
    directory: model.directory,
  }));
  const worker = new EventEmitter();
  worker.ref = worker.unref = worker.kill = () => {};
  worker.channel = { ref() {}, unref() {} };
  let notice = true;
  worker.send = () => {
    if (notice) {
      worker.emit("message", { gpuText: "GPU text" });
      worker.emit("message", { progress: true, timing: { retryCount: 2, retryResult: "failed" } });
    }
    worker.emit("exit");
  };
  t.mock.method(model, "getWorker", () => worker);
  model.gpu = new GpuSpeech(os.tmpdir());
  model.gpu.connection = { key: "fake" };
  t.mock.method(model.gpu, "warm", () => {});
  const stop = t.mock.method(model.gpu, "stop");
  t.after(() => model.gpu.shutdown());

  const result = await model.transcribe("clip.wav").catch((error) => error);
  assert.equal(result.text, "GPU text", "the GPU text survives the CPU model's crash");
  assert.equal(result.modelRevision, GPU_REVISION);
  assert.equal(stop.mock.callCount(), 0, "the GPU runner stays on");

  // Without the notice, the worker died in GPU work.
  notice = false;
  await assert.rejects(model.transcribe("clip.wav"), /stopped/);
  assert.equal(model.gpu.runtimeError, true);
});

test("live recordings deliver every byte in order and keep file jobs in the same queue", async (t) => {
  const model = new LocalSpeechModel(os.tmpdir());
  const calls = [];
  t.mock.method(model, "run", async (audio) => {
    if (typeof audio === "string") {
      calls.push(audio);
      return { text: "file" };
    }
    const chunks = [];
    for await (const chunk of audio) chunks.push(chunk);
    calls.push(Buffer.concat(chunks).toString());
    return { text: "live" };
  });
  const live = model.startRecording();
  const file = model.transcribe("next file");
  await live.write(Buffer.from("one"));
  await live.write(Buffer.from("two"));
  assert.deepEqual(await live.finish(), { text: "live" });
  assert.deepEqual(await file, { text: "file" });
  assert.deepEqual(calls, ["onetwo", "next file"]);
});

test("a lost GPU does not start CPU recognition early", async (t) => {
  const model = new LocalSpeechModel(os.tmpdir());
  t.mock.method(model, "installedModel", async () => ({
    model: "local",
    directory: model.directory,
  }));
  const decode = t.mock.method(model, "decode", async () => ({ text: "" }));
  const live = model.startRecording(true);
  await assert.rejects(live.finish(), /no longer ready/, "missing GPU uses saved file");
  assert.equal(decode.mock.callCount(), 0);
});

test("the worker receives the live input before reporting a transcript", async (t) => {
  const model = new LocalSpeechModel(os.tmpdir());
  t.mock.method(model, "installedModel", async () => ({
    model: "local",
    directory: model.directory,
  }));
  const worker = new EventEmitter();
  worker.ref = worker.unref = () => {};
  worker.channel = { ref() {}, unref() {} };
  worker.kill = () => {};
  const bytes = [];
  worker.send = (message) => {
    if (message.chunk) {
      bytes.push(message.chunk);
      worker.emit("message", { written: true });
    } else if (message.finish) {
      worker.emit("message", { text: "done" });
    }
  };
  t.mock.method(model, "getWorker", () => worker);

  const recording = model.startRecording();
  assert.equal(recording.draft(), null, "CPU recordings skip drafts");
  const input = Buffer.alloc(96 * 1024, 1);
  await recording.write(input);
  assert.equal((await recording.finish()).text, "done");
  assert.equal(bytes.length, 1);
  assert.ok(bytes[0].equals(input), "the worker gets the sound as it is");
});

test("cancelling a queued recording settles its blocked write and finish before the worker is free", async () => {
  const model = new LocalSpeechModel(os.tmpdir());
  let release;
  model.queue = new Promise((resolve) => {
    release = resolve;
  });
  const live = model.startRecording();
  const write = live.write(Buffer.alloc(128 * 1024));
  const result = live.finish();
  live.cancel();
  try {
    await Promise.all([
      assert.rejects(write, { name: "AbortError" }),
      assert.rejects(result, { name: "AbortError" }),
    ]);
  } finally {
    release();
  }
  await model.queue;
});

test("live input overflow abandons the recording and allows another queued job", async () => {
  const model = new LocalSpeechModel(os.tmpdir());
  const live = model.startRecording();
  await assert.rejects(live.write(Buffer.alloc(1024 * 1024 + 1)), /input is full/);
  await assert.rejects(live.finish(), /input is full/);
  await model.queue;
});

test("a failed model update keeps the old files and can be retried", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "only-whispers-model-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const files = ["encoder", "tokens"].map((file) => [
    file,
    file.length,
    createHash("sha256").update(file).digest("hex"),
  ]);
  const old = new LocalSpeechModel(dir, { model: "old", files, revision: "a".repeat(40) });
  const next = new LocalSpeechModel(dir, { model: "new", files, revision: "b".repeat(40) });
  // A PC with an NVIDIA card gets Kiita instead.
  for (const model of [old, next]) t.mock.method(model, "runsKiita", async () => false);
  let corrupt = false;
  const downloads = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const file = url.split("/").pop();
    downloads.push(file);
    return new Response(corrupt && file === "tokens" ? "broken" : file);
  });

  assert.equal((await old.getStatus()).state, "missing");
  await Promise.all([old.install(), old.install()]);
  assert.deepEqual(downloads, ["encoder", "tokens"]);
  await old.install();
  assert.equal(downloads.length, 2);

  corrupt = true;
  const failed = assert.rejects(next.install(), /checksum/);
  assert.equal((await next.getStatus()).state, "downloading");
  await failed;
  assert.equal((await next.getStatus()).state, "error");
  assert.equal((await old.getStatus()).state, "ready");
  assert.equal(await next.isInstalled(), false);
  assert.deepEqual(await next.installedModel(), { model: "old", directory: old.directory });

  corrupt = false;
  downloads.length = 0;
  const installed = await next.install();
  assert.deepEqual(downloads, ["tokens"]);
  assert.equal(installed.state, "ready");
  assert.equal(installed.percent, 100);
  assert.deepEqual(await next.installedModel(), { model: "new", directory: next.directory });
  assert.deepEqual(await fs.readdir(next.root), [path.basename(next.directory)]);
  assert.equal(await fs.readFile(path.join(next.directory, "tokens"), "utf8"), "tokens");
});

test("a draft cannot settle a write or the final and is dropped on finish or cancel", async (t) => {
  const model = new LocalSpeechModel(os.tmpdir());
  t.mock.method(model, "installedModel", async () => ({
    model: "local",
    directory: model.directory,
  }));
  const worker = new EventEmitter();
  worker.ref = worker.unref = worker.kill = () => {};
  worker.channel = { ref() {}, unref() {} };
  const sent = [];
  worker.send = (message) => sent.push(message);
  t.mock.method(model, "getWorker", () => worker);
  const starting = Promise.withResolvers();
  model.gpu = { warm() {}, stop() {}, starting: starting.promise };
  assert.deepEqual(await model.warm(true), { gpuReady: false, starting: true });
  const ready = model.warm("waitForGpu");
  model.gpu.connection = { key: "fake" };
  starting.resolve();
  assert.equal(await ready, true, "late GPU readiness");
  for (const cancel of [false, true]) {
    const live = model.startRecording();
    const write = live.write(Buffer.alloc(96 * 1024));
    await new Promise(setImmediate);
    const draft = live.draft();
    assert.equal(live.draft(), null, "one draft at a time");
    const id = sent.at(-1).draftId;
    assert.ok(id);
    worker.emit("message", { written: true });
    await write;
    worker.emit("message", { draftId: id, draft: { text: "draft" } });
    assert.deepEqual(await draft, { text: "draft" }, "draft reply routed separately");
    const late = live.draft();
    const lateId = sent.at(-1).draftId;
    if (cancel) live.cancel();
    const final = live.finish();
    if (cancel) {
      await assert.rejects(final);
    } else {
      worker.emit("message", { draftId: lateId, draft: { text: "stale" } });
      worker.emit("message", { text: "Final!" });
      assert.equal((await final).text, "Final!", "only final reply resolves transcription");
    }
    assert.equal(await late, null, "settle outstanding draft");
  }
});
