import { useState, useEffect, useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";
import AudioManager from "../helpers/audioManager";
import { logDelivery, logProgress } from "../helpers/dictationTiming";
import logger from "../utils/logger";
import { areSpeakersOpen, playStartCue, playStopCue, stopStartCue } from "../utils/dictationCues";
import { getSettings } from "../stores/settingsStore";
import { expandSnippets } from "../utils/snippets";
import { getRecordingErrorTitle, getRecordingErrorDescription } from "../utils/recordingErrors";
import { isAccessibilitySkipped } from "../utils/permissions";
import {
  buildLiveTranscriptionPreview,
  shouldDisplayDictationPreview,
} from "../utils/transcriptionPreview";
import { canStartDictation } from "../utils/dictationReadiness";
import { getCachedPlatform } from "../utils/platform";
import { waitForVisualFrames } from "../utils/visualFrame";
import { resolveLifecycleInputKind } from "../helpers/dictationRouting";
import { createAssistantResponseDelivery } from "../helpers/assistantResponseDelivery";
import { recordCleanupFailure } from "../stores/cleanupFailureStore";

// Maps a failed selection-replacement code to its `selectionEditing.*` toast
// detail key; unlisted codes fall back to the generic "unavailable" message.
const SELECTION_EDIT_DETAIL_KEY_BY_CODE = {
  target_changed: "changed",
  selection_changed: "changed",
  session_expired: "expired",
  paste_failed: "pasteFailed",
  wl_copy_missing: "wlCopyMissing",
  wl_copy_failed: "wlCopyFailed",
};
// Pastes held back because Wayland apps can't read the text yet (#2621).
const WAYLAND_CLIPBOARD_REASON_KEYS = {
  "wl-copy-missing": "wlCopyMissing",
  "wl-copy-failed": "wlCopyFailed",
};
const COMPANION_AUDIO_LEVEL_INTERVAL_MS = 80;
const PLUGIN_DONE_MS = 1000;
const MIC_NOTICE_MS = 10000;
// The start cue waits this long for a mic that is open but gives no sound. The slowest of 134
// real starts took 1.3 s.
const FIRST_SOUND_TIMEOUT_MS = 1500;

const withoutCr = (text) => text.replaceAll("\r\n", "\n");

// Where the user finds a text that a plugin did not take.
async function findKeptText(text, inHome) {
  const clipboard = await window.electronAPI.readClipboard().catch(() => "");
  if (withoutCr(clipboard) === withoutCr(text)) return "inClipboard";
  if (inHome) return "inHome";
  // The history is off and something newer is in the clipboard.
  const copied = await window.electronAPI.writeClipboard(text).catch(() => null);
  return copied?.success ? "inClipboard" : null;
}

export const useAudioRecording = (toast, options = {}) => {
  const { t } = useTranslation();
  const [isRecording, setIsRecording] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  // The audio manager settles processing before the transcript is pasted; the
  // hook keeps the pill in processing until the paste attempt has settled (a
  // Linux paste can wait up to 1.5 s for held modifier keys). Main is never told:
  // it drops dictation hotkeys while processing, and the next dictation may start
  // while a paste is still waiting.
  const [isPasting, setIsPasting] = useState(false);
  const [speechProvider, setSpeechProvider] = useState(null);
  // The local model's name. Main sends it with each press, so the pill needn't wait for it.
  const [localProvider, setLocalProvider] = useState(null);
  const [localCleanupModel, setLocalCleanupModel] = useState(null);
  // True once the cleanup model works on this dictation's text.
  const [isCleaningUp, setIsCleaningUp] = useState(false);
  // "local" or "openai" (Luna) while cleaning up.
  const [cleanupProvider, setCleanupProvider] = useState(null);
  const [isAssistantVoice, setIsAssistantVoice] = useState(false);
  // { name, target } of the plugin that gets the text of the newest recording.
  const [recordingPlugin, setRecordingPlugin] = useState(null);
  // { id, name, text, over }: the newest text on its way to a plugin, for the pill. text is the
  // plugin's answer. over keeps the look while the pill fades out.
  const [pluginDelivery, setPluginDelivery] = useState(null);
  const [isPreparing, setIsPreparing] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [micCaptureStatus, setMicCaptureStatus] = useState("inactive");
  const [transcript, setTranscript] = useState("");
  const [partialTranscript, setPartialTranscript] = useState("");
  const audioManagerRef = useRef(null);
  const startLockRef = useRef(false);
  const stopRequestedDuringStartRef = useRef(null);
  const pushForceStoppedRef = useRef(false);
  const stopLockRef = useRef(false);
  const preparationGenerationRef = useRef(0);
  const startEventsRef = useRef(null);
  // The start whose cue may still play.
  const startCueRef = useRef(null);
  const dictationErrorGenerationRef = useRef(0);
  const wasRecordingRef = useRef(false);
  const pastesInFlightRef = useRef(0);
  const cancellingRef = useRef(false);
  const wasMicUnavailableRef = useRef(false);
  const micNoticeRef = useRef(null);
  const reportedLifecycleRef = useRef(null);
  // By recording ID, so a normal dictation can never go to a plugin.
  const recordingPluginsRef = useRef(new Map());
  // The plugin of the recording that runs, until the first request to stop. Until then, a press
  // of the plugin's Next key counts for this recording.
  const openPluginRef = useRef(null);
  const {
    onToggle,
    onAssistantCommand,
    onDictationError,
    getAssistantSelectionContext,
    assistantOpenRef,
    dismissToast,
  } = options;

  useEffect(
    () => () => {
      dictationErrorGenerationRef.current += 1;
    },
    []
  );

  // Read through a ref so a re-render never tears down the AudioManager
  // (the mount effect below must not depend on this callback).
  const onAssistantCommandRef = useRef(onAssistantCommand);
  useEffect(() => {
    onAssistantCommandRef.current = onAssistantCommand;
  });
  const getAssistantSelectionContextRef = useRef(getAssistantSelectionContext);
  useEffect(() => {
    getAssistantSelectionContextRef.current = getAssistantSelectionContext;
  });

  // Reads only refs and the global electronAPI bridge, so a single stable
  // instance is safe to share between the mount effect (recording/processing
  // transitions) and performStartRecording (the toggle path's own "preparing"
  // report).
  const reportLifecycle = useCallback((state, inputKindOverride) => {
    const inputKind =
      inputKindOverride ??
      resolveLifecycleInputKind({
        voiceAgentRequested: audioManagerRef.current?.voiceAgentRequested,
      });
    const signature = `${state}:${inputKind}`;
    if (reportedLifecycleRef.current === signature) return;
    reportedLifecycleRef.current = signature;
    window.electronAPI?.dictationLifecycleStateChanged?.(state, inputKind);
  }, []);

  // Chromium opens one sound device at a time, and closed speakers can take half a second on
  // Windows. Then the cue waits for the first sound from the mic, so it can't hold the mic up.
  const openMicWithCue = useCallback((events) => {
    const generation = preparationGenerationRef.current;
    startCueRef.current = events;
    const playCue = () =>
      playStartCue(
        events,
        () =>
          generation !== preparationGenerationRef.current ||
          startCueRef.current !== events ||
          audioManagerRef.current.micProblem != null
      );
    // After a press with a mic problem, the cue waits to see if the mic works now.
    if (areSpeakersOpen() && audioManagerRef.current.micProblem == null) {
      events.cueDone = playCue();
      void audioManagerRef.current.prepareMicCapture?.(events.hotkeyAt);
      return;
    }
    events.cueDone = Promise.resolve(audioManagerRef.current.prepareMicCapture?.(events.hotkeyAt))
      .then((prepared) =>
        Promise.race([
          prepared?.timing.firstFrame,
          new Promise((resolve) => setTimeout(resolve, FIRST_SOUND_TIMEOUT_MS)),
        ])
      )
      .then(playCue);
  }, []);

  const dropStartCue = useCallback((isCancel = true) => {
    startCueRef.current = null;
    stopStartCue(isCancel);
  }, []);

  const performStartRecording = useCallback(
    async ({ voiceAgentRequested = false, plugin = null } = {}) => {
      if (startLockRef.current) return false;
      startLockRef.current = true;
      stopRequestedDuringStartRef.current = null;
      pushForceStoppedRef.current = false;
      let recordingStarted = false;
      try {
        if (!audioManagerRef.current) return false;
        if (!canStartDictation(audioManagerRef.current.getState())) return false;

        const assistantSelectionContext = voiceAgentRequested
          ? (getAssistantSelectionContextRef.current?.() ?? null)
          : null;

        const preparationGeneration = preparationGenerationRef.current;
        const wasCancelled = () => preparationGeneration !== preparationGenerationRef.current;
        const events = (startEventsRef.current ??= {});
        events.recordingId ??= crypto.randomUUID();
        setIsStopping(false);
        setIsPreparing(true);
        setSpeechProvider(audioManagerRef.current.shouldUseStreaming() ? "mistral" : "local");
        // Preserve the requested identity while Windows is still opening the
        // microphone; AudioManager confirms the same value once recording.
        setIsAssistantVoice(voiceAgentRequested);
        openPluginRef.current = plugin;
        setRecordingPlugin(plugin);
        setPluginDelivery(null);
        // A direct start has no hotkey preparation.
        if (!events.cueDone) {
          openMicWithCue(events);
        }

        // The floating dictation panel only takes focus while the assistant panel
        // is open, so the foreground app is otherwise still the user's actual
        // editing target here. Refresh it for recordings
        // started from the panel itself as well as from global hotkeys; otherwise
        // paste can reactivate a stale target from the preceding dictation.
        events.targetCaptureAt = performance.now();
        logProgress(events.recordingId, "target");
        events.awaitedTargetCapture = !!window.electronAPI.captureDictationTarget;
        try {
          await window.electronAPI.captureDictationTarget?.();
        } catch (error) {
          logger.warn("Failed to refresh dictation target", { error: error?.message });
        }
        if (wasCancelled()) return false;
        events.targetCaptureMs = Math.round(performance.now() - events.targetCaptureAt);

        audioManagerRef.current.setVoiceAgentRequested(voiceAgentRequested);
        audioManagerRef.current.setAssistantSelectionContext(assistantSelectionContext);
        // Covers the toggle path with freshly-set flags; the signature dedup
        // makes this a no-op when the prepare handler already reported the
        // same kind ahead of the flags being set.
        reportLifecycle("preparing");
        if (voiceAgentRequested) {
          logger.info(
            "Voice agent recording start",
            { screenContextEnabled: !!getSettings().voiceAgentScreenContext },
            "reasoning"
          );
        }
        if (voiceAgentRequested && getSettings().voiceAgentScreenContext) {
          audioManagerRef.current.beginScreenContextCapture();
        }

        // The selection to edit is whatever was highlighted at press time, so
        // read it now: it resolves while the user speaks instead of adding a
        // round trip after transcription.
        if (voiceAgentRequested && !assistantSelectionContext) {
          audioManagerRef.current.beginSelectionCapture();
        }

        // Tone & Style is hidden in this release, so its app capture never starts,
        // even when an older build saved toneStyleEnabled.

        // Fixes which cleanup models this dictation may use and warms them.
        events.cleanupModeAt = performance.now();
        events.awaitedCleanupMode = false;
        events.cleanupDone = audioManagerRef.current.beginCleanupMode().then(
          () => {
            events.cleanupModeReadyAt = performance.now();
          },
          () => {}
        );
        if (!voiceAgentRequested) {
          if (plugin) {
            recordingPluginsRef.current.set(events.recordingId, plugin);
          } else {
            // The text around the cursor, so cleanup fits the dictation into it.
            audioManagerRef.current.beginFieldContextCapture(events.recordingId);
          }
        }

        const didStart = audioManagerRef.current.shouldUseStreaming()
          ? await audioManagerRef.current.startStreamingRecording(false, events)
          : await audioManagerRef.current.startRecording(false, wasCancelled, events);
        recordingStarted = didStart;
        if (didStart) {
          dictationErrorGenerationRef.current += 1;
        }

        // A stop that landed while the start was still awaiting the mic open was
        // dropped (isRecording was still false), leaving a runaway recording
        // until the next hotkey press. Honor it now that we started.
        if (didStart && stopRequestedDuringStartRef.current !== null) {
          window.electronAPI?.unregisterCancelHotkey?.();
          // Cue semantics mirror performStopRecording: unconditional for
          // streaming, gated on the stop landing for batch.
          if (audioManagerRef.current.getState().isStreaming) {
            void playStopCue();
            await audioManagerRef.current.stopStreamingRecording(
              stopRequestedDuringStartRef.current
            );
          } else if (audioManagerRef.current.stopRecording(stopRequestedDuringStartRef.current)) {
            void playStopCue();
          }
          return didStart;
        }

        // A quick tap can end the recording inside the start call itself (deferred
        // streaming stop) — don't pause media for a recording that already ended. See #1060.
        if (didStart && audioManagerRef.current.getState().isRecording) {
          if (getSettings().pauseMediaOnDictation) {
            window.electronAPI?.pauseMediaPlayback?.();
          }
          if (getSettings().muteAppsOnDictation) {
            window.electronAPI?.muteOtherApps?.();
          }
          window.electronAPI?.registerCancelHotkey?.("Escape");
        }

        return didStart;
      } finally {
        startEventsRef.current = null;
        startLockRef.current = false;
        // A stop that landed mid-start set isStopping expecting the started
        // recording's state change to clear it; if the recording never began,
        // no state change will ever arrive.
        if (stopRequestedDuringStartRef.current !== null && !recordingStarted) setIsStopping(false);
        stopRequestedDuringStartRef.current = null;
        if (!recordingStarted) {
          openPluginRef.current = null;
          preparationGenerationRef.current += 1;
          setIsPreparing(false);
          setIsAssistantVoice(false);
          // Covers every exit above that never started a recording — the
          // mic-open failure, a stale preparation generation, etc. Without this,
          // a failed start leaves
          // the main process (and the companion pill) stuck reporting
          // "preparing" forever, since startRecording's failure path only
          // fires onError, never the onStateChange that normally reports
          // "idle". The signature dedup makes this a no-op when
          // onStateChange already reported it first.
          if (reportedLifecycleRef.current?.startsWith("preparing:")) reportLifecycle("idle");
        }
      }
    },
    [openMicWithCue, reportLifecycle]
  );

  const performStopRecording = useCallback(async () => {
    openPluginRef.current = null;
    dropStartCue(false);
    const stopRequestedAt = performance.now();
    if (startLockRef.current) {
      stopRequestedDuringStartRef.current ??= stopRequestedAt;
      setIsPreparing(false);
      setIsStopping(true);
      return true;
    }
    if (stopLockRef.current) return false;
    stopLockRef.current = true;
    try {
      if (!audioManagerRef.current) return false;

      const currentState = audioManagerRef.current.getState();
      if (!currentState.isRecording && !currentState.isStreamingStartInProgress) return false;

      window.electronAPI?.unregisterCancelHotkey?.();
      setIsPreparing(false);
      setIsStopping(true);
      // Contract to the stable thinking state before MediaRecorder/streaming
      // finalization can occupy the renderer on slower Windows machines.
      await waitForVisualFrames();

      if (currentState.isStreaming || currentState.isStreamingStartInProgress) {
        void playStopCue();
        return await audioManagerRef.current.stopStreamingRecording(stopRequestedAt);
      }

      const didStop = audioManagerRef.current.stopRecording(stopRequestedAt);

      if (didStop) {
        void playStopCue();
      }

      return didStop;
    } finally {
      stopLockRef.current = false;
      setIsStopping(false);
    }
  }, [dropStartCue]);

  useEffect(() => {
    audioManagerRef.current = new AudioManager();

    // Resolve and pin the input device now, not on the first hotkey press, which
    // would otherwise wait on the device lookup before the mic can open.
    void audioManagerRef.current.cacheMicrophoneDeviceId?.();

    // Keep this at mount: it opens the recording spool, which a hung main process would block.
    void audioManagerRef.current.recoverInterruptedRecordings?.(
      t("hooks.audioRecording.interruptedRecordingRecovered")
    );

    // Reset stale main-process state after a renderer reload or crash recovery.
    reportLifecycle("idle");

    // The dictation does not wait for this: its safety copy stays until the dictation ends.
    const sendToPlugin = async (plugin, id, text, inHome) => {
      const answer = await window.electronAPI
        .sendToPlugin(plugin, text)
        .catch((error) => ({ code: "error", message: error.message }));
      // A newer recording owns the pill, so a late answer changes nothing there.
      const updatePill = (change) =>
        setPluginDelivery((current) => (current?.id === id ? { ...current, ...change } : current));
      if (!answer.code) {
        updatePill({ text: answer.text || t("app.mic.isDone") });
        setTimeout(() => updatePill({ over: true }), PLUGIN_DONE_MS);
        return;
      }

      const place = await findKeptText(text, inHome);
      updatePill({ over: true });
      const reason =
        answer.code === "off" || answer.code === "stopped"
          ? t(`plugins.delivery.${answer.code}`)
          : answer.message?.replace(/[^.!?。！？]$/, "$&.") || t("common.unknownError");
      logger.error("A plugin did not take the text", { plugin: plugin.name, reason }, "plugins");
      void window.electronAPI.showDictationPanel?.();
      toast({
        title: plugin.name,
        description: place ? `${reason} ${t(`plugins.delivery.${place}`)}` : reason,
        duration: 8000,
      });
    };

    const reportDictationError = ({ title, description }) => {
      dictationErrorGenerationRef.current += 1;
      onDictationError?.({ recoverAssistant: !!audioManagerRef.current?.voiceAgentRequested });
      toast({ title, description, variant: "destructive" });
    };

    const reportNoAudio = () => {
      reportDictationError({
        title: t("hooks.audioRecording.noAudio.title"),
        description: t("hooks.audioRecording.noAudio.description"),
      });
      audioManagerRef.current.reportSilentMic?.();
    };

    audioManagerRef.current.setCallbacks({
      onSpeechProvider: setSpeechProvider,
      onStateChange: ({
        isRecording,
        isProcessing,
        isStreaming,
        isCleaningUp,
        cleanupProvider,
        micCaptureStatus,
      }) => {
        reportLifecycle(isRecording ? "recording" : isProcessing ? "processing" : "idle");
        if (!isRecording) {
          // Audio output may still be resuming for the start cue.
          if (wasRecordingRef.current) preparationGenerationRef.current += 1;
          // The recording can end by itself. With no processing, it can start again on another mic.
          if (isProcessing) openPluginRef.current = null;
          window.electronAPI?.unregisterCancelHotkey?.();
          // Resume media the instant recording ends, not after transcription.
          if (wasRecordingRef.current && getSettings().pauseMediaOnDictation) {
            window.electronAPI?.resumeMediaPlayback?.();
          }
          // Not gated on the setting: turning it off mid-dictation must still
          // unmute. It is a no-op when nothing was muted.
          if (wasRecordingRef.current) window.electronAPI?.unmuteOtherApps?.();
        }
        wasRecordingRef.current = isRecording;
        setIsRecording(isRecording);
        setIsProcessing(isProcessing);
        // Cleanup stays marked until the next recording, so the pill keeps
        // its cleanup look through the paste and the fade out.
        if (isRecording) setIsCleaningUp(false);
        if (isCleaningUp) {
          setIsCleaningUp(true);
          setCleanupProvider(cleanupProvider ?? "openai");
        }
        if (isRecording) setIsPreparing(false);
        if (!isRecording) setIsStopping(false);
        // The panel only mirrors assistant-routed recordings; a plain
        // dictation started while it is open must not masquerade as a
        // follow-up (its transcript takes the paste route, not the panel).
        setIsAssistantVoice(!!audioManagerRef.current?.voiceAgentRequested);
        if (micCaptureStatus) {
          setMicCaptureStatus(micCaptureStatus);
          const unavailable = micCaptureStatus === "unavailable";
          if (unavailable && !wasMicUnavailableRef.current) {
            wasMicUnavailableRef.current = true;
            toast({
              title: t("hooks.audioRecording.micDisconnected.title"),
              description: t("hooks.audioRecording.micDisconnected.description"),
              variant: "default",
            });
          } else if (micCaptureStatus === "active" && wasMicUnavailableRef.current) {
            wasMicUnavailableRef.current = false;
            toast({
              title: t("hooks.audioRecording.micRestored.title"),
              description: t("hooks.audioRecording.micRestored.description"),
              variant: "default",
            });
          } else if (micCaptureStatus === "inactive") {
            wasMicUnavailableRef.current = false;
          }
        }
        if (!isStreaming) {
          setPartialTranscript("");
        }
      },
      onError: (error) => {
        setIsPreparing(false);
        setIsStopping(false);
        if (error?.code === "TRANSCRIPTION_CANCELLED" || error?.code === "REASON_CANCELLED") return;
        if (error?.title !== "Paste Error") {
          window.electronAPI?.hideDictationPreview?.();
        }
        const title = getRecordingErrorTitle(error, t);
        const description = getRecordingErrorDescription(error, t);
        if (error?.variant === "default") {
          toast({ title, description, variant: "default" });
        } else {
          reportDictationError({ title, description });
        }
        if (getSettings().pauseMediaOnDictation) {
          window.electronAPI?.resumeMediaPlayback?.();
        }
        window.electronAPI?.unmuteOtherApps?.();
      },
      onNoAudio: () => {
        setIsPreparing(false);
        setIsStopping(false);
        window.electronAPI?.hideDictationPreview?.();
        if (getSettings().pauseMediaOnDictation) {
          window.electronAPI?.resumeMediaPlayback?.();
        }
        window.electronAPI?.unmuteOtherApps?.();
        reportNoAudio();
      },
      // Not red, since the pill window sends red messages only to Logs.
      onMicProblem: (problem) => {
        if (micNoticeRef.current) dismissToast(micNoticeRef.current);
        micNoticeRef.current =
          problem &&
          toast({
            replaceKey: "micProblem",
            title: t(`hooks.audioRecording.micProblem.${problem}.title`),
            description: t(`hooks.audioRecording.micProblem.${problem}.description`),
            duration: MIC_NOTICE_MS,
            // Linux has no link to the sound settings.
            ...(getCachedPlatform() !== "linux" && {
              actions: [
                {
                  label: t("hooks.audioRecording.micProblem.openSettings"),
                  onClick: () => void window.electronAPI.openSoundInputSettings(),
                },
              ],
            }),
          });
      },
      onPartialTranscript: (text) => {
        setPartialTranscript(text);
        const settings = getSettings();
        if (
          shouldDisplayDictationPreview(
            settings.showTranscriptionPreview,
            !!audioManagerRef.current?.voiceAgentRequested
          )
        ) {
          const previewText = buildLiveTranscriptionPreview(
            audioManagerRef.current?.streamingFinalText,
            text
          );
          window.electronAPI
            ?.updateDictationPreview?.(previewText)
            .catch((error) =>
              logger.warn("Failed to update transcription preview", { error: error?.message })
            );
        }
      },
      onTranscriptionComplete: async (result) => {
        const recordingId = result.timing?.recordingId;
        const plugin = recordingPluginsRef.current.get(recordingId);
        recordingPluginsRef.current.delete(recordingId);
        if (result.success) {
          dictationErrorGenerationRef.current += 1;
          const transcribedText = result.text?.trim();

          if (!transcribedText) {
            logDelivery(result.timing, "empty");
            window.electronAPI?.hideDictationPreview?.();
            reportNoAudio();
            return;
          }

          // A selection edit must replace the model's exact result. Snippet
          // expansion is a dictation convenience and can otherwise mutate a
          // legitimate replacement that happens to contain a snippet trigger.
          if (!result.selectionEdit?.sessionId) {
            result.text = expandSnippets(result.text, getSettings().snippets);
          }

          setTranscript(result.text);
          if (plugin) setPluginDelivery({ id: recordingId, name: plugin.name });
          if (result.assistantConversation) {
            window.electronAPI?.hideDictationPreview?.();
            const {
              screenContext,
              transcript,
              selectedContext,
              deliverySessionId,
              deliveryAcceptsMarkdown,
              deliveryAppCategory,
            } = result.assistantConversation;
            const command = {
              text: expandSnippets(transcript, getSettings().snippets),
              attachment: screenContext
                ? { image: screenContext.data, mediaType: screenContext.mediaType }
                : null,
            };
            const { autoPasteEnabled } = getSettings();
            onAssistantCommandRef.current?.({
              ...command,
              selectedContext: selectedContext ?? null,
              delivery: createAssistantResponseDelivery({
                autoPasteEnabled,
                deliverySessionId,
                acceptsMarkdown: deliveryAcceptsMarkdown,
                appCategory: deliveryAppCategory,
                restoreClipboard: false,
                allowClipboardFallback: isAccessibilitySkipped(),
              }),
            });
          } else {
            window.electronAPI?.completeDictationPreview?.({ text: result.text });
          }

          if (result.warning) {
            toast({
              title: t("hooks.audioRecording.partialTranscription.title"),
              description: t("hooks.audioRecording.partialTranscription.description"),
              variant: "default",
            });
          }

          const isStreaming = result.source?.includes("streaming");
          const { autoPasteEnabled } = getSettings();

          const persistencePromise = audioManagerRef.current
            .saveTranscription(result.text, result.rawText ?? result.text, {
              clientTranscriptionId: result.clientTranscriptionId,
              ...(result.stt ? { stt: result.stt } : {}),
              // Spread rather than set: a result with no occurrence timestamp
              // must not gain the key as undefined, matching how audioManager
              // carries this field.
              ...(result.analyticsOccurredAt
                ? { analyticsOccurredAt: result.analyticsOccurredAt }
                : {}),
            })
            .then(
              (persisted) => {
                if (!persisted) {
                  logger.error(
                    "Failed to persist transcription",
                    {
                      clientTranscriptionId: result.clientTranscriptionId,
                      source: result.source,
                    },
                    "audio"
                  );
                }
                return persisted;
              },
              (error) => {
                logger.error(
                  "Failed to persist transcription",
                  {
                    clientTranscriptionId: result.clientTranscriptionId,
                    error: error?.message,
                    source: result.source,
                  },
                  "audio"
                );
                return false;
              }
            );

          const deliveryTiming = {};
          const keepInClipboard = async (delivery) => {
            const start = performance.now();
            try {
              const clipboardResult = await window.electronAPI.writeClipboard(result.text);
              if (clipboardResult?.success === false) {
                throw new Error("clipboard-write-failed");
              }
              deliveryTiming.clipboardWritten = true;
              return true;
            } catch (error) {
              deliveryTiming.clipboardWritten = false;
              logger.warn(
                "Failed to keep transcription in clipboard",
                { delivery, error: error?.message },
                "clipboard"
              );
              return false;
            } finally {
              deliveryTiming.clipboardMs = Math.round(performance.now() - start);
            }
          };

          // The dictated text stays on the clipboard. The old content never comes back.
          const pasteOptions = {
            restoreClipboard: false,
            allowClipboardFallback: isAccessibilitySkipped(),
          };

          const whilePasting = async (attempt) => {
            logProgress(recordingId, "paste");
            pastesInFlightRef.current += 1;
            setIsPasting(true);
            const start = performance.now();
            try {
              return await attempt();
            } catch (error) {
              logDelivery(result.timing, "failed", {
                pasteMs: Math.round(performance.now() - start),
              });
              throw error;
            } finally {
              deliveryTiming.pasteMs = Math.round(performance.now() - start);
              logProgress(recordingId, "paste-settled");
              pastesInFlightRef.current -= 1;
              if (pastesInFlightRef.current === 0) setIsPasting(false);
            }
          };

          // A newer recording owns the preview. Keep the older text on the clipboard.
          let heldBehindNewerDictation = false;
          const reportHeldBackPaste = async (
            delivery,
            { title, description, descriptionClipboardFailed },
            generation = dictationErrorGenerationRef.current
          ) => {
            const keptInClipboard = await keepInClipboard(delivery);
            if (generation !== dictationErrorGenerationRef.current) {
              logger.info(
                "Held-back paste kept on the clipboard behind a newer dictation",
                { delivery, keptInClipboard },
                "clipboard"
              );
              heldBehindNewerDictation = true;
              return;
            }
            window.electronAPI?.hideDictationPreview?.();
            reportDictationError({
              title,
              description: keptInClipboard ? description : descriptionClipboardFailed,
            });
          };

          const pasteTranscript = async () => {
            const generation = dictationErrorGenerationRef.current;
            const pasteOutcome = await whilePasting(() =>
              audioManagerRef.current.safePaste(result.text, {
                ...(isStreaming ? { fromStreaming: true } : {}),
                ...pasteOptions,
                fitToField: true,
                ...(result.timing && { recordingId: result.timing.recordingId }),
              })
            );
            if (pasteOutcome.clipboardCopied) deliveryTiming.clipboardWritten = true;
            if (pasteOutcome.reason === "modifiers-held") {
              await reportHeldBackPaste(
                "modifiers-held",
                {
                  title: t("hooks.audioRecording.modifiersHeld.title"),
                  description: t("hooks.audioRecording.modifiersHeld.description"),
                  descriptionClipboardFailed: t(
                    "hooks.audioRecording.modifiersHeld.descriptionClipboardFailed"
                  ),
                },
                generation
              );
            } else if (WAYLAND_CLIPBOARD_REASON_KEYS[pasteOutcome.reason]) {
              const description = t(
                `hooks.audioRecording.waylandClipboard.${WAYLAND_CLIPBOARD_REASON_KEYS[pasteOutcome.reason]}`
              );
              await reportHeldBackPaste(
                pasteOutcome.reason,
                {
                  title: t("hooks.audioRecording.waylandClipboard.title"),
                  description,
                  descriptionClipboardFailed: description,
                },
                generation
              );
            } else if (pasteOutcome.reason === "no-text-field") {
              await keepInClipboard("no-text-field");
            }
            return pasteOutcome.pasted;
          };

          let pasted = false;
          if (plugin) {
            window.electronAPI?.hideDictationPreview?.();
            await keepInClipboard("plugin");
            const inHome = (await persistencePromise) && getSettings().dataRetentionEnabled;
            void sendToPlugin(plugin, recordingId, result.text, inHome);
          } else if (
            pushForceStoppedRef.current &&
            autoPasteEnabled &&
            !result.assistantConversation
          ) {
            // The push hit its safety ceiling while the trigger keys were still
            // down. Injecting the paste shortcut into those held modifiers is
            // what silently loses the transcript, so keep it instead.
            await reportHeldBackPaste("push-force-stopped", {
              title: t("hooks.audioRecording.pushForceStopped.title"),
              description: t("hooks.audioRecording.pushForceStopped.description"),
              descriptionClipboardFailed: t(
                "hooks.audioRecording.pushForceStopped.descriptionClipboardFailed"
              ),
            });
          } else if (autoPasteEnabled && !result.assistantConversation) {
            const pasteStart = performance.now();
            let pasteSucceeded = true;
            if (result.selectionEdit?.sessionId) {
              const generation = dictationErrorGenerationRef.current;
              const replacement = await whilePasting(() =>
                window.electronAPI?.replaceSelectedText?.(
                  result.selectionEdit.sessionId,
                  result.text,
                  pasteOptions
                )
              );
              pasteSucceeded = replacement?.success === true;
              if (replacement?.code === "modifiers_held") {
                await reportHeldBackPaste(
                  "selection-edit-modifiers-held",
                  {
                    title: t("hooks.audioRecording.selectionEditing.notAppliedTitle"),
                    description: t("hooks.audioRecording.selectionEditing.modifiersHeld"),
                    descriptionClipboardFailed: t(
                      "hooks.audioRecording.selectionEditing.modifiersHeldClipboardFailed"
                    ),
                  },
                  generation
                );
              } else if (!pasteSucceeded) {
                window.electronAPI?.hideDictationPreview?.();
                await keepInClipboard("selection-edit-fallback");
                const detailKey =
                  SELECTION_EDIT_DETAIL_KEY_BY_CODE[replacement?.code] || "unavailable";
                reportDictationError({
                  title: t("hooks.audioRecording.selectionEditing.notAppliedTitle"),
                  description: t(`hooks.audioRecording.selectionEditing.${detailKey}`),
                });
              }
            } else {
              pasteSucceeded = await pasteTranscript();
            }
            logger.info(
              "Paste timing",
              {
                recordingId: result.timing?.recordingId,
                pasteMs: Math.round(performance.now() - pasteStart),
                source: result.source,
                textLength: result.text.length,
                selectionEdit: !!result.selectionEdit,
                success: pasteSucceeded,
              },
              "streaming"
            );
            // The text has landed at the cursor; a preview lingering with the
            // final transcript after the paste reads as a stray surface. A
            // failed paste keeps the final flash so the transcript stays
            // visible somewhere.
            if (pasteSucceeded) {
              window.electronAPI?.hideDictationPreview?.();
            }
            pasted = pasteSucceeded;
            deliveryTiming.pasted = pasted;
          } else if (!result.assistantConversation) {
            await keepInClipboard("clipboard-only");
          }

          const delivery = plugin
            ? "plugin"
            : result.assistantConversation
              ? "assistant"
              : deliveryTiming.clipboardWritten != null
                ? "clipboard"
                : deliveryTiming.pasteMs == null
                  ? "none"
                  : result.selectionEdit?.sessionId
                    ? "selection"
                    : "paste";
          logDelivery(result.timing, delivery, deliveryTiming);

          // Cleanup can be missing or can fail whether or not the paste landed
          // (#2631, #1003), so the toast is told which. A paste held back
          // behind a newer dictation stays quiet: that recording owns the
          // pill, and an unconfigured warning stays unspent.
          if (result.cleanupFailure && !heldBehindNewerDictation) {
            recordCleanupFailure({ ...result.cleanupFailure, pasted });
            audioManagerRef.current.markCleanupNoticeShown(result.cleanupFailure);
          }

          if (audioManagerRef.current.shouldUseStreaming()) {
            audioManagerRef.current.warmupStreamingConnection();
          }

          await persistencePromise;
        }
      },
    });

    // Keep overlay content protection in sync with the screen-context setting
    // so the dictation pill stays out of captures (survives window recreation).
    window.electronAPI.setScreenContextEnabled?.(getSettings().voiceAgentScreenContext);

    const handleToggle = async ({ voiceAgentRequested = false, plugin } = {}) => {
      if (!audioManagerRef.current) return;
      const currentState = audioManagerRef.current.getState();

      // A start still awaiting the mic open leaves isRecording false, so without
      // the lock check this toggle-off would take the start branch and be lost.
      if (startLockRef.current || currentState.isRecording) {
        await performStopRecording();
      } else if (canStartDictation(currentState)) {
        await performStartRecording({ voiceAgentRequested, plugin });
      }
    };

    const handleStart = async (plugin) => {
      // The X can cancel a hold before its delayed start event arrives.
      if (!reportedLifecycleRef.current?.startsWith("preparing:")) return;
      await performStartRecording({ plugin });
    };

    const handleStop = async () => {
      await performStopRecording();
    };

    const disposeToggle = window.electronAPI.onToggleDictation((plugin) => {
      handleToggle({ plugin });
      onToggle?.();
    });

    const disposeVoiceAgentToggle = window.electronAPI.onToggleVoiceAgent?.(() => {
      handleToggle({ voiceAgentRequested: true });
      onToggle?.();
    });

    // The paste-last hotkey: the newest transcript in the history goes to the
    // text field that has focus now. Ignored while a dictation runs or pastes,
    // and while the press before it pastes: a focus check can take 5 seconds.
    let pastingLast = false;
    const disposePasteLast = window.electronAPI.onPasteLastTranscript?.(async () => {
      if (pastingLast || pastesInFlightRef.current || !audioManagerRef.current) return;
      if (!canStartDictation(audioManagerRef.current.getState())) return;
      pastingLast = true;
      try {
        const rows = await window.electronAPI.getTranscriptions(20);
        const last = rows?.find((row) => row.status === "completed" && row.text?.trim());
        if (!last) return;
        const { reason } = await audioManagerRef.current.safePaste(last.text, {
          restoreClipboard: false,
          fitToField: true,
        });
        // As after a dictation: the text is in the clipboard, without a message.
        if (reason === "no-text-field") {
          const copied = await window.electronAPI.writeClipboard(last.text).catch(() => null);
          if (!copied?.success) {
            logger.warn(
              "Failed to keep transcription in clipboard",
              { delivery: "paste-last" },
              "clipboard"
            );
          }
        }
      } finally {
        pastingLast = false;
      }
    });

    const disposeStart = window.electronAPI.onStartDictation?.((plugin) => {
      handleStart(plugin);
      onToggle?.();
    });

    const disposePrepare = window.electronAPI.onPrepareDictation?.((options) => {
      if (!audioManagerRef.current || startLockRef.current) return;
      if (!canStartDictation(audioManagerRef.current.getState())) return;
      preparationGenerationRef.current += 1;
      const prepareReceivedAt = performance.now();
      const events = {
        recordingId: options?.recordingId,
        hotkeyAt: options?.hotkeyAt,
        pillShownAt: options?.pillShownAt,
        prepareReceivedAt,
        // The wall clock and performance.timeOrigin can drift after sleep.
        clockOrigin: Date.now() - prepareReceivedAt,
      };
      startEventsRef.current = events;
      logProgress(events.recordingId, "mic-prepare");
      // Acknowledge the press before the hold check.
      openMicWithCue(events);
      setIsAssistantVoice(false);
      setRecordingPlugin(options?.plugin ?? null);
      setPluginDelivery(null);
      setIsPreparing(true);
      setLocalProvider(options?.localProvider);
      setLocalCleanupModel(options?.localCleanupModel);
      setSpeechProvider(audioManagerRef.current.shouldUseStreaming() ? "mistral" : "local");
      // The prepare event precedes the flag-setting start, so the kind must come
      // from the payload — the audioManager flags still describe the PREVIOUS
      // recording at this point.
      reportLifecycle("preparing", options?.inputKind);
    });

    const disposePluginTarget = window.electronAPI.onPluginTarget?.(({ id, target, pressed }) => {
      const plugin = openPluginRef.current;
      if (plugin?.slot.split(":")[1] !== id) return;
      // Any other change, such as a click in Settings, is for the next recording. Only a
      // recording that has no target yet takes the first one that comes.
      if (!target || (plugin.target && !pressed)) return;
      plugin.target = target;
      setRecordingPlugin({ ...plugin });
    });

    const disposeCancelPreparation = window.electronAPI.onCancelDictationPreparation?.(() => {
      startEventsRef.current = null;
      preparationGenerationRef.current += 1;
      dropStartCue();
      setIsPreparing(false);
      audioManagerRef.current?.cancelPreparedMicCapture?.();
      if (reportedLifecycleRef.current?.startsWith("preparing:")) reportLifecycle("idle");
    });

    const disposeStop = window.electronAPI.onStopDictation?.(() => {
      handleStop();
      onToggle?.();
    });

    const disposeForceStopped = window.electronAPI.onDictationForceStopped?.((payload) => {
      // Listed rather than negated: a future renderer-initiated stop would not
      // leave the keys down, and must not be swept in here.
      if (payload?.reason === "timeout" || payload?.reason === "reset") {
        pushForceStoppedRef.current = true;
      }
    });

    // Cleanup
    return () => {
      reportLifecycle("idle");
      disposeToggle?.();
      disposeVoiceAgentToggle?.();
      disposePasteLast?.();
      disposeStart?.();
      disposePrepare?.();
      disposePluginTarget?.();
      disposeCancelPreparation?.();
      disposeStop?.();
      disposeForceStopped?.();
      if (audioManagerRef.current) {
        audioManagerRef.current.cleanup();
      }
    };
  }, [
    toast,
    dismissToast,
    onToggle,
    performStartRecording,
    performStopRecording,
    onDictationError,
    openMicWithCue,
    dropStartCue,
    reportLifecycle,
    t,
  ]);

  const cancelRecording = useCallback(
    async (options) => {
      if (audioManagerRef.current) {
        startEventsRef.current = null;
        openPluginRef.current = null;
        preparationGenerationRef.current += 1;
        dropStartCue();
        setIsPreparing(false);
        setIsStopping(false);
        audioManagerRef.current.cancelPreparedMicCapture?.();
        if (reportedLifecycleRef.current?.startsWith("preparing:")) reportLifecycle("idle");
        window.electronAPI?.unregisterCancelHotkey?.();
        const state = audioManagerRef.current.getState();
        if (getSettings().pauseMediaOnDictation) {
          window.electronAPI?.resumeMediaPlayback?.();
        }
        window.electronAPI?.unmuteOtherApps?.();
        // A streaming start in its mic-open phase is not yet `isStreaming`;
        // only the streaming cancel knows how to abandon it.
        if (state.isStreaming || state.isStreamingStartInProgress) {
          // The streaming cancel reports processing while it tears the stream
          // down; flagged first so the follow-up thinking effect doesn't read
          // that as a command. A ref, so clearing it can't re-run that effect
          // while a pending paste still reports processing.
          cancellingRef.current = true;
          try {
            return await audioManagerRef.current.cancelStreamingRecording();
          } finally {
            cancellingRef.current = false;
          }
        }
        return audioManagerRef.current.cancelRecording(options);
      }
      return false;
    },
    [dropStartCue, reportLifecycle]
  );

  useEffect(() => {
    // A lone tap clears preparation before this event. Check the actual start.
    return window.electronAPI?.onCancelHotkeyPressed?.((options) => {
      const state = audioManagerRef.current?.getState();
      if (state?.isRecording || state?.isStreamingStartInProgress) void cancelRecording(options);
    });
  }, [cancelRecording]);

  const cancelProcessing = useCallback(() => {
    if (audioManagerRef.current) {
      return audioManagerRef.current.cancelProcessing();
    }
    return false;
  }, []);

  const getAudioLevel = useCallback(() => {
    const manager = audioManagerRef.current;
    const level = manager?.getRecordingAudioLevel() ?? null;
    if (level > 0 && manager.startTiming && manager.startTiming.waveformSignalAt == null) {
      manager.startTiming.waveformSignalAt = performance.now();
    }
    return level;
  }, []);

  useEffect(() => {
    if (!isRecording) return undefined;

    const reportAudioLevel = () => {
      // The companion pill only exists while the Agent panel is open — with
      // the panel closed there is nobody to mirror levels to, so skip the
      // IPC. Checked per tick, not once: the panel can open mid-recording and
      // a ref change never re-runs this effect.
      if (!isAssistantVoice && assistantOpenRef?.current) {
        const level = audioManagerRef.current?.getRecordingAudioLevel() ?? null;
        if (level === null) return;
        window.electronAPI?.dictationAudioLevelChanged?.(level);
      }
    };
    reportAudioLevel();
    const interval = setInterval(reportAudioLevel, COMPANION_AUDIO_LEVEL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [assistantOpenRef, isAssistantVoice, isRecording]);

  const toggleListening = async ({ voiceAgentRequested = false } = {}) => {
    if (!isRecording && !isProcessing && !isPasting) {
      await performStartRecording({ voiceAgentRequested });
    } else if (isRecording) {
      await performStopRecording();
    }
  };

  return {
    isRecording,
    startEventsRef,
    // A paste still waiting when the next recording starts must not paint that
    // recording's pill as processing.
    isProcessing: isProcessing || (isPasting && !isRecording),
    speechProvider: speechProvider === "local" ? localProvider : speechProvider,
    isCleaningUp,
    cleanupProvider: cleanupProvider === "local" ? (localCleanupModel ?? "gemma") : cleanupProvider,
    isAssistantVoice,
    recordingPlugin,
    pluginDelivery,
    cancellingRef,
    isPreparing,
    isStopping,
    micCaptureStatus,
    transcript,
    partialTranscript,
    startRecording: performStartRecording,
    stopRecording: performStopRecording,
    cancelRecording,
    cancelProcessing,
    toggleListening,
    getAudioLevel,
  };
};
