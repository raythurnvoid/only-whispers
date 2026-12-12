const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const UNCONFIGURED = "hooks.audioRecording.cleanupUnconfigured";

async function loadRealAudioManager(t) {
  const { window } = installBrowserGlobals(t, { window: { dispatchEvent() {} } });
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  t.after(() => delete navigator.onLine);
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-audio-cleanup-unconfigured-",
    mockModules: {
      "/utils/logger":
        "export default { debug() {}, info() {}, warn() {}, error() {}, logReasoning() {} };",
    },
  });
  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useCleanupModel: true,
    cleanupMode: "providers",
    cleanupProvider: "openai",
    cleanupModel: "",
    useDictationAgent: false,
    customPrompts: { cleanup: "" },
    preferredLanguage: "en",
  });
  const manager = Object.assign(Object.create(AudioManager.prototype), {
    voiceAgentRequested: false,
    pendingCleanupFailure: null,
    _shownCleanupSetupKey: null,
    getEffectiveSttLanguage: () => "en",
    getWhisperPrompt: () => null,
    isDictionaryEcho: () => false,
    isReasoningAvailable: async () => true,
    finalizeChineseScript: async (text) => text,
  });
  return { window, manager, setSettings: (next) => useSettingsStore.setState(next) };
}

async function dictate(manager, text) {
  assert.equal(await manager.processTranscriptionCore(text, "local"), text);
  return manager._takePendingResultExtras().cleanupFailure;
}

test("cleanup on with no model warns once it is shown, and again after a fix breaks", async (t) => {
  const { window, manager, setSettings } = await loadRealAudioManager(t);

  const first = await dictate(manager, "hello there");
  assert.equal(first.messageKey, UNCONFIGURED);
  assert.equal(first.settingsTarget, "llms");

  // A notice that never reached the screen (a cancelled dictation) is not used up.
  assert.equal((await dictate(manager, "hello again")).messageKey, UNCONFIGURED);
  manager.markCleanupNoticeShown(first);
  assert.equal(await dictate(manager, "and again"), undefined);

  // A reachable model runs cleanup and forgets the warning, so the same broken
  // setup warns again once the model is gone.
  setSettings({ cleanupModel: "gpt-6-luna" });
  window.electronAPI.getChatGPTAccessToken = async () => "plan-token";
  window.electronAPI.chatgptSocketResponse = async () => ({ success: true, text: "Cleaned." });
  assert.equal(
    await manager.processTranscriptionCore("the setup works as expected now", "local"),
    "Cleaned."
  );
  assert.equal(manager._takePendingResultExtras().cleanupFailure, undefined);
  setSettings({ cleanupMode: "providers", cleanupProvider: "openai", cleanupModel: "" });
  assert.equal((await dictate(manager, "broken again")).messageKey, UNCONFIGURED);

  setSettings({ useCleanupModel: false });
  assert.equal(await dictate(manager, "cleanup off"), undefined);
});

test("the next batch dictation sees a fresh sign-in", async (t) => {
  const { window, manager, setSettings } = await loadRealAudioManager(t);
  delete manager.isReasoningAvailable;
  setSettings({ cleanupModel: "gpt-6-luna" });
  let signedIn = false;
  window.electronAPI.chatgptStatus = async () => ({ signedIn });
  window.electronAPI.getChatGPTAccessToken = async () => "plan-token";
  const respond = t.mock.fn(async () => ({ success: true, text: "Cleaned." }));
  window.electronAPI.chatgptSocketResponse = respond;
  const raw = "Please send the report to Anna.";
  await manager.beginCleanupMode();
  await dictate(manager, raw);
  assert.equal(respond.mock.callCount(), 0);

  signedIn = true;
  await manager.beginCleanupMode();
  assert.equal(await manager.processTranscriptionCore(raw, "local"), "Cleaned.");
  assert.equal(respond.mock.callCount(), 1);
});

