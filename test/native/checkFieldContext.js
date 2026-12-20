// Run only on a test desktop. The fixture takes focus.
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");

const [fixture, monitor] = process.argv.slice(2);
const flag = process.platform === "darwin" ? "--editable-target" : "--probe-editable";

async function check(mode, before, selected, after) {
  const field = spawn(fixture, [mode], { stdio: "inherit" });
  try {
    // Both window activation and registration with AT-SPI can take a moment.
    let output;
    const deadline = Date.now() + 10_000;
    do {
      await delay(200);
      assert.equal(field.exitCode, null, "field fixture quit");
      const args = [flag, String(field.pid), "--allow-selection", "--field-context", "10", "5"];
      const run = spawnSync(monitor, args, { encoding: "utf8", timeout: 3000 });
      if (run.error) throw run.error;
      output = run.stdout;
    } while (!output.includes("PID " + field.pid + "\n") && Date.now() < deadline);
    const expected = [
      "EDITABLE",
      "FIELD_CONTEXT 1",
      "PID " + field.pid,
      "BEFORE_B64 " + Buffer.from(before).toString("base64"),
      "SELECTED_B64 " + Buffer.from(selected).toString("base64"),
      "AFTER_B64 " + Buffer.from(after).toString("base64"),
      "AT_START 1",
      "AT_END 1",
    ];
    assert.deepEqual(output.trimEnd().split("\n"), expected);
    console.log("Field read passed", mode);
  } finally {
    field.kill();
  }
}

async function main() {
  await check("end", "hi 🌎!", "", "");
  await check("selection", "hi ", "🌎", "!");
  await check("empty", "", "", "");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
