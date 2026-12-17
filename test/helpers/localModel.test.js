const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { LocalSpeechModel } = require("../../src/helpers/localModel");
const { GpuSpeech, GPU_REVISION } = require("../../src/helpers/gpuSpeech");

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
  const result = await model.transcribe("clip.wav");
  assert.equal(result.text, "cpu");
  assert.equal(result.modelRevision, path.basename(directory));
  assert.equal(model.gpu.runtimeError, true);
  assert.equal(model.gpu.retries, 1, "retry the GPU after a failed decode");
  assert.deepEqual(
    decode.mock.calls.slice(2).map(({ arguments: args }) => args[5]),
    [connection, null]
  );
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
    if (notice) worker.emit("message", { gpuText: "GPU text" });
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
  assert.deepEqual(bytes, [input]);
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
  const update = next.install();
  assert.equal((await next.getStatus()).state, "downloading");
  await assert.rejects(update, /checksum/);
  assert.equal((await next.getStatus()).state, "error");
  assert.equal((await old.getStatus()).state, "ready");
  assert.equal(await next.isInstalled(), false);
  assert.deepEqual(await next.installedModel(), { model: "old", directory: old.directory });

  corrupt = false;
  downloads.length = 0;
  const installed = await next.install();
  assert.deepEqual(downloads, ["tokens"]);
  assert.equal(installed.state, "ready");
  assert.equal(installed.downloadedBytes, installed.totalBytes);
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
