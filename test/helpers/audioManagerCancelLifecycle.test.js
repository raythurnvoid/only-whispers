const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");
const { deferred } = require("./harness/deferred");

async function loadManagerClass(t) {
  const { AudioManager, window } = await loadAudioManager(t, {
    cachePrefix: "only-whispers-cancel-lifecycle-test-",
    settingsKey: "__cancelLifecycleSettings",
    settings: {
      cloudTranscriptionMode: "byok",
    },
  });
  return { AudioManager, window };
}

function createManager(AudioManager, transcription) {
  const calls = { errors: 0, saved: 0, noAudio: 0, completed: 0, states: [] };
  const manager = Object.assign(Object.create(AudioManager.prototype), {
    isProcessing: true,
    _localSpeechGateState: null,
    _processingCancellationGeneration: 0,
    _streamingStopPromise: null,
    _streamingCancellationGeneration: 0,
    pendingAssistantConversation: null,
    pendingSelectionEdit: null,
    lastAudioBlob: {},
    processWithOpenAIAPI: () => transcription.promise,
    onStateChange: (state) => calls.states.push(state.isProcessing ? "processing" : "idle"),
    onNoAudio: () => calls.noAudio++,
    onError: () => calls.errors++,
    onTranscriptionComplete: () => calls.completed++,
    saveFailedTranscription: () => calls.saved++,
  });
  // The real implementation also aborts ReasoningService/IPC work; the test
  // only needs the generation bump that marks the pipeline cancelled.
  manager._requestStreamingCancellation = () => {
    manager._streamingCancellationGeneration += 1;
  };
  return { manager, calls };
}

function createBatchFinalizationManager(AudioManager, merge) {
  let processAudioCalls = 0;
  let processAudioMetadata = null;
  const mergedBlob = new Blob([new Uint8Array(512)], { type: "audio/webm" });
  const manager = Object.assign(Object.create(AudioManager.prototype), {
    isRecording: true,
    isProcessing: false,
    _processingCancellationGeneration: 0,
    _streamingCancellationGeneration: 0,
    _streamingStopPromise: null,
    _batchSegments: [],
    _receivedAudioData: true,
    _localSpeechGateState: null,
    _streamingCommitActive: false,
    recordingMimeType: "audio/webm",
    recordingStartTime: Date.now(),
    lastAudioBlob: null,
    micRecovery: { stop() {} },
    teardownSpeechGate() {},
    cleanupPreview: async () => null,
    mergeRecordedSegments: () => merge.promise,
    getLargestRecordedSegment: () => null,
    processAudio: async (_audioBlob, metadata) => {
      processAudioCalls += 1;
      processAudioMetadata = metadata;
    },
    onStateChange() {},
  });
  manager._requestStreamingCancellation = () => {
    manager._streamingCancellationGeneration += 1;
  };
  return {
    manager,
    mergedBlob,
    getProcessAudioCalls: () => processAudioCalls,
    getProcessAudioMetadata: () => processAudioMetadata,
  };
}

test("batch finalization keeps the recording occurrence time", async (t) => {
  const { AudioManager } = await loadManagerClass(t);
  const merge = deferred();
  const recordingStartedAt = Date.parse("2026-09-02T14:00:00.000Z");
  const { manager, mergedBlob, getProcessAudioMetadata } = createBatchFinalizationManager(
    AudioManager,
    merge
  );
  manager.recordingStartTime = recordingStartedAt;

  const finalization = manager.finalizeBatchRecording(mergedBlob);
  merge.resolve(mergedBlob);
  await finalization;

  assert.equal(
    getProcessAudioMetadata().analyticsOccurredAt,
    new Date(recordingStartedAt).toISOString()
  );
});

test("cancelling while batch segments merge never starts transcription", async (t) => {
  const { AudioManager } = await loadManagerClass(t);
  const merge = deferred();
  const { manager, mergedBlob, getProcessAudioCalls } = createBatchFinalizationManager(
    AudioManager,
    merge
  );

  const finalization = manager.finalizeBatchRecording(mergedBlob);
  assert.equal(manager.isProcessing, true);
  assert.equal(manager.cancelProcessing(), true);
  merge.resolve(mergedBlob);
  await finalization;

  assert.equal(getProcessAudioCalls(), 0);
  assert.equal(manager.lastAudioBlob, null);
});

