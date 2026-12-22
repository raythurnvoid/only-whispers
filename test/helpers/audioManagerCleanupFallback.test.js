const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

test("cleanup failure details ride the raw result instead of notifying before paste", async (t) => {
  globalThis.__cleanupFallbackImmediateNotifications = [];
  t.after(() => delete globalThis.__cleanupFallbackImmediateNotifications);

  const { createManager } = await loadAudioManager(t, {
    cachePrefix: "only-whispers-audio-cleanup-fallback-",
    settingsKey: "__audioCleanupFallbackSettings",
    settings: {
      cleanupProvider: "bedrock",
      cleanupMode: "enterprise",
      cleanupDisableThinking: true,
      useDictationAgent: false,
      preferredLanguage: "en",
      enterpriseSetupMode: "manual",
    },
    mockModules: {
      "/stores/settingsStore": `
        export const getSettings = () => globalThis.__audioCleanupFallbackSettings;
        export const getEffectiveCleanupModel = () => "anthropic.claude-haiku";
        export const selectResolvedLLMConfig = () => ({
          mode: "enterprise",
          provider: "bedrock",
          model: "anthropic.claude-haiku"
        });
        export const useSettingsStore = {
          subscribe: () => () => {},
          getState: () => ({ customPrompts: {}, cleanupInstructions: "" }),
        };
      `,
      "/dictationAgentInference": `
        export const resolveDictationAgentInference = () => ({
          reachable: false, model: "", displayProvider: "none", config: {}
        });
        export const resolveDictationAgentVisionInference = () => ({
          active: false, model: "", config: {}
        });
      `,
      "/stores/cleanupFailureStore": `
        export const recordCleanupFailure = (failure) => {
          globalThis.__cleanupFallbackImmediateNotifications.push(failure);
        };
      `,
    },
  });

  const technicalDetails = {
    status: 503,
    exceptionType: "ServiceUnavailableException",
    requestId: "request-503",
    underlyingError: "AWS overloaded",
  };
  const failure = Object.assign(
    new Error(
      "AWS Bedrock is temporarily unavailable due to high demand. This is an AWS service issue, not an only-whispers outage. Please try again in a few minutes."
    ),
    {
      messageKey: "reasoning.enterprise.errors.bedrock.serviceUnavailable",
      action: "Run the command below in your terminal to re-authenticate:",
      actionKey: "reasoning.enterprise.errors.bedrock.actions.reauthenticate",
      copyCommand: "aws sso login --profile company-sso",
      technicalDetails,
    }
  );
  const manager = createManager({
    voiceAgentRequested: false,
    pendingCleanupFailure: null,
    pendingAssistantConversation: null,
    pendingSelectionEdit: null,
    isReasoningAvailable: async () => true,
    processWithReasoningModel: async () => {
      throw failure;
    },
  });

  const text = await manager.processTranscriptionCore("original dictation", "local");

  assert.equal(text, "original dictation");
  assert.deepEqual(globalThis.__cleanupFallbackImmediateNotifications, []);
  assert.deepEqual(manager._takePendingResultExtras(), {
    cleanupFailure: {
      message: failure.message,
      messageKey: failure.messageKey,
      action: failure.action,
      actionKey: failure.actionKey,
      copyCommand: failure.copyCommand,
      technicalDetails,
    },
  });
  assert.deepEqual(manager._takePendingResultExtras(), {});
});

