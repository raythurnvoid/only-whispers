const { contextBridge, ipcRenderer } = require("electron");

// BYOK API-key bridges, built once instead of hand-listed per key. Sandboxed
// preloads can't require local modules, so the {base, get, save} tuples are
// inlined here; keep them in sync with the BYOK_API_KEYS manifest in
// src/config/secretKeys.js (the main process derives its plumbing from that).
const BYOK_KEY_BRIDGES = [
  { base: "openai", get: "getOpenAIKey", save: "saveOpenAIKey" },
  { base: "groq", get: "getGroqKey", save: "saveGroqKey" },
  { base: "xai", get: "getXaiKey", save: "saveXaiKey" },
  { base: "mistral", get: "getMistralKey", save: "saveMistralKey" },
];
const secretKeyApi = {};
for (const k of BYOK_KEY_BRIDGES) {
  secretKeyApi[k.get] = () => ipcRenderer.invoke(`get-${k.base}-key`);
  secretKeyApi[k.save] = (key) => ipcRenderer.invoke(`save-${k.base}-key`, key);
}

// Respect the old opt-out before this window can request any transcription.
if (globalThis.localStorage?.getItem("mistralEnabled") === "false") {
  ipcRenderer.invoke("remove-disabled-mistral-key").then(
    () => localStorage.removeItem("mistralEnabled"),
    (error) => console.error("Could not remove disabled Mistral key", error)
  );
}

/**
 * Helper to register an IPC listener and return a cleanup function.
 * Ensures renderer code can easily remove listeners to avoid leaks.
 */
const registerListener = (channel, handlerFactory) => {
  return (callback) => {
    if (typeof callback !== "function") {
      return () => {};
    }

    const listener =
      typeof handlerFactory === "function"
        ? handlerFactory(callback)
        : (event, ...args) => callback(event, ...args);

    ipcRenderer.on(channel, listener);
    return () => {
      ipcRenderer.removeListener(channel, listener);
    };
  };
};