test("a cancelled batch cannot clear reads while the next recording is live", async (t) => {
  const { AudioManager, window } = await loadManagerClass(t);
  const transcription = deferred();
  const { manager, calls } = createManager(AudioManager, transcription);
  const first = manager.processAudio(new Blob(["first"]));
  assert.equal(manager.cancelProcessing(), true);

  manager.isRecording = true;
  const cancelReads = t.mock.fn();
  window.electronAPI.cancelCleanupReads = cancelReads;
  transcription.resolve({ success: true, text: "old", source: "local", timings: {} });
  await first;
  assert.equal(cancelReads.mock.callCount(), 0, "keep the new recording's prompt and guesses");
  assert.equal(manager.isRecording, true);
  assert.equal(calls.completed, 0, "no old paste");
});

test("a cancelled older pipeline cannot publish or clear a newer pipeline", async (t) => {
  const { AudioManager, window } = await loadManagerClass(t);
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  const deliveries = [];
  window.electronAPI.logDictationTiming = (entry) => deliveries.push(entry);
  const firstTranscription = deferred();
  const secondTranscription = deferred();
  const completed = [];
  const firstBlob = new Blob(["first"], { type: "audio/webm" });
  const secondBlob = new Blob(["second"], { type: "audio/webm" });
  const { manager } = createManager(AudioManager, firstTranscription);
  manager.processWithOpenAIAPI = (audioBlob) =>
    audioBlob === firstBlob ? firstTranscription.promise : secondTranscription.promise;
  manager.onTranscriptionComplete = (result) =>
    completed.push([result.text, result.timing.recordingId]);

  manager.startTiming = { recordingId: first };
  const firstRun = manager.processAudio(firstBlob);
  assert.equal(manager.cancelProcessing(), true);

  manager.isProcessing = true;
  manager.startTiming = { recordingId: second };
  const secondRun = manager.processAudio(secondBlob);
  manager.startTiming = { recordingId: crypto.randomUUID() };
  firstTranscription.resolve({ success: true, text: "old", source: "local", timings: {} });
  await firstRun;

  assert.equal(manager.isProcessing, true, "the old pipeline must not clear the new busy state");
  assert.deepEqual(completed, [], "the old pipeline must not publish after cancellation");

  secondTranscription.resolve({ success: true, text: "new", source: "local", timings: {} });
  await secondRun;

  assert.equal(manager.isProcessing, false);
  assert.deepEqual(completed, [["new", second]]);
  assert.deepEqual(
    deliveries.map(({ recordingId, delivery }) => [recordingId, delivery]),
    [[first, "cancelled"]]
  );
});

test("batch processing carries its occurrence time into completion", async (t) => {
  const { AudioManager } = await loadManagerClass(t);
  const transcription = deferred();
  const { manager } = createManager(AudioManager, transcription);
  const analyticsOccurredAt = "2026-09-02T14:00:00.000Z";
  let completion;
  manager.onTranscriptionComplete = (result) => {
    completion = result;
  };

  const processing = manager.processAudio(new Blob(["audio"]), { analyticsOccurredAt });
  transcription.resolve({ success: true, text: "same event", source: "local", timings: {} });
  await processing;

  assert.equal(completion.analyticsOccurredAt, analyticsOccurredAt);
});

test("a cancelled current pipeline clears busy when its pending work settles", async (t) => {
  const { AudioManager } = await loadManagerClass(t);
  const transcription = deferred();
  const { manager, calls } = createManager(AudioManager, transcription);
  // Streaming finalization keeps the lifecycle busy while provider/model work
  // is still settling instead of advertising an idle state prematurely.
  manager._streamingStopPromise = Promise.resolve(true);

  const run = manager.processAudio(new Blob(["audio"], { type: "audio/webm" }));
  assert.equal(manager.cancelProcessing(), true);
  assert.equal(manager.isProcessing, true, "cancel keeps busy until the owned work settles");

  transcription.resolve({ success: true, text: "stale", source: "local", timings: {} });
  await run;

  assert.equal(manager.isProcessing, false);
  assert.deepEqual(calls.states, ["idle"]);
  assert.equal(calls.completed, 0);
});