test("a classified provider cleanup failure keeps the fields its toast needs", async (t) => {
  const { createManager } = await loadAudioManager(t, {
    cachePrefix: "only-whispers-classified-cleanup-failure-",
    settingsKey: "__classifiedCleanupFailureSettings",
    settings: {
      cleanupProvider: "gemini",
      cleanupMode: "providers",
      cleanupDisableThinking: true,
      useDictationAgent: false,
      preferredLanguage: "en",
    },
    mockModules: {
      "/stores/settingsStore": `
        export const getSettings = () => globalThis.__classifiedCleanupFailureSettings;
        export const getEffectiveCleanupModel = () => "gemini-3-flash-preview";
        export const selectResolvedLLMConfig = () => ({
          mode: "providers",
          provider: "gemini",
          model: "gemini-3-flash-preview"
        });
        export const useSettingsStore = {
          subscribe: () => () => {},
          getState: () => ({ customPrompts: {}, cleanupInstructions: "" }),
        };
      `,
      "/dictationAgentInference": `
        export const resolveDictationAgentInference = () => ({
          reachable: false, model: "", displayProvider: "none", config: {}
        });
        export const resolveDictationAgentVisionInference = () => ({
          active: false, model: "", config: {}
        });
      `,
      "/config/prompts": `
        export const resolvePrompt = () => "cleanup prompt";
        export const appendScreenContextSuffix = (prompt) => prompt;
        export const getCleanupInstructions = () => "";
        export const wrapCleanupTranscript = (text) => text;
        export const getCleanupSystemPrompt = () => "cleanup prompt";
      `,
    },
  });

  const failure = Object.assign(new Error("OpenAI rejected your API key."), {
    code: "PROVIDER_AUTH_FAILED",
    messageKey: "providerErrors.authFailed",
    messageParams: { provider: "OpenAI" },
    settingsTarget: "llms",
    surface: "llm",
    technicalDetails: { provider: "OpenAI", status: 401 },
  });
  const manager = createManager({
    voiceAgentRequested: false,
    pendingCleanupFailure: null,
    pendingAssistantConversation: null,
    pendingSelectionEdit: null,
    isReasoningAvailable: async () => true,
    processWithReasoningModel: async () => {
      throw failure;
    },
  });

  const text = await manager.processTranscriptionCore("raw dictation", "local");

  assert.equal(text, "raw dictation");
  assert.deepEqual(manager._takePendingResultExtras(), {
    cleanupFailure: {
      message: failure.message,
      messageKey: failure.messageKey,
      messageParams: failure.messageParams,
      surface: failure.surface,
      settingsTarget: failure.settingsTarget,
      technicalDetails: failure.technicalDetails,
    },
  });
});

test("safePaste reports not pasted when the preload reports that no text was pasted", async (t) => {
  const { createManager, window } = await loadAudioManager(t, {
    cachePrefix: "only-whispers-audio-cleanup-paste-outcome-",
    settingsKey: "__audioCleanupPasteOutcomeSettings",
  });
  const manager = createManager({
    onError: () => assert.fail("a resolved no-op is not a paste error"),
  });
  window.electronAPI.pasteText = async () => ({ success: true, pasted: false });

  assert.deepEqual(await manager.safePaste("onboarding transcript"), {
    pasted: false,
  });
});

test("safePaste reports pasted only when the preload reports a completed paste", async (t) => {
  const { createManager, window } = await loadAudioManager(t, {
    cachePrefix: "only-whispers-audio-cleanup-paste-success-",
    settingsKey: "__audioCleanupPasteSuccessSettings",
  });
  const manager = createManager({
    onError: () => assert.fail("a completed paste must not report an error"),
  });
  window.electronAPI.pasteText = async () => ({ success: true, pasted: true });

  assert.deepEqual(await manager.safePaste("completed transcript"), {
    pasted: true,
  });
});

// The hook tells a paste held back for still-held modifiers apart from an
// ordinary clipboard-only fallback by this reason, so it must survive safePaste.
test("safePaste passes through why a paste was held back", async (t) => {
  const { createManager, window } = await loadAudioManager(t, {
    cachePrefix: "only-whispers-audio-cleanup-paste-held-",
    settingsKey: "__audioCleanupPasteHeldSettings",
  });
  const manager = createManager({
    onError: () => assert.fail("a held-back paste is not a paste error"),
  });
  window.electronAPI.pasteText = async () => ({
    success: true,
    pasted: false,
    reason: "modifiers-held",
  });

  assert.deepEqual(await manager.safePaste("held transcript"), {
    pasted: false,
    reason: "modifiers-held",
  });
});
