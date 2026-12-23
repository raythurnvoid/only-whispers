const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

const FAKE_AUDIO_MANAGER_SOURCE = `
export default class FakeAudioManager {
  constructor() {
    this.voiceAgentRequested = false;
    this.sttConfig = {};
    globalThis.__forceStopAudioManager = this;
  }
  getState() {
    return {};
  }
  setCallbacks(callbacks) {
    this.callbacks = callbacks;
  }
  setVoiceAgentRequested() {}
  setAssistantSelectionContext() {}
  startRecording() {
    globalThis.__forceStopStarts += 1;
    return Promise.resolve(true);
  }
  complete(result) {
    return this.callbacks.onTranscriptionComplete(result);
  }
  async safePaste(text, options) {
    globalThis.__forceStopPastes.push({ text, options });
    return globalThis.__forceStopPasteOutcome;
  }
  markCleanupNoticeShown(failure) {
    globalThis.__forceStopShownNotices.push(failure);
  }
  saveTranscription() {
    return Promise.resolve(true);
  }
  shouldUseStreaming() {
    return false;
  }
  async beginCleanupMode() {
    return "none";
  }
  beginFieldContextCapture() {}
  getRecordingAudioLevel() {
    return 0;
  }
  isSttConfigStale() {
    return false;
  }
  cleanup() {}
}
`;

const SETTINGS_STORE_SOURCE = `
export const getSettings = () => globalThis.__forceStopSettings;
`;

const LOGGER_SOURCE = `
const noop = () => {};
export default {
  trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop,
  logReasoning: noop,
};
`;

const TRANSLATION_SOURCE = `
const translate = (key) => key;
export const useTranslation = () => ({ t: translate });
`;

const NOOP = () => {};

async function mountHarness(
  t,
  {
    settings,
    writeClipboard,
    pasteOutcome = { pasted: true },
    replaceOutcome = { success: true },
  } = {}
) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });

  const clipboardWrites = [];
  const replacements = [];
  const lifecycle = [];
  const toasts = [];
  let previewHides = 0;
  let forceStopListener = null;
  const noopDispose = () => () => {};

  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onStartDictation: noopDispose,
        onPrepareDictation: noopDispose,
        onCancelDictationPreparation: noopDispose,
        onStopDictation: noopDispose,
        onDictationForceStopped: (callback) => {
          forceStopListener = callback;
          return () => {};
        },
        dictationLifecycleStateChanged: (state) => lifecycle.push(state),
        completeDictationPreview: NOOP,
        hideDictationPreview: () => {
          previewHides += 1;
        },
        setScreenContextEnabled: NOOP,
        async writeClipboard(text) {
          clipboardWrites.push(text);
          return writeClipboard ? writeClipboard(text) : { success: true };
        },
        async replaceSelectedText(sessionId, text, options) {
          replacements.push({ sessionId, text, options });
          return replaceOutcome;
        },
      },
    },
  });
  const container = installHookDom(t);

  globalThis.__forceStopSettings = {
    autoPasteEnabled: true,
    keepTranscriptionInClipboard: false,
    showTranscriptionPreview: false,
    snippets: [],
    useLocalWhisper: false,
    pauseMediaOnDictation: false,
    voiceAgentScreenContext: false,
    ...settings,
  };
  globalThis.__forceStopPastes = [];
  globalThis.__forceStopPasteOutcome = pasteOutcome;
  globalThis.__forceStopStarts = 0;
  globalThis.__forceStopShownNotices = [];

  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-audio-recording-force-stop-",
    noExternal: ["react-i18next"],
    mockModules: {
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
      "/stores/settingsStore": SETTINGS_STORE_SOURCE,
      "/utils/logger": LOGGER_SOURCE,
      "react-i18next": TRANSLATION_SOURCE,
    },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");
  const { useCleanupFailureStore } = await vite.ssrLoadModule("/stores/cleanupFailureStore.ts");
  useCleanupFailureStore.setState({ pending: 0, lastFailure: null });

  const api = {};
  // Stable like the app's ToastProvider callback: a new identity per render
  // would re-run the hook's mount effect on every state change.
  const pushToast = (entry) => toasts.push(entry);
  function Harness() {
    Object.assign(api, useAudioRecording(pushToast));
    return null;
  }

  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Harness));
  });

  return {
    api,
    clipboardWrites,
    lifecycle,
    pastes: globalThis.__forceStopPastes,
    replacements,
    toasts,
    previewHides: () => previewHides,
    recordingStarts: () => globalThis.__forceStopStarts,
    cleanupReports: () => useCleanupFailureStore.getState().pending,
    shownNotices: () => globalThis.__forceStopShownNotices,
    setRecording: async (isRecording) => {
      await React.act(async () =>
        globalThis.__forceStopAudioManager.callbacks.onStateChange({
          isRecording,
          isProcessing: false,
          isStreaming: false,
        })
      );
    },
    forceStop: async (reason) => {
      assert.ok(forceStopListener, "the hook must subscribe to dictation-force-stopped");
      await React.act(async () => forceStopListener({ reason }));
    },
    startRecording: async () => {
      await React.act(async () => api.startRecording());
    },
    // `detach` returns while the paste is still in flight, for tests that
    // observe the hook mid-paste.
    complete: async (result, { detach = false } = {}) => {
      await React.act(async () => {
        const completion = globalThis.__forceStopAudioManager.complete({
          success: true,
          text: "held too long",
          rawText: "held too long",
          clientTranscriptionId: "force-stop",
          source: "openai",
          ...result,
        });
        if (!detach) await completion;
      });
    },
    flush: async () => {
      await React.act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
  };
}

