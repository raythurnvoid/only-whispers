const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
} = require("../lib/rendererTestHarness");

const FAKE_AUDIO_MANAGER_SOURCE = `
export default class FakeAudioManager {
  constructor() {
    this.state = { isRecording: false, isProcessing: false };
    this.recordings = [];
    this.fieldCaptures = 0;
    globalThis.__pluginTestManager = this;
  }
  getState() {
    return this.state;
  }
  setCallbacks(callbacks) {
    this.callbacks = callbacks;
  }
  setState(state) {
    this.state = { isRecording: false, isProcessing: false, ...state };
    this.callbacks.onStateChange(this.state);
  }
  setVoiceAgentRequested() {}
  setAssistantSelectionContext() {}
  shouldUseStreaming() {
    return false;
  }
  async beginCleanupMode() {}
  beginFieldContextCapture() {
    this.fieldCaptures += 1;
  }
  prepareMicCapture() {}
  cancelPreparedMicCapture() {}
  cleanup() {}
  async startRecording(force, wasCancelled, events) {
    this.recordings.push(events.recordingId);
    this.setState({ isRecording: true });
    return true;
  }
  stopRecording() {
    this.setState({ isProcessing: true });
    return true;
  }
  cancelRecording() {
    this.setState({});
    return true;
  }
  async saveTranscription(...args) {
    return globalThis.window.__history(...args);
  }
  async safePaste(text) {
    globalThis.window.__steps.push("paste " + text);
    return { pasted: true };
  }
}
`;

const PLUGIN = { slot: "plugin:t3code:talk", run: 1, name: "T3 Code", title: "Talk" };

