const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const RAW = "can you send me the final version of the quarterly report";
const FIELD = {
  status: "ok",
  before: "Hi Zorbleck, ",
  selected: "",
  after: "",
  atStart: true,
  atEnd: true,
};

// The batch path: the text around the cursor goes with the cleanup request,
// and the result says whether a cleanup model's answer was used.
test("batch cleanup carries the field context and reports cleanupApplied", async (t) => {
  const { window } = installBrowserGlobals(t, { window: { dispatchEvent() {} } });
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  t.after(() => delete navigator.onLine);
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-audio-field-context-",
    mockModules: {
      "/utils/logger":
        "const all = (...args) => globalThis.__fieldLogs?.push(args); export default { debug: all, info: all, warn: all, error: all, logReasoning: all };",
    },
  });
  t.after(() => delete globalThis.__fieldLogs);
  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useCleanupModel: true,
    cleanupMode: "providers",
    cleanupProvider: "openai",
    cleanupModel: "gpt-test",
    useDictationAgent: false,
    customPrompts: { cleanup: "" },
    preferredLanguage: "en",
  });
  window.electronAPI.proxyMistralTranscription = async () => ({ text: RAW });
  window.electronAPI.captureFieldContext = async () => FIELD;
  const requests = [];
  let answer;
  const createManager = () =>
    Object.assign(Object.create(AudioManager.prototype), {
      voiceAgentRequested: false,
      pendingCleanupFailure: null,
      getEffectiveSttLanguage: () => "en",
      getAPIKey: async () => "mk-mistral",
      getWhisperPrompt: () => null,
      isDictionaryEcho: () => false,
      isReasoningAvailable: async () => true,
      _resolveCleanupRoute: async () => "luna",
      finalizeChineseScript: async (text) => text,
      processWithReasoningModel: async (_text, _model, _agentName, config) => {
        requests.push(config);
        return answer();
      },
    });

  await t.test("a cleaned answer: the context was sent and cleanupApplied is true", async () => {
    globalThis.__fieldLogs = [];
    answer = () => "Can you send me the final version of the quarterly report?";
    const manager = createManager();
    manager.beginFieldContextCapture();
    await new Promise((resolve) => setImmediate(resolve));
    const result = await manager.processWithOpenAIAPI(new Blob(["synthetic audio"]));
    assert.deepEqual(requests.at(-1).fieldContext, FIELD);
    assert.equal(result.cleanupApplied, true);
    const success = globalThis.__fieldLogs.find(([name]) => name === "REASONING_SUCCESS");
    assert.equal("resultPreview" in success[1], false, "no answer text is logged with a context");
  });

  await t.test("a failed cleanup pastes raw text: cleanupApplied is false", async () => {
    answer = () => {
      throw new Error("Luna is down");
    };
    const manager = createManager();
    manager.beginFieldContextCapture();
    await new Promise((resolve) => setImmediate(resolve));
    const result = await manager.processWithOpenAIAPI(new Blob(["synthetic audio"]));
    assert.equal(result.text, RAW);
    assert.equal(result.cleanupApplied, false);
  });

  await t.test("a recording cancelled during the capture sends nothing", async () => {
    answer = () => "Can you send me the final version of the quarterly report?";
    const sent = requests.length;
    const manager = createManager();
    manager.beginFieldContextCapture();
    await assert.rejects(
      manager.processWithOpenAIAPI(new Blob(["synthetic audio"]), {}, () => true),
      { name: "AbortError" }
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, sent);
  });

  await t.test("without a capture (the voice assistant) no context is sent", async () => {
    answer = () => "Can you send me the final version of the quarterly report?";
    const manager = createManager();
    manager.beginCleanupMode = () => {};
    await manager.processWithOpenAIAPI(new Blob(["synthetic audio"]));
    assert.equal(requests.at(-1).fieldContext, null);
  });
});