const errorToasts = (harness) =>
  harness.toasts.filter((entry) => entry.variant === "destructive");

// The whole point of the fix: the trigger keys are still down, so the paste
// shortcut must not be injected, and the transcript must stay recoverable.
for (const reason of ["timeout", "reset"]) {
  test(`a push force-stopped by "${reason}" keeps the transcript instead of pasting it`, async (t) => {
    const harness = await mountHarness(t);

    await harness.forceStop(reason);
    await harness.complete();

    assert.deepEqual(harness.pastes, [], "nothing may be injected into held keys");
    assert.deepEqual(harness.clipboardWrites, ["held too long"]);
    const [toast] = errorToasts(harness);
    assert.equal(toast.actions, undefined);
    assert.equal(toast.description, "hooks.audioRecording.pushForceStopped.description");
  });
}

// Held modifiers block the paste (#2113). Keep the text on the clipboard.
test("a paste held back for still-held modifiers keeps the transcript", async (t) => {
  const harness = await mountHarness(t, {
    pasteOutcome: { pasted: false, reason: "modifiers-held" },
  });

  await harness.complete();

  assert.equal(harness.pastes.length, 1, "the paste was attempted, then held back");
  assert.deepEqual(harness.clipboardWrites, ["held too long"]);
  const [toast] = errorToasts(harness);
  assert.equal(toast.actions, undefined);
  assert.equal(toast.title, "hooks.audioRecording.modifiersHeld.title");
  assert.equal(toast.description, "hooks.audioRecording.modifiersHeld.description");
});

// No Wayland clipboard written on wlroots, Hyprland or niri (#2621): Wayland apps
// cannot read the clipboard copy. Keep the reason in the log.
for (const [reason, descriptionKey] of [
  ["wl-copy-missing", "wlCopyMissing"],
  ["wl-copy-failed", "wlCopyFailed"],
]) {
  test(`a paste held back for ${reason} keeps the transcript and logs the reason`, async (t) => {
    const harness = await mountHarness(t, { pasteOutcome: { pasted: false, reason } });

    await harness.complete();

    const [toast] = errorToasts(harness);
    assert.deepEqual(harness.clipboardWrites, ["held too long"]);
    assert.equal(toast.title, "hooks.audioRecording.waylandClipboard.title");
    assert.equal(toast.description, `hooks.audioRecording.waylandClipboard.${descriptionKey}`);
    assert.equal(harness.pastes.length, 1);
  });
}

