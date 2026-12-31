const {
  ipcMain,
  app,
  shell,
  BrowserWindow,
  systemPreferences,
  net,
  safeStorage,
} = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const debugLogger = require("./debugLogger");
const { progress } = require("./dictationProgress");
const {
  writeStartTiming,
  writeFieldRead,
  writeCleanupOutcome,
  writeDictationTiming,
  recording,
} = require("./startTimingLog");
const { broadcastToWindows } = require("./windowBroadcast");
const { openExternalUrl } = require("./externalUrlOpener");
const { BYOK_API_KEYS } = require("../config/secretKeys");
const chatgptAuth = require("./chatgptAuth");
const chatgptResponsesSocket = require("./chatgptResponsesSocket");
const { toPolicyFailure } = require("./policyResponseError");
const { resolveSystemDefaultMicrophone } = require("./systemDefaultMicrophone");
const { ipcErrorFields } = require("./ipcErrorFields");
const {
  PROVIDER_ERROR_CODES,
  isProviderSettingsTarget,
  providerHttpError,
  asProviderError,
  redactProviderBody,
} = require("./providerHttpErrors");
// ipcMain.handle keeps only the message when a promise rejects, dropping custom
// props — proxy handlers return the classified fields so the renderer can
// rebuild the error.
const serializeIpcError =
  (fn) =>
  async (...args) => {
    try {
      return await fn(...args);
    } catch (error) {
      return ipcErrorFields(error);
    }
  };

const { i18nMain, changeLanguage } = require("./i18nMain");
const { focusWindowsHotkeyCaptureWindow } = require("./hotkeyCaptureFocus");
const { MistralRealtimeStreaming, MISTRAL_REALTIME_MODEL } = require("./mistralRealtimeStreaming");
const AudioStorageManager = require("./audioStorage");
const { applySmartSpacing } = require("./smartSpacing");
const { normalizeFieldContext, fitToField, cursorPosition } = require("./fieldContext");
const { fitFirstLetter, replacesLowercaseWord } = require("./firstLetter");
const { fieldWordChecks } = require("../utils/correctionLearner");
const { applyAutoLearnSetting } = require("./autoLearnSetting");
const {
  DEFAULT_RETENTION_SETTINGS,
  createRetentionSettingsHandler,
} = require("./retentionSettings");
const screenContextCapture = require("./screenContextCapture");
const { classifyToneAppCategory } = require("./toneAppCategories");
const { UPLOAD_AUDIO_EXTENSIONS } = require("../constants/uploadAudioFormats.json");
const { providerContentType, prepareProviderUpload } = require("./providerUploadAudio");
const PhoneDictation = require("./phoneDictation");
const PhoneLibrary = require("./phoneLibrary");
const { removeSound, retrySound } = require("./phoneSound");

const MISTRAL_TRANSCRIPTION_URL = "https://api.mistral.ai/v1/audio/transcriptions";

// Debounce delay: wait for user to stop typing before processing corrections
const AUTO_LEARN_DEBOUNCE_MS = 1500;

const localModel = require("./localModel");

const { testProviderConnection } = require("./providerConnectionTest");
const { createConnectionCheckCache } = require("./connectionCheckCache");
const { PAID_KEY_CHECKS_FILE, createPaidKeyCheck } = require("./paidKeyCheck");
// Canonicalize allowed dirs so realpath'd inputs match on macOS (/var -> /private/var).
// Deliberately narrow: user-picked paths anywhere else are approved individually via
// approvedAudioPaths, so a compromised renderer can't read arbitrary files.
function getCanonicalAllowedAudioDirs() {
  const os = require("os");
  const { getSafeTempDir } = require("./safeTempDir");
  const dirs = [os.tmpdir(), getSafeTempDir(), app.getPath("userData")];
  return dirs.map((d) => {
    try {
      return fs.realpathSync(d);
    } catch {
      return d;
    }
  });
}

// User-picked paths (OS file dialog, real drag-dropped files) may live outside the
// static dirs (external volumes, /mnt, D:\) and are approved individually.
const approvedAudioPaths = new Set();

// Returns the realpath'd file path if it lives under an allowed dir, else null.
function resolveAllowedAudioPath(filePath) {
  const real = fs.realpathSync(path.resolve(filePath));
  if (approvedAudioPaths.has(real)) {
    return real;
  }
  const allowed = getCanonicalAllowedAudioDirs();
  if (allowed.some((dir) => real === dir || real.startsWith(dir + path.sep))) {
    return real;
  }
  return null;
}

// Retry, Upload and phone dictations. The dictation window checks its own texts for an echo.
async function transcribeSavedAudio(audio, apiKey, model, dictionary, job) {
  const result = await transcribeRecording(
    audio,
    apiKey,
    model,
    dictionary,
    false,
    job?.signal,
    undefined,
    undefined,
    job
  );
  if (result.source !== "mistral" || !dictionary.length) return result;
  const { matchesDictionaryPrompt, stripTrailingDictionaryEcho } =
    await import("../utils/dictionaryEchoFilter.js");
  const prompt = dictionary.join(", ");
  const text = matchesDictionaryPrompt(result.text, prompt)
    ? ""
    : stripTrailingDictionaryEcho(result.text, prompt, dictionary);
  return { ...result, text };
}

// What Mistral last said about each key in this app run: "accepted" or "rejected".
// One answer per key, since the answer for an older key can come late.
const mistralKeyAnswers = new Map();

// All batch entry points use the same routing, including retries of saved recordings.
async function transcribeRecording(
  audio,
  apiKey,
  configuredModel,
  contextBias = [],
  preferLocal = false,
  signal,
  onProvider,
  recordingId,
  job
) {
  const local = async () => {
    job?.check?.();
    signal?.throwIfAborted();
    job?.onLocal();
    onProvider?.(localModel.localProvider());
    return {
      source: "parakeet",
      ...(await localModel.transcribeLocalAudio(audio, {
        signal,
        recordingId,
        onProgress: job?.progress,
      })),
    };
  };
  const { hasMistralKey, resolveMistralModel, MISTRAL_FILE_SIZE_LIMIT } =
    await import("./transcriptionRoute.ts");
  if (!hasMistralKey(apiKey) || (preferLocal && (await localModel.canTranscribeLocalAudio()))) {
    return local();
  }

  const model = resolveMistralModel(configuredModel);
  const context = { provider: "Mistral", surface: "transcription", model };
  const upload = typeof audio === "string" ? await prepareProviderUpload(audio, { signal }) : null;
  try {
    const size = upload ? (await fs.promises.stat(upload.path)).size : audio.length;
    if (size > MISTRAL_FILE_SIZE_LIMIT) return await local();
    const buffer = upload ? await fs.promises.readFile(upload.path) : audio;
    const form = new FormData();
    form.append(
      "file",
      new Blob([buffer], {
        type: upload ? providerContentType(upload.path) : "audio/webm",
      }),
      upload ? path.basename(upload.path) : "audio.webm"
    );
    form.append("model", model);
    form.append("language", "en");
    // Mistral takes single words, at most 100.
    const words = contextBias.flatMap((entry) => entry.trim().split(/\s+/)).filter(Boolean);
    for (const token of words.slice(0, 100)) form.append("context_bias", token);

    try {
      job?.check?.();
      signal?.throwIfAborted();
      onProvider?.("mistral");
      const response = await net.fetch(MISTRAL_TRANSCRIPTION_URL, {
        method: "POST",
        headers: { "x-api-key": apiKey },
        body: form,
        useSessionCookies: false,
        signal,
      });
      if (!response.ok) {
        const body = await response.text();
        debugLogger.warn("Mistral transcription failed", {
          status: response.status,
          ...(job ? {} : { body: redactProviderBody(body) }),
        });
        throw providerHttpError({
          ...context,
          status: response.status,
          body,
          headers: response.headers,
        });
      }
      const { text } = await response.json();
      mistralKeyAnswers.set(apiKey, "accepted");
      return { text, source: "mistral", model };
    } catch (cause) {
      const error = asProviderError(cause, context);
      const codes = PROVIDER_ERROR_CODES;
      if (error.code === codes.AUTH_FAILED) mistralKeyAnswers.set(apiKey, "rejected");
      if (
        [
          codes.RATE_LIMITED,
          codes.QUOTA_EXHAUSTED,
          codes.UNAVAILABLE,
          codes.TIMEOUT,
          codes.UNREACHABLE,
          codes.AUTH_FAILED,
          codes.ACCESS_DENIED,
          codes.MODEL_NOT_FOUND,
        ].includes(error.code) &&
        (await localModel.canTranscribeLocalAudio())
      ) {
        return await local();
      }
      throw error;
    }
  } finally {
    upload?.cleanup();
  }
}

class IPCHandlers {
  constructor(managers) {
    this.environmentManager = managers.environmentManager;
    this.databaseManager = managers.databaseManager;
    localModel.setSpeechDictionary(() => this._getDictionarySafe());
    this.clipboardManager = managers.clipboardManager;
    this.windowManager = managers.windowManager;
    this.updateManager = managers.updateManager;
    this.windowsKeyManager = managers.windowsKeyManager;
    this.linuxKeyManager = managers.linuxKeyManager;
    this.textEditMonitor = managers.textEditMonitor;
    this.selectionManager = managers.selectionManager;
    this.pluginManager = managers.pluginManager;
    this.getTrayManager = managers.getTrayManager;
    this.sessionId = crypto.randomUUID();
    this._dictationStreaming = null;
    this._dictationConnectPromise = null;
    this._dictationIdleTimer = null;
    this._hotkeyCaptureMode = false;
    this._autoLearnEnabled = true; // Default on, synced from renderer
    this._autoLearnPaste = null;
    this._autoLearnDebounceTimer = null;
    this._autoLearnLatestData = null;
    this._textEditHandler = null;
    this._activeRecordingPipeline = null;
    this.audioStorageManager = new AudioStorageManager();
    this._retentionCleanupInterval = null;
    this._retentionSettings = { ...DEFAULT_RETENTION_SETTINGS }; // Synced from renderer
    this._retentionSettingsSynced = false;
    this._setupTextEditMonitor();
    this._setupRetentionCleanup();
    this._isPhoneCutOffShown = false;
    // The texts of phone dictations that the pill window cleans up now.
    this._phoneTexts = new Map();
    this._retries = new Map();
    this.phoneLibrary = new PhoneLibrary(this);
    this.phoneDictation = this._createPhoneDictation();
    // Warm the OS default mic answer before the first hotkey press (~2s on Windows).
    resolveSystemDefaultMicrophone();
    this.setupHandlers();
  }

  // The dictation slot reports its own changes from the renderer. Slots
  // registered through IPC have to announce theirs here so macOS can re-derive
  // which keys the native Globe listener owns.
  _notifyHotkeyChanged(hotkey) {
    ipcMain.emit("hotkey-changed", null, hotkey);
  }

  _getDictionarySafe() {
    try {
      return this.databaseManager.getDictionary();
    } catch {
      return [];
    }
  }

  _createPhoneDictation() {
    // Both warm-up and speech wait in the same local queue. A phone has 100 seconds.
    const givePhonePriority = () => {
      for (const { local, stop } of this._retries.values()) {
        if (local) stop.abort(Object.assign(new Error("Phone is dictating"), { code: "busy" }));
      }
    };
    return new PhoneDictation({
      userData: app.getPath("userData"),
      safeStorage,
      isDictating: () => this.windowManager.isDictationActive(),
      waitForModel: async (isStart) => {
        const { hasMistralKey } = await import("./transcriptionRoute.ts");
        if (hasMistralKey(this.environmentManager.getMistralKey())) return;
        if (!isStart) givePhonePriority();
        await localModel.warmLocalModel(isStart);
      },
      transcribe: (file) =>
        transcribeSavedAudio(
          file,
          this.environmentManager.getMistralKey(),
          undefined,
          this._getDictionarySafe(),
          { onLocal: givePhonePriority }
        ),
      clean: async (text, signal) => (await this._cleanPhoneText(text, signal, "interactive")).text,
      save: (row, context, cancel) => this._savePhoneDictation(row, context, cancel),
      finishSave: (id, outcome, context) => this._finishPhoneSave(id, outcome, context),
      library: (context, request, bytes) => this.phoneLibrary.request(context, request, bytes),
      libraryClose: (context) => this.phoneLibrary.close(context),
      onChange: (state) => this.windowManager.sendToControlPanel("phone-dictation-changed", state),
      showNear: (state) => this.windowManager.sendToControlPanel("phone-near-changed", state),
      showCutOff: () => void this._showPhoneCutOff(),
    });
  }

  async shutdownPhoneDictation() {
    try {
      await this.phoneDictation.shutdown();
    } finally {
      // Closing the receiver can queue a final publication or Cancel.
      const store = this.databaseManager.library;
      while (store.paste) await store.paste;
      while (this._pendingAudio) await this._pendingAudio.done;
    }
  }

  // The notice is above the pill, in the same window. A new size of this window would disturb the
  // pill, so it waits for the end of a dictation. At a start it waits for the microphone check.
  async _showPhoneCutOff() {
    const { windowManager } = this;
    while (windowManager._onboardingActive || windowManager.isDictationActive()) {
      await new Promise((resolve) => setTimeout(resolve, 500).unref());
    }
    const { isCutOff } = this.phoneDictation;
    const { mainWindow } = windowManager;
    if (isCutOff === this._isPhoneCutOffShown || !mainWindow || mainWindow.isDestroyed()) return;
    this._isPhoneCutOffShown = isCutOff;
    mainWindow.webContents.send("phone-cut-off", isCutOff);
  }

  // The cleanup and its settings are in the renderer (usePhoneCleanup.ts).
  // Retry and Upload use it too. Nobody waits for them.
  async _cleanPhoneText(text, signal, priority = "background") {
    signal.throwIfAborted();
    const id = crypto.randomUUID();
    const pill = this.windowManager.mainWindow.webContents;
    const { promise, resolve, reject } = Promise.withResolvers();
    const cancel = () => {
      reject(signal.reason);
      if (!pill.isDestroyed()) pill.send("phone-text-cancelled", id);
    };
    signal.addEventListener("abort", cancel, { once: true });
    this._phoneTexts.set(id, { signal, resolve, priority });
    try {
      pill.send("phone-text-to-clean", id, text);
      return await promise;
    } finally {
      this._phoneTexts.delete(id);
      signal.removeEventListener("abort", cancel);
    }
  }