test("a user cancel during batch transcription is not an error and saves nothing", async (t) => {
  const { AudioManager } = await loadManagerClass(t);
  const transcription = deferred();
  const { manager, calls } = createManager(AudioManager, transcription);

  const run = manager.processAudio(new Blob(["audio"], { type: "audio/webm" }), {});
  assert.equal(manager.cancelProcessing(), true);
  const abort = new Error("The operation was aborted");
  abort.name = "AbortError";
  // The aborted request rejects after the cancel landed.
  const rejection = Promise.reject(abort);
  rejection.catch(() => {});
  transcription.resolve(rejection);
  await run;

  assert.equal(calls.errors, 0, "cancel must not surface a Transcription Error");
  assert.equal(calls.saved, 0, "cancel must not write a failed-transcription row");
  assert.equal(calls.completed, 0);
  assert.deepEqual(calls.states, ["idle"]);
});

test("a directive banked after the pipeline was cancelled is dropped", async (t) => {
  const { AudioManager } = await loadManagerClass(t);
  const { manager } = createManager(AudioManager, deferred());
  manager.cancelProcessing();
  manager._bankAssistantDirective("late command", {}, null);
  assert.equal(manager.pendingAssistantConversation, null);
});

// Round-2 review finding: finalizeBatchRecording's earlier cleanupPreview()
// call (without dismiss:true) routes through the main process's
// stop-dictation-preview handler, which — whenever the live-preview toggle
// left a session active — calls windowManager.holdTranscriptionPreview(),
// NOT hideTranscriptionPreview(). That sends "preview-hold", which
// useLiveTranscriptPanel.js handles by deliberately keeping the panel open
// (phase "cleanup"/"final") so the user can see the settled text. Before this
// task, onError's unconditional hideDictationPreview() call was what closed
// that held panel on a failure. The cancel guard in processAudio's catch
// means onError never fires for a cancel, so without a dedicated teardown on
// the cancel path itself, a cancel during batch processing leaves the held
// panel on screen indefinitely. cancelProcessing() must dismiss it directly.
test("a cancel during batch processing dismisses the held live-transcript panel", async (t) => {
  const { AudioManager, window } = await loadManagerClass(t);
  const { manager } = createManager(AudioManager, deferred());
  const dismissCalls = [];
  window.electronAPI.dismissDictationPreview = () => {
    dismissCalls.push(true);
    return Promise.resolve({ success: true });
  };
  // hideDictationPreview must NOT be what this fix relies on — onError,
  // which used to own that call, no longer runs for a cancel at all.
  const hideCalls = [];
  window.electronAPI.hideDictationPreview = () => {
    hideCalls.push(true);
    return Promise.resolve({ success: true });
  };

  assert.equal(manager.cancelProcessing(), true);

  assert.equal(
    dismissCalls.length,
    1,
    "a cancel must dismiss the held preview panel, not leave it open"
  );
  assert.equal(hideCalls.length, 0, "the fix must not depend on onError's hideDictationPreview");
});

test("cancelling when nothing is processing dismisses nothing", async (t) => {
  const { AudioManager, window } = await loadManagerClass(t);
  const { manager } = createManager(AudioManager, deferred());
  manager.isProcessing = false;
  const dismissCalls = [];
  window.electronAPI.dismissDictationPreview = () => {
    dismissCalls.push(true);
    return Promise.resolve({ success: true });
  };

  assert.equal(manager.cancelProcessing(), false);
  assert.equal(dismissCalls.length, 0);
});