// The dictation window with a fake recorder. Texts are translation keys.
async function mount(t) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__pluginTestManager;
  });

  const events = {};
  const listen = (name) => (handler) => {
    events[name] = handler;
    return () => delete events[name];
  };
  const targetListeners = new Set();
  events.target = (change) => targetListeners.forEach((listener) => listener(change));
  const steps = [];
  const clipboard = { text: "older text", works: true };
  const window = {
    __steps: steps,
    __toasts: [],
    __history: async (text) => {
      steps.push(`history ${text}`);
      return true;
    },
    __settings: {
      autoPasteEnabled: true,
      dataRetentionEnabled: true,
      snippets: [],
    },
    __log: t.mock.fn(),
    electronAPI: {
      registerCancelHotkey: (key) => {
        events.hotkey = key;
      },
      unregisterCancelHotkey: () => {
        events.hotkey = null;
      },
      onToggleDictation: listen("toggle"),
      onToggleVoiceAgent: () => () => {},
      onStartDictation: listen("start"),
      onPrepareDictation: listen("prepare"),
      onStopDictation: listen("stop"),
      onCancelHotkeyPressed: listen("cancel"),
      onPluginTarget: (listener) => {
        targetListeners.add(listener);
        return () => targetListeners.delete(listener);
      },
      dictationLifecycleStateChanged() {},
      async writeClipboard(text) {
        if (!clipboard.works) return { success: false };
        steps.push(`clipboard ${text}`);
        clipboard.text = text;
        return { success: true };
      },
      readClipboard: async () => clipboard.text,
      showDictationPanel: () => steps.push("show pill"),
      logDictationTiming: ({ delivery }) => steps.push(`logged as ${delivery}`),
      sendToPlugin: t.mock.fn(async (plugin, text) => {
        steps.push(`plugin ${text}`);
        return { text: "Sent" };
      }),
    },
  };
  installBrowserGlobals(t, { window });
  const container = installHostDom(t);
  // React handles hover through a mouseover listener on the root.
  let mouseOver;
  container.addEventListener = (name, listener, capture) => {
    if (name === "mouseover" && !capture) mouseOver = listener;
  };
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-audio-recording-plugin-",
    noExternal: ["react-i18next"],
    mockModules: {
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
      "react-i18next":
        "const t = (key) => key; export const useTranslation = () => ({ t, i18n: {} });",
      "/stores/settingsStore": `export const getSettings = () => window.__settings;
        export const useSettingsStore = (pick) => pick(window.__settings);`,
      "/utils/logger": `const log = (...args) => window.__log(...args);
        export default { trace: log, debug: log, info: log, warn: log, error: log };`,
      "/components/ui/useToast": `const toast = (props) => window.__toasts.push(props);
        const dismiss = () => {};
        export const useToast = () => ({ toast, dismiss, toastCount: 0 });`,
      "/hooks/useMainProcessNotifications": "export function useMainProcessNotifications() {}",
      "/hooks/useAssistantPanel": `const openRef = { current: false };
        export const useAssistantPanel = () => ({ openRef });
        export function useAssistantFollowUpThinking() {}`,
      "/hooks/useLiveTranscriptPanel":
        "export const useLiveTranscriptPanel = () => ({ openRef: { current: false } });",
      "/hooks/usePalazzoTheme": "export function usePalazzoTheme() {}",
      "/hooks/useWindowResizeCompensation": "export function useWindowResizeCompensation() {}",
      "/components/dictation/VoiceModePanelCore": "export const VoiceModePanelCore = () => null;",
      "/components/dictation/AssistantPanel": "export const AssistantPanel = () => null;",
      "/components/dictation/LiveTranscriptPanel": "export const LiveTranscriptPanel = () => null;",
      "/utils/dictationCues":
        "export const playStartCue = async () => {}; export const playStopCue = playStartCue; export const stopStartCue = playStartCue; export const areSpeakersOpen = () => true;",
    },
  });
  const { default: App } = await vite.ssrLoadModule("/App.jsx");
  // Else a timer of the app can fire after the test, when window is gone.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(App)));

  const act = (work) => React.act(async () => void (await work()));
  const manager = globalThis.__pluginTestManager;
  const pill = () => container.firstChild.firstChild;
  const pillNodes = (node = pill()) => [node, ...node.childNodes.flatMap(pillNodes)];
  const buttons = () => pillNodes().filter((node) => node.localName === "button");
  return {
    act,
    clipboard,
    events,
    manager,
    steps,
    window: globalThis.window,
    toasts: window.__toasts,
    api: window.electronAPI,
    pillText: () => pill().textContent,
    hoverCancel: () => act(() => mouseOver({ type: "mouseover", target: buttons()[0] })),
    pillNodes,
    pillShows: () => /opacity-100/.test(pill().getAttribute("class")),
    pillButtons: () => buttons().length,
    pillHasWave: () =>
      pillNodes().some((node) => /transition-\[height\]/.test(node.getAttribute("class"))),
    record: (plugin) => act(() => events.toggle(plugin)),
    stop: () => act(() => manager.stopRecording()),
    // The recorder settles first, as the real one does.
    finish: (text, recording = manager.recordings.length - 1) =>
      act(() => {
        manager.setState({});
        return manager.callbacks.onTranscriptionComplete({
          success: true,
          text,
          rawText: `raw ${text}`,
          timing: { recordingId: manager.recordings[recording] },
        });
      }),
  };
}

test("hovering during cleanup adds no tooltip to the dictation pill", async (t) => {
  const app = await mount(t);
  await app.record();
  await app.stop();
  await app.act(() => app.manager.setState({ isProcessing: true, isCleaningUp: true }));
  await app.hoverCancel();
  assert.equal(app.pillText(), "GPT-6 Luna app.mic.isProcessing");
  const nodes = app.pillNodes();
  assert.ok(!nodes.some((node) => node.hasAttribute("title") || node.localName === "title"));
  const status = nodes.find((node) => node.getAttribute("role") === "status");
  assert.equal(status.getAttribute("aria-label"), "app.mic.processing");
});