  // Both screens commit the cleaned text and the raw result in a single revision.
  async _retrySaved(entry, model, remote, checkEntry, commit) {
    if (this._retries.has(entry.id))
      throw Object.assign(new Error("Already retrying"), { code: "busy" });
    const stop = new AbortController();
    const retry = { stop, local: false };
    this._retries.set(entry.id, retry);
    const signal = remote ? AbortSignal.any([stop.signal, remote]) : stop.signal;
    const stalled = setTimeout(() => stop.abort(), 120000).unref();
    const progress = () => stalled.refresh();
    const check = () => {
      signal.throwIfAborted();
      if (remote && this.windowManager.isDictationActive()) {
        throw Object.assign(new Error("Computer is dictating"), { code: "busy" });
      }
      checkEntry();
    };
    const watch = setInterval(() => {
      try {
        check();
      } catch (error) {
        stop.abort(error);
      }
    }, 500).unref();
    try {
      check();
      return await retrySound(
        this.audioStorageManager,
        entry,
        () => {
          signal.throwIfAborted();
          progress();
        },
        async (file, verify) => {
          const job = {
            signal,
            onLocal: () => {
              retry.local = true;
            },
            check: () => {
              verify();
              check();
            },
            progress,
          };
          const speech = await transcribeSavedAudio(
            file,
            this.environmentManager.getMistralKey(),
            model,
            this._getDictionarySafe(),
            job
          );
          retry.local = false;
          job.check();
          if (!speech.text?.trim()) {
            throw Object.assign(new Error("No speech detected in audio"), {
              code: "NO_SPEECH_DETECTED",
            });
          }
          progress();
          const cleaned = await this._cleanPhoneText(speech.text, signal);
          const store = this.databaseManager.library;
          while (store.paste) await store.paste;
          job.check();
          return commit({
            text: cleaned.text,
            rawText: speech.text,
            cleanupFailed: cleaned.failed,
            ...(!remote &&
              cleaned.cleanupMessageKey && { cleanupMessageKey: cleaned.cleanupMessageKey }),
            provider: speech.source || "local",
            model: speech.modelRevision
              ? `${speech.model}@${speech.modelRevision}`
              : speech.model || null,
          });
        }
      );
    } finally {
      clearInterval(watch);
      clearTimeout(stalled);
      this._retries.delete(entry.id);
    }
  }

  // The only place that decides what this PC keeps of a phone dictation. Today it is the same as
  // for a normal one: the text and the sound, for the time that the user chose in Settings.
  _savePhoneDictation(row, context, cancel) {
    const paste = this.databaseManager.library?.paste;
    if (paste) return paste.then(() => this._savePhoneDictation(row, context, cancel));
    if (cancel?.aborted) return { stored: false, saveReason: "failed" };
    if (context?.peer && !this.phoneLibrary.canSaveTake(context))
      return { stored: false, saveReason: "failed" };
    const { text, rawText, error, wav, speech } = row;
    const { dataRetentionEnabled, audioRetentionDays } = this._retentionSettings;
    if (!this._retentionSettingsSynced) return { stored: false, saveReason: "not_ready" };
    if (!dataRetentionEnabled) return { stored: false, saveReason: "history_off" };
    const { transcription } = this.databaseManager.saveTranscription(text, rawText, {
      phoneState: "pending",
      ...(error && {
        status: "failed",
        errorMessage: "Phone dictation failed",
        errorCode: typeof error.code === "string" ? error.code : null,
      }),
    });
    if (!transcription) return { stored: false, saveReason: "failed" };
    const { id, timestamp } = transcription;
    const audio = audioRetentionDays > 0 && this.audioStorageManager.saveAudio(id, wav, timestamp);
    if (audio.success) {
      this.databaseManager.updateTranscriptionAudio(id, {
        hasAudio: 1,
        // 32 bytes for each millisecond, after the 44 bytes of the WAV header.
        audioDurationMs: Math.round((wav.length - 44) / 32),
        provider: speech?.source ?? null,
        model: speech?.modelRevision
          ? `${speech.model}@${speech.modelRevision}`
          : (speech?.model ?? null),
      });
      this.audioStorageManager.compressAudio(audio.path);
    }
    return { rowId: id, stored: true };
  }

  async _finishPhoneSave(id, outcome, context) {
    const store = this.databaseManager.library;
    try {
      while (store.paste) await store.paste;
      if (outcome === "cancel") {
        if (!store.finishTake(id, "cancelled")) return;
        this._removeCancelledTake(id);
      } else if (outcome === "publish") {
        if (context?.peer && !this.phoneLibrary.canSaveTake(context)) return;
        const row = store.finishTake(id, "ready");
        if (!row) return;
        this.phoneLibrary.rememberTake(context, row.client_transcription_id);
        broadcastToWindows("transcription-added", { ...row, revision: store.desktopRevision() });
      }
    } catch {
      // The connection is already gone. Leave an unconfirmed row hidden.
      debugLogger.warn("Could not finish a phone dictation", {}, "phone");
    }
  }

  _removeCancelledTake(id) {
    if (this.audioStorageManager.deleteAudio(id).success)
      this.databaseManager.deleteTranscription(id);
  }

  _invalidateSound(id) {
    this._pendingAudio?.finish(id);
    if (id == null) {
      for (const { stop } of this._retries.values()) stop.abort();
    } else {
      this._retries.get(id)?.stop.abort();
    }
    this.phoneLibrary.invalidateSound(id);
  }

  _cleanupTextEditMonitor() {
    if (this._autoLearnDebounceTimer) {
      clearTimeout(this._autoLearnDebounceTimer);
      this._autoLearnDebounceTimer = null;
      // A timer that already fired may have queued a save behind the phone writer.
      this._autoLearnLatestData = null;
    }
    if (this.textEditMonitor && this._textEditHandler) {
      this.textEditMonitor.removeListener("text-edited", this._textEditHandler);
      this._textEditHandler = null;
    }
  }

  _setupRetentionCleanup() {
    const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
    // No sweep at startup: _retentionSettings still holds the 30-day default
    // until the renderer syncs, so sweeping here deletes audio a user set to
    // keep for 60/90 days or forever (#1370). The first sync runs the first
    // sweep instead.
    this._retentionCleanupInterval = setInterval(() => {
      if (this._retentionSettingsSynced) this._runRetentionCleanup();
    }, SIX_HOURS_MS);
  }

  async _runRetentionCleanup() {
    const store = this.databaseManager.library;
    while (store.paste) await store.paste;
    const { audioRetentionDays, transcriptRetentionDays } = this._retentionSettings;
    try {
      for (const id of this.databaseManager.library.cancelledTakeIds()) {
        this._removeCancelledTake(id);
      }
      if (transcriptRetentionDays > 0) {
        const { ids } =
          this.databaseManager.deleteTranscriptionsExpiredBefore(transcriptRetentionDays);
        for (const id of ids) {
          this._invalidateSound(id);
          this.audioStorageManager.deleteAudio(id);
          broadcastToWindows("transcription-deleted", {
            id,
            revision: this.databaseManager.library.desktopRevision(),
          });
        }
      }
      if (audioRetentionDays > 0) {
        const { expiredIds } = this.audioStorageManager.cleanupExpiredAudio(
          audioRetentionDays,
          this.databaseManager
        );
        for (const id of expiredIds) this._invalidateSound(id);
        if (expiredIds.length)
          broadcastToWindows("transcription-updated", {
            revision: this.databaseManager.library.desktopRevision(),
          });
      }
    } catch (error) {
      debugLogger.error("Retention cleanup failed", { code: error.code }, "audio-storage");
    }
  }

  _setupTextEditMonitor() {
    if (!this.textEditMonitor) return;

    this._textEditHandler = (data) => {
      if (
        !data ||
        typeof data.originalText !== "string" ||
        typeof data.newFieldValue !== "string"
      ) {
        debugLogger.debug("[AutoLearn] Invalid event payload, skipping");
        return;
      }

      const { originalText, newFieldValue } = data;

      const paste = this._autoLearnPaste;
      if (!paste || !this._autoLearnEnabled) return;
      paste.edits++;
      this._autoLearnLatestData = { originalText, newFieldValue, paste };

      if (this._autoLearnDebounceTimer) {
        clearTimeout(this._autoLearnDebounceTimer);
      }

      this._autoLearnDebounceTimer = setTimeout(() => {
        this._processCorrections();
      }, AUTO_LEARN_DEBOUNCE_MS);
    };

    this.textEditMonitor.on("text-edited", this._textEditHandler);
  }

  _logDictionaryEdit(pasteId, event, words = [], details = {}) {
    if (!this._retentionSettingsSynced || !this._retentionSettings.dataRetentionEnabled) return;
    // The same candidate has the same ID until restart. Never write text from the focused field.
    const candidates = words.map((word) =>
      crypto
        .createHmac("sha256", this.sessionId)
        .update(word.toLowerCase())
        .digest("hex")
        .slice(0, 12)
    );
    debugLogger.appendDictionaryEdit({ pasteId, event, candidates, ...details });
  }

  async _processCorrections() {
    this._autoLearnDebounceTimer = null;
    const data = this._autoLearnLatestData;
    if (!data) return;
    const store = this.databaseManager.library;
    while (store.paste) await store.paste;
    if (data !== this._autoLearnLatestData) return;
    if (!this._autoLearnEnabled) {
      debugLogger.debug("[AutoLearn] Disabled, skipping correction processing");
      this._autoLearnLatestData = null;
      return;
    }

    const { originalText, newFieldValue, paste } = this._autoLearnLatestData;
    this._autoLearnLatestData = null;
    if (paste !== this._autoLearnPaste) return;

    try {
      const { extractCorrections } = require("../utils/correctionLearner");
      const currentDict = this._getDictionarySafe();
      const candidates = extractCorrections(originalText, newFieldValue, currentDict);
      const corrections = candidates.filter((word) => !paste.excluded.has(word.toLowerCase()));
      const suppressed = candidates.filter((word) => paste.excluded.has(word.toLowerCase()));
      this._logDictionaryEdit(paste.id, "edit-checked", candidates, {
        editNumber: paste.edits,
        pastedChars: originalText.length,
        fieldChars: newFieldValue.length,
      });
      if (suppressed.length) this._logDictionaryEdit(paste.id, "repeat-suppressed", suppressed);

      if (corrections.length > 0) {
        const saveResult = store.learn(corrections);

        if (saveResult?.success === false) {
          this._logDictionaryEdit(paste.id, "add-failed", corrections);
          debugLogger.debug("[AutoLearn] Failed to save dictionary", { error: saveResult.error });
          return;
        }

        this._logDictionaryEdit(paste.id, "added", corrections);
        // Broadcast the post-save normalized list, not the raw input (which
        // still has case-variant dupes), so renderers don't flash ghost rows.
        this._lastLearned = { pasteId: paste.id, words: corrections, undo: saveResult.undo };
        broadcastToWindows("dictionary-updated", { words: saveResult.words, d: saveResult.d });

        // Show the overlay so the toast is visible (it may have been hidden after dictation)
        this.windowManager.showDictationPanel();
        broadcastToWindows("corrections-learned", { words: corrections, pasteId: paste.id });
      }
    } catch (error) {
      debugLogger.debug("[AutoLearn] Error processing corrections", { error: error.message });
    }
  }

  _syncStartupEnv(setVars, clearVars = []) {
    let changed = false;
    for (const [key, value] of Object.entries(setVars)) {
      if (process.env[key] !== value) {
        process.env[key] = value;
        changed = true;
      }
    }
    for (const key of clearVars) {
      if (process.env[key]) {
        delete process.env[key];
        changed = true;
      }
    }
    if (changed) {
      debugLogger.debug("Synced startup env vars", {
        set: Object.keys(setVars),
        cleared: clearVars.filter((k) => !process.env[k]),
      });
      // Log which keys were lost when the .env write fails (#1340).
      this.environmentManager.saveAllKeysToEnvFile().catch((err) => {
        debugLogger.error("Failed to persist startup env vars to .env", {
          set: Object.keys(setVars),
          clearRequested: clearVars,
          error: err.message,
        });
      });
    }
  }

