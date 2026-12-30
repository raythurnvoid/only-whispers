import ReasoningService from "../services/ReasoningService";
import { cleanupPlanPrompt } from "../services/ai/chatgptPlan";
import logger from "../utils/logger";
import {
  assertValidCleanupOutput,
  isLongDictation,
  isShortDictation,
} from "../utils/cleanupOutput";
import {
  LOCAL_CLEANUP_MODEL,
  canRetryLocally,
  cleanupRouteFor,
  resolveCleanupMode,
  shouldSkipDictationCleanup,
} from "../utils/cleanupRoute";
import { getBaseLanguageCode } from "../utils/languageSupport";
import {
  applyChineseScript,
  mergeWhisperPrompt,
  resolveChineseScriptTarget,
  resolveCleanupLanguage,
} from "../utils/chineseScript";
import {
  createLocalSpeechGateState,
  getLocalSpeechGateDecision,
  isSpeechWindow,
  recordLocalSpeechWindow,
  recordPcm16SpeechWindow,
  SILENCE_RMS_THRESHOLD,
} from "./localSpeechGate";
import { reacquireIfDead } from "./micTrackHealth";
import { isMicWarm } from "./micWarmState";
import {
  PreparedMicCapture,
  disposePreparedCapture,
  discardPreRoll,
  PRE_ROLL_MAX_AGE_MS,
} from "./preparedMicCapture";
import { ActiveMicRecoveryController } from "./activeMicRecovery";
import { followsSystemDefaultMic } from "./micSelectionRecovery";
import { isCacheableMicrophoneResolution, resolvePreferredMicrophone } from "./microphoneSelection";
import { isStaleDeviceError } from "./staleMicDevice";
import { shouldSaveDiscardedRecording } from "./discardedRecording";
import {
  getSettings,
  useSettingsStore,
  getEffectiveCleanupModel,
  selectResolvedLLMConfig,
} from "../stores/settingsStore";
import { getCloudModel, getProviderDisplayName } from "../models/ModelRegistry";
import { hasMistralKey, resolveMistralModel } from "./transcriptionRoute.ts";
import { transcriptionFailureOutcome } from "./transcriptionFailureOutcome";
import { errorFromIpcResult } from "./ipcErrorFields";
import { cursorPosition } from "./fieldContext";
import { PROVIDER_ERROR_CODES, asProviderError, providerError } from "./providerHttpErrors";
import { hasTextContent } from "./textContent";
import { stripAgentAddress } from "../config/agentDetection";
import {
  cleanupUnconfiguredNotice,
  resolveDictationRouteKind,
  resolveAgentImageTarget,
  resolveWakeWordLanguage,
} from "./dictationRouting";
import {
  resolveDictationAgentInference,
  resolveDictationAgentVisionInference,
} from "./dictationAgentInference";
import { providerSupportsImages } from "../services/ai/inferenceProviders";
import {
  resolvePrompt,
  appendScreenContextSuffix,
  cleanupTranscriptStart,
  wrapCleanupTranscript,
  getCleanupInstructions,
} from "../config/prompts";
import { resolveDictationToneStyle } from "../config/toneStyle";
import { selectionEditToneSentence } from "../config/prompts/toneStyle";
import { evaluateFinishedRecording, withSalvageWarning } from "./recordingValidation";
import { isEmptyRecording } from "./recordingGuard";
import {
  hasRecordingSpool,
  startRecordingSpool,
  takeInterruptedRecordings,
} from "./recordingSpool";
import { createLiveLocalRecording } from "./liveLocalRecording";
import { logTiming, logDelivery, logProgress } from "./dictationTiming";
import {
  dictionaryEchoError,
  matchesDictionaryPrompt,
  payloadSendsDictionaryBias,
  stripTrailingDictionaryEcho,
} from "../utils/dictionaryEchoFilter.js";
import { writeSpokenEmails } from "../utils/addresses";
import { keepSpeakersOpen } from "../utils/dictationCues";
import { getDictionaryHintWords } from "../utils/snippets";
import { normalizeAgentSelectionContext } from "../utils/agentSelectionContext";
import { getAgentName } from "../utils/agentName";
import {
  buildSelectionEditSystemPrompt,
  buildSelectionEditUserPrompt,
  extractSelectionEditReplacement,
  getSelectionCaptureDisposition,
  isSelectionQuestionResponse,
} from "./selectionEditing";
import { buildStreamingSessionOptions } from "./dictationStreamingRouting";

const RECORDING_TIMESLICE_MS = 250; // flush chunks periodically so short recordings still carry audio frames. See #871.
// Failure detector only: fires when the worklet or audio graph is dead and never flushes.
const PREVIEW_FLUSH_WATCHDOG_MS = 1000;
// A recording that fails with one of these opens the microphone screen.
const MIC_UNAVAILABLE_ERRORS = new Set([
  "NotAllowedError",
  "PermissionDeniedError",
  "NotFoundError",
  "DevicesNotFoundError",
]);
const neverCancelled = () => false;
// A mic that gives only zeros for this long gives no sound at all. Of 187 real starts, the slowest
// had its first sound after 1.3 s, so a shorter recording proves nothing.
const NO_SOUND_MS = 3000;
const NO_SOUND_AT_END_MS = 1500;

// A read or IPC failure must also release the main process's quit wait.
async function saveRecordingAudio(id, blob, metadata) {
  try {
    return await window.electronAPI.saveTranscriptionAudio(id, await blob.arrayBuffer(), metadata);
  } catch (error) {
    await window.electronAPI.saveTranscriptionAudio(id, null).catch(() => {});
    throw error;
  }
}

// A selection edit that fails leaves its transcript behind; it rides out on the
// error so the failed history entry keeps it. Only those errors carry it: they
// are created per dictation, while others can be one cached rejection shared by
// every dictation. Non-enumerable, so a logged error never writes the text out.
const attachTranscript = (error, transcript, clientTranscriptionId) => {
  if (!error?.selectionEditFatal || error.transcript !== undefined) return;
  const text = typeof transcript === "string" ? transcript.trim() : "";
  if (!text) return;
  Object.defineProperty(error, "transcript", { value: text, configurable: true });
  if (clientTranscriptionId) {
    Object.defineProperty(error, "transcriptClientId", {
      value: clientTranscriptionId,
      configurable: true,
    });
  }
};

const cleanupFailureFromError = (error) => ({
  message: error?.message || String(error),
  ...(error?.messageKey ? { messageKey: error.messageKey } : {}),
  ...(error?.messageParams ? { messageParams: error.messageParams } : {}),
  ...(error?.surface ? { surface: error.surface } : {}),
  ...(error?.settingsTarget ? { settingsTarget: error.settingsTarget } : {}),
  ...(error?.action ? { action: error.action } : {}),
  ...(error?.actionKey ? { actionKey: error.actionKey } : {}),
  ...(error?.copyCommand ? { copyCommand: error.copyCommand } : {}),
  ...(error?.technicalDetails ? { technicalDetails: error.technicalDetails } : {}),
});

const micDeviceKey = (settings) =>
  `${settings.microphoneSelectionMode}|${settings.selectedMicDeviceId}`;

// Shared by the agent route and its text-only retry, which needs the prompt
// without the screen-context suffix.
function dictationAgentPrompt(settings, agentName) {
  return resolvePrompt("dictationAgent", {
    agentName,
    language: settings.preferredLanguage,
    customDictionary: getDictionaryHintWords(settings),
    uiLanguage: settings.uiLanguage,
  });
}

function resolveReasoningRoute(
  text,
  settings,
  agentName,
  voiceAgentRequested,
  screenContext,
  cleanupMode,
  detectedLanguage
) {
  const wakeWordLanguage = resolveWakeWordLanguage(settings, detectedLanguage, text);
  const cleanup = selectResolvedLLMConfig(settings, "dictationCleanup");
  const cleanupReachable = !!cleanup.model?.trim();
  const agent = resolveDictationAgentInference(settings);

  const kind = resolveDictationRouteKind({
    cleanupReachable:
      cleanupReachable &&
      !shouldSkipDictationCleanup(cleanup.model, text, cleanupMode, getCleanupInstructions()),
    agentReachable: agent.reachable,
    // The assistant is hidden in this release, so "Hey <AgentName>" never routes
    // a dictation to it, even with an agent model saved by an older build.
    agentInvoked: false,
    voiceAgentRequested,
  });
  logger.logReasoning("ROUTE_RESOLVED", {
    kind,
    voiceAgentRequested,
    agentReachable: agent.reachable,
    agentMode: settings.dictationAgentMode,
    agentProvider: agent.displayProvider,
    agentModel: agent.model,
    hasScreenContext: !!screenContext,
  });
  // A truncated reply must fail rather than replace the dictation with its first part:
  // cleanup can then try the other model or keep the raw transcript.
  const cleanupConfig = {
    inferenceScope: /** @type {const} */ ("dictationCleanup"),
    disableThinking: settings.cleanupDisableThinking,
    reasoningEffort: settings.cleanupReasoningEffort,
    requireCompleteOutput: true,
  };
  if (kind === "agent") {
    const vision = resolveDictationAgentVisionInference(settings);
    const { attach, useVisionOverride } = resolveAgentImageTarget({
      hasScreenContext: !!screenContext,
      visionOverrideActive: vision.active,
      visionProviderImageWired: providerSupportsImages(vision.config.provider),
      baseProviderImageWired: providerSupportsImages(agent.config.provider),
      baseModelSupportsVision: !!getCloudModel(agent.model)?.supportsVision,
    });
    const target = useVisionOverride ? vision : agent;
    logger.logReasoning("AGENT_IMAGE_TARGET", {
      hasScreenContext: !!screenContext,
      visionOverrideActive: vision.active,
      attach,
      useVisionOverride,
    });

    const systemPrompt = dictationAgentPrompt(settings, agentName);

    return {
      kind: "agent",
      cleanupReachable,
      model: target.model,
      config: {
        ...target.config,
        systemPrompt: attach
          ? appendScreenContextSuffix(systemPrompt, settings.uiLanguage)
          : systemPrompt,
        ...(attach ? { screenContext, textOnlySystemPrompt: systemPrompt } : {}),
        // Selection edits run on this (dictation) scope, so they need it
        // reachable; standalone commands resolve the same scope again in the
        // panel and report their own configuration problems in-conversation.
        selectionEditReachable: agent.reachable,
        // Detection and stripping must read the transcript identically, so both
        // inputs ride the route rather than being re-read after the await.
        wakeWordLanguage,
        snippets: settings.snippets,
        // The panel re-decides attach/drop for its own request, so carry the
        // raw screenshot past this attach gate for that path.
        ...(screenContext ? { rawScreenContext: screenContext } : {}),
      },
    };
  }
  if (kind === "cleanup") {
    return { kind: "cleanup", cleanupReachable, config: cleanupConfig };
  }
  return { kind: "skip", cleanupReachable };
}

// A realtime provider with no finalize handshake lands the transcript tail
// whenever it lands — wait, don't sleep.
const STREAMING_FINAL_QUIET_MS = 250;
const STREAMING_FINAL_CEILING_MS = 2000;

// Cleanup guess: Mistral's text trails the voice by its delay (480 ms in
// mistralRealtimeStreaming.js). So 400 ms after that, once no new words came
// for 150 ms, the live text may be complete and goes to Luna before Mistral is
// done, even before key release. A wrong guess costs only a spare socket, so a
// new guess goes out each time the text changes. Results:
// .claude/skills/measure-dictation-speed/FINDINGS.md.
const EARLY_CLEANUP_AFTER_SPEECH_MS = 480 + 400;
const EARLY_CLEANUP_QUIET_MS = 150;
// Mean absolute 16-bit sample level that counts as speech, as in those tests.
const EARLY_CLEANUP_SPEECH_LEVEL = 300;
// Rolling prefill: the spare sockets read the text again each time it grew by
// this many words, so a guess sends only the last words.
const ROLLING_PREFILL_WORDS = 15;
// Local live text for those prefills while Mistral is off: the GPU decodes the
// recording so far once it is LOCAL_LIVE_START_MS long, then LOCAL_LIVE_GAP_MS
// (or the time of the last decode, if longer) after each decode ends, and at
// once in a pause. With local cleanup ready, Luna only gets 50 words or more, so the
// first decode can wait.
const LOCAL_LIVE_START_MS = 3000;
const LIVE_START_WITH_LOCAL_CLEANUP_MS = 10000;
const LOCAL_LIVE_GAP_MS = 1000;
// A pause: this long without speech. A decode with this much audio after the
// last speech has every word, so its text also goes out as a cleanup guess.
const LOCAL_LIVE_PAUSE_MS = 400;

// The waveform reads levels through an AudioContext. In live transcription it runs on
// the output device's clock. Log its state and when it starts running, since a slow
// output device delays that waveform but not the recording.
function watchLevelContext(ctx, timing) {
  timing.levelCtxState ??= ctx.state;
  if (ctx.state === "running") {
    timing.levelCtxRunningAt = performance.now();
    return;
  }
  const onChange = () => {
    if (ctx.state !== "running") return;
    timing.levelCtxRunningAt = performance.now();
    ctx.removeEventListener("statechange", onChange);
  };
  ctx.addEventListener("statechange", onChange);
}

// Offsets use the renderer's start request. Pre-roll can start before it.
// Observe one raw frame without keeping it or delaying the recorder. Some
// Chromium builds only support video tracks here. Leave the time null then.
async function observeFirstFrame(track, timing) {
  if (!track || !globalThis.MediaStreamTrackProcessor) return;
  try {
    const reader = new globalThis.MediaStreamTrackProcessor({ track }).readable.getReader();
    const { value } = await reader.read();
    if (value) {
      timing.firstFrameAt = performance.now();
      value.close();
    }
    await reader.cancel();
  } catch {
    // Timing must never stop capture.
  }
}

function logMicStart(
  firstChunk,
  start,
  timing,
  request,
  lookup,
  open,
  details,
  events,
  streaming = false
) {
  const stopped = Promise.withResolvers();
  const offset = (at) => (at == null ? null : Math.round(at - start));
  const clockOrigin = events.clockOrigin ?? performance.timeOrigin;
  logProgress(timing.recordingId, "recording");
  firstChunk.then((at) => {
    if (at != null) logProgress(timing.recordingId, "first-chunk");
  });
  Promise.all([firstChunk, stopped.promise]).then(async ([at, stop]) => {
    if (timing.restarted) return;
    // Only the log waits for slow audio output. A suspended device may never resume.
    let timer;
    await Promise.race([
      Promise.all([events.cueDone, timing.outputLookup, events.cleanupDone]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, 2000);
      }),
    ]);
    clearTimeout(timer);
    const data = {
      recordingId: timing.recordingId,
      startRequestMs: Math.round(start),
      hotkeyMs: offset(events.hotkeyAt == null ? timing.hotkeyAt : events.hotkeyAt - clockOrigin),
      pillShownMs: events.pillShownAt == null ? null : offset(events.pillShownAt - clockOrigin),
      prepareReceivedMs: offset(events.prepareReceivedAt),
      listeningPaintMs: offset(events.listeningPaintAt),
      prepareMs: offset(timing.prepareAt),
      micRequestMs: offset(request),
      lookupDoneMs: offset(lookup),
      getUserMediaCallMs: offset(timing.callAt),
      getUserMediaReturnMs: offset(timing.returnAt),
      trackReadyMs: offset(timing.trackReadyAt),
      micOpenMs: offset(open),
      micWarm: timing.micWarm ?? null,
      micWaitMs: Math.max(0, offset(open)),
      firstFrameMs: offset(timing.firstFrameAt),
      firstChunkMs: offset(at),
      stopMs: offset(stop),
      targetCaptureStartMs: offset(events.targetCaptureAt),
      targetCaptureMs: events.targetCaptureMs ?? null,
      awaitedTargetCapture: events.awaitedTargetCapture ?? null,
      cleanupModeStartMs: offset(events.cleanupModeAt),
      cleanupModeReadyMs: offset(events.cleanupModeReadyAt),
      awaitedCleanupMode: events.awaitedCleanupMode ?? null,
      cueCalledMs: offset(events.cueCalledAt),
      cueStateBefore: events.cueStateBefore ?? null,
      cueResumeMs: events.cueResumeMs ?? null,
      cueRunningMs: offset(events.cueRunningAt),
      cueScheduledMs: offset(events.cueScheduledAt),
      cueOutputLatencyMs: events.cueOutputLatencyMs ?? null,
      levelCtxState: timing.levelCtxState ?? null,
      levelCtxRunningMs: offset(timing.levelCtxRunningAt),
      firstLevelMs: offset(timing.firstLevelAt),
      waveformSignalMs: offset(timing.waveformSignalAt),
      outputDevice: timing.outputDevice ?? null,
      ...details,
    };
    logTiming("logStartTiming", {
      startEpochMs: Math.round(clockOrigin + start),
      streaming,
      ...data,
    });
    logger.info(
      streaming ? "Streaming start timing" : "Recording start timing",
      data,
      streaming ? "streaming" : "audio"
    );
  });
  return stopped.resolve;
}

// The live text without its last word, which may still be cut in half.
const textBeforeLastWord = (text) => {
  const live = text.trimStart();
  return live.slice(0, live.lastIndexOf(" ") + 1);
};

// Finalize sends input_audio.end and returns the final text. Any stream
// failure keeps the full recording for local or cloud batch transcription.
const STREAMING_PROVIDERS = {
  "mistral-realtime": {
    awaitsFinalTranscript: true,
    finalizeAcknowledged: true,
    failsOverToBatch: true,
    warmup: (opts) => window.electronAPI.dictationRealtimeWarmup(opts),
    start: (opts) => window.electronAPI.dictationRealtimeStart(opts),
    send: (buf) => window.electronAPI.dictationRealtimeSend(buf),
    finalize: () => window.electronAPI.dictationRealtimeFinalize(),
    stop: () => window.electronAPI.dictationRealtimeStop(),
    onPartial: (cb) => window.electronAPI.onDictationRealtimePartial(cb),
    onFinal: (cb) => window.electronAPI.onDictationRealtimeFinal(cb),
    onError: (cb) => window.electronAPI.onDictationRealtimeError(cb),
    onSessionEnd: (cb) => window.electronAPI.onDictationRealtimeSessionEnd(cb),
  },
};

// Main chooses Parakeet or Mistral. Only Mistral uses the dictionary prompt.
const MISTRAL_TRANSCRIPTION = {
  displayName: "Mistral",
  ipc: () => window.electronAPI?.proxyMistralTranscription,
  buildPayload: ({ model, language, dictionaryPrompt }) => {
    const payload = { model, language };
    const tokens = (dictionaryPrompt || "")
      .split(",")
      .flatMap((entry) => entry.trim().split(/\s+/))
      .filter(Boolean)
      .slice(0, 100);
    if (tokens.length > 0) payload.contextBias = tokens;
    return payload;
  },
};

// Selection-edit copy for a failed reply, looked up by the cause's messageKey,
// then by its code.
const SELECTION_EDIT_FAILURE_COPY = {
  SELECTION_EDIT_INVALID_RESPONSE: "invalidResponse",
  OUTPUT_COMPLETION_UNVERIFIED: "invalidResponse",
  SELECTION_EDIT_EMPTY_RESPONSE: "emptyResponse",
};

class AudioManager {
  constructor() {
    this.mediaRecorder = null;
    this.audioChunks = [];
    this.isRecording = false;
    this.isProcessing = false;
    this.onStateChange = null;
    this.onError = null;
    this.onTranscriptionComplete = null;
    this.onPartialTranscript = null;
    this.micCaptureStatus = "inactive";
    this.micProblem = null;
    this._micWarmedAt = 0;
    this._startInProgress = false;
    this.preparedMicCapture = new PreparedMicCapture({
      dispose: (prepared) => this._disposePrepared(prepared),
    });
    const micSettings = getSettings();
    this._micDeviceKey = micDeviceKey(micSettings);
    this._unsubscribeSettings = useSettingsStore.subscribe((state) => {
      const deviceKey = micDeviceKey(state);
      if (deviceKey !== this._micDeviceKey) {
        this._micDeviceKey = deviceKey;
        this.cachedMicDeviceId = null;
        this.rejectedMicDeviceId = null;
        this._micWarmedAt = 0;
        this.cancelPreparedMicCapture();
      }
      // At app start the key comes later than this object.
      if (!this.persistentAudioContext) this._preloadStreamingInput();
    });

    this._onApiKeyChanged = () => {
      this.mistralRetryAt = 0;
      // Replace a socket warmed with the previous key now rather than at the next
      // start. A key save in Settings is no reason to open the mic.
      if (!this.isRecording && !this.isProcessing && this.shouldUseStreaming()) {
        this.warmupStreamingConnection();
      }
    };
    window.addEventListener("api-key-changed", this._onApiKeyChanged);

    // Invalidate the pinned mic device when the OS adds/removes/suspends inputs.
    // Otherwise wake-after-idle keeps requesting a stale deviceId that yields silence.
    this._onDeviceChange = () => {
      this._clearMicDeviceCache();
      this._micWarmedAt = 0;
      this.rejectedMicDeviceId = null;
      this.cancelPreparedMicCapture();
      // The main process keeps the OS default mic until told it changed, so
      // re-resolve now rather than on the next hotkey press (~2s on Windows).
      window.electronAPI?.getSystemDefaultMicrophone?.({ refresh: true })?.catch(() => {});
      void this.cacheMicrophoneDeviceId();
    };
    navigator.mediaDevices?.addEventListener?.("devicechange", this._onDeviceChange);
    this.recordingStartTime = null;
    this.isStreaming = false;
    this.streamingAudioContext = null;
    this.streamingSource = null;
    this.streamingAnalyser = null;
    this.streamingProcessor = null;
    this.streamingStream = null;
    this.streamingCleanupFns = [];
    this.streamingFinalText = "";
    this.streamingPartialText = "";
    this.streamingTextBump = null;
    this.streamingTextDebounce = null;
    this.cachedMicDeviceId = null;
    this.rejectedMicDeviceId = null;
    this.persistentAudioContext = null;
    this.workletModuleLoaded = false;
    this.workletBlobUrl = null;
    this._preloadStreamingInput();
    this.streamingStartInProgress = false;
    this._streamingStartSettlementWaiters = [];
    this.stopRequestedDuringStreamingStart = false;
    this._streamingStopPromise = null;
    this._streamingStopMode = null;
    this._streamingSessionGeneration = 0;
    this._streamingCancellationGeneration = 0;
    this._activeStreamingSessionId = null;
    this._activeStreamingProviderName = null;
    this.streamingFallbackRecorder = null;
    this.streamingFallbackChunks = [];
    this._recordingSpool = null;
    this.voiceAgentRequested = false;
    this.pendingSelectionEdit = null;
    this.pendingAssistantConversation = null;
    this.pendingCleanupFailure = null;
    this._shownCleanupSetupKey = null;
    this._processingCancellationGeneration = 0;
    this._activeProcessingPipeline = null;
    this.assistantSelectionContext = null;
    this.screenContextPromise = null;
    this.toneStylePromise = null;
    this.selectionCapturePromise = null;
    this.streamingFallbackReason = null;
    this._streamingFailoverReason = null;
    this._streamingSpeechGateState = null;
    this._streamingSpeechEndAt = null;
    this._streamingTextAt = 0;
    this._cleanupGuess = null; // { text, prefillWords, prefilling, releasedAt } while Luna may guess
    this._localLive = null; // Parakeet live text of a recording without Mistral
    this._readAhead = null; // what Luna read before the cleanup, for its log (no text)
    // Set by beginCleanupMode for each dictation (src/utils/cleanupRoute.ts).
    this.cleanupMode = null;
    this.cleanupRoute = null;
    this._cleanupModePromise = null;
    this.warmupFailureStreak = 0;
    this.lastAudioBlob = null;
    this.lastAudioMetadata = null;
    this._localSpeechGateState = null;
    this._previewFlushResolve = null;
    this._batchSegments = [];
    this._rotatingBatchRecorder = null;
    this._rotationResolve = null;
    this._stopRequestedDuringMicRecovery = false;
    this._cancelRequestedDuringMicRecovery = false;
    this._streamingFallbackSegments = [];
    this._streamingMicSwapPromise = null;
    this.micRecovery = new ActiveMicRecoveryController({
      mediaDevices: navigator.mediaDevices,
      acquire: async (reason) => {
        try {
          const constraints = await this.getAudioConstraints(
            false,
            reason === "devicechange" || reason === "devicechange-ended"
          );
          return await navigator.mediaDevices.getUserMedia(constraints);
        } catch (error) {
          logger.debug(
            "Preferred mic unavailable during recovery, falling back to default",
            { error: error.message },
            "audio"
          );
          const fallback = await this.getAudioConstraints(true);
          return navigator.mediaDevices.getUserMedia(fallback);
        }
      },
      onRecovered: (replacement, previous) => this.replaceActiveMic(replacement, previous),
      onStatusChange: (status) => this.setMicCaptureStatus(status),
    });
  }

