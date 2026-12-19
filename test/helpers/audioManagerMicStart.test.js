const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");
const { installMicCaptureGlobals } = require("../lib/rendererTestHarness");

async function setup(t) {
  const { createManager, vite } = await loadAudioManager(t, {
    cachePrefix: "only-whispers-mic-start-",
    settingsKey: "__micStartSettings",
    mockModules: {
      "/utils/logger":
        "export default { debug() {}, warn() {}, error() {}, info(...args) { globalThis.__micInfo(...args); } };",
    },
  });
  installMicCaptureGlobals(t);
  const { PreparedMicCapture } = await import("../../src/helpers/preparedMicCapture.js");
  const logs = [];
  globalThis.__micInfo = (message, data) => {
    if (message === "Recording start timing" || message === "Streaming start timing")
      logs.push(data);
  };
  const original = globalThis.MediaRecorder;
  globalThis.MediaRecorder = class extends EventTarget {
    start() {
      this.state = "recording";
    }
  };
  t.after(() => {
    delete globalThis.__micInfo;
    if (original) globalThis.MediaRecorder = original;
    else delete globalThis.MediaRecorder;
  });

  return { createManager, PreparedMicCapture, logs, vite };
}

test("mic timing logs the first nonempty chunk once, including prepared audio", async (t) => {
  const { createManager, PreparedMicCapture, logs } = await setup(t);
  const saved = [];
  globalThis.window.electronAPI.logStartTiming = (data) => saved.push(data);
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const chunk = { data: new Blob(["audio"]) };
  const { getUserMedia } = navigator.mediaDevices;
  navigator.mediaDevices.getUserMedia = async () => {
    now += 15;
    return getUserMedia();
  };
  const close = t.mock.fn();
  globalThis.MediaStreamTrackProcessor = class {
    readable = { getReader: () => ({ read: async () => ({ value: { close } }), cancel() {} }) };
  };
  t.after(() => delete globalThis.MediaStreamTrackProcessor);
  for (const prepare of [false, true]) {
    const manager = createManager({
      _micWarmedAt: prepare ? Date.now() : 0,
      preparedMicCapture: new PreparedMicCapture(),
      getAudioConstraints: async () => {
        now += 10;
        return { audio: true };
      },
      micRecovery: { stop() {} },
      acquireHealthyMicStream: async (stream) => {
        now += 5;
        return stream;
      },
      shouldUseStreaming: () => false,
      beginMicRecovery: async () => {},
      warmLocalRecording() {},
      _startLocalLiveText() {},
    });
    t.after(() => manager.teardownSpeechGate());
    if (prepare) {
      const prepared = await manager.prepareMicCapture(performance.timeOrigin + now - 20);
      now += 50;
      prepared.recorder.ondataavailable(chunk);
      now += 20;
    }
    const start = now;
    const events = {
      pillShownAt: performance.timeOrigin + start - 118,
      listeningPaintAt: start - 110,
      targetCaptureAt: start - 10,
      targetCaptureMs: 8,
      awaitedTargetCapture: true,
      awaitedCleanupMode: false,
    };
    assert.equal(await manager.startRecording(false, undefined, events), true);
    manager.mediaRecorder.ondataavailable({ data: new Blob() });
    now += 60;
    manager.mediaRecorder.ondataavailable(chunk);
    manager.mediaRecorder.ondataavailable(chunk);
    assert.equal(logs.length, 0);
    manager.mediaRecorder.stop = () => {};
    manager.stopRecording();
    await new Promise(setImmediate);
    assert.equal(logs.length, 1, "one timing row per start");
    const timing = logs.pop();
    assert.equal(saved.length, 1, "one disk entry per dictation");
    const entry = saved.pop();
    assert.equal(entry.startEpochMs, Math.round(performance.timeOrigin + start));
    assert.equal(entry.streaming, false);
    assert.equal(entry.pillShownMs, -118);
    assert.equal(entry.listeningPaintMs, -110);
    assert.equal(entry.targetCaptureStartMs, -10);
    assert.equal(entry.targetCaptureMs, 8);
    assert.equal(entry.awaitedTargetCapture, true);
    assert.equal(entry.awaitedCleanupMode, false);
    assert.equal(entry.micWarm, prepare, "warmth is sampled before the mic opens");
    assert.equal(entry.micWaitMs, prepare ? 0 : 30);
    assert.equal(timing.startRequestMs, start);
    assert.equal(timing.hotkeyMs, prepare ? -120 : null);
    assert.equal(timing.prepareMs, prepare ? -100 : null);
    assert.equal(timing.getUserMediaCallMs, prepare ? -90 : 10);
    assert.equal(timing.getUserMediaReturnMs, prepare ? -75 : 25);
    assert.equal(timing.trackReadyMs, prepare ? -70 : 30);
    assert.equal(timing.firstFrameMs, prepare ? -70 : 30, "first raw frame uses the start clock");
    assert.equal(timing.stopMs, prepare ? 60 : 90);
    assert.equal(timing.micRequestMs, prepare ? -100 : 0);
    assert.equal(timing.lookupDoneMs, prepare ? -90 : 10);
    assert.equal(timing.micOpenMs, prepare ? -70 : 30);
    assert.equal(timing.firstChunkMs, prepare ? -20 : 90, "first chunk uses the start clock");
    assert.equal(entry.recordingId, manager.startTiming.recordingId);
    assert.match(entry.recordingId, /^[0-9a-f-]{36}$/);
    const textFields = ["cueStateBefore", "levelCtxState", "outputDevice", "recordingId"];
    assert.ok(
      Object.entries(timing).every(
        ([key, v]) =>
          v === null ||
          typeof v === "boolean" ||
          Number.isFinite(v) ||
          (textFields.includes(key) && typeof v === "string")
      )
    );
    assert.equal(typeof timing.levelCtxState, "string", "logs the level context state");
    manager.teardownSpeechGate();
  }
  assert.equal(close.mock.callCount(), 2);
});

