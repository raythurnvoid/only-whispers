const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

// It opens windows, takes the focus, changes the clipboard and sends keys. So it must not run on
// a PC that someone uses, or next to other tests. The Test workflow runs it alone.
const skip = !process.env.REAL_PASTE_TEST && "only in its own step of the Test workflow";

test(
  "Windows reads a Chromium selection and the caret after deleting the last words",
  { skip, timeout: 120_000 },
  (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "field-editor-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, "checks.log");
    const result = spawnSync(
      require("electron"),
      [
        path.join(__dirname, "../native/windowsFieldEditor.js"),
        file,
        `--user-data-dir=${directory}`,
      ],
      { encoding: "utf8", timeout: 110_000 }
    );
    if (fs.existsSync(file)) t.diagnostic(fs.readFileSync(file, "utf8"));
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.ok(fs.readFileSync(file, "utf8").endsWith("complete\n"));
  }
);

const PASTED = { code: 0, output: "PASTE_OK OnlyWhispersPasteTest ctrl+v", keys: 4 };
const PASTED_IN_TERMINAL = { code: 0, output: "PASTE_OK mintty ctrl+shift+v", keys: 6 };
const REFUSED = { code: 3, output: "OTHER_WINDOW target.exe", keys: 0, texts: ["", ""] };
const inWindow = (window) => (window ? ["", "made-up words"] : ["made-up words", ""]);

test(
  "the Windows paste helper pastes only in the checked window",
  { skip, timeout: 120_000 },
  async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "only-whispers-paste-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const compile = (source, name) => {
      const binary = path.join(directory, name);
      const compiled = spawnSync(
        "cl",
        ["/nologo", path.join(__dirname, "../native", source), `/Fe:${binary}`, "user32.lib"],
        { cwd: directory, encoding: "utf8", timeout: 60_000 }
      );
      assert.equal(
        compiled.status,
        0,
        compiled.error?.message ?? compiled.stdout + compiled.stderr
      );
      return binary;
    };
    const target = compile("windowsPasteTarget.c", "target.exe");
    const fromSource = compile("windowsPasteSwitch.c", "helper.exe");
    const inBuild = path.join(__dirname, "../../resources/bin/windows-fast-paste.exe");

    const paste = (helper, args, env = {}) => {
      const run = spawnSync(target, [helper, ...args], {
        encoding: "utf8",
        timeout: 20_000,
        env: { ...process.env, ...env },
      });
      const value = (name) => run.stdout.match(new RegExp(`^${name} (.*?)\\r?$`, "m"))?.[1];
      assert.ok(value("CODE"), run.error?.message ?? run.stdout + run.stderr);
      return {
        code: Number(value("CODE")),
        output: value("OUTPUT").trim(),
        keys: Number(value("KEYS")),
        texts: [value("TEXT0"), value("TEXT1")],
      };
    };

    for (const [name, helper] of [
      ["the helper of this build", inBuild],
      ["the helper from the source", fromSource],
    ]) {
      for (const [what, args, expected] of [
        ["pastes in the checked window", ["0", "0"], { ...PASTED, texts: inWindow(0) }],
        [
          "pastes in the checked terminal",
          ["1", "1"],
          { ...PASTED_IN_TERMINAL, texts: inWindow(1) },
        ],
        [
          "lets go of a held Shift for the paste",
          ["0", "0", "shift"],
          { ...PASTED, keys: 6, texts: inWindow(0) },
        ],
        ["pastes without the option as before", ["0", "-"], { ...PASTED, texts: inWindow(0) }],
        ["sends no key to a terminal instead of the checked window", ["1", "0"], REFUSED],
        ["sends no key to a window instead of the checked terminal", ["0", "1"], REFUSED],
        ["leaves a held Shift alone in another window", ["0", "1", "shift"], REFUSED],
      ]) {
        await t.test(`${name} ${what}`, () => assert.deepEqual(paste(helper, args), expected));
      }
    }

    const switched = { SWITCH: "1" };
    for (const [what, args, env, expected] of [
      [
        "the last wait really changes the window",
        ["0", "-"],
        switched,
        { ...PASTED, texts: inWindow(1) },
      ],
      ["a change right before the keys sends no key", ["0", "0"], switched, REFUSED],
      [
        "a change right before the keys leaves a held Shift alone",
        ["0", "0", "shift"],
        switched,
        REFUSED,
      ],
      ["a change to the checked window comes too late", ["1", "0"], switched, REFUSED],
      [
        "no window in front counts as another window",
        ["0", "0"],
        { NO_WINDOW: "1" },
        { ...REFUSED, output: "OTHER_WINDOW" },
      ],
    ]) {
      await t.test(what, () => assert.deepEqual(paste(fromSource, args, env), expected));
    }
  }
);
