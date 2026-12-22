const test = require("node:test");
const { EventEmitter } = require("node:events");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { CudaSpeech, MODELS } = require("../../src/helpers/cudaSpeech");
const { LocalSpeechModel } = require("../../src/helpers/localModel");
const { LocalCleanup } = require("../../src/helpers/localCleanup");
const { GpuSpeech } = require("../../src/helpers/gpuSpeech");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cuda-speech-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const model = new LocalSpeechModel(dir);
  model.cuda ??= new CudaSpeech(dir);
  model.gpu ??= new GpuSpeech(dir);
  model.cleanup = new LocalCleanup(dir);
  t.mock.method(model.cleanup, "checkGpu", async () => ({}));
  t.mock.method(model.cleanup, "install", async () => {});
  t.mock.method(model.gpu, "warm", () => {});
  return model;
}

test("saved raw speech skips Qwen on startup, switches unload it, Mistral and Parakeet restore it", async (t) => {
  const model = await setup(t);
  const { cleanup, cuda } = model;
  const installed = t.mock.method(cleanup, "isInstalled", async () => true);
  t.mock.method(cuda, "prepare", async () => {});
  t.mock.method(cuda, "start", async (key) => {
    cuda.ready = key;
  });
  await cuda.select("nano");
  await model.syncCleanup(false);
  assert.equal(cleanup.install.mock.callCount(), 0, "saved Nano must not start Qwen");
  cleanup.warm();
  cleanup.scheduleRetry();
  assert.equal(installed.mock.callCount(), 0);
  assert.equal(cleanup.retryAt, null);
  assert.equal((await cleanup.getStatus()).pausedForSpeech, true);
  await model.syncCleanup(true);
  assert.equal(cleanup.install.mock.callCount(), 1);
  assert.equal((await cleanup.getStatus()).pausedForSpeech, false, "Mistral keeps Qwen available");
  await model.syncCleanup(false);
  await model.chooseSpeech("parakeet");
  assert.equal(cleanup.install.mock.callCount(), 2);
  cleanup.controller = new AbortController();
  const { signal } = cleanup.controller;
  await model.chooseSpeech("kiita");
  assert.ok(signal.aborted);
  assert.equal((await cleanup.getStatus()).pausedForSpeech, true);
  assert.equal(cleanup.install.mock.callCount(), 2);
});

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

test("a model switch during a recording never sends Nano or Kiita text to Luna", async (t) => {
  const { window } = installBrowserGlobals(t, { window: { dispatchEvent() {} } });
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-speech-switch-",
    mockModules: {
      "/utils/logger":
        "const f = () => {}; export default { debug: f, info: f, warn: f, error: f, logReasoning: f };",
    },
  });
  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({ cleanupProvider: "openai", cleanupModel: "gpt-6-luna" });
  const words = (name) => Array.from({ length: 24 }, (_, i) => name + i).join(" ");

  // The real model queue and renderer code, with a fake worker, Luna and GPU.
  // switchAt: "before" the warm-up answers, or "between" its answer and the first audio.
  const record = async (from, to, switchAt) => {
    const model = await setup(t);
    model.getDictionary = () => [];
    const { cuda, gpu } = model;
    const loaded = Promise.withResolvers();
    t.mock.method(cuda, "prepare", async () => {});
    t.mock.method(cuda, "start", async (key) => {
      await loaded.promise;
      cuda.ready = key;
    });
    t.mock.method(gpu, "stop", async () => (gpu.connection = null));
    gpu.connection = from === "parakeet" ? { key: "fake" } : null;
    cuda.selected = from;
    cuda.ready = from !== "parakeet" && from;
    t.mock.method(model, "installedModel", async () => ({ model: "v3", directory: "v3" }));
    t.mock.method(model, "retireWorker", async () => {});
    const worker = new EventEmitter();
    worker.ref = worker.unref = worker.kill = () => {};
    worker.channel = { ref() {}, unref() {} };
    worker.send = ({ draftId, chunk }) => {
      if (chunk) worker.emit("message", { written: true });
      const text = words(cuda.selected);
      if (draftId)
        worker.emit("message", { draftId, draft: { text, samples: 96000, finished: 0 } });
    };
    t.mock.method(model, "getWorker", () => (model.worker = worker));

    const luna = [];
    const signedIn = Promise.withResolvers();
    let session;
    window.electronAPI = {
      getLocalSpeechProvider: async () => cuda.selected,
      warmLocalModel: (details) => model.warm(details),
      localCleanupReady: async () => false,
      chatgptStatus: () => signedIn.promise,
      captureFieldContext: async () => null,
      writeLocalRecordingChunk: async (_id, bytes, early) => {
        session ??= model.startRecording(early);
        await session.write(Buffer.from(bytes));
        return true;
      },
      cancelLocalRecording: async () => {},
      transcribeLiveText: async () => session.draft(),
      chatgptSocketPrefill: async (text, options) => {
        luna.push([options.rolling ? "rolling" : "release", text]);
        return { success: true };
      },
      chatgptSocketEarly: async (text) => luna.push(["guess", text]),
    };
    const settle = async () => {
      for (let i = 0; i < 30; i++) await new Promise(setImmediate);
    };
    const start = () => {
      const change = model.chooseSpeech(to);
      if (to === "parakeet") gpu.connection = { key: "fake" };
      return change;
    };
    let change = switchAt === "before" && start();
    await settle();
    const now = performance.now();
    const manager = Object.assign(Object.create(AudioManager.prototype), {
      startTiming: { recordingId: crypto.randomUUID() },
      isRecording: true,
      recordingStartTime: Date.now(),
      audioChunks: [new Blob(["audio"])],
      _batchSegments: [],
      mediaRecorder: { mimeType: "audio/webm" },
      _captureStart: now - 5000,
      streamingFinalText: "",
      streamingPartialText: "",
      isReasoningAvailable: async () => true,
      processWithReasoningModel: async () => "Cleaned.",
    });
    void manager.beginCleanupMode(manager.startTiming.recordingId);
    manager.warmLocalRecording();
    manager._startLocalLiveText();
    const live = manager._localLive;
    clearInterval(live.timer);
    await settle();
    if (switchAt === "between") change = start();
    loaded.resolve();
    if (change) await change;
    signedIn.resolve({ signedIn: true });
    await settle();
    // Four seconds in, right after a pause: every kind of Luna read is due.
    live.startedAt = now - 4000;
    live.speechEndAt = now - 4500;
    await manager._decodeLocalLiveText(live);
    manager._prefillAtRelease(performance.now());
    session?.cancel();
    return { luna, manager, selected: cuda.selected };
  };

  const normal = await record("parakeet");
  assert.deepEqual(
    normal.luna.map(([kind, text]) => [kind, text.includes("parakeet0")]),
    [
      ["rolling", true],
      ["guess", true],
      ["release", true],
    ],
    "Parakeet drafts still reach Luna"
  );
  for (const to of ["nano", "kiita"]) {
    for (const switchAt of ["before", "between"]) {
      const { luna, manager, selected } = await record("parakeet", to, switchAt);
      assert.equal(selected, to);
      assert.deepEqual(luna, [], `no ${to} text reaches Luna, switch ${switchAt} the answer`);
      assert.equal(await manager.processTranscription(words(to), to), words(to));
    }
    const back = await record(to, "parakeet", "between");
    assert.equal(back.selected, "parakeet");
    assert.deepEqual(back.luna, [], "a recording that started raw sends no drafts");
    assert.equal(
      await back.manager.processTranscription(words("parakeet"), "parakeet"),
      "Cleaned.",
      "Parakeet text is still cleaned"
    );
  }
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