  setupHandlers() {
    // Queue the entire write, including its checks, file changes and notification.
    // Reads and permission changes still run while the worker holds SQLite.
    const handleWrite = (channel, handler) => {
      const run = (...args) => {
        const paste = this.databaseManager.library.paste;
        return paste ? paste.then(() => run(...args)) : handler(...args);
      };
      ipcMain.handle(channel, run);
    };

    ipcMain.handle("onboarding-set-window-mode", (_event, mode) =>
      this.windowManager.setOnboardingWindowMode(mode)
    );

    ipcMain.handle("permission-guide-state", (event) =>
      this.windowManager.permissionGuide.stateFor(event)
    );
    ipcMain.on("permission-guide-action", (event, action) =>
      this.windowManager.permissionGuide.handleAction(event, action)
    );
    ipcMain.on("permission-guide-drag", (event, target) =>
      this.windowManager.permissionGuide.startDrag(event, target)
    );

    ipcMain.handle("onboarding-set-active", (_event, active) => {
      if (typeof active !== "boolean") return false;
      return this.windowManager.setOnboardingActive(active);
    });

    // Every panel showing the same credentials and model shares one answer.
    const cachedConnectionCheck = createConnectionCheckCache();
    const runPaidKeyCheck = createPaidKeyCheck(() =>
      path.join(app.getPath("userData"), PAID_KEY_CHECKS_FILE)
    );
    ipcMain.handle("test-provider-connection", async (_event, config) => {
      const check = () => testProviderConnection(config, fetch, runPaidKeyCheck);
      if (config?.provider !== "mistral") return cachedConnectionCheck(config, check);
      const { apiKey } = config;
      // The cache can still say Connected for a key that a dictation saw rejected.
      const wasRejected = mistralKeyAnswers.get(apiKey) === "rejected";
      const result = await (wasRejected ? check() : cachedConnectionCheck(config, check));
      if (result?.success) mistralKeyAnswers.set(apiKey, "accepted");
      else if (result?.errorCode === "credentialsRejected")
        mistralKeyAnswers.set(apiKey, "rejected");
      return result;
    });

    ipcMain.handle("hide-window", () => {
      this.windowManager.hideDictationPanel();
    });

    ipcMain.handle("show-dictation-panel", () => {
      this.windowManager.showDictationPanel({ reposition: true });
    });

    ipcMain.handle("open-settings-section", async (_event, section) => {
      if (section !== "phone" && !isProviderSettingsTarget(section)) return { success: false };
      await this.windowManager.openSettings(section);
      return { success: true };
    });

    ipcMain.handle("capture-dictation-target", async () => {
      // Recording start awaits this handler, so the Linux/Windows window probe
      // runs in the background: a stalled AT-SPI peer would otherwise hold the
      // microphone for seconds (#1944). Its consumers wait for it themselves.
      void this.selectionManager?.captureTarget?.();
      const pid = (await this.textEditMonitor?.captureTargetPid?.()) ?? null;
      return { success: true, pid };
    });

    // The text around the cursor for the cleanup prompt, read while the user
    // speaks. Only the dictation window's top frame may ask: this text may go
    // to Luna. The log has the status and sizes, never the text.
    ipcMain.handle("capture-field-context", async (event, recordingId) => {
      const { sender, senderFrame } = event;
      if (
        sender !== this.windowManager?.mainWindow?.webContents ||
        !senderFrame ||
        senderFrame !== sender.mainFrame
      ) {
        return { status: "refused" };
      }
      const startedAt = Date.now();
      const details = {};
      const raw = (await this.selectionManager?.readFieldContext?.(details)) ?? {
        status: "unknown",
      };
      const context = normalizeFieldContext(raw, {
        isEnglishWord: fieldWordChecks()?.isEnglishWord ?? null,
      });
      const stats = {
        fieldContext: context.status,
        position: context.status === "ok" ? cursorPosition(context) : null,
        beforeChars: context.before?.length ?? null,
        selectedChars: context.selected?.length ?? null,
        afterChars: context.after?.length ?? null,
        ms: Date.now() - startedAt,
      };
      debugLogger.debug("Field context", stats, "clipboard");
      void writeFieldRead(app.getPath("userData"), {
        ...details,
        ...stats,
        phase: "start",
        recordingId,
        atEpochMs: startedAt,
        appVersion: app.getVersion(),
      }).catch((error) => debugLogger.warn("Could not save field timing", { code: error.code }));
      return context;
    });

    // Tone & Style: which kind of app the dictation is going into. Runs while
    // the user speaks; only the category reaches the renderer.
    ipcMain.handle("capture-dictation-app-category", async () => {
      const context = await this.selectionManager?.getTargetAppContext?.();
      const category = classifyToneAppCategory(context);
      debugLogger.debug("Dictation app category", {
        category,
        hasWindowTitle: !!context?.windowTitle,
        hasUrlHost: !!context?.urlHost,
      });
      return category;
    });

    ipcMain.handle("set-main-window-interactivity", (event, shouldCapture) => {
      this.windowManager.setMainWindowInteractivity(Boolean(shouldCapture));
      return { success: true };
    });

    ipcMain.handle("set-main-window-input-region", (event, region) => {
      if (event.sender !== this.windowManager.mainWindow?.webContents) return null;
      return this.windowManager.setMainWindowInputRegion(region);
    });

    ipcMain.handle("get-main-window-horizontal-direction", () => {
      return this.windowManager.getMainWindowHorizontalDirection();
    });

    ipcMain.handle("resize-main-window", (event, sizeKey) => {
      return this.windowManager.resizeMainWindow(sizeKey);
    });

    ipcMain.handle("resize-assistant-window-to-content", (event, surfaceHeight) => {
      return this.windowManager.resizeAssistantWindowToContent(surfaceHeight);
    });

    // Counts changes to any key in Settings. A streaming socket keeps the count it
    // was opened under, so a start never reuses one authenticated before a change.
    let credentialGeneration = 0;
    let realtimeLimit = null;
    const saveSecretKey = (getter, saver, storeKey) => (event, key) => {
      if (typeof key !== "string") throw new TypeError("API key must be a string");
      // Committing an unedited key field saves the same value again.
      const changed = this.environmentManager[getter]() !== key;
      const result = this.environmentManager[saver](key);
      if (!changed) return result;
      credentialGeneration += 1;
      realtimeLimit = null;
      // Notify peers by setting name only; leave the editor's pending input alone.
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && win.webContents.id !== event.sender.id) {
          win.webContents.send("api-key-updated", storeKey);
        }
      }
      return result;
    };

    // The pill and control panel can both start before the old flag is cleared.
    let mistralUpgrade;
    ipcMain.handle("remove-disabled-mistral-key", () => {
      mistralUpgrade ??= this.environmentManager.removeDisabledMistralKey();
      return mistralUpgrade;
    });

    for (const k of BYOK_API_KEYS) {
      ipcMain.handle(`get-${k.base}-key`, () => this.environmentManager[k.get]());
      ipcMain.handle(`save-${k.base}-key`, saveSecretKey(k.get, k.save, k.storeKey));
    }

    // Sign in with ChatGPT: OpenAI cleanup runs on the user's ChatGPT plan.
    ipcMain.handle(
      "chatgpt-sign-in",
      serializeIpcError(() => chatgptAuth.signIn())
    );
    ipcMain.handle("chatgpt-sign-out", () => chatgptAuth.signOut());
    ipcMain.handle("chatgpt-status", () => chatgptAuth.status());
    ipcMain.handle("chatgpt-access-token", () => chatgptAuth.getAccessToken());
    chatgptAuth.onStatusChange((status) => broadcastToWindows("chatgpt-status-changed", status));
    ipcMain.handle("chatgpt-socket-warmup", (_event, prompt) =>
      chatgptResponsesSocket.warmup(prompt)
    );
    ipcMain.handle("chatgpt-socket-set-prompt", (_event, prompt) =>
      chatgptResponsesSocket.setPrompt(prompt)
    );
    ipcMain.handle("cancel-cleanup-reads", () => chatgptResponsesSocket.cancelReads());
    ipcMain.handle("chatgpt-socket-prefill", (_event, text, options) =>
      chatgptResponsesSocket.prefillTranscript(text, options)
    );
    ipcMain.handle("chatgpt-socket-early", (_event, text, options) =>
      chatgptResponsesSocket.sendEarly(text, options)
    );
    ipcMain.handle("chatgpt-socket-response", (event, body, timeoutMs, idleMs, recordingId) =>
      chatgptResponsesSocket
        .createResponse(
          body,
          timeoutMs,
          event.sender !== this.windowManager.mainWindow?.webContents,
          idleMs,
          event.sender === this.windowManager.mainWindow?.webContents ? recordingId : undefined
        )
        .then((result) => ({ success: true, ...result }))
        .catch((error) => ({ success: false, error: error.message, ...error.socketTiming }))
    );

    const ownerEndEvents = ["destroyed", "render-process-gone", "did-navigate"];
    const keepAudio = () =>
      this._retentionSettings.dataRetentionEnabled !== false &&
      this._retentionSettings.audioRetentionDays !== 0;
    // Text arrives first. Quit must also wait for the captured clip from this page.
    const expectAudio = ({ sender, senderFrame }, id) => {
      if (
        sender !== this.windowManager.mainWindow?.webContents ||
        !senderFrame ||
        sender.isDestroyed() ||
        senderFrame !== sender.mainFrame
      )
        return;
      if (!this._pendingAudio) {
        const ids = new Set();
        const { promise, resolve } = Promise.withResolvers();
        const close = () => {
          for (const name of ownerEndEvents) sender.off(name, close);
          this._pendingAudio = null;
          resolve();
        };
        for (const name of ownerEndEvents) sender.once(name, close);
        this._pendingAudio = {
          ids,
          done: promise,
          finish(id) {
            if (id == null || (ids.delete(id) && !ids.size)) close();
          },
        };
      }
      this._pendingAudio.ids.add(id);
    };

    handleWrite("db-save-transcription", async (event, text, rawText, options) => {
      // History can be turned off while dictation waits for a Dictionary write.
      if (
        this._retentionSettingsSynced &&
        !this._retentionSettings.dataRetentionEnabled &&
        isPillFrame(event)
      )
        return { success: true };
      const result = this.databaseManager.saveTranscription(text, rawText, {
        ...options,
        spooled: options?.spooled === true && isPillFrame(event),
        phoneState: undefined,
      });
      if (result?.success && result?.transcription) {
        broadcastToWindows("transcription-added", {
          ...result.transcription,
          revision: this.databaseManager.library.desktopRevision(),
        });
      }
      if (result?.success && options?.expectAudio && result.existing !== "complete" && keepAudio())
        expectAudio(event, result.id);
      return result;
    });

    handleWrite("db-sync-recording-spools", (event, change) => {
      if (isPillFrame(event)) this.databaseManager.syncRecordingSpools(change);
    });

    ipcMain.handle("db-get-transcriptions", async (event, limit = 50, options = {}) => {
      return this.databaseManager.getTranscriptions(limit, options);
    });

    ipcMain.handle("db-transcription-snapshot", (_event, limit, includeDiscarded) =>
      this.databaseManager.library.desktopSnapshot(limit, { includeDiscarded })
    );
    ipcMain.handle("db-get-transcription", (event, id) =>
      isSettingsFrame(event) ? this.databaseManager.getTranscriptionById(id) : null
    );
    handleWrite("db-clear-transcriptions", (_event, revision) => {
      const result = this.databaseManager.library.desktopClear(revision);
      if (result?.success) {
        this._invalidateSound();
        this.audioStorageManager.deleteAllAudio();
        broadcastToWindows("transcriptions-cleared", result);
      }
      return result;
    });

    handleWrite("db-delete-transcription", (_event, id, rev) => {
      return this._desktopWrite({ op: "history.delete", id, rev });
    });

    // Audio storage handlers
    const finishAudio = (id, emptyRev) => {
      try {
        if (emptyRev != null && this.databaseManager.removeEmptyRecording(id, emptyRev)) {
          broadcastToWindows("transcription-deleted", {
            id,
            revision: this.databaseManager.library.desktopRevision(),
          });
        }
      } finally {
        this._pendingAudio?.finish(id);
      }
    };
    // The renderer can also fail before the audio reaches this process.
    handleWrite("db-remove-empty-recording", (event, id, rev) => {
      if (isPillFrame(event)) finishAudio(id, rev);
    });

    handleWrite("save-transcription-audio", async (_event, id, audioBuffer, metadata) => {
      let unlinked = false;
      let emptyRev;
      try {
        const transcription = this.databaseManager.getTranscriptionById(id);
        // The row may have been deleted while the renderer read the recording.
        if (!transcription) return { success: false, code: "gone" };
        if (transcription.has_audio) return { success: true };
        if (transcription.status === "discarded" || transcription.error_code === "CRASH_RECOVERY")
          emptyRev = transcription.desktop_rev;
        if (!audioBuffer || !keepAudio()) return { success: false };
        unlinked = true;
        const result = this.audioStorageManager.saveAudio(
          id,
          Buffer.from(audioBuffer),
          transcription.timestamp
        );
        if (!result.success) return result;
        const linked = this.databaseManager.updateTranscriptionAudio(id, {
          hasAudio: 1,
          audioDurationMs: metadata?.durationMs || null,
          provider: metadata?.provider || null,
          model: metadata?.model || null,
          stt: metadata?.stt,
        });
        if (linked?.success === false) return linked;
        unlinked = false;
        emptyRev = null;
        const updated = this.databaseManager.getTranscriptionById(id);
        if (updated)
          broadcastToWindows("transcription-updated", {
            ...updated,
            revision: this.databaseManager.library.desktopRevision(),
          });
        // In the background, so the save does not wait for ffmpeg.
        this.audioStorageManager.compressAudio(result.path);
        return result;
      } finally {
        if (unlinked) this.audioStorageManager.deleteAudio(id);
        finishAudio(id, emptyRev);
      }
    });

    ipcMain.handle("merge-audio-segments", async (_event, segments) => {
      try {
        if (!Array.isArray(segments) || segments.length < 2 || segments.length > 100) {
          throw new Error("Invalid audio segment count");
        }
        const normalized = segments.map((segment) => {
          if (!segment?.buffer || typeof segment.mimeType !== "string") {
            throw new Error("Invalid audio segment");
          }
          return { buffer: Buffer.from(segment.buffer), mimeType: segment.mimeType };
        });
        const { mergeAudioSegments } = require("./ffmpegUtils");
        const buffer = await mergeAudioSegments(normalized);
        // Slice to a real ArrayBuffer: Buffers sent over IPC arrive as Uint8Array,
        // and pooled Buffers share a larger underlying allocation.
        return {
          success: true,
          buffer: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
          mimeType: "audio/webm",
        };
      } catch (error) {
        debugLogger.error("Failed to merge recovered audio segments", { error: error.message });
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("show-audio-in-folder", async (event, id) => {
      const filePath = this.audioStorageManager.getAudioPath(id);
      if (!filePath) return { success: false };
      shell.showItemInFolder(filePath);
      return { success: true };
    });

    ipcMain.on(
      "retention-settings-changed",
      createRetentionSettingsHandler({
        getCurrentSettings: () => this._retentionSettings,
        getOwner: () => this.windowManager.mainWindow?.webContents,
        hasSynced: () => this._retentionSettingsSynced,
        onSettingsChanged: (settings) => {
          this._retentionSettings = settings;
          this._retentionSettingsSynced = true;
          if (!keepAudio()) this._pendingAudio?.finish();
          this._runRetentionCleanup();
        },
      })
    );

    // Hotkey handlers run in main, while AudioManager owns the real lifecycle
    // in the dictation renderer. Only confirmed renderer state may change the
    // main-process recording gate; raw key presses are merely requests and can
    // be declined while a transcript is still being finalized.
    ipcMain.on("dictation-lifecycle-state-changed", (event, state, inputKind) => {
      const dictationWindow = this.windowManager.mainWindow;
      if (
        !dictationWindow ||
        dictationWindow.isDestroyed() ||
        event.sender !== dictationWindow.webContents
      ) {
        return;
      }
      this.windowManager.setDictationLifecycleState(state, inputKind);
    });

    ipcMain.on("dictation-audio-level-changed", (event, level) => {
      const dictationWindow = this.windowManager.mainWindow;
      if (
        !dictationWindow ||
        dictationWindow.isDestroyed() ||
        event.sender !== dictationWindow.webContents
      ) {
        return;
      }
      this.windowManager.setDictationAudioLevel(level);
    });

    // Dictionary handlers
    ipcMain.on("auto-learn-changed", (_event, enabled) => {
      // Both renderer windows re-sync this on mount — ignore same-value updates (#1080).
      const { changed, enabled: next } = applyAutoLearnSetting(this._autoLearnEnabled, enabled);
      if (!changed) return;
      this._autoLearnEnabled = next;
      if (!this._autoLearnEnabled) {
        this._autoLearnPaste = null;
        this.textEditMonitor?.stopMonitoring();
        if (this._autoLearnDebounceTimer) {
          clearTimeout(this._autoLearnDebounceTimer);
          this._autoLearnDebounceTimer = null;
        }
        this._autoLearnLatestData = null;
      }
      debugLogger.debug("[AutoLearn] Setting changed", { enabled: this._autoLearnEnabled });
    });

    ipcMain.handle("db-get-dictionary", async (event, legacy) => {
      const store = this.databaseManager.library;
      if (!isPillFrame(event)) return store.dictionarySnapshot();
      while (store.paste) await store.paste;
      const snapshot = store.initializeDictionary(legacy ?? []);
      broadcastToWindows("dictionary-updated", snapshot);
      return snapshot;
    });
    handleWrite("db-apply-dictionary-changes", async (_event, changes) => {
      const store = this.databaseManager.library;
      try {
        const write = store.desktopDictionary(changes);
        // Exclude manual removals before the next queued correction runs.
        const snapshot = write?.then ? await write : write;
        this._dictionaryChanged(snapshot, changes.remove);
        return snapshot;
      } catch {
        return { ...store.dictionarySnapshot(), success: false };
      }
    });

    ipcMain.handle("db-get-snippets", async () => {
      return this.databaseManager.getSnippets();
    });

    handleWrite("db-set-snippets", async (_event, snippets) => {
      if (!Array.isArray(snippets)) {
        throw new Error("snippets must be an array");
      }
      return this.databaseManager.setSnippets(snippets);
    });

    ipcMain.on("dictionary-toast-ended", (event, pasteId, words, reason) => {
      if (event.sender !== this.windowManager.mainWindow?.webContents) return;
      if (reason !== "closed" && reason !== "timed-out") return;
      if (typeof pasteId !== "string" || !/^[0-9a-f-]{36}$/i.test(pasteId)) return;
      if (!Array.isArray(words) || !words.every((word) => typeof word === "string")) return;
      this._logDictionaryEdit(pasteId, `toast-${reason}`, words);
    });

    ipcMain.handle("open-dictionary-word", async (event, word) => {
      if (event.sender !== this.windowManager.mainWindow?.webContents) return { success: false };
      if (typeof word !== "string" || !word.trim()) return { success: false };
      await this.windowManager.openDictionaryWord(word.trim());
      return { success: true };
    });

    ipcMain.handle("get-pending-dictionary-word", async () => {
      return this.windowManager?.consumePendingDictionaryWord() ?? null;
    });

    handleWrite("undo-learned-corrections", async (_event, words, pasteId) => {
      try {
        if (!Array.isArray(words) || words.length === 0) {
          return { success: false };
        }
        const validWords = words.filter((w) => typeof w === "string" && w.trim().length > 0);
        if (validWords.length === 0) {
          return { success: false };
        }
        const last = this._lastLearned;
        if (
          !last ||
          last.pasteId !== pasteId ||
          last.words.length !== validWords.length ||
          last.words.some((word, i) => word !== validWords[i])
        )
          return { success: false };
        const saveResult = this.databaseManager.library.undoLearned(last.undo);
        if (saveResult?.success === false) {
          debugLogger.debug("[AutoLearn] Undo failed to save dictionary", {
            error: saveResult.error,
          });
          return { success: false };
        }
        this._lastLearned = null;
        broadcastToWindows("dictionary-updated", { words: saveResult.words, d: saveResult.d });
        if (typeof pasteId === "string" && /^[0-9a-f-]{36}$/i.test(pasteId)) {
          if (this._autoLearnPaste?.id === pasteId) {
            for (const word of validWords) this._autoLearnPaste.excluded.add(word.toLowerCase());
          }
          this._logDictionaryEdit(pasteId, "undone", validWords, {
            removedCount: saveResult.removed,
          });
        }
        return { success: true };
      } catch (err) {
        debugLogger.debug("[AutoLearn] Undo failed", { error: err.message });
        return { success: false };
      }
    });

    // Agent conversation handlers
    handleWrite("db-create-agent-conversation", async (event, title) => {
      return this.databaseManager.createAgentConversation(title);
    });

    ipcMain.handle("db-get-agent-conversation", async (event, id) => {
      return this.databaseManager.getAgentConversation(id);
    });

    handleWrite("db-add-agent-message", async (event, conversationId, role, content, metadata) => {
      const result = this.databaseManager.addAgentMessage(conversationId, role, content, metadata);
      return result;
    });

    ipcMain.handle("export-dictionary", async (event, words) => {
      try {
        const { dialog } = require("electron");
        const fs = require("fs");

        const result = await dialog.showSaveDialog({
          defaultPath: "dictionary.txt",
          filters: [{ name: "Text", extensions: ["txt"] }],
        });

        if (result.canceled || !result.filePath) return { success: false };

        fs.writeFileSync(result.filePath, words.join("\n"), "utf-8");
        return { success: true };
      } catch (error) {
        debugLogger.error("Error exporting dictionary", { error: error.message }, "dictionary");
        return { success: false, error: error.message };
      }
    });

    // Upload on Home: the picked file becomes a failed row holding its audio,
    // so the renderer can run it through Retry like a failed dictation.
    ipcMain.handle("import-audio-file", async () => {
      const { dialog } = require("electron");
      const fs = require("fs");
      const os = require("os");
      const picked = await dialog.showOpenDialog({
        properties: ["openFile"],
        filters: [{ name: "Audio and Video Files", extensions: UPLOAD_AUDIO_EXTENSIONS }],
      });
      if (picked.canceled || !picked.filePaths.length) return { success: false };
      const webmPath = path.join(os.tmpdir(), `only-whispers-upload-${Date.now()}.webm`);
      try {
        await require("./ffmpegUtils").convertToWebm(picked.filePaths[0], webmPath);
        const store = this.databaseManager.library;
        while (store.paste) await store.paste;
        const saved = this.databaseManager.saveTranscription("", null, {
          status: "failed",
          errorMessage: "Uploaded file, not transcribed yet",
        });
        if (!saved?.success || !saved.transcription) throw new Error("Could not save the upload");
        const id = saved.transcription.id;
        const stored = this.audioStorageManager.saveAudio(
          id,
          fs.readFileSync(webmPath),
          saved.transcription.timestamp
        );
        if (!stored.success) throw new Error("Could not save the audio");
        this.databaseManager.updateTranscriptionAudio(id, {
          hasAudio: 1,
          audioDurationMs: null,
          provider: null,
          model: null,
        });
        const transcription = this.databaseManager.getTranscriptionById(id);
        const revision = this.databaseManager.library.desktopRevision();
        broadcastToWindows("transcription-added", { ...transcription, revision });
        return { success: true, transcription, revision };
      } catch (error) {
        debugLogger.warn("Audio upload failed", { error: error.message });
        return { success: false, error: error.message };
      } finally {
        fs.rmSync(webmPath, { force: true });
      }
    });

    ipcMain.handle("capture-selected-text", async (event, options = {}) => {
      if (!this.selectionManager) {
        return { status: "unavailable", code: "selection_manager_unavailable" };
      }
      return this.selectionManager.captureSelectedText({
        probeEditable: options.probeEditable === true,
      });
    });

    ipcMain.handle("replace-selected-text", async (event, sessionId, text, options = {}) => {
      if (!this.selectionManager) {
        return { success: false, code: "selection_manager_unavailable" };
      }
      return this.selectionManager.replaceSelectedText(sessionId, text, {
        restoreClipboard: options.restoreClipboard !== false,
        allowClipboardFallback: options.allowClipboardFallback === true,
        webContents: event.sender,
      });
    });

    ipcMain.handle("paste-at-captured-target", async (event, sessionId, text, options = {}) => {
      if (!this.selectionManager) {
        return { success: false, code: "selection_manager_unavailable" };
      }
      return this.selectionManager.pasteAtCapturedTarget(sessionId, text, {
        restoreClipboard: options.restoreClipboard !== false,
        allowClipboardFallback: options.allowClipboardFallback === true,
        webContents: event.sender,
      });
    });

    const pasteText = async (event, text, options) => {
      const mainWindow = this.windowManager?.mainWindow;
      const targetPid = this.textEditMonitor?.lastTargetPid || null;

      // The app from record start is not brought back to the front: the paste
      // goes to what has focus now (checked below).
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) {
        if (process.platform === "darwin") {
          mainWindow.hide();
          await new Promise((resolve) => setTimeout(resolve, 120));
          mainWindow.showInactive();
        } else {
          mainWindow.blur();
          // On Linux blur() leaves X focus on the pill, where the assistant panel
          // took it, so the paste would land in the panel.
          if (process.platform === "linux") this.windowManager.returnLinuxKeyboardFocus();
          await new Promise((resolve) => setTimeout(resolve, 80));
        }
      }

      // Paste only into the text field that has focus now. With no text field
      // in focus the text is not pasted; it stays in the history. With
      // fitToField the same probe reads a little text around the cursor.
      const focusCheckStart = Date.now();
      const withContext = options?.fitToField === true;
      const focus = this.selectionManager
        ? await this.selectionManager.isFocusWritable({ withContext })
        : true;
      const focusCheckMs = Date.now() - focusCheckStart;
      // Its two programs run side by side.
      const { targetMs: focusWindowMs, fieldMs: focusFieldMs } = focus.check ?? {};
      const focusTimes = { focusCheckMs, focusWindowMs, focusFieldMs };
      const logPasteRead = (letterReason, context, decision) => {
        if (!withContext || !focus.read) return;
        void writeFieldRead(app.getPath("userData"), {
          ...focus.read,
          ...recording(options),
          phase: "paste",
          atEpochMs: focusCheckStart,
          ms: focusCheckMs,
          focusWindowMs,
          focusFieldMs,
          appVersion: app.getVersion(),
          position: context ? cursorPosition(context) : null,
          beforeChars: context?.before.length ?? null,
          selectedChars: context?.selected.length ?? null,
          afterChars: context?.after.length ?? null,
          firstLetter: "undecided",
          letterReason,
          ...decision,
        }).catch((error) => debugLogger.warn("Could not save field timing", { code: error.code }));
      };
      if (withContext ? !focus.writable : !focus) {
        logPasteRead("no_field");
        this._pasteSteps = { ...recording(options), ...focusTimes, pasteHelperMs: 0 };
        debugLogger.warn(
          "No text field in focus, paste skipped",
          {
            ...recording(options),
            reason: "no-text-field",
            focusCheckMs,
            ...focus.check,
          },
          "clipboard"
        );
        return { success: true, pasted: false, reason: "no-text-field" };
      }
      const pasteStart = Date.now();

      // Fit the first letter, spacing and the final period to the field. Without that text,
      // smart spacing (#856) appends a trailing space so the next paste's
      // leading space self-corrects the gap.
      let textToPaste = applySmartSpacing(text);
      if (withContext && focus.context) {
        const isEnglishWord = fieldWordChecks()?.isEnglishWord ?? null;
        const context = normalizeFieldContext(focus.context, { checkLanguage: false });
        // "Hi Priya, " has only a name that the spell check does not know.
        const isEnglishOrName = (word) => /^[A-Z]/.test(word) || isEnglishWord(word);
        // The spell check loads a few seconds after the start. Until then the capital stays.
        const language = isEnglishWord
          ? normalizeFieldContext(focus.context, { isEnglishWord: isEnglishOrName }).status
          : "not_ready";
        const matchSelection =
          language === "other_language" &&
          (focus.read?.rangeCount ?? 1) === 1 &&
          replacesLowercaseWord(text, context);
        const decision = {};
        const fitted =
          language === "ok" || matchSelection
            ? fitFirstLetter(text, context, isEnglishWord, this._getDictionarySafe(), {
                decision,
                matchSelection,
              })
            : text;
        logPasteRead(language, context, decision);
        textToPaste = fitToField(fitted, context, isEnglishWord);
      } else logPasteRead("no_context");

      let pasteResult;
      try {
        pasteResult = await this.clipboardManager.pasteText(textToPaste, {
          ...options,
          onlyWindow: focus.window,
          webContents: event.sender,
          silentAccessibilityCheck: true,
        });
        if (pasteResult?.reason === "other-window") {
          debugLogger.warn(
            "Another window came to the front, paste skipped",
            {
              ...recording(options),
              reason: "other-window",
              processName: pasteResult.processName,
            },
            "clipboard"
          );
        }
        // The split of the renderer's "Paste timing".
        this._pasteSteps = {
          ...recording(options),
          ...focusTimes,
          pasteHelperMs: Date.now() - pasteStart,
        };
        debugLogger.info("Paste steps timing", this._pasteSteps, "performance");
      } catch (error) {
        if (error?.code !== "ACCESSIBILITY_PERMISSION_REQUIRED" || error.clipboardCopied !== true) {
          throw error;
        }
        return {
          success: false,
          pasted: false,
          code: "ACCESSIBILITY_PERMISSION_REQUIRED",
          clipboardCopied: true,
        };
      }
      const pasted = pasteResult?.pasted !== false;
      debugLogger.debug("[AutoLearn] Paste completed", {
        autoLearnEnabled: this._autoLearnEnabled,
        hasMonitor: !!this.textEditMonitor,
        targetPid,
        pasted,
      });
      if (pasted && this.textEditMonitor && this._autoLearnEnabled) {
        // Undo or removing a word should last for this paste, including pending edits.
        const paste = {
          id: crypto.randomUUID(),
          excluded: new Set(),
          edits: 0,
          startPending: true,
        };
        this._autoLearnPaste = paste;
        this.textEditMonitor.stopMonitoring();
        this._logDictionaryEdit(paste.id, "monitor-requested", [], { pastedChars: text.length });
        setTimeout(() => {
          if (this._autoLearnPaste !== paste) return;
          paste.startPending = false;
          try {
            // The text as pasted, so the diff does not count the fit as an edit.
            this.textEditMonitor.startMonitoring(textToPaste.trim(), 30000, { targetPid });
          } catch (err) {
            debugLogger.debug("[AutoLearn] Failed to start monitoring", { error: err.message });
          }
        }, 500);
      }
      // ClipboardManager returns `restoreComplete` so main-process callers can
      // serialize subsequent clipboard work behind its delayed restore. A
      // Promise cannot cross Electron's IPC boundary, though, and renderer
      // callers need to know whether text was pasted, but not the delayed
      // clipboard restoration promise. Successful platform paths predate the
      // explicit `pasted` outcome; only the clipboard-only fallback and a held-back paste (held
      // modifiers, another window or a missing or failed wl-copy, which carries a `reason`) set false.
      return {
        success: true,
        pasted,
        ...(pasteResult?.clipboardCopied && { clipboardCopied: true }),
        ...(pasteResult?.reason ? { reason: pasteResult.reason } : {}),
      };
    };
    // One at a time, the focus check too. Else a slow check puts a text after a newer one.
    let lastPaste = Promise.resolve();
    ipcMain.handle("paste-text", (...args) => {
      const paste = lastPaste.then(() => pasteText(...args));
      lastPaste = paste.catch(() => {});
      return paste;
    });

    ipcMain.handle("check-accessibility-permission", async (_event, silent = false) => {
      return this.clipboardManager.checkAccessibilityPermissions(silent);
    });

    ipcMain.handle("read-clipboard", async (event) => {
      return this.clipboardManager.readClipboard();
    });

    ipcMain.handle("write-clipboard", async (event, text) => {
      // Wait for a running paste, or it would paste this text.
      return this.clipboardManager.runClipboardOperation(() =>
        this.clipboardManager.writeClipboard(text, event.sender)
      );
    });

    ipcMain.handle("check-paste-tools", async () => {
      return this.clipboardManager.checkPasteTools();
    });

    // Voice drafts (chat input): persist a recorded buffer so the file-based
    // transcription pipeline (all providers) can consume it, then delete it.
    ipcMain.handle("save-temp-audio", async (_event, buffer) => {
      const tempPath = path.join(
        os.tmpdir(),
        `only-whispers-voice-draft-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.webm`
      );
      fs.writeFileSync(tempPath, Buffer.from(buffer));
      return { success: true, path: tempPath };
    });

    ipcMain.handle("delete-temp-audio", async (_event, tempPath) => {
      // Only files this handler family created are deletable.
      const resolved = path.resolve(tempPath);
      const validPrefix = path.join(os.tmpdir(), "only-whispers-voice-draft-");
      if (!resolved.startsWith(validPrefix)) {
        return { success: false, error: "Invalid temp path" };
      }
      try {
        fs.unlinkSync(resolved);
      } catch {
        // Already gone — fine.
      }
      return { success: true };
    });

    ipcMain.handle("update-hotkey", async (event, hotkey) => {
      return await this.windowManager.updateHotkey(hotkey);
    });

    ipcMain.handle("set-hotkey-listening-mode", async (event, enabled) => {
      if (enabled) {
        const captureWindow = BrowserWindow.fromWebContents(event.sender);
        // Only the control panel owns editable hotkey fields. Refocusing the
        // sender before the idempotence check also repairs a stale capture-mode
        // flag after Windows has moved foreground focus to another window.
        if (captureWindow === this.windowManager.controlPanelWindow) {
          focusWindowsHotkeyCaptureWindow(captureWindow);
        }
      }
      if (this._hotkeyCaptureMode === enabled) return { success: true, skipped: true };
      this._hotkeyCaptureMode = enabled;
      this.windowManager.setHotkeyListeningMode(enabled);
      ipcMain.emit("hotkey-listening-mode-changed", null, enabled);
      const hotkeyManager = this.windowManager.hotkeyManager;

      // Restore from slot state only. A freshly captured hotkey is registered by
      // its own update IPC (invoked before this one); re-binding it here would
      // overwrite the primary on DE backends or leak untracked registrations.
      const effectiveHotkey = hotkeyManager.getCurrentHotkey();

      const {
        isGlobeLikeHotkey,
        isModifierOnlyHotkey,
        isRightSideModifier,
        isMouseButtonHotkey,
      } = require("./hotkeyManager");
      const usesNativeListener = (hotkey) =>
        !hotkey ||
        isGlobeLikeHotkey(hotkey) ||
        isMouseButtonHotkey(hotkey) ||
        isModifierOnlyHotkey(hotkey) ||
        isRightSideModifier(hotkey);

      if (enabled) {
        // Entering capture mode — unregister ALL slots so none intercept keypresses.
        // Dictation is always active; the voice assistant may or may not be set.
        const allSlots = hotkeyManager.slots;
        for (const [slot, info] of allSlots) {
          // Native-listener entries (null accelerator) are handled by stopping
          // the key listeners below.
          for (const accel of info?.accelerators || []) {
            if (!accel) continue;
            debugLogger.log(
              `[IPC] Unregistering globalShortcut "${accel}" (slot "${slot}") for capture mode`
            );
            const { globalShortcut } = require("electron");
            try {
              globalShortcut.unregister(accel);
            } catch {}
          }
        }

        // On Windows, stop the Windows key listener
        if (process.platform === "win32" && this.windowsKeyManager) {
          debugLogger.log("[IPC] Stopping Windows key listener for hotkey capture mode");
          this.windowsKeyManager.stop();
        }

        // On Linux, stop the Linux key listener
        if (process.platform === "linux" && this.linuxKeyManager) {
          debugLogger.log("[IPC] Stopping Linux key listener for hotkey capture mode");
          this.linuxKeyManager.stop();
        }

        // On GNOME, unregister all native keybindings during capture
        if (hotkeyManager.isUsingGnome() && hotkeyManager.gnomeManager) {
          await hotkeyManager.gnomeManager.unregisterPushToTalk();
          for (const slot of [...hotkeyManager.gnomeManager.registeredSlots]) {
            debugLogger.log(
              `[IPC] Unregistering GNOME keybinding (slot "${slot}") for capture mode`
            );
            await hotkeyManager.gnomeManager.unregisterKeybinding(slot).catch((err) => {
              debugLogger.warn(`[IPC] Failed to unregister GNOME slot "${slot}":`, err.message);
            });
          }
        }

        // On Hyprland Wayland, unregister the keybinding during capture
        if (hotkeyManager.isUsingHyprland() && hotkeyManager.hyprlandManager) {
          debugLogger.log("[IPC] Unregistering Hyprland keybinding for hotkey capture mode");
          const unregistered = await hotkeyManager.hyprlandManager
            .unregisterKeybinding()
            .catch((err) => {
              debugLogger.warn("[IPC] Failed to unregister Hyprland keybinding:", err.message);
              return false;
            });
          if (!unregistered) {
            debugLogger.warn("[IPC] Hyprland keybinding remained active during capture");
          }
        }
      } else {
        // Exiting capture mode - re-register globalShortcut if not already registered
        // Skip for KDE/GNOME/Hyprland — updateHotkey handles re-registration via native path
        const usesNativePath =
          hotkeyManager.isUsingKDE() ||
          hotkeyManager.isUsingGnome() ||
          hotkeyManager.isUsingHyprland();
        if (!usesNativePath) {
          const { globalShortcut } = require("electron");
          // Re-register every globalShortcut-backed dictation hotkey (the slot
          // may hold several).
          for (const hk of hotkeyManager.getSlotHotkeys("dictation")) {
            if (!hk || usesNativeListener(hk)) continue;
            const accelerator = hk;
            if (!globalShortcut.isRegistered(accelerator)) {
              debugLogger.log(
                `[IPC] Re-registering globalShortcut "${accelerator}" after capture mode`
              );
              const callback = this.windowManager.createHotkeyCallback();
              const registered = globalShortcut.register(accelerator, () => callback(hk));
              if (!registered) {
                debugLogger.warn(
                  `[IPC] Failed to re-register globalShortcut "${accelerator}" after capture mode`
                );
              }
            }
          }
        }

        // Re-sync native key listeners (Windows/Linux) across all hotkey slots now
        // that capture is done. Idempotent — reads the current slot hotkeys.
        this.windowManager.reconcileNativeKeyListeners();

        // On GNOME, re-register the keybinding with the effective hotkey
        if (hotkeyManager.isUsingGnome() && hotkeyManager.gnomeManager && effectiveHotkey) {
          debugLogger.log(
            `[IPC] Re-registering GNOME keybinding "${effectiveHotkey}" after capture mode`
          );
          await hotkeyManager.registerGnomeDictationHotkey(
            effectiveHotkey,
            this.windowManager.createHotkeyCallback()
          );
        }

        // On Hyprland Wayland, re-register the keybinding with the effective hotkey
        if (hotkeyManager.isUsingHyprland() && hotkeyManager.hyprlandManager && effectiveHotkey) {
          debugLogger.log(
            `[IPC] Re-registering Hyprland keybinding "${effectiveHotkey}" after capture mode`
          );
          await hotkeyManager.hyprlandManager.registerKeybinding(
            effectiveHotkey,
            this.windowManager.getActivationMode() === "push"
          );
        }

        // On KDE (X11 or Wayland), re-register the keybinding with the effective hotkey
        if (hotkeyManager.isUsingKDE() && hotkeyManager.kdeManager && effectiveHotkey) {
          debugLogger.log(
            `[IPC] Re-registering KDE keybinding "${effectiveHotkey}" after capture mode`
          );
          const callback = this.windowManager.createHotkeyCallback();
          const result = await hotkeyManager.kdeManager.registerKeybinding(
            effectiveHotkey,
            "dictation",
            callback,
            this.windowManager.getActivationMode() === "push"
          );
          if (result !== true) {
            debugLogger.warn(
              `[IPC] Failed to re-register KDE keybinding "${effectiveHotkey}" after capture mode`,
              { result }
            );
          }
        }

        // Re-register non-dictation slots (voice assistant) that were unregistered on capture enter
        for (const [slot, info] of hotkeyManager.slots) {
          const hotkeys = info?.hotkeys || [];
          if (slot === "dictation" || slot === "cancel" || hotkeys.length === 0 || !info?.callback)
            continue;
          debugLogger.log(
            `[IPC] Re-registering slot "${slot}" ("${hotkeys.join(", ")}") after capture mode`
          );
          const result = await hotkeyManager
            .registerSlot(slot, hotkeys, info.callback)
            .catch((err) => {
              debugLogger.warn(`[IPC] Failed to re-register slot "${slot}":`, err.message);
              return { success: false };
            });
          if (!result.success) {
            debugLogger.warn(`[IPC] Slot "${slot}" was not restored after capture`);
          }
        }
      }

      return { success: true };
    });

    ipcMain.handle("get-hotkey-mode-info", async (_event, requestedHotkey) => {
      const hotkeyManager = this.windowManager.hotkeyManager;
      const hotkey =
        typeof requestedHotkey === "string" && requestedHotkey.trim()
          ? requestedHotkey.split(",")[0].trim()
          : hotkeyManager.getCurrentHotkey();
      const isUsingNativeShortcut = this.windowManager.isUsingNativeShortcutHotkeys();
      const supportsPushToTalk = hotkeyManager.supportsPushToTalk(hotkey);

      return {
        isUsingGnome: this.windowManager.isUsingGnomeHotkeys(),
        isUsingHyprland: this.windowManager.isUsingHyprlandHotkeys(),
        isUsingKDE: this.windowManager.isUsingKDEHotkeys(),
        isUsingNativeShortcut,
        supportsPushToTalk,
        pushToTalkUnavailableReason: supportsPushToTalk
          ? null
          : hotkeyManager.getPushToTalkUnavailableReason(hotkey),
        // Lets the renderer show the setup box outside push mode, where the
        // disabled-Hold tooltip is the only other place this surfaces. Desktop
        // backends see their own hotkeys, so access matters only without one.
        linuxInputAccessDenied:
          hotkeyManager.reliesOnLinuxKeyListener() &&
          hotkeyManager.nativeListenerProbe().reason === "input_access_denied",
      };
    });

    ipcMain.handle("get-hyprland-config-status", async () => {
      if (!this.windowManager.isUsingHyprlandHotkeys()) return null;
      return this.windowManager.getHyprlandConfigStatus();
    });

    ipcMain.handle("register-cancel-hotkey", async (event, key) => {
      const hotkeyManager = this.windowManager.hotkeyManager;
      const mainWindow = this.windowManager.mainWindow;
      return hotkeyManager.registerSlot("cancel", key, () => {
        mainWindow?.webContents?.send("cancel-hotkey-pressed");
      });
    });

    ipcMain.handle("unregister-cancel-hotkey", async () => {
      this.windowManager.hotkeyManager.unregisterSlot("cancel");
      return { success: true };
    });

    ipcMain.handle("start-control-panel-drag", async () => {
      return await this.windowManager.startControlPanelDrag();
    });

    ipcMain.handle("stop-control-panel-drag", async () => {
      return await this.windowManager.stopControlPanelDrag();
    });

    ipcMain.handle("open-external", async (event, url) => {
      try {
        const { protocol } = new URL(url);
        if (!["http:", "https:", "mailto:"].includes(protocol)) {
          return { success: false, error: `Blocked URL scheme: ${protocol}` };
        }
        await openExternalUrl(url);
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("get-local-model-status", () => localModel.getLocalModelStatus());
    ipcMain.handle("warm-local-model", (_event, details) => localModel.warmLocalModel(details));
    ipcMain.handle("download-local-model", () => localModel.downloadLocalModel());

    const isSettingsFrame = ({ sender, senderFrame }) =>
      sender === this.windowManager.controlPanelWindow?.webContents &&
      senderFrame &&
      senderFrame === sender.mainFrame;
    ipcMain.handle("get-local-cleanup-status", (event) =>
      isSettingsFrame(event) ? localModel.getLocalCleanupStatus() : null
    );
    ipcMain.handle("download-local-cleanup", (event) =>
      isSettingsFrame(event) ? localModel.downloadLocalCleanup() : null
    );
    ipcMain.handle("remove-local-cleanup", async (event) => {
      if (!isSettingsFrame(event)) return null;
      // OpenAI ended the login before. Now the user chose no cleanup, so the setup
      // window must not ask for a new sign-in.
      if ((await chatgptAuth.status()).expired) await chatgptAuth.signOut();
      return localModel.removeLocalCleanup();
    });

    // The page sends only the history id. A file that is missing or whose real
    // place is outside the audio folder counts as not found.
    const findRecording = (id) => {
      try {
        const filePath = this.audioStorageManager.getAudioPath(id);
        const audioDir = fs.realpathSync(this.audioStorageManager.audioDir);
        return path.dirname(fs.realpathSync(filePath)) === audioDir ? filePath : null;
      } catch {
        return null;
      }
    };
    ipcMain.handle("open-transcription-audio", async (event, id) => {
      if (!isSettingsFrame(event)) return null;
      const filePath = findRecording(id);
      if (!filePath) return { success: false };
      const opening = shell.openPath(filePath);
      // On Linux, Electron opens the file but never answers.
      const error = process.platform === "linux" ? "" : await opening;
      if (!error) return { success: true };
      debugLogger.warn("Could not open a recording", { id, error }, "audio-storage");
      return { success: false, openFailed: true };
    });
    ipcMain.handle("copy-transcription-audio-path", async (event, id) => {
      if (!isSettingsFrame(event)) return null;
      const filePath = findRecording(id);
      if (!filePath) return { success: false };
      // Wait for a running paste, or it would paste this path.
      return this.clipboardManager.runClipboardOperation(() =>
        this.clipboardManager.writeClipboard(filePath, event.sender)
      );
    });

    // What the setup window needs besides the model and sign-in statuses.
    ipcMain.handle("get-setup-state", () => {
      const key = this.environmentManager.getMistralKey();
      return {
        mistralKey: key ? (mistralKeyAnswers.get(key) ?? "unchecked") : "none",
        dictating: this.windowManager.isDictationActive(),
      };
    });

    ipcMain.handle("get-plugins", (event) =>
      isSettingsFrame(event) ? this.pluginManager.list() : null
    );
    ipcMain.handle("turn-on-plugin", (event, id) =>
      isSettingsFrame(event) ? this.pluginManager.turnOn(id) : null
    );
    ipcMain.handle("turn-off-plugin", (event, id) =>
      isSettingsFrame(event) ? this.pluginManager.turnOff(id) : null
    );
    ipcMain.handle("set-plugin-hotkey", (event, id, hotkeyId, key) =>
      isSettingsFrame(event) ? this.pluginManager.setHotkey(id, hotkeyId, key) : null
    );
    ipcMain.handle("get-plugin-page", (event, id) =>
      isSettingsFrame(event) ? this.pluginManager.getPage(id) : null
    );
    ipcMain.handle("choose-plugin-target", (event, id, target) =>
      isSettingsFrame(event) ? this.pluginManager.choose(id, target) : null
    );
    ipcMain.handle("call-plugin-page", (event, id, message) =>
      isSettingsFrame(event) ? this.pluginManager.callPage(id, message) : null
    );
    ipcMain.handle("open-plugins-folder", async (event) => {
      if (!isSettingsFrame(event)) return;
      fs.mkdirSync(this.pluginManager.root, { recursive: true });
      await shell.openPath(this.pluginManager.root);
    });

    ipcMain.handle("get-phone-dictation", (event) =>
      isSettingsFrame(event) ? this.phoneDictation.getState() : null
    );
    ipcMain.handle("get-phone-import", (event) =>
      isSettingsFrame(event) ? this.phoneLibrary.approval() : null
    );
    ipcMain.handle("answer-phone-import", (event, id, allow) =>
      isSettingsFrame(event) && typeof allow === "boolean"
        ? this.phoneLibrary.answer(id, allow)
        : false
    );
    ipcMain.handle("set-phone-dictation-enabled", (event, enabled) =>
      isSettingsFrame(event) ? this.phoneDictation.setEnabled(enabled === true) : null
    );
    ipcMain.handle("allow-phone-in-firewall", (event) =>
      isSettingsFrame(event) ? this.phoneDictation.allowInFirewall() : null
    );
    ipcMain.handle("remove-phone", (event, id, generation) =>
      isSettingsFrame(event) && typeof generation === "string"
        ? this.phoneDictation.removePhone(id, generation)
        : null
    );
    ipcMain.handle("start-phone-pairing", (event) =>
      isSettingsFrame(event) ? this.phoneDictation.startPairing() : null
    );
    ipcMain.handle("stop-phone-pairing", (event) =>
      isSettingsFrame(event) ? this.phoneDictation.stopPairing() : null
    );
    ipcMain.handle("answer-phone-digits", (event, digits, isEqual) =>
      isSettingsFrame(event)
        ? this.phoneDictation.answerDigits(String(digits), isEqual === true)
        : null
    );

    const isPillFrame = (event) =>
      event.sender === this.windowManager.mainWindow?.webContents &&
      event.senderFrame &&
      event.senderFrame === event.sender.mainFrame;
    ipcMain.handle("send-to-plugin", (event, plugin, text) =>
      isPillFrame(event) ? this.pluginManager.send(plugin, text) : null
    );

    ipcMain.handle("phone-text-cleaned", (event, id, text, failed, cleanupMessageKey) => {
      if (!isPillFrame(event) || typeof text !== "string") return;
      const result = { text, failed: failed === true };
      if (
        result.failed &&
        [
          "hooks.audioRecording.errorDescriptions.localCleanupFailed",
          "hooks.audioRecording.errorDescriptions.cleanupChangedText",
        ].includes(cleanupMessageKey)
      ) {
        result.cleanupMessageKey = cleanupMessageKey;
      }
      this._phoneTexts.get(id)?.resolve(result);
      this._phoneTexts.delete(id);
    });

    // Dictation (the pill window) and Retry or upload (the control panel) clean up locally.
    const isCleanupFrame = (event) => isSettingsFrame(event) || isPillFrame(event);
    ipcMain.handle("local-cleanup-ready", (event) =>
      isCleanupFrame(event) ? localModel.isLocalCleanupReady() : false
    );
    const isCleanupPrompt = (systemPrompt, text, examples) =>
      typeof systemPrompt === "string" &&
      typeof text === "string" &&
      Array.isArray(examples) &&
      examples.every(
        (turn) =>
          (turn?.role === "user" || turn?.role === "assistant") && typeof turn.content === "string"
      ) &&
      systemPrompt.length +
        text.length +
        examples.reduce((n, turn) => n + turn.content.length, 0) <=
        65536;
    const cleanTurns = (examples) => examples.map(({ role, content }) => ({ role, content }));
    ipcMain.handle("local-cleanup-warmup", (event, systemPrompt, examples = []) => {
      if (!isCleanupFrame(event)) return;
      if (isCleanupPrompt(systemPrompt, "", examples)) {
        localModel.warmLocalCleanup(systemPrompt, cleanTurns(examples));
      } else {
        localModel.warmLocalCleanup(null);
      }
    });
    // The X on the pill also ends the local model's work, or the next dictation waits behind it.
    let dictationCleanup;
    ipcMain.handle("cancel-local-cleanup", (event) => {
      if (isPillFrame(event)) dictationCleanup?.abort();
    });
    ipcMain.handle("local-cleanup-request", async (event, systemPrompt, text, options) => {
      const budgetText = options?.budgetText;
      const examples = options?.examples ?? [];
      if (
        !isCleanupFrame(event) ||
        !isCleanupPrompt(systemPrompt, text, examples) ||
        (budgetText !== undefined && typeof budgetText !== "string")
      ) {
        return { success: false, error: "Local cleanup request refused." };
      }
      const phoneText = options?.phoneTextId && this._phoneTexts.get(options.phoneTextId);
      if (options?.phoneTextId && !phoneText) {
        return { success: false, error: "The phone dictation was cancelled." };
      }
      let cancel = phoneText?.signal;
      if (!cancel && isPillFrame(event)) {
        dictationCleanup = new AbortController();
        cancel = dictationCleanup.signal;
      }
      const ready = !!localModel.isLocalCleanupReady();
      const model = localModel.localCleanupModel();
      const ngram = localModel.localCleanupNgram();
      try {
        return {
          success: true,
          ready,
          model,
          ngram,
          text: await localModel.cleanLocally(systemPrompt, text, {
            ...recording(options),
            budgetText,
            examples: cleanTurns(examples),
            json: options?.json === true,
            startedAt: Number.isSafeInteger(options?.startedAt) ? options.startedAt : undefined,
            cancel,
            priority: phoneText?.priority,
          }),
        };
      } catch (error) {
        const timedOut = error.name === "TimeoutError";
        return { success: false, ready, model, ngram, timedOut, error: error.message };
      }
    });

    const localRecordingOwners = new WeakMap();
    const recordingOwner = ({ sender, senderFrame }, id) => {
      if (
        sender !== this.windowManager.mainWindow?.webContents ||
        !senderFrame ||
        senderFrame !== sender.mainFrame ||
        !Number.isSafeInteger(id) ||
        id <= 0
      ) {
        return null;
      }

      let owner = localRecordingOwners.get(sender);
      if (!owner) {
        // IDs increase within one page. A late chunk must never open an older recording.
        owner = { lastId: 0, active: null };
        localRecordingOwners.set(sender, owner);
        const dispose = () => {
          const job = owner.active;
          owner.active = null;
          job?.session.cancel();
          localRecordingOwners.delete(sender);
          for (const name of ownerEndEvents) sender.off(name, dispose);
        };
        for (const name of ownerEndEvents) sender.once(name, dispose);
      }
      return owner;
    };
    const cancelLocalRecording = (owner, id) => {
      const job = owner.active;
      owner.lastId = Math.max(owner.lastId, id);
      if (job?.id === id) {
        owner.active = null;
        job.session.cancel();
      }
    };
    ipcMain.handle("write-local-recording-chunk", async (event, id, bytes, early, recordingId) => {
      const owner = recordingOwner(event, id);
      if (!owner) return false;
      let job = owner.active;
      if (
        !(bytes instanceof ArrayBuffer || bytes instanceof Uint8Array) ||
        !bytes.byteLength ||
        bytes.byteLength > 1024 * 1024 ||
        (job && (job.id !== id || job.pending || job.finishing))
      ) {
        cancelLocalRecording(owner, id);
        return false;
      }
      try {
        if (!job) {
          if (id <= owner.lastId) return false;
          owner.lastId = id;
          job = {
            id,
            session: localModel.startLocalRecording(early, recordingId),
            pending: null,
            finishing: false,
          };
          owner.active = job;
        }
        // Allow only one write request at a time.
        job.pending = job.session.write(Buffer.from(bytes));
        await job.pending;
        return owner.active === job;
      } catch {
        if (owner.active === job) cancelLocalRecording(owner, id);
        return false;
      } finally {
        if (job) job.pending = null;
      }
    });
    ipcMain.handle("finish-local-recording", async (event, id, stopEpochMs) => {
      const owner = recordingOwner(event, id);
      const job = owner?.active;
      if (!job || job.id !== id || job.finishing) {
        if (owner) owner.lastId = Math.max(owner.lastId, id);
        return null;
      }
      job.finishing = true;
      try {
        await job.pending;
        if (owner.active !== job) return null;
        const result = await job.session.finish(stopEpochMs);
        return owner.active === job ? { source: "parakeet", ...result } : null;
      } catch (error) {
        if (owner.active === job) cancelLocalRecording(owner, id);
        // The model heard all of it, so the saved file would give the same answer.
        return error?.code === "NO_TRANSCRIPT" ? ipcErrorFields(error) : null;
      } finally {
        if (owner.active === job) owner.active = null;
      }
    });
    ipcMain.handle("cancel-local-recording", (event, id) => {
      const owner = recordingOwner(event, id);
      if (owner) cancelLocalRecording(owner, id);
    });
    ipcMain.handle("transcribe-live-text", async (event, id) => {
      const owner = recordingOwner(event, id);
      const job = owner?.active;
      if (!job || job.id !== id || job.finishing) return null;
      const result = await job.session.draft();
      return owner.active === job && !job.finishing ? result : null;
    });

    const pendingDictations = new Map();
    ipcMain.handle("cancel-batch-dictation", (event, requestId) => {
      const job = pendingDictations.get(requestId);
      if (job && job.sender === event.sender) job.controller.abort();
    });
    ipcMain.handle(
      "proxy-mistral-transcription",
      serializeIpcError(
        async (event, { audioBuffer, model, contextBias, preferLocal, requestId, recordingId }) => {
          const controller = new AbortController();
          if (requestId) pendingDictations.set(requestId, { controller, sender: event.sender });
          try {
            return await transcribeRecording(
              Buffer.from(audioBuffer),
              this.environmentManager.getMistralKey(),
              model,
              contextBias,
              preferLocal,
              controller.signal,
              (provider) => {
                if (requestId && !controller.signal.aborted && !event.sender.isDestroyed()) {
                  event.sender.send("batch-dictation-provider", requestId, provider);
                }
              },
              recordingId
            );
          } finally {
            if (requestId) pendingDictations.delete(requestId);
          }
        }
      )
    );

    ipcMain.handle("get-dictation-key", async () => {
      return this.environmentManager.getDictationKey();
    });

    ipcMain.handle("save-dictation-key", async (event, key) => {
      return this.environmentManager.saveDictationKey(key);
    });

    ipcMain.handle("get-active-dictation-key", async () => {
      const hotkeys = this.windowManager?.hotkeyManager?.getSlotHotkeys?.("dictation") ?? [];
      return hotkeys.length > 0 ? hotkeys.join(",") : null;
    });

    ipcMain.handle("get-effective-default-hotkey", async () => {
      return this.windowManager?.hotkeyManager?.getEffectiveDefaultHotkey() ?? null;
    });

    // The mode in effect: startup can fall back to Tap for this session while
    // the saved preference stays Hold for the next launch.
    ipcMain.handle("get-activation-mode", async () => {
      return this.windowManager.getActivationMode();
    });

    ipcMain.handle("get-ui-language", async () => {
      return this.environmentManager.getUiLanguage();
    });

    ipcMain.handle("set-ui-language", async (event, language) => {
      const result = this.environmentManager.saveUiLanguage(language);
      process.env.UI_LANGUAGE = result.language;
      changeLanguage(result.language);
      this.windowManager?.refreshLocalizedUi?.();
      this.getTrayManager?.()?.updateTrayMenu?.();
      return { success: true, language: result.language };
    });

    ipcMain.handle("save-all-keys-to-env", async () => {
      return this.environmentManager.saveAllKeysToEnvFile();
    });

    ipcMain.handle("sync-startup-preferences", async () => {
      const setVars = {};
      const clearVars = [];

      // TODO: drop legacy REASONING_PROVIDER / LOCAL_REASONING_MODEL clears once
      // the read fallback is removed (~2 releases after this lands).
      clearVars.push("REASONING_PROVIDER", "LOCAL_REASONING_MODEL");

      // Local cleanup models are gone too; clear the startup pre-warm keys and
      // GPU pack flags that older builds saved.
      clearVars.push(
        "CLEANUP_PROVIDER",
        "LOCAL_CLEANUP_MODEL",
        "DICTATION_AGENT_PROVIDER",
        "LOCAL_DICTATION_AGENT_MODEL",
        "LLAMA_GPU_BACKEND",
        "LLAMA_VULKAN_ENABLED"
      );

      this._syncStartupEnv(setVars, clearVars);
    });

    ipcMain.handle("get-log-level", async () => {
      return debugLogger.getLevel();
    });

    ipcMain.on("log-dictation-progress", (event, entry) => {
      if (event.sender !== this.windowManager.mainWindow?.webContents) return;
      progress(entry?.stage, entry?.recordingId, entry?.atEpochMs);
    });

    ipcMain.on("log-start-timing", (event, entry) => {
      if (event.sender !== this.windowManager.mainWindow?.webContents) return;
      void writeStartTiming(app.getPath("userData"), entry).catch((error) => {
        debugLogger.warn("Could not save start timing", { code: error.code });
      });
    });

    ipcMain.on("log-cleanup-outcome", (event, entry) => {
      if (event.sender !== this.windowManager.mainWindow?.webContents) return;
      void writeCleanupOutcome(app.getPath("userData"), entry).catch((error) => {
        debugLogger.warn("Could not save cleanup outcome", { code: error.code });
      });
    });

    ipcMain.on("log-dictation-timing", (event, entry) => {
      if (event.sender !== this.windowManager.mainWindow?.webContents) return;
      // Add the steps of this recording's paste. With the rest they add up to pasteMs.
      const steps = this._pasteSteps;
      const split = entry?.recordingId &&
        steps?.recordingId === entry.recordingId && {
          ...steps,
          pasteRestMs: entry.pasteMs - steps.focusCheckMs - steps.pasteHelperMs,
        };
      void writeDictationTiming(app.getPath("userData"), { ...entry, ...split }).catch(() => {});
    });

    ipcMain.handle("app-log", async (event, entry) => {
      debugLogger.logEntry(entry);
      return { success: true };
    });

    const SYSTEM_SETTINGS_URLS = {
      darwin: {
        microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
        sound: "x-apple.systempreferences:com.apple.preference.sound?input",
        accessibility:
          "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        systemAudio:
          "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        screenRecording:
          "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        calendars: "x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars",
        loginItems: "x-apple.systempreferences:com.apple.LoginItems-Settings.extension",
      },
      win32: {
        microphone: "ms-settings:privacy-microphone",
        sound: "ms-settings:sound",
        loginItems: "ms-settings:startupapps",
      },
    };

    const openSystemSettings = async (settingType) => {
      const platform = process.platform;
      const urls = SYSTEM_SETTINGS_URLS[platform];
      const url = urls?.[settingType];

      if (!url) {
        // Platform doesn't support this settings URL
        const messages = {
          microphone: i18nMain.t("systemSettings.microphone"),
          sound: i18nMain.t("systemSettings.sound"),
          accessibility: i18nMain.t("systemSettings.accessibility"),
          systemAudio: i18nMain.t("systemSettings.systemAudio"),
          screenRecording: i18nMain.t("systemSettings.screenRecording"),
          loginItems: i18nMain.t("systemSettings.loginItems"),
        };
        return {
          success: false,
          error:
            messages[settingType] || `${settingType} settings are not available on this platform.`,
        };
      }

      try {
        await shell.openExternal(url);
        return { success: true };
      } catch (error) {
        debugLogger.error(`Failed to open ${settingType} settings:`, error);
        return { success: false, error: error.message };
      }
    };

    ipcMain.handle("open-microphone-settings", () => openSystemSettings("microphone"));
    ipcMain.handle("open-sound-input-settings", () => openSystemSettings("sound"));
    ipcMain.handle("get-system-default-microphone", (_event, options = {}) =>
      resolveSystemDefaultMicrophone({
        refresh: options?.refresh === true,
        cachedOnly: options?.cachedOnly === true,
      })
    );
    ipcMain.handle("open-accessibility-settings", () => openSystemSettings("accessibility"));

    ipcMain.handle("capture-screen-context", async (event) => {
      // null matches capture's contract — a screenshot must never break the
      // dictation it accompanies. The target's window rect picks the display it
      // is on rather than the one under the cursor, and the panel reposition has
      // normally cached it already. A failed rect read falls back to the cursor.
      const targetPid = this.textEditMonitor?.lastTargetPid;
      const capturePromise = Promise.resolve(
        targetPid ? this.textEditMonitor.getTargetWindowBounds?.(targetPid) : null
      )
        .catch(() => null)
        .then((targetBounds) => screenContextCapture.captureActiveDisplay(targetBounds));
      return capturePromise;
    });

    // Snapshot the launch-time TCC status so a mid-session grant (which macOS
    // only honors after a relaunch) is detectable even if the renderer never
    // checked before the user granted.
    screenContextCapture.getAccessStatus();

    ipcMain.handle("check-screen-recording-access", () => screenContextCapture.getAccessResult());

    ipcMain.handle("request-screen-recording-access", async () => {
      const status = await screenContextCapture.requestAccess();
      if (process.platform === "darwin" && status !== "granted") {
        await openSystemSettings("screenRecording");
      }
      return screenContextCapture.getAccessResult();
    });

    // Preserve the renderer setting while app-wide content protection is
    // temporarily disabled for screen recording.
    ipcMain.handle("screen-context-set-enabled", (event, enabled) => {
      this.windowManager?.setScreenContextProtection(enabled);
      return { success: true };
    });

    // Panel open: window becomes focusable so follow-up keyboard input works.
    // Only the dictation renderer may flip main-window focusability.
    ipcMain.handle("set-assistant-panel-open", (event, open) => {
      const dictationWindow = this.windowManager?.mainWindow;
      if (
        !dictationWindow ||
        dictationWindow.isDestroyed() ||
        event.sender !== dictationWindow.webContents
      ) {
        return { success: false, error: "Not the dictation window" };
      }
      this.windowManager.setAssistantPanelOpen(open);
      return { success: true };
    });

    // Busy state is enforced in the main process so a hotkey cannot trigger
    // native capture side effects before the renderer has a chance to reject it.
    ipcMain.handle("set-assistant-panel-busy", (event, busy) => {
      const dictationWindow = this.windowManager?.mainWindow;
      if (
        !dictationWindow ||
        dictationWindow.isDestroyed() ||
        event.sender !== dictationWindow.webContents
      ) {
        return { success: false, error: "Not the dictation window" };
      }
      this.windowManager.setAssistantPanelBusy(busy);
      return { success: true };
    });

    const isAgentDictationPill = (event) => {
      const pillWindow = this.windowManager?.agentDictationPillWindow;
      return pillWindow && !pillWindow.isDestroyed() && event.sender === pillWindow.webContents;
    };

    // The pill disables its own controls when an assistant or translation
    // capture owns the lifecycle, but that state travels by IPC — a click can
    // race it. Re-check here so a stale pill can never toggle or cancel a
    // recording it does not own.
    const isAgentDictationPillInteractive = () =>
      this.windowManager.getAgentDictationPillState().interactive;

    ipcMain.handle("toggle-agent-panel-dictation", (event) => {
      if (!isAgentDictationPill(event) || !isAgentDictationPillInteractive()) {
        return { success: false };
      }
      this.windowManager.sendToggleDictation();
      return { success: true };
    });

    ipcMain.handle("cancel-agent-panel-dictation", (event) => {
      if (!isAgentDictationPill(event) || !isAgentDictationPillInteractive()) {
        return { success: false };
      }
      this.windowManager.sendCancelActiveDictation();
      return { success: true };
    });

    ipcMain.handle("get-agent-dictation-pill-state", (event) => {
      return isAgentDictationPill(event)
        ? this.windowManager.getAgentDictationPillState()
        : { lifecycle: "idle", interactive: false, horizontalDirection: "left" };
    });

    ipcMain.handle("resize-agent-dictation-pill-to-content", (event, surfaceHeight = null) => {
      if (!isAgentDictationPill(event)) return { success: false };
      return this.windowManager.resizeAgentDictationPillToContent(surfaceHeight);
    });

    ipcMain.handle("set-agent-dictation-pill-interactivity", (event, interactive) => {
      if (!isAgentDictationPill(event)) return { success: false };
      this.windowManager.setAgentDictationPillInteractivity(Boolean(interactive));
      return { success: true };
    });

    ipcMain.handle("pause-media-playback", () => {
      const mediaPlayer = require("./mediaPlayer");
      return mediaPlayer.pauseMedia();
    });

    ipcMain.handle("resume-media-playback", () => {
      const mediaPlayer = require("./mediaPlayer");
      return mediaPlayer.resumeMedia();
    });

    ipcMain.handle("mute-other-apps", () => {
      const appAudioMuter = require("./appAudioMuter");
      return appAudioMuter.mute();
    });

    ipcMain.handle("unmute-other-apps", () => {
      const appAudioMuter = require("./appAudioMuter");
      return appAudioMuter.unmute();
    });

    ipcMain.handle("request-microphone-access", async () => {
      if (process.platform !== "darwin") {
        return { granted: true, status: "granted" };
      }
      const granted = await systemPreferences.askForMediaAccess("microphone");
      return { granted };
    });

    // macOS applies a microphone grant made in System Settings only after a
    // relaunch, so the status at launch tells a grant made since then apart.
    const micLaunchStatus =
      process.platform === "darwin" ? systemPreferences.getMediaAccessStatus("microphone") : null;

    ipcMain.handle("check-microphone-access", () => {
      if (process.platform === "linux") {
        return { granted: true, status: "granted", needsRelaunch: false };
      }
      // On Windows this is the "Let desktop apps access your microphone" setting.
      const status = systemPreferences.getMediaAccessStatus("microphone");
      const granted =
        process.platform === "darwin"
          ? status === "granted"
          : status !== "denied" && status !== "restricted";
      return { granted, status, needsRelaunch: granted && micLaunchStatus === "denied" };
    });

    // The microphone screen lives in the control panel.
    ipcMain.handle("show-microphone-required", () => this.windowManager.showMicrophoneRequired());

    ipcMain.handle("relaunch-app", () => {
      app.relaunch();
      app.quit();
    });

    ipcMain.handle("retry-transcription", async (_event, id, settings) => {
      try {
        const rev = settings?.rev;
        const get = () => this.databaseManager.library.desktopEntry(id, rev);
        return await this._retrySaved(
          get(),
          settings?.cloudTranscriptionModel,
          null,
          get,
          (retry) => ({
            ...this._desktopWrite({ op: "history.retry", id, rev }, retry),
            cleanupFailed: retry.cleanupFailed,
            ...(retry.cleanupMessageKey && { cleanupMessageKey: retry.cleanupMessageKey }),
          })
        );
      } catch (error) {
        if (error.code === "NO_SPEECH_DETECTED" && !error.messageKey) {
          error.messageKey = "notes.upload.noSpeechDetected";
        }
        return { success: false, ...ipcErrorFields(error) };
      }
    });

    const fs = require("fs");

    let dictationPreviewSessionActive = false;
    // Cloud partials can arrive faster than the preview window is created. Keep
    // preview updates, completion, and dismissal ordered so a late partial can
    // never overwrite the final result or reopen a dismissed window.
    let dictationPreviewOperation = Promise.resolve();

    const queueDictationPreviewOperation = (operation) => {
      const result = dictationPreviewOperation.catch(() => {}).then(operation);
      dictationPreviewOperation = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    };

    const setupDictationCallbacks = (streaming, event) => {
      streaming.onPartialTranscript = (text) => {
        event.sender.send("dictation-realtime-partial", text);
      };
      streaming.onFinalTranscript = (text) => {
        event.sender.send("dictation-realtime-final", text);
      };
      streaming.onError = (err) => {
        event.sender.send("dictation-realtime-error", err.message);
      };
      streaming.onSessionEnd = (data) => {
        event.sender.send("dictation-realtime-session-end", data || {});
      };
    };

    // A session being replaced must go quiet: a late final or socket error from
    // it would land in the renderer as if it came from the live session.
    const retireDictationStreaming = (streaming) => {
      streaming.onPartialTranscript = null;
      streaming.onFinalTranscript = null;
      streaming.onError = null;
      streaming.onSessionEnd = null;
      streaming.disconnect({ commit: false }).catch(() => {});
    };

    const DICTATION_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

    const clearDictationIdleTimer = () => {
      if (this._dictationIdleTimer) {
        clearTimeout(this._dictationIdleTimer);
        this._dictationIdleTimer = null;
      }
    };

    const startDictationIdleTimer = () => {
      clearDictationIdleTimer();
      this._dictationIdleTimer = setTimeout(() => {
        if (this._dictationStreaming) {
          debugLogger.debug("Closing idle dictation warmup connection");
          this._dictationStreaming.disconnect().catch(() => {});
          this._dictationStreaming = null;
        }
      }, DICTATION_IDLE_TIMEOUT_MS);
    };

    // What a dictation connection was opened for; a start or warmup reuses one
    // only when no key was saved since and the language and word list, which
    // Mistral fixes when the session starts, did not change.
    const dictationConnectionKey = (options) =>
      JSON.stringify([credentialGeneration, options.language, options.keyterms]);

    const connectDictationStreaming = async (event, options) => {
      if (this._dictationConnectPromise) {
        await this._dictationConnectPromise.catch(() => {});
      }
      // A recording can arrive while an idle warmup is receiving a 429.
      if (realtimeLimit?.retryAt > Date.now()) throw realtimeLimit;

      clearDictationIdleTimer();

      // The renderer is already streaming frames when a start redials (it wires
      // the worklet before calling start), so the old session is retired without
      // a wait. Frames that reached the old session before the start are
      // dropped with it.
      if (this._dictationStreaming) {
        retireDictationStreaming(this._dictationStreaming);
        this._dictationStreaming = null;
      }

      const connectInner = async () => {
        const streaming = new MistralRealtimeStreaming();
        setupDictationCallbacks(streaming, event);
        // Assign before the connect (a real network round trip) so
        // dictation-realtime-send has a live instance to buffer into instead
        // of silently dropping the start of the recording.
        streaming.beginConnecting();
        streaming.connectionKey = dictationConnectionKey(options);
        const connectingGeneration = credentialGeneration;
        this._dictationStreaming = streaming;
        const apiKey = this.environmentManager.getMistralKey();
        try {
          const { hasMistralKey } = await import("./transcriptionRoute.ts");
          if (!hasMistralKey(apiKey)) {
            const err = new Error("No Mistral API key configured. Add your key in Settings.");
            err.code = "NO_API";
            throw err;
          }
          await streaming.connect({
            apiKey,
            model: MISTRAL_REALTIME_MODEL,
            language: options.language,
            keyterms: options.keyterms,
          });
        } catch (err) {
          if (err.status === 401) mistralKeyAnswers.set(apiKey, "rejected");
          if (err.retryAt && connectingGeneration === credentialGeneration) realtimeLimit = err;
          if (this._dictationStreaming === streaming) this._dictationStreaming = null;
          throw err;
        }
      };

      this._dictationConnectPromise = connectInner();
      try {
        await this._dictationConnectPromise;
      } finally {
        this._dictationConnectPromise = null;
      }
    };

    const streamingStartFailure = (err) => {
      const result = toPolicyFailure(err);
      if (err === realtimeLimit) result.retryAt = err.retryAt;
      if (err.messageKey) result.messageKey = err.messageKey;
      if (err.networkCode) result.networkCode = err.networkCode;
      return result;
    };

    // A Mistral socket carries one dictation, so only a fresh one is reused.
    // Warmups run one at a time so the second finds the first's fresh socket.
    const isUnusedMistralConnection = (streaming, options) =>
      streaming instanceof MistralRealtimeStreaming &&
      streaming.isConnected &&
      streaming.audioBytesSent === 0 &&
      streaming.connectionKey === dictationConnectionKey(options);

    const warmupDictationStreaming = async (event, options) => {
      await this._dictationConnectPromise?.catch(() => {});
      if (!isUnusedMistralConnection(this._dictationStreaming, options)) {
        await connectDictationStreaming(event, options);
        startDictationIdleTimer();
        return { success: true };
      }
      startDictationIdleTimer();
      return { success: true, alreadyWarm: true };
    };

    let dictationWarmupQueue = Promise.resolve();
    ipcMain.handle("dictation-realtime-warmup", (event, options = {}) => {
      const warmup = dictationWarmupQueue
        .then(() => warmupDictationStreaming(event, options))
        .catch(streamingStartFailure);
      dictationWarmupQueue = warmup;
      return warmup;
    });

    ipcMain.handle("dictation-realtime-start", async (event, options = {}) => {
      try {
        clearDictationIdleTimer();
        if (
          !this._dictationStreaming?.isConnected ||
          this._dictationStreaming.connectionKey !== dictationConnectionKey(options)
        ) {
          await connectDictationStreaming(event, options);
        }
        return { success: true };
      } catch (err) {
        return streamingStartFailure(err);
      }
    });

    ipcMain.on("dictation-realtime-send", (_event, buffer) => {
      this._dictationStreaming?.sendAudio(Buffer.from(buffer));
    });

    ipcMain.handle("dictation-realtime-finalize", async () => {
      if (!this._dictationStreaming) {
        return { success: false, error: "No Mistral recording is active" };
      }
      try {
        return { success: true, ...(await this._dictationStreaming.finalize()) };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("dictation-realtime-stop", async () => {
      clearDictationIdleTimer();
      if (!this._dictationStreaming) {
        return { success: true, text: "" };
      }
      const result = await this._dictationStreaming.disconnect().catch(() => ({ text: "" }));
      this._dictationStreaming = null;
      return { success: true, ...result, text: result.text || "" };
    });

    ipcMain.handle("dismiss-dictation-preview", () =>
      queueDictationPreviewOperation(async () => {
        dictationPreviewSessionActive = false;
        this.windowManager.hideTranscriptionPreview();
        return { success: true };
      })
    );

    ipcMain.handle("update-dictation-preview", (_event, text) =>
      queueDictationPreviewOperation(async () => {
        if (typeof text !== "string" || !text.trim()) {
          return { success: true };
        }
        dictationPreviewSessionActive = true;
        await this.windowManager.showTranscriptionPreview(text);
        return { success: true };
      })
    );

    ipcMain.handle("complete-dictation-preview", (_event, { text } = {}) =>
      queueDictationPreviewOperation(async () => {
        if (!dictationPreviewSessionActive) {
          return { success: true };
        }
        if (typeof text === "string" && text.trim()) {
          this.windowManager.completeTranscriptionPreview(text);
        } else {
          dictationPreviewSessionActive = false;
          this.windowManager.hideTranscriptionPreview();
        }
        return { success: true };
      })
    );

    ipcMain.handle("hide-dictation-preview", () =>
      queueDictationPreviewOperation(async () => {
        dictationPreviewSessionActive = false;
        this.windowManager.hideTranscriptionPreview();
        return { success: true };
      })
    );

    ipcMain.handle("stop-dictation-preview", async (_event, options = {}) => {
      if (dictationPreviewSessionActive) this.windowManager.holdTranscriptionPreview(options);
      return { success: true, streamed: false, text: "" };
    });

    const canReviewTranscriptions = (event) =>
      app.isPackaged === false &&
      process.env.NODE_ENV === "development" &&
      Boolean(isSettingsFrame(event));
    ipcMain.handle("can-review-transcriptions", canReviewTranscriptions);
    handleWrite("set-transcription-reference", (event, id, value, rev) => {
      if (!canReviewTranscriptions(event)) return { success: false };
      if (this._retries.has(id)) return { success: false, code: "busy" };
      try {
        const store = this.databaseManager.library;
        store.desktopEntry(id, rev);
        if (!this.databaseManager.setTranscriptionReference(id, value)) return { success: false };
        // SQLite updates the revision after RETURNING.
        const transcription = this.databaseManager.getTranscriptionById(id);
        broadcastToWindows("transcription-updated", {
          ...transcription,
          revision: store.desktopRevision(),
        });
        return { success: true, transcription };
      } catch {
        return { success: false };
      }
    });

    handleWrite("update-transcription-text", (_event, id, text, rev) => {
      return this._desktopWrite({ op: "history.edit", id, text, rev });
    });

    ipcMain.handle("transcribe-audio-file-byok", async (event, { filePath, model }) => {
      try {
        if (typeof filePath !== "string") {
          return { success: false, error: "Invalid file path" };
        }
        const sourcePath = resolveAllowedAudioPath(filePath);
        if (!sourcePath) return { success: false, error: "File path not allowed" };

        const result = await transcribeSavedAudio(
          sourcePath,
          this.environmentManager.getMistralKey(),
          model,
          this._getDictionarySafe()
        );
        return { success: true, ...result };
      } catch (error) {
        debugLogger.error("BYOK audio file transcription error", { error: error.message });
        return { success: false, ...ipcErrorFields(error) };
      }
    });

    ipcMain.handle("get-ydotool-status", () => {
      const { getYdotoolStatus } = require("./ensureYdotool");
      return getYdotoolStatus();
    });

    ipcMain.handle("open-logs-folder", async () => {
      try {
        const logsDir = path.join(app.getPath("userData"), "logs");
        await shell.openPath(logsDir);
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to open logs folder:", error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("get-error-log", () => debugLogger.readErrorLog());

    ipcMain.handle("clear-error-log", () => debugLogger.clearErrorLog());

    ipcMain.handle("check-for-updates", () => this.updateManager.checkForUpdates());

    ipcMain.handle(
      "get-downloaded-update",
      () => this.updateManager?.getDownloadedVersion() ?? null
    );

    ipcMain.handle("install-update", () => this.updateManager?.installUpdate() ?? false);

    // Agent mode handlers
    ipcMain.handle("update-voice-agent-hotkey", async (_event, hotkey) => {
      const hotkeyManager = this.windowManager.hotkeyManager;
      const voiceAgentCallback = this.windowManager._voiceAgentHotkeyCallback;
      if (!voiceAgentCallback) {
        return { success: false };
      }

      if (!hotkey) {
        const removed = await hotkeyManager.unregisterSlot("voiceAgent");
        if (removed === false) return { success: false };
        this.environmentManager.saveVoiceAgentKey?.("");
        this.windowManager.reconcileNativeKeyListeners();
        this._notifyHotkeyChanged("");
        return { success: true, message: "Voice agent hotkey cleared" };
      }

      const result = await hotkeyManager.registerSlot("voiceAgent", hotkey, voiceAgentCallback, {
        atomic: true,
      });
      this.windowManager.reconcileNativeKeyListeners();
      if (result.success) {
        this.environmentManager.saveVoiceAgentKey?.(hotkey);
        this._notifyHotkeyChanged(hotkey);
        return { success: true, message: `Voice agent hotkey updated to: ${hotkey}` };
      }

      return { success: false, message: result.error };
    });

    ipcMain.handle("get-voice-agent-key", async () => {
      return this.environmentManager.getVoiceAgentKey?.() || "";
    });

    ipcMain.handle("update-paste-last-hotkey", async (_event, hotkey) => {
      const hotkeyManager = this.windowManager.hotkeyManager;
      const pasteLastCallback = this.windowManager._pasteLastHotkeyCallback;
      if (!pasteLastCallback) {
        return { success: false };
      }

      if (!hotkey) {
        const removed = await hotkeyManager.unregisterSlot("pasteLast");
        if (removed === false) return { success: false };
        this.environmentManager.savePasteLastKey("");
        this.windowManager.reconcileNativeKeyListeners();
        this._notifyHotkeyChanged("");
        return { success: true };
      }

      const result = await hotkeyManager.registerSlot("pasteLast", hotkey, pasteLastCallback, {
        atomic: true,
      });
      this.windowManager.reconcileNativeKeyListeners();
      if (result.success) {
        this.environmentManager.savePasteLastKey(hotkey);
        this._notifyHotkeyChanged(hotkey);
        return { success: true };
      }

      return { success: false, message: result.error };
    });

    ipcMain.handle("get-paste-last-key", async () => {
      return this.environmentManager.getPasteLastKey() || "";
    });

    ipcMain.handle("get-pending-settings-section", async () => {
      return this.windowManager?.consumePendingSettingsSection() ?? null;
    });
  }

  _dictionaryChanged({ words, d }, remove = []) {
    const paste = this._autoLearnPaste;
    if (
      remove.length &&
      paste &&
      (paste.startPending ||
        this.textEditMonitor?.currentOriginalText != null ||
        this._autoLearnLatestData?.paste === paste)
    ) {
      const remaining = new Set(words.map((word) => word.toLowerCase()));
      const removed = remove.filter((word) => !remaining.has(word.toLowerCase()));
      for (const word of removed) paste.excluded.add(word.toLowerCase());
      if (removed.length) this._logDictionaryEdit(paste.id, "removed-in-dictionary", removed);
    }
    broadcastToWindows("dictionary-updated", { words, d });
  }

  _phoneChange(op, { id, delta, desktopRevision }) {
    if (op.startsWith("words.")) {
      this._dictionaryChanged(this.databaseManager.library.dictionarySnapshot(), delta?.remove);
    } else if (op === "history.delete") {
      this._pendingAudio?.finish(id);
      this._retries.get(id)?.stop.abort();
      broadcastToWindows("transcription-deleted", { id, revision: desktopRevision });
    } else {
      const row = this.databaseManager.getTranscriptionById(id);
      const added = op === "history.create" || op === "import.begin";
      if (row)
        broadcastToWindows(added ? "transcription-added" : "transcription-updated", {
          ...row,
          revision: desktopRevision,
        });
    }
  }

  _desktopWrite(request, retry) {
    if (request.op === "history.edit" && this._retries.has(request.id))
      return { success: false, code: "busy" };
    try {
      const { transcription, revision } = this.databaseManager.library.desktopWrite(request, {
        retry,
        removeAudio: (id) => removeSound(this.audioStorageManager, id),
      });
      if (transcription) {
        broadcastToWindows("transcription-updated", { ...transcription, revision });
      } else {
        this._invalidateSound(request.id);
        broadcastToWindows("transcription-deleted", { id: request.id, revision });
      }
      return { success: true, transcription };
    } catch {
      return { success: false };
    }
  }
}

module.exports = IPCHandlers;
