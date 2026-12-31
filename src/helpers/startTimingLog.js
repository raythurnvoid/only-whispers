const fs = require("node:fs/promises");
const path = require("node:path");

const MAX_BYTES = 256 * 1024;
let pending = Promise.resolve();

// Never persist arbitrary renderer text, even when a new field is added to the debug log.
const fields = `
  startEpochMs streaming startRequestMs hotkeyMs pillShownMs prepareReceivedMs listeningPaintMs prepareMs
  micRequestMs lookupDoneMs getUserMediaCallMs getUserMediaReturnMs trackReadyMs micOpenMs
  micWarm micWaitMs firstFrameMs firstChunkMs stopMs targetCaptureStartMs targetCaptureMs
  awaitedTargetCapture cleanupModeStartMs cleanupModeReadyMs awaitedCleanupMode
  cueCalledMs cueStateBefore cueResumeMs cueRunningMs cueScheduledMs cueOutputLatencyMs
  levelCtxState levelCtxRunningMs firstLevelMs waveformSignalMs outputDevice micReadyMs totalMs usedPreparedCapture
  preparedAgeMs constraintsMs getUserMediaMs pipelineMs wsConnectMs usedWarmConnection
`
  .trim()
  .split(/\s+/);

// What reached the cleanup model, one line per dictation: statuses and sizes,
// never the field text or the transcript.
const outcomeFields = `
  atEpochMs fieldContext position beforeChars selectedChars afterChars route cleanup
  localFallback lunaFallback backstop cleanupFailed cleanupCancelled cancelledWaitMs
  rawMs localModel localState localMs localPosition localFieldSent localNgram lunaMs early prefilled lunaRequestMs lunaSentEpochMs httpFallback
  lunaFirstEventMs lunaFirstTokenMs lunaLastTokenMs httpHeadersMs httpFirstTokenMs httpMs
`
  .trim()
  .split(/\s+/);
const statuses = {
  serviceDevice: ["cuda", "vulkan", "cpu"],
  speechRevision: ["3be067a8413ead612bc246ef5630f56d5fb7eeb8"],
  speechModel: ["kiita-nano-v1.7.0-r2-strict-q5_k_m"],
  phase: ["start", "paste"],
  firstLetter: ["lowered", "kept", "undecided"],
  letterReason: [
    "no_field",
    "no_context",
    "not_ready",
    "other_language",
    "no_capital",
    "not_continuation",
    "needs_capital",
    "continuation",
    "lowercase_selection",
  ],
  caretCheck: [
    "range_count",
    "collapsed",
    "enclosing",
    "walker",
    "same_element",
    "parent",
    "inside_field",
    "clone",
    "document_end",
    "move_document",
    "inside_document",
    "move_caret",
    "previous_compare",
    "align_end",
    "align_start",
  ],
  step: [
    "binary",
    "target",
    "probe",
    "properties",
    "missing_header",
    "context",
    "focus_changed",
    "read",
    "pattern",
    "document",
    "selection",
    "bounds",
    "end_caret",
    "before",
    "after",
    "text",
    "value",
  ],
  reason: [
    "no_element",
    "editable",
    "unknown",
    "not_editable",
    "unavailable",
    "timeout",
    "spawn",
    "exit",
    "malformed",
    "no_target",
    "terminal",
    "focus_changed",
    "missing_header",
  ],
  fieldContext: [
    "ok",
    "off",
    "pending",
    "late",
    "terminal",
    "not_editable",
    "changed",
    "unknown",
    "not_ready",
    "other_language",
  ],
  position: ["empty", "line_start", "sentence_start", "mid_sentence"],
  route: ["skip", "cleanup", "agent"],
  cleanup: ["none", "local", "luna"],
  backstop: ["copied_field", "dropped_text", "different_text", "address_lost"],
  early: ["none", "hit", "miss", "failed"],
  delivery: [
    "paste",
    "selection",
    "clipboard",
    "none",
    "assistant",
    "plugin",
    "failed",
    "cancelled",
    "empty",
  ],
  speech: ["live", "batch"],
  status: ["completed", "failed", "cancelled"],
  retryReason: ["cyrillic", "greek", "short"],
  retryResult: ["accepted", "rejected", "failed"],
  cpuState: ["cold", "warm", "unknown"],
  gpuState: ["cold", "warm", "unknown"],
  localModel: ["gemma", "qwen"],
  localState: ["warm", "unavailable", "unknown"],
  localPosition: ["mid_sentence", "new_sentence"],
};

