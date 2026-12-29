const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
} = require("../lib/rendererTestHarness");

// A minimal AudioManager stand-in whose startRecording() fails without ever
// invoking the onStateChange callback registered via setCallbacks — this
// mirrors the real failure path (mic-open rejection, permission denial,
// etc.), where only onError fires.
const FAKE_AUDIO_MANAGER_SOURCE = `
export default class FakeAudioManager {
  constructor() {
    this.voiceAgentRequested = false;
    this.sttConfig = { success: true };
    globalThis.__preparingManager = this;
  }
  getState() {
    return {};
  }
  setCallbacks({ onStateChange, onSpeechProvider }) {
    this.onStateChange = onStateChange;
    this.onSpeechProvider = onSpeechProvider;
  }
  setVoiceAgentRequested(value) {
    this.voiceAgentRequested = value;
  }
  setAssistantSelectionContext() {}
  shouldUseStreaming() {
    return false;
  }
  async beginCleanupMode() {
    return "none";
  }
  beginFieldContextCapture() {
    this.fieldCaptures = (this.fieldCaptures || 0) + 1;
  }
  beginSelectionCapture() {}
  isSttConfigStale() {
    return false;
  }
  prepareMicCapture() {}
  cancelPreparedMicCapture() {}
  cleanup() {}
  async startRecording() {
    return false;
  }
}
`;

async function mount(t, withPill = false, speakersOpen = true) {
  // t.after hooks run in registration order, so this unmount must be
  // registered before installBrowserGlobals/installHookDom's own cleanup —
  // otherwise window/document are already torn down when unmount runs.
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });

  const reported = [];
  const events = {};
  const listen = (name) => (handler) => {
    events[name] = handler;
    return () => delete events[name];
  };
  t.after(() => delete globalThis.__preparingManager);
  const noopDispose = () => () => {};
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onToggleDictation: listen("toggle"),
        onToggleVoiceAgent: noopDispose,
        onStartDictation: listen("start"),
        onPrepareDictation: listen("prepare"),
        onCancelDictationPreparation: listen("cancelPreparation"),
        onCancelHotkeyPressed: listen("cancel"),
        onStopDictation: listen("stop"),
        dictationLifecycleStateChanged: (state, inputKind) =>
          reported.push(`${state}:${inputKind}`),
      },
    },
  });
  const container = installHostDom(t);
  const cues = [];
  globalThis.window.playStartCue = t.mock.fn(async (timing, wasCancelled) => {
    if (!wasCancelled()) cues.push(timing);
  });
  globalThis.window.playStopCue = () => cues.push("stop");
  globalThis.window.stopStartCue = t.mock.fn();
  globalThis.window.areSpeakersOpen = () => speakersOpen;
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-audio-recording-preparing-reset-",
    mockModules: {
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
      "/components/ui/useToast": "export const useToast = () => ({ toastCount: 0 });",
      "/hooks/useAssistantPanel": `const openRef = { current: false };
        export const useAssistantPanel = () => ({ openRef });
        export function useAssistantFollowUpThinking() {}`,
      "/hooks/useLiveTranscriptPanel":
        "export const useLiveTranscriptPanel = () => ({ openRef: { current: false } });",
      "/hooks/usePalazzoTheme": "export function usePalazzoTheme() {}",
      "/hooks/useWindowResizeCompensation": "export function useWindowResizeCompensation() {}",
      "/components/dictation/PillTooltip": "export const PillTooltip = ({ children }) => children;",
      "/components/dictation/VoiceModePanelCore": "export const VoiceModePanelCore = () => null;",
      "/components/dictation/AssistantPanel": "export const AssistantPanel = () => null;",
      "/components/dictation/LiveTranscriptPanel": "export const LiveTranscriptPanel = () => null;",
      "/utils/dictationCues":
        "export const { areSpeakersOpen, playStartCue, playStopCue, stopStartCue } = window;",
    },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");

  let api;
  function Harness() {
    api = useAudioRecording(noopDispose);
    return null;
  }

  const Component = withPill ? (await vite.ssrLoadModule("/App.jsx")).default : Harness;
  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Component));
  });

  // The mount effect reports its own "idle" reset; isolate the assertion to
  // what performStartRecording itself reports.
  reported.length = 0;
  return { api, reported, events, cues, container, manager: globalThis.__preparingManager };
}

