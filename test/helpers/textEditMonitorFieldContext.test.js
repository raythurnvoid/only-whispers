const test = require("node:test");
const assert = require("node:assert/strict");

const TextEditMonitor = require("../../src/helpers/textEditMonitor");

const b64 = (text) => Buffer.from(text).toString("base64");
// The same probe target works on every OS: macOS reads the mac-pid, Linux the pid.
const target = { kind: "mac-pid", pid: 42 };
const fieldContext = { before: 600, after: 300 };

// Stands in for the native helper: a Node script that gets the helper's
// arguments. "--" keeps the helper's flags away from Node.
function monitorRunning(script) {
  const monitor = new TextEditMonitor();
  monitor.resolveBinary = () => ({ command: process.execPath, args: ["-e", script, "--"] });
  return monitor;
}
const printing = (lines) =>
  monitorRunning(`process.stdout.write(${JSON.stringify(lines.join("\n") + "\n")})`);

const CONTEXT_LINES = [
  "EDITABLE",
  "FIELD_CONTEXT 1",
  "PID 42",
  "WINDOW 00000000001A0B2C",
  `BEFORE_B64 ${b64("Can you send me the ")}`,
  "SELECTED_B64 ",
  `AFTER_B64 ${b64(" before lunch? ✓")}`,
  "AT_START 1",
  "AT_END 0",
];

test("the context lines after EDITABLE become the field context", async () => {
  const result = await printing(CONTEXT_LINES).isFocusedEditable(target, 5000, {
    allowSelection: true,
    fieldContext,
  });
  assert.deepEqual(result, {
    verdict: "editable",
    context: {
      pid: 42,
      window: 0x1a0b2c,
      before: "Can you send me the ",
      selected: "",
      after: " before lunch? ✓",
      atStart: true,
      atEnd: false,
    },
  });
});

test("a caret at the end of a filled field keeps the text before it", async () => {
  const { context } = await printing([
    "EDITABLE",
    "FIELD_CONTEXT 1",
    "PID 42",
    `BEFORE_B64 ${b64("sample")}`,
    "SELECTED_B64 ",
    "AFTER_B64 ",
    "AT_START 1",
    "AT_END 1",
  ]).isFocusedEditable(target, 5000, { allowSelection: true, fieldContext });
  assert.equal(context.before, "sample");
  assert.equal(context.selected, "");
  assert.equal(context.after, "");
  assert.equal(context.atEnd, true);
});

test("UNKNOWN after the header is an unknown context", async () => {
  const result = await printing([
    "EDITABLE",
    "FIELD_CONTEXT 1",
    "PID 42",
    "UNKNOWN",
  ]).isFocusedEditable(target, 5000, { allowSelection: true, fieldContext });
  assert.deepEqual(result, { verdict: "editable", context: { status: "unknown" } });
});

test("a field whose text can't be read still gives its window", async () => {
  const start = "EDITABLE\\nFIELD_CONTEXT 1\\nPID 42\\nWINDOW 000000000000F00D\\nSTEP pattern\\n";
  for (const [name, script] of [
    ["unknown", `process.stdout.write("${start}UNKNOWN\\n")`],
    ["too slow", `process.stdout.write("${start}"); setInterval(() => {}, 1000);`],
  ]) {
    const { verdict, context } = await monitorRunning(script).isFocusedEditable(target, 9000, {
      allowSelection: true,
      fieldContext,
      contextTimeoutMs: 1500,
    });
    assert.equal(verdict, "editable", name);
    assert.deepEqual(context, { status: "unknown", window: 0xf00d }, name);
  }
});

test("field diagnostics keep the last failed step and range facts without text", async () => {
  const details = {};
  await printing([
    ...CONTEXT_LINES,
    "STEP selection",
    "RANGES 1 0",
    "BOUNDS 1 1",
    "STEP end_caret",
    "CARET previous_compare",
    "REFUSED 1 0",
    "UNKNOWN",
  ]).isFocusedEditable(target, 5000, { allowSelection: true, fieldContext, details });
  assert.deepEqual(details, {
    step: "end_caret",
    reason: "unavailable",
    rangeCount: 1,
    usedCaret: false,
    startCompare: 1,
    endCompare: 1,
    caretCheck: "previous_compare",
    actual: 1,
    expected: 0,
  });
});

test("a failed Windows call reports the code without pretending it returned a value", async () => {
  const details = {};
  await printing([
    "EDITABLE",
    "FIELD_CONTEXT 1",
    "STEP end_caret",
    "CARET move_caret",
    "HRESULT -2147220991",
    "UNKNOWN",
  ]).isFocusedEditable(target, 5000, { allowSelection: true, fieldContext, details });
  assert.deepEqual(details, {
    step: "end_caret",
    reason: "unavailable",
    caretCheck: "move_caret",
    hresult: -2147220991,
  });
});