test("short local dictation skips Luna before checking sign-in or showing its label", async (t) => {
  const { manager, setSettings } = await loadRealAudioManager(t);
  setSettings({ cleanupModel: "gpt-6-luna" });
  const available = t.mock.method(manager, "isReasoningAvailable", async () => false);
  const onStateChange = t.mock.fn();
  manager.onStateChange = onStateChange;
  for (const raw of ["Hello!", "See you soon.", "Please send me the report."]) {
    assert.equal(await dictate(manager, raw), undefined);
  }
  assert.equal(available.mock.callCount(), 0);
  assert.equal(onStateChange.mock.callCount(), 0);
});

test("a short Parakeet result reaches delivery without an AI availability check", async (t) => {
  const { manager, setSettings, window } = await loadRealAudioManager(t);
  setSettings({ cleanupModel: "gpt-6-luna" });
  const available = t.mock.method(manager, "isReasoningAvailable", async () => true);
  const respond = t.mock.fn(async () => ({ success: true, text: "Cleaned." }));
  window.electronAPI.getChatGPTAccessToken = async () => "plan-token";
  window.electronAPI.chatgptSocketResponse = respond;
  let raw = "Hello!";
  window.electronAPI.proxyMistralTranscription = async () => ({ source: "parakeet", text: raw });
  const audio = new Blob(["test audio"]);
  const short = await manager.processWithOpenAIAPI(audio);
  assert.equal(available.mock.callCount(), 0, "no AI check after the short transcript");
  assert.equal(respond.mock.callCount(), 0);
  assert.equal(short.source, "parakeet");
  assert.equal(short.text, raw);

  raw = "Please send me the report today.";
  const long = await manager.processWithOpenAIAPI(audio);
  assert.equal(available.mock.callCount(), 1);
  assert.equal(respond.mock.callCount(), 1);
  assert.equal(long.source, "parakeet-reasoned");
  assert.equal(long.text, "Cleaned.");
});

test("cleanup with nothing to run on warns even when the assistant is reachable", async (t) => {
  const { manager, setSettings } = await loadRealAudioManager(t);
  // A reachable assistant skips the early "no model" return; cleanup still can't run.
  setSettings({
    useDictationAgent: true,
    dictationAgentMode: "providers",
    dictationAgentProvider: "openai",
    dictationAgentModel: "gpt-5",
  });
  manager.isReasoningAvailable = async () => false;
  assert.equal((await dictate(manager, "local words")).messageKey, UNCONFIGURED);
});

test("a BYOK cleanup model with no API key reports the missing key", async (t) => {
  const { manager, setSettings } = await loadRealAudioManager(t);
  // A model is selected, but no provider has a key, so the availability check fails.
  setSettings({ cleanupModel: "gpt-5-mini" });
  manager.isReasoningAvailable = async () => false;

  const failure = await dictate(manager, "no key words");
  assert.equal(failure.messageKey, "providerErrors.keyMissing");
  assert.deepEqual(failure.messageParams, { provider: "OpenAI" });
  assert.equal(failure.surface, "llm");
  assert.equal(failure.settingsTarget, "llms");
});

test("the batch and streaming paths warn when they skip an unreachable cleanup", async (t) => {
  const { window, manager } = await loadRealAudioManager(t);
  // Cleanup is set to providers with no model.
  window.electronAPI.proxyMistralTranscription = async () => ({ text: "mistral words" });
  manager.getAPIKey = async () => "mk-mistral";

  const batch = await manager.processWithOpenAIAPI(new Blob(["synthetic audio"]));
  assert.equal(batch.text, "mistral words");
  assert.equal(manager._takePendingResultExtras().cleanupFailure?.messageKey, UNCONFIGURED);

  let streamed;
  Object.assign(manager, {
    streamingFinalText: "streamed words",
    streamingCleanupFns: [],
    micRecovery: { stop() {} },
    finishStreamingFallbackSegment: async () => {},
    mergeRecordedSegments: async () => null,
    awaitStreamingTextSettled: async () => {},
    getStreamingProvider: () => ({
      awaitsFinalTranscript: true,
      stop: async () => ({ success: true }),
    }),
    getStreamingProviderName: () => "mistral-realtime",
    shouldUseStreaming: () => false,
    onTranscriptionComplete: (value) => {
      streamed = value;
    },
  });
  await manager._finalizeStreamingRecording(null);
  assert.equal(streamed.text, "streamed words");
  assert.equal(streamed.cleanupFailure?.messageKey, UNCONFIGURED);
});
