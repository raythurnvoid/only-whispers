const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { GpuSpeech } = require("../../src/helpers/gpuSpeech");
const { LocalSpeechModel } = require("../../src/helpers/localModel");

test("GPU speech starts after download by default and remembers when turned off", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => ({ ok: false }));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "only-whispers-gpu-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const gpu = new GpuSpeech(dir);
  let installed = false;
  t.mock.method(gpu, "isInstalled", async () => installed);
  t.mock.method(gpu, "installFiles", async () => {
    installed = true;
  });
  const start = t.mock.method(gpu, "start", async () => ({ device: "Test GPU" }));

  gpu.warm();
  await gpu.starting;
  assert.equal(start.mock.callCount(), 0, "the runner must wait for the GPU download");
  assert.equal((await gpu.getStatus()).enabled, false);

  const downloaded = await gpu.install();
  assert.equal(downloaded.enabled, true, "the GPU should be on after download");
  await gpu.starting;
  assert.equal((await gpu.getStatus()).device, "Test GPU");
  assert.equal(fetch.mock.callCount(), 1, "one warm-up after download");

  await gpu.setEnabled(false);
  const reopened = new GpuSpeech(dir);
  t.mock.method(reopened, "isInstalled", async () => true);
  const restart = t.mock.method(reopened, "start", async () => ({ device: "Test GPU" }));
  reopened.warm();
  await reopened.starting;
  assert.equal((await reopened.getStatus()).enabled, false, "off should stay off after restart");
  assert.equal(restart.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 1, "no warm-up when disabled");

  await reopened.setEnabled(true);
  await reopened.starting;
  assert.equal((await reopened.getStatus()).device, "Test GPU");
  assert.equal(fetch.mock.callCount(), 2, "one warm-up when enabled again");
});

function fakeSpeech(t) {
  const model = new LocalSpeechModel(os.tmpdir());
  const gpu = new GpuSpeech(os.tmpdir());
  model.gpu = gpu;
  gpu.enabled = true;
  const connection = { device: "Test GPU", key: "fake", url: "http://127.0.0.1:1234" };
  t.mock.method(model, "installFiles", async () => {});
  t.mock.method(model, "installedModel", async () => ({ directory: model.directory }));
  const worker = t.mock.method(model, "getWorker", () => ({}));
  t.mock.method(gpu, "isInstalled", async () => true);
  const start = t.mock.method(gpu, "start", async () => connection);
  const fetch = t.mock.method(globalThis, "fetch", async () => ({ ok: false }));
  return { model, gpu, start, worker, fetch, connection };
}

test("launch sends silence once without loading the CPU model or restarting on idle", async (t) => {
  const { model, gpu, start, worker, fetch, connection } = fakeSpeech(t);
  await model.install();
  await gpu.starting;
  assert.equal(worker.mock.callCount(), 0, "launch must not start a CPU worker");
  assert.equal(fetch.mock.callCount(), 1, "prime the verified server once");
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, connection.url + "/v1/audio/transcriptions");
  assert.equal(options.headers.Authorization, "Bearer fake");
  const wav = Buffer.from(await options.body.get("file").arrayBuffer());
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.deepEqual(wav.subarray(44), Buffer.alloc(6400), "200 ms of silence");
  assert.equal(gpu.connection, connection, "a failed warm-up leaves speech ready");
  await model.install();
  await model.warm(true);
  assert.equal(start.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(worker.mock.calls[0].arguments, [model.directory, true]);
});

test("a first press during startup takes priority over warming", async (t) => {
  const { model, start, fetch, connection } = fakeSpeech(t);
  const pending = Promise.withResolvers();
  start.mock.mockImplementation(() => pending.promise);
  await model.install();
  assert.deepEqual(await model.warm(true), { gpuReady: false, starting: true });
  pending.resolve(connection);
  assert.equal(await model.warm("waitForGpu"), true);
  assert.equal(fetch.mock.callCount(), 0, "skip silence when recording has started");
});

test("a server started for a file skips the silent request", async (t) => {
  const { model, gpu, fetch } = fakeSpeech(t);
  t.mock.method(model, "decode", async () => ({ text: "file" }));
  await model.transcribe("file.wav");
  await gpu.starting;
  assert.equal(fetch.mock.callCount(), 0, "a file has priority over silence");
});

test("a queued file takes priority before the server is ready", async (t) => {
  const { model, gpu, start, fetch, connection } = fakeSpeech(t);
  const pending = Promise.withResolvers();
  start.mock.mockImplementation(() => pending.promise);
  t.mock.method(model, "decode", async () => ({ text: "file" }));
  await model.install();
  const queued = Promise.withResolvers();
  model.queue = queued.promise;
  const file = model.transcribe("file.wav");
  pending.resolve(connection);
  await gpu.starting;
  queued.resolve();
  await file;
  assert.equal(fetch.mock.callCount(), 0, "queued audio must take priority");
});

test("a server that exits during startup only warms after a successful retry", async (t) => {
  const { gpu, start, fetch, connection } = fakeSpeech(t);
  start.mock.mockImplementationOnce(async () => {
    throw new Error("GPU speech stopped.");
  });
  gpu.warm();
  await gpu.starting;
  assert.equal(gpu.runtimeError, true);
  assert.equal(fetch.mock.callCount(), 0);
  await gpu.stop();
  gpu.runtimeError = false;
  gpu.warm();
  await gpu.starting;
  assert.equal(gpu.connection, connection);
  assert.equal(fetch.mock.callCount(), 1, "prime the successful retry");
});

test("a real recording or shutdown cancels a pending silent request", async (t) => {
  const { model, gpu, fetch } = fakeSpeech(t);
  fetch.mock.mockImplementation(
    (_url, { signal }) => new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve({ ok: false }), { once: true });
    })
  );
  await model.install();
  await gpu.starting;
  assert.equal(fetch.mock.callCount(), 1);
  const first = fetch.mock.calls[0].arguments[1].signal;
  assert.equal(first.aborted, false);
  assert.equal((await model.warm(true)).gpuReady, true);
  assert.equal(first.aborted, true, "release the silent request for real audio");
  await gpu.stop();
  gpu.warm();
  await gpu.starting;
  assert.equal(fetch.mock.callCount(), 2, "a fresh server gets its own warm-up");
  await gpu.shutdown();
  assert.equal(fetch.mock.calls[1].arguments[1].signal.aborted, true, "abort on shutdown");
  gpu.warm();
  assert.equal(gpu.starting, null);
});
