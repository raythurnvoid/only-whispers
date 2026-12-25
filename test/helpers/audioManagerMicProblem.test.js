const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");
const { installMicCaptureGlobals } = require("../lib/rendererTestHarness");

const flush = async () => {
  for (let turn = 0; turn < 5; turn++) await new Promise(setImmediate);
};

// The manager of the app with made-up mics. `mics` gives the tracks in the order the app opens
// them, and the last one again and again.
async function setup(t, { platform = "win32", mics = [{}], settings } = {}) {
  let manager = null;
  // Before the harness, since hooks run in this order and this one needs its window.
  t.after(() => {
    manager?.micRecovery.stop();
    manager?.teardownSpeechGate();
    manager?.cleanup();
  });
  const { AudioManager } = await loadAudioManager(t, {
    cachePrefix: "only-whispers-mic-problem-",
    settingsKey: "__micProblemSettings",
    settings,
    mockModules: {
      "/stores/settingsStore": `
        export const getSettings = () => globalThis.__micProblemSettings;
        export const useSettingsStore = { subscribe: () => () => {} };
        export const getEffectiveCleanupModel = () => null;
        export const selectResolvedLLMConfig = () => ({ model: null, provider: null });
      `,
    },
  });
  installMicCaptureGlobals(t);
  const meter = { level: 128, ms: 0 };
  globalThis.AudioContext = class extends globalThis.AudioContext {
    get currentTime() {
      return meter.ms / 1000;
    }
    createAnalyser() {
      return { getByteTimeDomainData: (levels) => levels.fill(meter.level) };
    }
  };
  const originalRecorder = globalThis.MediaRecorder;
  let recorders = 0;
  globalThis.MediaRecorder = class extends EventTarget {
    state = "inactive";
    name = `mic ${++recorders}`;
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob([this.name]) });
      void this.onstop?.();
    }
  };
  t.after(() => {
    if (originalRecorder) globalThis.MediaRecorder = originalRecorder;
    else delete globalThis.MediaRecorder;
  });

  const { electronAPI } = globalThis.window;
  electronAPI.getPlatform = () => platform;
  electronAPI.getSystemDefaultMicrophone = async () => ({ name: "Desk" });
  const { mediaDevices } = navigator;
  mediaDevices.enumerateDevices = async () => [
    { kind: "audioinput", deviceId: "desk", label: "Desk" },
    { kind: "audioinput", deviceId: "usb", label: "Headset" },
  ];
  const tracks = [];
  mediaDevices.getUserMedia = async ({ audio }) => {
    const track = Object.assign(new EventTarget(), {
      muted: false,
      readyState: "live",
      asked: audio.deviceId?.exact,
      getSettings: () => ({ deviceId: "desk" }),
      stop() {
        this.readyState = "ended";
      },
      ...mics[Math.min(tracks.length, mics.length - 1)],
    });
    tracks.push(track);
    return { getAudioTracks: () => [track], getTracks: () => [track] };
  };

  manager = new AudioManager();
  await manager.cacheMicrophoneDeviceId();
  Object.assign(manager, {
    warmLocalRecording() {},
    _startLocalLiveText() {},
    shouldUseStreaming: () => false,
  });
  const problems = [];
  const errors = [];
  manager.setCallbacks({
    onMicProblem: (problem) => problems.push(problem),
    onError: ({ title }) => errors.push(title),
  });
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  return {
    manager,
    problems,
    errors,
    tracks,
    meter,
    // As the pill does: open early, then start.
    press: async () => {
      void manager.prepareMicCapture();
      const started = manager.startRecording();
      await flush();
      return started;
    },
    wait: async (ms) => {
      await flush();
      for (let passed = 0; passed < ms; passed += 100) {
        meter.ms += 100;
        t.mock.timers.tick(100);
        await flush();
      }
    },
  };
}

const muted = { muted: true };

