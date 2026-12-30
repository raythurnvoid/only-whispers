const path = require("node:path");
const { Worker, parentPort, workerData } = require("node:worker_threads");
const { append, recording } = require("./startTimingLog");

const stages = new Set([
  "shortcut-down",
  "shortcut-up",
  "prepare",
  "mic-prepare",
  "target",
  "mic-start",
  "recording",
  "first-chunk",
  "stop",
  "speech",
  "speech-ready",
  "local-selected",
  "luna-selected",
  "luna-request",
  "luna-main",
  "luna-early-wait",
  "luna-sent",
  "luna-first-event",
  "luna-returned",
  "http-token",
  "http-start",
  "save",
  "text-saved",
  "save-settled",
  "paste",
  "paste-settled",
]);

let worker;
let file;
function startProgressLog(userData) {
  file = path.join(userData, "logs", "dictation-progress.jsonl");
  const unavailable = () => {
    worker = null;
    void append(file, { stage: "monitor-failed", atEpochMs: Date.now() }).catch(() => {});
  };
  try {
    worker = new Worker(__filename.replace(/app\.asar([/\\])/, "app.asar.unpacked$1"), {
      workerData: { progressFile: file },
    });
    worker.on("message", () => worker.postMessage(null));
    worker.on("error", unavailable);
    worker.unref();
    return worker;
  } catch {
    unavailable();
  }
}

function progress(stage, recordingId, atEpochMs = Date.now()) {
  if (!file || !stages.has(stage) || !Number.isSafeInteger(atEpochMs)) return;
  const id = recording({ recordingId });
  if (!id.recordingId && stage !== "shortcut-down" && stage !== "shortcut-up") return;
  const entry = { stage, atEpochMs, ...id };
  if (worker) worker.postMessage(entry);
  else void append(file, entry).catch(() => {});
}

// Keep writing even if the main thread blocks after posting a stage.
if (workerData?.progressFile) {
  const write = (entry) => append(workerData.progressFile, entry).catch(() => {});
  const mark = (stage) => write({ stage, atEpochMs: Date.now() });
  mark("monitor-started");
  let missed = 0;
  parentPort.on("message", (entry) => {
    if (entry) return write(entry);
    if (missed >= 4) mark("main-resumed");
    missed = 0;
  });
  // Only one ping in flight. Count worker ticks so sleep alone doesn't look like a stall.
  setInterval(() => {
    if (++missed === 1) parentPort.postMessage(null);
    if (missed === 4) mark("main-stalled");
  }, 2000);
}

module.exports = { startProgressLog, progress };