test("unknown helper labels never reach diagnostics", async () => {
  const details = {};
  await printing([
    "EDITABLE",
    "FIELD_CONTEXT 1",
    "STEP end_caret",
    "CARET private",
    "UNKNOWN",
  ]).isFocusedEditable(target, 5000, { allowSelection: true, fieldContext, details });
  assert.deepEqual(details, { step: "end_caret", reason: "unavailable" });
});

test("only an explicit non-editable verdict rules out a field", async () => {
  for (const [lines, reason] of [
    [["NO_ELEMENT"], "no_element"],
    [["UNEXPECTED"], "malformed"],
    [["UNKNOWN", "STEP properties"], "unknown"],
    [[], "exit"],
  ]) {
    const details = {};
    const { verdict } = await printing(lines).isFocusedEditable(target, 5000, {
      allowSelection: true,
      fieldContext,
      details,
    });
    assert.equal(verdict, "unknown");
    assert.equal(details.reason, reason);
    if (lines[1]) assert.equal(details.step, "properties");
  }
});

test("an older binary prints only its verdict: no context", async () => {
  const result = await printing(["EDITABLE"]).isFocusedEditable(target, 5000, {
    allowSelection: true,
    fieldContext,
  });
  assert.deepEqual(result, { verdict: "editable", context: null });
});

test("context lines without the FIELD_CONTEXT header are ignored", async () => {
  const lines = CONTEXT_LINES.filter((line) => line !== "FIELD_CONTEXT 1");
  const result = await printing(lines).isFocusedEditable(target, 5000, {
    allowSelection: true,
    fieldContext,
  });
  assert.deepEqual(result, { verdict: "editable", context: null });
});

test("NOT_EDITABLE settles at once with no context", async () => {
  const result = await printing(["NOT_EDITABLE"]).isFocusedEditable(target, 5000, {
    allowSelection: true,
    fieldContext,
  });
  assert.deepEqual(result, { verdict: "not_editable", context: null });
});

test("without the option the verdict is a string, as before", async () => {
  assert.equal(
    await printing(CONTEXT_LINES).isFocusedEditable(target, 5000, { allowSelection: true }),
    "editable"
  );
});

test("the context flag always comes after the probe flags", async () => {
  // Prints the arguments it got, as a context the parser reads back.
  const monitor = monitorRunning(`
    const args = process.argv.slice(1);
    const text = Buffer.from(JSON.stringify(args)).toString("base64");
    process.stdout.write(["EDITABLE", "FIELD_CONTEXT 1", "PID 42", "BEFORE_B64 " + text, "AFTER_B64 ", ""].join("\\n"));
  `);
  const { context } = await monitor.isFocusedEditable(target, 5000, {
    allowSelection: true,
    fieldContext,
  });
  const args = JSON.parse(context.before);
  const probe = args.findIndex((arg) => arg === "--probe-editable" || arg === "--editable-target");
  assert.equal(probe, 0, "the probe flag comes first, so an old binary never starts watching");
  assert.deepEqual(args.slice(-4), ["--allow-selection", "--field-context", "600", "300"]);
});

test("a context that never ends is unknown, and the verdict is kept", async () => {
  const details = {};
  const monitor = monitorRunning(
    `process.stdout.write("EDITABLE\\nFIELD_CONTEXT 1\\nSTEP before\\n"); setInterval(() => {}, 1000);`
  );
  const start = Date.now();
  const result = await monitor.isFocusedEditable(target, 1500, {
    allowSelection: true,
    fieldContext,
    details,
  });
  assert.deepEqual(details, { step: "before", reason: "timeout" });
  assert.deepEqual(result, { verdict: "editable", context: { status: "unknown" } });
  assert.ok(Date.now() - start < 4000);
});

test("a found field does not wait the full time for its context", async () => {
  const options = { allowSelection: true, fieldContext, contextTimeoutMs: 200 };
  const start = Date.now();
  const hangs = await monitorRunning(
    `process.stdout.write("EDITABLE\\nFIELD_CONTEXT 1\\n"); setInterval(() => {}, 1000);`
  ).isFocusedEditable(target, 9000, options);
  assert.deepEqual(hangs, { verdict: "editable", context: { status: "unknown" } });
  assert.ok(Date.now() - start < 6000);

  // A late answer still gets its context.
  const late = await monitorRunning(
    `setTimeout(() => process.stdout.write(${JSON.stringify(CONTEXT_LINES.join("\n") + "\n")}), 500)`
  ).isFocusedEditable(target, 9000, options);
  assert.equal(late.context.before, "Can you send me the ");
});

test("stdin is closed, so a binary that reads it still ends", async () => {
  const monitor = monitorRunning(
    `process.stdin.resume(); process.stdin.on("end", () => process.stdout.write("EDITABLE\\n"));`
  );
  const result = await monitor.isFocusedEditable(target, 5000, {
    allowSelection: true,
    fieldContext,
  });
  assert.deepEqual(result, { verdict: "editable", context: null });
});
