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
    globalThis.__clipboardPersistenceAudioManager = this;
  }
  getState() {
    return {};
  }
  setCallbacks(callbacks) {
    this.callbacks = callbacks;
  }
  complete(result) {
    return this.callbacks.onTranscriptionComplete(result);
  }
  saveTranscription(...args) {
    return globalThis.__saveClipboardPersistenceTranscription(...args);
  }
  safePaste(...args) {
    return globalThis.__clipboardPersistencePaste(...args);
  }
  shouldUseStreaming() {
    return false;
  }
  async beginCleanupMode() {
    return "none";
  }
  cleanup() {}
}
`;

const SETTINGS_STORE_SOURCE = `
export const getSettings = () => globalThis.__clipboardPersistenceSettings;
`;

const LOGGER_SOURCE = `
const record = (level, message, meta, scope) => {
  globalThis.__clipboardPersistenceLogs.push({ level, message, meta, scope });
};
export default {
  trace: (message, meta, scope) => record("trace", message, meta, scope),
  debug: (message, meta, scope) => record("debug", message, meta, scope),
  info: (message, meta, scope) => record("info", message, meta, scope),
  warn: (message, meta, scope) => record("warn", message, meta, scope),
  error: (message, meta, scope) => record("error", message, meta, scope),
  fatal: (message, meta, scope) => record("fatal", message, meta, scope),
  logReasoning: (message, meta) => record("debug", message, meta, "reasoning"),
};
`;

const TRANSLATION_SOURCE = `
const translate = (key) => key;
export const useTranslation = () => ({ t: translate });
`;

const NOOP = () => {};

async function mountCompletionHarness(
  t,
  {
    settings,
    writeClipboard = async () => ({ success: true }),
    replaceSelectedText = async () => ({ success: true }),
    saveTranscription = async () => true,
    safePaste = async () => ({ pasted: true }),
    transcriptions = [],
  }
) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });

  const navigatorWrites = [];
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: {
      clipboard: {
        async writeText(text) {
          navigatorWrites.push(text);
          throw new Error("renderer clipboard should not be used");
        },
      },
    },
    configurable: true,
    writable: true,
  });
  t.after(() => {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete globalThis.navigator;
  });

  const bridgeWrites = [];
  const saves = [];
  const pastes = [];
  let pasteLastListener = null;
  const noopDispose = () => () => {};
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onPasteLastTranscript: (callback) => {
          pasteLastListener = callback;
          return NOOP;
        },
        getTranscriptions: async () => transcriptions,
        onStartDictation: noopDispose,
        onPrepareDictation: noopDispose,
        onCancelDictationPreparation: noopDispose,
        onStopDictation: noopDispose,
        dictationLifecycleStateChanged: NOOP,
        completeDictationPreview: NOOP,
        hideDictationPreview: NOOP,
        setScreenContextEnabled: NOOP,
        async writeClipboard(text) {
          bridgeWrites.push(text);
          return writeClipboard(text);
        },
        replaceSelectedText,
      },
    },
  });
  const container = installHookDom(t);

  globalThis.__clipboardPersistenceSettings = {
    autoPasteEnabled: false,
    keepTranscriptionInClipboard: true,
    showTranscriptionPreview: false,
    snippets: [],
    useLocalWhisper: false,
    pauseMediaOnDictation: false,
    voiceAgentScreenContext: false,
    ...settings,
  };
  globalThis.__clipboardPersistenceLogs = [];
  globalThis.__saveClipboardPersistenceTranscription = async (...args) => {
    saves.push(args);
    return saveTranscription(...args);
  };
  globalThis.__clipboardPersistencePaste = async (...args) => {
    pastes.push(args);
    return safePaste(...args);
  };

  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-audio-recording-clipboard-persistence-",
    noExternal: ["react-i18next"],
    mockModules: {
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
      "/stores/settingsStore": SETTINGS_STORE_SOURCE,
      "/utils/logger": LOGGER_SOURCE,
      "react-i18next": TRANSLATION_SOURCE,
    },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");

  function Harness() {
    useAudioRecording(NOOP);
    return null;
  }

  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Harness));
  });

  return {
    bridgeWrites,
    complete: async (result) => {
      await React.act(async () => {
        await globalThis.__clipboardPersistenceAudioManager.complete(result);
      });
    },
    logs: globalThis.__clipboardPersistenceLogs,
    navigatorWrites,
    pasteLast: async () => {
      await React.act(async () => {
        await pasteLastListener();
      });
    },
    pastes,
    saves,
  };
}

test("clipboard-only rejection cannot cancel non-preview transcription persistence", async (t) => {
  const harness = await mountCompletionHarness(t, {
    writeClipboard: async () => {
      throw new Error("main-process clipboard rejected");
    },
  });

  await harness.complete({
    success: true,
    text: "Final non-preview text",
    rawText: "Raw non-preview text",
    clientTranscriptionId: "client-non-preview",
    source: "openai",
  });

  assert.deepEqual(harness.saves, [
    [
      "Final non-preview text",
      "Raw non-preview text",
      { clientTranscriptionId: "client-non-preview" },
    ],
  ]);
  assert.ok(
    harness.logs.some(
      ({ level, message, meta, scope }) =>
        level === "warn" &&
        message === "Failed to keep transcription in clipboard" &&
        meta.delivery === "clipboard-only" &&
        scope === "clipboard"
    )
  );
  assert.deepEqual(harness.navigatorWrites, []);
});

test("clipboard-only unsuccessful bridge response is logged without cancelling persistence", async (t) => {
  const harness = await mountCompletionHarness(t, {
    writeClipboard: async () => ({ success: false }),
  });

  await harness.complete({
    success: true,
    text: "Text with an unsuccessful clipboard response",
    rawText: "Raw text with an unsuccessful clipboard response",
    clientTranscriptionId: "client-clipboard-unsuccessful",
    source: "openai",
  });

  assert.deepEqual(harness.saves, [
    [
      "Text with an unsuccessful clipboard response",
      "Raw text with an unsuccessful clipboard response",
      { clientTranscriptionId: "client-clipboard-unsuccessful" },
    ],
  ]);
  assert.ok(
    harness.logs.some(
      ({ level, message, meta, scope }) =>
        level === "warn" &&
        message === "Failed to keep transcription in clipboard" &&
        meta.delivery === "clipboard-only" &&
        scope === "clipboard"
    )
  );
  assert.deepEqual(harness.navigatorWrites, []);
});

test("clipboard-only delivery uses the main-process bridge for a streaming-capable result", async (t) => {
  const harness = await mountCompletionHarness(t, {
    settings: { showTranscriptionPreview: true },
  });

  await harness.complete({
    success: true,
    text: "Final streaming text",
    rawText: "Raw streaming text",
    clientTranscriptionId: "client-streaming",
    source: "deepgram-streaming",
  });

  assert.deepEqual(harness.bridgeWrites, ["Final streaming text"]);
  assert.deepEqual(harness.saves, [
    ["Final streaming text", "Raw streaming text", { clientTranscriptionId: "client-streaming" }],
  ]);
  assert.deepEqual(harness.navigatorWrites, []);
});

test("failed selection-edit clipboard rejection cannot cancel persistence", async (t) => {
  const harness = await mountCompletionHarness(t, {
    settings: { autoPasteEnabled: true },
    replaceSelectedText: async () => ({ success: false, code: "paste_failed" }),
    writeClipboard: async () => {
      throw new Error("main-process clipboard rejected");
    },
  });

  await harness.complete({
    success: true,
    text: "Edited selection text",
    rawText: "Raw selection instruction",
    clientTranscriptionId: "client-selection",
    source: "openai",
    selectionEdit: { sessionId: "selection-session" },
  });

  assert.deepEqual(harness.bridgeWrites, ["Edited selection text"]);
  assert.deepEqual(harness.saves, [
    [
      "Edited selection text",
      "Raw selection instruction",
      { clientTranscriptionId: "client-selection" },
    ],
  ]);
  assert.ok(
    harness.logs.some(
      ({ level, message, meta, scope }) =>
        level === "warn" &&
        message === "Failed to keep transcription in clipboard" &&
        meta.delivery === "selection-edit-fallback" &&
        scope === "clipboard"
    )
  );
  assert.deepEqual(harness.navigatorWrites, []);
});

test("a false persistence result is logged instead of silently ignored", async (t) => {
  const harness = await mountCompletionHarness(t, {
    saveTranscription: async () => false,
  });

  await harness.complete({
    success: true,
    text: "Text with a storage failure",
    rawText: "Raw text with a storage failure",
    clientTranscriptionId: "client-storage-failure",
    source: "openai",
  });

  assert.equal(harness.saves.length, 1);
  assert.ok(
    harness.logs.some(
      ({ level, message, scope }) =>
        level === "error" && message === "Failed to persist transcription" && scope === "audio"
    )
  );
  assert.deepEqual(harness.navigatorWrites, []);
});

test("the occurrence timestamp rides along on the persistence call", async (t) => {
  // Persistence moved ahead of the paste so history survives a failed
  // clipboard delivery (#1979). The occurrence timestamp has to travel with it:
  // the saved row is dated from it, and losing it here would date the row at
  // the write time instead of the moment the recording started.
  const harness = await mountCompletionHarness(t, {});

  await harness.complete({
    success: true,
    text: "Final text",
    rawText: "Raw text",
    clientTranscriptionId: "client-analytics",
    analyticsOccurredAt: "2026-09-04T09:00:00.000Z",
    source: "openai",
  });

  assert.deepEqual(harness.saves, [
    [
      "Final text",
      "Raw text",
      {
        clientTranscriptionId: "client-analytics",
        analyticsOccurredAt: "2026-09-04T09:00:00.000Z",
      },
    ],
  ]);
});

test("a dictation with no text field to paste into goes to the clipboard", async (t) => {
  const harness = await mountCompletionHarness(t, {
    settings: {
      autoPasteEnabled: true,
      keepTranscriptionInClipboard: false,
    },
    safePaste: async () => ({ pasted: false, reason: "no-text-field" }),
  });

  await harness.complete({
    success: true,
    text: "Text with nowhere to go",
    rawText: "Raw text with nowhere to go",
    clientTranscriptionId: "client-no-text-field",
    source: "openai",
  });

  assert.equal(harness.pastes.length, 1);
  assert.deepEqual(harness.bridgeWrites, ["Text with nowhere to go"]);
});

test("the paste-last hotkey pastes the newest completed transcript", async (t) => {
  const harness = await mountCompletionHarness(t, {
    settings: { keepTranscriptionInClipboard: false },
    transcriptions: [
      { status: "failed", text: "" },
      { status: "completed", text: "Newest finished text" },
      { status: "completed", text: "Older text" },
    ],
  });

  await harness.pasteLast();

  // History does not say whether cleanup ran, so only the spacing is fitted.
  assert.deepEqual(harness.pastes, [
    ["Newest finished text", { restoreClipboard: true, fitToField: true, raw: false }],
  ]);
});

test("the paste-last hotkey does nothing without a finished transcript", async (t) => {
  const harness = await mountCompletionHarness(t, {
    transcriptions: [{ status: "failed", text: "" }],
  });

  await harness.pasteLast();

  assert.deepEqual(harness.pastes, []);
});

test("a dictation's paste fits the field; raw text also gets case and period fixed", async (t) => {
  const harness = await mountCompletionHarness(t, {
    settings: { autoPasteEnabled: true, keepTranscriptionInClipboard: false },
  });
  for (const [cleanupApplied, raw] of [
    [true, false],
    [undefined, true],
  ]) {
    await harness.complete({
      success: true,
      text: "Final version.",
      rawText: "final version",
      clientTranscriptionId: `client-fit-${raw}`,
      source: "openai",
      cleanupApplied,
    });
    const [, options] = harness.pastes.at(-1);
    assert.equal(options.fitToField, true);
    assert.equal(options.raw, raw);
  }
});
