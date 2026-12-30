const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function loadPreloadApi() {
  let exposedApi;
  const listeners = new Map();
  const invocations = [];
  const sends = [];
  const ipcRenderer = {
    invoke: async (...args) => {
      invocations.push(args);
      return undefined;
    },
    on: (channel, listener) => listeners.set(channel, listener),
    removeListener: (channel, listener) => {
      if (listeners.get(channel) === listener) listeners.delete(channel);
    },
    send: (...args) => sends.push(args),
    sendSync: () => undefined,
  };
  const electron = {
    contextBridge: {
      exposeInMainWorld: (_name, api) => {
        exposedApi = api;
      },
    },
    ipcRenderer,
    webUtils: {},
  };
  const source = fs.readFileSync(path.join(__dirname, "../../preload.js"), "utf8");
  vm.runInNewContext(source, {
    require: (specifier) => {
      if (specifier === "electron") return electron;
      throw new Error(`Unexpected preload dependency: ${specifier}`);
    },
    process,
  });
  return { api: exposedApi, invocations, listeners, sends };
}

test("the cleanup socket forwards the overall and idle limits", async () => {
  const { api, invocations } = loadPreloadApi();
  const id = crypto.randomUUID();
  await api.chatgptSocketResponse({}, 30000, 6000, id);
  assert.deepEqual(invocations, [["chatgpt-socket-response", {}, 30000, 6000, id]]);
});

test("assistant busy state is forwarded to the main-process hotkey guard", async () => {
  const { api, invocations } = loadPreloadApi();

  await api.setAssistantPanelBusy(true);

  assert.deepEqual(invocations, [["set-assistant-panel-busy", true]]);
});

test("dictation lifecycle and audio levels preserve companion routing metadata", () => {
  const { api, sends } = loadPreloadApi();

  api.dictationLifecycleStateChanged("recording", "assistant");
  api.dictationAudioLevelChanged(0.42);

  assert.deepEqual(sends, [
    ["dictation-lifecycle-state-changed", "recording", "assistant"],
    ["dictation-audio-level-changed", 0.42],
  ]);
});

test("the Agent companion owns only its scoped window bridges", async () => {
  const { api, invocations } = loadPreloadApi();

  await api.resizeAgentDictationPillToContent(240);
  await api.resizeAgentDictationPillToContent(null);
  await api.setAgentDictationPillInteractivity(true);
  await api.cancelAgentPanelDictation();

  assert.deepEqual(invocations, [
    ["resize-agent-dictation-pill-to-content", 240],
    ["resize-agent-dictation-pill-to-content", null],
    ["set-agent-dictation-pill-interactivity", true],
    ["cancel-agent-panel-dictation"],
  ]);
});

test("prepare-dictation forwards the input kind without the Electron event", () => {
  const { api, listeners } = loadPreloadApi();
  const received = [];
  const dispose = api.onPrepareDictation((options) => received.push(options));

  listeners.get("prepare-dictation")?.({ senderId: 1 }, { inputKind: "assistant" });

  dispose();
  assert.deepEqual(received, [{ inputKind: "assistant" }]);
  assert.equal(listeners.has("prepare-dictation"), false);
});

test("a start forwards the plugin of its hotkey without the Electron event", () => {
  const { api, listeners } = loadPreloadApi();
  const received = [];
  api.onToggleDictation((...args) => received.push(args));
  api.onStartDictation((...args) => received.push(args));
  api.onPluginFilesChanged((...args) => received.push(args));
  api.onPluginTarget((...args) => received.push(args));
  const plugin = { slot: "plugin:t3code:talk" };
  listeners.get("toggle-dictation")({ senderId: 1 }, plugin);
  listeners.get("start-dictation")({ senderId: 1 }, plugin);
  listeners.get("plugin-files-changed")({ senderId: 1 }, "T3 Code");
  listeners.get("plugin-target")({ senderId: 1 }, { id: "t3code" });
  assert.deepEqual(received, [[plugin], [plugin], ["T3 Code"], [{ id: "t3code" }]]);
});

test("phone events come without the Electron event", () => {
  const { api, listeners } = loadPreloadApi();
  const received = [];
  api.onPhoneTextToClean((...args) => received.push(args));
  api.onPhoneTextCancelled((...args) => received.push(args));
  api.onPhoneDictationChanged((...args) => received.push(args));
  listeners.get("phone-text-to-clean")({ senderId: 1 }, "id", "text");
  listeners.get("phone-text-cancelled")({ senderId: 1 }, "id");
  listeners.get("phone-dictation-changed")({ senderId: 1 }, { enabled: true });
  api.onControlPanelHidden((...args) => received.push(args));
  listeners.get("control-panel-hidden")({ senderId: 1 });
  assert.deepEqual(received, [["id", "text"], ["id"], [{ enabled: true }], []]);
});

test("shortcut cancellation forwards the history choice without the Electron event", () => {
  const { api, listeners } = loadPreloadApi();
  const received = [];
  api.onCancelHotkeyPressed((options) => received.push(options));
  listeners.get("cancel-hotkey-pressed")({ senderId: 1 }, { skipHistory: true });
  assert.deepEqual(received, [{ skipHistory: true }], "forward the shortcut cancellation");
});

test("batch provider changes pass only the recording ID and provider to the pill", () => {
  const { api, listeners } = loadPreloadApi();
  const received = [];
  const dispose = api.onBatchDictationProvider((...args) => received.push(args));
  listeners.get("batch-dictation-provider")({ senderId: 1 }, "recording", "parakeet");
  dispose();
  assert.deepEqual(received, [["recording", "parakeet"]]);
  assert.equal(listeners.has("batch-dictation-provider"), false);
});