test("a plugin gets the clean text after the clipboard and Home, and nothing is pasted", async (t) => {
  const app = await mount(t);
  await app.record(PLUGIN);
  assert.equal(app.manager.fieldCaptures, 0, "the text around the cursor is not read");
  await app.stop();
  for (const cleanupProvider of ["openai", "local"]) {
    await app.act(() =>
      app.manager.setState({ isProcessing: true, isCleaningUp: true, cleanupProvider })
    );
    assert.match(app.pillText(), cleanupProvider === "local" ? /Gemma 4/ : /GPT-6 Luna/);
    assert.equal(app.pillButtons(), 1);
  }
  await app.finish("Clean text.");
  assert.deepEqual(app.steps, [
    "history Clean text.",
    "clipboard Clean text.",
    "plugin Clean text.",
    "logged as plugin",
  ]);
  assert.deepEqual(app.api.sendToPlugin.mock.calls[0].arguments, [PLUGIN, "Clean text."]);
  assert.deepEqual(app.toasts, []);
});

test("global Escape is released after recording and stays free during cleanup", async (t) => {
  const app = await mount(t);
  await app.record(PLUGIN);
  assert.equal(app.events.hotkey, "Escape");
  await app.stop();
  assert.equal(app.events.hotkey, null);
  for (const cleanupProvider of ["openai", "local"]) {
    await app.act(() =>
      app.manager.setState({ isProcessing: true, isCleaningUp: true, cleanupProvider })
    );
    assert.equal(app.events.hotkey, null, cleanupProvider);
  }
});

test("Hold passes the plugin with the press and with the start", async (t) => {
  const app = await mount(t);
  await app.act(() => app.events.prepare({ hotkeyAt: 1, plugin: PLUGIN }));
  assert.match(app.pillText(), /^T3 Code app\.mic\.isListening/);
  await app.act(() => app.events.start(PLUGIN));
  await app.stop();
  await app.finish("Hello.");
  assert.equal(app.api.sendToPlugin.mock.callCount(), 1);
});

test("a normal dictation never goes to a plugin", async (t) => {
  const app = await mount(t);
  await app.record(PLUGIN);
  await app.stop();
  await app.act(() => app.manager.setState({}));
  await app.record();
  assert.equal(app.manager.fieldCaptures, 1);
  assert.doesNotMatch(app.pillText(), /T3 Code/);
  await app.stop();
  // Recording 2 is the normal one. The text of recording 1 comes after it.
  await app.finish("Normal.", 1);
  assert.equal(app.api.sendToPlugin.mock.callCount(), 0);
  assert.ok(app.steps.includes("paste Normal."));
  await app.finish("For the plugin.", 0);
  assert.equal(app.api.sendToPlugin.mock.calls[0].arguments[1], "For the plugin.");
  assert.ok(!app.steps.includes("paste For the plugin."));
});

test("the pill shows the plugin, then its answer for a second, with no X while it sends", async (t) => {
  const app = await mount(t);
  const answer = Promise.withResolvers();
  app.api.sendToPlugin = () => answer.promise;
  await app.record(PLUGIN);
  assert.match(app.pillText(), /^T3 Code app\.mic\.isListening/);
  assert.equal(app.pillButtons(), 1, "the X while recording");
  await app.stop();
  assert.match(app.pillText(), /app\.mic\.isTranscribing/);

  // finish() ends here although the plugin has not answered: the dictation does not wait.
  await app.finish("Hello.");
  assert.ok(app.steps.includes("logged as plugin"));
  assert.match(app.pillText(), /^T3 Code app\.mic\.isSending/);
  assert.ok(app.pillShows());
  assert.equal(app.pillButtons(), 0, "a text on its way cannot be cancelled");

  await app.act(() => answer.resolve({ text: "Sent to Voice" }));
  assert.match(app.pillText(), /^T3 Code Sent to Voice$/);
  await app.act(() => t.mock.timers.tick(999));
  assert.ok(app.pillShows());
  await app.act(() => t.mock.timers.tick(1));
  assert.ok(!app.pillShows(), "the pill goes away after a second");
});