test("the listening pill starts flat before the mic opens and reads the first live frame", async (t) => {
  const { events, container, manager } = await mount(t, true);
  const frames = [];
  globalThis.requestAnimationFrame = (callback) => frames.push(callback);
  manager.getRecordingAudioLevel = () => null;
  await React.act(async () => events.prepare());
  const pill = container.firstChild.firstChild;
  assert.match(pill.getAttribute("class"), /opacity-100/);
  assert.doesNotMatch(pill.getAttribute("class"), /transition-opacity/, "no fade on key down");
  const bars = pill.firstChild.firstChild.lastChild.childNodes[3].childNodes;
  const heights = () => bars.map((bar) => bar.style.height);
  const flat = () => heights().every((height) => height === "4px");
  assert.ok(flat(), "flat wave on key down");
  const paint = (now) => frames.splice(0).forEach((frame) => frame(now));
  paint(100);
  assert.ok(flat(), "stay flat while the mic opens");
  manager.startTiming = {};
  manager.getRecordingAudioLevel = () => 0;
  paint(116);
  assert.equal(manager.startTiming.waveformSignalAt, undefined);
  manager.getRecordingAudioLevel = () => 1;
  paint(132);
  assert.equal(heights().at(-1), "14px", "show the first live level on the next frame");
  assert.ok(Number.isFinite(manager.startTiming.waveformSignalAt));

  // A cancel keeps the old bars mounted. The next press must drop them to
  // flat at once, not animate down from the old wave.
  manager.cancelRecording = () => true;
  await React.act(async () => {
    events.cancelPreparation();
    events.cancel();
  });
  const animatedDown = [];
  for (const bar of bars) {
    const style = bar.style;
    bar.style = new Proxy(style, {
      set(target, name, value) {
        if (name === "height" && value === "4px" && target.transition !== "none") {
          animatedDown.push(target.height);
        }
        target[name] = value;
        return true;
      },
    });
  }
  manager.getRecordingAudioLevel = () => null;
  await React.act(async () => events.prepare());
  assert.ok(flat(), "flat again on the next key down");
  assert.deepEqual(animatedDown, [], "no height transition back to flat");
});

test("the pill names the speech model from the first frame", async (t) => {
  const { events, container, manager } = await mount(t, true);
  const names = ["Speech", "Kiita", "Parakeet", "Voxtral"];
  const shown = () => names.filter((name) => container.textContent.includes(name));
  const setRecording = (isRecording) => {
    manager.getState = () => ({ isRecording });
    manager.onStateChange({ isRecording, isProcessing: false });
  };
  manager.startStreamingRecording = async () => {
    setRecording(true);
    return true;
  };
  manager.startRecording = async () => {
    setRecording(true);
    // Until main has loaded the model.
    manager.onSpeechProvider("local");
    return true;
  };
  const press = async (localProvider) => {
    await React.act(async () => setRecording(false));
    await React.act(async () => events.prepare({ localProvider }));
    const first = shown();
    await React.act(async () => events.start());
    assert.equal(manager.getState().isRecording, true);
    assert.deepEqual(shown(), first, "the name stays");
    return first;
  };
  assert.deepEqual(await press("kiita"), ["Kiita"], "the first dictation after a start of the app");
  assert.deepEqual(await press("parakeet"), ["Parakeet"], "back to Parakeet");
  manager.shouldUseStreaming = () => true;
  assert.deepEqual(await press("parakeet"), ["Voxtral"], "a Mistral key");
  await React.act(async () => manager.onSpeechProvider("local"));
  assert.deepEqual(shown(), ["Parakeet"], "the local model takes over");
  manager.shouldUseStreaming = () => false;
  assert.deepEqual(await press("kiita"), ["Kiita"], "without the key, and Kiita on trial");
  assert.deepEqual(await press(undefined), ["Speech"], "nobody knows the name");

  for (const [localCleanupModel, name] of [
    ["qwen", "Qwen 3.5"],
    ["gemma", "Gemma 4"],
  ]) {
    await React.act(async () => setRecording(false));
    await React.act(async () => events.prepare({ localCleanupModel }));
    await React.act(async () => events.start());
    await React.act(async () =>
      manager.onStateChange({ isProcessing: true, isCleaningUp: true, cleanupProvider: "local" })
    );
    assert.ok(container.textContent.includes(name), "the model that runs cleans up");
  }
});

