const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");
const { installMicCaptureGlobals } = require("../lib/rendererTestHarness");

async function setup(t) {
  const { createManager } = await loadAudioManager(t, {
    cachePrefix: "only-whispers-mic-start-",
    settingsKey: "__micStartSettings",
    mockModules: {
      "/utils/logger": "export default { debug() {}, warn() {}, error() {}, info(...args) { globalThis.__micInfo(...args); } };",
    },
  });
  installMicCaptureGlobals(t);
  const { PreparedMicCapture } = await import("../../src/helpers/preparedMicCapture.js");
  const logs = [];
  globalThis.__micInfo = (message, data) => {
    if (message === "Recording start timing" || message === "Streaming start timing") logs.push(data);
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

  return { createManager, PreparedMicCapture, logs };
}

test("mic timing logs the first nonempty chunk once, including prepared audio", async (t) => {
  const { createManager, PreparedMicCapture, logs } = await setup(t);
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
      preparedMicCapture: new PreparedMicCapture(),
      getAudioConstraints: async () => {
        now += 10;
        return { audio: true };
      },
      micStreamHold: { acquireClone: () => null, adoptAndClone: (stream) => stream },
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
    assert.equal(await manager.startRecording(), true);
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
    assert.ok(
      Object.values(timing).every((v) => v === null || typeof v === "boolean" || Number.isFinite(v))
    );
    manager.teardownSpeechGate();
  }
  assert.equal(close.mock.callCount(), 2);
});

test("cancel before any audio logs a start with no first chunk", async (t) => {
  const { createManager, PreparedMicCapture, logs } = await setup(t);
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
  await new Promise(setImmediate);
  assert.equal(logs.length, 1, "cancel still logs one start");
  assert.equal(logs[0].firstChunkMs, null);
});

async function streamingManager(t, start) {
  const { createManager, PreparedMicCapture, logs } = await setup(t);
  const subscribe = () => () => {};
  const manager = createManager({
    preparedMicCapture: new PreparedMicCapture(),
    getAudioConstraints: async () => ({}),
    _acquireCaptureStream: async () => ({ getAudioTracks: () => [], getTracks: () => [] }),
    micStreamHold: { touch() {} },
    micRecovery: { stop() {} },
    _streamingCancellationGeneration: 0,
    cleanupPreview() {},
    _streamingStartSettlementWaiters: [],
    workletModuleLoaded: true,
    getStreamingProviderName: () => "fake",
    getStreamingProvider: () => ({
      onPartial: subscribe, onFinal: subscribe, onError: subscribe, onSessionEnd: subscribe,
      send() {},
      start,
    }),
    getOrCreateAudioContext: () => new globalThis.AudioContext(),
    getEffectiveSttLanguage: () => "en",
    getKeyterms: () => [],
    beginMicRecovery: async () => {},
    warmLocalRecording() {},
    _newCleanupGuess: () => null,
    _sendCleanupGuess() {},
  });
  t.after(() => manager.cleanupStreamingListeners());
  return { manager, logs };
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