test("Windows says at once that the mic is muted, and the app tries every mic only once", async (t) => {
  const { manager, problems, errors, tracks, wait } = await setup(t, { mics: [muted] });
  void manager.prepareMicCapture();
  let started;
  void manager.startRecording().then((result) => (started = result));
  await flush();
  assert.deepEqual(problems, ["muted"], "before the first wait");
  assert.deepEqual(errors, []);
  await wait(1800);
  assert.equal(started, false, "the press ends after one round of tries");
  assert.equal(tracks.length, 3, "the same mic twice, then the default one");
  assert.deepEqual(errors, ["Microphone Muted"]);
  assert.deepEqual(problems, ["muted"], "one notice for one press");

  const again = manager.prepareMicCapture();
  assert.deepEqual(problems, ["muted", null], "the next press takes the notice away");
  await flush();
  assert.deepEqual(problems, ["muted", null, "muted"], "and tries the mics again");
  await wait(1800);
  assert.equal(await again, null);
});

test("macOS can report a mute for a moment after sleep, so the notice waits for the first check", async (t) => {
  const { manager, problems, tracks, wait } = await setup(t, { platform: "darwin", mics: [muted] });
  void manager.prepareMicCapture();
  await wait(500);
  assert.deepEqual(problems, []);
  await wait(100);
  assert.deepEqual(problems, ["muted"]);
  manager.cancelPreparedMicCapture();
  await wait(1200);

  const opened = tracks.length;
  problems.length = 0;
  void manager.prepareMicCapture();
  await wait(300);
  tracks[opened].muted = false;
  tracks[opened].dispatchEvent(new Event("unmute"));
  await wait(900);
  assert.deepEqual(problems, [null], "only the old notice goes away");
});

test("the notice goes away when another mic works, and the dictation runs", async (t) => {
  const { manager, problems, wait } = await setup(t, { mics: [muted, muted, {}] });
  void manager.prepareMicCapture();
  const started = manager.startRecording();
  await wait(1200);
  assert.equal(await started, true);
  assert.deepEqual(problems, ["muted", null]);
});

test("a picked mic that was muted is tried again at the next press", async (t) => {
  const { manager, problems, tracks, wait } = await setup(t, {
    mics: [muted, muted, muted, {}],
    settings: {
      microphoneSelectionMode: "specific",
      selectedMicDeviceId: "usb",
      selectedMicDeviceLabel: "Headset",
    },
  });
  void manager.prepareMicCapture();
  await wait(1800);
  assert.deepEqual(
    tracks.map(({ asked }) => asked),
    ["usb", "usb", undefined]
  );
  assert.ok(await manager.prepareMicCapture());
  assert.equal(tracks[3].asked, "usb");
  assert.deepEqual(problems, ["muted", null]);
});

test("mics that are dead but not muted give the notice about no sound", async (t) => {
  const { manager, problems } = await setup(t, { mics: [{ readyState: "ended" }] });
  assert.equal(await manager.prepareMicCapture(), null);
  assert.deepEqual(problems, ["silent"]);
});

test("a cancelled press shows no notice", async (t) => {
  const { manager, problems, tracks, wait } = await setup(t, { platform: "darwin", mics: [muted] });
  void manager.prepareMicCapture();
  await wait(300);
  assert.equal(tracks.length, 1);
  manager.cancelPreparedMicCapture();
  await wait(1500);
  assert.equal(tracks.length, 3, "the tries go on without the press");
  assert.deepEqual(problems, []);
  assert.equal(manager._micUnusableError, null, "the next press tries the mics itself");
});

test("3 s of only zeros show one notice, and the first sound takes it away", async (t) => {
  const { manager, problems, meter, press, wait } = await setup(t);
  assert.equal(await press(), true);
  await wait(2900);
  assert.deepEqual(problems, []);
  await wait(100);
  assert.deepEqual(problems, ["silent"]);
  assert.equal(manager.isRecording, true, "the recording goes on");
  await wait(3000);
  assert.deepEqual(problems, ["silent"], "only once");
  meter.level = 127;
  await wait(100);
  assert.deepEqual(problems, ["silent", null]);
  meter.level = 128;
  await wait(5000);
  assert.deepEqual(problems, ["silent", null], "a mic that gave sound is fine");
});

