const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { GpuSpeech } = require("../../src/helpers/gpuSpeech");
const { LocalSpeechModel } = require("../../src/helpers/localModel");

test("GPU speech runs when installed and stops on removal", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => ({ ok: false }));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "only-whispers-gpu-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "gpu-speech");
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, "disabled"), "");
  const gpu = new GpuSpeech(dir);
  t.mock.method(gpu, "isInstalled", async () => require("node:fs").existsSync(gpu.directory));
  t.mock.method(gpu, "installFiles", async () => {
    await fs.mkdir(gpu.directory);
  });
  const start = t.mock.method(gpu, "start", async () => ({ device: "Test GPU" }));

  gpu.warm();
  await gpu.starting;
  assert.equal(start.mock.callCount(), 0, "the runner must wait for the GPU download");
  assert.equal((await gpu.getStatus()).state, "missing");

  const downloaded = await gpu.install();
  assert.equal(downloaded.state, "ready");
  await gpu.starting;
  assert.equal((await gpu.getStatus()).device, "Test GPU");
  assert.equal(fetch.mock.callCount(), 1, "one warm-up after download");

  assert.equal((await gpu.remove()).state, "missing");
  assert.equal(gpu.connection, null);
  await assert.rejects(fs.stat(gpu.root), { code: "ENOENT" });
});

function fakeSpeech(t) {
  const model = new LocalSpeechModel(os.tmpdir());
  const gpu = new GpuSpeech(os.tmpdir(), undefined, () => model.preloadGpuWorker());
  model.gpu = gpu;
  const connection = { device: "Test GPU", key: "fake", url: "http://127.0.0.1:1234" };
  t.mock.method(model, "installFiles", async () => {});
  t.mock.method(model, "installedModel", async () => ({ directory: model.directory }));
  const worker = t.mock.method(model, "getWorker", () => ({}));
  t.mock.method(gpu, "isInstalled", async () => true);
  t.mock.method(gpu.english, "isInstalled", async () => false);
  const start = t.mock.method(gpu, "start", async () => connection);
  const fetch = t.mock.method(globalThis, "fetch", async () => ({ ok: false }));
  return { model, gpu, start, worker, fetch, connection };
}

test("v3 stays available during the v2 upgrade and removal cancels the download", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "only-whispers-upgrade-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const gpu = new GpuSpeech(dir);
  await fs.mkdir(gpu.directory, { recursive: true });
  t.mock.method(gpu, "isInstalled", async () => require("node:fs").existsSync(gpu.directory));
  t.mock.method(gpu, "start", async () => ({ device: "GPU" }));
  const v2 = "parakeet-tdt-0.6b-v2.q8_0.gguf";
  await fs.writeFile(path.join(gpu.directory, v2 + ".download"), "abc");
  const requested = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (!url.startsWith("https:")) return { ok: false };
    requested.resolve({ url, opts });
    await new Promise((resolve) => opts.signal.addEventListener("abort", resolve));
    opts.signal.throwIfAborted();
  });
  const pending = assert.rejects(gpu.upgrade(), { name: "AbortError" });
  const { url, opts } = await requested.promise;
  assert.equal(
    url,
    "https://huggingface.co/opragmatico/parakeet-tdt-0.6b-v2-nemo-speech-gguf/resolve/da0de3b9ff0f0b219b71bee25e9ef296f0d9cf8c/" +
      v2
  );
  assert.equal(opts.headers.Range, "bytes=3-", "the upgrade resumes just v2");
  const status = await gpu.getStatus();
  assert.equal(status.totalBytes, 1436536140);
  assert.equal(status.downloadedBytes, 736402284);
  assert.equal(status.device, "GPU", "v3 starts before the v2 download finishes");
  assert.equal(status.state, "downloading");
  assert.equal((await gpu.remove()).state, "missing");
  await pending;
  assert.equal(opts.signal.aborted, true);
  await assert.rejects(fs.stat(gpu.root), { code: "ENOENT" });
});

test("manual Retry recovers v3 even when the v2 download fails", async (t) => {
  const { gpu, connection, fetch } = fakeSpeech(t);
  gpu.retryLater("v3 failed");
  fetch.mock.mockImplementation(async (url) => {
    if (url.startsWith("https:")) throw new Error("offline");
    return { ok: false };
  });
  await assert.rejects(gpu.install(), /offline/);
  await gpu.starting;
  assert.equal(gpu.connection, connection, "v3 recovers even when v2 is offline");
  await gpu.shutdown();
});

test("a missing v3 install never opts into a background download", async (t) => {
  const gpu = new GpuSpeech(os.tmpdir());
  t.mock.method(gpu.english, "isInstalled", async () => false);
  t.mock.method(gpu, "isInstalled", async () => false);
  const install = t.mock.method(gpu, "install", async () => {});
  await gpu.upgrade();
  assert.equal(install.mock.callCount(), 0);
});

