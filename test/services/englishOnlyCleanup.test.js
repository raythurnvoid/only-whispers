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
  assert.match(prompt, /^You are a transcript cleanup engine/);
  assert.ok(prompt.endsWith("\n\nLANGUAGE CONTEXT: The user speaks English."));

  const { getDefaultPromptText } = await vite.ssrLoadModule("/config/prompts.ts");
  const studioDefault = getDefaultPromptText("cleanup", "fr");
  assert.equal(studioDefault, getDefaultPromptText("cleanup", "en"));
  assert.match(prompt, /sound-alike/);
  assert.match(prompt, /uncertain name/);

  useSettingsStore.setState({ customPrompts: { cleanup: "Keep my exact words." } });
  assert.match(service.getSystemPrompt(null), /^Keep my exact words\./);
  assert.doesNotMatch(service.getSystemPrompt(null), /sound-alike/);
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
  assert.equal(cleanup(), `${original}\n\nCUSTOM INSTRUCTIONS:\n${extra}`);
  assert.match(original, /Zorbleck/);
  assert.deepEqual(agents(), originalAgents);
  assert.equal(useSettingsStore.getState().customPrompts.cleanup, "");
  for (const empty of [" \n ", ""]) {
    setCleanupInstructions(empty);
    assert.equal(storage.getItem("cleanupInstructions"), empty);
    assert.equal(cleanup(), original);
  }
});