const [A, B, C] = ["A", "B", "C"].map((name) => ({ id: name.toLowerCase(), name }));
const onTarget = (target) => ({ ...PLUGIN, target });
const change = (target, place, pressed = true) => ({
  id: "t3code",
  name: "T3 Code",
  target,
  place,
  pressed,
});
const sentTo = (app) =>
  app.api.sendToPlugin.mock.calls.map(({ arguments: [plugin, text] }) => [
    plugin.target.name,
    text,
  ]);

test("a press of Next while speaking counts for this recording, and a later one does not", async (t) => {
  const app = await mount(t);
  await app.act(() => app.events.prepare({ plugin: onTarget(A) }));
  assert.match(app.pillText(), /^T3 Code A$/);
  await app.act(() => app.events.start(onTarget(A)));
  await app.act(() => app.events.target(change(B, "2/3")));
  assert.match(app.pillText(), /^T3 Code 2\/3 B$/);
  assert.ok(app.pillHasWave(), "the app still listens");
  await app.act(() => t.mock.timers.tick(2000));
  assert.match(app.pillText(), /^T3 Code B$/);

  // The press comes right after the release, before the recorder has stopped.
  await app.act(() => {
    app.events.stop();
    app.events.target(change(C, "3/3"));
  });
  await app.stop();
  assert.match(app.pillText(), /^T3 Code 3\/3 C$/);
  assert.ok(!app.pillHasWave());
  await app.act(() => t.mock.timers.tick(2000));
  assert.match(app.pillText(), /app\.mic\.isTranscribing/);
  await app.finish("Hello.");
  assert.deepEqual(sentTo(app), [["B", "Hello."]]);
});

test("a change in Settings while speaking is for the next recording", async (t) => {
  const app = await mount(t);
  const settingsPick = () => app.act(() => app.events.target(change(C, "3/3", false)));
  await app.record(onTarget(A));
  await settingsPick(); // Such as a chat that was added before the press and is ready now.
  assert.match(app.pillText(), /^T3 Code A$/);
  await app.act(() => app.events.target(change(null, "0/2", false))); // The picked chat is removed.
  assert.match(app.pillText(), /^T3 Code A$/);
  await app.act(() => app.events.target(change(null, "0/2"))); // Next has nothing to go on from.
  await app.act(() => t.mock.timers.tick(2000));
  assert.match(app.pillText(), /^T3 Code A$/);

  await app.act(() => app.events.target(change(B, "2/3")));
  await settingsPick();
  assert.match(app.pillText(), /^T3 Code 2\/3 B$/, "the pill still names where the words go");
  await app.stop();
  await settingsPick();
  assert.match(app.pillText(), /^T3 Code 2\/3 B$/);
  await app.finish("Hello.");
  assert.deepEqual(sentTo(app), [["B", "Hello."]]);
});

test("a recording without a target takes the first one that comes", async (t) => {
  const app = await mount(t);
  await app.record({ ...PLUGIN, target: undefined });
  await app.act(() => app.events.target(change(A, "1/2", false)));
  assert.match(app.pillText(), /^T3 Code A$/);
  await app.act(() => app.events.target(change(B, "2/2", false)));
  await app.stop();
  await app.finish("Hello.");
  assert.deepEqual(sentTo(app), [["A", "Hello."]]);
});