test("the press starts the cue and mic before any frame, hold check or target lookup", async (t) => {
  const { events, manager, cues } = await mount(t);
  const prepare = t.mock.method(manager, "prepareMicCapture");
  const target = Promise.withResolvers();
  globalThis.window.electronAPI.captureDictationTarget = () => target.promise;
  await React.act(async () => {
    events.prepare({ hotkeyAt: 100 });
    assert.equal(cues.length, 1, "cue on key down");
    assert.equal(prepare.mock.callCount(), 1, "mic on key down");
  });
  assert.ok(Number.isFinite(cues[0].prepareReceivedAt));
  const start = t.mock.method(manager, "startRecording", async () => {
    manager.getState = () => ({ isRecording: true });
    return true;
  });
  await React.act(async () => events.start());
  assert.equal(start.mock.callCount(), 0);
  await React.act(async () => target.resolve());
  assert.equal(start.mock.calls[0].arguments[2], cues[0]);
  assert.equal(cues.length, 1, "hold confirmation does not beep again");
  const wasCancelled = globalThis.window.playStartCue.mock.calls[0].arguments[1];
  assert.equal(wasCancelled(), false, "confirmation keeps the pending cue");
  await React.act(async () => events.cancelPreparation());
  assert.equal(wasCancelled(), true, "shortcut cancellation invalidates the pending cue");
  assert.equal(prepare.mock.callCount(), 1);
});

// After a long break the speakers are closed. The test opens the mic and gives its first sound.
async function mountCold(t) {
  const hook = await mount(t, false, false);
  const { api, events, manager } = hook;
  events.pressX = () => void api.cancelRecording();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.window.electronAPI.unregisterCancelHotkey = () => {};
  const mics = [];
  const lastMic = () => mics.at(-1);
  manager.prepareMicCapture = t.mock.fn(() => {
    mics.push({ ...Promise.withResolvers(), sound: Promise.withResolvers() });
    return lastMic().promise;
  });
  const setRecording = (isRecording) => {
    manager.getState = () => ({ isRecording });
    manager.onStateChange({ isRecording, isProcessing: false });
  };
  manager.startRecording = async () => {
    await lastMic().promise;
    setRecording(true);
    return true;
  };
  manager.stopRecording = manager.cancelRecording = () => {
    setRecording(false);
    return true;
  };
  return {
    ...hook,
    send: (...names) => React.act(async () => names.forEach((name) => events[name]())),
    mics,
    openMic: (mic = lastMic()) =>
      React.act(async () => mic.resolve({ timing: { firstFrame: mic.sound.promise } })),
    failMic: () => React.act(async () => lastMic().resolve(null)),
    giveSound: (mic = lastMic()) => React.act(async () => mic.sound.resolve()),
    wait: (ms) => React.act(async () => t.mock.timers.tick(ms)),
  };
}

test("after a break the cue waits for the first sound from the mic", async (t) => {
  const { api, cues, manager, send, openMic, giveSound, wait } = await mountCold(t);
  await send("prepare", "start");
  assert.equal(manager.prepareMicCapture.mock.callCount(), 1, "mic on key down");
  await wait(5000);
  assert.equal(cues.length, 0, "no cue while a slow mic opens");
  await openMic();
  assert.equal(cues.length, 0, "no cue before the first sound");
  await giveSound();
  assert.equal(cues.length, 1);
  await wait(5000);
  assert.equal(cues.length, 1, "only one cue");
  await send("stop");
  // The stop waits for two frames of the pill.
  await wait(250);
  await wait(250);
  assert.equal(cues.pop(), "stop");

  await React.act(async () => void api.startRecording());
  await openMic();
  assert.equal(cues.length, 1, "a direct start waits too");
  await giveSound();
  assert.equal(cues.length, 2);
});

