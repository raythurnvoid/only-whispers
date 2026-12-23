const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

const tick = () => new Promise((resolve) => setImmediate(resolve));
const localResult = { text: "raw words", source: "parakeet", model: "model", modelRevision: "rev" };
const header = new Blob(["opening ".repeat(60)]);
const stream = { getTracks: () => [] };

function installMediaRecorder(t) {
  const previous = globalThis.MediaRecorder;
  globalThis.MediaRecorder = class {
    start() {}
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.MediaRecorder;
    else globalThis.MediaRecorder = previous;
  });
}

async function setup(t, gpuReady = true) {
  const { window, createManager } = await loadAudioManager(t, {
    cachePrefix: "only-whispers-live-local-test-",
    settingsKey: "__liveLocalSettings",
    settings: { customDictionary: [] },
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const writes = [],
    batches = [],
    cancels = [],
    results = [];
  const api = Object.assign(window.electronAPI, {
    warmLocalModel: async () => ({ gpuReady }),
    writeLocalRecordingChunk: async (id, bytes) => {
      writes.push([id, new TextDecoder().decode(bytes)]);
      return true;
    },
    finishLocalRecording: async () => localResult,
    cancelLocalRecording: async (id) => {
      cancels.push(id);
    },
    proxyMistralTranscription: async (payload) => {
      batches.push(new TextDecoder().decode(payload.audioBuffer));
      return { ...localResult, text: "batch words" };
    },
  });
  const manager = createManager({
    isRecording: true,
    recordingStartTime: now,
    _batchSegments: [],
    micRecovery: { stop() {} },
    cleanupPreview() {},
    getEffectiveSttLanguage: () => "en",
    getWhisperPrompt: () => "",
    processTranscription: async (text) => "cleaned " + text,
    isReasoningAvailable: async () => true,
    onTranscriptionComplete: (result) => results.push(result),
  });
  const recorder = manager.createBatchRecorder(stream, {
    recorder: { mimeType: "audio/webm;codecs=opus" },
    chunks: [header],
  });
  manager.warmLocalRecording();
  await tick();
  return {
    manager,
    api,
    writes,
    batches,
    cancels,
    results,
    recorder,
    advance: (ms) => {
      now += ms;
    },
    add: (text) => recorder.ondataavailable({ data: new Blob([text]) }),
  };
}

test("a long local recording uses the same pre-roll and chunks for recognition and history", async (t) => {
  const { manager, api, recorder, advance, add, writes, batches, results } = await setup(t);
  assert.equal(writes.length, 1, "FFmpeg starts with the recording");
  assert.equal(writes[0][0], 1);
  add("early");
  add("middle");
  await tick();
  assert.equal(writes.length, 3, "each chunk goes out while the user speaks");
  advance(-1000); // The clock can move back while the microphone is still open.
  add("last");
  let finished;
  let release;
  api.finishLocalRecording = async (id, stopEpochMs) => {
    release = stopEpochMs;
    finished = id;
    return localResult;
  };
  manager.stopRequestedAt = performance.now() - 150;
  const expectedRelease = Math.round(performance.timeOrigin + manager.stopRequestedAt);
  await recorder.onstop();
  assert.equal(release, expectedRelease);
  const expected = (await header.text()) + "earlymiddlelast";
  assert.equal(writes.map(([, text]) => text).join(""), expected);
  assert.ok(writes.every(([id]) => id === finished));
  assert.equal(await manager.lastAudioBlob.text(), expected);
  assert.deepEqual(batches, []);
  assert.equal(results[0].rawText, "raw words");
  assert.equal(results[0].text, "cleaned raw words");
  assert.equal(results[0].stt.model, "model@rev");
});

test("late GPU readiness opens one stream before 3 s, with the original capture start", async (t) => {
  const { manager, api, writes, add, recorder } = await setup(t);
  manager.cancelLiveLocalRecording();
  manager._localLive = {};
  manager._lunaMayClean = () => true;
  const start = Promise.withResolvers();
  api.warmLocalModel = async (details) =>
    details === "waitForGpu" ? start.promise : { starting: true };
  manager.warmLocalRecording();
  add("first");
  await tick();
  assert.equal(writes.length, 1, "wait for the GPU");
  start.resolve(true);
  await tick();
  assert.equal(writes.length, 2, "GPU starts the stream early");
  const id = manager.liveLocalRecording.draftId;
  assert.equal(id, writes[1][0]);
  add("second");
  manager._localLive = null;
  await recorder.onstop();
  const expected = (await header.text()) + "firstsecond";
  assert.equal(
    writes
      .filter(([key]) => key === id)
      .map((r) => r[1])
      .join(""),
    expected,
    "each chunk sent once"
  );
  assert.equal(await manager.lastAudioBlob.text(), expected, "saved bytes unchanged");
  installMediaRecorder(t);
  manager.createBatchRecorder(stream, { recorder: {}, chunks: [], captureStart: 123 });
  assert.equal(manager._captureStart, 123, "adopt pre-roll clock");
  manager.createBatchRecorder(stream, null);
  assert.notEqual(manager._captureStart, 123, "discard old pre-roll clock");
});

test("a draft uses one id above 16 MiB and a slow write keeps its place", async (t) => {
  const { manager, api, writes, add } = await setup(t);
  manager.cancelLiveLocalRecording();
  const first = Promise.withResolvers();
  const ids = new Set();
  let bytes = 0;
  api.writeLocalRecordingChunk = async (id, data) => {
    ids.add(id);
    bytes += data.byteLength;
    await first.promise;
    return true;
  };
  manager.warmLocalRecording();
  await tick();
  const local = manager.liveLocalRecording;
  local.enableDrafts();
  const id = local.draftId;
  add("second");
  await tick();
  assert.equal(bytes, header.size, "one pending write");
  first.resolve();
  const chunk = new Uint8Array(256 * 1024);
  for (let i = 0; i < 65; i++) {
    add(chunk);
    while (bytes < header.size + 6 + (i + 1) * chunk.length) await tick();
  }
  assert.equal(local.draftId, id);
  assert.deepEqual([...ids], [id], "all chunks use the draft id");
  assert.equal(bytes, header.size + 6 + 65 * chunk.length);
  assert.equal(writes.length, 1, "only the first recording used the old writer");
  local.cancel();
  assert.equal(local.draftId, null);
});

test("short CPU recordings go straight to the saved file", async (t) => {
  const { recorder, add, writes, batches } = await setup(t, false);
  add("short");
  await tick();
  assert.equal(writes.length, 0, "no live worker to wait for on CPU");
  await recorder.onstop();
  assert.deepEqual(batches, [(await header.text()) + "short"]);
});

test("a stalled CPU write keeps the old four second limit", async (t) => {
  const { api, recorder, advance, add, batches, cancels } = await setup(t, false);
  const blocked = Promise.withResolvers();
  api.writeLocalRecordingChunk = () => blocked.promise;
  advance(24000);
  add("a");
  await tick();
  for (let i = 0; i < 16; i++) {
    advance(250);
    add("b");
  }
  assert.equal(cancels.length, 1, "cancel after 16 pending CPU writes");
  await recorder.onstop();
  blocked.resolve(true);
  assert.equal(batches.length, 1);
});

test("a long CPU recording still starts at 24 seconds", async (t) => {
  const { add, advance, writes } = await setup(t, false);
  advance(24000);
  add("more");
  await tick();
  assert.deepEqual(
    writes.map(([, text]) => text),
    [(await header.text()) + "more"]
  );
});

test("only fresh Kiita audio wakes the card, until release or cancel", async (t) => {
  const { manager, api, add } = await setup(t);
  api.wakeLocalSpeech = t.mock.fn();
  add("parakeet");
  manager.cancelLiveLocalRecording();
  api.warmLocalModel = async () => ({ provider: "kiita", gpuReady: true });
  manager.warmLocalRecording();
  await tick();
  add("speaking");
  assert.equal(api.wakeLocalSpeech.mock.callCount(), 1, "fresh Kiita audio wakes the card");
  manager.stopRequestedAt = performance.now();
  add("last");
  manager.stopRequestedAt = null;
  manager.cancelLiveLocalRecording();
  add("late");
  assert.equal(api.wakeLocalSpeech.mock.callCount(), 1);
});

test("Kiita stops waking before the first Luna draft and stays quiet for long recordings", async (t) => {
  const { manager, api, add } = await setup(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  api.warmLocalModel = async () => ({ provider: "kiita", gpuReady: true });
  api.wakeLocalSpeech = t.mock.fn();
  for (const [route, start] of [
    ["luna", 3000],
    [null, 10000],
  ]) {
    manager.cancelLiveLocalRecording();
    manager.cleanupMode = "local-and-luna";
    manager.cleanupRoute = route;
    manager._localLive = { startedAt: now };
    manager.warmLocalRecording();
    await tick();
    assert.ok(manager.liveLocalRecording.draftId);
    api.wakeLocalSpeech.mock.resetCalls();
    now += start - 1500;
    add("early");
    assert.equal(api.wakeLocalSpeech.mock.callCount(), 1);
    now += 1250;
    add("about to draft");
    assert.equal(api.wakeLocalSpeech.mock.callCount(), 1, "no wake just before a Luna draft");
    now += 600000;
    add("still recording");
    assert.equal(api.wakeLocalSpeech.mock.callCount(), 1);
    await tick();
  }
});

test("a short recording is written live, also when signed out", async (t) => {
  const { manager, recorder, add, writes, batches, results } = await setup(t);
  manager._lunaMayClean = () => false;
  add("short");
  await recorder.onstop();
  assert.equal(writes.map(([, text]) => text).join(""), (await header.text()) + "short");
  assert.deepEqual(batches, []);
  assert.equal(results[0].rawText, "raw words");
});

test("a worker that starts slowly on a busy PC keeps the live recording", async (t) => {
  const { api, recorder, add, writes, batches, results, cancels } = await setup(t);
  const slow = Promise.withResolvers();
  const write = api.writeLocalRecordingChunk;
  api.writeLocalRecordingChunk = async (...args) => {
    await slow.promise;
    return write(...args);
  };
  for (let i = 0; i < 100; i++) add("x"); // 25 s of chunks
  await tick();
  slow.resolve();
  await recorder.onstop();
  assert.deepEqual(cancels, []);
  assert.deepEqual(batches, []);
  assert.equal(writes.length, 101);
  assert.equal(results[0].rawText, "raw words");
});

test("a refused live writer uses the complete saved audio", async (t) => {
  const { api, recorder, advance, add, batches, results, cancels } = await setup(t);
  advance(24000);
  api.writeLocalRecordingChunk = async () => false;
  add("later");
  await recorder.onstop();
  assert.equal(cancels.length, 1);
  assert.deepEqual(batches, [(await header.text()) + "later"]);
  assert.equal(results[0].rawText, "batch words");
});

test("live speech and its batch fallback share the release ID even when a new capture starts", async (t) => {
  const { manager, api, recorder, advance, add, results } = await setup(t);
  const recordingId = crypto.randomUUID();
  manager.cancelLiveLocalRecording();
  manager.startTiming = { recordingId };
  manager.warmLocalRecording();
  await tick();
  const ids = [];
  api.writeLocalRecordingChunk = async (_id, _bytes, early, id) => {
    assert.equal(early, true, "a lost GPU must fall back to the file");
    ids.push(id);
    return false;
  };
  api.proxyMistralTranscription = async (payload) => {
    ids.push(payload.recordingId);
    manager.startTiming = { recordingId: crypto.randomUUID() };
    return localResult;
  };
  delete manager.processTranscription;
  manager.finalizeChineseScript = async (text) => text;
  const outcomes = [];
  api.logCleanupOutcome = (entry) => outcomes.push(entry);
  advance(24000);
  add("end");
  manager.stopRequestedAt = performance.now() - 12;
  await recorder.onstop();
  assert.deepEqual(ids, [recordingId, recordingId], "live and batch use one recording ID");
  assert.equal(outcomes[0].recordingId, recordingId);
  assert.equal(outcomes[0].route, "skip");
  assert.equal(outcomes[0].rawMs, results[0].stt.latencyMs);
  assert.equal(results[0].timing.recordingId, recordingId);
});

test("a cancelled finish cannot deliver text or start another transcription", async (t) => {
  const { manager, api, recorder, advance, add, batches, results, cancels } = await setup(t);
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  api.finishLocalRecording = (id) => {
    started.resolve(id);
    return delayed.promise;
  };
  advance(24000);
  add("last");
  const stopped = recorder.onstop();
  const id = await started.promise;
  manager.cancelProcessing();
  await stopped;
  delayed.resolve(localResult);
  await tick();
  assert.deepEqual(cancels, [id]);
  assert.deepEqual(results, []);
  assert.deepEqual(batches, []);
});

test("the recording silence gate discards live work before cleanup or paste", async (t) => {
  const { manager, api, recorder, advance, add, writes, batches, cancels, results } =
    await setup(t);
  let finishes = 0;
  api.finishLocalRecording = async () => {
    finishes++;
    return localResult;
  };
  advance(24000);
  add("silence");
  await tick();
  manager._localSpeechGateState = { windowCount: 20, peakRms: 0 };
  await recorder.onstop();
  assert.deepEqual(cancels, [writes[0][0]]);
  assert.equal(finishes, 0);
  assert.deepEqual(batches, []);
  assert.deepEqual(results, [{ success: true, text: "" }]);
});

test("switching microphones drops the live session and transcribes the merged file", async (t) => {
  const { manager, api, recorder, advance, add, writes, batches, cancels } = await setup(t);
  installMediaRecorder(t);
  api.mergeAudioSegments = async (parts) => ({
    success: true,
    buffer: await new Blob(parts.map((part) => part.buffer)).arrayBuffer(),
    mimeType: "audio/webm",
  });
  advance(24000);
  add("old mic");
  await tick();
  manager.micRecovery.started = true;
  manager.micRecovery.recover = async () => {};
  await recorder.onstop();
  await manager.replaceBatchMic(stream);
  const next = "new mic ".repeat(60);
  manager.mediaRecorder.ondataavailable({ data: new Blob([next]) });
  manager.micRecovery.started = false;
  await manager.mediaRecorder.onstop();
  assert.deepEqual(cancels, [writes[0][0]]);
  assert.deepEqual(batches, [(await header.text()) + "old mic" + next]);
  assert.equal(writes.length, 2, "nothing from the new microphone");
});

test("a late Voxtral failure feeds Kiita both parts and wakes it only after the switch", async (t) => {
  const { manager, api, advance, writes, batches, results } = await setup(t);
  api.warmLocalModel = async () => ({ provider: "kiita", gpuReady: true });
  api.wakeLocalSpeech = t.mock.fn();
  manager.cancelLiveLocalRecording();
  writes.length = 0;
  installMediaRecorder(t);
  Object.assign(manager, {
    isStreaming: true,
    streamingCleanupFns: [],
    _streamingFallbackSegments: [],
    getStreamingProvider: () => ({
      finalizeAcknowledged: true,
      failsOverToBatch: true,
      stop: async () => ({ text: "partial" }),
    }),
  });
  const recorder = manager.startStreamingFallbackRecorder(stream);
  recorder.ondataavailable({ data: header });
  advance(35000);
  recorder.ondataavailable({ data: new Blob(["before"]) });
  assert.equal(api.wakeLocalSpeech.mock.callCount(), 0);
  assert.deepEqual(writes, []);
  manager._streamingFailoverReason = "stream_no_final";
  manager.warmLocalRecording();
  await tick();
  recorder.ondataavailable({ data: new Blob(["after"]) });
  assert.equal(api.wakeLocalSpeech.mock.callCount(), 1, "fresh fallback audio wakes Kiita");
  await manager.stopStreamingRecording();
  assert.equal(writes.map(([, text]) => text).join(""), (await header.text()) + "beforeafter");
  assert.deepEqual(batches, []);
  assert.equal(results[0].rawText, "raw words");
});

test("a stalled write has bounded backlog and falls back without waiting for the writer", async (t) => {
  const { manager, api, recorder, advance, add, batches, cancels, results } = await setup(t);
  const started = Promise.withResolvers(),
    blocked = Promise.withResolvers();
  api.writeLocalRecordingChunk = (id) => {
    started.resolve(id);
    return blocked.promise;
  };
  advance(24000);
  add("a");
  const id = await started.promise;
  for (let i = 0; i < 130; i++) add("b");
  await recorder.onstop();
  blocked.resolve(true);
  assert.deepEqual(cancels, [id]);
  assert.deepEqual(batches, [await manager.lastAudioBlob.text()]);
  assert.equal(results[0].rawText, "batch words");
});

test("release finishes the original recorder, even if its merge settles after the pointer changes", async (t) => {
  const { manager, recorder, advance, add, batches, results } = await setup(t);
  const merging = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  manager.mergeRecordedSegments = async ([segment]) => {
    merging.resolve();
    await unblock.promise;
    return segment;
  };
  advance(24000);
  add("last");
  const stopped = recorder.onstop();
  await merging.promise;
  const newer = {
    finish: () => assert.fail("next session must not be finalized"),
    cancel: () => assert.fail("next session must not be cancelled"),
  };
  manager.liveLocalRecording = newer;
  unblock.resolve();
  await stopped;
  assert.deepEqual(batches, []);
  assert.equal(results[0].rawText, "raw words");
  assert.equal(manager.liveLocalRecording, newer);
});

test("a stuck finish on a long dictation falls back within 15 seconds of release", async (t) => {
  const { api, recorder, advance, add, batches, cancels } = await setup(t);
  const started = Promise.withResolvers();
  api.finishLocalRecording = (id) => {
    started.resolve(id);
    return new Promise(() => {});
  };
  advance(20 * 60 * 1000);
  add("last");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stopped = recorder.onstop();
  const id = await started.promise;
  t.mock.timers.tick(15000);
  await stopped;
  assert.deepEqual(cancels, [id]);
  assert.deepEqual(batches, [(await header.text()) + "last"]);
});

test("a real empty local result is handled as no speech", async (t) => {
  const { manager, api, recorder, advance, add, batches, results } = await setup(t);
  api.finishLocalRecording = async () => ({ ...localResult, text: "" });
  let failed,
    noAudio = false;
  manager.saveFailedTranscription = (_message, code, { stt }) => {
    failed = { code, stt };
  };
  manager.onNoAudio = () => {
    noAudio = true;
  };
  advance(24000);
  add("noise");
  await recorder.onstop();
  assert.equal(failed.code, "NO_SPEECH_DETECTED");
  assert.equal(failed.stt.text, "");
  assert.equal(noAudio, true);
  assert.deepEqual(batches, []);
  assert.deepEqual(results, []);
});

test("audio without a text fails once and is kept for Retry", async (t) => {
  const { manager, api, recorder, advance, add, batches, results } = await setup(t);
  api.finishLocalRecording = async () => ({ error: "No text.", code: "NO_TRANSCRIPT" });
  const kept = [];
  manager.saveFailedTranscription = (message) => kept.push(message);
  advance(24000);
  add("loop");
  await recorder.onstop();
  assert.deepEqual(batches, [], "the saved file is not decoded again");
  assert.deepEqual(kept, ["No text."]);
  assert.deepEqual(results, []);
});

test("a restarted recorder has a fresh ID and ignores the cancelled recorder's late chunk", async (t) => {
  const { manager, advance, add, writes, batches, cancels } = await setup(t);
  advance(24000);
  add("first");
  await tick();
  manager.resetDiscardedBatchRecordingState();
  manager.isRecording = true;
  manager.recordingStartTime = Date.now();
  const next = manager.createBatchRecorder(stream, {
    recorder: { mimeType: "audio/webm" },
    chunks: [header],
  });
  manager.warmLocalRecording();
  await tick();
  advance(24000);
  add("discarded late frame");
  next.ondataavailable({ data: new Blob(["second"]) });
  await next.onstop();
  const opening = await header.text();
  assert.deepEqual(writes, [
    [1, opening],
    [1, "first"],
    [2, opening],
    [2, "second"],
  ]);
  assert.deepEqual(cancels, [1]);
  assert.deepEqual(batches, []);
});