test("the noise of a quiet room is sound", async (t) => {
  const { manager, problems, meter, press, wait } = await setup(t);
  // One step of noise.
  meter.level = 127;
  await press();
  await wait(5000);
  manager.reportSilentMic();
  assert.deepEqual(problems, []);
});

test("a level meter that stands still proves nothing", async (t) => {
  const { manager, problems, press } = await setup(t);
  await press();
  for (let read = 0; read < 50; read++) t.mock.timers.tick(100);
  manager.reportSilentMic();
  assert.deepEqual(problems, []);
});

test("a recording without words shows the notice only when it was long enough", async (t) => {
  const { manager, problems, press, wait } = await setup(t);
  await press();
  await wait(1400);
  manager.reportSilentMic();
  assert.deepEqual(problems, [], "a slow mic had its first sound after 1.3 s");
  await wait(100);
  manager.reportSilentMic();
  assert.deepEqual(problems, ["silent"]);
});

test("a mute during a dictation shows the notice once and keeps the words before it", async (t) => {
  const { manager, problems, tracks, meter, press, wait } = await setup(t, { mics: [{}, muted] });
  meter.level = 200;
  await press();
  await wait(1000);
  meter.level = 128;
  tracks[0].muted = true;
  tracks[0].dispatchEvent(new Event("mute"));
  await wait(700);
  assert.deepEqual(problems, []);
  await wait(100);
  assert.deepEqual(problems, ["muted"]);
  await wait(5000);
  assert.deepEqual(problems, ["muted"], "one notice, and none about no sound");
  assert.equal(tracks.length, 2);
  assert.equal(manager.isRecording, true);
  assert.deepEqual(await Promise.all(manager._batchSegments.map((part) => part.text())), ["mic 1"]);
  meter.level = 200;
  await wait(100);
  assert.deepEqual(problems, ["muted", null], "the first sound takes it away");
});

// Live transcription with a made-up Mistral. Gives the port that the sound comes through.
function goLive(manager) {
  const live = {};
  globalThis.AudioWorkletNode = class {
    constructor() {
      live.port = this.port = { postMessage() {} };
    }
    connect() {}
    disconnect() {}
  };
  const noListener = () => () => {};
  Object.assign(manager, {
    getStreamingProviderName: () => "mistral",
    getStreamingProvider: () => ({
      onPartial: noListener,
      onFinal: noListener,
      onError: noListener,
      onSessionEnd: noListener,
      start: async () => ({ success: true }),
      send() {},
    }),
    getKeyterms: () => [],
  });
  return live;
}

test("live transcription tries a muted mic only once too", async (t) => {
  const { manager, problems, errors, tracks, wait } = await setup(t, { mics: [muted] });
  goLive(manager);
  void manager.prepareMicCapture();
  let started;
  void manager.startStreamingRecording().then((result) => (started = result));
  await wait(1800);
  assert.equal(started, false, "the live press ends after one round of tries");
  assert.equal(tracks.length, 3);
  assert.deepEqual(errors, ["Microphone Muted"]);
  assert.deepEqual(problems, ["muted"]);
});

test("live transcription finds a mic without sound in the same way", async (t) => {
  const { manager, problems } = await setup(t);
  const live = goLive(manager);
  void manager.prepareMicCapture();
  assert.equal(await manager.startStreamingRecording(), true);
  // 50 ms of sound each.
  const send = (count, sample) => {
    for (let i = 0; i < count; i++)
      live.port.onmessage({ data: new Int16Array(800).fill(sample).buffer });
  };
  send(59, 0);
  assert.deepEqual(problems, []);
  send(1, 0);
  assert.deepEqual(problems, ["silent"]);
  send(1, -1);
  assert.deepEqual(problems, ["silent", null]);
  send(100, 0);
  assert.deepEqual(problems, ["silent", null]);
  await manager.cleanupStreaming();
});