test("a press with a missing pick says where to pick, and nothing records", async (t) => {
  const app = await mount(t);
  await app.act(() => app.events.target({ ...change(null, "0/2"), onlyUserPicks: true }));
  assert.match(app.pillText(), /^T3 Code app\.mic\.pickInSettings$/);
  assert.ok(!app.pillHasWave());
  // The plugin was still loading and gives its list now.
  const list = { ...change(null, "0/2", false), onlyUserPicks: true };
  await app.act(() => app.events.target(list));
  assert.ok(app.pillShows(), "the hint stays");
  assert.match(app.pillText(), /^T3 Code app\.mic\.pickInSettings$/);
  // The user picks one in these 2 seconds.
  await app.act(() => app.events.target(change(A, "1/2", false)));
  assert.match(app.pillText(), /^T3 Code 1\/2 A$/);
  await app.act(() => t.mock.timers.tick(2000));
  assert.ok(!app.pillShows());
  assert.deepEqual(app.manager.recordings, []);
});

test("with nothing picked, the pill says so and the text is not pasted", async (t) => {
  const app = await mount(t);
  await app.act(() => app.events.target(change(null, "0/0")));
  assert.ok(app.pillShows(), "a press of the switch key");
  assert.match(app.pillText(), /^T3 Code app\.mic\.nothingPicked$/);
  await app.act(() => t.mock.timers.tick(2000));
  assert.ok(!app.pillShows());

  await app.act(() => app.events.prepare({ plugin: onTarget(null) }));
  assert.match(app.pillText(), /^T3 Code app\.mic\.nothingPicked$/);
  await app.act(() => app.events.start(onTarget(null)));
  await app.stop();
  const sent = [];
  app.api.sendToPlugin = async (plugin, text) => {
    sent.push([plugin.target, text]);
    return { code: "error", message: "Pick a chat first." };
  };
  await app.finish("Hello.");
  assert.deepEqual(sent, [[null, "Hello."]]);
  assert.ok(!app.steps.includes("paste Hello."));
  assert.equal(app.clipboard.text, "Hello.");
  assert.deepEqual(
    app.toasts.map(({ description }) => description),
    ["Pick a chat first. plugins.delivery.inClipboard"]
  );
});

test("a recording that ends by itself keeps the target of that moment", async (t) => {
  const app = await mount(t);
  await app.record(onTarget(A));
  await app.act(() => app.events.target(change(B, "2/3")));
  await app.stop(); // The recorder, not the user.
  await app.act(() => app.events.target(change(C, "3/3")));
  await app.finish("Hello.");
  assert.deepEqual(sentTo(app), [["B", "Hello."]]);
});

// audioManager does this when the chosen mic is gone or the live start failed.
test("a switch counts also after the recording started again by itself", async (t) => {
  const app = await mount(t);
  await app.record(onTarget(A));
  await app.act(() => app.manager.setState({}));
  await app.act(() => app.manager.setState({ isRecording: true }));
  await app.act(() => app.events.target(change(B, "2/3")));
  await app.stop();
  await app.finish("Hello.");
  assert.deepEqual(sentTo(app), [["B", "Hello."]]);
});

test("a stop before the mic is open fixes the target too", async (t) => {
  const app = await mount(t);
  const opened = Promise.withResolvers();
  app.api.captureDictationTarget = () => opened.promise;
  await app.act(() => app.events.prepare({ plugin: onTarget(A) }));
  await app.act(() => void app.events.start(onTarget(A)));
  await app.act(() => app.events.target(change(B, "2/3")));
  await app.act(() => app.events.stop());
  await app.act(() => app.events.target(change(C, "3/3")));
  assert.deepEqual(app.manager.recordings, []);
  await app.act(() => opened.resolve());
  await app.finish("Hello.");
  assert.deepEqual(sentTo(app), [["B", "Hello."]]);
});

test("a start that failed leaves no plugin for the next recording", async (t) => {
  const app = await mount(t);
  app.manager.startRecording = async () => false;
  await app.act(() => app.events.prepare({ plugin: onTarget(A) }));
  await app.act(() => app.events.start(onTarget(A)));
  await app.act(() => app.events.prepare({}));
  await app.act(() => app.events.target(change(B, "2/3")));
  await app.act(() => t.mock.timers.tick(2000));
  assert.doesNotMatch(app.pillText(), /T3 Code/);
});