test("cancel before any audio logs a start with no first chunk", async (t) => {
  const { createManager, PreparedMicCapture, logs } = await setup(t);
  const deliveries = [];
  globalThis.window.electronAPI.logDictationTiming = (entry) => deliveries.push(entry);
  const manager = createManager({
    preparedMicCapture: new PreparedMicCapture(),
    getAudioConstraints: async () => ({}),
    _acquireCaptureStream: async () => ({ getAudioTracks: () => [] }),
    micRecovery: { stop() {} },
    beginMicRecovery: async () => {},
    warmLocalRecording() {},
    _startLocalLiveText() {},
    persistDiscardedBatchRecording() {},
    cleanupPreview() {},
  });
  t.after(() => manager.teardownSpeechGate());
  assert.equal(await manager.startRecording(), true);
  manager.mediaRecorder.stop = function () {
    this.ondataavailable({ data: new Blob() });
    this.dispatchEvent(new Event("stop"));
    this.onstop();
  };
  assert.equal(manager.cancelRecording(), true);
  assert.equal(deliveries[0].recordingId, manager.startTiming.recordingId);
  assert.equal(deliveries[0].delivery, "cancelled");
  assert.equal(deliveries[0].pasteMs, undefined);
  await new Promise(setImmediate);
  assert.equal(logs.length, 1, "cancel still logs one start");
  assert.equal(logs[0].firstChunkMs, null);
});