const speechFields = `
  speech speechModel speechRevision status queuedEpochMs queueMs gpuState gpuMs gpuCalls gpuStartEpochMs lastGpuStartEpochMs lastGpuMs
  lastAudioMs ffmpegWaited ffmpegClosedMs sentToKiitaMs serviceDevice
  gpuFailed draftMs draftCalls cpuState cpuLoadMs cpuLoadEndEpochMs cpuStartEpochMs cpuMs cpuCalls
  retryReason retryCount retryResult v2Ms
`
  .trim()
  .split(/\s+/);
const deliveryFields = `
  delivery rawMs pasteMs focusCheckMs focusWindowMs focusFieldMs pasteHelperMs pasteRestMs clipboardMs pasted clipboardWritten stopEpochMs stopToDeliveryMs
`
  .trim()
  .split(/\s+/);

function recording(entry) {
  const id = entry?.recordingId;
  return typeof id === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
    ? { recordingId: id }
    : {};
}

function select(entry, keys) {
  const data = recording(entry);
  for (const key of keys) {
    const value = entry?.[key];
    if (
      value === null ||
      (statuses[key]
        ? statuses[key].includes(value)
        : typeof value === "boolean" || Number.isFinite(value))
    )
      data[key] = value;
  }
  return data;
}

function writeStartTiming(userData, entry) {
  const data = recording(entry);
  for (const key of fields) {
    const value = entry?.[key];
    if (value === null || typeof value === "boolean" || Number.isFinite(value)) data[key] = value;
    if (
      typeof value === "string" &&
      ["cueStateBefore", "levelCtxState", "outputDevice"].includes(key)
    )
      data[key] = value.slice(0, 256);
  }
  return append(path.join(userData, "logs", "start-timing.jsonl"), data);
}

function writeCleanupOutcome(userData, entry) {
  return append(path.join(userData, "logs", "cleanup-outcome.jsonl"), select(entry, outcomeFields));
}

// Only the main process supplies the version and the target executable.
function writeFieldRead(userData, entry) {
  const data = select(entry, [
    "phase",
    "focusWindowMs",
    "focusFieldMs",
    "firstLetter",
    "letterReason",
    "caretCheck",
    "hresult",
    "actual",
    "expected",
    "atEpochMs",
    "ms",
    "fieldContext",
    "position",
    "step",
    "reason",
    "rangeCount",
    "usedCaret",
    "startCompare",
    "endCompare",
    "beforeChars",
    "selectedChars",
    "afterChars",
  ]);
  data.appVersion = entry.appVersion;
  if (entry.processName) data.processName = path.basename(entry.processName);
  return append(path.join(userData, "logs", "field-context.jsonl"), data);
}

async function writeDictationTiming(userData, entry) {
  const data = select(entry, entry?.speech ? speechFields : deliveryFields);
  if (!data.recordingId || (!data.speech && !data.delivery)) return;
  if (data.speech && Array.isArray(entry.retryWindows)) {
    data.retryWindows = entry.retryWindows
      .filter(
        (w) =>
          Number.isInteger(w?.index) &&
          Number.isFinite(w.startMs) &&
          Number.isFinite(w.endMs) &&
          ["v2", "cpu"].includes(w.model) &&
          statuses.retryResult.includes(w.result)
      )
      .map(({ index, startMs, endMs, model, result }) => ({
        index,
        startMs,
        endMs,
        model,
        result,
      }));
  }
  return append(path.join(userData, "logs", "dictation-timing.jsonl"), {
    atEpochMs: Date.now(),
    ...data,
  });
}

// Every value comes from phoneReceiver.js: no sound, text, key, ID, name or address.
function writePhoneLog(userData, entry) {
  return append(path.join(userData, "logs", "phone-dictation.jsonl"), {
    atEpochMs: Date.now(),
    ...entry,
  });
}

function append(file, data) {
  const line = JSON.stringify(data) + "\n";
  // Serialize the size check and write, even if a late cue finishes during the next stop.
  pending = pending
    .catch(() => {})
    .then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const stat = await fs.stat(file).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (stat && stat.size + Buffer.byteLength(line) > MAX_BYTES) {
        // Keep the newest half, starting at a complete line.
        const tail = (await fs.readFile(file)).subarray(-MAX_BYTES / 2);
        await fs.writeFile(file, tail.subarray(tail.indexOf(10) + 1));
      }
      await fs.appendFile(file, line);
    });
  return pending;
}

module.exports = {
  fieldSteps: statuses.step,
  caretChecks: statuses.caretCheck,
  append,
  writeStartTiming,
  writeFieldRead,
  writeCleanupOutcome,
  writeDictationTiming,
  writePhoneLog,
  recording,
  MAX_BYTES,
};
