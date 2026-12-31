const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { startProgressLog } = require("../../src/helpers/dictationProgress");
const {
  MAX_BYTES,
  writeCleanupOutcome,
  writeFieldRead,
  writeDictationTiming,
  writeStartTiming,
} = require("../../src/helpers/startTimingLog");

async function setup(t) {
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), "start-timing-"));
  t.after(() => fs.rm(userData, { recursive: true, force: true }));
  return { userData, file: path.join(userData, "logs", "start-timing.jsonl") };
}

test("the log worker records an unanswered main thread ping and recovery", async (t) => {
  const { userData } = await setup(t);
  const file = path.join(userData, "logs", "dictation-progress.jsonl");
  const worker = startProgressLog(userData);
  t.after(() => worker.terminate());
  worker.removeAllListeners("message");
  const logged = async (stage) => (await fs.readFile(file, "utf8")).includes(stage);
  await t.waitFor(() => logged("main-stalled"), { timeout: 16000, interval: 200 });
  worker.postMessage(null);
  await t.waitFor(() => logged("main-resumed"));
});

test("saves one line per dictation without debug logging or private text", async (t) => {
  const { userData, file } = await setup(t);
  const entries = [
    { startEpochMs: 100, streaming: false, cueStateBefore: "new", outputDevice: "Speaker\nUSB" },
    {
      startEpochMs: 200,
      streaming: true,
      cueCalledMs: -20,
      hotkeyMs: -25,
      prepareReceivedMs: -21,
      waveformSignalMs: 60,
      micWarm: true,
    },
  ];
  await Promise.all(
    entries.map((entry) =>
      writeStartTiming(userData, {
        ...entry,
        transcript: "secret",
        title: "private",
        otherMs: "text",
      })
    )
  );
  const lines = (await fs.readFile(file, "utf8")).trimEnd().split("\n");
  assert.deepEqual(
    lines.map((line) => JSON.parse(line)),
    entries
  );
});

test("caps the timing file by bytes and keeps recent whole lines", async (t) => {
  const { userData, file } = await setup(t);
  const row = { outputDevice: "🎧".repeat(90), cueCalledMs: 100 };
  const line = JSON.stringify(row) + "\n";
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, line.repeat(Math.floor(MAX_BYTES / Buffer.byteLength(line))));
  const last = { ...row, cueCalledMs: 350 };
  await writeStartTiming(userData, last);
  const contents = await fs.readFile(file, "utf8");
  assert.ok(Buffer.byteLength(contents) <= MAX_BYTES, "timing file stays under its byte cap");
  const rows = contents
    .trimEnd()
    .split("\n")
    .map((item) => JSON.parse(item));
  assert.deepEqual(rows.at(-2), row);
  assert.deepEqual(rows.at(-1), last);
});

test("the field read log keeps the executable and range facts without private text", async (t) => {
  const { userData } = await setup(t);
  const entry = {
    recordingId: crypto.randomUUID(),
    appVersion: "0.1.51",
    processName: "editor.exe",
    ms: 175,
    fieldContext: "unknown",
    step: "end_caret",
    reason: "unavailable",
    rangeCount: 1,
    usedCaret: false,
    startCompare: 1,
    endCompare: 1,
    phase: "paste",
    caretCheck: "previous_compare",
    actual: -1,
    expected: 0,
    firstLetter: "undecided",
    letterReason: "no_context",
  };
  await writeFieldRead(userData, {
    ...entry,
    processName: "/private/editor.exe",
    title: "private",
    before: "private",
    transcript: "secret",
    selected: "private",
    after: "private",
    beforeChars: "secret",
  });
  const file = path.join(userData, "logs", "field-context.jsonl");
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), entry);
  const bad = Object.fromEntries(
    [
      "phase",
      "step",
      "reason",
      "caretCheck",
      "actual",
      "expected",
      "hresult",
      "firstLetter",
      "letterReason",
    ].map((key) => [key, "private"])
  );
  await writeFieldRead(userData, bad);
  assert.deepEqual(JSON.parse((await fs.readFile(file, "utf8")).trim().split("\n")[1]), {});
});