test("v2 starts in the background and frees a preloaded CPU worker when idle", async (t) => {
  const { model, gpu, connection, worker } = fakeSpeech(t);
  gpu.english.isInstalled.mock.mockImplementation(async () => true);
  const ready = Promise.withResolvers();
  t.mock.method(gpu.english, "start", () => ready.promise);
  const previous = new EventEmitter();
  previous.ref = () => {};
  previous.kill = t.mock.fn(() => previous.emit("exit"));
  model.worker = previous;
  model.workerDirectory = model.directory;
  model.workerUsesGpu = true;
  const busy = Promise.withResolvers();
  model.queue = busy.promise;
  gpu.warm();
  await gpu.starting;
  assert.equal(gpu.connection, connection, "v3 does not wait for v2");
  assert.equal(gpu.english.connection, undefined);
  ready.resolve({ url: "http://127.0.0.1:2345", key: "second" });
  await gpu.english.starting;
  assert.equal(previous.kill.mock.callCount(), 0, "finish the current job before releasing RAM");
  busy.resolve();
  await new Promise(setImmediate);
  assert.equal(previous.kill.mock.callCount(), 1, "v2 releases the idle Sherpa worker");
  assert.equal(worker.mock.callCount(), 1);
  assert.notEqual(gpu.english.sidecar, gpu.sidecar);
  await gpu.english.shutdown();
  await gpu.shutdown();
});

test("launch starts a GPU worker for CPU preload and sends silence once", async (t) => {
  const { model, gpu, start, worker, fetch, connection } = fakeSpeech(t);
  await model.install();
  await gpu.starting;
  await new Promise(setImmediate);
  assert.deepEqual(
    worker.mock.calls.map((call) => call.arguments),
    [[model.directory, true]],
    "GPU readiness starts the retry worker before the first recording"
  );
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

test("GPU recovery replaces the idle CPU worker and removal frees the preload", async (t) => {
  const { model, gpu, connection, worker } = fakeSpeech(t);
  const makeWorker = (usesGpu) => {
    const child = new EventEmitter();
    child.ref = () => {};
    child.kill = t.mock.fn(() => child.emit("exit"));
    model.worker = child;
    model.workerDirectory = model.directory;
    model.workerUsesGpu = usesGpu;
    return child;
  };
  const cpu = makeWorker(false);
  worker.mock.mockImplementation((_directory, usesGpu) => makeWorker(usesGpu));
  const busy = Promise.withResolvers();
  model.queue = busy.promise;
  gpu.warm();
  await gpu.starting;
  assert.equal(gpu.connection, connection);
  assert.equal(cpu.kill.mock.callCount(), 0, "finish the active CPU job first");
  busy.resolve();
  await new Promise(setImmediate);
  assert.equal(model.workerUsesGpu, true, "GPU recovery starts preload after CPU work");
  assert.equal(cpu.kill.mock.callCount(), 1);
  const preloaded = model.worker;
  t.mock.method(gpu, "remove", async () => gpu.stop());
  await model.removeGpuSpeech();
  assert.equal(preloaded.kill.mock.callCount(), 1, "removal frees the preloaded worker");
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

test("after a failed start, dictations return to GPU speech without a click", async (t) => {
  const { model, gpu, start, fetch, connection, worker } = fakeSpeech(t);
  gpu.logger = { warn: t.mock.fn() };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  start.mock.mockImplementationOnce(async () => {
    throw new Error("GPU speech stopped.");
  });
  gpu.warm();
  await gpu.starting;
  assert.equal(gpu.runtimeError, true);
  assert.equal(fetch.mock.callCount(), 0);
  await model.warm(true);
  assert.equal(worker.mock.calls.at(-1).arguments[1], false, "use the CPU during the wait");
  t.mock.timers.tick(59999);
  assert.equal(start.mock.callCount(), 1);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(start.mock.callCount(), 2, "GPU speech retries after one minute");
  const [message, details] = gpu.logger.warn.mock.calls[0].arguments;
  assert.equal(message, "GPU speech could not start");
  assert.equal(details.error, "GPU speech stopped.");
  assert.equal(details.retryMinutes, 1);
  await gpu.starting;
  assert.equal(gpu.connection, connection);
  assert.equal(fetch.mock.callCount(), 1, "prime the successful retry");
  await model.warm(true);
  assert.equal(worker.mock.calls.at(-1).arguments[1], true, "the next dictation uses the GPU");
});

test("GPU retries stop after 1, 5 and 15 minutes or when removed or shut down", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const action of ["exhaust", "remove", "shutdown"]) {
    const { gpu, start } = fakeSpeech(t);
    gpu.root = await fs.mkdtemp(path.join(os.tmpdir(), "only-whispers-gpu-retry-"));
    t.after(() => fs.rm(gpu.root, { recursive: true, force: true }));
    start.mock.mockImplementation(async () => {
      throw new Error("GPU unavailable");
    });
    gpu.warm();
    await gpu.starting;
    if (action === "exhaust") {
      for (const [index, minutes] of [1, 5, 15].entries()) {
        t.mock.timers.tick(minutes * 60000 - 1);
        assert.equal(start.mock.callCount(), index + 1);
        t.mock.timers.tick(1);
        await new Promise(setImmediate);
        assert.equal(start.mock.callCount(), index + 2);
      }
    } else {
      await gpu[action]();
    }
    t.mock.timers.tick(3600000);
    await new Promise(setImmediate);
    assert.equal(start.mock.callCount(), action === "exhaust" ? 4 : 1);
  }
});

test("a real recording or shutdown cancels a pending silent request", async (t) => {
  const { model, gpu, fetch } = fakeSpeech(t);
  fetch.mock.mockImplementation(
    (_url, { signal }) =>
      new Promise((resolve) => {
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
