const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");
const { installMicCaptureGlobals } = require("../lib/rendererTestHarness");

async function setup(t) {
  const { AudioManager, createManager, vite } = await loadAudioManager(t, {
    cachePrefix: "only-whispers-mic-start-",
    settingsKey: "__micStartSettings",
    mockModules: {
      "/stores/settingsStore": `
        export const getSettings = () => globalThis.__micStartSettings;
        export const useSettingsStore = {
          subscribe: (listener) => ((globalThis.__micSettingsChanged = listener), () => {}),
        };
        export const getEffectiveCleanupModel = () => null;
        export const selectResolvedLLMConfig = () => ({ model: null, provider: null });
      `,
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
    delete globalThis.__micSettingsChanged;
    if (original) globalThis.MediaRecorder = original;
    else delete globalThis.MediaRecorder;
  });

  return { AudioManager, createManager, PreparedMicCapture, logs, vite };
}

test("a cached system mic opens without listing devices at press or recovery", async (t) => {
  const { AudioManager } = await setup(t);
  const manager = new AudioManager();
  const devices = [
    { kind: "audioinput", deviceId: "desk", label: "Desk" },
    { kind: "audioinput", deviceId: "usb", label: "Headset" },
    { kind: "audiooutput", deviceId: "default", label: "Speakers" },
  ];
  let name = "Desk";
  globalThis.window.electronAPI.getSystemDefaultMicrophone = async () => ({ name });
  const list = t.mock.method(navigator.mediaDevices, "enumerateDevices", async () => devices);
  const open = t.mock.method(navigator.mediaDevices, "getUserMedia");
  await manager.cacheMicrophoneDeviceId();
  assert.equal(open.mock.callCount(), 0, "preparing the list never opens the mic");
  assert.equal((await manager.getAudioConstraints()).audio.deviceId.exact, "desk");
  name = "Headset";
  list.mock.resetCalls();
  const prepared = await manager.prepareMicCapture();
  assert.equal(
    open.mock.calls[0].arguments[0].audio.deviceId.exact,
    "usb",
    "use the latest system default"
  );
  assert.equal(list.mock.callCount(), 0, "skip device lists for mic selection and output logging");
  assert.equal(prepared.timing.outputDevice, "Speakers");
  manager.isRecording = true;
  await manager.beginMicRecovery(prepared.stream);
  assert.equal(list.mock.callCount(), 0, "recovery uses the same device list");
  assert.ok(manager.micRecovery.inputs.deviceIds.has("usb"));
  manager.isRecording = false;
  manager.micRecovery.stop();
  manager.cancelPreparedMicCapture();
  manager.cleanup();
});

test("device changes refresh the mic list without opening it or accepting stale replies", async (t) => {
  const { AudioManager } = await setup(t);
  const manager = new AudioManager();
  const old = Promise.withResolvers();
  const list = t.mock.method(navigator.mediaDevices, "enumerateDevices", async () => [
    { kind: "audioinput", deviceId: "new", label: "Desk" },
  ]);
  list.mock.mockImplementationOnce(() => old.promise);
  const open = t.mock.method(navigator.mediaDevices, "getUserMedia");
  globalThis.window.electronAPI.getSystemDefaultMicrophone = async () => ({ name: "Desk" });
  const initial = manager.cacheMicrophoneDeviceId();
  manager._onDeviceChange();
  await new Promise(setImmediate);
  assert.equal(list.mock.callCount(), 2, "refresh immediately on devicechange");
  old.resolve([{ kind: "audioinput", deviceId: "stale", label: "Desk" }]);
  await initial;
  assert.equal(
    (await manager.getAudioConstraints()).audio.deviceId.exact,
    "new",
    "ignore stale device replies"
  );
  list.mock.mockImplementationOnce(async () => [
    { kind: "audioinput", deviceId: "replacement", label: "Desk" },
  ]);
  manager._onDeviceChange();
  await new Promise(setImmediate);
  assert.equal(
    (await manager.getAudioConstraints()).audio.deviceId.exact,
    "replacement",
    "replace a populated list after devicechange"
  );
  assert.equal(open.mock.callCount(), 0);
  manager.cleanup();
});

test("a rotated mic ID is resolved again even without a device change event", async (t) => {
  const { AudioManager } = await setup(t);
  globalThis.__micStartSettings = {
    microphoneSelectionMode: "specific",
    selectedMicDeviceId: "old",
    selectedMicDeviceLabel: "Desk",
  };
  const manager = new AudioManager();
  let deviceId = "old";
  t.mock.method(navigator.mediaDevices, "enumerateDevices", async () => [
    { kind: "audioinput", deviceId, label: "Desk" },
  ]);
  await manager.cacheMicrophoneDeviceId();
  deviceId = "new";
  const open = t.mock.method(navigator.mediaDevices, "getUserMedia");
  open.mock.mockImplementationOnce(async () => {
    throw Object.assign(new Error(), { name: "OverconstrainedError", constraint: "deviceId" });
  });
  assert.equal(await manager.prepareMicCapture(), null);
  assert.equal(open.mock.calls[0].arguments[0].audio.deviceId.exact, "old");
  assert.equal(
    (await manager.getAudioConstraints()).audio.deviceId.exact,
    "new",
    "discard the stale list after a failed open"
  );
  manager.cleanup();
});

test("a hidden mic ID and a late list cannot pin the wrong mic", async (t) => {
  const { AudioManager } = await setup(t);
  const manager = new AudioManager();
  const pending = Promise.withResolvers();
  const list = t.mock.method(navigator.mediaDevices, "enumerateDevices", async () => [
    { kind: "audioinput", deviceId: "new", label: "Desk" },
  ]);
  list.mock.mockImplementationOnce(async () => [{ kind: "audioinput", deviceId: "" }]);
  globalThis.window.electronAPI.getSystemDefaultMicrophone = async () => ({ name: "Desk" });
  await manager.cacheMicrophoneDeviceId();
  list.mock.mockImplementationOnce(() => pending.promise);
  const lookup = manager.cacheMicrophoneDeviceId();
  assert.equal(list.mock.callCount(), 2, "retry a list hidden before permission");
  manager._clearMicDeviceCache();
  pending.resolve([{ kind: "audioinput", deviceId: "old", label: "Desk" }]);
  await lookup;
  assert.equal(
    (await manager.getAudioConstraints()).audio.deviceId.exact,
    "new",
    "ignore a pending list after clearing the cache"
  );
  manager.cleanup();
});

test("mic timing logs the first nonempty chunk once, including prepared audio", async (t) => {
  const { createManager, PreparedMicCapture, logs } = await setup(t);
  const saved = [];
  globalThis.window.electronAPI.logStartTiming = (data) => saved.push(data);
  const progress = [];
  globalThis.window.electronAPI.logDictationProgress = (entry) => progress.push(entry);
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
      clockOrigin: performance.timeOrigin + 1200,
      hotkeyAt: prepare ? performance.timeOrigin + 1200 + start - 120 : null,
      pillShownAt: performance.timeOrigin + 1200 + start - 118,
      prepareReceivedAt: start - 115,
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
    await new Promise(setImmediate);
    assert.deepEqual(progress.map((entry) => entry.stage), ["mic-start", "recording", "first-chunk"]);
    assert.ok(progress.every((entry) => entry.recordingId === manager.startTiming.recordingId));
    assert.equal(logs.length, 0);
    manager.mediaRecorder.stop = () => {};
    manager.stopRecording();
    assert.equal(progress.pop().stage, "stop");
    progress.length = 0;
    await new Promise(setImmediate);
    assert.equal(logs.length, 1, "one timing row per start");
    const timing = logs.pop();
    assert.equal(saved.length, 1, "one disk entry per dictation");
    const entry = saved.pop();
    assert.equal(
      entry.startEpochMs,
      Math.round(events.clockOrigin + start),
      "use the clock at key-down"
    );
    assert.equal(entry.streaming, false);
    assert.equal(entry.pillShownMs, -118);
    assert.equal(entry.prepareReceivedMs, -115);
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

test("a start waits for the mic's first frame, not for the speakers", async (t) => {
  const { createManager, PreparedMicCapture } = await setup(t);
  const contexts = [];
  globalThis.AudioContext = class extends globalThis.AudioContext {
    constructor(options) {
      super(options);
      contexts.push(options);
    }
  };
  const frame = Promise.withResolvers();
  globalThis.MediaStreamTrackProcessor = class {
    readable = { getReader: () => ({ read: () => frame.promise, cancel() {} }) };
  };
  t.after(() => delete globalThis.MediaStreamTrackProcessor);
  const manager = createManager({
    preparedMicCapture: new PreparedMicCapture(),
    getAudioConstraints: async () => ({ audio: true }),
    acquireHealthyMicStream: async (stream) => stream,
    shouldUseStreaming: () => false,
    beginMicRecovery: async () => {},
    warmLocalRecording() {},
    _startLocalLiveText() {},
  });
  t.after(() => manager.teardownSpeechGate());
  const { timing } = await manager.prepareMicCapture();
  let heard = false;
  void Promise.resolve(timing.firstFrame).then(() => (heard = true));
  await new Promise(setImmediate);
  assert.equal(heard, false, "an open mic has not given sound yet");
  frame.resolve({ value: { close() {} } });
  await timing.firstFrame;
  assert.ok(timing.firstFrameAt);
  assert.equal(await manager.startRecording(), true);
  assert.deepEqual(contexts, [{ sinkId: { type: "none" } }], "the level meter opens no speakers");
});

test("after a start cue the speakers stay open until the recording ends", async (t) => {
  const { createManager, PreparedMicCapture, vite } = await setup(t);
  const { playStartCue } = await vite.ssrLoadModule("/utils/dictationCues.js");
  let open = 0;
  globalThis.window.AudioContext = class {
    state = "running";
    currentTime = 0;
    createOscillator() {
      const stop = function () {
        this.onended?.();
      };
      return { frequency: { setValueAtTime() {} }, connect() {}, start() {}, stop };
    }
    createGain() {
      const gain = { setValueAtTime() {}, linearRampToValueAtTime() {} };
      gain.exponentialRampToValueAtTime = () => {};
      return { gain, connect() {} };
    }
    destination = "speakers";
    createConstantSource() {
      const offset = { value: 1 };
      const connect = (node) => assert.equal(node, "speakers");
      const start = () => {
        assert.ok(offset.value > 0 && offset.value < 0.00001, "a level that nobody can hear");
        open += 1;
      };
      return { offset, connect, start, stop: () => (open -= 1) };
    }
  };
  // Starts a recording. `during` runs while the cue still waits. With speakers that are already
  // open the cue is `early`.
  const start = async ({ during, early = false, ...props } = {}) => {
    const manager = createManager({
      preparedMicCapture: new PreparedMicCapture(),
      getAudioConstraints: async () => ({ audio: true }),
      acquireHealthyMicStream: async (stream) => stream,
      shouldUseStreaming: () => false,
      beginMicRecovery: async () => {},
      micRecovery: { stop() {} },
      warmLocalRecording() {},
      _startLocalLiveText() {},
      cleanupPreview() {},
      processAudio: async () => {},
      createBatchRecorder() {
        this.mediaRecorder = { state: "recording", stop() {} };
      },
      ...props,
    });
    t.after(() => manager.teardownSpeechGate());
    const events = {};
    const sound = Promise.withResolvers();
    events.cueDone = sound.promise.then(() => playStartCue(events, () => false));
    if (early) {
      sound.resolve();
      await events.cueDone;
    }
    const didStart = await manager.startRecording(false, undefined, events);
    assert.equal(didStart, !props.createBatchRecorder);
    assert.equal(open, early ? 1 : 0, "with the cue");
    during?.(manager);
    sound.resolve();
    await events.cueDone;
    await new Promise(setImmediate);
    return manager;
  };
  const cancel = (manager) => manager.cancelRecording({ skipHistory: true });
  globalThis.__micStartSettings.audioCuesEnabled = true;
  const stop = (manager) => manager.finalizeBatchRecording(null);
  // A lost mic can leave a recorder that has stopped, and only cleanup() ends that recording.
  const unload = (manager) => {
    manager.mediaRecorder.state = "inactive";
    manager.getStreamingProvider = () => ({});
    manager.cleanup();
  };
  for (const [end, early] of [[cancel], [stop], [stop, true], [unload]]) {
    const manager = await start({ early });
    assert.equal(open, 1, "open for the stop cue");
    void end(manager);
    assert.equal(open, 0, "they may close after the recording");
  }
  const manager = await start({ during: cancel });
  assert.equal(open, 0, "the recording was cancelled before the cue");
  // The cue of a cancelled recording can end when the next one runs.
  const [first, second] = [Promise.withResolvers(), Promise.withResolvers()];
  await manager.startRecording(false, undefined, { cueDone: first.promise });
  cancel(manager);
  const events = { cueDone: second.promise };
  await manager.startRecording(false, undefined, events);
  first.resolve(playStartCue({}, () => true));
  await new Promise(setImmediate);
  assert.equal(open, 0, "the cue of the cancelled recording");
  second.resolve(playStartCue(events, () => false));
  await new Promise(setImmediate);
  assert.equal(open, 1, "the cue of this recording");
  cancel(manager);
  assert.equal(open, 0, "nothing of either recording is left");
  const createBatchRecorder = () => {
    throw new Error("no recorder");
  };
  await start({ createBatchRecorder });
  assert.equal(open, 0, "the recording did not start");
  globalThis.__micStartSettings.audioCuesEnabled = false;
  await start();
  assert.equal(open, 0, "no cues, no speakers");
});

test("shortcut cancellation drops audio even during a mic change", async (t) => {
  const { createManager } = await setup(t);
  for (const state of ["recording", "inactive", "rotating"]) {
    const recorder = {
      state: state === "inactive" ? "inactive" : "recording",
      stop() {
        this.onstop?.();
      },
    };
    const persist = t.mock.fn();
    const finish = t.mock.fn();
    const manager = createManager({
      isRecording: true,
      recordingStartTime: Date.now() - 1500,
      mediaRecorder: recorder,
      audioChunks: [new Blob(["audio"])],
      _batchSegments: [new Blob(["segment"])],
      _recordingSpool: { finish },
      micRecovery: { stop() {} },
      cleanupPreview() {},
      createBatchRecorder() {},
      persistDiscardedBatchRecording: persist,
    });
    const swap = state === "rotating" && manager.replaceBatchMic({});
    assert.equal(manager.cancelRecording({ skipHistory: true }), true);
    if (swap) {
      manager._rotatingBatchRecorder = null;
      manager._rotationResolve();
      await swap;
    }
    assert.equal(persist.mock.callCount(), 0, `drop shortcut audio while ${state}`);
    assert.equal(finish.mock.callCount(), 1);
    assert.equal(manager.isRecording, false);
    assert.deepEqual(manager.audioChunks, []);
    assert.deepEqual(manager._batchSegments, []);
  }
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

test("streaming warmup refreshes the connection without opening the mic", async (t) => {
  const { manager } = await streamingManager(t);
  manager.shouldUseStreaming = () => true;
  manager.getStreamingProviderName = () => "mistral-realtime";
  globalThis.window.electronAPI.dictationRealtimeWarmup = async () => ({ success: true });
  const open = t.mock.method(navigator.mediaDevices, "getUserMedia");
  assert.equal(await manager.warmupStreamingConnection(), true);
  assert.equal(open.mock.callCount(), 0, "keep the mic closed between presses");
});

test("the Mistral key prepares live audio before the first mic open", async (t) => {
  const { AudioManager } = await setup(t);
  const contexts = [];
  globalThis.AudioContext = class extends globalThis.AudioContext {
    constructor(options) {
      super(options);
      contexts.push(options);
    }
  };
  const open = t.mock.method(navigator.mediaDevices, "getUserMedia");
  const connect = t.mock.fn(async () => ({ success: true }));
  globalThis.window.electronAPI.dictationRealtimeWarmup = connect;
  const manager = new AudioManager();
  globalThis.__micSettingsChanged({});
  assert.equal(contexts.length, 0, "without a key nothing is prepared");

  globalThis.__micStartSettings = { mistralApiKey: "made-up" };
  globalThis.__micSettingsChanged(globalThis.__micStartSettings);
  await new Promise(setImmediate);
  assert.deepEqual(contexts, [{ sampleRate: 16000 }], "the key makes the context");
  assert.equal(manager.workletModuleLoaded, true);
  assert.equal(open.mock.callCount(), 0, "the mic stays closed");
  assert.equal(connect.mock.callCount(), 0, "nothing goes to Mistral");

  const prepared = await manager.prepareMicCapture();
  assert.ok(await prepared.pcmTap.ready);
  assert.equal(contexts.length, 1, "the first dictation uses the same context");
  manager.cancelPreparedMicCapture();
  manager.cleanup();

  const next = new AudioManager();
  assert.equal(contexts.length, 2, "a new manager with a known key prepares at once");
  next.cleanup();
});

test("a shortcut stops the mic while the streaming processor is still loading", async (t) => {
  const { manager } = await streamingManager(t);
  const stop = t.mock.fn();
  const ready = Promise.withResolvers();
  manager._acquireCaptureStream = async () => ({
    getAudioTracks: () => [],
    getTracks: () => [{ stop }],
  });
  const loading = Promise.withResolvers();
  manager._openStreamingInput = () => {
    loading.resolve();
    return ready.promise;
  };
  const start = manager.startStreamingRecording();
  await loading.promise;
  const cancel = manager.cancelStreamingRecording();
  assert.equal(stop.mock.callCount(), 1, "stop the mic before the processor loads");
  ready.reject(new Error("processor failed"));
  assert.deepEqual(await Promise.all([start, cancel]), [false, true]);
  assert.equal(stop.mock.callCount(), 1);
});

test("streaming keeps mic audio local until the press is confirmed", async (t) => {
  const start = t.mock.fn(async () => ({ success: true }));
  const { manager } = await streamingManager(t, start);
  const recovery = Promise.withResolvers();
  manager.beginMicRecovery = () => recovery.promise;
  manager.shouldUseStreaming = () => true;
  const provider = manager.getStreamingProvider();
  const sent = Promise.withResolvers();
  provider.send = t.mock.fn(sent.resolve);
  manager.getStreamingProvider = () => provider;
  const { port1, port2 } = new MessageChannel();
  t.after(() => {
    port1.close();
    port2.close();
  });
  globalThis.AudioWorkletNode = class {
    port = port1;
    disconnect() {}
  };
  const prepared = await manager.prepareMicCapture();
  const input = await prepared.pcmTap?.ready;
  assert.ok(input, "capture streaming audio at mic open");
  const pcm = new Int16Array(800).fill(1000).buffer;
  port2.postMessage(pcm);
  const chunk = new Blob(["audio"]);
  prepared.recorder.ondataavailable({ data: chunk });
  await new Promise(setImmediate);
  assert.equal(provider.send.mock.callCount(), 0, "no audio sent during preparation");
  manager.warmLocalRecording = t.mock.fn();
  const starting = manager.startStreamingRecording();
  assert.deepEqual(await sent.promise, pcm, "the first buffered audio reaches the provider");
  assert.equal(start.mock.callCount(), 1, "start the provider before sending buffered audio");
  recovery.resolve();
  assert.equal(await starting, true);
  assert.equal(manager.warmLocalRecording.mock.callCount(), 0, "Mistral writes the text");
  assert.equal(manager.streamingProcessor, input.processor);
  assert.deepEqual(manager.streamingFallbackChunks, [chunk], "saved audio also keeps the opening");
  manager._finalizeStreamingRecording = async () => {};
  await manager.stopStreamingRecording();
});

test("cancelling preparation discards streaming audio without sending it", async (t) => {
  const { manager } = await streamingManager(t, async () => ({ success: true }));
  manager.shouldUseStreaming = () => true;
  const prepared = await manager.prepareMicCapture();
  const { source, processor } = await prepared.pcmTap.ready;
  const stop = t.mock.method(processor.port, "postMessage");
  const disconnect = t.mock.method(source, "disconnect");
  manager.cancelPreparedMicCapture();
  await new Promise(setImmediate);
  assert.equal(processor.port.onmessage, null);
  assert.equal(stop.mock.calls[0].arguments[0], "stop");
  assert.equal(disconnect.mock.callCount(), 1, "release the prepared streaming input");
});

test("a cancelled cue stays silent when the output device wakes", async (t) => {
  const { vite } = await setup(t);
  const { playStartCue } = await vite.ssrLoadModule("/utils/dictationCues.js");
  globalThis.__micStartSettings.audioCuesEnabled = true;
  const resume = Promise.withResolvers();
  globalThis.window.AudioContext = class {
    state = "suspended";
    async resume() {
      await resume.promise;
      this.state = "running";
    }
  };
  const events = {};
  let cancelled = false;
  const cue = playStartCue(events, () => cancelled);
  cancelled = true;
  resume.resolve();
  await cue;
  assert.equal(events.cueScheduledAt, undefined, "do not schedule a cancelled cue");
});

test("the speakers count as open for 30 s after a cue, and a waiting start cue can be dropped", async (t) => {
  const { vite } = await setup(t);
  const { areSpeakersOpen, playStartCue, playStopCue, stopStartCue } =
    await vite.ssrLoadModule("/utils/dictationCues.js");
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  let sounds = [];
  let context;
  globalThis.window.AudioContext = class {
    state = "running";
    currentTime = 0;
    suspend = t.mock.fn(async () => {
      this.state = "suspended";
    });
    constructor() {
      context = this;
    }
    async resume() {
      this.state = "running";
    }
    createOscillator() {
      const sound = { connect() {}, start() {}, stop: t.mock.fn(), frequency: {} };
      sound.frequency.setValueAtTime = () => {};
      sounds.push(sound);
      return sound;
    }
    createGain() {
      const gain = { setValueAtTime() {}, linearRampToValueAtTime() {} };
      gain.exponentialRampToValueAtTime = () => {};
      sounds.at(-1).gain = gain;
      return { gain, connect() {} };
    }
  };
  globalThis.__micStartSettings.audioCuesEnabled = false;
  await playStopCue();
  assert.equal(areSpeakersOpen(), false, "no cue yet");
  globalThis.__micStartSettings.audioCuesEnabled = true;

  // Plays a cue with closed speakers. `during` runs before the near silence ends.
  const openWith = async (play, during = () => {}) => {
    sounds = [];
    const cue = play();
    await new Promise(setImmediate);
    assert.equal(sounds.length, 1, "no notes until near silence has opened closed speakers");
    assert.equal(sounds[0].gain.value, 0.0001);
    during();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    sounds[0].onended();
    t.mock.timers.tick(9);
    await new Promise(setImmediate);
    assert.equal(sounds.length, 1, "the speakers have not switched yet");
    t.mock.timers.tick(1);
    t.mock.timers.reset();
    await cue;
  };
  await openWith(() => playStartCue({}, () => false));
  assert.equal(sounds.length, 3, "then both notes");
  now += 29_999;
  assert.equal(areSpeakersOpen(), true);
  sounds = [];
  await playStopCue();
  assert.equal(sounds.length, 2, "only the notes with open speakers");
  now += 30_000;
  assert.equal(areSpeakersOpen(), false, "Chromium closed them");
  sounds = [];
  void playStopCue();
  await new Promise(setImmediate);
  assert.equal(sounds.length, 2, "nobody can cancel a stop cue, so it does not wait");
  now += 30_000;

  let cancelled = false;
  await openWith(
    () => playStartCue({}, () => cancelled),
    () => (cancelled = true)
  );
  assert.equal(sounds.length, 1, "no notes after a cancel");
  await openWith(() => playStartCue({}, () => false));
  await playStartCue({}, () => true);
  const notes = sounds.slice(1);
  stopStartCue();
  assert.deepEqual(
    notes.map((note) => note.stop.mock.calls.at(-1).arguments),
    [[], []],
    "both notes stop at once"
  );
  stopStartCue();
  assert.equal(notes[0].stop.mock.callCount(), 2);
  assert.equal(context.suspend.mock.callCount(), 0, "a stop keeps them open for the stop cue");

  // The first notes are on their way to the speakers. Only a pause drops them.
  stopStartCue(true);
  assert.equal(context.suspend.mock.callCount(), 1);
  assert.equal(areSpeakersOpen(), false, "the next start opens the mic first");
  await openWith(() => playStartCue({}, () => false));
  assert.equal(context.state, "running", "the next cue ends the pause");
  context.currentTime = 1;
  stopStartCue(true);
  assert.equal(context.suspend.mock.callCount(), 1, "the cue was over");
  await playStartCue({}, () => false);
  stopStartCue(true);
  assert.equal(context.suspend.mock.callCount(), 1, "open speakers stay open for the next start");
});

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
      const stop = function () {
        this.onended?.();
      };
      return { frequency: { setValueAtTime() {} }, connect() {}, start() {}, stop };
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
  const events = {};
  events.cueDone = playStartCue(events);
  now += 20;
  assert.equal(await manager.startStreamingRecording(false, events), true);
  manager.streamingProcessor.port.onmessage({ data: new ArrayBuffer(1600) });
  manager._finalizeStreamingRecording = async () => {};
  await manager.stopStreamingRecording();
  await new Promise(setImmediate);
  assert.equal(saved.length, 0);
  now += 400;
  resume.resolve();
  await events.cueDone;
  await new Promise(setImmediate);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].streaming, true);
  assert.equal(saved[0].cueStateBefore, "new");
  assert.equal(saved[0].cueCalledMs, -20);
  assert.equal(saved[0].cueResumeMs, 420);
  assert.equal(saved[0].cueRunningMs, 400);
  assert.equal(saved[0].cueScheduledMs, 400);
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