async function streamingManager(t, start) {
  const { createManager, PreparedMicCapture, logs, vite } = await setup(t);
  const subscribe = () => () => {};
  const manager = createManager({
    preparedMicCapture: new PreparedMicCapture(),
    getAudioConstraints: async () => ({}),
    _acquireCaptureStream: async () => ({ getAudioTracks: () => [], getTracks: () => [] }),
    micRecovery: { stop() {} },
    _streamingCancellationGeneration: 0,
    streamingCleanupFns: [],
    cleanupPreview() {},
    _streamingStartSettlementWaiters: [],
    workletModuleLoaded: true,
    getStreamingProviderName: () => "fake",
    getStreamingProvider: () => ({
      onPartial: subscribe,
      onFinal: subscribe,
      onError: subscribe,
      onSessionEnd: subscribe,
      send() {},
      start,
    }),
    persistentAudioContext: new globalThis.AudioContext(),
    getEffectiveSttLanguage: () => "en",
    getKeyterms: () => [],
    beginMicRecovery: async () => {},
    warmLocalRecording() {},
    _newCleanupGuess: () => null,
    _sendCleanupGuess() {},
  });
  t.after(() => manager.cleanupStreamingListeners());
  return { manager, logs, vite };
}

test("a slow cue can finish after stop without delaying the recording", async (t) => {
  const { manager, vite } = await streamingManager(t, async () => ({ success: true }));
  const { playStartCue } = await vite.ssrLoadModule("/utils/dictationCues.js");
  globalThis.__micStartSettings.audioCuesEnabled = true;
  const resume = Promise.withResolvers();
  const saved = [];
  globalThis.window.electronAPI.logStartTiming = (data) => saved.push(data);
  globalThis.window.AudioContext = class {
    state = "suspended";
    baseLatency = 0.01;
    outputLatency = 0.03;
    currentTime = 0;
    async resume() {
      await resume.promise;
      this.state = "running";
    }
    createOscillator() {
      return { frequency: { setValueAtTime() {} }, connect() {}, start() {}, stop() {} };
    }
    createGain() {
      return {
        gain: {
          setValueAtTime() {},
          linearRampToValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
      };
    }
  };
  let now = 100;
  t.mock.method(performance, "now", () => now);
  assert.equal(await manager.startStreamingRecording(), true);
  now += 20;
  manager.startTiming.cueDone = playStartCue(manager.startTiming);
  manager.streamingProcessor.port.onmessage({ data: new ArrayBuffer(1600) });
  manager._finalizeStreamingRecording = async () => {};
  await manager.stopStreamingRecording();
  await new Promise(setImmediate);
  assert.equal(saved.length, 0);
  now += 400;
  resume.resolve();
  await new Promise(setImmediate);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].streaming, true);
  assert.equal(saved[0].cueStateBefore, "new");
  assert.equal(saved[0].cueCalledMs, 20);
  assert.equal(saved[0].cueResumeMs, 400);
  assert.equal(saved[0].cueRunningMs, 420);
  assert.equal(saved[0].cueScheduledMs, 420);
  assert.equal(saved[0].cueOutputLatencyMs, 40);
});

test("streaming logs the waveform state before resume and late cleanup readiness", async (t) => {
  const { manager, logs } = await streamingManager(t, async () => ({ success: true }));
  const cleanup = Promise.withResolvers();
  const events = { cleanupDone: cleanup.promise };
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const context = manager.persistentAudioContext;
  context.state = "suspended";
  context.resume = async () => {
    now += 80;
    context.state = "running";
  };
  assert.equal(await manager.startStreamingRecording(false, events), true);
  manager.streamingProcessor.port.onmessage({ data: new ArrayBuffer(1600) });
  manager._finalizeStreamingRecording = async () => {};
  await manager.stopStreamingRecording();
  await new Promise(setImmediate);
  assert.equal(logs.length, 0, "only the log waits for cleanup");
  events.cleanupModeReadyAt = now + 20;
  cleanup.resolve();
  await new Promise(setImmediate);
  assert.equal(logs[0].levelCtxState, "suspended");
  assert.equal(logs[0].levelCtxRunningMs, 80);
  assert.equal(logs[0].cleanupModeReadyMs, 100);
});