// A macOS clipboard-only fallback (accessibility skipped) is also "not pasted",
// but it is expected and carries no reason, so it must stay silent.
test("a clipboard-only fallback without a reason raises no error", async (t) => {
  const harness = await mountHarness(t, { pasteOutcome: { pasted: false } });

  await harness.complete();

  assert.deepEqual(harness.clipboardWrites, []);
  assert.deepEqual(errorToasts(harness), []);
});

// A selection edit is blocked by held keys at two points (revalidation and
// the paste itself); both arrive as `modifiers_held`, which must not read as a
// permissions problem, and the edit must be kept like any held-back paste.
test("a selection edit held back for still-held modifiers keeps the edit and says why", async (t) => {
  const harness = await mountHarness(t, {
    replaceOutcome: { success: false, code: "modifiers_held" },
  });

  await harness.complete({ selectionEdit: { sessionId: "selection-1" } });

  assert.equal(harness.replacements.length, 1);
  assert.deepEqual(harness.pastes, [], "the edit is not pasted blindly");
  assert.deepEqual(harness.clipboardWrites, ["held too long"]);
  const [toast] = errorToasts(harness);
  assert.equal(toast.title, "hooks.audioRecording.selectionEditing.notAppliedTitle");
  assert.equal(toast.description, "hooks.audioRecording.selectionEditing.modifiersHeld");
});

test("a held-back selection edit whose clipboard write fails is not described as a success", async (t) => {
  const harness = await mountHarness(t, {
    writeClipboard: () => ({ success: false }),
    replaceOutcome: { success: false, code: "modifiers_held" },
  });

  await harness.complete({ selectionEdit: { sessionId: "selection-1" } });

  const [toast] = errorToasts(harness);
  assert.equal(
    toast.description,
    "hooks.audioRecording.selectionEditing.modifiersHeldClipboardFailed"
  );
});

function deferredPaste() {
  let settle;
  const outcome = new Promise((resolve) => {
    settle = resolve;
  });
  return { outcome, settle: (value) => React.act(async () => settle(value)) };
}

// The audio manager settles processing before the paste starts, so the pill
// would sit idle while the modifier wait runs (up to 1.5 s): the hook keeps the
// pill processing until the paste attempt settles. It must not report that to
// main, which drops dictation hotkeys while processing — the user could not
// start the next dictation during every paste.
test("the pill stays processing during a paste without holding back hotkeys", async (t) => {
  const paste = deferredPaste();
  const harness = await mountHarness(t, { pasteOutcome: paste.outcome });

  await harness.complete(undefined, { detach: true });
  assert.equal(harness.api.isProcessing, true);
  assert.ok(!harness.lifecycle.includes("processing"), "main keeps accepting hotkeys");

  await paste.settle({ pasted: true });
  await harness.flush();
  assert.equal(harness.api.isProcessing, false);
});

// A new recording can start while the previous paste waits for Ctrl to be released.
// Keep the old text on the clipboard and leave the new preview alone.
test("a paste held back after the next recording started keeps the transcript quietly", async (t) => {
  const paste = deferredPaste();
  const harness = await mountHarness(t, { pasteOutcome: paste.outcome });
  await harness.complete(undefined, { detach: true });

  await harness.startRecording();
  await harness.setRecording(true);
  assert.equal(harness.recordingStarts(), 1);
  assert.equal(harness.api.isProcessing, false, "the new recording owns the pill");
  const hidesBefore = harness.previewHides();

  await paste.settle({ pasted: false, reason: "modifiers-held" });
  await harness.flush();

  assert.deepEqual(harness.clipboardWrites, ["held too long"]);
  assert.deepEqual(errorToasts(harness), []);
  assert.equal(harness.previewHides(), hidesBefore, "the live preview is left alone");
  assert.equal(harness.lifecycle.at(-1), "recording");
});

test("the pill works through a slow paste check, and a new recording takes it over", async (t) => {
  const paste = deferredPaste();
  const harness = await mountHarness(t, { pasteOutcome: paste.outcome });
  await harness.complete(undefined, { detach: true });
  assert.equal(harness.api.isProcessing, true, "the pill shows work while the check waits");

  await harness.startRecording();
  await harness.setRecording(true);
  assert.equal(harness.api.isProcessing, false, "the new recording owns the pill");
  await paste.settle({ pasted: false, reason: "no-text-field" });
  await harness.flush();

  assert.deepEqual(harness.clipboardWrites, ["held too long"]);
  assert.deepEqual(errorToasts(harness), []);
  assert.equal(harness.lifecycle.at(-1), "recording");
});