// A prior batch cancellation must never transfer into a later streaming
// session's no-speech fallback. The processing generation belongs only to the
// batch pipeline that captured it.
async function loadCancelGuardManagerClass(t) {
  const { AudioManager, window } = await loadAudioManager(t, {
    cachePrefix: "only-whispers-streaming-leak-test-",
    settingsKey: "__streamingLeakSettings",
    settings: {
      useLocalWhisper: false,
      cloudTranscriptionMode: "byok",
      preferredLanguage: "auto",
      customPrompts: {},
    },
    mockModules: {
      "/stores/settingsStore": `
        export const getSettings = () => globalThis.__streamingLeakSettings;
        export const getEffectiveCleanupModel = () => "test-model";
        export const selectResolvedLLMConfig = () => ({ model: "test-model", provider: "openai" });
      `,
      // The real store: capturing recordCleanupFailure is the whole point of
      // the streaming-fallback-leak test below, so the mock just makes its
      // calls observable.
      "/stores/cleanupFailureStore": `
        export const recordCleanupFailure = (message) => {
          globalThis.__streamingLeakCleanupFailureCalls.push(message);
        };
      `,
      // The "agent" route walks through
      // resolveReasoningRoute -> dictationAgentPrompt -> resolvePrompt, which
      // reads the real useSettingsStore zustand store for custom prompts.
      // Mocking /config/prompts (as the real ReasoningService flow does in
      // production) sidesteps that store entirely, matching the established
      // pattern in audioManagerWakeWordLanguage.test.js.
      "/config/prompts": `
        export const resolvePrompt = () => "agent prompt";
        export const appendScreenContextSuffix = (prompt) => prompt;
        export const getCleanupInstructions = () => "";
      `,
      "/dictationAgentInference": `
        export const resolveDictationAgentInference = () => ({
          reachable: false,
          model: "",
          displayProvider: "none",
          config: {},
        });
        export const resolveDictationAgentVisionInference = () => ({
          active: false,
          model: "",
          config: {},
        });
      `,
    },
  });
  const originalNavigator = globalThis.navigator;
  t.after(() => {
    delete globalThis.__streamingLeakCleanupFailureCalls;
    Object.defineProperty(globalThis, "navigator", {
      value: originalNavigator,
      configurable: true,
    });
  });
  Object.defineProperty(globalThis, "navigator", {
    value: { ...originalNavigator, onLine: true },
    configurable: true,
  });
  Object.defineProperty(globalThis, "localStorage", {
    value: window.localStorage,
    writable: true,
    configurable: true,
  });
  return { AudioManager, window };
}

function createStreamingLeakManager(AudioManager) {
  const completions = [];
  const manager = Object.assign(Object.create(AudioManager.prototype), {
    isRecording: true,
    isProcessing: false,
    isStreaming: true,
    streamingStartInProgress: false,
    _streamingStartSettlementWaiters: [],
    stopRequestedDuringStreamingStart: false,
    // 5s in the past so durationSeconds > 2 and the no-speech fallback runs.
    recordingStartTime: Date.now() - 5000,
    _streamingStopPromise: null,
    _streamingStopMode: null,
    _processingCancellationGeneration: 0,
    _streamingCancellationGeneration: 0,
    _streamingSessionGeneration: 1,
    _activeStreamingSessionId: 1,
    _streamingMicSwapPromise: null,
    streamingFinalText: "",
    streamingPartialText: "",
    streamingCleanupFns: [],
    streamingProcessor: null,
    streamingSource: null,
    streamingAnalyser: null,
    streamingAudioContext: null,
    streamingStream: null,
    streamingFallbackRecorder: null,
    streamingFallbackChunks: [],
    _streamingFallbackSegments: [],
    pendingAssistantConversation: null,
    pendingSelectionEdit: null,
    voiceAgentRequested: false,
    micRecovery: { stop() {} },
    finishStreamingFallbackSegment: async () => null,
    mergeRecordedSegments: async () => ({
      size: 2048,
      type: "audio/webm",
      arrayBuffer: async () => new ArrayBuffer(8),
    }),
    getLargestRecordedSegment: () => null,
    awaitStreamingTextSettled: async () => {},
    getStreamingProvider: () => ({
      awaitsFinalTranscript: true,
      finalize() {},
      async stop() {
        return { success: true };
      },
    }),
    getStreamingProviderName: () => "mistral-realtime",
    shouldUseStreaming: () => false,
    isRecordingAllowedByPolicy: () => true,
    // Real processWithOpenAIAPI runs; these would otherwise need more
    // settings/state than this scenario cares about.
    getAPIKey: async () => "mk-mistral",
    isDictionaryEcho: () => false,
    getWhisperPrompt: () => null,
    finalizeChineseScript: async (text) => text,
    onStateChange: () => {},
    onTranscriptionComplete: (result) => completions.push(result),
  });
  return { manager, completions };
}

