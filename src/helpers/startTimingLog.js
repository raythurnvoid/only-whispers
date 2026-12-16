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

function writeStartTiming(userData, entry) {
  const file = path.join(userData, "logs", "start-timing.jsonl");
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

module.exports = { writeStartTiming, MAX_BYTES };