  // A recording's chunks are spooled until its result is saved, so a hung or
  // crashed app can hand the audio back on the next launch (#2073). Recovered
  // audio lands in history, so spool none the user wouldn't keep.
  _startRecordingSpool(recordingId) {
    const { dataRetentionEnabled, audioRetentionDays } = getSettings();
    if (!dataRetentionEnabled || audioRetentionDays <= 0) return null;
    return startRecordingSpool(recordingId);
  }

  _takeRecordingSpool() {
    const spool = this._recordingSpool;
    this._recordingSpool = null;
    return spool;
  }

  getWorkletBlobUrl() {
    if (this.workletBlobUrl) return this.workletBlobUrl;
    const code = `
const BUFFER_SIZE = 800;
class PCMStreamingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Int16Array(BUFFER_SIZE);
    this._offset = 0;
    this._stopped = false;
    this.port.onmessage = (event) => {
      if (event.data === "stop") {
        if (this._offset > 0) {
          const partial = this._buffer.slice(0, this._offset);
          this.port.postMessage(partial.buffer, [partial.buffer]);
          this._buffer = new Int16Array(BUFFER_SIZE);
          this._offset = 0;
        }
        this.port.postMessage("flushed");
        this._stopped = true;
      }
    };
  }
  process(inputs) {
    if (this._stopped) return false;
    const input = inputs[0]?.[0];
    if (!input) return true;
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      this._buffer[this._offset++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this._offset >= BUFFER_SIZE) {
        this.port.postMessage(this._buffer.buffer, [this._buffer.buffer]);
        this._buffer = new Int16Array(BUFFER_SIZE);
        this._offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("pcm-streaming-processor", PCMStreamingProcessor);
`;
    this.workletBlobUrl = URL.createObjectURL(new Blob([code], { type: "application/javascript" }));
    return this.workletBlobUrl;
  }

  getCustomDictionaryPrompt() {
    const words = getDictionaryHintWords(getSettings());
    return words.length > 0 ? words.join(", ") : null;
  }

  // Whisper only accepts language "zh"; script (简体/繁體) is applied here. See #975.
  // No transcript exists yet, so only an explicit zh-CN/zh-TW may bias the prompt.
  getWhisperPrompt(settings = getSettings(), dictionaryPrompt = this.getCustomDictionaryPrompt()) {
    return mergeWhisperPrompt(
      dictionaryPrompt,
      resolveChineseScriptTarget(
        this.getEffectiveSttLanguage(settings),
        settings.chineseScriptPreference
      )
    );
  }

  getCleanupLanguage(settings) {
    return resolveCleanupLanguage(this.getEffectiveSttLanguage(settings));
  }

  finalizeChineseScript(text, settings = getSettings()) {
    // A selection edit has already applied its explicit language instruction.
    // A dictation-wide script preference must not rewrite that document again.
    if (this.pendingSelectionEdit) return text;
    return applyChineseScript(
      text,
      resolveChineseScriptTarget(
        this.getEffectiveSttLanguage(settings),
        settings.chineseScriptPreference,
        text
      )
    );
  }

  // Check the dictionary on its own as well as the full prompt: the echo filter needs
  // 70% of the prompt's words to appear, and a Chinese script bias counts as one more
  // word, which alone pushes a one- or two-term dictionary under the threshold.
  isDictionaryEcho(text) {
    return (
      matchesDictionaryPrompt(text, this.getCustomDictionaryPrompt()) ||
      matchesDictionaryPrompt(text, this.getWhisperPrompt())
    );
  }

  // Drops a hint list the model recited after the speech (#2581). Pass the
  // prompt the request actually carried: a capped prompt can only echo itself.
  // Snippet triggers beside the dictionary never start or count toward a recital.
  stripTrailingDictionaryEcho(text, sentPrompt) {
    const stripped = stripTrailingDictionaryEcho(text, sentPrompt, this.getCustomDictionaryArray());
    if (stripped !== text) {
      logger.debug(
        "Stripped trailing dictionary echo",
        { originalLength: text.length, strippedLength: stripped.length },
        "transcription"
      );
    }
    return stripped;
  }

  setCallbacks({
    onStateChange,
    onSpeechProvider,
    onError,
    // Optional: the agent overlay has no dictation toast surface.
    onNoAudio = undefined,
    onMicProblem = undefined,
    onTranscriptionComplete,
    onPartialTranscript,
    onStreamingCommit,
  }) {
    this.onStateChange = onStateChange;
    this.onSpeechProvider = onSpeechProvider;
    this.onError = onError;
    this.onNoAudio = onNoAudio;
    this.onMicProblem = onMicProblem;
    this.onTranscriptionComplete = onTranscriptionComplete;
    this.onPartialTranscript = onPartialTranscript;
    this.onStreamingCommit = onStreamingCommit;
  }

  setMicCaptureStatus(status) {
    if (this.micCaptureStatus === status) return;
    this.micCaptureStatus = status;
    this.onStateChange?.({
      isRecording: this.isRecording,
      isProcessing: this.isProcessing,
      isStreaming: this.isStreaming,
      micCaptureStatus: status,
    });
  }

  // "muted", "silent", or null when sound comes or a new dictation starts.
  _setMicProblem(problem) {
    if (this.micProblem === problem) return;
    this.micProblem = problem;
    this.onMicProblem?.(problem);
  }

  // Both ways to record call this for each piece of sound, with the length measured so far.
  _watchMicSound(rms, ms) {
    if (rms >= SILENCE_RMS_THRESHOLD) {
      this._zerosMs = null;
      this._setMicProblem(null);
    } else if (this._zerosMs != null) {
      this._zerosMs = ms;
      this.reportSilentMic(NO_SOUND_MS);
    }
  }

  reportSilentMic(minMs = NO_SOUND_AT_END_MS) {
    if (this._zerosMs >= minMs) this._setMicProblem(this.micProblem ?? "silent");
  }

  async beginMicRecovery(stream) {
    // A stop/cancel can land during the awaits between recorder start and this
    // call; never arm recovery for a recording that already ended.
    if (!this.isRecording) return;
    await this.micRecovery.start(stream, {
      followDefault: followsSystemDefaultMic(getSettings()),
      devices: this._audioDevices,
    });
  }

  async replaceActiveMic(replacement, previous) {
    if (!this.isRecording) throw new Error("Recording is no longer active");
    if (this.isStreaming) {
      await this.replaceStreamingMic(replacement, previous);
    } else {
      await this.replaceBatchMic(replacement, previous);
    }
    // The user muted the mic while speaking.
    if (this.isRecording && replacement.getAudioTracks()[0].muted) this._setMicProblem("muted");
  }

  async mergeRecordedSegments(segments) {
    // Header-only segments carry no audio frames and crash FFmpeg's concat (#871).
    const usable = segments.filter((segment) => segment && !isEmptyRecording(segment.size));
    if (usable.length === 0) return null;
    if (usable.length === 1) return usable[0];
    const payload = await Promise.all(
      usable.map(async (segment) => ({
        buffer: await segment.arrayBuffer(),
        mimeType: segment.type || "audio/webm",
      }))
    );
    const result = await window.electronAPI.mergeAudioSegments(payload);
    if (!result?.success) throw new Error(result?.error || "Failed to merge audio segments");
    return new Blob([result.buffer], { type: result.mimeType });
  }

  getLargestRecordedSegment(segments) {
    return segments
      .filter((segment) => segment && !isEmptyRecording(segment.size))
      .reduce(
        (largest, segment) => (segment.size > (largest?.size || 0) ? segment : largest),
        null
      );
  }

  setVoiceAgentRequested(requested) {
    this.voiceAgentRequested = requested;
    this.pendingSelectionEdit = null;
    this.pendingAssistantConversation = null;
    this.pendingCleanupFailure = null;
    this.assistantSelectionContext = null;
    // No recording must ever see a stale capture (e.g. left over from a
    // cancelled voice-agent recording, even after the setting was turned
    // off). A live voice-agent start re-captures right after this call.
    this.screenContextPromise = null;
    this.toneStylePromise = null;
    // Same for a prefetched selection: bounded to one recording, so a read taken
    // in an earlier app can never be edited in place by this command.
    this.selectionCapturePromise = null;
  }

  setAssistantSelectionContext(context) {
    this.assistantSelectionContext = normalizeAgentSelectionContext(context);
    if (this.assistantSelectionContext) this.selectionCapturePromise = null;
  }

  consumeAssistantSelectionContext() {
    const context = this.assistantSelectionContext;
    this.assistantSelectionContext = null;
    return context;
  }

  getEffectiveSttLanguage(settings) {
    return settings.preferredLanguage;
  }

  // Kicked off at voice-agent recording start (so the screenshot reflects the
  // invocation moment) and consumed after transcription by the reasoning route.
  beginScreenContextCapture() {
    this.screenContextPromise = window.electronAPI?.captureScreenContext?.() ?? null;
  }

  // Kicked off at voice-agent recording start, alongside the screenshot, so the
  // read resolves while the user is still speaking. The editable-caret probe
  // only matters when auto-paste could deliver to that caret, so the flag
  // spares the main process a binary spawn otherwise.
  beginSelectionCapture() {
    this.selectionCapturePromise =
      window.electronAPI?.captureSelectedText?.({
        probeEditable: Boolean(getSettings().autoPasteEnabled),
      }) ?? null;
    // Marks the stored promise handled without consuming it: a failure nobody is
    // awaiting yet must not surface as an unhandled rejection, and the awaiting
    // caller must still see the original error.
    this.selectionCapturePromise?.catch(() => {});
  }

  consumeSelectionCapture() {
    const pending = this.selectionCapturePromise;
    this.selectionCapturePromise = null;
    return (
      pending ??
      window.electronAPI?.captureSelectedText?.({
        probeEditable: Boolean(getSettings().autoPasteEnabled),
      })
    );
  }

  async consumeScreenContext() {
    const pending = this.screenContextPromise;
    this.screenContextPromise = null;
    if (!pending) return null;
    try {
      // Capture resolves in well under a second; the race only protects the
      // paste path if the IPC ever hangs.
      const image = await Promise.race([
        pending,
        new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
      ]);
      if (!image) logger.logReasoning("SCREEN_CONTEXT_UNAVAILABLE", {});
      return image;
    } catch {
      return null;
    }
  }

  // Kicked off at dictation start while Tone & Style is on, so the target app
  // is classified while the user speaks. Only a dictation that captured its
  // app gets a tone: a retried or re-run transcription has no target.
  beginToneStyleCapture() {
    this.toneStylePromise =
      window.electronAPI?.captureDictationAppCategory?.()?.catch(() => null) ?? null;
  }