test("the cue does not wait forever for a silent mic and comes at once when the mic fails", async (t) => {
  const { cues, send, openMic, failMic, wait } = await mountCold(t);
  await send("prepare");
  await openMic();
  await wait(1499);
  assert.equal(cues.length, 0);
  await wait(1);
  assert.equal(cues.length, 1, "cue after 1.5 s without sound");
  await send("cancelPreparation", "prepare");
  await failMic();
  assert.equal(cues.length, 2, "cue for a failed mic");
});

test("no cue comes after a cancel or a release while the mic opens", async (t) => {
  const { cues, manager, send, openMic, giveSound, wait } = await mountCold(t);
  const { stopStartCue } = globalThis.window;
  const noSound = () => wait(1500);
  // A release before the hold check, a lone tap or a shortcut, and the X on the pill.
  for (const cancel of [
    ["cancelPreparation"],
    ["start", "cancelPreparation", "cancel"],
    ["start", "pressX"],
  ]) {
    for (const end of [giveSound, noSound]) {
      await send("prepare", ...cancel);
      await openMic();
      await end();
      assert.equal(cues.length, 0, `${cancel} before the mic opens`);
      await send("prepare");
      await openMic();
      await send(...cancel);
      await end();
      assert.equal(cues.length, 0, `${cancel} before the first sound`);
    }
    await send("prepare");
    await openMic();
    await giveSound();
    assert.equal(cues.splice(0).length, 1);
    stopStartCue.mock.resetCalls();
    await send(...cancel);
    const isCancel = stopStartCue.mock.calls[0]?.arguments[0];
    assert.equal(isCancel, true, `${cancel} drops a cue that waits for the speakers`);
  }
  await send("prepare", "start");
  await openMic();
  await send("stop");
  await giveSound();
  assert.equal(cues.length, 0, "no start cue after the release");
  await wait(250);
  await wait(250);
  assert.equal(cues.pop(), "stop");
  await send("prepare", "start");
  await openMic();
  await giveSound();
  stopStartCue.mock.resetCalls();
  await send("stop");
  assert.deepEqual(
    stopStartCue.mock.calls.map((call) => call.arguments),
    [[false]],
    "a release drops a cue that waits for the speakers, and they stay open for the stop cue"
  );
  await wait(250);
  await wait(250);
  assert.deepEqual(cues.splice(0).slice(1), ["stop"]);
  // The first sound comes while the recording is still starting.
  manager.startRecording = () => new Promise(() => {});
  await send("prepare", "start", "stop");
  await openMic();
  await giveSound();
  assert.equal(cues.length, 0, "no start cue after an early release");
});

test("a start right after a cancelled one beeps once, for its own mic", async (t) => {
  const { cues, mics, send, openMic, giveSound, wait } = await mountCold(t);
  await send("prepare", "cancelPreparation", "prepare", "start");
  await openMic(mics[0]);
  await giveSound(mics[0]);
  await wait(1500);
  assert.equal(cues.length, 0, "the cancelled start stays silent");
  await openMic();
  await giveSound();
  assert.equal(cues.length, 1);
});

test("in Tap mode the cue waits after a break too, and the second tap stops", async (t) => {
  const { cues, send, openMic, giveSound, wait } = await mountCold(t);
  await send("prepare", "toggle");
  await openMic();
  assert.equal(cues.length, 0, "no cue before the first sound");
  await giveSound();
  assert.equal(cues.length, 1);
  await send("toggle");
  await wait(250);
  await wait(250);
  assert.deepEqual(cues.slice(1), ["stop"]);
});

test("a direct start also beeps before target capture", async (t) => {
  const { api, manager, cues } = await mount(t);
  manager.startRecording = async () => {
    manager.getState = () => ({ isRecording: true });
    manager.onStateChange({ isRecording: true });
    return true;
  };
  const target = Promise.withResolvers();
  globalThis.window.electronAPI.captureDictationTarget = () => target.promise;
  await React.act(async () => {
    const start = api.startRecording();
    assert.equal(cues.length, 1, "direct start cue");
    target.resolve();
    assert.equal(await start, true);
    assert.equal(cues.length, 1, "direct start does not beep again");
  });
  const wasCancelled = globalThis.window.playStartCue.mock.calls[0].arguments[1];
  assert.equal(wasCancelled(), false, "the cue can play while recording");
  await React.act(async () => manager.onStateChange({ isRecording: false, isProcessing: true }));
  assert.equal(wasCancelled(), true, "no delayed start cue after recording ends");
});