for (const streaming of [false, true]) {
  test(`cancel during ${streaming ? "streaming" : "prepared"} device lookup skips mic open`, async (t) => {
    const { manager } = await streamingManager(t, async () => {});
    const lookup = Promise.withResolvers();
    const previous = crypto.randomUUID();
    manager.startTiming = { recordingId: previous };
    const deliveries = [];
    globalThis.window.electronAPI.logDictationTiming = (event) => deliveries.push(event);
    const looking = Promise.withResolvers();
    manager.getAudioConstraints = () => {
      looking.resolve();
      return lookup.promise;
    };
    const acquire = t.mock.method(manager, "_acquireCaptureStream");
    const starting = streaming ? manager.startStreamingRecording() : manager.prepareMicCapture();
    await looking.promise;
    manager.cancelPreparedMicCapture();
    const cancelling = streaming && manager.cancelStreamingRecording();
    lookup.resolve({ audio: true });
    await cancelling;
    await starting;
    assert.equal(acquire.mock.callCount(), 0, "cancel during lookup must skip mic open");
    if (streaming) {
      assert.equal(deliveries.length, 1);
      assert.notEqual(
        deliveries[0].recordingId,
        previous,
        "a cancelled lookup never uses the prior ID"
      );
      assert.equal(deliveries[0].delivery, "cancelled");
    }
  });

  test(`cancel while preparing never reopens the ${streaming ? "streaming" : "batch"} mic`, async (t) => {
    const { manager } = await streamingManager(t, async () => {});
    const open = Promise.withResolvers();
    const stop = t.mock.fn();
    const acquire = t.mock.method(manager, "_acquireCaptureStream");
    void manager.preparedMicCapture.prepare(() => open.promise);
    let cancelled = false;
    const starting = streaming
      ? manager.startStreamingRecording()
      : manager.startRecording(false, () => cancelled);
    cancelled = true;
    manager.cancelPreparedMicCapture();
    const cancelling = streaming && manager.cancelStreamingRecording();
    open.resolve({ stream: { getTracks: () => [{ stop }] } });
    await cancelling;
    const started = await starting;
    assert.equal(acquire.mock.callCount(), 0, "cancel must not reopen the mic");
    assert.equal(stop.mock.callCount(), 1);
    assert.equal(started, false);
  });
}

test("cancel while the streaming provider connects still logs the first chunk and stop", async (t) => {
  const connecting = Promise.withResolvers();
  const connected = Promise.withResolvers();
  const { manager, logs } = await streamingManager(t, () => {
    connecting.resolve();
    return connected.promise;
  });
  const starting = manager.startStreamingRecording();
  await connecting.promise;
  manager.streamingProcessor.port.onmessage({ data: new ArrayBuffer(1600) });
  const cancelling = manager.cancelStreamingRecording();
  await new Promise(setImmediate);
  assert.equal(logs.length, 1, "a cancelled streaming start has one timing row");
  connected.resolve({ success: true });
  assert.equal(await starting, false);
  assert.equal(await cancelling, true);
  await new Promise(setImmediate);
  assert.equal(logs.length, 1, "settling the connection adds no second row");
  assert.ok(Number.isFinite(logs[0].firstChunkMs));
  assert.ok(Number.isFinite(logs[0].stopMs));
});

test("a streaming failure that keeps the mic still logs one start", async (t) => {
  const { manager, logs } = await streamingManager(t, async () => ({ success: false }));
  assert.equal(await manager.startStreamingRecording(), true);
  assert.equal(manager._streamingFailoverReason, "session_unavailable");
  manager.streamingProcessor.port.onmessage({ data: new ArrayBuffer(1600) });
  manager._finalizeStreamingRecording = async () => {};
  await manager.stopStreamingRecording();
  await new Promise(setImmediate);
  assert.equal(logs.length, 1, "kept stream has a timing row");
  assert.ok(Number.isFinite(logs[0].stopMs));
  assert.ok(Number.isFinite(logs[0].firstChunkMs));
});