  // Consumed by the cleanup route, and by an agent command for an answer
  // typed at the caret or a rewrite of the selection.
  async consumeToneStyle() {
    const pending = this.toneStylePromise;
    this.toneStylePromise = null;
    const settings = getSettings();
    if (!pending || !settings.toneStyleEnabled) return null;
    // Classification lands while the user speaks (a Wayland AT-SPI target takes
    // about a second); the race only guards the paste path if the IPC ever
    // hangs, and an unknown app reads as other.
    const appCategory = await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
    ]);
    const toneStyle = resolveDictationToneStyle(settings.toneStyles, appCategory);
    logger.logReasoning("TONE_STYLE", toneStyle);
    return toneStyle;
  }

  // An agent-route failure pastes the spoken command verbatim into the focused
  // app — surface that. Cleanup failures stay quiet; raw text is a fine result.
  _notifyAgentReasoningFailed() {
    this.onError?.({
      code: "AGENT_REASONING_FAILED",
      title: "Agent Unavailable",
      messageKey: "hooks.audioRecording.errorDescriptions.agentReasoningFailed",
    });
  }

  // The command still ran, so this is a downgrade notice rather than a failure.
  _notifyScreenContextSkipped() {
    this.onError?.({
      code: "SCREEN_CONTEXT_SKIPPED",
      title: "Screen Context Skipped",
      messageKey: "hooks.audioRecording.errorDescriptions.screenContextSkipped",
      variant: "default",
    });
  }

  getStreamingProvider(name) {
    return STREAMING_PROVIDERS[name];
  }

  // The provider the active streaming session started on: its socket, its
  // final and its disconnect belong to it.
  getActiveStreamingProviderName() {
    return this._activeStreamingProviderName ?? this.getStreamingProviderName();
  }

  // Only the session that set the active fields clears them: a newer start
  // may already own them.
  _endStreamingSession(sessionId) {
    if (this._activeStreamingSessionId !== sessionId) return;
    this._activeStreamingSessionId = null;
    this._activeStreamingProviderName = null;
  }

  getStreamingProviderName() {
    return "mistral-realtime";
  }

  async getAudioConstraints(forceDefaultMic = false, refreshSystemDefault = false) {
    const settings = getSettings();

    // All browser audio processing disabled to avoid OS-level side-effects.
    // AGC off: Chromium's AGC on Windows mutates the system mic volume via WASAPI (#476).
    // Echo cancellation and noise suppression off to avoid latency and speech distortion.
    // Stereo recording required — mono WebM breaks silence detection on Linux/PipeWire (#472).
    const noProcessing = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 2,
    };

    if (
      !forceDefaultMic &&
      !refreshSystemDefault &&
      this.cachedMicDeviceId &&
      this.cachedMicDeviceId !== this.rejectedMicDeviceId
    ) {
      return {
        audio: { deviceId: { exact: this.cachedMicDeviceId }, ...noProcessing },
      };
    }

    try {
      const resolution = await resolvePreferredMicrophone({
        settings,
        devices: forceDefaultMic || refreshSystemDefault ? null : this._audioDevices,
        forceSystemDefault: forceDefaultMic,
        refreshSystemDefault: forceDefaultMic || refreshSystemDefault,
      });
      const deviceId = resolution.device?.deviceId;

      if (deviceId && deviceId !== this.rejectedMicDeviceId) {
        if (isCacheableMicrophoneResolution(resolution)) {
          this.cachedMicDeviceId = deviceId;
        }
        logger.debug(
          "Resolved microphone input",
          {
            mode: resolution.mode,
            status: resolution.status,
            label: resolution.device.label,
          },
          "audio"
        );
        return { audio: { deviceId: { exact: deviceId }, ...noProcessing } };
      }

      logger.debug(
        "Microphone selection could not be pinned; using browser fallback",
        { mode: resolution.mode, status: resolution.status },
        "audio"
      );
    } catch (error) {
      logger.debug(
        "Failed to resolve microphone selection; using browser fallback",
        { error: error.message },
        "audio"
      );
    }

    return { audio: noProcessing };
  }

  _clearMicDeviceCache() {
    this.cachedMicDeviceId = null;
    this._audioDevices = null;
    this._deviceRequest = null;
  }

  async cacheMicrophoneDeviceId() {
    if (this._audioDevices) return;
    try {
      const request = navigator.mediaDevices.enumerateDevices();
      this._deviceRequest = request;
      const devices = await request;
      if (request !== this._deviceRequest) return;
      // Cache the list, never the system choice. Main can learn a new default
      // between presses. Before permission, Chromium can hide the device IDs.
      if (!devices.some((device) => device.kind === "audioinput" && device.deviceId)) return;
      this._audioDevices = devices;
      await this.getAudioConstraints();
    } catch (error) {
      logger.debug("Failed to pre-cache microphone device ID", { error: error.message }, "audio");
    }
  }

  // Open the mic the moment a dictation is likely (push-to-talk key-down,
  // toggle press) and hand the same stream — plus everything its pre-roll
  // recorder already captured — to the real recording. Replaces the one-shot
  // warmupMicDriver (#845): a raced warm-up never resolved before the
  // recording's own open, so it only ever added a concurrent double open.
  async prepareMicCapture(hotkeyAt) {
    // A start already awaiting the mic open leaves isRecording false for as long
    // as that open takes, so without this guard a second prepare would open the
    // device again and buffer a pre-roll no recording ever answers.
    if (
      this._startInProgress ||
      this.isRecording ||
      this.isProcessing ||
      this.isStreaming ||
      this._streamingStopPromise ||
      this.mediaRecorder?.state === "recording"
    ) {
      return null;
    }
    this._micUnusableError = null;
    this._zerosMs = 0;
    this._setMicProblem(null);
    try {
      const prepareAt = performance.now();
      const prepared = await this.preparedMicCapture.prepare(async (wasCancelled) => {
        const timing = {
          prepareAt,
          hotkeyAt: hotkeyAt == null ? null : hotkeyAt - performance.timeOrigin,
        };
        const micRequestAt = performance.now();
        const constraints = await this.getAudioConstraints();
        if (wasCancelled()) return null;
        const lookupDoneAt = performance.now();
        const stream = await this._acquireCaptureStream(constraints, timing, wasCancelled);
        const value = {
          timing,
          micRequestAt,
          lookupDoneAt,
          micOpenAt: performance.now(),
          stream,
          constraints,
          recorder: null,
          chunks: [],
          startedAt: Date.now(),
        };
        this._startPreRollRecorder(value);
        if (this.shouldUseStreaming()) {
          // The port queues PCM locally until a confirmed start sets onmessage.
          const ready = this._openStreamingInput(stream, timing).catch(() => null);
          value.pcmTap = {
            ready,
            close: async () => {
              const input = await ready;
              input?.source.disconnect();
              input?.processor.port.postMessage("stop");
              input?.processor.disconnect();
            },
          };
        }
        return value;
      });
      if (prepared) {
        logger.debug("Microphone capture prepared", { preRoll: !!prepared.recorder }, "audio");
      }
      return prepared;
    } catch (e) {
      logger.debug("Mic capture preparation failed (non-critical)", { error: e.message }, "audio");
      return null;
    }
  }

  cancelPreparedMicCapture() {
    this.preparedMicCapture.cancel();
  }

  _disposePrepared(prepared) {
    if (!prepared) return;
    disposePreparedCapture(prepared);
    this._stampMicWarm();
  }

  // Record from the instant the prepared stream delivers frames. If the hold
  // guard confirms a real dictation these chunks become the recording's opening;
  // a cancel discards them without the audio ever leaving the renderer.
  _startPreRollRecorder(prepared) {
    try {
      const recorder = new MediaRecorder(prepared.stream);
      recorder.ondataavailable = (event) => {
        if (event.data?.size > 0) {
          prepared.firstChunkAt ??= performance.now();
          prepared.chunks.push(event.data);
        }
      };
      recorder.start(RECORDING_TIMESLICE_MS);
      prepared.captureStart = performance.now();
      prepared.recorder = recorder;
    } catch (e) {
      logger.debug("Pre-roll recorder unavailable", { error: e.message }, "audio");
    }
  }

  _stampMicWarm() {
    this._micWarmedAt = Date.now();
  }

  async _acquireCaptureStream(constraints, timing = {}, wasCancelled = neverCancelled) {
    // The early open has already tried every mic.
    if (this._micUnusableError) throw this._micUnusableError;
    timing.micWarm = isMicWarm(this._micWarmedAt, Date.now());
    timing.callAt = performance.now();
    let stream;
    try {
      const raw = await navigator.mediaDevices.getUserMedia(constraints);
      timing.returnAt = performance.now();
      stream = await this.acquireHealthyMicStream(raw, constraints, wasCancelled);
    } catch (error) {
      // Chromium can rotate device IDs without a devicechange event.
      if (isStaleDeviceError(error)) this._clearMicDeviceCache();
      if (error.name === "MicUnusableError" && !wasCancelled()) this._micUnusableError = error;
      throw error;
    }
    const track = stream.getAudioTracks()[0];
    if (track?.readyState === "live" && !track.muted) timing.trackReadyAt = performance.now();
    timing.firstFrame = observeFirstFrame(track, timing);
    // Permission may have hidden the device list at app startup.
    timing.outputLookup = this.cacheMicrophoneDeviceId().then(() => {
      const output = this._audioDevices?.find(
        (d) => d.kind === "audiooutput" && d.deviceId === "default"
      );
      timing.outputDevice = output?.label || null;
    });
    this._stampMicWarm();
    return stream;
  }

  // Recovers a dead/muted capture: retries the same device, then hops to the OS default,
  // remembering a silent pinned device for the session. Throws MicUnusableError when no
  // input delivers audio. See #1152.
  async acquireHealthyMicStream(rawStream, constraints, wasCancelled = neverCancelled) {
    const reportMute = () => {
      if (!wasCancelled() && rawStream.getAudioTracks()[0]?.muted) this._setMicProblem("muted");
    };
    // Windows knows the mute at once. On macOS and Linux a mic can look muted for a moment after
    // sleep, so there the first check comes before the notice.
    if (window.electronAPI?.getPlatform?.() === "win32") reportMute();
    const pinnedMicDeviceId = constraints.audio?.deviceId?.exact ?? null;
    let fallbackMicUnusable = false;
    // Keep verifying after a rejection too, otherwise a muted default records silence unnoticed.
    const verifyMic = pinnedMicDeviceId !== null || this.rejectedMicDeviceId !== null;
    const stream = await reacquireIfDead(
      rawStream,
      () => {
        reportMute();
        this._clearMicDeviceCache();
        return this.getAudioConstraints();
      },
      logger,
      verifyMic
        ? {
            getConstraints: () => this.getAudioConstraints(true),
            onDeviceRejected: () => {
              if (pinnedMicDeviceId) this.rejectedMicDeviceId = pinnedMicDeviceId;
            },
            onFallbackUnusable: () => {
              fallbackMicUnusable = true;
            },
          }
        : null
    );

    if (fallbackMicUnusable) {
      stream.getTracks().forEach((track) => track.stop());
      if (!wasCancelled()) this._setMicProblem(this.micProblem ?? "silent");
      // No mic is better than the picked one, and the user may turn it on now.
      this.rejectedMicDeviceId = null;
      const micError = new Error("No microphone is delivering audio");
      micError.name = "MicUnusableError";
      throw micError;
    }

    if (!stream.getAudioTracks()[0]?.muted) this._setMicProblem(null);
    return stream;
  }

  async startRecording(forceDefaultMic = false, wasCancelled = () => false, events = {}) {
    let prepared = null;
    let preparedAdopted = false;
    const recordingId = events.recordingId ?? crypto.randomUUID();
    this._startInProgress = true;
    try {
      if (
        this.isRecording ||
        this.isProcessing ||
        this.isStreaming ||
        this._streamingStopPromise ||
        this.mediaRecorder?.state === "recording"
      ) {
        return false;
      }

      const startRequestedAt = performance.now();
      logProgress(recordingId, "mic-start");
      this.stopRequestedAt = null;
      prepared = forceDefaultMic ? null : await this.preparedMicCapture.take();
      // Cancelling a pending capture returns null. Do not reopen the mic.
      if (wasCancelled()) {
        this._disposePrepared(prepared);
        logDelivery({ recordingId }, "cancelled");
        return false;
      }
      const micRequestAt = prepared?.micRequestAt ?? performance.now();
      const constraints =
        prepared?.constraints ?? (await this.getAudioConstraints(forceDefaultMic));
      if (wasCancelled()) {
        logDelivery({ recordingId }, "cancelled");
        return false;
      }
      const lookupDoneAt = prepared?.lookupDoneAt ?? performance.now();
      const timing = prepared?.timing ?? {};
      timing.recordingId = recordingId;
      this.startTiming = timing;
      const micStream =
        prepared?.stream ?? (await this._acquireCaptureStream(constraints, timing, wasCancelled));
      if (wasCancelled()) {
        this._disposePrepared({ stream: micStream });
        logDelivery({ recordingId }, "cancelled");
        return false;
      }
      const micReadyAt = performance.now();

      const audioTrack = micStream.getAudioTracks()[0];

      if (audioTrack) {
        const settings = audioTrack.getSettings();
        logger.info(
          "Recording started with microphone",
          {
            label: audioTrack.label,
            deviceId: settings.deviceId?.slice(0, 20) + "...",
            sampleRate: settings.sampleRate,
            channelCount: settings.channelCount,
            muted: audioTrack.muted,
            readyState: audioTrack.readyState,
          },
          "audio"
        );
      }

      try {
        // It plays nothing. Without this it would wait until the speakers are open.
        this._silenceCtx = new AudioContext({ sinkId: { type: "none" } });
        const meterStartedAt = performance.now();
        watchLevelContext(this._silenceCtx, timing);
        if (this._silenceCtx.state === "suspended") {
          // Not awaited, so a slow resume() can not hold up the recording.
          this._silenceCtx.resume().catch(() => {});
        }
        this._silenceAnalyser = this._silenceCtx.createAnalyser();
        this._silenceAnalyser.fftSize = 2048;
        this._silenceSource = this._silenceCtx.createMediaStreamSource(micStream);
        this._silenceSource.connect(this._silenceAnalyser);
        // After a start cue the stop cue comes too, so closed speakers must not hold it up.
        void events.cueDone?.then(() => {
          if (this.isRecording && events.cueScheduledAt) this._freeSpeakers = keepSpeakersOpen();
        });
        // Kept here too, since audio from before the start sets the field to null.
        const gateState = (this._localSpeechGateState = createLocalSpeechGateState());
        const dataArray = new Uint8Array(this._silenceAnalyser.fftSize);
        let clockMs = 0;
        let missedBefore = 0;
        let readAt = meterStartedAt;
        this._silenceInterval = setInterval(() => {
          // A busy PC skips a few ms again and again. Only a long gap can hide a word, or a long
          // time without a read.
          const now = performance.now();
          const newClockMs = this._silenceCtx?.currentTime * 1000;
          const missed = now - meterStartedAt - newClockMs;
          const lateMs = now - readAt - 100;
          gateState.missedMs = Math.max(gateState.missedMs, missed - missedBefore, lateMs);
          readAt = now;
          if (newClockMs > clockMs) {
            clockMs = newClockMs;
            missedBefore = missed;
          }
          // A stalled context reads flat silence; recording no windows fails the gate open.
          if (this._silenceCtx?.state !== "running") return;
          this._silenceAnalyser.getByteTimeDomainData(dataArray);
          let sum = 0;
          let peak = 0;
          for (let i = 0; i < dataArray.length; i++) {
            const v = (dataArray[i] - 128) / 128;
            sum += v * v;
            const abs = Math.abs(v);
            if (abs > peak) peak = abs;
          }
          const rms = Math.sqrt(sum / dataArray.length);
          recordLocalSpeechWindow(this._localSpeechGateState, rms, peak);
          this._watchMicSound(rms, clockMs);
          if (this._localLive && isSpeechWindow(rms, peak)) {
            this._localLive.speechEndAt = performance.now();
          }
        }, 100);
      } catch (e) {
        logger.warn("Audio level gate setup failed, skipping", { error: e.message }, "audio");
        this._localSpeechGateState = null;
      }

      this.audioChunks = [];
      this._batchSegments = [];
      this._stopRequestedDuringMicRecovery = false;
      this._cancelRequestedDuringMicRecovery = false;
      this._receivedAudioData = false;
      const preRollUsable =
        prepared?.recorder?.state === "recording" &&
        Date.now() - prepared.startedAt <= PRE_ROLL_MAX_AGE_MS;
      if (!preRollUsable) discardPreRoll(prepared);
      else prepared.pcmTap?.close();
      const preRoll = preRollUsable
        ? {
            recorder: prepared.recorder,
            chunks: prepared.chunks,
            captureStart: prepared.captureStart,
          }
        : null;
      // Pre-roll audio is part of the recording, so the reported duration
      // starts when the prepared stream started — but only when its recorder
      // was adopted; a prepared stream without pre-roll contributes no audio
      // before this point, and back-dating would inflate durationSeconds.
      this.recordingStartTime = preRoll ? prepared.startedAt : Date.now();
      this._recordingSpool = this._startRecordingSpool(recordingId);
      const firstChunk = Promise.withResolvers();
      this.createBatchRecorder(micStream, preRoll, firstChunk.resolve);
      if (preRoll && prepared.firstChunkAt != null) firstChunk.resolve(prepared.firstChunkAt);
      preparedAdopted = true;
      this.isRecording = true;
      this.warmLocalRecording();
      this._startLocalLiveText();
      this.onStateChange?.({
        isRecording: true,
        isProcessing: false,
        micCaptureStatus: "active",
      });
      this._stopMicTiming = logMicStart(
        firstChunk.promise,
        startRequestedAt,
        timing,
        micRequestAt,
        lookupDoneAt,
        prepared?.micOpenAt ?? micReadyAt,
        {
          micReadyMs: Math.round(micReadyAt - startRequestedAt),
          totalMs: Math.round(performance.now() - startRequestedAt),
          usedPreparedCapture: !!prepared,
          preparedAgeMs: prepared ? Math.round(performance.now() - prepared.micOpenAt) : 0,
        },
        events
      );

      await this.beginMicRecovery(micStream);

      return true;
    } catch (error) {
      // A prepared value the recording never adopted still owns a live stream
      // (and possibly a pre-roll recorder); release it before any retry.
      if (prepared && !preparedAdopted) this._disposePrepared(prepared);
      this.cancelLiveLocalRecording();
      if (wasCancelled()) {
        logDelivery({ recordingId }, "cancelled");
        return false;
      }
      if (isStaleDeviceError(error) && !forceDefaultMic) {
        // Pinned mic is gone (Chromium rotates IDs / device unplugged). Retry once on the default mic. See #900.
        logger.warn("Pinned microphone unavailable, retrying on default mic", {}, "audio");
        return this.startRecording(true, wasCancelled, events);
      }

      logDelivery({ recordingId }, "failed");
      let errorTitle = "Recording Error";
      let errorDescription = `Failed to access microphone: ${error.message}`;

      if (MIC_UNAVAILABLE_ERRORS.has(error.name)) window.electronAPI?.showMicrophoneRequired?.();

      if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") {
        errorTitle = "Microphone Access Denied";
        errorDescription =
          "Please grant microphone permission in your system settings and try again.";
      } else if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError") {
        errorTitle = "No Microphone Found";
        errorDescription = "No microphone was detected. Please connect a microphone and try again.";
      } else if (error.name === "NotReadableError" || error.name === "TrackStartError") {
        errorTitle = "Microphone In Use";
        errorDescription =
          "The microphone is being used by another application. Please close other apps and try again.";
      } else if (error.name === "MicUnusableError") {
        errorTitle = "Microphone Muted";
        errorDescription =
          "Your microphones stayed muted and produced no audio. Please check your sound input settings and try again.";
      }

      this.onError?.({
        title: errorTitle,
        description: errorDescription,
      });
      return false;
    } finally {
      this._startInProgress = false;
    }
  }

  createBatchRecorder(micStream, adoption = null, onFirstChunk = null) {
    // Adopting the pre-roll recorder keeps every chunk captured since key-down:
    // rebinding the handlers below transfers ownership with no gap and no
    // re-encode, and the seeded chunks become the recording's opening.
    const recorder = adoption?.recorder ?? new MediaRecorder(micStream);
    const segmentChunks = adoption ? [...adoption.chunks] : [];
    if (segmentChunks.length > 0) {
      this._receivedAudioData = true;
      // The speech-gate analyser only attaches at recording start, so it never
      // measured these frames. Fail the gate open rather than let it discard a
      // short utterance spoken entirely in pre-roll (#845).
      this._localSpeechGateState = null;
    }
    this.mediaRecorder = recorder;
    this.audioChunks = segmentChunks;
    this.recordingMimeType = recorder.mimeType || "audio/webm";
    // Bound to this recorder: its last chunk lands after a cancel, when the
    // manager may already belong to the next recording.
    const spoolChunk = this._recordingSpool?.addSegment(this.recordingMimeType);
    segmentChunks.forEach((chunk) => spoolChunk?.(chunk));

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        if (!segmentChunks.length) onFirstChunk?.(performance.now());
        this._receivedAudioData = true;
        segmentChunks.push(event.data);
        spoolChunk?.(event.data);
        this.liveLocalRecording?.update(segmentChunks);
      }
    };

    // Cancel replaces onstop. Still report a start if no audio arrived.
    if (onFirstChunk && !segmentChunks.length) {
      recorder.addEventListener("stop", () => onFirstChunk(null), { once: true });
    }
    recorder.onstop = async () => {
      const segment = new Blob(segmentChunks, { type: recorder.mimeType || "audio/webm" });
      segmentChunks.length = 0;
      const rotating = this._rotatingBatchRecorder === recorder;
      // The recorder also stops on its own when its mic track dies (the stream
      // goes inactive). While recovery is armed, treat that like a rotation:
      // bank the segment and keep the recording alive for the replacement mic.
      if (rotating || this.micRecovery.started) {
        if (segment.size > 0) this._batchSegments.push(segment);
        micStream.getTracks().forEach((track) => track.stop());
        this._stampMicWarm();
        if (rotating) {
          this._rotatingBatchRecorder = null;
          this._rotationResolve?.();
          this._rotationResolve = null;
        } else {
          void this.micRecovery.recover("recorder-stopped");
        }
        return;
      }

      micStream.getTracks().forEach((track) => track.stop());
      this._stampMicWarm();
      await this.finalizeBatchRecording(segment);
    };

    if (!adoption) recorder.start(RECORDING_TIMESLICE_MS);
    this._captureStart = adoption?.captureStart ?? performance.now();
    return recorder;
  }

  async finalizeBatchRecording(finalSegment) {
    // Taken now, so a cancelled pipeline that settles late can't end the next
    // recording's spool.
    const spool = this._takeRecordingSpool();
    const local = this.liveLocalRecording ?? null;
    this.liveLocalRecording = null;
    try {
      await this._finalizeBatchRecording(finalSegment, local);
    } finally {
      local?.cancel();
      spool?.finish();
    }
  }

  async _finalizeBatchRecording(finalSegment, local) {
    const stopRequestedAt = this.stopRequestedAt ?? performance.now();
    this._stopMicTiming?.(stopRequestedAt);
    const processingPipeline = this._startProcessingPipeline(stopRequestedAt);
    processingPipeline.localRecording = local;
    const wasCancelled = () => this._shouldAbandonProcessingPipeline(processingPipeline);
    this.micRecovery.stop();
    this.teardownSpeechGate();
    this.cleanupPreview({
      showCleanup: true,
    });
    this.isRecording = false;
    this.isProcessing = true;
    this.onStateChange?.({
      isRecording: false,
      isProcessing: true,
      micCaptureStatus: "inactive",
    });
    // Live text stops here, so Parakeet has the GPU for the final decode.
    this._prefillAtRelease(stopRequestedAt);
    this._localLive?.drop?.(null);
    clearInterval(this._localLive?.timer);
    this._localLive = null;
    this._cleanupGuess = null;

    const segments = finalSegment ? [...this._batchSegments, finalSegment] : this._batchSegments;
    this._batchSegments = [];
    if (segments.length > 1) local?.cancel();
    const segmentsCount = segments.filter((segment) => segment?.size > 0).length;
    let audioBlob = null;
    let salvagedRecording = false;
    try {
      audioBlob = await this.mergeRecordedSegments(segments);
    } catch (error) {
      if (wasCancelled()) {
        this._settleProcessingPipeline(processingPipeline);
        return;
      }
      logger.error("Failed to assemble recovered recording", { error: error.message }, "audio");
      // Salvage the largest segment rather than dropping the whole recording.
      audioBlob = this.getLargestRecordedSegment(segments);
      salvagedRecording = !!audioBlob;
    }
    if (wasCancelled()) {
      this._settleProcessingPipeline(processingPipeline);
      return;
    }
    audioBlob = audioBlob || new Blob([], { type: this.recordingMimeType || "audio/webm" });
    this.lastAudioBlob = audioBlob;

    logger.info(
      "Recording stopped",
      {
        blobSize: audioBlob.size,
        blobType: audioBlob.type,
        segmentsCount,
      },
      "audio"
    );

    const durationSeconds = this.recordingStartTime
      ? (Date.now() - this.recordingStartTime) / 1000
      : null;
    const analyticsOccurredAt = new Date(this.recordingStartTime || Date.now()).toISOString();
    this.recordingStartTime = null;
    const recordingCheck = evaluateFinishedRecording({
      blobSize: audioBlob.size,
      receivedAudioData: this._receivedAudioData,
    });
    if (!recordingCheck.usable) {
      logger.info(
        "Dropping degenerate recording before transcription",
        {
          blobSize: audioBlob.size,
          reason: recordingCheck.reason,
          receivedAudioData: this._receivedAudioData,
        },
        "audio"
      );
      if (!this._settleProcessingPipeline(processingPipeline)) return;
      this._localSpeechGateState = null;
      logDelivery(processingPipeline.timing, "empty");
      this.onTranscriptionComplete?.({ success: true, text: "" });
      return;
    }

    await this.processAudio(
      audioBlob,
      {
        durationSeconds,
        analyticsOccurredAt,
        preferLocal: true,
        stopRequestedAt,
        ...(salvagedRecording ? { salvagedRecording: true } : {}),
      },
      processingPipeline
    );
    await processingPipeline.resultHandled;
  }

  async replaceBatchMic(replacement) {
    this._discardCleanupReads();
    // A second WebM header needs the existing segment merge and full-file decode.
    this.cancelLiveLocalRecording();
    try {
      const recorder = this.mediaRecorder;
      if (!recorder) throw new Error("Batch recorder is no longer active");
      // An auto-stopped recorder (mic track died) already banked its segment in
      // onstop; only a live recorder needs the explicit rotation handshake.
      if (recorder.state === "recording") {
        await new Promise((resolve) => {
          this._rotatingBatchRecorder = recorder;
          this._rotationResolve = resolve;
          recorder.stop();
        });
      }
      if (!this.isRecording) throw new Error("Recording stopped during microphone recovery");

      this._silenceSource?.disconnect();
      if (this._silenceCtx && this._silenceAnalyser) {
        this._silenceSource = this._silenceCtx.createMediaStreamSource(replacement);
        this._silenceSource.connect(this._silenceAnalyser);
      }
      this._previewSource?.disconnect();
      if (this._previewAudioContext && this._previewProcessor) {
        this._previewSource = this._previewAudioContext.createMediaStreamSource(replacement);
        this._previewSource.connect(this._previewProcessor);
      }
      this.createBatchRecorder(replacement);
    } finally {
      // Honor a stop/cancel that arrived mid-rotation even when the swap failed —
      // dropping it would leave an unstoppable recording (isRecording stuck true).
      const cancelRequested = this._cancelRequestedDuringMicRecovery;
      const stopRequested = this._stopRequestedDuringMicRecovery;
      this._cancelRequestedDuringMicRecovery = false;
      this._stopRequestedDuringMicRecovery = false;
      if (cancelRequested) this.cancelRecording(cancelRequested);
      else if (stopRequested) this.stopRecording();
    }
  }

  stopRecording(requestedAt = performance.now()) {
    logProgress(this.startTiming?.recordingId, "stop");
    this.stopRequestedAt ??= requestedAt;
    this._stopMicTiming?.(this.stopRequestedAt);
    this._localLive?.drop?.(null);
    this.micRecovery.stop();
    if (this._rotatingBatchRecorder) {
      this._stopRequestedDuringMicRecovery = true;
      return true;
    }
    if (this.mediaRecorder?.state === "recording") {
      this.mediaRecorder.stop();
      return true;
    }
    if (this.isRecording && !this.isStreaming) {
      // The mic died mid-recovery, so no live recorder exists; finalize what
      // was captured instead of leaving the recording unstoppable.
      void this.finalizeBatchRecording(null);
      return true;
    }
    return false;
  }

  teardownSpeechGate() {
    if (this._silenceInterval) {
      clearInterval(this._silenceInterval);
      this._silenceInterval = null;
    }
    this._silenceCtx?.close().catch(() => {});
    this._silenceCtx = null;
    this._freeSpeakers?.();
    this._freeSpeakers = null;
    this._silenceAnalyser = null;
    this._silenceSource = null;
    this._levelData = null;
  }

  // Live input level (RMS 0..~1) for the waveform, read from whichever
  // pipeline is recording: the batch speech-gate analyser or the streaming
  // path's analyser. Null (waveform rests) when neither is live.
  getRecordingAudioLevel() {
    const pair = this._silenceAnalyser
      ? { ctx: this._silenceCtx, analyser: this._silenceAnalyser }
      : this.streamingAnalyser
        ? { ctx: this.streamingAudioContext, analyser: this.streamingAnalyser }
        : null;
    if (!pair?.ctx) return null;
    if (pair.ctx.state === "suspended") {
      // A suspended context reads flat silence — nudge it awake (not awaited;
      // resume() can hang when the output device is wedged).
      pair.ctx.resume().catch(() => {});
      return null;
    }
    if (pair.ctx.state !== "running") return null;
    const analyser = pair.analyser;
    if (!this._levelData || this._levelData.length !== analyser.fftSize) {
      this._levelData = new Uint8Array(analyser.fftSize);
    }
    analyser.getByteTimeDomainData(this._levelData);
    let sum = 0;
    for (let i = 0; i < this._levelData.length; i++) {
      const v = (this._levelData[i] - 128) / 128;
      sum += v * v;
    }
    if (this.startTiming && this.startTiming.firstLevelAt == null) {
      this.startTiming.firstLevelAt = performance.now();
    }
    return Math.sqrt(sum / this._levelData.length);
  }

  cancelRecording({ skipHistory = false } = {}) {
    this._stopMicTiming?.(performance.now());
    this.micRecovery.stop();
    if (this._rotatingBatchRecorder) {
      this._cancelRequestedDuringMicRecovery = { skipHistory };
      return true;
    }
    if (this.mediaRecorder && this.mediaRecorder.state === "recording") {
      const recorder = this.mediaRecorder;
      const discarded = this.takeDiscardedBatchSnapshot();
      this.mediaRecorder.onstop = () => {
        recorder.stream?.getTracks().forEach((track) => track.stop());
        if (!skipHistory) this.persistDiscardedBatchRecording(discarded);
      };

      // Detach from manager state before recorder.stop(): its final
      // dataavailable/onstop land async and must not block or observe the
      // next recording.
      this.resetDiscardedBatchRecordingState();

      recorder.stop();

      if (recorder.stream) {
        recorder.stream.getTracks().forEach((track) => track.stop());
        this._stampMicWarm();
      }

      return true;
    }
    if (this.isRecording && !this.isStreaming) {
      // The mic died mid-recovery, so no live recorder exists; discard what was
      // captured instead of leaving the recording uncancelable.
      if (skipHistory) this.resetDiscardedBatchRecordingState();
      else this.discardBatchRecording();
      return true;
    }
    return false;
  }

  discardBatchRecording() {
    const discarded = this.takeDiscardedBatchSnapshot();
    this.resetDiscardedBatchRecordingState();
    this.persistDiscardedBatchRecording(discarded);
  }

  takeDiscardedBatchSnapshot() {
    return {
      durationSeconds: this.recordingStartTime
        ? (Date.now() - this.recordingStartTime) / 1000
        : null,
      analyticsOccurredAt: new Date(this.recordingStartTime || Date.now()).toISOString(),
      chunks: this.audioChunks,
      segments: this._batchSegments,
      mimeType: this.recordingMimeType,
    };
  }

  resetDiscardedBatchRecordingState() {
    logDelivery(this.startTiming, "cancelled");
    this._discardCleanupReads();
    this.cancelLiveLocalRecording();
    this._takeRecordingSpool()?.finish();
    this.teardownSpeechGate();
    this._localSpeechGateState = null;

    this.cleanupPreview({ dismiss: true });
    this.isRecording = false;
    this.isProcessing = false;
    this.mediaRecorder = null;
    this.audioChunks = [];
    this._batchSegments = [];
    this.recordingStartTime = null;
    this.onStateChange?.({ isRecording: false, isProcessing: false });
  }

  persistDiscardedBatchRecording({
    durationSeconds,
    analyticsOccurredAt,
    chunks,
    segments,
    mimeType,
  }) {
    // This must run after MediaRecorder's final dataavailable event, so decide
    // whether to retain the discarded audio from the snapshot rather than live
    // manager state (which may already belong to a new recording).
    const shouldSave =
      shouldSaveDiscardedRecording(getSettings(), durationSeconds) &&
      (chunks.length > 0 || segments.length > 0);
    if (shouldSave) {
      // Assemble and save in the background — the merge crosses IPC into FFmpeg
      // and must not delay the recorder becoming available again.
      void (async () => {
        try {
          const current = new Blob(chunks, { type: mimeType });
          const blob = await this.mergeRecordedSegments([...segments, current]);
          if (blob)
            await this.saveDiscardedTranscription(blob, durationSeconds, analyticsOccurredAt);
        } catch (error) {
          const fallback = this.getLargestRecordedSegment([
            ...segments,
            new Blob(chunks, { type: mimeType }),
          ]);
          if (fallback) {
            try {
              await this.saveDiscardedTranscription(fallback, durationSeconds, analyticsOccurredAt);
            } catch (fallbackError) {
              logger.warn(
                "Failed to save discarded recording fallback",
                { error: fallbackError.message },
                "audio"
              );
            }
            return;
          }
          logger.warn("Failed to save discarded recording", { error: error.message }, "audio");
        }
      })();
    }
  }

  _startProcessingPipeline(stopRequestedAt) {
    const pipeline = {
      timing: { recordingId: this.startTiming?.recordingId, stopRequestedAt },
      cancellationGeneration: this._processingCancellationGeneration ?? 0,
    };
    this._activeProcessingPipeline = pipeline;
    return pipeline;
  }

  _shouldAbandonProcessingPipeline(pipeline) {
    return (
      pipeline.cancellationGeneration !== (this._processingCancellationGeneration ?? 0) ||
      this._activeProcessingPipeline !== pipeline
    );
  }

  _settleProcessingPipeline(pipeline) {
    if (this._activeProcessingPipeline !== pipeline) return false;
    window.electronAPI?.cancelCleanupReads?.();
    this._activeProcessingPipeline = null;
    if (this.isProcessing) {
      this.isProcessing = false;
      this.onStateChange?.({ isRecording: false, isProcessing: false });
    }
    return true;
  }

  cancelProcessing() {
    if (this.isProcessing) {
      this._processingCancellationGeneration = (this._processingCancellationGeneration ?? 0) + 1;
      this._requestStreamingCancellation();
      // Streaming finalization can be inside a provider or model await that
      // cannot be aborted. Keep the lifecycle truthfully busy until that await
      // observes the generation change and exits; advertising idle while the
      // stop promise still blocks a new recording makes hotkeys appear broken.
      if (this._streamingStopPromise) return true;

      logDelivery(this._activeProcessingPipeline?.timing, "cancelled");
      this._activeProcessingPipeline = null;
      this.isProcessing = false;
      this.onStateChange?.({ isRecording: false, isProcessing: false });
      // finalizeBatchRecording's earlier cleanupPreview() call (without
      // dismiss:true) already put the live-transcript panel in a "hold"
      // state — meant to keep showing the final/cleanup text, not close it.
      // onError used to be what actually closed the panel on a failure; the
      // processAudio cancel guard means onError never fires for a cancel, so
      // the close has to happen here instead, independent of onError. Only
      // reached when _streamingStopPromise was falsy above, i.e. never for a
      // streaming session (recording or finalizing) — its own preview
      // lifecycle is untouched by this call.
      window.electronAPI?.dismissDictationPreview?.();
      return true;
    }
    return false;
  }

  async processAudio(audioBlob, metadata = {}, processingPipeline = null) {
    const pipeline = processingPipeline ?? this._startProcessingPipeline(metadata.stopRequestedAt);
    if (processingPipeline && this._activeProcessingPipeline !== processingPipeline) return;
    const wasCancelled = () => this._shouldAbandonProcessingPipeline(pipeline);
    const pipelineStart = performance.now();
    let noAudioDetected = false;
    const speechGateDecision = getLocalSpeechGateDecision(this._localSpeechGateState);
    this._localSpeechGateState = null;

    if (speechGateDecision.skip && speechGateDecision.reason === "silence") {
      logger.info(
        "Speech gate skipped transcription",
        {
          reason: speechGateDecision.reason,
          peakRms: speechGateDecision.peakRms?.toFixed(4),
          peakAmplitude: speechGateDecision.peakAmplitude?.toFixed(4),
          speechWindowCount: speechGateDecision.speechWindowCount,
          maxConsecutiveSpeechWindows: speechGateDecision.maxConsecutiveSpeechWindows,
        },
        "audio"
      );
      if (!this._settleProcessingPipeline(pipeline)) return;
      logDelivery(pipeline.timing, "empty");
      this.onTranscriptionComplete?.({ success: true, text: "" });
      return;
    }

    try {
      let result = await this.processWithOpenAIAPI(
        audioBlob,
        { ...metadata, timing: pipeline.timing },
        wasCancelled,
        pipeline.localRecording
      );
      const activeModel = result?.model;

      if (wasCancelled() || !this.isProcessing) {
        return;
      }

      this.lastAudioMetadata = {
        durationMs: metadata?.durationSeconds
          ? Math.round(metadata.durationSeconds * 1000)
          : Math.round(performance.now() - pipelineStart),
        provider: result?.source || "cloud",
        model: activeModel || null,
      };

      result = withSalvageWarning(result, metadata.salvagedRecording);

      result = {
        ...result,
        clientTranscriptionId: result.clientTranscriptionId || pipeline.timing.recordingId,
        ...(metadata.analyticsOccurredAt
          ? { analyticsOccurredAt: metadata.analyticsOccurredAt }
          : {}),
        ...this._takePendingResultExtras(pipeline.timing),
      };
      // The recording's spool waits for resultHandled, so a main process that
      // hangs on the paste or the save can't take the audio with it.
      pipeline.resultHandled = this.onTranscriptionComplete?.(result);

      const roundTripDurationMs = Math.round(performance.now() - pipelineStart);

      const timingData = {
        recordingId: pipeline.timing.recordingId,
        mode: result.source,
        model: activeModel,
        audioDurationMs: metadata.durationSeconds
          ? Math.round(metadata.durationSeconds * 1000)
          : null,
        reasoningProcessingDurationMs: result?.timings?.reasoningProcessingDurationMs ?? null,
        roundTripDurationMs,
        audioSizeBytes: audioBlob.size,
        audioFormat: audioBlob.type,
        outputTextLength: result?.text?.length,
      };

      timingData.transcriptionProcessingDurationMs =
        result?.timings?.transcriptionProcessingDurationMs ?? null;

      logger.info("Pipeline timing", timingData, "performance");
    } catch (error) {
      const errorAtMs = Math.round(performance.now() - pipelineStart);

      if (wasCancelled()) {
        // The user cancelled mid-pipeline; the aborted request's rejection is
        // the expected outcome, not a failure to report or persist.
        logger.info("Transcription cancelled by user", { errorAtMs }, "performance");
        return;
      }

      logger.error(
        "Pipeline failed",
        {
          errorAtMs,
          error: error.message,
        },
        "performance"
      );

      const outcome = transcriptionFailureOutcome(error);
      logDelivery(pipeline.timing, outcome.noAudio ? "empty" : "failed");
      noAudioDetected = outcome.noAudio;
      if (outcome.report) this.onError?.(outcome.report);
      if (outcome.keepAudio && this.lastAudioBlob) {
        pipeline.resultHandled = this.saveFailedTranscription(
          error.message,
          error.code || null,
          { ...metadata, stt: error.stt },
          {
            transcript: error.transcript,
            clientTranscriptionId: error.transcriptClientId || pipeline.timing.recordingId,
          }
        );
      }
    } finally {
      const shouldNotifyNoAudio =
        !wasCancelled() && noAudioDetected && this._activeProcessingPipeline === pipeline;
      this._settleProcessingPipeline(pipeline);
      // Report silence only after the pill leaves the processing state.
      if (shouldNotifyNoAudio) this.onNoAudio?.();
    }
  }

  async processWithReasoningModel(text, model, agentName, config) {
    logger.logReasoning("CALLING_REASONING_SERVICE", {
      model,
      agentName,
      textLength: text.length,
      hasOverrides: !!config,
    });

    const startTime = Date.now();

    try {
      const result = await ReasoningService.processText(text, model, agentName, config);

      const processingTime = Date.now() - startTime;

      logger.logReasoning("REASONING_SERVICE_COMPLETE", {
        model,
        processingTimeMs: processingTime,
        resultLength: result.length,
        success: true,
      });

      return result;
    } catch (error) {
      const processingTime = Date.now() - startTime;

      logger.logReasoning("REASONING_SERVICE_ERROR", {
        model,
        processingTimeMs: processingTime,
        error: error.message,
        stack: error.stack,
      });

      // A screenshot the model or transport rejects must not cost the user
      // their command — rerun it text-only, swapping in the pre-built prompt
      // that never had the screen-context suffix. Rebuilding from scratch
      // would drop the selection-edit instructions and completion marker.
      // rawScreenContext/selectionEditReachable are routing-only keys (see
      // processAgentCommand) — keep the retry config clean of them too.
      if (config?.screenContext) {
        const {
          screenContext,
          rawScreenContext,
          selectionEditReachable,
          textOnlySystemPrompt,
          ...textOnlyConfig
        } = config;
        const result = await ReasoningService.processText(text, model, agentName, {
          ...textOnlyConfig,
          systemPrompt: textOnlySystemPrompt ?? dictationAgentPrompt(getSettings(), agentName),
        });
        this._notifyScreenContextSkipped();
        return result;
      }

      throw error;
    }
  }

  // Panel-first banking: the command streams into the assistant panel with
  // the chat's tools and memory once transcription completes; nothing types
  // at the cursor. The transcript flows back as the result text so history
  // and previews stay truthful.
  _bankAssistantDirective(transcript, config, options = {}) {
    if (!this.isProcessing) return;
    const { selectedContext, deliverySessionId, deliveryAcceptsMarkdown, deliveryAppCategory } =
      options || {};
    this.pendingAssistantConversation = {
      transcript,
      // resolveReasoningRoute mirrors an attached screenContext into
      // rawScreenContext (same object), so the raw carry is the single source
      // to read — it also survives when this attach gate dropped the image
      // (the panel re-decides for its own request).
      screenContext: config?.rawScreenContext ?? null,
      ...(selectedContext ? { selectedContext } : {}),
      ...(deliverySessionId ? { deliverySessionId, deliveryAcceptsMarkdown } : {}),
      ...(deliveryAppCategory ? { deliveryAppCategory } : {}),
    };
  }

  // Consume the directives banked during reasoning so that exactly one
  // transcription result — batch or streaming — carries them.
  _takePendingResultExtras(timing) {
    const extras = {
      ...(timing?.recordingId && {
        timing: {
          recordingId: timing.recordingId,
          stopRequestedAt: timing.stopRequestedAt,
          rawMs: timing.rawMs,
        },
      }),
      ...(this.pendingAssistantConversation
        ? { assistantConversation: this.pendingAssistantConversation }
        : {}),
      ...(this.pendingSelectionEdit ? { selectionEdit: this.pendingSelectionEdit } : {}),
      ...(this.pendingCleanupFailure ? { cleanupFailure: this.pendingCleanupFailure } : {}),
    };
    this.pendingAssistantConversation = null;
    this.pendingSelectionEdit = null;
    this.pendingCleanupFailure = null;
    this._logCleanupOutcome(timing);
    return extras;
  }

  _logCleanupOutcome(timing, cancelledWaitMs) {
    // Saved at every log level, so a real miss can be explained later.
    // Statuses and sizes only: never the field text or the transcript.
    const outcome = timing?.outcome;
    if (outcome) {
      timing.outcome = null;
      const context = outcome.entry?.value;
      logTiming("logCleanupOutcome", {
        recordingId: timing.recordingId,
        rawMs: timing.rawMs,
        ...outcome.metrics,
        atEpochMs: Date.now(),
        fieldContext: outcome.entry?.status ?? "off",
        position: context ? cursorPosition(context) : null,
        beforeChars: context ? context.before.length : null,
        selectedChars: context ? context.selected.length : null,
        afterChars: context ? context.after.length : null,
        route: outcome.route ?? null,
        cleanup: outcome.cleanup,
        localFallback: Boolean(outcome.localFallback),
        ...(outcome.lunaFallback && { lunaFallback: true }),
        backstop: outcome.backstop ?? null,
        ...(cancelledWaitMs == null
          ? { cleanupFailed: Boolean(outcome.cleanupFailed) }
          : { cleanupCancelled: true, cancelledWaitMs }),
      });
    }
  }

  // Panel-first commands make no LLM call here: the panel resolves the Voice
  // Assistant scope itself.
  _bankPanelAgentCommand(
    text,
    agentName,
    config,
    {
      selectedContext,
      selectedText,
      deliverySessionId,
      deliveryAcceptsMarkdown,
      deliveryAppCategory,
    } = {}
  ) {
    const settings = getSettings();
    const command = this.voiceAgentRequested
      ? text
      : stripAgentAddress(
          text,
          agentName,
          config?.wakeWordLanguage ?? resolveWakeWordLanguage(settings),
          config?.snippets ?? settings.snippets
        );
    const transcript = selectedText === undefined ? command : `${command}\n\n"${selectedText}"`;
    this._bankAssistantDirective(transcript, config, {
      selectedContext,
      deliverySessionId,
      deliveryAcceptsMarkdown,
      deliveryAppCategory,
    });
    return text;
  }

  async processAgentCommand(text, model, agentName, config, wasCancelled = neverCancelled) {
    if (wasCancelled()) return text;
    const assistantSelectionContext = this.consumeAssistantSelectionContext();
    if (assistantSelectionContext) {
      // An in-panel selection is conversational context, not an editable OS
      // target. Keep it on the existing panel-first route and leave the
      // external selection replacement path completely untouched.
      this.selectionCapturePromise = null;
      return this._bankPanelAgentCommand(text, agentName, config, {
        selectedContext: assistantSelectionContext,
      });
    }

    let capture;
    try {
      capture = await this.consumeSelectionCapture();
    } catch (cause) {
      const error = new Error(
        `Selection edit could not safely read the selection: ${cause.message}`
      );
      error.code = "SELECTION_EDIT_CAPTURE_FAILED";
      error.messageKey = "hooks.audioRecording.selectionEditing.unavailable";
      error.selectionEditFatal = true;
      error.cause = cause;
      throw error;
    }
    if (wasCancelled()) return text;

    const captureDisposition = getSelectionCaptureDisposition(capture);
    const deliverySessionId =
      captureDisposition === "caret" && getSettings().autoPasteEnabled
        ? capture.sessionId
        : undefined;
    const deliveryAcceptsMarkdown = capture?.acceptsMarkdown === true;
    const toneStyle = await this.consumeToneStyle();
    const deliveryAppCategory = deliverySessionId ? toneStyle?.appCategory : undefined;

    if (!config?.selectionEditReachable) {
      // No in-place editor: the panel never types, so only a readable
      // selection is quoted; every other capture sends the plain command.
      return this._bankPanelAgentCommand(text, agentName, config, {
        selectedText:
          captureDisposition === "selection" && typeof capture?.text === "string"
            ? capture.text
            : undefined,
        deliverySessionId,
        deliveryAcceptsMarkdown,
        deliveryAppCategory,
      });
    }

    if (capture?.status === "too_large") {
      // A large selection definitely exists, so running the command as plain
      // agent dictation would paste over it — the one capture failure that
      // must not fall through.
      const error = new Error(
        `Selected text exceeds the ${capture.maxCharacters || 6000} character limit`
      );
      error.code = "SELECTION_EDIT_TOO_LARGE";
      error.messageKey = "hooks.audioRecording.selectionEditing.tooLarge";
      error.selectionEditFatal = true;
      throw error;
    }

    if (captureDisposition === "standalone" || captureDisposition === "caret") {
      return this._bankPanelAgentCommand(text, agentName, config, {
        deliverySessionId,
        deliveryAcceptsMarkdown,
        deliveryAppCategory,
      });
    }

    if (capture?.status !== "selected") {
      // A captured target changing, a synthetic-copy failure, or an unexpected
      // accessibility result is ambiguous: a normal agent paste could overwrite
      // unrelated selected text. Abort instead of falling through.
      const error = new Error("Selection edit could not safely verify the selected text");
      error.code = "SELECTION_EDIT_CAPTURE_FAILED";
      error.messageKey =
        captureDisposition === "changed"
          ? "hooks.audioRecording.selectionEditing.changed"
          : "hooks.audioRecording.selectionEditing.unavailable";
      error.selectionEditFatal = true;
      throw error;
    }

    // These are routing directives for this method, not reasoning options —
    // strip them before the config reaches ReasoningService.
    const { selectionEditReachable, rawScreenContext, wakeWordLanguage, ...reasoningOptions } =
      config ?? {};
    const selectionConfig = {
      ...reasoningOptions,
      maxTokens: Math.max(config?.maxTokens || 0, 8192),
      temperature: config?.temperature ?? 0.2,
      requireCompleteOutput: true,
    };
    const toneSentence = toneStyle ? selectionEditToneSentence(toneStyle) : "";
    const withToneSentence = (prompt) =>
      toneSentence ? `${String(prompt ?? "").trim()}\n\n${toneSentence}` : prompt;
    const completionMarker = `__ONLY_WHISPERS_SELECTION_COMPLETE_${crypto.randomUUID()}__`;
    selectionConfig.systemPrompt = buildSelectionEditSystemPrompt(
      withToneSentence(config?.systemPrompt),
      completionMarker
    );
    if (selectionConfig.textOnlySystemPrompt) {
      // The text-only retry prompt must carry the same selection-edit
      // instructions and marker, or a rejected screenshot loses the command.
      selectionConfig.textOnlySystemPrompt = buildSelectionEditSystemPrompt(
        withToneSentence(selectionConfig.textOnlySystemPrompt),
        completionMarker
      );
    }
    const userPrompt = buildSelectionEditUserPrompt(text, capture.text);

    try {
      const result = await this.processWithReasoningModel(
        userPrompt,
        model,
        agentName,
        selectionConfig
      );
      if (wasCancelled()) return text;
      if (!isSelectionQuestionResponse(result, completionMarker)) {
        const replacement = extractSelectionEditReplacement(result, completionMarker);
        this.pendingSelectionEdit = { sessionId: capture.sessionId };
        return replacement;
      }
    } catch (cause) {
      const error = Object.assign(new Error(`Selection edit failed: ${cause.message}`), cause);
      const failure =
        SELECTION_EDIT_FAILURE_COPY[cause.messageKey] || SELECTION_EDIT_FAILURE_COPY[cause.code];
      error.code = cause.code || "SELECTION_EDIT_REASONING_FAILED";
      error.messageKey = failure
        ? `hooks.audioRecording.selectionEditing.${failure}`
        : cause.messageKey || "hooks.audioRecording.selectionEditing.reasoningFailed";
      error.selectionEditFatal = true;
      error.cause = cause;
      throw error;
    }

    // The editor judged the command a question about the selection: answer it
    // in the panel with the selection quoted, leaving the selection untouched.
    return this._bankPanelAgentCommand(text, agentName, config, {
      selectedText: capture.text,
    });
  }

  async isReasoningAvailable() {
    return ReasoningService.isAvailable();
  }

  // Runs wherever a dictation's route is decided, with the reachability that
  // decision used. The notice reaches the user through the result extras.
  _noteCleanupRoute(settings, { kind, cleanupReachable }) {
    const { forget, notice } = cleanupUnconfiguredNotice(this._shownCleanupSetupKey, {
      skipped: kind === "skip",
      cleanupReachable,
      settings,
    });
    if (forget) this._shownCleanupSetupKey = null;
    if (notice && !this.pendingCleanupFailure) this.pendingCleanupFailure = notice;
  }

  // A BYOK cleanup model is selected, but the availability check found no API key
  // for any provider, so this one has none either. Reports the failure the cleanup
  // route raises when it runs, as the Cloud and streaming paths already do.
  _noteMissingCleanupKey(settings) {
    const cleanup = selectResolvedLLMConfig(settings, "dictationCleanup");
    if (cleanup.mode !== "providers" || cleanup.provider === "custom") return;
    this.pendingCleanupFailure = cleanupFailureFromError(
      providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
        provider: getProviderDisplayName(cleanup.provider),
        surface: "llm",
      })
    );
  }

  // The renderer confirms an unconfigured-cleanup notice once it is on screen, so
  // a dictation cancelled or discarded before then never uses up the warning.
  markCleanupNoticeShown(failure) {
    if (failure?.setupKey) this._shownCleanupSetupKey = failure.setupKey;
  }

  // Fixes which cleanup models this dictation may use, then warms them while
  // the user speaks: the ChatGPT plan socket skips the connect (no text is
  // sent), and the local runner reads the cleanup prompt. Called at recording
  // start, before any other warm-up; the route waits for it.
  beginCleanupMode() {
    window.electronAPI?.cancelCleanupReads?.();
    this.cleanupMode = null;
    this.cleanupRoute = null;
    this._fieldContext = null;
    const settings = getSettings();
    const instructions = getCleanupInstructions();
    const promise = resolveCleanupMode(this.voiceAgentRequested, instructions).then((mode) => {
      if (this._cleanupModePromise === promise) {
        this.cleanupMode = mode;
        if (mode !== "local-and-luna") this.cleanupRoute = cleanupRouteFor(mode, "");
        logger.logReasoning("CLEANUP_MODE", { mode });
        if (this._lunaMayClean()) {
          window.electronAPI?.chatgptSocketWarmup?.(
            cleanupPlanPrompt(
              getEffectiveCleanupModel(),
              ReasoningService.cleanupSystemPrompt(getAgentName()),
              settings.cleanupReasoningEffort
            )
          );
        }
        if (mode === "local-and-luna" || mode === "local-only") {
          void this._warmLocalCleanup(promise);
        }
      }
      return mode;
    });
    this._cleanupModePromise = promise;
    return promise;
  }

  // The request with field text has other rules and examples, so this waits for
  // the field read. It only looks at the result and never fixes it.
  async _warmLocalCleanup(modePromise) {
    const entry = this._fieldContext;
    await entry?.read;
    if (this._cleanupModePromise !== modePromise || entry?.status === "late") return;
    ReasoningService.warmLocalCleanup(getAgentName(), !!entry?.value);
  }

  // Reads the text around the cursor while the user speaks (dictation only,
  // after beginCleanupMode). Never waited for: see _fieldContextNow.
  beginFieldContextCapture(recordingId) {
    const entry = { value: null, status: "pending", frozen: false };
    this._fieldContext = entry;
    entry.read = Promise.resolve(window.electronAPI?.captureFieldContext?.(recordingId)).then(
      (context) => {
        if (entry.frozen) return;
        entry.status = context?.status || "unknown";
        entry.value = context?.status === "ok" ? context : null;
      },
      () => {
        if (!entry.frozen) entry.status = "unknown";
      }
    );
  }

  // The first reader fixes the context for the whole dictation, so every
  // request of it (prefills, guesses, the final one) carries the same block
  // and a prefill can be continued. A context that comes later is dropped.
  _fieldContextNow() {
    const entry = this._fieldContext;
    if (!entry) return null;
    if (!entry.frozen) {
      entry.frozen = true;
      if (entry.status === "pending") entry.status = "late";
      // Prefills and guesses then use the prompt with the field-context rules.
      if (entry.value && this._lunaMayClean()) {
        window.electronAPI?.chatgptSocketSetPrompt?.(
          cleanupPlanPrompt(
            getEffectiveCleanupModel(),
            ReasoningService.cleanupSystemPrompt(getAgentName(), true),
            getSettings().cleanupReasoningEffort
          )
        );
      }
    }
    return entry.value;
  }

  // A long draft can pick Luna before release. A short final still stays local
  // unless it contains Cyrillic or Greek letters.
  async _resolveCleanupRoute(text) {
    if (!this._cleanupModePromise) this.beginCleanupMode();
    await this._cleanupModePromise;
    if (!this.cleanupRoute || isShortDictation(text)) {
      this.cleanupRoute = cleanupRouteFor(this.cleanupMode, text);
    }
    return this.cleanupRoute;
  }

  // Only the first model may hand off to the other one.
  // `route` is the one the caller resolved: the shared field can be reset by
  // the next recording while this one awaits.
  async _cleanUp(route, text, agentName, config, wasCancelled, cleaningState, timing) {
    const { outcome, recordingId } = timing;
    const metrics = (outcome.metrics = { recordingId });
    config.cleanupTiming = metrics;
    const recording = this._cleanupModePromise;
    const short = isShortDictation(text);
    const model = getEffectiveCleanupModel();
    const canUseLuna = !outcome.lunaFallback && this.cleanupMode === "local-and-luna";
    const local = async () => {
      outcome.cleanup = "local";
      outcome.startedAt = performance.now();
      metrics.localState = "unknown";
      // A slow local model must not hold the pill after a click on its X.
      const cancelled = new Promise((_resolve, reject) => {
        this._stopWaitingForLocal = () => reject(new Error("Cleanup cancelled."));
      });
      try {
        const cleaning = this.processWithReasoningModel(text, LOCAL_CLEANUP_MODEL, agentName, {
          ...config,
          fieldContext: short ? null : config.fieldContext,
          provider: "local",
        });
        const result = await Promise.race([cleaning, cancelled]);
        if (!wasCancelled() && recording === this._cleanupModePromise)
          window.electronAPI?.cancelCleanupReads?.();
        return result;
      } finally {
        metrics.localMs = Math.round(performance.now() - outcome.startedAt);
        outcome.startedAt = null;
      }
    };
    if (route === "local") {
      try {
        return await local();
      } catch (error) {
        outcome.backstop = error.fieldContextRejection ?? null;
        // Only the number of words picks the model, so a slow local model never means Luna.
        const timedOut = error.code === "LOCAL_CLEANUP_TIMEOUT";
        if (wasCancelled() || short || !canUseLuna || timedOut) {
          outcome.cleanupFailed = true;
          throw error;
        }
        logger.warn("Local cleanup failed, using Luna", { error: error.message }, "notes");
        this.cleanupRoute = "luna";
        outcome.localFallback = true;
        logProgress(recordingId, "luna-selected");
        this.onStateChange?.({ ...cleaningState, isCleaningUp: true, cleanupProvider: "openai" });
      }
    }
    let lunaError;
    outcome.cleanup = "luna";
    outcome.startedAt = performance.now();
    try {
      return await this.processWithReasoningModel(text, model, agentName, config);
    } catch (error) {
      outcome.backstop = error.fieldContextRejection ?? outcome.backstop ?? null;
      lunaError = error;
    } finally {
      metrics.lunaMs = Math.round(performance.now() - outcome.startedAt);
      outcome.startedAt = null;
    }
    if (
      route === "luna" &&
      !wasCancelled() &&
      (await canRetryLocally(model, text)) &&
      !wasCancelled()
    ) {
      logger.warn(
        "Luna cleanup failed, using the local model",
        { error: lunaError.message },
        "notes"
      );
      outcome.lunaFallback = true;
      logProgress(recordingId, "local-selected");
      this.onStateChange?.({ ...cleaningState, isCleaningUp: true, cleanupProvider: "local" });
      try {
        return await local();
      } catch {
        // Keep the original Luna error if neither model could finish.
      }
    }
    outcome.cleanupFailed = true;
    throw lunaError;
  }

  async processTranscription(text, source, wasCancelled = neverCancelled, onReasoned, timing) {
    try {
      const result = await this.processTranscriptionCore(
        text,
        source,
        wasCancelled,
        onReasoned,
        timing
      );
      if (wasCancelled()) return result;
      return this.finalizeChineseScript(result);
    } catch (error) {
      attachTranscript(error, text);
      throw error;
    }
  }

  async processTranscriptionCore(
    text,
    source,
    wasCancelled = neverCancelled,
    onReasoned,
    timing = {}
  ) {
    const normalizedText = typeof text === "string" ? writeSpokenEmails(text.trim()) : "";
    const cleanupStartedAt = Date.now();

    if (!normalizedText) {
      logger.logReasoning("TRANSCRIPTION_EMPTY_SKIPPING_REASONING", {
        source,
        reason: "Empty text after normalization",
      });
      return normalizedText;
    }
    if (wasCancelled()) return normalizedText;

    logger.logReasoning("TRANSCRIPTION_RECEIVED", {
      source,
      textLength: normalizedText.length,
      textPreview: normalizedText.substring(0, 100) + (normalizedText.length > 100 ? "..." : ""),
      timestamp: new Date().toISOString(),
    });

    const cleanupModel = getEffectiveCleanupModel();
    const settings = getSettings();
    const cleanupProvider = settings.cleanupProvider || "auto";
    const agentName =
      typeof window !== "undefined" && window.localStorage ? getAgentName() : "Wisper";
    let route;
    // Before any await: the next recording may replace the field.
    const fieldContext = this._fieldContextNow();
    const fieldContextStatus = this._fieldContext?.status ?? "off";
    const outcome = (timing.outcome = { entry: this._fieldContext, cleanup: "none" });
    try {
      const screenContext = this.voiceAgentRequested ? await this.consumeScreenContext() : null;
      if (wasCancelled()) return normalizedText;
      route = resolveReasoningRoute(
        normalizedText,
        settings,
        agentName,
        this.voiceAgentRequested,
        screenContext,
        this.cleanupMode ?? (await this._cleanupModePromise)
      );
      outcome.route = route.kind;
      this._noteCleanupRoute(settings, route);
      if (route.kind === "skip") return normalizedText;
      const cleaningState = { isRecording: false, isProcessing: true };
      let cleanupRoute = null;
      if (route.kind === "cleanup") {
        cleanupRoute = await this._resolveCleanupRoute(normalizedText);
        if (wasCancelled() || !cleanupRoute) return normalizedText;
        if (cleanupRoute === "luna") {
          const available = await this.isReasoningAvailable();
          if (wasCancelled()) return normalizedText;
          if (!available) {
            const retry = await canRetryLocally(cleanupModel, normalizedText);
            if (wasCancelled()) return normalizedText;
            if (!retry) {
              this._noteMissingCleanupKey(settings);
              return normalizedText;
            }
            logger.warn("Luna unavailable, using the local model", { source }, "notes");
            outcome.lunaFallback = true;
            cleanupRoute = "local";
          }
        }
        // Tells the pill that the cleanup model now works on the text.
        logProgress(
          timing.recordingId,
          cleanupRoute === "local" ? "local-selected" : "luna-selected"
        );
        this.onStateChange?.({
          ...cleaningState,
          isCleaningUp: true,
          cleanupProvider: cleanupRoute === "local" ? "local" : "openai",
        });
      }

      const targetModel = route.kind === "agent" ? route.model : cleanupModel;
      const reasoningConfig =
        route.kind === "cleanup"
          ? {
              ...route.config,
              cleanupStartedAt,
              toneStyle: await this.consumeToneStyle(),
              readAhead: this._readAhead && {
                ...this._readAhead,
                fieldContext: fieldContextStatus,
              },
              fieldContext,
            }
          : route.config;

      logger.logReasoning("SENDING_TO_REASONING", {
        preparedTextLength: normalizedText.length,
        model: targetModel,
        provider: route.config?.provider || cleanupProvider,
        path: route.kind,
        disableThinking: reasoningConfig?.disableThinking,
      });

      const result =
        route.kind === "agent"
          ? await this.processAgentCommand(
              normalizedText,
              targetModel,
              agentName,
              {
                ...reasoningConfig,
                requiresAgent: true,
              },
              wasCancelled
            )
          : await this._cleanUp(
              cleanupRoute,
              normalizedText,
              agentName,
              reasoningConfig,
              wasCancelled,
              cleaningState,
              timing
            );

      logger.logReasoning("REASONING_SUCCESS", {
        resultLength: result.length,
        // A bad answer may hold words of the field, which are never logged.
        ...(!fieldContext && {
          resultPreview: result.substring(0, 100) + (result.length > 100 ? "..." : ""),
        }),
        processingTime: new Date().toISOString(),
      });

      // A blank reply must not wipe the dictation — keep the transcript (#1616).
      if (!hasTextContent(result)) return normalizedText;
      onReasoned?.();
      return result;
    } catch (error) {
      if (error.selectionEditFatal) throw error;
      if (wasCancelled()) return normalizedText;
      logger.logReasoning("REASONING_FAILED", {
        error: error.message,
        stack: error.stack,
        fallbackToCleanup: true,
      });
      logger.warn("Reasoning failed", { source, error: error.message }, "notes");
      if (route?.kind === "cleanup") this.pendingCleanupFailure = cleanupFailureFromError(error);
      if (route?.kind === "agent") this._notifyAgentReasoningFailed();
    }
    return normalizedText;
  }

  getCustomDictionaryArray() {
    return getSettings().customDictionary;
  }

  getCustomPrompt() {
    return getSettings().customPrompts.cleanup || undefined;
  }

  getKeyterms() {
    return this.getCustomDictionaryArray();
  }

  async requestBatchTranscription(audioBlob, proxyPayload, wasCancelled) {
    const call = MISTRAL_TRANSCRIPTION.ipc();
    if (!call) {
      throw new Error("Speech transcription is unavailable in this window");
    }
    proxyPayload.audioBuffer = await audioBlob.arrayBuffer();
    if (wasCancelled()) throw new DOMException("Dictation cancelled", "AbortError");
    const requestId = crypto.randomUUID();
    proxyPayload.requestId = requestId;
    this.batchRequestId = requestId;
    const classifyProxyFailure = (err) =>
      asProviderError(err, {
        provider: MISTRAL_TRANSCRIPTION.displayName,
        surface: "transcription",
      });
    let result;
    const unsubscribe = window.electronAPI?.onBatchDictationProvider?.((id, provider) => {
      if (id === requestId && id === this.batchRequestId && !wasCancelled()) {
        this.onSpeechProvider?.(provider);
      }
    });
    try {
      result = await call(proxyPayload);
    } catch (err) {
      throw classifyProxyFailure(err);
    } finally {
      unsubscribe?.();
      if (this.batchRequestId === requestId) this.batchRequestId = null;
    }
    if (result?.error) {
      // Main serialises an unclassified network failure as its bare
      // message (net::ERR_*), so classify the rebuilt error here.
      throw classifyProxyFailure(errorFromIpcResult(result));
    }
    return result;
  }

  async processWithOpenAIAPI(
    audioBlob,
    metadata = {},
    wasCancelled = neverCancelled,
    local = null
  ) {
    const timings = {};
    const apiCallStart = performance.now();
    const apiSettings = getSettings();
    const model = this.getTranscriptionModel();
    const proxyDictionaryPrompt = this.getWhisperPrompt(apiSettings);
    const proxyPayload = MISTRAL_TRANSCRIPTION.buildPayload({
      model,
      language: getBaseLanguageCode(this.getEffectiveSttLanguage(apiSettings)),
      dictionaryPrompt: proxyDictionaryPrompt,
    });
    if (metadata.preferLocal) proxyPayload.preferLocal = true;
    if (metadata.timing?.recordingId) proxyPayload.recordingId = metadata.timing.recordingId;
    logProgress(metadata.timing?.recordingId, "speech");
    let result = metadata.preferLocal
      ? await local?.finish(Math.round(performance.timeOrigin + metadata.stopRequestedAt))
      : null;
    if (wasCancelled()) throw new DOMException("Dictation cancelled", "AbortError");
    if (result?.error) throw errorFromIpcResult(result);
    result ??= await this.requestBatchTranscription(audioBlob, proxyPayload, wasCancelled);
    const provider = result?.source || "mistral";
    if (typeof result?.text !== "string")
      throw new Error("Speech model returned no transcript field");
    const rawTextReadyAt = performance.now();
    logProgress(metadata.timing?.recordingId, "speech-ready");
    const stt = {
      text: result.text.trim() ? result.text : "",
      provider,
      model: result.modelRevision ? `${result.model}@${result.modelRevision}` : result.model,
      latencyMs: Math.round(rawTextReadyAt - (metadata.stopRequestedAt ?? apiCallStart)),
    };
    if (metadata.timing) metadata.timing.rawMs = stt.latencyMs;
    const sendsDictionaryBias = provider === "mistral" && payloadSendsDictionaryBias(proxyPayload);
    const proxyText = this.stripTrailingDictionaryEcho(
      result?.text,
      sendsDictionaryBias ? proxyDictionaryPrompt : null
    );
    if (!proxyText?.trim()) {
      throw Object.assign(new Error("No speech detected in audio"), {
        code: "NO_SPEECH_DETECTED",
        ...(stt.text === "" && { stt }),
      });
    }
    if (sendsDictionaryBias && this.isDictionaryEcho(result.text)) {
      throw dictionaryEchoError();
    }
    timings.transcriptionProcessingDurationMs = Math.round(rawTextReadyAt - apiCallStart);
    const reasoningStart = performance.now();
    let source = provider;
    const text = await this.processTranscription(
      proxyText,
      provider,
      wasCancelled,
      () => {
        source = `${provider}-reasoned`;
      },
      metadata.timing
    );
    timings.reasoningProcessingDurationMs = Math.round(performance.now() - reasoningStart);

    return {
      success: true,
      text,
      rawText: proxyText,
      stt,
      source,
      model: result.model || model,
      timings,
      // A model's answer was used, so the paste keeps its case and period.
      cleanupApplied: source !== provider,
    };
  }

  getTranscriptionModel() {
    return resolveMistralModel(getSettings().cloudTranscriptionModel);
  }

  async safePaste(text, options = {}) {
    try {
      const result = await window.electronAPI.pasteText(text, options);
      if (
        result?.success === false &&
        result.code === "ACCESSIBILITY_PERMISSION_REQUIRED" &&
        result.clipboardCopied === true
      ) {
        this.onError?.({
          title: "Paste Error",
          code: result.code,
          clipboardCopied: true,
          transcript: text,
        });
        return { pasted: false, clipboardCopied: true };
      }
      return {
        pasted: result?.pasted === true,
        ...(result?.clipboardCopied && { clipboardCopied: true }),
        ...(result?.reason ? { reason: result.reason } : {}),
      };
    } catch (error) {
      const message =
        error?.message ??
        (typeof error?.toString === "function" ? error.toString() : String(error));
      this.onError?.({
        title: "Paste Error",
        code: "PASTE_FAILED",
        // Keep the platform's guidance, without Electron's IPC wrapper around it.
        description: message.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, ""),
      });
      return { pasted: false };
    }
  }

  async saveTranscription(
    text,
    rawText = null,
    { clientTranscriptionId, analyticsOccurredAt, stt } = {}
  ) {
    const { dataRetentionEnabled, audioRetentionDays } = getSettings();
    if (!dataRetentionEnabled) {
      logger.debug("Skipping transcription save — data retention disabled", {}, "audio");
      this.lastAudioBlob = null;
      this.lastAudioMetadata = null;
      return true;
    }

    // Another recording may finish while the history row is being saved.
    const audioBlob = this.lastAudioBlob;
    const audioMetadata = this.lastAudioMetadata;
    this.lastAudioBlob = null;
    this.lastAudioMetadata = null;
    const eventId = clientTranscriptionId || crypto.randomUUID();
    const occurredAt = analyticsOccurredAt ? new Date(analyticsOccurredAt) : new Date();
    const expectAudio = !!audioBlob && audioRetentionDays > 0;
    logProgress(eventId, "save");
    try {
      const result = await window.electronAPI.saveTranscription(text, rawText, {
        clientTranscriptionId: eventId,
        analyticsOccurredAt: occurredAt.toISOString(),
        spooled: hasRecordingSpool(eventId),
        expectAudio,
      });

      // Save audio if we have a captured blob and the transcription was saved successfully
      if (result?.id) logProgress(eventId, "text-saved");
      if (result?.id && expectAudio) {
        try {
          await saveRecordingAudio(result.id, audioBlob, {
            ...audioMetadata,
            ...(stt ? { stt } : {}),
          });
        } catch (audioErr) {
          // Non-blocking: transcription is saved even if audio save fails
          logger.warn("Failed to save transcription audio", { error: audioErr.message }, "audio");
        }
      }

      return true;
    } catch (error) {
      return false;
    } finally {
      logProgress(eventId, "save-settled");
    }
  }

  async saveFailedTranscription(
    errorMessage,
    errorCode = null,
    metadata = {},
    { transcript = "", clientTranscriptionId } = {}
  ) {
    const { dataRetentionEnabled, audioRetentionDays } = getSettings();
    if (!dataRetentionEnabled) {
      logger.debug("Skipping failed transcription save — data retention disabled", {}, "audio");
      this.lastAudioBlob = null;
      this.lastAudioMetadata = null;
      return;
    }

    const audioBlob = this.lastAudioBlob;
    this.lastAudioBlob = null;
    this.lastAudioMetadata = null;
    try {
      // Empty when transcription itself failed; otherwise the transcript a later
      // step could not process, kept as both the entry's text and its raw text.
      const keptTranscript = typeof transcript === "string" ? transcript : "";
      const expectAudio = !!audioBlob && audioRetentionDays > 0;
      const result = await window.electronAPI.saveTranscription(
        keptTranscript,
        keptTranscript || null,
        {
          status: "failed",
          spooled: hasRecordingSpool(clientTranscriptionId),
          expectAudio,
          errorMessage,
          errorCode,
          ...(clientTranscriptionId ? { clientTranscriptionId } : {}),
          ...(metadata?.analyticsOccurredAt
            ? { analyticsOccurredAt: metadata.analyticsOccurredAt }
            : {}),
        }
      );

      if (result?.id && expectAudio) {
        try {
          const durationMs = metadata?.durationSeconds
            ? Math.round(metadata.durationSeconds * 1000)
            : null;
          await saveRecordingAudio(result.id, audioBlob, {
            durationMs,
            provider: metadata.stt?.provider ?? null,
            model: metadata.stt?.model ?? null,
            ...(metadata.stt && { stt: metadata.stt }),
          });
        } catch (audioErr) {
          logger.warn(
            "Failed to save audio for failed transcription",
            {
              error: audioErr.message,
            },
            "audio"
          );
        }
      }
    } catch (error) {
      logger.error(
        "Failed to save failed transcription record",
        {
          error: error.message,
        },
        "audio"
      );
    }
  }

  async saveDiscardedTranscription(blob, durationSeconds, analyticsOccurredAt = null) {
    let saved;
    try {
      saved = await window.electronAPI.saveTranscription("", null, {
        status: "discarded",
        expectAudio: !!blob,
        ...(analyticsOccurredAt ? { analyticsOccurredAt } : {}),
      });
      if (!saved?.id) return;

      if (blob) {
        const durationMs = durationSeconds ? Math.round(durationSeconds * 1000) : null;
        const result = await saveRecordingAudio(saved.id, blob, {
          durationMs,
          provider: null,
          model: null,
        });
        if (!result?.success) throw new Error("Failed to save discarded audio");
      }
    } catch (error) {
      logger.error(
        "Failed to save discarded transcription record",
        { error: error.message },
        "audio"
      );
      // A discarded row is only recoverable through its audio; if the audio save
      // failed, drop the dead row instead of leaving an empty unrecoverable entry. See #907.
      if (saved?.id) {
        try {
          await window.electronAPI.removeEmptyRecording(saved.id, saved.transcription.desktop_rev);
        } catch (cleanupError) {
          logger.warn(
            "Failed to clean up discarded row after audio save failure",
            { error: cleanupError.message },
            "audio"
          );
        }
      }
    }
  }

  // Recordings a hung or crashed app never saved come back as failed entries
  // the user can retry. One that fails to save stays spooled for the next
  // launch. Runs at launch, which also opens the spool before any recording.
  async recoverInterruptedRecordings(errorMessage) {
    let recordings;
    try {
      recordings = await takeInterruptedRecordings();
    } catch (error) {
      logger.warn("Failed to read interrupted recordings", { error: error.message }, "audio");
      return;
    }
    const { dataRetentionEnabled, audioRetentionDays } = getSettings();
    const keepAudio = dataRetentionEnabled && audioRetentionDays > 0;
    for (const recording of recordings) {
      if (!keepAudio || (await this._saveInterruptedRecording(recording, errorMessage))) {
        recording.discard();
      }
    }
  }

  async _saveInterruptedRecording({ sessionId, segments, startedAt, durationMs }, errorMessage) {
    let audio;
    try {
      audio = await this.mergeRecordedSegments(segments);
    } catch (error) {
      logger.warn("Failed to merge interrupted recording", { error: error.message }, "audio");
      audio = this.getLargestRecordedSegment(segments);
    }
    // Header-only chunks: the app hung before any audio was captured.
    if (!audio) return true;

    let saved;
    try {
      saved = await window.electronAPI.saveTranscription("", null, {
        status: "failed",
        errorMessage,
        errorCode: "CRASH_RECOVERY",
        clientTranscriptionId: sessionId,
        expectAudio: true,
        analyticsOccurredAt: new Date(startedAt).toISOString(),
      });
      if (!saved?.id) return false;
      if (saved.existing === "complete") return true;
      const audioResult = await saveRecordingAudio(saved.id, audio, {
        durationMs,
        provider: null,
        model: null,
      });
      // Delete or Clear won while we read the blob. Don't recover it again on restart.
      if (audioResult?.code === "gone") return true;
      if (!audioResult?.success) throw new Error("Failed to save recovered audio");
      logger.info("Recovered interrupted recording", { id: saved.id, durationMs }, "audio");
      return true;
    } catch (error) {
      logger.error("Failed to save interrupted recording", { error: error.message }, "audio");
      if (saved?.existing) return false;
      // Without its audio the row can't be retried; the next launch tries again.
      if (saved?.id) {
        await window.electronAPI
          .removeEmptyRecording(saved.id, saved.transcription?.desktop_rev)
          .catch(() => {});
      }
      return false;
    }
  }

  getState() {
    return {
      isRecording: this.isRecording,
      isProcessing: this.isProcessing,
      isStreaming: this.isStreaming,
      isStreamingStartInProgress: this.streamingStartInProgress,
      isFinalizingStreaming: Boolean(this._streamingStopPromise),
      micCaptureStatus: this.micCaptureStatus,
    };
  }

  shouldUseStreaming() {
    return hasMistralKey(getSettings().mistralApiKey) && !(this.mistralRetryAt > Date.now());
  }

  warmLocalRecording() {
    const startedAt = this.recordingStartTime;
    const recordingId = this.startTiming?.recordingId;
    const chunks = this.isStreaming ? this.streamingFallbackChunks : this.audioChunks;
    const recorder = this.isStreaming ? this.streamingFallbackRecorder : this.mediaRecorder;
    // The recording has already taken the local route, even while the model loads.
    this.onSpeechProvider?.("local");
    void window.electronAPI
      ?.warmLocalModel?.(true)
      .then(async (ready) => {
        if (ready && this.isRecording && this.recordingStartTime === startedAt) {
          this.onSpeechProvider?.(ready.provider ?? "parakeet");
          const segments = this.isStreaming ? this._streamingFallbackSegments : this._batchSegments;
          const currentRecorder = this.isStreaming
            ? this.streamingFallbackRecorder
            : this.mediaRecorder;
          if (
            recorder &&
            currentRecorder === recorder &&
            !segments?.length &&
            (recorder.mimeType || "audio/webm").startsWith("audio/webm") &&
            window.electronAPI.writeLocalRecordingChunk &&
            !this.liveLocalRecording
          ) {
            this.liveLocalRecording = createLiveLocalRecording(
              chunks,
              startedAt,
              window.electronAPI,
              recordingId
            );
            this.liveLocalRecording.update(chunks);
            const local = this.liveLocalRecording;
            if (this.isStreaming || !this._localLive || (!ready.gpuReady && !ready.starting))
              return;
            await this._cleanupModePromise;
            if (!this._lunaMayClean()) return;
            const gpuReady =
              ready.gpuReady || (await window.electronAPI.warmLocalModel("waitForGpu"));
            if (
              gpuReady &&
              this.isRecording &&
              this.stopRequestedAt == null &&
              local === this.liveLocalRecording &&
              this._lunaMayClean()
            )
              local.enableDrafts();
          }
        }
      })
      .catch((error) =>
        logger.warn("Local model warmup failed", { error: error.message }, "audio")
      );
  }

  cancelLiveLocalRecording(local = this.liveLocalRecording) {
    local?.cancel();
    if (this.liveLocalRecording === local) this.liveLocalRecording = null;
  }

  async warmupStreamingConnection() {
    if (!this.shouldUseStreaming()) {
      logger.debug("Streaming warmup skipped - not in streaming mode", {}, "streaming");
      return false;
    }

    try {
      const providerName = this.getStreamingProviderName();
      const provider = STREAMING_PROVIDERS[providerName];
      const mistralKey = getSettings().mistralApiKey;
      const [, wsResult] = await Promise.all([
        this.cacheMicrophoneDeviceId(),
        provider.warmup(
          buildStreamingSessionOptions({
            language: getSettings().preferredLanguage,
            keyterms: this.getKeyterms(),
          })
        ),
      ]);

      if (wsResult.retryAt && mistralKey === getSettings().mistralApiKey) {
        this.mistralRetryAt = wsResult.retryAt;
      }
      if (wsResult.success) {
        await this._preloadStreamingInput();
        this.warmupFailureStreak = 0;
        logger.info(
          "Streaming connection warmed up",
          { alreadyWarm: wsResult.alreadyWarm, micCached: !!this.cachedMicDeviceId },
          "streaming"
        );
        return true;
      } else if (wsResult.code === "NO_API") {
        logger.debug("Streaming warmup skipped - API not configured", {}, "streaming");
        return false;
      } else {
        this._reportWarmupFailure(providerName, wsResult.error, wsResult.code);
        return false;
      }
    } catch (error) {
      this._reportWarmupFailure(this.getStreamingProviderName(), error.message, error.code);
      return false;
    }
  }

  // Warmup exercises the same connect that recording start will make, so a
  // failing warmup predicts a guaranteed user-facing failure at the next
  // keypress — #1624 logged exactly this on every idle cycle for days at warn
  // level and nobody saw it. Error level, provider named, streak counted.
  _reportWarmupFailure(provider, error, code) {
    this.warmupFailureStreak += 1;
    logger.error(
      "Streaming warmup failed",
      { provider, error, code, consecutiveFailures: this.warmupFailureStreak },
      "streaming"
    );
  }

  // Opens no mic and sends nothing. When the first live dictation had to make the context itself,
  // the mic was already open and its first words were lost.
  async _preloadStreamingInput() {
    if (!this.shouldUseStreaming()) return;
    try {
      const audioContext = await this.getOrCreateAudioContext();
      if (!this.workletModuleLoaded) {
        await audioContext.audioWorklet.addModule(this.getWorkletBlobUrl());
        this.workletModuleLoaded = true;
        logger.debug("AudioWorklet module pre-loaded", {}, "streaming");
      }
    } catch (e) {
      logger.debug(
        "AudioWorklet pre-load failed (will retry on recording)",
        { error: e.message },
        "streaming"
      );
    }
  }

  async getOrCreateAudioContext(timing) {
    if (this.persistentAudioContext && this.persistentAudioContext.state !== "closed") {
      if (timing) timing.levelCtxState = this.persistentAudioContext.state;
      if (this.persistentAudioContext.state === "suspended") {
        await this.persistentAudioContext.resume();
      }
      return this.persistentAudioContext;
    }
    this.persistentAudioContext = new AudioContext({ sampleRate: 16000 });
    this.workletModuleLoaded = false;
    return this.persistentAudioContext;
  }

  async _openStreamingInput(stream, timing) {
    const audioContext = await this.getOrCreateAudioContext(timing);
    if (!this.workletModuleLoaded) {
      await audioContext.audioWorklet.addModule(this.getWorkletBlobUrl());
      this.workletModuleLoaded = true;
    }
    const source = audioContext.createMediaStreamSource(stream);
    const processor = new AudioWorkletNode(audioContext, "pcm-streaming-processor");
    source.connect(processor);
    return { audioContext, source, processor };
  }

  startStreamingFallbackRecorder(stream, prepared) {
    try {
      const recorder = prepared?.recorder ?? new MediaRecorder(stream);
      const chunks = prepared?.recorder ? prepared.chunks : [];
      const spoolChunk = this._recordingSpool?.addSegment(recorder.mimeType || "audio/webm");
      chunks.forEach((chunk) => spoolChunk?.(chunk));
      recorder.ondataavailable = (event) => {
        if (event.data?.size > 0) {
          chunks.push(event.data);
          spoolChunk?.(event.data);
          this.liveLocalRecording?.update(chunks);
        }
      };
      if (!prepared?.recorder) recorder.start(RECORDING_TIMESLICE_MS);
      this.streamingFallbackRecorder = recorder;
      this.streamingFallbackChunks = chunks;
      return recorder;
    } catch (error) {
      logger.debug("Fallback recorder failed to start", { error: error.message }, "streaming");
      this.streamingFallbackRecorder = null;
      return null;
    }
  }

  async finishStreamingFallbackSegment() {
    const recorder = this.streamingFallbackRecorder;
    if (!recorder) return null;
    const chunks = this.streamingFallbackChunks;
    const collect = () => new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
    let blob;
    if (recorder.state === "recording") {
      blob = await new Promise((resolve) => {
        recorder.onstop = () => resolve(collect());
        recorder.stop();
      });
    } else {
      // The recorder auto-stops when its track dies; its chunks still hold the
      // audio captured up to that point.
      blob = collect();
    }
    this.streamingFallbackRecorder = null;
    this.streamingFallbackChunks = [];
    if (blob?.size > 0) this._streamingFallbackSegments.push(blob);
    return blob;
  }

  async replaceStreamingMic(replacement, previous) {
    this._discardCleanupReads();
    this.cancelLiveLocalRecording();
    if (!this.streamingProcessor || !this.streamingAudioContext) {
      throw new Error("Streaming audio pipeline is unavailable");
    }
    const swap = (async () => {
      const nextSource = this.streamingAudioContext.createMediaStreamSource(replacement);
      nextSource.connect(this.streamingProcessor);
      this.streamingSource?.disconnect();
      this.streamingSource = nextSource;
      if (this.streamingAnalyser) this.streamingSource.connect(this.streamingAnalyser);
      await this.finishStreamingFallbackSegment();
      if (!this.isStreaming || !this.isRecording) {
        throw new Error("Streaming stopped during microphone recovery");
      }
      this.startStreamingFallbackRecorder(replacement);
      previous?.getTracks().forEach((track) => track.stop());
      this.streamingStream = replacement;
    })();
    // Expose the swap so stopStreamingRecording can wait for it instead of
    // racing it (losing the newest fallback segment / orphaning a recorder).
    this._streamingMicSwapPromise = swap.catch(() => {});
    try {
      await swap;
    } finally {
      this._streamingMicSwapPromise = null;
    }
  }

  _waitForStreamingStartSettlement() {
    if (!this.streamingStartInProgress) return Promise.resolve();
    return new Promise((resolve) => {
      this._streamingStartSettlementWaiters.push(resolve);
    });
  }

  _settleStreamingStart() {
    this.streamingStartInProgress = false;
    for (const resolve of this._streamingStartSettlementWaiters.splice(0)) resolve();
  }

  // Turns a failed dictation-realtime-start result into a batch fallback or
  // the error the user must see.
  classifyStreamingStartResult(res) {
    if (res.success) return res;
    if (res.code === "NO_API") return { needsFallback: true };
    // Keep the full recording for batch transcription if the stream cannot start.
    this.streamingFallbackReason = "session_unavailable";
    logger.warn("Live stream unavailable, using batch", { error: res.error }, "streaming");
    return { needsFallback: true };
  }

  async startStreamingRecording(forceDefaultMic = false, events = {}) {
    const recordingId = events.recordingId ?? crypto.randomUUID();
    let usedPreparedCapture = false;
    let sessionId = null;
    let providerName = null;
    let startWasCancelled = () => false;
    this._startInProgress = true;
    try {
      if (this.streamingStartInProgress) {
        return false;
      }
      this.streamingStartInProgress = true;

      if (this.isRecording || this.isStreaming || this.isProcessing || this._streamingStopPromise) {
        this._settleStreamingStart();
        return false;
      }

      this.stopRequestedDuringStreamingStart = false;
      this.stopRequestedAt = null;
      // Cancellation can arrive before the first mic lookup resolves.
      logProgress(recordingId, "mic-start");
      this.startTiming = { recordingId };
      sessionId = (this._streamingSessionGeneration || 0) + 1;
      this._streamingSessionGeneration = sessionId;
      this.streamingFallbackReason = null;
      this._streamingFailoverReason = null;
      this._streamingSpeechGateState = createLocalSpeechGateState();
      this._streamingSpeechEndAt = null;
      this._activeStreamingSessionId = sessionId;
      providerName = this.getStreamingProviderName();
      this._activeStreamingProviderName = providerName;
      const ownsSession = () => this._activeStreamingSessionId === sessionId;
      const cancellationGeneration = this._streamingCancellationGeneration;
      startWasCancelled = () => cancellationGeneration !== this._streamingCancellationGeneration;

      const t0 = performance.now();
      const prepared = forceDefaultMic ? null : await this.preparedMicCapture.take();
      if (startWasCancelled()) {
        this._disposePrepared(prepared);
        this._settleStreamingStart();
        return false;
      }
      if (prepared && Date.now() - prepared.startedAt > PRE_ROLL_MAX_AGE_MS)
        discardPreRoll(prepared);
      usedPreparedCapture = !!prepared;
      const micRequestAt = prepared?.micRequestAt ?? performance.now();
      const constraints =
        prepared?.constraints ?? (await this.getAudioConstraints(forceDefaultMic));
      if (startWasCancelled()) {
        this._settleStreamingStart();
        return false;
      }
      const tConstraints = performance.now();

      // 1. Get mic stream (can take 10-15s on a cold driver — unless a prepared
      //    capture already opened the device).
      const timing = prepared?.timing ?? {};
      timing.recordingId = recordingId;
      this.startTiming = timing;
      const stream =
        prepared?.stream ??
        (await this._acquireCaptureStream(constraints, timing, startWasCancelled));
      // Cancellation must be able to stop the mic while the worklet loads.
      this.streamingStream = stream;
      const tMedia = performance.now();

      const audioTrack = stream.getAudioTracks()[0];

      if (audioTrack) {
        const settings = audioTrack.getSettings();
        logger.info(
          "Streaming recording started with microphone",
          {
            label: audioTrack.label,
            deviceId: settings.deviceId?.slice(0, 20) + "...",
            sampleRate: settings.sampleRate,
            usedCachedId: !!this.cachedMicDeviceId,
            muted: audioTrack.muted,
            readyState: audioTrack.readyState,
          },
          "audio"
        );
      }

      // Start fallback recorder in case streaming produces no results.
      this._streamingFallbackSegments = [];
      this._recordingSpool = this._startRecordingSpool(recordingId);
      this.startStreamingFallbackRecorder(stream, prepared);

      if (startWasCancelled()) {
        await this.cleanupStreaming();
        this._settleStreamingStart();
        return false;
      }

      // 2. Set up audio pipeline so frames flow the instant WebSocket is ready.
      //    Frames sent before the connection is open are buffered (bounded) by
      //    sendAudio(), not dropped.
      const { audioContext, source, processor } =
        (await prepared?.pcmTap?.ready) ?? (await this._openStreamingInput(stream, timing));
      this.streamingAudioContext = audioContext;
      watchLevelContext(audioContext, timing);
      this.streamingSource = source;
      this.streamingProcessor = processor;

      // Level source for the live waveform: the batch path reads the
      // speech-gate analyser, which never attaches to streaming recordings.
      this.streamingAnalyser = audioContext.createAnalyser();
      this.streamingAnalyser.fftSize = 2048;
      this.streamingSource.connect(this.streamingAnalyser);

      const provider = this.getStreamingProvider(providerName);
      // Decided once, with the provider, so a config refresh mid-recording
      // cannot change how this session's stream errors are handled. Only a
      // session whose fallback recorder started has a capture to fail over
      // to; stop finishes that recorder before a refused commit can arrive.
      const failsOver = Boolean(this.streamingFallbackRecorder) && provider.failsOverToBatch;

      const firstChunk = Promise.withResolvers();
      this.streamingProcessor.port.onmessage = (event) => {
        // The worklet posts its remaining PCM followed by a "flushed" sentinel
        // on stop; the sentinel must not be sent as audio (realtime backends
        // reject the odd-length non-PCM bytes with "Invalid audio data").
        if (!ownsSession() || !this.isStreaming) return;
        if (event.data === "flushed") {
          this._streamingFlushResolve?.();
          return;
        }
        if (firstChunk.resolve) {
          firstChunk.resolve(performance.now());
          firstChunk.resolve = null;
        }
        // Measured from the first chunk: a recording that fails over later
        // still has its opening words in the gate.
        const levels = recordPcm16SpeechWindow(this._streamingSpeechGateState, event.data);
        this._watchMicSound(levels.rms, levels.windowCount * 50);
        // The end of the last 25 ms with speech, for the early cleanup. A chunk
        // is 50 ms of audio that ended about now.
        const samples = new Int16Array(event.data);
        for (let start = 0; start < samples.length; start += 400) {
          const part = samples.subarray(start, start + 400);
          let sum = 0;
          for (const sample of part) sum += Math.abs(sample);
          if (sum / part.length > EARLY_CLEANUP_SPEECH_LEVEL) {
            this._streamingSpeechEndAt =
              performance.now() - (samples.length - start - part.length) / 16;
          }
        }
        if (this._streamingFailoverReason) return;
        provider.send(event.data);
      };

      this.isStreaming = true;

      const tPipeline = performance.now();

      // 3. Register IPC event listeners BEFORE connecting, so no transcript
      //    events are lost during the connect handshake.
      this.streamingFinalText = "";
      this.streamingPartialText = "";
      this.streamingTextBump = null;
      this.streamingTextDebounce = null;

      const partialCleanup = provider.onPartial((text) => {
        if (!ownsSession() || this._streamingFailoverReason) return;
        this.streamingPartialText = text;
        this._streamingTextAt = performance.now();
        this.streamingTextBump?.();
        this.onPartialTranscript?.(text);
        this._rollCleanupPrefill();
      });

      const finalCleanup = provider.onFinal((text) => {
        if (!ownsSession() || this._streamingFailoverReason) return;
        // text = accumulated final text from streaming provider.
        // Extract just the new segment (delta from previous accumulated final).
        const prevLen = this.streamingFinalText.length;
        this.streamingFinalText = text;
        this.streamingPartialText = "";
        this._streamingTextAt = performance.now();
        this.streamingTextBump?.();
        this._rollCleanupPrefill();
        const newSegment = text.slice(prevLen);
        if (newSegment) {
          this.onStreamingCommit?.(newSegment);
        }
      });

      const errorCleanup = provider.onError((error) => {
        if (!ownsSession() || startWasCancelled()) return;
        logger.error("Streaming provider error", { error }, "streaming");
        // The fallback recorder has the whole capture, so keep recording and
        // transcribe it when the user stops speaking.
        if (failsOver) {
          if (!this._streamingFailoverReason) {
            this._streamingFailoverReason = "stream_no_final";
            this.warmLocalRecording();
          }
          return;
        }
        this.onError?.({
          title: "Streaming Error",
          description: error,
        });
        if (this.isStreaming) {
          logger.warn("Connection lost during streaming, auto-stopping", {}, "streaming");
          this.stopStreamingRecording().catch((e) => {
            logger.error(
              "Auto-stop after connection loss failed",
              { error: e.message },
              "streaming"
            );
          });
        }
      });

      const sessionEndCleanup = provider.onSessionEnd((data) => {
        if (!ownsSession() || this._streamingFailoverReason) return;
        logger.debug("Streaming session ended", data, "streaming");
        if (data.text) {
          this.streamingFinalText = data.text;
        }
      });

      this.streamingCleanupFns = [partialCleanup, finalCleanup, errorCleanup, sessionEndCleanup];
      this.streamingCleanupFns.push(() => firstChunk.resolve?.(null));
      this._cleanupGuess = this._newCleanupGuess();
      this._localLive = null;
      const guessTimer = setInterval(() => this._sendCleanupGuess(), 50);
      this.streamingCleanupFns.push(() => clearInterval(guessTimer));
      if (startWasCancelled()) {
        // Cancelled while the mic was opening: never flip to recording.
        await this.cleanupStreaming();
        // cancelStreamingRecording may already be awaiting this start's
        // settlement before it can disconnect the provider.
        this._settleStreamingStart();
        this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });
        return false;
      }
      this.isRecording = true;
      this.recordingStartTime = prepared?.recorder ? prepared.startedAt : Date.now();
      const details = {
        constraintsMs: Math.round(tConstraints - t0),
        getUserMediaMs: Math.round(tMedia - tConstraints),
        pipelineMs: Math.round(tPipeline - tMedia),
        usedPreparedCapture,
      };
      this._stopMicTiming = logMicStart(
        firstChunk.promise,
        t0,
        timing,
        micRequestAt,
        prepared?.lookupDoneAt ?? tConstraints,
        prepared?.micOpenAt ?? tMedia,
        details,
        events,
        true
      );
      const stopTiming = this._stopMicTiming;
      this.streamingCleanupFns.push(() => stopTiming(performance.now()));
      this.onStateChange?.({ isRecording: true, isProcessing: false, isStreaming: true });

      // Start the provider before queued mic messages can reach main.
      const sessionOptions = buildStreamingSessionOptions({
        language: this.getEffectiveSttLanguage(getSettings()),
        keyterms: this.getKeyterms(),
      });
      const mistralKey = getSettings().mistralApiKey;
      const [startResult] = await Promise.all([
        provider.start(sessionOptions),
        this.beginMicRecovery(stream),
      ]);
      if (startResult.retryAt && mistralKey === getSettings().mistralApiKey) {
        this.mistralRetryAt = startResult.retryAt;
      }
      const result = this.classifyStreamingStartResult(startResult);
      const tWs = performance.now();
      details.wsConnectMs = Math.round(tWs - tPipeline);
      details.totalMs = Math.round(tWs - t0);
      details.usedWarmConnection = result.usedWarmConnection;
      this._settleStreamingStart();
      if (startWasCancelled()) return false;

      // A live start failure keeps this capture: the fallback recorder has held
      // the audio since the mic opened, and reopening the mic for a batch
      // recording would lose it.
      if (result.needsFallback && this.streamingFallbackReason && this.streamingFallbackRecorder) {
        this._streamingFailoverReason = this.streamingFallbackReason;
        this.streamingFallbackReason = null;
        this.warmLocalRecording();
        logger.info(
          "Live stream unavailable, keeping the recording for batch transcription",
          { reason: this._streamingFailoverReason },
          "streaming"
        );
      } else if (result.needsFallback) {
        this.isRecording = false;
        this.recordingStartTime = null;
        this.stopRequestedDuringStreamingStart = false;
        timing.restarted = true;
        await this.cleanupStreaming();
        this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });
        logger.debug("Streaming unavailable, falling back to regular recording", {}, "streaming");
        return this.startRecording(false, undefined, events);
      }

      if (ownsSession() && !this._streamingFailoverReason) this.onSpeechProvider?.("mistral");

      if (this.stopRequestedDuringStreamingStart) {
        this.stopRequestedDuringStreamingStart = false;
        logger.debug("Applying deferred streaming stop requested during startup", {}, "streaming");
        return this.stopStreamingRecording();
      }
      return true;
    } catch (error) {
      const stopRequested = this.stopRequestedDuringStreamingStart;
      this._settleStreamingStart();
      this.stopRequestedDuringStreamingStart = false;

      if (startWasCancelled()) {
        // The cancel ran before this start created its spool, and this path
        // skips cleanupStreaming.
        this._takeRecordingSpool()?.finish();
        return false;
      }

      if (isStaleDeviceError(error) && !forceDefaultMic && !stopRequested) {
        // Pinned mic is gone (Chromium rotates IDs / device unplugged). Retry once on the default mic. See #900.
        logger.warn(
          "Pinned microphone unavailable, retrying streaming on default mic",
          {},
          "streaming"
        );
        await this.cleanupStreaming();
        this.isRecording = false;
        this.recordingStartTime = null;
        this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });
        return this.startStreamingRecording(true, events);
      }

      logger.error(
        "Failed to start streaming recording",
        { provider: providerName, error: error.message, code: error.code },
        "streaming"
      );

      logDelivery({ recordingId }, "failed");
      let errorTitle = "Streaming Error";
      let errorDescription = `Failed to start streaming: ${error.message}`;

      if (MIC_UNAVAILABLE_ERRORS.has(error.name)) window.electronAPI?.showMicrophoneRequired?.();

      if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") {
        errorTitle = "Microphone Access Denied";
        errorDescription =
          "Please grant microphone permission in your system settings and try again.";
      } else if (error.code === "NETWORK_ERROR") {
        errorTitle = "streaming.errors.cloudUnreachable.title";
        errorDescription = error.messageKey || "streaming.errors.cloudUnreachable.generic";
      } else if (error.code === "LIMIT_REACHED") {
        // Titled by getRecordingErrorTitle, like the batch upload's limit error.
        errorDescription = error.message;
      } else if (error.name === "MicUnusableError") {
        errorTitle = "Microphone Muted";
        errorDescription =
          "Your microphones stayed muted and produced no audio. Please check your sound input settings and try again.";
      }

      this.onError?.({
        code: error.code,
        messageKey: error.messageKey,
        title: errorTitle,
        description: errorDescription,
      });

      await this.cleanupStreaming();
      this.isRecording = false;
      this.recordingStartTime = null;
      this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });
      return false;
    } finally {
      this._startInProgress = false;
    }
  }

  // Resolves once the transcript stops moving. An outstanding partial proves its
  // final is still in flight, so only the ceiling ends the wait until it lands —
  // a plain debounce would expire on the very tail this exists to catch.
  awaitStreamingTextSettled(ceilingMs = STREAMING_FINAL_CEILING_MS) {
    return new Promise((resolve) => {
      const settle = () => {
        clearTimeout(this.streamingTextDebounce);
        clearTimeout(ceiling);
        this.streamingTextBump = null;
        this.streamingTextDebounce = null;
        resolve();
      };
      const ceiling = setTimeout(settle, ceilingMs);
      const arm = () => {
        clearTimeout(this.streamingTextDebounce);
        if (this.streamingPartialText) return;
        this.streamingTextDebounce = setTimeout(settle, STREAMING_FINAL_QUIET_MS);
      };
      this.streamingTextBump = arm;
      arm();
    });
  }

  async stopStreamingRecording(requestedAt = performance.now()) {
    this.stopRequestedAt ??= requestedAt;
    if (this.streamingStartInProgress) {
      this.stopRequestedDuringStreamingStart = true;
      logger.debug("Streaming stop requested while start is in progress", {}, "streaming");
      return true;
    }

    if (this._streamingStopPromise) {
      return this._streamingStopPromise;
    }
    if (!this.isStreaming) return false;

    logProgress(this.startTiming?.recordingId, "stop");
    this._stopMicTiming?.(this.stopRequestedAt);
    const sessionId = this._activeStreamingSessionId;
    const spool = this._takeRecordingSpool();
    const delivery = {
      timing: { recordingId: this.startTiming?.recordingId, stopRequestedAt: this.stopRequestedAt },
    };
    const generation = this._streamingCancellationGeneration;
    const local = this.liveLocalRecording ?? null;
    const stopPromise = this._finalizeStreamingRecording(sessionId, delivery, local);
    this._streamingStopPromise = stopPromise;
    this._streamingStopTiming = delivery.timing;
    this._streamingStopMode = "finalize";
    try {
      return await stopPromise;
    } finally {
      // The stop settles at delivery; the spool waits until the result is saved.
      if (!delivery.sent)
        logDelivery(
          delivery.timing,
          generation !== this._streamingCancellationGeneration ? "cancelled" : "failed"
        );
      this.cancelLiveLocalRecording(local);
      if (spool) void Promise.resolve(delivery.resultHandled).finally(() => spool.finish());
      if (this._streamingStopPromise === stopPromise) {
        this._streamingStopPromise = null;
        this._streamingStopTiming = null;
        this._streamingStopMode = null;
      }
      this._endStreamingSession(sessionId);

      // Finalization has several provider/reasoning awaits. A thrown error must
      // never leave the renderer or main process stuck in a busy lifecycle.
      const needsIdleNotification = this.isRecording || this.isProcessing || this.isStreaming;
      this.isRecording = false;
      this.isProcessing = false;
      this.isStreaming = false;
      if (needsIdleNotification) {
        this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });
      }
    }
  }

  _requestStreamingCancellation() {
    // Both batch and streaming cleanup can reply long after cancellation.
    const timing = this._activeProcessingPipeline?.timing ?? this._streamingStopTiming;
    const startedAt = timing?.outcome?.startedAt;
    if (startedAt != null)
      this._logCleanupOutcome(timing, Math.round(performance.now() - startedAt));
    this._discardCleanupReads();
    this.cancelLiveLocalRecording();
    this._activeProcessingPipeline?.localRecording?.cancel();
    if (this.batchRequestId) {
      void window.electronAPI?.cancelBatchDictation?.(this.batchRequestId);
    }
    this._streamingCancellationGeneration += 1;
    this._stopWaitingForLocal?.();
    void window.electronAPI?.cancelLocalCleanup?.();
    ReasoningService.cancelAllRequests();
    this.pendingSelectionEdit = null;
    this.pendingAssistantConversation = null;
    this.pendingCleanupFailure = null;
    this.assistantSelectionContext = null;
    this.screenContextPromise = null;
    this.toneStylePromise = null;
    this.selectionCapturePromise = null;
  }

  async cancelStreamingRecording() {
    if (this._streamingStopPromise) {
      if (this._streamingStopMode === "finalize") {
        this._requestStreamingCancellation();
      }
      return this._streamingStopPromise;
    }
    if (!this.isStreaming && !this.streamingStartInProgress) {
      return false;
    }

    this._stopMicTiming?.(performance.now());
    logDelivery(this.startTiming, "cancelled");
    const sessionId = this._activeStreamingSessionId;
    const spool = this._takeRecordingSpool();
    const providerName = this.getActiveStreamingProviderName();
    const cancelPromise = (async () => {
      this._requestStreamingCancellation();
      this.stopRequestedDuringStreamingStart = false;
      this.recordingStartTime = null;
      this.isRecording = false;
      this._activeProcessingPipeline = null;
      this.isProcessing = true;
      this.micRecovery.stop();
      this.cleanupStreamingAudio();
      this.cleanupStreamingListeners(sessionId);
      this._streamingFallbackSegments = [];
      this.onStateChange?.({ isRecording: false, isProcessing: true, isStreaming: false });

      const providerStop = this._waitForStreamingStartSettlement()
        .then(() => {
          // Startup may have attached replacement capture resources after the
          // first synchronous cleanup. Reclaim them once startup can no longer
          // mutate the session, then disconnect its provider.
          this.micRecovery.stop();
          this.cleanupStreamingAudio();
          this.cleanupStreamingListeners(sessionId);
          return this.getStreamingProvider(providerName).stop?.();
        })
        .catch((error) => {
          logger.debug(
            "Streaming disconnect after cancellation failed",
            { error: error.message },
            "streaming"
          );
        });
      await Promise.all([providerStop, this.cleanupPreview({ dismiss: true })]);
      return true;
    })();

    this._streamingStopPromise = cancelPromise;
    this._streamingStopMode = "cancel";
    try {
      return await cancelPromise;
    } finally {
      spool?.finish();
      if (this._streamingStopPromise === cancelPromise) {
        this._streamingStopPromise = null;
        this._streamingStopMode = null;
      }
      this._endStreamingSession(sessionId);
      this.isRecording = false;
      this.isProcessing = false;
      this.isStreaming = false;
      this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });
    }
  }

  // Prefills and guesses go to Luna while Luna may still clean this dictation:
  // in local-and-luna until the route is local, since an unused one is only
  // dropped. Never in local-only or none.
  _lunaMayClean() {
    return (
      this.cleanupRoute === "luna" || (this.cleanupMode === "local-and-luna" && !this.cleanupRoute)
    );
  }

  _discardCleanupReads() {
    this._localLive?.drop?.(null);
    clearInterval(this._localLive?.timer);
    this._localLive = null;
    this._cleanupGuess = null;
    window.electronAPI?.cancelCleanupReads?.();
  }

  // Cleanup guesses and prefills, only when Luna on the plan cleans up.
  _newCleanupGuess() {
    const settings = getSettings();
    return settings.cleanupProvider === "openai" && !this.voiceAgentRequested
      ? {
          text: "",
          prefillWords: 0,
          prefilling: false,
          releasedAt: null,
          liveDecodes: 0,
          rollingPrefills: 0,
        }
      : null;
  }

  // The words so far: Mistral's, or Parakeet's while Mistral is off.
  _liveText() {
    return this.streamingFinalText || this.streamingPartialText || this._localLive?.text || "";
  }

  // Luna reads the live words while the final text is made, so the cleanup
  // request sends only the rest (chatgptResponsesSocket.js).
  _prefillAtRelease(releasedAt) {
    const guess = this._cleanupGuess;
    this._readAhead = null;
    if (!guess) return;
    guess.releasedAt = releasedAt;
    const liveText = this._liveText();
    const prefillText = textBeforeLastWord(liveText);
    const sent = prefillText && !isShortDictation(liveText) && this._lunaMayClean();
    const live = this._localLive;
    if (sent)
      window.electronAPI?.chatgptSocketPrefill?.(
        cleanupTranscriptStart(prefillText, this._fieldContextNow()),
        live ? { parakeet: true } : undefined
      );
    // Counts only, no text, for the cleanup timing log (chatgptPlan.ts).
    this._readAhead = {
      liveDecodes: guess.liveDecodes,
      ...(live && {
        drafts: live.drafts,
        firstDraftMs: live.firstDraftMs,
        draftAgeMs: live.samples
          ? Math.max(0, Math.round(releasedAt - live.captureStart - live.samples / 16))
          : undefined,
        releasedAt: Math.round(performance.timeOrigin + releasedAt),
        draftSkip: live.skip,
      }),
      rollingPrefills: guess.rollingPrefills,
      releasePrefillWords: sent ? prefillText.split(/\s+/).filter(Boolean).length : 0,
    };
  }

  // A recording without Mistral gets live text from the GPU (see
  // LOCAL_LIVE_START_MS). Main returns null without a ready GPU runner: the CPU
  // would compete with the final decode, so the recording then has none.
  _startLocalLiveText() {
    this._cleanupGuess = this._newCleanupGuess();
    this._localLive = null;
    if (!this._cleanupGuess || !window.electronAPI?.transcribeLiveText) return;
    const live = {
      text: "",
      startedAt: performance.now(),
      captureStart: this._captureStart,
      drafts: 0,
      speechEndAt: null,
      decoding: false,
      doneAt: 0,
      gapMs: LOCAL_LIVE_GAP_MS,
      chunks: 0,
      samples: 0,
    };
    live.timer = setInterval(() => this._decodeLocalLiveText(live), RECORDING_TIMESLICE_MS);
    this._localLive = live;
  }

  async _decodeLocalLiveText(live) {
    // Ended: released (the GPU is for the final decode), cancelled, a new
    // recording, or a mic swap (the chunks no longer hold the whole recording).
    const ended = () =>
      this._localLive !== live ||
      !this.isRecording ||
      this.stopRequestedAt != null ||
      this._batchSegments.length > 0;
    if (ended()) {
      clearInterval(live.timer);
      return;
    }
    const chunks = this.audioChunks;
    const now = performance.now();
    const pauseSamples = () =>
      Math.ceil((live.speechEndAt + LOCAL_LIVE_PAUSE_MS - live.captureStart) * 16);
    const paused =
      live.speechEndAt !== null &&
      now >= live.speechEndAt + LOCAL_LIVE_PAUSE_MS &&
      live.samples < pauseSamples();
    const id = this.liveLocalRecording?.draftId;
    if (!id) {
      live.skip = "not-ready";
      return;
    }
    if (
      live.decoding ||
      !this._lunaMayClean() ||
      chunks.length === live.chunks ||
      now - live.startedAt <
        (this.cleanupRoute === "luna" ? LOCAL_LIVE_START_MS : LIVE_START_WITH_LOCAL_CLEANUP_MS) ||
      (now - live.doneAt < live.gapMs && !paused)
    ) {
      return;
    }
    live.decoding = true;
    live.chunks = chunks.length;
    try {
      this._cleanupGuess.liveDecodes += 1;
      const dropped = Promise.withResolvers();
      live.drop = dropped.resolve;
      const draft = await Promise.race([
        window.electronAPI.transcribeLiveText(id),
        dropped.promise,
      ]);
      if (ended() || !this._lunaMayClean()) return;
      if (!draft?.text) {
        live.skip = "no-draft";
        return;
      }
      const { text, samples, finished } = draft;
      live.samples = samples;
      live.drafts++;
      live.firstDraftMs ??= Math.round(performance.now() - live.startedAt);
      live.skip = undefined;
      live.text = text;
      live.finished = text.slice(0, finished);
      this._rollCleanupPrefill();
      // The decoded audio ends in a pause, so it has every word so far.
      const guess = this._cleanupGuess;
      const words = text.trim();
      if (
        guess &&
        live.speechEndAt !== null &&
        samples >= pauseSamples() &&
        performance.now() >= live.speechEndAt + LOCAL_LIVE_PAUSE_MS &&
        words !== guess.text &&
        !isShortDictation(words) &&
        this._lunaMayClean()
      ) {
        guess.text = words;
        logger.debug("Early cleanup sent", { afterReleaseMs: null }, "streaming");
        window.electronAPI?.chatgptSocketEarly?.(
          wrapCleanupTranscript(words, this._fieldContextNow()),
          { parakeet: true }
        );
      }
    } catch (error) {
      logger.debug("Live text failed", { error: error.message }, "audio");
    } finally {
      live.drop = null;
      live.decoding = false;
      live.doneAt = performance.now();
      live.gapMs = Math.max(LOCAL_LIVE_GAP_MS, live.doneAt - now);
    }
  }

  // Rolling prefill: while the user speaks, the spare sockets read the text so
  // far each time it grew by ROLLING_PREFILL_WORDS, one prefill at a time.
  _rollCleanupPrefill() {
    const guess = this._cleanupGuess;
    const liveText = this._liveText();
    // A dictation that reaches 50 words before release goes to Luna. The stop
    // sets isProcessing before it waits for a mic swap, so text that arrives
    // during that wait does not count.
    if (
      this.cleanupMode === "local-and-luna" &&
      !this.cleanupRoute &&
      guess?.releasedAt === null &&
      !this.isProcessing &&
      isLongDictation(liveText)
    ) {
      this.cleanupRoute = "luna";
    }
    if (!this._lunaMayClean()) return;
    // After release, the prefill at release takes over.
    if (!guess || guess.prefilling || guess.releasedAt !== null) return;
    const live = this._localLive;
    const closed =
      live?.finished &&
      live.finished !== guess.finished &&
      live.finished.trim().split(/\s+/).length - (guess.finishedWords ?? 0) >=
        ROLLING_PREFILL_WORDS;
    const text = closed ? live.finished : textBeforeLastWord(liveText);
    const words = text.split(/\s+/).filter(Boolean).length;
    if (
      (!closed && words - guess.prefillWords < ROLLING_PREFILL_WORDS) ||
      isShortDictation(liveText)
    )
      return;
    if (!closed) guess.prefillWords = words;
    guess.prefilling = true;
    guess.rollingPrefills += 1;
    logger.debug("Rolling prefill sent", { words }, "streaming");
    const done = (result) => {
      if (closed && result?.success) {
        guess.finished = text;
        guess.finishedWords = words;
        guess.prefillWords = Math.max(guess.prefillWords, words);
      }
      guess.prefilling = false;
    };
    Promise.resolve(
      window.electronAPI?.chatgptSocketPrefill?.(
        cleanupTranscriptStart(text, this._fieldContextNow()),
        {
          rolling: true,
          ...(live && { parakeet: true }),
          ...(closed && { closed: true }),
        }
      )
    ).then(done, done);
  }

  // Cleanup guess (see EARLY_CLEANUP_AFTER_SPEECH_MS). Runs every 50 ms from the
  // start of the recording until the final text is here.
  _sendCleanupGuess() {
    const guess = this._cleanupGuess;
    const now = performance.now();
    if (!guess || !this._streamingSpeechEndAt || !this._lunaMayClean()) return;
    if (now < this._streamingSpeechEndAt + EARLY_CLEANUP_AFTER_SPEECH_MS) return;
    if (now < this._streamingTextAt + EARLY_CLEANUP_QUIET_MS) return;
    const text = (this.streamingFinalText || this.streamingPartialText || "").trim();
    if (text === guess.text || isShortDictation(text)) return;
    guess.text = text;
    logger.debug(
      "Early cleanup sent",
      {
        // null: before key release.
        afterReleaseMs: guess.releasedAt === null ? null : Math.round(now - guess.releasedAt),
        afterSpeechMs: Math.round(now - this._streamingSpeechEndAt),
      },
      "streaming"
    );
    window.electronAPI?.chatgptSocketEarly?.(wrapCleanupTranscript(text, this._fieldContextNow()));
  }

  async _finalizeStreamingRecording(sessionId, delivery = {}, local = null) {
    const stopRequestedAt = this.stopRequestedAt ?? performance.now();
    const timing = delivery.timing ?? {
      recordingId: this.startTiming?.recordingId,
      stopRequestedAt,
    };
    if (
      sessionId !== null &&
      sessionId !== undefined &&
      this._activeStreamingSessionId !== sessionId
    ) {
      return false;
    }

    const providerName = this.getActiveStreamingProviderName();
    const cancellationGeneration = this._streamingCancellationGeneration;
    const wasCancelled = () => cancellationGeneration !== this._streamingCancellationGeneration;
    const abandonFinalization = async () => {
      this.cleanupStreamingAudio();
      this.cleanupStreamingListeners(sessionId);
      this._streamingFallbackSegments = [];
      try {
        await this.getStreamingProvider(providerName).stop?.();
      } catch (error) {
        logger.debug(
          "Streaming disconnect after cancellation failed",
          { error: error.message },
          "streaming"
        );
      }
      return true;
    };

    const durationSeconds = this.recordingStartTime
      ? (Date.now() - this.recordingStartTime) / 1000
      : null;
    const analyticsOccurredAt = new Date(this.recordingStartTime || Date.now());

    // Enter processing synchronously, before any mic/provider await. This is
    // the authoritative guard that makes a second hotkey a no-op for the full
    // finalization and reasoning interval.
    // Supersede cancelled batch work that may still be settling in the background.
    this._activeProcessingPipeline = null;
    this.isRecording = false;
    this.isProcessing = true;
    this.recordingStartTime = null;
    this.onStateChange?.({ isRecording: false, isProcessing: true, isStreaming: false });

    logProgress(timing.recordingId, "speech");
    this.micRecovery.stop();
    // Let an in-flight mic swap settle so its fallback segment isn't lost and
    // its replacement recorder doesn't outlive this stop.
    if (this._streamingMicSwapPromise) await this._streamingMicSwapPromise;
    if (wasCancelled()) return abandonFinalization();

    const t0 = performance.now();

    this._prefillAtRelease(t0);

    const provider = this.getStreamingProvider(providerName);
    let acknowledgedFinal = null;
    let finalAcknowledged = false;
    let confirmedEmpty = false;
    // The worklet emits PCM followed by "flushed" on the same message port.
    // IPC sends and the finalize invoke preserve that order in the main process.
    if (this.streamingProcessor && provider.finalizeAcknowledged) {
      const processor = this.streamingProcessor;
      let watchdog;
      const flushed = new Promise((resolve, reject) => {
        this._streamingFlushResolve = resolve;
        watchdog = setTimeout(
          () => reject(new Error("Audio worklet did not flush")),
          PREVIEW_FLUSH_WATCHDOG_MS
        );
      });
      processor.port.postMessage("stop");
      try {
        await flushed;
      } catch (error) {
        // Incomplete capture must use the retained recording, never commit a
        // truncated stream. Keep cleanup running so the microphone is released.
        acknowledgedFinal = Promise.resolve({ success: false, error: error.message });
      } finally {
        clearTimeout(watchdog);
        this._streamingFlushResolve = null;
        processor.disconnect();
        this.streamingProcessor = null;
      }
      if (wasCancelled()) return abandonFinalization();
      if (!this._streamingFailoverReason) {
        acknowledgedFinal ||= provider.finalize().catch((error) => ({
          success: false,
          error: error.message,
        }));
      }
    } else if (this.streamingProcessor) {
      try {
        this.streamingProcessor.port.postMessage("stop");
        this.streamingProcessor.disconnect();
      } catch {
        /* Capture is already stopped. */
      }
      this.streamingProcessor = null;
    }
    if (this.streamingSource) {
      try {
        this.streamingSource.disconnect();
      } catch (e) {
        // Ignore
      }
      this.streamingSource = null;
    }
    this.streamingAnalyser = null;
    this.streamingAudioContext = null;

    // Stop fallback recorder before stopping media tracks
    let fallbackBlob = null;
    let savedAudioIsPartial = false;
    await this.finishStreamingFallbackSegment();
    if (wasCancelled()) return abandonFinalization();
    if (local && this._streamingFallbackSegments.length > 1) local.cancel();
    try {
      fallbackBlob = await this.mergeRecordedSegments(this._streamingFallbackSegments);
    } catch (error) {
      logger.warn(
        "Failed to merge streaming fallback audio",
        { error: error.message },
        "streaming"
      );
      fallbackBlob = this.getLargestRecordedSegment(this._streamingFallbackSegments);
      savedAudioIsPartial = true;
    }
    if (wasCancelled()) return abandonFinalization();
    this.lastAudioBlob = fallbackBlob;
    this.streamingFallbackRecorder = null;
    this.streamingFallbackChunks = [];
    this._streamingFallbackSegments = [];

    if (this.streamingStream) {
      this.streamingStream.getTracks().forEach((track) => track.stop());
      this.streamingStream = null;
      this._stampMicWarm();
    }
    const tAudioCleanup = performance.now();

    // 2. Wait for flushed buffer to travel: port -> main thread -> IPC -> WebSocket -> server.
    //    Then mark streaming done so no further audio is forwarded.
    if (!provider.finalizeAcknowledged) await new Promise((resolve) => setTimeout(resolve, 120));
    if (wasCancelled()) return abandonFinalization();
    this.isStreaming = false;
    const tFlush = performance.now();

    // 3. Finalize tells the provider to process any buffered audio and send final results.
    //    Wait for the transcript to settle before disconnecting.
    if (provider.finalizeAcknowledged) {
      if (!this._streamingFailoverReason) {
        const result = await (acknowledgedFinal || provider.finalize());
        finalAcknowledged = result?.success === true;
        if (finalAcknowledged && typeof result.text === "string") {
          this.streamingFinalText = result.text;
          confirmedEmpty = !result.text.trim();
        }
        if (!finalAcknowledged) {
          logger.warn("Streaming finalization failed", { error: result?.error }, "streaming");
        }
      }
    } else if (provider.awaitsFinalTranscript) {
      provider.finalize?.();
      await this.awaitStreamingTextSettled(provider.finalCeilingMs);
    } else {
      provider.finalize?.();
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    // The final text is here, so a guess sent now would gain nothing.
    this._cleanupGuess = null;
    // A failed live stream has only part of the words: drop them, and the
    // full recording goes to batch below.
    if (provider.failsOverToBatch && (!finalAcknowledged || this._streamingFailoverReason)) {
      // Keep Voxtral until the batch route reports which engine it can use.
      this._streamingFailoverReason ??= "stream_no_final";
      this.streamingFinalText = "";
      this.streamingPartialText = "";
    }
    if (wasCancelled()) return abandonFinalization();
    const tForceEndpoint = performance.now();

    const stopResult = await provider.stop().catch((e) => {
      logger.debug("Streaming disconnect error", { error: e.message }, "streaming");
      return { success: false };
    });
    const tTerminate = performance.now();

    let finalText = "";
    if (!this._streamingFailoverReason) {
      finalText =
        (provider.preferStopTranscript && stopResult?.text) ||
        this.streamingFinalText ||
        this.streamingPartialText ||
        stopResult?.text ||
        "";
      if (confirmedEmpty && !finalText.trim()) finalText = "";
    }

    this.cleanupStreamingListeners(sessionId);
    if (wasCancelled()) return true;

    logger.info(
      "Streaming stop timing",
      {
        recordingId: timing.recordingId,
        durationSeconds,
        audioCleanupMs: Math.round(tAudioCleanup - t0),
        flushWaitMs: Math.round(tForceEndpoint - tAudioCleanup),
        finalSettleMs: Math.round(tForceEndpoint - tFlush),
        terminateRoundTripMs: Math.round(tTerminate - tForceEndpoint),
        totalStopMs: Math.round(tTerminate - t0),
        textLength: finalText.length,
      },
      "streaming"
    );

    const stSettings = getSettings();
    // Mistral's realtime model (MISTRAL_REALTIME_MODEL in the main process).
    const streamingSttModel = stopResult?.model || "voxtral-mini-transcribe-realtime-3";
    const streamingSttLanguage =
      getBaseLanguageCode(this.getEffectiveSttLanguage(stSettings)) || undefined;
    // Reasoning below reassigns `finalText` to the cleaned-up/agent output, so
    // snapshot the pre-reasoning transcript now to report as `rawText` — matching
    // the batch path, which already keeps raw and processed text separate.
    const rawStreamingText = finalText;
    logProgress(timing.recordingId, "speech-ready");
    if (finalText) timing.rawMs = Math.round(tTerminate - stopRequestedAt);
    // Only a full recording can be paired with the final live model result.
    const liveStt = savedAudioIsPartial
      ? undefined
      : {
          text: confirmedEmpty ? "" : rawStreamingText,
          provider: providerName,
          model: streamingSttModel,
          latencyMs: Math.round(tTerminate - stopRequestedAt),
        };
    finalText = writeSpokenEmails(finalText);

    let usedBatchFallback = false;
    let cleanupApplied = false;
    let batchWarning = null;
    let batchFallbackResult = null;
    let failureReport = null;
    if (finalText) {
      const cleanupStartedAt = Date.now();
      const reasoningStart = performance.now();
      const agentName = getAgentName();
      const screenContext = this.voiceAgentRequested ? await this.consumeScreenContext() : null;
      if (wasCancelled()) return true;
      const route = resolveReasoningRoute(
        finalText,
        stSettings,
        agentName,
        this.voiceAgentRequested,
        screenContext,
        this.cleanupMode ?? (await this._cleanupModePromise),
        streamingSttLanguage
      );
      this._noteCleanupRoute(stSettings, route);
      const fieldContext = route.kind === "cleanup" ? this._fieldContextNow() : null;
      const fieldContextStatus = this._fieldContext?.status ?? "off";
      timing.outcome = { entry: this._fieldContext, route: route.kind, cleanup: "none" };
      const toneStyle = route.kind === "cleanup" ? await this.consumeToneStyle() : null;

      try {
        if (route.kind === "agent") {
          const reasoned = await this.processAgentCommand(
            finalText,
            route.model,
            agentName,
            {
              ...route.config,
              requiresAgent: true,
            },
            wasCancelled
          );
          if (hasTextContent(reasoned)) finalText = reasoned;
          logger.info(
            "Streaming dictation-agent complete",
            { reasoningDurationMs: Math.round(performance.now() - reasoningStart) },
            "streaming"
          );
        } else if (route.kind === "cleanup") {
          const cleanupRoute = await this._resolveCleanupRoute(finalText);
          if (wasCancelled()) return true;
          if (cleanupRoute && getEffectiveCleanupModel()) {
            const cleaningState = { isRecording: false, isProcessing: true, isStreaming: false };
            logProgress(
              timing.recordingId,
              cleanupRoute === "local" ? "local-selected" : "luna-selected"
            );
            this.onStateChange?.({
              ...cleaningState,
              isCleaningUp: true,
              cleanupProvider: cleanupRoute === "local" ? "local" : "openai",
            });
            const reasoned = await this._cleanUp(
              cleanupRoute,
              finalText,
              agentName,
              {
                ...route.config,
                cleanupStartedAt,
                toneStyle,
                readAhead: this._readAhead && {
                  ...this._readAhead,
                  fieldContext: fieldContextStatus,
                },
                fieldContext,
              },
              wasCancelled,
              cleaningState,
              timing
            );
            if (hasTextContent(reasoned)) {
              finalText = reasoned;
              cleanupApplied = true;
            }
            logger.info(
              "Streaming BYOK reasoning complete",
              { reasoningDurationMs: Math.round(performance.now() - reasoningStart) },
              "streaming"
            );
          }
        }
      } catch (reasonError) {
        if (wasCancelled()) return true;
        if (reasonError.selectionEditFatal) {
          this.pendingSelectionEdit = null;
          attachTranscript(reasonError, rawStreamingText);
          delivery.resultHandled = this.saveFailedTranscription(
            reasonError.message,
            reasonError.code || null,
            { durationSeconds, analyticsOccurredAt: analyticsOccurredAt.toISOString() },
            { transcript: reasonError.transcript, clientTranscriptionId: timing.recordingId }
          );
          this.onError?.(transcriptionFailureOutcome(reasonError).report);
          this.isProcessing = false;
          this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });
          return false;
        }
        logger.error(
          "Streaming reasoning failed, using raw text",
          { error: reasonError.message },
          "streaming"
        );
        if (route.kind === "cleanup") {
          this.pendingCleanupFailure = cleanupFailureFromError(reasonError);
        }
        if (route.kind === "agent") this._notifyAgentReasoningFailed();
      }
      if (wasCancelled()) return true;
    }

    // If streaming produced no text, fall back to batch.
    const failoverReason = this._streamingFailoverReason;
    // After failover, transcribe any length of recording unless it was silent.
    const failoverSilent =
      Boolean(failoverReason) &&
      getLocalSpeechGateDecision(this._streamingSpeechGateState).reason === "silence";
    if (failoverSilent) {
      logger.info("Speech gate skipped the silent recording", { failoverReason }, "streaming");
    }
    // A failed-over recording has no other transcript, so a failure to
    // transcribe it ends as a batch recording's would. A stream that produced
    // no text still ends quietly on a real failure, but keeps a recording that
    // reads as silence for a retry, as batch does.
    let fallbackFailed = false;
    const failBatchFallback = (error) => {
      const outcome = transcriptionFailureOutcome(error);
      fallbackFailed = !outcome.noAudio;
      // A transcript the fallback produced before a later step failed is
      // reported and kept like the batch pipeline's.
      if (!failoverReason && outcome.report && !error.transcript) return;
      failureReport = outcome.report;
      if (outcome.keepAudio) {
        delivery.resultHandled = this.saveFailedTranscription(
          error.message,
          error.code || null,
          {
            durationSeconds,
            analyticsOccurredAt: analyticsOccurredAt.toISOString(),
            stt: error.stt,
          },
          {
            transcript: error.transcript,
            clientTranscriptionId: error.transcriptClientId || timing.recordingId,
          }
        );
      }
    };
    if (
      !finalText &&
      (failoverReason ? !failoverSilent : !finalAcknowledged && durationSeconds > 2) &&
      fallbackBlob?.size > 0
    ) {
      logger.info(
        "Streaming produced no text, falling back to batch transcription",
        { durationSeconds, blobSize: fallbackBlob.size },
        "streaming"
      );
      try {
        const batchResult = await this.processWithOpenAIAPI(
          fallbackBlob,
          { durationSeconds, preferLocal: Boolean(failoverReason), stopRequestedAt, timing },
          wasCancelled,
          local
        );
        if (wasCancelled()) return true;
        if (batchResult?.text) {
          finalText = batchResult.text;
          usedBatchFallback = true;
          batchFallbackResult = batchResult;
          batchWarning = batchResult.warning || null;
          logger.info("Batch fallback succeeded", { textLength: finalText.length }, "streaming");
        }
      } catch (fallbackErr) {
        // The cancelled upload's rejection is the expected outcome.
        if (wasCancelled()) return true;
        logger.error("Batch fallback failed", { error: fallbackErr.message }, "streaming");
        failBatchFallback(fallbackErr);
      }
    }

    // A confirmed empty final can be a missed dictation. Keep it with its audio for review.
    if (confirmedEmpty && !finalText && !failoverReason && liveStt && fallbackBlob?.size) {
      delivery.resultHandled = this.saveFailedTranscription(
        "No speech detected in audio",
        "NO_SPEECH_DETECTED",
        { durationSeconds, analyticsOccurredAt: analyticsOccurredAt.toISOString(), stt: liveStt },
        { clientTranscriptionId: timing.recordingId }
      );
    }
    if (finalText) {
      // The batch fallback routes through processTranscription, which already
      // applied the script; only streamed text still needs it.
      if (!usedBatchFallback) {
        finalText = await this.finalizeChineseScript(finalText, stSettings);
        if (wasCancelled()) return true;
      }
      const tBeforePaste = performance.now();
      const clientTranscriptionId =
        batchFallbackResult?.clientTranscriptionId || timing.recordingId || crypto.randomUUID();
      const resultAnalyticsOccurredAt =
        batchFallbackResult?.analyticsOccurredAt || analyticsOccurredAt.toISOString();
      this.lastAudioMetadata = {
        durationMs: durationSeconds
          ? Math.round(durationSeconds * 1000)
          : Math.round(tBeforePaste - t0),
        provider: batchFallbackResult?.source || `${providerName}-streaming`,
        model: batchFallbackResult ? batchFallbackResult.model : streamingSttModel || null,
      };
      if (wasCancelled()) return true;
      delivery.sent = true;
      delivery.resultHandled = this.onTranscriptionComplete?.({
        success: true,
        text: finalText,
        rawText: batchFallbackResult?.rawText || rawStreamingText || finalText,
        stt: usedBatchFallback ? batchFallbackResult.stt : liveStt,
        source: batchFallbackResult?.source || `${providerName}-streaming`,
        cleanupApplied: usedBatchFallback
          ? batchFallbackResult.cleanupApplied === true
          : cleanupApplied,
        clientTranscriptionId,
        analyticsOccurredAt: resultAnalyticsOccurredAt,
        ...this._takePendingResultExtras(timing),
        ...(batchWarning ? { warning: batchWarning } : {}),
      });

      logger.info(
        "Streaming total processing",
        {
          recordingId: timing.recordingId,
          totalProcessingMs: Math.round(tBeforePaste - t0),
        },
        "streaming"
      );
    }

    this.isProcessing = false;
    this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });

    if (wasCancelled()) return true;

    if (failureReport) {
      this.onError?.(failureReport);
    } else if (!finalText) {
      delivery.sent = true;
      logDelivery(timing, fallbackFailed ? "failed" : "empty");
      // Match the batch pipeline: settle processing first, then publish the
      // empty outcome so the warning cannot interrupt the thinking transition.
      this.onTranscriptionComplete?.({ success: true, text: "" });
    }

    if (this.shouldUseStreaming()) {
      this.warmupStreamingConnection().catch((e) => {
        logger.debug("Background re-warm failed", { error: e.message }, "streaming");
      });
    }

    return true;
  }

  async cleanupPreview(options = {}) {
    const { dismiss = false, showCleanup = false } = options;

    // Claim the session's nodes synchronously so a recording started during the
    // flush await can never have its fresh nodes torn down by this cleanup.
    const processor = this._previewProcessor;
    const source = this._previewSource;
    const audioContext = this._previewAudioContext;
    this._previewProcessor = null;
    this._previewSource = null;
    this._previewAudioContext = null;

    let flushed = true;
    if (processor) {
      // The worklet posts all PCM before "flushed", and the PCM sends share the
      // renderer->main pipe with the stop invoke (FIFO), so the final chunk precedes finish.
      let resolveFlush;
      const flushSentinel = new Promise((resolve) => {
        resolveFlush = () => resolve(true);
      });
      let watchdogTimer;
      const watchdogFired = new Promise((resolve) => {
        watchdogTimer = setTimeout(() => resolve(false), PREVIEW_FLUSH_WATCHDOG_MS);
      });
      this._previewFlushResolve = resolveFlush;
      processor.port.postMessage("stop");
      flushed = await Promise.race([flushSentinel, watchdogFired]);
      clearTimeout(watchdogTimer);
      if (this._previewFlushResolve === resolveFlush) this._previewFlushResolve = null;
      processor.disconnect();
    }
    source?.disconnect();
    audioContext?.close().catch(() => {});
    if (dismiss) {
      window.electronAPI?.dismissDictationPreview?.();
      return null;
    }
    return (await window.electronAPI?.stopDictationPreview?.({ showCleanup, flushed })) || null;
  }

  cleanupStreamingAudio() {
    this._streamingFlushResolve?.();
    this._streamingFlushResolve = null;
    if (this.streamingFallbackRecorder?.state === "recording") {
      try {
        this.streamingFallbackRecorder.stop();
      } catch {}
    }
    this.streamingFallbackRecorder = null;
    this.streamingFallbackChunks = [];

    if (this.streamingProcessor) {
      try {
        this.streamingProcessor.port.postMessage("stop");
        this.streamingProcessor.disconnect();
      } catch (e) {
        // Ignore
      }
      this.streamingProcessor = null;
    }

    if (this.streamingSource) {
      try {
        this.streamingSource.disconnect();
      } catch (e) {
        // Ignore
      }
      this.streamingSource = null;
    }

    this.streamingAnalyser = null;
    this.streamingAudioContext = null;

    if (this.streamingStream) {
      this.streamingStream.getTracks().forEach((track) => track.stop());
      this.streamingStream = null;
      this._stampMicWarm();
    }

    this.isStreaming = false;
  }

  cleanupStreamingListeners(sessionId = null) {
    if (
      sessionId !== null &&
      sessionId !== undefined &&
      this._activeStreamingSessionId !== sessionId
    ) {
      return;
    }
    for (const cleanup of this.streamingCleanupFns) {
      try {
        cleanup?.();
      } catch (e) {
        // Ignore cleanup errors
      }
    }
    this.streamingCleanupFns = [];
    this.streamingFinalText = "";
    this.streamingPartialText = "";
    this.streamingTextBump = null;
    clearTimeout(this.streamingTextDebounce);
    this.streamingTextDebounce = null;
  }

  async cleanupStreaming() {
    const sessionId = this._activeStreamingSessionId;
    this.cancelLiveLocalRecording();
    this.micRecovery.stop();
    this._takeRecordingSpool()?.finish();
    this.cleanupStreamingAudio();
    this.cleanupStreamingListeners(sessionId);
    this._endStreamingSession(sessionId);
  }

  cleanup() {
    // Read before cleanupStreaming ends the session below.
    const streamingProviderName = this.getActiveStreamingProviderName();
    this.cancelLiveLocalRecording();
    this.micRecovery.stop();
    this._unsubscribeSettings?.();
    this.preparedMicCapture.cancel();
    this.lastAudioBlob = null;
    this.lastAudioMetadata = null;
    if (this.isStreaming) {
      this.cleanupStreaming();
    }
    if (this.mediaRecorder?.state === "recording") {
      this.stopRecording();
    }
    this.teardownSpeechGate();
    if (this.persistentAudioContext && this.persistentAudioContext.state !== "closed") {
      this.persistentAudioContext.close().catch(() => {});
      this.persistentAudioContext = null;
      this.workletModuleLoaded = false;
    }
    if (this.workletBlobUrl) {
      URL.revokeObjectURL(this.workletBlobUrl);
      this.workletBlobUrl = null;
    }
    try {
      this.getStreamingProvider(streamingProviderName).stop?.();
    } catch (e) {
      // Ignore errors during cleanup (page may be unloading)
    }
    this.onStateChange = null;
    this.onSpeechProvider = null;
    this.onError = null;
    this.onTranscriptionComplete = null;
    this.onPartialTranscript = null;
    this.onStreamingCommit = null;
    if (this._onApiKeyChanged) {
      window.removeEventListener("api-key-changed", this._onApiKeyChanged);
    }
    if (this._onDeviceChange) {
      navigator.mediaDevices?.removeEventListener?.("devicechange", this._onDeviceChange);
    }
  }
}

export { resolveReasoningRoute };
export default AudioManager;
