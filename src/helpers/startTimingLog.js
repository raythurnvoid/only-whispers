const fs = require("node:fs/promises");
const path = require("node:path");

const MAX_BYTES = 256 * 1024;
let pending = Promise.resolve();

// Never persist arbitrary renderer text, even when a new field is added to the debug log.
const fields = `
  startEpochMs streaming startRequestMs hotkeyMs pillShownMs listeningPaintMs prepareMs
  micRequestMs lookupDoneMs getUserMediaCallMs getUserMediaReturnMs trackReadyMs micOpenMs
  micWarm micWaitMs firstFrameMs firstChunkMs stopMs targetCaptureStartMs targetCaptureMs
  awaitedTargetCapture cleanupModeStartMs cleanupModeReadyMs awaitedCleanupMode
  cueCalledMs cueStateBefore cueResumeMs cueRunningMs cueScheduledMs cueOutputLatencyMs
  levelCtxState levelCtxRunningMs firstLevelMs outputDevice micReadyMs totalMs usedPreparedCapture
  preparedAgeMs constraintsMs getUserMediaMs pipelineMs wsConnectMs usedWarmConnection
`
  .trim()
  .split(/\s+/);

// What reached the cleanup model, one line per dictation: statuses and sizes,
// never the field text or the transcript.
const outcomeFields = `
  atEpochMs fieldContext position beforeChars selectedChars afterChars route cleanup
  localFallback backstop cleanupFailed
`
  .trim()
  .split(/\s+/);
const outcomeText = ["fieldContext", "position", "route", "cleanup", "backstop"];

function writeStartTiming(userData, entry) {
  const data = {};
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
  const data = {};
  for (const key of outcomeFields) {
    const value = entry?.[key];
    if (value === null || typeof value === "boolean" || Number.isFinite(value)) data[key] = value;
    if (typeof value === "string" && outcomeText.includes(key)) data[key] = value.slice(0, 32);
  }
  return append(path.join(userData, "logs", "cleanup-outcome.jsonl"), data);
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

module.exports = { writeStartTiming, writeCleanupOutcome, MAX_BYTES };