test("saves the cleanup outcome with statuses and sizes only", async (t) => {
  const { userData } = await setup(t);
  const entry = {
    atEpochMs: 300,
    fieldContext: "ok",
    position: "mid_sentence",
    beforeChars: 36,
    selectedChars: 3,
    afterChars: 0,
    route: "cleanup",
    cleanup: "local",
    lunaFallback: true,
    localFallback: false,
    backstop: "copied_field",
    cleanupFailed: true,
    lunaFirstEventMs: 200,
    lunaFirstTokenMs: 900,
    lunaLastTokenMs: 1200,
    httpHeadersMs: 260,
    httpFirstTokenMs: 800,
    httpMs: 2000,
  };
  await writeCleanupOutcome(userData, {
    ...entry,
    before: "private field text",
    transcript: "secret",
    title: "private",
  });
  const file = path.join(userData, "logs", "cleanup-outcome.jsonl");
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), entry);
  await writeCleanupOutcome(userData, { backstop: "address_lost" });
  const last = (await fs.readFile(file, "utf8")).trim().split("\n").at(-1);
  assert.equal(JSON.parse(last).backstop, "address_lost");
});

test("cancelled cleanup keeps the partial wait and drops private data", async (t) => {
  const { userData } = await setup(t);
  const row = {
    recordingId: crypto.randomUUID(),
    cleanup: "luna",
    localFallback: true,
    localModel: "gemma",
    localMs: 210,
    localPosition: "mid_sentence",
    localFieldSent: true,
    localNgram: true,
    cleanupCancelled: true,
    cancelledWaitMs: 125,
  };
  await writeCleanupOutcome(userData, {
    ...row,
    error: "private",
    transcript: "private",
    lunaMs: "private",
  });
  const file = path.join(userData, "logs", "cleanup-outcome.jsonl");
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), row);
});

test("timing logs share only a UUID and allowlisted measurements, even after a write fails", async (t) => {
  const { userData, file } = await setup(t);
  const recordingId = crypto.randomUUID();
  const privateData = {
    recordingId,
    transcript: "private",
    prompt: "private",
    error: "private",
    app: "private",
    key: "private",
  };
  await fs.writeFile(path.join(userData, "logs"), "");
  await assert.rejects(writeDictationTiming(userData, { recordingId, delivery: "paste" }));
  await fs.unlink(path.join(userData, "logs"));
  await writeStartTiming(userData, privateData);
  await writeCleanupOutcome(userData, {
    ...privateData,
    cleanup: "private",
    localModel: "private",
    localPosition: "private",
    localFieldSent: "private",
    localNgram: "private",
    fieldContext: "private",
    route: "skip",
  });
  await writeDictationTiming(userData, {
    ...privateData,
    recordingId: "private",
    delivery: "paste",
  });
  await writeDictationTiming(userData, {
    ...privateData,
    speech: "batch",
    retryReason: "short",
    retryWindows: [
      { index: 1, startMs: 26050, endMs: 32000, model: "v2", result: "rejected", text: "private" },
      { index: 2, startMs: 0, endMs: 1, model: "private", result: "private" },
    ],
    cpuState: "private",
    gpuMs: "private",
    cpuMs: 43,
  });
  await writeDictationTiming(userData, {
    ...privateData,
    delivery: "clipboard",
    clipboardWritten: false,
  });
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), { recordingId });
  const read = async (name) =>
    (await fs.readFile(path.join(userData, "logs", name), "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
  assert.deepEqual(await read("cleanup-outcome.jsonl"), [{ recordingId, route: "skip" }]);
  const rows = await read("dictation-timing.jsonl");
  assert.deepEqual(
    rows.map(({ atEpochMs, ...row }) => {
      assert.ok(Number.isFinite(atEpochMs));
      return row;
    }),
    [
      {
        recordingId,
        speech: "batch",
        retryReason: "short",
        cpuMs: 43,
        retryWindows: [{ index: 1, startMs: 26050, endMs: 32000, model: "v2", result: "rejected" }],
      },
      { recordingId, delivery: "clipboard", clipboardWritten: false },
    ]
  );
});