test("a cancelled recording leaves no plugin for the next recording", async (t) => {
  const app = await mount(t);
  await app.record(onTarget(A));
  await app.act(() => app.events.cancel());
  await app.act(() => app.events.prepare({}));
  await app.act(() => app.events.target(change(B, "2/3")));
  await app.act(() => t.mock.timers.tick(2000));
  assert.doesNotMatch(app.pillText(), /T3 Code/);
});

test("a switch of another plugin shows, and the recording keeps its target", async (t) => {
  const app = await mount(t);
  await app.record(onTarget(A));
  const other = { id: "other", name: "Other plugin" };
  await app.act(() => app.events.target({ ...change(B, "2/3"), ...other }));
  assert.match(app.pillText(), /^Other plugin 2\/3 B$/);
  await app.act(() => t.mock.timers.tick(2000));
  assert.match(app.pillText(), /^T3 Code A$/);
  await app.act(() => app.events.target(change(B, "2/3")));
  await app.act(() => app.events.target({ ...change(C, "3/3", false), ...other }));
  assert.match(app.pillText(), /^T3 Code 2\/3 B$/);
  await app.stop();
  await app.finish("Hello.");
  assert.deepEqual(sentTo(app), [["B", "Hello."]]);
});

test("a press with no recording shows the pill for 2 seconds after the last one", async (t) => {
  const app = await mount(t);
  await app.act(() => app.events.target(change(B, "2/3", false)));
  assert.ok(!app.pillShows(), "a new name shows nothing");
  await app.act(() => app.events.target(change(B, "2/3")));
  await app.act(() => t.mock.timers.tick(1500));
  await app.act(() => app.events.target(change(C, "3/3")));
  await app.act(() => t.mock.timers.tick(1999));
  assert.ok(app.pillShows());
  await app.act(() => app.events.target(change({ ...C, name: "Cee" }, "3/3", false)));
  await app.act(() => t.mock.timers.tick(1));
  assert.ok(!app.pillShows());
  assert.match(app.pillText(), /^T3 Code 3\/3 Cee$/, "it keeps its look while it fades out");

  await app.act(() => app.events.target(change(B, "2/3")));
  await app.record();
  assert.match(app.pillText(), /app\.mic\.isListening$/, "a new recording owns the pill");
  await app.act(() => t.mock.timers.tick(2000));
  await app.stop();
  await app.act(() => app.manager.setState({}));
  assert.doesNotMatch(app.pillText(), /T3 Code/);
});

test("a press during a normal dictation does not change where it goes", async (t) => {
  const app = await mount(t);
  await app.record();
  await app.act(() => app.events.target(change(B, "2/3")));
  assert.match(app.pillText(), /^T3 Code 2\/3 B$/);
  await app.act(() => t.mock.timers.tick(2000));
  assert.match(app.pillText(), /app\.mic\.isListening$/);
  assert.doesNotMatch(app.pillText(), /T3 Code/);
  await app.stop();
  await app.finish("Normal.");
  assert.ok(app.steps.includes("paste Normal."));
  assert.deepEqual(sentTo(app), []);
});

test("an empty answer shows the app's own words", async (t) => {
  const app = await mount(t);
  app.api.sendToPlugin = async () => ({ text: "" });
  await app.record(PLUGIN);
  await app.stop();
  await app.finish("Hello.");
  assert.match(app.pillText(), /^T3 Code app\.mic\.isDone$/);
});

test("a newer recording owns the pill, and a late problem still shows", async (t) => {
  const app = await mount(t);
  const answer = Promise.withResolvers();
  app.api.sendToPlugin = () => answer.promise;
  await app.record(PLUGIN);
  await app.stop();
  await app.finish("First.");
  await app.record();
  assert.match(app.pillText(), /^Parakeet|^localSpeech/);
  await app.act(() => answer.resolve({ code: "stopped" }));
  assert.match(app.pillText(), /app\.mic\.isListening/);
  assert.ok(app.pillShows());
  assert.deepEqual(app.toasts, [
    {
      title: "T3 Code",
      description: "plugins.delivery.stopped plugins.delivery.inClipboard",
      duration: 8000,
    },
  ]);
});