contextBridge.exposeInMainWorld("electronAPI", {
  setOnboardingWindowMode: (mode) => ipcRenderer.invoke("onboarding-set-window-mode", mode),
  setOnboardingActive: (active) => ipcRenderer.invoke("onboarding-set-active", active),
  getPermissionGuideState: () => ipcRenderer.invoke("permission-guide-state"),
  permissionGuideAction: (action) => ipcRenderer.send("permission-guide-action", action),
  startPermissionGuideDrag: (target) => ipcRenderer.send("permission-guide-drag", target),
  onPermissionGuideState: registerListener(
    "permission-guide-state-changed",
    (callback) => (_event, state) => callback(state)
  ),
  markMacAccessibilityFeaturesReady: () => ipcRenderer.send("mac-accessibility-features-ready"),
  testProviderConnection: (config) => ipcRenderer.invoke("test-provider-connection", config),
  pasteText: (text, options) => ipcRenderer.invoke("paste-text", text, options),
  captureSelectedText: (options) => ipcRenderer.invoke("capture-selected-text", options),
  replaceSelectedText: (sessionId, text, options) =>
    ipcRenderer.invoke("replace-selected-text", sessionId, text, options),
  pasteAtCapturedTarget: (sessionId, text, options) =>
    ipcRenderer.invoke("paste-at-captured-target", sessionId, text, options),
  hideWindow: () => ipcRenderer.invoke("hide-window"),
  showDictationPanel: () => ipcRenderer.invoke("show-dictation-panel"),
  openSettingsSection: (section) => ipcRenderer.invoke("open-settings-section", section),
  captureDictationTarget: () => ipcRenderer.invoke("capture-dictation-target"),
  captureDictationAppCategory: () => ipcRenderer.invoke("capture-dictation-app-category"),
  onToggleDictation: registerListener(
    "toggle-dictation",
    (callback) => (_event, plugin) => callback(plugin)
  ),
  onToggleVoiceAgent: registerListener("toggle-voice-agent", (callback) => () => callback()),
  onPasteLastTranscript: registerListener("paste-last-transcript", (callback) => () => callback()),
  onOpenAssistantPanel: registerListener("open-assistant-panel", (callback) => () => callback()),
  onStartDictation: registerListener(
    "start-dictation",
    (callback) => (_event, plugin) => callback(plugin)
  ),
  onStopDictation: registerListener("stop-dictation", (callback) => () => callback()),
  onPrepareDictation: registerListener(
    "prepare-dictation",
    (callback) => (_event, options) => callback(options)
  ),
  onCancelDictationPreparation: registerListener(
    "cancel-dictation-preparation",
    (callback) => () => callback()
  ),
  onCancelDictation: registerListener("cancel-dictation", (callback) => () => callback()),
  onDictationForceStopped: registerListener(
    "dictation-force-stopped",
    (callback) => (_event, payload) => callback(payload)
  ),
  onDictationPushLocked: registerListener(
    "dictation-push-locked",
    (callback) => (_event, locked) => callback(locked)
  ),
  dictationLifecycleStateChanged: (state, inputKind) =>
    ipcRenderer.send("dictation-lifecycle-state-changed", state, inputKind),
  dictationAudioLevelChanged: (level) => ipcRenderer.send("dictation-audio-level-changed", level),
  toggleAgentPanelDictation: () => ipcRenderer.invoke("toggle-agent-panel-dictation"),
  cancelAgentPanelDictation: () => ipcRenderer.invoke("cancel-agent-panel-dictation"),
  getAgentDictationPillState: () => ipcRenderer.invoke("get-agent-dictation-pill-state"),
  resizeAgentDictationPillToContent: (surfaceHeight) =>
    ipcRenderer.invoke("resize-agent-dictation-pill-to-content", surfaceHeight),
  setAgentDictationPillInteractivity: (interactive) =>
    ipcRenderer.invoke("set-agent-dictation-pill-interactivity", interactive),
  onAgentDictationPillStateChanged: registerListener(
    "agent-dictation-pill-state-changed",
    (callback) => (_event, state) => callback(state)
  ),
  onAgentDictationPillAudioLevelChanged: registerListener(
    "agent-dictation-pill-audio-level-changed",
    (callback) => (_event, level) => callback(level)
  ),

  // Database functions
  saveTranscription: (text, rawText, options) =>
    ipcRenderer.invoke("db-save-transcription", text, rawText, options),
  syncRecordingSpools: (change) => ipcRenderer.invoke("db-sync-recording-spools", change),
  removeEmptyRecording: (id, rev) => ipcRenderer.invoke("db-remove-empty-recording", id, rev),
  getTranscriptions: (limit, options) =>
    ipcRenderer.invoke("db-get-transcriptions", limit, options),
  getTranscription: (id) => ipcRenderer.invoke("db-get-transcription", id),
  getTranscriptionSnapshot: (limit, includeDiscarded) =>
    ipcRenderer.invoke("db-transcription-snapshot", limit, includeDiscarded),
  clearTranscriptions: (revision) => ipcRenderer.invoke("db-clear-transcriptions", revision),
  deleteTranscription: (id, rev) => ipcRenderer.invoke("db-delete-transcription", id, rev),

  // Audio storage functions
  saveTranscriptionAudio: (id, audioBuffer, metadata) =>
    ipcRenderer.invoke("save-transcription-audio", id, audioBuffer, metadata),
  mergeAudioSegments: (segments) => ipcRenderer.invoke("merge-audio-segments", segments),
  showAudioInFolder: (id) => ipcRenderer.invoke("show-audio-in-folder", id),
  openTranscriptionAudio: (id) => ipcRenderer.invoke("open-transcription-audio", id),
  copyTranscriptionAudioPath: (id) => ipcRenderer.invoke("copy-transcription-audio-path", id),
  syncRetentionSettings: (settings) => ipcRenderer.send("retention-settings-changed", settings),
  retryTranscription: (id, settings) => ipcRenderer.invoke("retry-transcription", id, settings),
  updateTranscriptionText: (id, text, rev) =>
    ipcRenderer.invoke("update-transcription-text", id, text, rev),
  canReviewTranscriptions: () => ipcRenderer.invoke("can-review-transcriptions"),
  setTranscriptionReference: (id, text, rev) =>
    ipcRenderer.invoke("set-transcription-reference", id, text, rev),

  // Dictionary functions
  getDictionary: (legacy) => ipcRenderer.invoke("db-get-dictionary", legacy),
  applyDictionaryChanges: (changes) => ipcRenderer.invoke("db-apply-dictionary-changes", changes),
  onDictionaryUpdated: (callback) => {
    const listener = (_event, words) => callback?.(words);
    ipcRenderer.on("dictionary-updated", listener);
    return () => ipcRenderer.removeListener("dictionary-updated", listener);
  },
  getSnippets: () => ipcRenderer.invoke("db-get-snippets"),
  setSnippets: (snippets) => ipcRenderer.invoke("db-set-snippets", snippets),
  onSnippetsUpdated: (callback) => {
    const listener = (_event, snippets) => callback?.(snippets);
    ipcRenderer.on("snippets-updated", listener);
    return () => ipcRenderer.removeListener("snippets-updated", listener);
  },
  setAutoLearnEnabled: (enabled) => ipcRenderer.send("auto-learn-changed", enabled),
  onCorrectionsLearned: (callback) => {
    const listener = (_event, offer) => callback?.(offer);
    ipcRenderer.on("corrections-learned", listener);
    return () => ipcRenderer.removeListener("corrections-learned", listener);
  },
  undoLearnedCorrections: (words, pasteId) =>
    ipcRenderer.invoke("undo-learned-corrections", words, pasteId),
  dictionaryToastEnded: (pasteId, words, reason) =>
    ipcRenderer.send("dictionary-toast-ended", pasteId, words, reason),
  openDictionaryWord: (word) => ipcRenderer.invoke("open-dictionary-word", word),
  onShowDictionaryWord: registerListener("show-dictionary-word", (callback) => () => callback()),
  getPendingDictionaryWord: () => ipcRenderer.invoke("get-pending-dictionary-word"),

  exportDictionary: (words) => ipcRenderer.invoke("export-dictionary", words),

  importAudioFile: () => ipcRenderer.invoke("import-audio-file"),

  onTranscriptionAdded: (callback) => {
    const listener = (_event, transcription) => callback?.(transcription);
    ipcRenderer.on("transcription-added", listener);
    return () => ipcRenderer.removeListener("transcription-added", listener);
  },
  onTranscriptionDeleted: (callback) => {
    const listener = (_event, data) => callback?.(data);
    ipcRenderer.on("transcription-deleted", listener);
    return () => ipcRenderer.removeListener("transcription-deleted", listener);
  },
  onTranscriptionsCleared: (callback) => {
    const listener = (_event, data) => callback?.(data);
    ipcRenderer.on("transcriptions-cleared", listener);
    return () => ipcRenderer.removeListener("transcriptions-cleared", listener);
  },
  onTranscriptionUpdated: (callback) => {
    const listener = (_event, transcription) => callback?.(transcription);
    ipcRenderer.on("transcription-updated", listener);
    return () => ipcRenderer.removeListener("transcription-updated", listener);
  },

  // BYOK API keys (get/save for every provider in the secretKeys manifest)
  ...secretKeyApi,

  // Sign in with ChatGPT (OpenAI cleanup on the user's ChatGPT plan)
  chatgptSignIn: () => ipcRenderer.invoke("chatgpt-sign-in"),
  chatgptSignOut: () => ipcRenderer.invoke("chatgpt-sign-out"),
  chatgptStatus: () => ipcRenderer.invoke("chatgpt-status"),
  getChatGPTAccessToken: () => ipcRenderer.invoke("chatgpt-access-token"),
  onChatGPTStatusChanged: registerListener(
    "chatgpt-status-changed",
    (callback) => (_event, status) => callback(status)
  ),
  chatgptSocketWarmup: (prompt) => ipcRenderer.invoke("chatgpt-socket-warmup", prompt),
  chatgptSocketSetPrompt: (prompt) => ipcRenderer.invoke("chatgpt-socket-set-prompt", prompt),
  captureFieldContext: (recordingId) => ipcRenderer.invoke("capture-field-context", recordingId),
  cancelCleanupReads: () => ipcRenderer.invoke("cancel-cleanup-reads"),
  chatgptSocketPrefill: (text, options) =>
    ipcRenderer.invoke("chatgpt-socket-prefill", text, options),
  chatgptSocketEarly: (text, options) => ipcRenderer.invoke("chatgpt-socket-early", text, options),
  chatgptSocketResponse: (body, timeoutMs, idleMs, recordingId) =>
    ipcRenderer.invoke("chatgpt-socket-response", body, timeoutMs, idleMs, recordingId),

  // Clipboard functions
  checkAccessibilityPermission: (silent) =>
    ipcRenderer.invoke("check-accessibility-permission", silent),
  readClipboard: () => ipcRenderer.invoke("read-clipboard"),
  writeClipboard: (text) => ipcRenderer.invoke("write-clipboard", text),
  checkPasteTools: () => ipcRenderer.invoke("check-paste-tools"),

  // Voice drafts (chat input recordings)
  saveTempAudio: (buffer) => ipcRenderer.invoke("save-temp-audio", buffer),
  deleteTempAudio: (tempPath) => ipcRenderer.invoke("delete-temp-audio", tempPath),

  // Window control functions
  getPlatform: () => process.platform,

  updateHotkey: (hotkey) => ipcRenderer.invoke("update-hotkey", hotkey),
  setHotkeyListeningMode: (enabled) => ipcRenderer.invoke("set-hotkey-listening-mode", enabled),
  getHotkeyModeInfo: (hotkey) => ipcRenderer.invoke("get-hotkey-mode-info", hotkey),
  getHyprlandConfigStatus: () => ipcRenderer.invoke("get-hyprland-config-status"),
  startControlPanelDrag: () => ipcRenderer.invoke("start-control-panel-drag"),
  stopControlPanelDrag: () => ipcRenderer.invoke("stop-control-panel-drag"),
  getMainWindowHorizontalDirection: () =>
    ipcRenderer.invoke("get-main-window-horizontal-direction"),
  onMainWindowHorizontalDirectionChanged: registerListener(
    "main-window-horizontal-direction-changed",
    (callback) => (_event, direction) => callback(direction)
  ),
  onMainWindowWillResize: registerListener(
    "main-window-will-resize",
    (callback) => (_event, resize) => callback(resize)
  ),
  ackMainWindowResizeMask: (token) => ipcRenderer.send("main-window-resize-mask-ready", token),
  setMainWindowInteractivity: (interactive) =>
    ipcRenderer.invoke("set-main-window-interactivity", interactive),
  setMainWindowInputRegion: (region) => ipcRenderer.invoke("set-main-window-input-region", region),
  onMainWindowVisibilityChanged: registerListener(
    "main-window-visibility-changed",
    (callback) => (_event, visible) => callback(visible)
  ),
  resizeMainWindow: (sizeKey) => ipcRenderer.invoke("resize-main-window", sizeKey),
  resizeAssistantWindowToContent: (surfaceHeight) =>
    ipcRenderer.invoke("resize-assistant-window-to-content", surfaceHeight),
  setAssistantPanelOpen: (open) => ipcRenderer.invoke("set-assistant-panel-open", open),
  setAssistantPanelBusy: (busy) => ipcRenderer.invoke("set-assistant-panel-busy", busy),

  checkForUpdates: () => ipcRenderer.invoke("check-for-updates"),
  getDownloadedUpdate: () => ipcRenderer.invoke("get-downloaded-update"),
  installUpdate: () => ipcRenderer.invoke("install-update"),
  onUpdateProgress: registerListener(
    "update-progress",
    (callback) => (_event, payload) => callback(payload)
  ),
  onUpdateDownloaded: registerListener(
    "update-downloaded",
    (callback) => (_event, payload) => callback(payload)
  ),

  // Audio event listeners
  onCancelHotkeyPressed: registerListener(
    "cancel-hotkey-pressed",
    (cb) => (_event, options) => cb(options)
  ),
  registerCancelHotkey: (key) => ipcRenderer.invoke("register-cancel-hotkey", key),
  unregisterCancelHotkey: () => ipcRenderer.invoke("unregister-cancel-hotkey"),

  // External link opener
  openExternal: (url) => ipcRenderer.invoke("open-external", url),

  getUiLanguage: () => ipcRenderer.invoke("get-ui-language"),
  setUiLanguage: (language) => ipcRenderer.invoke("set-ui-language", language),

  getLocalModelStatus: () => ipcRenderer.invoke("get-local-model-status"),
  warmLocalModel: (details) => ipcRenderer.invoke("warm-local-model", details),
  downloadLocalModel: () => ipcRenderer.invoke("download-local-model"),
  getLocalCleanupStatus: () => ipcRenderer.invoke("get-local-cleanup-status"),
  getSetupState: () => ipcRenderer.invoke("get-setup-state"),
  downloadLocalCleanup: () => ipcRenderer.invoke("download-local-cleanup"),
  removeLocalCleanup: () => ipcRenderer.invoke("remove-local-cleanup"),
  localCleanupReady: () => ipcRenderer.invoke("local-cleanup-ready"),
  localCleanupWarmup: (systemPrompt, examples) =>
    ipcRenderer.invoke("local-cleanup-warmup", systemPrompt, examples),
  localCleanupRequest: (systemPrompt, text, options) =>
    ipcRenderer.invoke("local-cleanup-request", systemPrompt, text, options),
  cancelLocalCleanup: () => ipcRenderer.invoke("cancel-local-cleanup"),

  getPlugins: () => ipcRenderer.invoke("get-plugins"),
  turnOnPlugin: (id) => ipcRenderer.invoke("turn-on-plugin", id),
  turnOffPlugin: (id) => ipcRenderer.invoke("turn-off-plugin", id),
  setPluginHotkey: (id, hotkeyId, key) =>
    ipcRenderer.invoke("set-plugin-hotkey", id, hotkeyId, key),
  getPluginPage: (id) => ipcRenderer.invoke("get-plugin-page", id),
  choosePluginTarget: (id, target) => ipcRenderer.invoke("choose-plugin-target", id, target),
  callPluginPage: (id, message) => ipcRenderer.invoke("call-plugin-page", id, message),
  openPluginsFolder: () => ipcRenderer.invoke("open-plugins-folder"),
  sendToPlugin: (plugin, text) => ipcRenderer.invoke("send-to-plugin", plugin, text),
  onPluginTarget: registerListener(
    "plugin-target",
    (callback) => (_event, change) => callback(change)
  ),
  onPhoneCutOff: registerListener(
    "phone-cut-off",
    (callback) => (_event, isCutOff) => callback(isCutOff)
  ),
  onPluginFilesChanged: registerListener(
    "plugin-files-changed",
    (callback) => (_event, name) => callback(name)
  ),

  getPhoneDictation: () => ipcRenderer.invoke("get-phone-dictation"),
  getPhoneImport: () => ipcRenderer.invoke("get-phone-import"),
  answerPhoneImport: (id, allow) => ipcRenderer.invoke("answer-phone-import", id, allow),
  onPhoneImportChanged: registerListener(
    "phone-import-changed",
    (callback) => (_event, approval) => callback(approval)
  ),
  setPhoneDictationEnabled: (enabled) => ipcRenderer.invoke("set-phone-dictation-enabled", enabled),
  allowPhoneInFirewall: () => ipcRenderer.invoke("allow-phone-in-firewall"),
  removePhone: (id, generation) => ipcRenderer.invoke("remove-phone", id, generation),
  startPhonePairing: () => ipcRenderer.invoke("start-phone-pairing"),
  stopPhonePairing: () => ipcRenderer.invoke("stop-phone-pairing"),
  answerPhoneDigits: (digits, isEqual) =>
    ipcRenderer.invoke("answer-phone-digits", digits, isEqual),
  onPhoneNearChanged: registerListener(
    "phone-near-changed",
    (callback) => (_event, state) => callback(state)
  ),
  onPhoneDictationChanged: registerListener(
    "phone-dictation-changed",
    (callback) => (_event, state) => callback(state)
  ),
  onControlPanelHidden: registerListener("control-panel-hidden", (callback) => () => callback()),
  onPhoneTextToClean: registerListener(
    "phone-text-to-clean",
    (callback) => (_event, id, text) => callback(id, text)
  ),
  onPhoneTextCancelled: registerListener(
    "phone-text-cancelled",
    (callback) => (_event, id) => callback(id)
  ),
  phoneTextCleaned: (id, text, failed, cleanupMessageKey) =>
    ipcRenderer.invoke("phone-text-cleaned", id, text, failed, cleanupMessageKey),

  writeLocalRecordingChunk: (id, bytes, early, recordingId) =>
    ipcRenderer.invoke("write-local-recording-chunk", id, bytes, early, recordingId),
  finishLocalRecording: (id, stopEpochMs) =>
    ipcRenderer.invoke("finish-local-recording", id, stopEpochMs),
  cancelLocalRecording: (id) => ipcRenderer.invoke("cancel-local-recording", id),
  transcribeLiveText: (id) => ipcRenderer.invoke("transcribe-live-text", id),
  cancelBatchDictation: (requestId) => ipcRenderer.invoke("cancel-batch-dictation", requestId),
  onBatchDictationProvider: registerListener(
    "batch-dictation-provider",
    (callback) => (_event, requestId, provider) => callback(requestId, provider)
  ),
  proxyMistralTranscription: (data) => ipcRenderer.invoke("proxy-mistral-transcription", data),

  // Custom endpoint API keys

  // Dictation key persistence (file-based for reliable startup)
  getDictationKey: () => ipcRenderer.invoke("get-dictation-key"),
  getActiveDictationKey: () => ipcRenderer.invoke("get-active-dictation-key"),
  getEffectiveDefaultHotkey: () => ipcRenderer.invoke("get-effective-default-hotkey"),
  saveDictationKey: (key) => ipcRenderer.invoke("save-dictation-key", key),

  // Activation mode persistence (file-based for reliable startup)
  getActivationMode: () => ipcRenderer.invoke("get-activation-mode"),

  saveAllKeysToEnv: () => ipcRenderer.invoke("save-all-keys-to-env"),
  syncStartupPreferences: () => ipcRenderer.invoke("sync-startup-preferences"),

  getLogLevel: () => ipcRenderer.invoke("get-log-level"),
  log: (entry) => ipcRenderer.invoke("app-log", entry),
  logStartTiming: (entry) => ipcRenderer.send("log-start-timing", entry),
  logDictationProgress: (entry) => ipcRenderer.send("log-dictation-progress", entry),
  logCleanupOutcome: (entry) => ipcRenderer.send("log-cleanup-outcome", entry),
  logDictationTiming: (entry) => ipcRenderer.send("log-dictation-timing", entry),

  // ydotool status check
  getYdotoolStatus: () => ipcRenderer.invoke("get-ydotool-status"),

  openLogsFolder: () => ipcRenderer.invoke("open-logs-folder"),
  getErrorLog: () => ipcRenderer.invoke("get-error-log"),
  clearErrorLog: () => ipcRenderer.invoke("clear-error-log"),

  // System settings helpers for microphone/audio permissions
  requestMicrophoneAccess: () => ipcRenderer.invoke("request-microphone-access"),
  checkMicrophoneAccess: () => ipcRenderer.invoke("check-microphone-access"),
  showMicrophoneRequired: () => ipcRenderer.invoke("show-microphone-required"),
  relaunchApp: () => ipcRenderer.invoke("relaunch-app"),
  getSystemDefaultMicrophone: (options) =>
    ipcRenderer.invoke("get-system-default-microphone", options),
  openMicrophoneSettings: () => ipcRenderer.invoke("open-microphone-settings"),
  openSoundInputSettings: () => ipcRenderer.invoke("open-sound-input-settings"),
  openAccessibilitySettings: () => ipcRenderer.invoke("open-accessibility-settings"),
  checkScreenRecordingAccess: () => ipcRenderer.invoke("check-screen-recording-access"),
  requestScreenRecordingAccess: () => ipcRenderer.invoke("request-screen-recording-access"),
  captureScreenContext: () => ipcRenderer.invoke("capture-screen-context"),
  setScreenContextEnabled: (enabled) => ipcRenderer.invoke("screen-context-set-enabled", enabled),
  pauseMediaPlayback: () => ipcRenderer.invoke("pause-media-playback"),
  resumeMediaPlayback: () => ipcRenderer.invoke("resume-media-playback"),
  muteOtherApps: () => ipcRenderer.invoke("mute-other-apps"),
  unmuteOtherApps: () => ipcRenderer.invoke("unmute-other-apps"),

  transcribeAudioFileByok: (options) => ipcRenderer.invoke("transcribe-audio-file-byok", options),

  // Dictation realtime streaming
  dictationRealtimeWarmup: (options) => ipcRenderer.invoke("dictation-realtime-warmup", options),
  dictationRealtimeStart: (options) => ipcRenderer.invoke("dictation-realtime-start", options),
  dictationRealtimeSend: (buffer) => ipcRenderer.send("dictation-realtime-send", buffer),
  dictationRealtimeFinalize: () => ipcRenderer.invoke("dictation-realtime-finalize"),
  dictationRealtimeStop: () => ipcRenderer.invoke("dictation-realtime-stop"),
  onDictationRealtimePartial: registerListener(
    "dictation-realtime-partial",
    (callback) => (_event, data) => callback(data)
  ),
  onDictationRealtimeFinal: registerListener(
    "dictation-realtime-final",
    (callback) => (_event, data) => callback(data)
  ),
  onDictationRealtimeError: registerListener(
    "dictation-realtime-error",
    (callback) => (_event, data) => callback(data)
  ),
  onDictationRealtimeSessionEnd: registerListener(
    "dictation-realtime-session-end",
    (callback) => (_event, data) => callback(data)
  ),

  // Globe key listener for hotkey capture (macOS only)
  onGlobeKeyPressed: (callback) => {
    const listener = () => callback?.();
    ipcRenderer.on("globe-key-pressed", listener);
    return () => ipcRenderer.removeListener("globe-key-pressed", listener);
  },
  onGlobeKeyReleased: (callback) => {
    const listener = () => callback?.();
    ipcRenderer.on("globe-key-released", listener);
    return () => ipcRenderer.removeListener("globe-key-released", listener);
  },

  // Hotkey registration events (for notifying user when hotkey fails)
  onHotkeyFallbackUsed: (callback) => {
    const listener = (_event, data) => callback?.(data);
    ipcRenderer.on("hotkey-fallback-used", listener);
    return () => ipcRenderer.removeListener("hotkey-fallback-used", listener);
  },
  onHotkeyRegistrationFailed: (callback) => {
    const listener = (_event, data) => callback?.(data);
    ipcRenderer.on("hotkey-registration-failed", listener);
    return () => ipcRenderer.removeListener("hotkey-registration-failed", listener);
  },
  onApiKeyUpdated: registerListener(
    "api-key-updated",
    (callback) => (_event, storeKey) => callback(storeKey)
  ),
  onSettingUpdated: (callback) => {
    const listener = (_event, data) => callback?.(data);
    ipcRenderer.on("setting-updated", listener);
    return () => ipcRenderer.removeListener("setting-updated", listener);
  },
  onDictationKeyActive: (callback) => {
    const listener = (_event, key) => callback?.(key);
    ipcRenderer.on("dictation-key-active", listener);
    return () => ipcRenderer.removeListener("dictation-key-active", listener);
  },
  onLinuxPttPermissionDenied: registerListener(
    "linux-ptt-permission-denied",
    (callback) => () => callback()
  ),

  // Settings shortcut (Cmd+, / Ctrl+,)
  onShowSettings: registerListener("show-settings", (callback) => () => callback()),
  // Tray "Show Control Panel"
  onShowHome: registerListener("show-home", (callback) => () => callback()),
  getPendingSettingsSection: () => ipcRenderer.invoke("get-pending-settings-section"),

  // Accessibility permission events (macOS)
  onAccessibilityMissing: (callback) => {
    const listener = () => callback?.();
    ipcRenderer.on("accessibility-missing", listener);
    return () => ipcRenderer.removeListener("accessibility-missing", listener);
  },

  // Notify main process of activation mode changes (for Windows Push-to-Talk)
  notifyActivationModeChanged: (mode) => ipcRenderer.send("activation-mode-changed", mode),
  notifyHotkeyChanged: (hotkey) => ipcRenderer.send("hotkey-changed", hotkey),

  // Panel start position
  notifyPanelStartPositionChanged: (position) =>
    ipcRenderer.send("panel-start-position-changed", position),

  // Agent mode
  updateVoiceAgentHotkey: (hotkey) => ipcRenderer.invoke("update-voice-agent-hotkey", hotkey),
  getVoiceAgentKey: () => ipcRenderer.invoke("get-voice-agent-key"),
  updatePasteLastHotkey: (hotkey) => ipcRenderer.invoke("update-paste-last-hotkey", hotkey),
  getPasteLastKey: () => ipcRenderer.invoke("get-paste-last-key"),
  onPreviewText: registerListener("preview-text", (callback) => (_event, text) => callback(text)),
  onPreviewAppend: registerListener(
    "preview-append",
    (callback) => (_event, text) => callback(text)
  ),
  onPreviewHold: registerListener(
    "preview-hold",
    (callback) => (_event, payload) => callback(payload)
  ),
  onPreviewResult: registerListener(
    "preview-result",
    (callback) => (_event, payload) => callback(payload)
  ),
  onPreviewHide: registerListener("preview-hide", (callback) => () => callback()),
  stopDictationPreview: (opts) => ipcRenderer.invoke("stop-dictation-preview", opts),
  dismissDictationPreview: () => ipcRenderer.invoke("dismiss-dictation-preview"),
  updateDictationPreview: (text) => ipcRenderer.invoke("update-dictation-preview", text),
  completeDictationPreview: (payload) => ipcRenderer.invoke("complete-dictation-preview", payload),
  hideDictationPreview: () => ipcRenderer.invoke("hide-dictation-preview"),

  // Agent conversation persistence
  createAgentConversation: (title) => ipcRenderer.invoke("db-create-agent-conversation", title),
  getAgentConversation: (id) => ipcRenderer.invoke("db-get-agent-conversation", id),
  addAgentMessage: (conversationId, role, content, metadata) =>
    ipcRenderer.invoke("db-add-agent-message", conversationId, role, content, metadata),
});