test("a paste held back behind the next recording reports no cleanup failure", async (t) => {
  const paste = deferredPaste();
  const harness = await mountHarness(t, { pasteOutcome: paste.outcome });
  const cleanupFailure = {
    message: "AI cleanup is on, but no cleanup model is set up.",
    messageKey: "hooks.audioRecording.cleanupUnconfigured",
    settingsTarget: "llms",
    setupKey: "unconfigured",
  };
  await harness.complete({ cleanupFailure }, { detach: true });

  await harness.startRecording();
  await harness.setRecording(true);
  await paste.settle({ pasted: false, reason: "modifiers-held" });
  await harness.flush();

  assert.equal(harness.cleanupReports(), 0, "the new recording owns the window");
  assert.deepEqual(harness.shownNotices(), [], "the warning stays unspent");
});

test("an ordinary dictation still pastes", async (t) => {
  const harness = await mountHarness(t);

  await harness.complete();

  assert.equal(harness.pastes.length, 1);
  assert.deepEqual(harness.clipboardWrites, []);
  assert.deepEqual(errorToasts(harness), []);
});

// With auto-paste off nothing was going to be injected, so there is no loss to
// report — and overriding keepTranscriptionInClipboard would clobber a clipboard
// the user asked to leave alone.
test("a force stop is inert when auto-paste is disabled", async (t) => {
  const harness = await mountHarness(t, { settings: { autoPasteEnabled: false } });

  await harness.forceStop("timeout");
  await harness.complete();

  assert.deepEqual(harness.pastes, []);
  assert.deepEqual(harness.clipboardWrites, [], "keepTranscriptionInClipboard is off");
  assert.deepEqual(errorToasts(harness), [], "no paste was lost, so no error");
});

// The latch is per-recording. If it survived, every later dictation in the
// session would stop pasting and dump onto the clipboard instead.
test("the latch does not leak into the next dictation", async (t) => {
  const harness = await mountHarness(t);

  await harness.forceStop("timeout");
  await harness.complete();
  assert.deepEqual(harness.pastes, [], "the force-stopped one is held back");

  await harness.startRecording();
  await harness.complete();

  assert.equal(harness.pastes.length, 1, "the next dictation pastes normally");
  assert.equal(errorToasts(harness).length, 1);
});

// Only reasons that leave the keys down may suppress a paste. A stop the
// renderer asked for itself must not be swept in.
test("a reason that is not a forced key-down stop does not latch", async (t) => {
  const harness = await mountHarness(t);

  await harness.forceStop("manual");
  await harness.complete();

  assert.equal(harness.pastes.length, 1, "a manual stop still pastes");
  assert.deepEqual(harness.clipboardWrites, []);
  assert.deepEqual(errorToasts(harness), []);
});

// The log must not claim that a failed clipboard write succeeded.
for (const [label, writeClipboard] of [
  ["reports failure", async () => ({ success: false })],
  [
    "throws",
    async () => {
      throw new Error("clipboard unavailable");
    },
  ],
]) {
  test(`a clipboard write that ${label} is not described as a success`, async (t) => {
    const harness = await mountHarness(t, { writeClipboard });

    await harness.forceStop("timeout");
    await harness.complete();

    assert.deepEqual(harness.pastes, [], "still nothing injected into held keys");
    const [toast] = errorToasts(harness);
    assert.equal(
      toast.description,
      "hooks.audioRecording.pushForceStopped.descriptionClipboardFailed"
    );
  });

  test(`a held-back paste whose clipboard write ${label} is not described as a success`, async (t) => {
    const harness = await mountHarness(t, {
      writeClipboard,
      pasteOutcome: { pasted: false, reason: "modifiers-held" },
    });

    await harness.complete();

    const [toast] = errorToasts(harness);
    assert.equal(
      toast.description,
      "hooks.audioRecording.modifiersHeld.descriptionClipboardFailed"
    );
  });
}