test("a failed dictation start reports the lifecycle back to idle instead of sticking on preparing", async (t) => {
  const { api, reported, cues } = await mount(t);

  let started;
  await React.act(async () => {
    started = await api.startRecording();
  });

  assert.equal(started, false);
  assert.equal(cues.length, 1, "failed mic open has no stop cue");
  const wasCancelled = globalThis.window.playStartCue.mock.calls[0].arguments[1];
  assert.equal(wasCancelled(), true, "no delayed start cue after a failed start");
  assert.deepEqual(reported, ["preparing:dictation", "idle:dictation"]);
});

test("the start waits for target capture while cleanup runs in parallel", async (t) => {
  const { events, manager } = await mount(t);
  const target = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  globalThis.window.electronAPI.captureDictationTarget = () => target.promise;
  manager.beginCleanupMode = () => cleanup.promise;
  const start = t.mock.method(manager, "startRecording");
  await React.act(async () => events.prepare({ hotkeyAt: 100, pillShownAt: 105 }));
  await React.act(async () => events.start());
  assert.equal(start.mock.callCount(), 0);
  await React.act(async () => target.resolve());
  assert.equal(start.mock.callCount(), 1);
  const timing = start.mock.calls[0].arguments[2];
  assert.equal(timing.hotkeyAt, 100);
  assert.equal(timing.pillShownAt, 105);
  assert.equal(timing.awaitedTargetCapture, true);
  assert.equal(timing.awaitedCleanupMode, false);
  assert.equal(timing.cleanupModeReadyAt, undefined);
  await React.act(async () => cleanup.resolve());
  assert.ok(timing.cleanupModeReadyAt >= timing.cleanupModeAt);
});

test("the X cancels a hold before its delayed start and the next hold still works", async (t) => {
  const { api, events, manager, cues } = await mount(t);
  manager.cancelRecording = () => true;
  const start = t.mock.method(manager, "startRecording");
  await React.act(async () => events.prepare());
  await React.act(async () => {
    await api.cancelRecording();
  });
  await React.act(async () => events.start());
  assert.equal(start.mock.callCount(), 0, "ignore a cancelled hold");
  assert.equal(cues.length, 1, "early cancel has no stop cue");
  await React.act(async () => events.prepare());
  await React.act(async () => events.start());
  assert.equal(start.mock.callCount(), 1);
});

test("a Windows shortcut cancels an active recording silently without history", async (t) => {
  const { events, manager, cues } = await mount(t);
  await React.act(async () => events.prepare());
  manager.getState = () => ({ isRecording: true });
  manager.cancelRecording = t.mock.fn(() => true);
  await React.act(async () => {
    events.cancelPreparation();
    events.cancel({ skipHistory: true });
  });
  assert.deepEqual(
    manager.cancelRecording.mock.calls[0].arguments,
    [{ skipHistory: true }],
    "skip shortcut history"
  );
  assert.equal(cues.length, 1, "no stop sound after the start cue");
});

test("the two Windows tap cancel events stop a pending streaming start", async (t) => {
  const { events, manager, cues } = await mount(t);
  await React.act(async () => events.prepare());
  manager.getState = () => ({ isStreamingStartInProgress: true });
  manager.cancelStreamingRecording = t.mock.fn(async () => true);
  await React.act(async () => {
    events.cancelPreparation();
    events.cancel?.();
  });
  assert.equal(manager.cancelStreamingRecording.mock.callCount(), 1, "cancel pending stream");
  assert.equal(cues.length, 1, "lone tap has no stop cue");
});

test("a dictation reads the field around the cursor; the voice assistant never does", async (t) => {
  const { api, manager } = await mount(t);
  await React.act(async () => {
    await api.startRecording({ voiceAgentRequested: true });
  });
  assert.equal(manager.fieldCaptures ?? 0, 0);
  await React.act(async () => {
    await api.startRecording();
  });
  assert.equal(manager.fieldCaptures, 1);
});