test("a failed batch after an empty stream stays quiet but logs failure", async (t) => {
  const { AudioManager, window } = await loadCancelGuardManagerClass(t);
  const { manager, completions } = createStreamingLeakManager(AudioManager);
  manager.startTiming = { recordingId: crypto.randomUUID() };
  const fallback = t.mock.fn(async () => {
    throw new Error("private");
  });
  manager.processWithOpenAIAPI = fallback;
  const logs = [];
  window.electronAPI.logDictationTiming = (entry) => logs.push(entry);
  await manager.stopStreamingRecording();
  assert.equal(fallback.mock.callCount(), 1);
  assert.deepEqual(completions, [{ success: true, text: "" }]);
  assert.deepEqual(
    logs.map((row) => row.delivery),
    ["failed"]
  );
});

for (const source of ["parakeet", "mistral"]) {
  test(`a missing Voxtral final keeps its label until batch selects ${source}`, async (t) => {
    const { AudioManager, window } = await loadCancelGuardManagerClass(t);
    const { manager } = createStreamingLeakManager(AudioManager);
    const events = [];
    manager.onSpeechProvider = (provider) => events.push(provider);
    manager.getStreamingProvider = () => ({
      finalizeAcknowledged: true,
      failsOverToBatch: true,
      finalize: async () => ({ success: false }),
      stop: async () => ({ success: true }),
    });
    let report;
    window.electronAPI.onBatchDictationProvider = (callback) => {
      report = callback;
    };
    window.electronAPI.proxyMistralTranscription = async ({ requestId, preferLocal }) => {
      events.push(preferLocal ? "prefer local" : "cloud");
      report(requestId, source);
      return { text: "full recording", source };
    };
    manager.isReasoningAvailable = async () => false;

    await manager.stopStreamingRecording();
    assert.deepEqual(events, ["prefer local", source]);
  });
}

test("a failed live stream skips finalize and uses the full recording even if late text arrives", async (t) => {
  const { AudioManager } = await loadCancelGuardManagerClass(t);
  const { manager, completions } = createStreamingLeakManager(AudioManager);
  manager._streamingFailoverReason = "session_unavailable";
  const stt = { text: "raw", provider: "parakeet", model: "parakeet@revision", latencyMs: 30 };
  const finalize = t.mock.fn(async () => ({ success: true, text: "early fragment" }));
  manager.getStreamingProvider = () => ({
    finalizeAcknowledged: true,
    failsOverToBatch: true,
    finalize,
    async stop() {
      manager.streamingFinalText = "late fragment";
      return { text: "disconnect fragment" };
    },
  });
  manager.processWithOpenAIAPI = async (_audio, options) => {
    assert.equal(options.preferLocal, true);
    return { text: "full recording", source: "parakeet", stt };
  };

  await manager.stopStreamingRecording();
  assert.equal(finalize.mock.callCount(), 0);
  assert.equal(completions[0].text, "full recording");
  assert.deepEqual(completions[0].stt, stt);
});

test("a confirmed empty live final is saved for review and still signals no speech", async (t) => {
  const { AudioManager } = await loadCancelGuardManagerClass(t);
  const { manager, completions } = createStreamingLeakManager(AudioManager);
  manager.getStreamingProvider = () => ({
    finalizeAcknowledged: true,
    finalize: async () => ({ success: true, text: "" }),
    stop: async () => ({ success: true, model: "live-model" }),
  });
  const save = t.mock.fn();
  manager.saveFailedTranscription = save;
  await manager.stopStreamingRecording();
  assert.equal(save.mock.callCount(), 1);
  const [, code, metadata] = save.mock.calls[0].arguments;
  assert.equal(code, "NO_SPEECH_DETECTED");
  assert.equal(metadata.stt.text, "");
  assert.equal(metadata.stt.model, "live-model");
  assert.equal(metadata.stt.provider, "mistral-realtime");
  assert.deepEqual(completions, [{ success: true, text: "" }]);
});

test("a partial saved segment cannot be compared with the full live transcript", async (t) => {
  const { AudioManager } = await loadCancelGuardManagerClass(t);
  const { manager, completions } = createStreamingLeakManager(AudioManager);
  manager.streamingFinalText = "first and second segment";
  manager.mergeRecordedSegments = async () => {
    throw new Error("merge failed");
  };
  const partial = new Blob(["first segment"]);
  manager.getLargestRecordedSegment = () => partial;
  await manager.stopStreamingRecording();
  assert.equal(manager.lastAudioBlob, partial);
  assert.equal(completions[0].rawText, "first and second segment");
  assert.equal(completions[0].stt, undefined, "the partial recording has no live baseline");
});

