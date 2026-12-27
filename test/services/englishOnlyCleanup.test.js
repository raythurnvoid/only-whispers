const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("cleanup uses the English prompt without assuming the speaker's background", async (t) => {
  installBrowserGlobals(t, { window: { dispatchEvent() {} } });
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-english-cleanup-test-",
    mockModules: {
      "/utils/logger":
        "export default { debug() {}, info() {}, warn() {}, error() {}, logReasoning() {} };",
    },
  });
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    uiLanguage: "fr",
    preferredLanguage: "en",
    customPrompts: { cleanup: "" },
  });

  const prompt = service.getSystemPrompt(null);
  assert.equal(service.getSystemPrompt("HiddenName"), prompt);
  assert.match(prompt, /^You are a transcript cleanup engine/);
  assert.ok(prompt.endsWith("\n\nLANGUAGE CONTEXT: The user speaks English."));

  const { getDefaultPromptText } = await vite.ssrLoadModule("/config/prompts.ts");
  const studioDefault = getDefaultPromptText("cleanup", "fr");
  assert.doesNotMatch(studioDefault, /\{\{agentName\}\}/);
  assert.equal(studioDefault, getDefaultPromptText("cleanup", "en"));
  assert.match(prompt, /sound-alike/);
  assert.match(prompt, /uncertain name/);

  useSettingsStore.setState({ customPrompts: { cleanup: "Keep my exact words." } });
  assert.match(service.getSystemPrompt(null), /^Keep my exact words\./);
  assert.doesNotMatch(service.getSystemPrompt(null), /sound-alike/);
  for (const withField of [true, false]) {
    const legacy = service.cleanupSystemPrompt(null, withField);
    assert.equal(legacy.match(/never translate/gi)?.length, 1, "keep the shared language rule");
  }
});

test("startup leaves a deleted assistant name out of the Dictionary", async (t) => {
  const writes = [];
  installBrowserGlobals(t, {
    initialStorage: { agentName: "HiddenName" },
    window: {
      electronAPI: {
        getDictionary: async () => ({ words: ["Zorbleck"], d: "1" }),
        applyDictionaryChanges: async (changes) => writes.push(changes),
      },
    },
  });
  const vite = await createRendererServer(t);
  const { initializeSettings, useSettingsStore } = await vite.ssrLoadModule(
    "/stores/settingsStore.ts"
  );
  await initializeSettings();
  assert.deepEqual(writes, []);
  assert.deepEqual(useSettingsStore.getState().customDictionary, ["Zorbleck"]);
});

test("only assistant prompts use the hidden name in saved templates", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t);
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { resolvePrompt } = await vite.ssrLoadModule("/config/prompts.ts");
  const template = "Keep {{agentName}}.";
  useSettingsStore.setState({ customPrompts: { cleanup: template, dictationAgent: template } });
  const opts = { agentName: "HiddenName", customDictionary: ["Zorbleck"] };
  const cleanup = resolvePrompt("cleanup", opts);
  assert.doesNotMatch(cleanup, /HiddenName/);
  assert.match(cleanup, /Zorbleck/);
  assert.match(resolvePrompt("dictationAgent", opts), /HiddenName/);
});

test("custom instructions add to cleanup only and can be cleared", async (t) => {
  const { storage } = installBrowserGlobals(t);
  const vite = await createRendererServer(t);
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { getCleanupSystemPrompt, resolvePrompt } = await vite.ssrLoadModule("/config/prompts.ts");
  const cleanup = () => getCleanupSystemPrompt(null, ["Zorbleck"], "en", "en");
  const agents = () =>
    ["chatAgent", "dictationAgent"].map((kind) => resolvePrompt(kind, { agentName: null }));
  const original = cleanup();
  const originalAgents = agents();
  const { cleanupInstructions, setCleanupInstructions } = useSettingsStore.getState();
  assert.equal(cleanupInstructions, "");
  const extra = "Use short paragraphs.\nKeep {{agentName}} as written.";
  setCleanupInstructions(`  ${extra}\n`);
  assert.ok(cleanup().startsWith(`${original}\n\nCUSTOM INSTRUCTIONS:\n`));
  assert.match(cleanup(), /They win over the default style/);
  assert.match(cleanup(), /They never allow you to drop, add, summarize or translate words/);
  assert.ok(cleanup().endsWith(`\n${extra}`));
  assert.match(original, /Zorbleck/);
  assert.deepEqual(agents(), originalAgents);
  assert.equal(useSettingsStore.getState().customPrompts.cleanup, "");
  for (const empty of [" \n ", ""]) {
    setCleanupInstructions(empty);
    assert.equal(storage.getItem("cleanupInstructions"), empty);
    assert.equal(cleanup(), original);
  }
});

test("long saved instructions stay intact but only the first 1500 characters are used", async (t) => {
  const allowed = "Keep names. ".repeat(125);
  const saved = allowed + "Past the limit.";
  const { storage } = installBrowserGlobals(t, { initialStorage: { cleanupInstructions: saved } });
  const vite = await createRendererServer(t);
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { getCleanupSystemPrompt } = await vite.ssrLoadModule("/config/prompts.ts");
  assert.ok(getCleanupSystemPrompt(null).endsWith(allowed.trim()), "cap the prompt only");
  assert.equal(useSettingsStore.getState().cleanupInstructions, saved);
  assert.equal(storage.getItem("cleanupInstructions"), saved);

  const prefix = "a".repeat(1499);
  useSettingsStore.getState().setCleanupInstructions(prefix + "🌟");
  assert.ok(getCleanupSystemPrompt(null).endsWith(prefix), "do not send half an emoji");
});
