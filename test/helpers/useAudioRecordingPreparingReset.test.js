const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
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
  setCallbacks() {}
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

async function mount(t) {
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
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onStartDictation: listen("start"),
        onPrepareDictation: listen("prepare"),
        onCancelDictationPreparation: listen("cancelPreparation"),
        onCancelHotkeyPressed: listen("cancel"),
        onStopDictation: noopDispose,
        dictationLifecycleStateChanged: (state, inputKind) =>
          reported.push(`${state}:${inputKind}`),
      },
    },
  });
  const container = installHookDom(t);
  // The start path awaits two animation frames before opening the mic;
  // resolve them synchronously instead of riding out the 250ms/frame
  // fallback timeout twice in this test.
  globalThis.requestAnimationFrame = (callback) => {
    callback();
    return 1;
  };

  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-audio-recording-preparing-reset-",
    mockModules: {
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
    },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");

  let api;
  function Harness() {
    api = useAudioRecording(noopDispose);
    return null;
  }

  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Harness));
  });

  // The mount effect reports its own "idle" reset; isolate the assertion to
  // what performStartRecording itself reports.
  reported.length = 0;
  return { api, reported, events, manager: globalThis.__preparingManager };
}

test("a failed dictation start reports the lifecycle back to idle instead of sticking on preparing", async (t) => {
  const { api, reported } = await mount(t);

  let started;
  await React.act(async () => {
    started = await api.startRecording();
  });

  assert.equal(started, false);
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
  const { api, events, manager } = await mount(t);
  manager.cancelRecording = () => true;
  const start = t.mock.method(manager, "startRecording");
  await React.act(async () => events.prepare());
  await React.act(async () => {
    await api.cancelRecording();
  });
  await React.act(async () => events.start());
  assert.equal(start.mock.callCount(), 0, "ignore a cancelled hold");
  await React.act(async () => events.prepare());
  await React.act(async () => events.start());
  assert.equal(start.mock.callCount(), 1);
});

test("the two Windows tap cancel events stop a pending streaming start", async (t) => {
  const { events, manager } = await mount(t);
  manager.getState = () => ({ isStreamingStartInProgress: true });
  manager.cancelStreamingRecording = t.mock.fn(async () => true);
  await React.act(async () => {
    events.cancelPreparation();
    events.cancel?.();
  });
  assert.equal(manager.cancelStreamingRecording.mock.callCount(), 1, "cancel pending stream");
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