test("a cancelled batch pipeline cannot clear newer streaming finalization", async (t) => {
  const { AudioManager } = await loadCancelGuardManagerClass(t);
  const { manager } = createStreamingLeakManager(AudioManager);
  const oldTranscription = deferred();
  manager.isRecording = false;
  manager.isProcessing = true;
  manager.isStreaming = false;
  manager._localSpeechGateState = null;
  manager.processWithOpenAIAPI = () => oldTranscription.promise;

  const oldRun = manager.processAudio(new Blob(["old"], { type: "audio/webm" }));
  assert.equal(manager.cancelProcessing(), true);

  manager.isRecording = true;
  manager.isStreaming = true;
  manager.streamingFinalText = "new streaming result";
  manager.recordingStartTime = Date.now() - 1000;
  globalThis.__streamingLeakCleanupFailureCalls = [];
  const streamingStop = manager.stopStreamingRecording();
  assert.equal(manager.isProcessing, true);

  oldTranscription.resolve({ success: true, text: "old", source: "mistral", timings: {} });
  await oldRun;
  const remainedBusy = manager.isProcessing;
  await streamingStop;

  assert.equal(
    remainedBusy,
    true,
    "the old batch owner must not clear a newer streaming finalization"
  );
});

test("a cancelled batch pipeline does not swallow a real cleanup failure in a later streaming fallback", async (t) => {
  const { AudioManager, window } = await loadCancelGuardManagerClass(t);
  const { manager, completions } = createStreamingLeakManager(AudioManager);
  globalThis.__streamingLeakCleanupFailureCalls = [];
  window.electronAPI.proxyMistralTranscription = async () => ({ text: "the raw transcript" });
  manager.isReasoningAvailable = async () => true;
  manager.processWithReasoningModel = async () => {
    throw Object.assign(new Error("genuine reasoning failure"), { code: "SERVER_ERROR" });
  };

  // Simulate an earlier batch cancellation. The new streaming session does
  // not capture that batch pipeline's old generation.
  manager._processingCancellationGeneration = 1;

  assert.equal(await manager.stopStreamingRecording(), true);

  assert.equal(completions.length, 1);
  assert.equal(completions[0].text, "the raw transcript");
  assert.equal(
    completions[0].cleanupFailure?.message,
    "genuine reasoning failure",
    "a genuine reasoning failure in the streaming fallback must survive until paste"
  );
  assert.deepEqual(
    globalThis.__streamingLeakCleanupFailureCalls,
    [],
    "cleanup failure must not be surfaced before the raw dictation is pasted"
  );
});

// A cancelled voice-agent command whose reasoning also fails must not pop an
// "Agent Unavailable" toast via onError({ code: "AGENT_REASONING_FAILED" }): the
// useAudioRecording cancel guard only filters TRANSCRIPTION_CANCELLED and
// REASON_CANCELLED, so that toast would reach the user.
test("a cancelled voice-agent command's reasoning failure notifies nothing", async (t) => {
  const { AudioManager, window } = await loadCancelGuardManagerClass(t);
  const errors = [];
  const manager = Object.assign(Object.create(AudioManager.prototype), {
    voiceAgentRequested: true,
    getAPIKey: async () => "mk-mistral",
    isDictionaryEcho: () => false,
    getWhisperPrompt: () => null,
    finalizeChineseScript: async (text) => text,
    processAgentCommand: async () => {
      throw new Error("agent boom");
    },
    onError: (error) => errors.push(error),
  });
  let cancelled = false;
  window.electronAPI.proxyMistralTranscription = async () => {
    cancelled = true;
    return { text: "the raw transcript" };
  };

  const result = await manager.processWithOpenAIAPI(
    {
      size: 1024,
      type: "audio/webm",
      arrayBuffer: async () => new ArrayBuffer(8),
    },
    {},
    () => cancelled
  );

  assert.equal(result.text, "the raw transcript", "the raw transcript is still returned");
  assert.deepEqual(
    errors,
    [],
    "a cancelled agent command must notify nothing, not even Agent Unavailable"
  );
});