const PROBLEMS = [
  {
    name: "the plugin is off",
    answer: { code: "off" },
    says: "plugins.delivery.off plugins.delivery.inClipboard",
  },
  {
    name: "the process stopped during the call",
    answer: { code: "stopped" },
    says: "plugins.delivery.stopped plugins.delivery.inClipboard",
  },
  {
    name: "the plugin gives an error without a full stop",
    answer: { code: "error", message: "T3 Code is closed" },
    says: "T3 Code is closed. plugins.delivery.inClipboard",
  },
  {
    name: "something newer is in the clipboard",
    answer: { code: "start", message: "It did not load." },
    copied: "newer text",
    says: "It did not load. plugins.delivery.inHome",
    clipboard: "newer text",
  },
  {
    name: "something newer is in the clipboard and the history is off",
    answer: { code: "off" },
    copied: "newer text",
    settings: { dataRetentionEnabled: false },
    says: "plugins.delivery.off plugins.delivery.inClipboard",
    clipboard: "Hello.\nYou.",
  },
  {
    name: "something newer is in the clipboard and Home could not save",
    answer: { code: "off" },
    copied: "newer text",
    history: async () => false,
    says: "plugins.delivery.off plugins.delivery.inClipboard",
    clipboard: "Hello.\nYou.",
  },
  {
    name: "Windows changed the line ends in the clipboard",
    answer: { code: "off" },
    copied: "Hello.\r\nYou.",
    says: "plugins.delivery.off plugins.delivery.inClipboard",
    clipboard: "Hello.\r\nYou.",
  },
  {
    name: "neither the clipboard nor Home has the text",
    answer: { code: "off" },
    clipboardBroken: true,
    settings: { dataRetentionEnabled: false },
    says: "plugins.delivery.off",
    clipboard: "older text",
  },
];

test("a late answer does not change the pill of a newer text", async (t) => {
  const app = await mount(t);
  const answers = [Promise.withResolvers(), Promise.withResolvers()];
  let sent = 0;
  app.api.sendToPlugin = () => answers[sent++].promise;
  for (const text of ["First.", "Second."]) {
    await app.record(PLUGIN);
    await app.stop();
    await app.finish(text);
  }
  await app.act(() => answers[0].resolve({ text: "First answer" }));
  assert.match(app.pillText(), /app\.mic\.isSending/);
  await app.act(() => answers[1].resolve({ text: "Second answer" }));
  assert.match(app.pillText(), /Second answer/);
});

test("a problem says where the text is", async (t) => {
  const app = await mount(t);
  const { __settings: settings, __history: history } = app.window;
  for (const problem of PROBLEMS) {
    await t.test(problem.name, async () => {
      app.steps.length = 0;
      app.toasts.length = 0;
      app.clipboard.text = "older text";
      app.clipboard.works = !problem.clipboardBroken;
      app.window.__settings = { ...settings, ...problem.settings };
      app.window.__history = problem.history ?? history;
      app.api.sendToPlugin = async () => {
        if (problem.copied) app.clipboard.text = problem.copied;
        return problem.answer;
      };
      await app.record(PLUGIN);
      await app.stop();
      await app.finish("Hello.\nYou.");
      assert.deepEqual(app.toasts, [
        { title: "T3 Code", description: problem.says, duration: 8000 },
      ]);
      assert.ok(!app.steps.some((step) => step.startsWith("paste")), "it is not pasted instead");
      assert.ok(app.steps.includes("show pill"), "the message needs the window");
      assert.ok(!app.pillShows(), "the pill ends when the message shows");
      assert.equal(app.clipboard.text, problem.clipboard ?? "Hello.\nYou.");
    });
  }
});
