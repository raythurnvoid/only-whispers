const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");
async function mount(t) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__pasteRecoveryManager;
  });
  const toasts = [], hidden = [];
  const noopDispose = () => () => {};
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onStartDictation: noopDispose,
        onStopDictation: noopDispose,
        hideDictationPreview: async () => hidden.push(true),
        completeDictationPreview: async () => {},
        dictationLifecycleStateChanged: () => {},
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-paste-recovery-hook-",
    mockModules: {
      "/utils/logger": "export default { debug() {}, info() {}, warn() {}, error() {} };",
      "/utils/visualFrame": "export async function waitForVisualFrames() {}",
      "/helpers/audioManager": `export default class FakeAudioManager {
      constructor() { this.voiceAgentRequested=false; this.sttConfig={success:true}; this.streamingFinalText="raw words"; this.starts=0; this.saves=0; globalThis.__pasteRecoveryManager=this; }
      setCallbacks(callbacks) { this.callbacks=callbacks; }
      getState() { return { isRecording:false, isProcessing:false }; }
      shouldUseStreaming() { return false; }
      async beginCleanupMode() { return "none"; }
      isSttConfigStale() { return false; }
      setVoiceAgentRequested(value) { this.voiceAgentRequested=value; }
      setAssistantSelectionContext() {}
      async startRecording() { this.starts+=1; return true; }
      async safePaste(text) { this.callbacks.onError({title:"Paste Error",code:"ACCESSIBILITY_PERMISSION_REQUIRED",clipboardCopied:true,transcript:text}); return { pasted:false }; }
      async saveTranscription() { this.saves+=1; return true; }
      cleanup() {}
    }`,
    },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
  await i18n.changeLanguage("en");
  useSettingsStore.setState({
    autoPasteEnabled: false,
    keepTranscriptionInClipboard: false,
    snippets: [],
    useLocalWhisper: true,
    pauseMediaOnDictation: false,
  });
  const toast = (value) => toasts.push(value);
  function Harness() {
    useAudioRecording(toast);
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  const manager = globalThis.__pasteRecoveryManager;
  return {
    toasts,
    hidden,
    manager,
    settings: useSettingsStore,
    error: async (error) => React.act(async () => manager.callbacks.onError(error)),
  };
}

test("paste errors keep the platform guidance in the log", async (t) => {
  const h = await mount(t);
  const guidance = "Please install xdotool or paste manually with Ctrl+V.";
  await h.error({ title: "Paste Error", code: "PASTE_FAILED", description: guidance });
  const toast = h.toasts.at(-1);
  assert.equal(toast.title, "Couldn't paste automatically");
  assert.equal(toast.variant, "destructive");
  assert.equal(toast.actions, undefined);
  assert.equal(toast.description, guidance);
  await h.error({ title: "Other error", description: "details" });
  assert.equal(h.hidden.length, 1);
});

test("completed batch and streaming dictations are saved when automatic paste is denied", async (t) => {
  const h = await mount(t);
  h.settings.setState({ autoPasteEnabled: true });
  for (const source of ["local", "streaming"]) {
    await React.act(async () =>
      h.manager.callbacks.onTranscriptionComplete({
        success: true,
        text: "final result",
        rawText: "raw input",
        source,
      })
    );
    assert.equal(h.toasts.at(-1).title, "Allow automatic pasting");
  }
  assert.equal(h.manager.saves, 2);
});
