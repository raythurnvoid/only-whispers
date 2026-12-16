const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { MAX_BYTES, writeStartTiming } = require("../../src/helpers/startTimingLog");

async function setup(t) {
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), "start-timing-"));
  t.after(() => fs.rm(userData, { recursive: true, force: true }));
  return { userData, file: path.join(userData, "logs", "start-timing.jsonl") };
}

test("saves one line per dictation without debug logging or private text", async (t) => {
  const { userData, file } = await setup(t);
  const entries = [
    { startEpochMs: 100, streaming: false, cueStateBefore: "new", outputDevice: "Speaker\nUSB" },
    { startEpochMs: 200, streaming: true, cueCalledMs: 60, hotkeyMs: -25, micWarm: true },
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
