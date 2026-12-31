const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const childProcess = require("node:child_process");

const selectionManagerPath = require.resolve("../../src/helpers/selectionManager");
// selectionManager requires "./debugLogger" at load; the stub records every
// line so tests can assert what a declined paste leaves in the debug log.
const logged = [];
const debugLoggerStub = {
  debug: (message, meta, scope) => logged.push({ level: "debug", message, meta, scope }),
  info: (message, meta, scope) => logged.push({ level: "info", message, meta, scope }),
  warn: (message, meta, scope) => logged.push({ level: "warn", message, meta, scope }),
  trace: () => {},
  log: () => {},
  error: () => {},
};
const declines = () =>
  logged.filter((entry) => entry.message === "Assistant response paste declined");

const originalLoad = Module._load;

function loadSelectionManager({ spawn, execFile } = {}) {
  delete require.cache[selectionManagerPath];
  Module._load = function loadWithElectronMock(request, parent, isMain) {
    if (request === "electron") {
      return { clipboard: { readText: () => "", writeText: () => {} } };
    }
    if (request === "./debugLogger") {
      return debugLoggerStub;
    }
    if (request === "child_process" && (spawn || execFile)) {
      return { ...childProcess, ...(spawn && { spawn }), ...(execFile && { execFile }) };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require("../../src/helpers/selectionManager");
  } finally {
    Module._load = originalLoad;
  }
}

const SelectionManager = loadSelectionManager();

function makeHarness({
  selections = ["original"],
  now = () => 1000,
  pasteResult = { restoreComplete: Promise.resolve() },
} = {}) {
  const reads = [...selections];
  const pastes = [];
  const textEditMonitor = {
    lastTargetPid: 42,
    activatePid: async (pid) => pid === 42,
    getSelectedText: async () => {
      const value = reads.shift();
      if (value === undefined) return { state: "unavailable" };
      if (value === null) return { state: "none" };
      if (typeof value === "object") return value;
      return { state: "selected", text: value };
    },
  };
  const clipboardManager = {
    runClipboardOperation: (operation) => operation(),
    _pasteText: async (text, options) => {
      pastes.push({ text, options });
      return pasteResult;
    },
  };
  const manager = new SelectionManager({
    clipboardManager,
    textEditMonitor,
    platform: "darwin",
    now,
  });
  return { manager, pastes };
}

test("captures an exact selection in an opaque session", async () => {
  const { manager } = makeHarness({ selections: ["first\nsecond 😀"] });
  const result = await manager.captureSelectedText();

  assert.equal(result.status, "selected");
  assert.equal(result.text, "first\nsecond 😀");
  assert.equal(result.characterCount, 14);
  assert.ok(result.sessionId);
});

test("captures a verified writable caret in an opaque delivery session", async () => {
  const { manager } = makeHarness({ selections: [{ state: "none", editable: true }] });
  const result = await manager.captureSelectedText({ probeEditable: true });

  assert.equal(result.status, "editable");
  assert.ok(result.sessionId);
});

test("the editable probe only runs when the capture requests it", async () => {
  const { manager } = makeHarness({ selections: [{ state: "none", editable: true }] });
  manager._isTerminalPid = async () => {
    throw new Error("must not resolve terminal identity without probeEditable");
  };

  assert.equal((await manager.captureSelectedText()).status, "none");
});

test("pastes an assistant response only while the captured caret target is still editable", async () => {
  const { manager, pastes } = makeHarness({
    selections: [
      { state: "none", editable: true },
      { state: "none", editable: true },
    ],
  });
  const capture = await manager.captureSelectedText({ probeEditable: true });
  const result = await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response", {
    restoreClipboard: true,
  });

  assert.deepEqual(result, { success: true });
  assert.equal(pastes.length, 1);
  assert.equal(pastes[0].text, "Agent response");
  assert.equal(pastes[0].options.restoreClipboard, true);
});

test("does not paste an assistant response after the captured caret target changes", async () => {
  const { manager, pastes } = makeHarness({
    selections: [
      { state: "none", editable: true },
      { state: "selected", text: "new selection" },
    ],
  });
  const capture = await manager.captureSelectedText({ probeEditable: true });

  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response"), {
    success: false,
    code: "target_changed",
  });
  assert.equal(pastes.length, 0);
});

// Generated text pasted into a shell executes on its embedded newlines, so a
// terminal's empty prompt must never read as a writable caret.
test("a macOS terminal's empty prompt never becomes a caret delivery target", async () => {
  const { manager } = makeHarness({ selections: [{ state: "none", editable: true }] });
  manager.clipboardManager.isTerminalSignature = (signature) =>
    signature.toLowerCase().includes("iterm");
  manager._readExecutablePath = async () => "/Applications/iTerm.app/Contents/MacOS/iTerm2";

  assert.equal((await manager.captureSelectedText({ probeEditable: true })).status, "none");
});

test("a terminal-flagged target is refused as a caret destination without probing", async () => {
  const probes = [];
  const manager = new SelectionManager({
    clipboardManager: {
      isTerminalSignature: (signature) => signature.toLowerCase().includes("terminal"),
    },
    textEditMonitor: {
      isFocusedEditable: async (target) => {
        probes.push(target);
        return "editable";
      },
    },
    platform: "win32",
    now: () => 1000,
  });
  const flagged = { kind: "win-hwnd", id: "1A", isTerminal: true };
  const byExeName = { kind: "win-hwnd", id: "2B", exeName: "WindowsTerminal.exe" };
  const editor = { kind: "win-hwnd", id: "3C", exeName: "notepad.exe" };

  assert.equal(
    (await manager._markEditableCaret({ status: "none", target: flagged }, flagged, true)).status,
    "none"
  );
  assert.equal(
    (await manager._markEditableCaret({ status: "none", target: byExeName }, byExeName, true))
      .status,
    "none"
  );
  assert.equal(probes.length, 0);
  assert.equal(
    (await manager._markEditableCaret({ status: "none", target: editor }, editor, true)).status,
    "editable"
  );
  assert.equal(probes.length, 1);
});

// AT-SPI targets carry only a pid — no window class or exe name for the
// signature check — so the executable name must be resolved before a Wayland
// terminal's empty prompt can read as a writable caret.
test("a Linux AT-SPI terminal pid never becomes a caret delivery target", async () => {
  const probes = [];
  const executableByPid = { 4321: "gnome-terminal-", 8765: "gedit" };
  const manager = new SelectionManager({
    clipboardManager: {
      isTerminalSignature: (signature) => signature.toLowerCase().includes("gnome-terminal"),
    },
    textEditMonitor: {
      isFocusedEditable: async (target) => {
        probes.push(target);
        return "editable";
      },
    },
    platform: "linux",
    now: () => 1000,
  });
  manager._readExecutablePath = async (pid) => executableByPid[pid] ?? "";
  const terminal = { kind: "atspi-pid", id: "4321" };
  const editor = { kind: "atspi-pid", id: "8765" };

  assert.equal(
    (await manager._markEditableCaret({ status: "none", target: terminal }, terminal, true)).status,
    "none"
  );
  assert.equal(probes.length, 0, "a terminal pid must be refused without probing");
  assert.equal(
    (await manager._markEditableCaret({ status: "none", target: editor }, editor, true)).status,
    "editable"
  );
  assert.equal(probes.length, 1);
});

test("a Linux caret probe is bound to the target's process", async () => {
  const probes = [];
  const manager = new SelectionManager({
    clipboardManager: {},
    textEditMonitor: {
      isFocusedEditable: async (target) => {
        probes.push(target);
        return target.pid ? "editable" : "not_editable";
      },
    },
    platform: "linux",
    now: () => 1000,
  });
  const windowPids = { "xdotool 7": "111", "kdotool {kde}": "222" };
  manager._readWindowPid = async (tool, id) => windowPids[`${tool} ${id}`] ?? null;
  const mark = (target) => manager._markEditableCaret({ status: "none", target }, target, true);

  const cases = [
    [{ kind: "atspi-pid", id: "333" }, "333"],
    [{ kind: "x11-window", id: "7", windowClass: "gedit" }, "111"],
    [{ kind: "kde-window", id: "{kde}", windowClass: "kate" }, "222"],
    [{ kind: "hyprland-window", id: "0xabc", windowClass: "gedit", pid: 444 }, 444],
  ];
  for (const [target, pid] of cases) {
    const result = await mark(target);
    assert.equal(result.status, "editable", target.kind);
    assert.deepEqual(result.target, target, "the stored target is unchanged");
    assert.equal(probes.at(-1).pid, pid, target.kind);
  }

  // A window whose process can't be read is never a caret.
  for (const target of [
    { kind: "x11-window", id: "8", windowClass: "gedit" },
    { kind: "hyprland-window", id: "0xdef", windowClass: "gedit", pid: null },
  ]) {
    assert.equal((await mark(target)).status, "none", target.kind);
    assert.ok(!probes.at(-1).pid, target.kind);
  }
});

// Answers keyed by the command line; anything else fails like a missing tool.
function loadWithExecFile(outputs) {
  return loadSelectionManager({
    execFile: (command, args, options, callback) => {
      const stdout = outputs[[command, ...args].join(" ")];
      callback(stdout === undefined ? new Error("failed") : null, stdout ?? "", "");
    },
  });
}

test("a Linux window's pid is read by its window id", async () => {
  const Manager = loadWithExecFile({
    "xdotool getwindowpid 7": "111\n",
    "kdotool getwindowpid {kde}": "222\n",
    "xdotool getwindowpid 9": "0\n",
  });
  const manager = new Manager({ clipboardManager: {}, platform: "linux", now: () => 1000 });

  assert.equal(await manager._readWindowPid("xdotool", "7"), "111");
  assert.equal(await manager._readWindowPid("kdotool", "{kde}"), "222");
  assert.equal(await manager._readWindowPid("xdotool", "9"), null);
  assert.equal(await manager._readWindowPid("xdotool", "8"), null);
});

test("a Hyprland target carries the pid hyprctl reports", async () => {
  const activeWindow = (fields) => ({
    "hyprctl activewindow -j": JSON.stringify({ address: "0xabc", class: "Gedit", ...fields }),
  });
  const read = (outputs) =>
    new (loadWithExecFile(outputs))({
      clipboardManager: { commandExists: (command) => command === "hyprctl" },
      platform: "linux",
      now: () => 1000,
    })._getLinuxTarget();

  assert.deepEqual(await read(activeWindow({ pid: 444 })), {
    kind: "hyprland-window",
    id: "0xabc",
    windowClass: "gedit",
    pid: 444,
  });
  assert.equal((await read(activeWindow({}))).pid, null);
  assert.equal((await read(activeWindow({ pid: -1 }))).pid, null);
});

test("treats a clipboard-only fallback as a failed targeted paste", async () => {
  const { manager, pastes } = makeHarness({
    selections: [
      { state: "none", editable: true },
      { state: "none", editable: true },
    ],
    pasteResult: { restoreComplete: Promise.resolve(), pasted: false },
  });
  const capture = await manager.captureSelectedText({ probeEditable: true });

  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response"), {
    success: false,
    code: "paste_failed",
  });
  assert.equal(pastes.length, 1);
});

test("replaces only when target and exact selection still match", async () => {
  const { manager, pastes } = makeHarness({ selections: ["original", "original"] });
  const capture = await manager.captureSelectedText();
  const result = await manager.replaceSelectedText(capture.sessionId, "improved", {
    restoreClipboard: true,
  });

  assert.deepEqual(result, { success: true });
  assert.equal(pastes.length, 1);
  assert.equal(pastes[0].text, "improved");
  assert.equal(pastes[0].options.restoreClipboard, true);
});

test("does not paste when the selection changed", async () => {
  const { manager, pastes } = makeHarness({ selections: ["original", "different"] });
  const capture = await manager.captureSelectedText();
  const result = await manager.replaceSelectedText(capture.sessionId, "improved");

  assert.deepEqual(result, { success: false, code: "selection_changed" });
  assert.equal(pastes.length, 0);
});

// Keys still held past the modifier wait (#2113) block the edit at two points.
// Both must say so: "selection_unavailable" sends the user to permissions
// settings and "paste_failed" hides that the edit is on the clipboard.
test("a replacement blocked by held modifiers at revalidation reports modifiers_held", async () => {
  const { manager, pastes } = makeHarness({ selections: ["original"] });
  const capture = await manager.captureSelectedText();
  manager._readCurrentSelection = async () => ({ status: "unavailable", code: "modifiers_held" });

  assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, "improved"), {
    success: false,
    code: "modifiers_held",
  });
  assert.equal(pastes.length, 0);
});

test("a replacement whose paste was held back for modifiers reports modifiers_held", async () => {
  const { manager, pastes } = makeHarness({
    selections: ["original", "original"],
    pasteResult: { restoreComplete: Promise.resolve(), pasted: false, reason: "modifiers-held" },
  });
  const capture = await manager.captureSelectedText();

  assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, "improved"), {
    success: false,
    code: "modifiers_held",
  });
  assert.equal(pastes.length, 1);
});

// No Wayland clipboard written on wlroots, Hyprland or niri (#2621): the edit says
// why rather than "could not replace".
for (const [reason, code] of [
  ["wl-copy-missing", "wl_copy_missing"],
  ["wl-copy-failed", "wl_copy_failed"],
]) {
  test(`a replacement held back for ${reason} reports ${code}`, async () => {
    const { manager, pastes } = makeHarness({
      selections: ["original", "original"],
      pasteResult: { restoreComplete: Promise.resolve(), pasted: false, reason },
    });
    const capture = await manager.captureSelectedText();

    assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, "improved"), {
      success: false,
      code,
    });
    assert.equal(pastes.length, 1);
  });
}

// The assistant's caret paste is blocked the same two ways. The renderer only
// reads `success`, so this code is for logs and support rather than UI.
test("an assistant caret paste held back by modifier keys reports modifiers_held", async () => {
  const { manager } = makeHarness({
    selections: [
      { state: "none", editable: true },
      { state: "none", editable: true },
    ],
    pasteResult: { restoreComplete: Promise.resolve(), pasted: false, reason: "modifiers-held" },
  });
  const capture = await manager.captureSelectedText({ probeEditable: true });

  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response"), {
    success: false,
    code: "modifiers_held",
  });
});

test("a caret re-read blocked by held modifier keys reports modifiers_held", async () => {
  const { manager, pastes } = makeHarness({ selections: [{ state: "none", editable: true }] });
  const capture = await manager.captureSelectedText({ probeEditable: true });
  manager._readCurrentSelection = async () => ({ status: "unavailable", code: "modifiers_held" });

  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response"), {
    success: false,
    code: "modifiers_held",
  });
  assert.equal(pastes.length, 0);
});

test("selection sessions are single-use", async () => {
  const { manager } = makeHarness({ selections: ["original", "original", "original"] });
  const capture = await manager.captureSelectedText();
  assert.equal((await manager.replaceSelectedText(capture.sessionId, "first")).success, true);
  assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, "second"), {
    success: false,
    code: "session_expired",
  });
});

test("expired sessions fail without reading or replacing the selection", async () => {
  let currentTime = 1000;
  const { manager, pastes } = makeHarness({
    selections: ["original", "original"],
    now: () => currentTime,
  });
  const capture = await manager.captureSelectedText();
  currentTime += 5 * 60 * 1000 + 1;

  assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, "improved"), {
    success: false,
    code: "session_expired",
  });
  assert.equal(pastes.length, 0);
});

test("oversized selections are rejected before creating a session", async () => {
  const { manager } = makeHarness({ selections: ["x".repeat(6001)] });
  assert.deepEqual(await manager.captureSelectedText(), {
    status: "too_large",
    characterCount: 6001,
    maxCharacters: 6000,
  });
  assert.equal(manager.sessions.size, 0);
});

// Exercises the clipboard-sentinel path (Windows/Linux) with injected
// clipboard reads, covering the KDE desync guard: a clipboard side the
// sentinel write never reached must not be mistaken for the copied selection.
function makeCaptureHarness({ readClipboard }) {
  const writes = [];
  const clipboardManager = {
    runClipboardOperation: (operation) => operation(),
    _saveClipboard: () => ({ type: "text", data: "user clipboard" }),
    _restoreClipboard: () => {},
    _writeClipboardTextAll: (text) => writes.push(text),
    _readClipboardTextAll: () => readClipboard(writes),
  };
  const manager = new SelectionManager({
    clipboardManager,
    textEditMonitor: {},
    platform: "linux",
    now: () => 1000,
  });
  return { manager, writes };
}

const CAPTURE_TARGET = { kind: "x11-window", id: "7" };

test("stale text on a desynced clipboard side is never treated as the selection", async () => {
  const { manager, writes } = makeCaptureHarness({
    readClipboard: (written) => ["stale text", written[0]],
  });
  const result = await manager._captureViaClipboard(
    async () => ({ success: true, target: CAPTURE_TARGET }),
    null
  );

  assert.equal(result.status, "none");
  assert.equal(writes.at(-1), "user clipboard");
});

test("a copy that replaces the sentinel is captured and the clipboard restored", async () => {
  let polled = false;
  const { manager, writes } = makeCaptureHarness({
    readClipboard: (written) => {
      if (written.length === 0) return ["user clipboard"];
      if (!polled) {
        polled = true;
        return [written[0]];
      }
      return ["copied selection", written[0]];
    },
  });
  const result = await manager._captureViaClipboard(
    async () => ({ success: true, target: CAPTURE_TARGET }),
    null
  );

  assert.equal(result.status, "selected");
  assert.equal(result.text, "copied selection");
  assert.equal(writes.at(-1), "user clipboard");
});

// A line copy (one line + trailing terminator) from an empty-selection Ctrl+C
// in editors like VS Code must never be mistaken for a real selection.
const VSCODE_TARGET = { kind: "x11-window", id: "7", windowClass: "code" };

function makeLineCopyHarness(copiedText) {
  let polled = false;
  return makeCaptureHarness({
    readClipboard: (written) => {
      if (written.length === 0) return ["user clipboard"];
      if (!polled) {
        polled = true;
        return [written[0]];
      }
      return [copiedText, written[0]];
    },
  });
}

test("a line copy from an empty selection in a line-copy editor reads as no selection", async () => {
  const { manager, writes } = makeLineCopyHarness("const x = 1;\r\n");
  const result = await manager._captureViaClipboard(
    async () => ({ success: true, target: VSCODE_TARGET }),
    VSCODE_TARGET
  );

  assert.equal(result.status, "none");
  assert.equal(writes.at(-1), "user clipboard");
});

test("a multi-line selection in a line-copy editor is still captured", async () => {
  const { manager } = makeLineCopyHarness("first line\nsecond line\n");
  const result = await manager._captureViaClipboard(
    async () => ({ success: true, target: VSCODE_TARGET }),
    VSCODE_TARGET
  );

  assert.equal(result.status, "selected");
  assert.equal(result.text, "first line\nsecond line\n");
});

test("a trailing-newline selection outside line-copy editors is still captured", async () => {
  const { manager } = makeLineCopyHarness("whole line\n");
  const firefoxTarget = { kind: "x11-window", id: "7", windowClass: "org.mozilla.firefox" };
  const result = await manager._captureViaClipboard(
    async () => ({ success: true, target: firefoxTarget }),
    firefoxTarget
  );

  assert.equal(result.status, "selected");
  assert.equal(result.text, "whole line\n");
});

test("does not overwrite a clipboard value copied while capture is in flight", async () => {
  let userCopied = false;
  const { manager, writes } = makeCaptureHarness({
    readClipboard: (written) => {
      if (written.length === 0) return ["user clipboard"];
      return userCopied ? ["new user clipboard", written[0]] : ["user clipboard", written[0]];
    },
  });

  const result = await manager._captureViaClipboard(async () => {
    userCopied = true;
    return { success: false };
  }, null);

  assert.deepEqual(result, { status: "unavailable", code: "copy_failed" });
  assert.equal(writes.at(-1), "new user clipboard");
});

// captureTarget() fires on every toggle press, including stop, and the AT-SPI
// probe can outlive fast cloud transcription. Reading lastTarget before the
// stop-press probe lands must wait for it instead of failing closed.
test("captureSelectedText awaits an in-flight target probe before reading lastTarget", async () => {
  const clipboardManager = { runClipboardOperation: (operation) => operation() };
  const manager = new SelectionManager({
    clipboardManager,
    textEditMonitor: {},
    platform: "linux",
    now: () => 1000,
  });
  let resolveProbe;
  manager._getLinuxTarget = () => new Promise((resolve) => (resolveProbe = resolve));
  manager._readCurrentSelection = async (expectedTarget) =>
    expectedTarget
      ? { status: "selected", text: "picked", target: expectedTarget }
      : { status: "unavailable", code: "target_unavailable" };

  const probe = manager.captureTarget();
  const read = manager.captureSelectedText();
  resolveProbe({ kind: "atspi-pid", id: "2524568" });
  await probe;

  const result = await read;
  assert.equal(result.status, "selected");
  assert.equal(result.text, "picked");
});

test("start target captures share in-flight and recent work", async () => {
  let now = 1000;
  let calls = 0;
  const resolvers = [];
  const manager = new SelectionManager({
    clipboardManager: {},
    textEditMonitor: {},
    platform: "linux",
    now: () => now,
  });
  manager._probeTarget = () => {
    calls += 1;
    return new Promise((resolve) => resolvers.push(resolve));
  };

  const first = manager.captureTarget();
  const joined = manager.captureTarget();
  assert.equal(calls, 1);
  resolvers[0]({ kind: "atspi-pid", id: "1" });
  await Promise.all([first, joined]);

  const reused = manager.captureTarget();
  assert.equal(calls, 1);
  await reused;

  now += 250;
  const refreshed = manager.captureTarget();
  assert.equal(calls, 2);
  resolvers[1]({ kind: "atspi-pid", id: "2" });
  await refreshed;
});

test("a failed target probe is retried rather than reused", async () => {
  let calls = 0;
  const manager = new SelectionManager({
    clipboardManager: {},
    textEditMonitor: {},
    platform: "linux",
    now: () => 1000,
  });
  manager._probeTarget = async () => {
    calls += 1;
    return null;
  };

  await manager.captureTarget();
  await manager.captureTarget();
  assert.equal(calls, 2);
});

test("a forced probe stays fresh and older work cannot overwrite it", async () => {
  const clipboardManager = { runClipboardOperation: (operation) => operation() };
  const manager = new SelectionManager({
    clipboardManager,
    textEditMonitor: {},
    platform: "linux",
    now: () => 1000,
  });
  const resolvers = [];
  manager._getLinuxTarget = () => new Promise((resolve) => resolvers.push(resolve));

  const first = manager.captureTarget();
  const second = manager.captureTarget({ force: true });
  resolvers[1]({ kind: "atspi-pid", id: "2" });
  await second;
  resolvers[0]({ kind: "atspi-pid", id: "1" });
  await first;

  assert.deepEqual(manager.lastTarget, { kind: "atspi-pid", id: "2" });
});

test("Wayland target lookup attempts AT-SPI once", async () => {
  const spawnCalls = [];
  const SpawningSelectionManager = loadSelectionManager({
    spawn: (command, args) => {
      spawnCalls.push({ command, args });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      process.nextTick(() => child.emit("close", 1));
      return child;
    },
  });
  const manager = new SpawningSelectionManager({
    clipboardManager: {
      _isWayland: () => true,
      commandExists: () => false,
      resolveLinuxFastPasteBinary: () => "/tmp/linux-fast-paste",
    },
    platform: "linux",
    now: () => 1000,
  });

  assert.equal(await manager._getLinuxTarget(), null);
  assert.equal(await manager._getLinuxTarget(), null);
  assert.deepEqual(spawnCalls, [
    { command: "/tmp/linux-fast-paste", args: ["--atspi-target"] },
    { command: "/tmp/linux-fast-paste", args: ["--atspi-target"] },
  ]);
});

test("an AT-SPI timeout opens a cooldown and retries after it expires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1000;
  let spawns = 0;
  let kills = 0;
  const SpawningSelectionManager = loadSelectionManager({
    spawn: () => {
      spawns += 1;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {
        kills += 1;
      };
      return child;
    },
  });
  const manager = new SpawningSelectionManager({
    clipboardManager: {
      resolveLinuxFastPasteBinary: () => "/tmp/linux-fast-paste",
    },
    platform: "linux",
    now: () => now,
  });

  const first = manager._getLinuxAtspiTarget();
  t.mock.timers.tick(2000);
  assert.equal(await first, null);
  assert.equal(spawns, 1);
  assert.equal(kills, 1);

  const cooledTarget = manager._getLinuxAtspiTarget();
  assert.equal(spawns, 1, "a target probe must not spawn during the cooldown");
  assert.equal(await cooledTarget, null);
  const cooledSelection = manager._readLinuxAtspiSelection("/tmp/linux-fast-paste", {
    kind: "atspi-pid",
    id: "42",
  });
  assert.equal(spawns, 1, "a selection read must not spawn during the cooldown");
  assert.equal((await cooledSelection).code, "accessibility_unavailable");

  now += 2000;
  const retry = manager._getLinuxAtspiTarget();
  t.mock.timers.tick(2000);
  assert.equal(await retry, null);
  assert.equal(spawns, 2);
  assert.equal(kills, 2);

  now += 2000;
  const selection = manager._readLinuxAtspiSelection("/tmp/linux-fast-paste", {
    kind: "atspi-pid",
    id: "42",
  });
  t.mock.timers.tick(1200);
  assert.equal((await selection).status, "unavailable");
  assert.equal(spawns, 3);
  assert.equal(kills, 3);
  const cooledBySelection = manager._getLinuxAtspiTarget();
  assert.equal(spawns, 3, "a selection timeout must cool down target probes too");
  assert.equal(await cooledBySelection, null);
});

test("older AT-SPI timeouts cannot cool down a newer successful probe", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let spawns = 0;
  const SpawningSelectionManager = loadSelectionManager({
    spawn: () => {
      spawns += 1;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      if (spawns >= 3) {
        process.nextTick(() => {
          child.stdout.emit("data", "TARGET ATSPI 42\n");
          child.emit("close", 0);
        });
      }
      return child;
    },
  });
  const manager = new SpawningSelectionManager({
    clipboardManager: {
      resolveLinuxFastPasteBinary: () => "/tmp/linux-fast-paste",
    },
    platform: "linux",
    now: () => 1000,
  });

  const olderTarget = manager._getLinuxAtspiTarget();
  const olderSelection = manager._readLinuxAtspiSelection("/tmp/linux-fast-paste", {
    kind: "atspi-pid",
    id: "42",
  });
  const newer = manager._getLinuxAtspiTarget();
  assert.deepEqual(await newer, { kind: "atspi-pid", id: "42" });
  t.mock.timers.tick(2000);
  assert.equal(await olderTarget, null);
  assert.equal((await olderSelection).status, "unavailable");

  const next = manager._getLinuxAtspiTarget();
  assert.equal(spawns, 4, "neither older timeout may open a cooldown");
  assert.deepEqual(await next, { kind: "atspi-pid", id: "42" });
});

// The caret paste restores the captured HWND exactly as --detect-only printed
// it ("TARGET %p", hex) so the binary's base-16 --restore-window parse round-trips.
test("a win32 probe captures the hex HWND (#859)", async () => {
  const spawnCalls = [];
  const SpawningSelectionManager = loadSelectionManager({
    spawn: (command, args) => {
      spawnCalls.push({ command, args });
      const probe = new EventEmitter();
      probe.stdout = new EventEmitter();
      probe.stderr = new EventEmitter();
      process.nextTick(() => {
        probe.stdout.emit(
          "data",
          "TARGET 00001A2B\nWINDOW_CLASS Chrome_WidgetWin_1\nIS_TERMINAL false\n"
        );
        probe.emit("close", 0);
      });
      return probe;
    },
  });
  const manager = new SpawningSelectionManager({
    clipboardManager: { resolveWindowsFastPasteBinary: () => "/tmp/windows-fast-paste.exe" },
    textEditMonitor: {},
    platform: "win32",
    now: () => 1000,
  });

  await manager.captureTarget();

  assert.deepEqual(spawnCalls, [
    { command: "/tmp/windows-fast-paste.exe", args: ["--detect-only"] },
  ]);
  assert.equal(manager.lastTarget?.id, "00001A2B");
});

test("the app context of a win32 target carries its exe, class and window title", async () => {
  const SpawningSelectionManager = loadSelectionManager({
    spawn: () => {
      const probe = new EventEmitter();
      probe.stdout = new EventEmitter();
      probe.stderr = new EventEmitter();
      process.nextTick(() => {
        probe.stdout.emit(
          "data",
          "TARGET 00001A2B\nWINDOW_CLASS Chrome_WidgetWin_1\nEXE_NAME chrome.exe\n" +
            "WINDOW_TITLE Inbox - Gmail - Google Chrome\nIS_TERMINAL false\n"
        );
        probe.emit("close", 0);
      });
      return probe;
    },
  });
  const manager = new SpawningSelectionManager({
    clipboardManager: { resolveWindowsFastPasteBinary: () => "/tmp/windows-fast-paste.exe" },
    textEditMonitor: {},
    platform: "win32",
    now: () => 1000,
  });

  const capture = manager.captureTarget();
  const context = manager.getTargetAppContext();
  await capture;

  assert.deepEqual(await context, {
    appSignature: "chrome.exe Chrome_WidgetWin_1",
    windowTitle: "Inbox - Gmail - Google Chrome",
  });
  // The title stays in the main process: the target itself never carries it.
  assert.equal(JSON.stringify(manager.lastTarget).includes("Inbox"), false);
});

test("the app context of a macOS target names the app from its pid", async () => {
  const manager = new SelectionManager({
    clipboardManager: {},
    textEditMonitor: {
      lastTargetPid: 42,
      getAppContext: async (pid) =>
        pid === 42
          ? { appName: "Google Chrome", bundleId: "com.google.Chrome", urlHost: "mail.google.com" }
          : null,
    },
    platform: "darwin",
    now: () => 1000,
  });

  assert.deepEqual(await manager.getTargetAppContext(), {
    appSignature: "Google Chrome com.google.Chrome",
    windowTitle: undefined,
    urlHost: "mail.google.com",
  });
});

test("an X11 target's window title is read only when the app context is asked for", async () => {
  const calls = [];
  const ExecSelectionManager = loadSelectionManager({
    execFile: (command, args, _options, callback) => {
      calls.push([command, ...args]);
      callback(null, "Inbox - Gmail - Mozilla Firefox\n", "");
    },
  });
  const manager = new ExecSelectionManager({
    clipboardManager: {},
    textEditMonitor: {},
    platform: "linux",
    now: () => 1000,
  });
  manager.lastTarget = { kind: "x11-window", id: "7", windowClass: "firefox" };

  assert.deepEqual(await manager.getTargetAppContext(), {
    appSignature: "firefox",
    windowTitle: "Inbox - Gmail - Mozilla Firefox",
  });
  assert.deepEqual(calls, [["xdotool", "getwindowname", "7"]]);
});

test("an AT-SPI target is named from its pid and titled from its window", async () => {
  let stdout = "";
  const SpawningSelectionManager = loadSelectionManager({
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      process.nextTick(() => {
        child.stdout.emit("data", stdout);
        child.emit("close", 0);
      });
      return child;
    },
  });
  const manager = new SpawningSelectionManager({
    clipboardManager: { resolveLinuxFastPasteBinary: () => "/tmp/linux-fast-paste" },
    textEditMonitor: {},
    platform: "linux",
    now: () => 1000,
  });
  manager._readTargetNames = async (pid) => (pid === "42" ? "chrome" : "");
  const title = "Inbox - Gmail - Google Chrome";

  stdout = `TARGET ATSPI 42\nWINDOW_TITLE_B64 ${Buffer.from(title).toString("base64")}\n`;
  manager.lastTarget = await manager._getLinuxAtspiTarget();
  assert.deepEqual(manager.lastTarget, { kind: "atspi-pid", id: "42" });
  assert.deepEqual(await manager.getTargetAppContext(), {
    appSignature: "chrome",
    windowTitle: title,
  });

  // An older helper prints no title.
  stdout = "TARGET ATSPI 42\n";
  manager.lastTarget = await manager._getLinuxAtspiTarget();
  assert.deepEqual(await manager.getTargetAppContext(), {
    appSignature: "chrome",
    windowTitle: null,
  });
  assert.equal(
    await new SelectionManager({ platform: "linux", textEditMonitor: {} }).getTargetAppContext(),
    null
  );
});

// Dictation pastes only into what has focus at paste time.
function focusManager({
  platform = "win32",
  verdict,
  isTerminal = false,
  binary = "/tmp/text-monitor",
  terminalPid = false,
  linuxTarget = { kind: "hyprland-window", id: "0x1", windowClass: "gedit", pid: 42 },
}) {
  const probes = [];
  const manager = new SelectionManager({
    clipboardManager: { isLinuxTerminalWindowClass: (windowClass) => windowClass === "kitty" },
    textEditMonitor: {
      resolveBinary: () => (binary ? { command: binary, args: [] } : null),
      _readFrontmostPid: async () => 42,
      isFocusedEditable: (...args) => {
        probes.push(args);
        return verdict === "slow" ? new Promise(() => {}) : Promise.resolve(verdict);
      },
    },
    platform,
    now: () => 1000,
  });
  manager._probeTarget = async () => ({ kind: "win-hwnd", id: "0000F00D", isTerminal });
  manager._getLinuxTarget = async () => linuxTarget;
  manager._isTerminalPid = async () => terminalPid;
  return { manager, probes };
}

test("a focused text field takes the paste, even with selected text", async () => {
  const { manager, probes } = focusManager({ verdict: "editable" });
  assert.equal(await manager.isFocusWritable(), true);
  assert.deepEqual(probes, [
    [null, 5000, { allowSelection: true, fieldContext: null, details: {}, contextTimeoutMs: 2000 }],
  ]);
});

test("no text field in focus means no paste", async () => {
  assert.equal(await focusManager({ verdict: "not_editable" }).manager.isFocusWritable(), false);
});

test("Windows refuses a focus it cannot see", async () => {
  assert.equal(await focusManager({ verdict: "unknown" }).manager.isFocusWritable(), false);
});

test("Windows gives both paste helpers 5 seconds", async () => {
  const { manager, probes } = focusManager({ verdict: "editable" });
  const targetTimeouts = [];
  manager._probeTarget = async (timeout) => targetTimeouts.push(timeout) && null;
  await manager.isFocusWritable();
  assert.deepEqual(targetTimeouts, [5000]);
  assert.equal(probes[0][1], 5000);
});

// The real calls of both helpers, with made-up programs and time.
test("Windows pastes after a slow answer, and not without one in 5 seconds", async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  t.after(() => Object.defineProperty(process, "platform", platform));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let answerMs;
  const killed = [];
  const spawn = (command) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), { end: () => {} }),
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => killed.push(command),
    });
    const answer =
      command === "field" ? "EDITABLE\n" : "TARGET F00D\nWINDOW_CLASS Notepad\nIS_TERMINAL false\n";
    setTimeout(() => {
      child.stdout.emit("data", answer);
      child.emit("close", 0);
    }, answerMs[command]);
    return child;
  };
  t.mock.method(childProcess, "spawn", spawn);
  const monitorPath = require.resolve("../../src/helpers/textEditMonitor");
  delete require.cache[monitorPath];
  t.after(() => delete require.cache[monitorPath]);
  const monitor = new (require(monitorPath))();
  monitor.resolveBinary = () => ({ command: "field", args: [] });
  const check = async (ms) => {
    answerMs = ms;
    killed.length = 0;
    let result = "waiting";
    const manager = new (loadSelectionManager({ spawn }))({
      clipboardManager: { resolveWindowsFastPasteBinary: () => "window" },
      textEditMonitor: monitor,
      platform: "win32",
      now: () => Date.now(),
    });
    manager.isFocusWritable().then((writable) => (result = writable));
    return async (passMs) => {
      t.mock.timers.tick(passMs);
      await new Promise((resolve) => setImmediate(resolve));
      return result;
    };
  };

  let pass = await check({ field: 3000, window: 3000 });
  assert.equal(await pass(2999), "waiting");
  assert.equal(await pass(1), true, "an answer after 3 s pastes");

  pass = await check({ field: 4900, window: 100 });
  assert.equal(await pass(4899), "waiting");
  assert.equal(await pass(1), true, "a field answer just in time pastes");

  pass = await check({ field: 9000, window: 9000 });
  assert.equal(await pass(4999), "waiting");
  assert.equal(await pass(1), false, "no answer in 5 s does not paste");
  assert.deepEqual(killed.sort(), ["field", "window"]);
});

test("Windows says why it refused a paste, for the log", async () => {
  for (const [reason, ms] of [
    ["timeout", 5000],
    ["not_editable", 300],
    ["no_element", 300],
  ]) {
    const { manager } = focusManager({ verdict: "unknown" });
    let now = 1000;
    manager.now = () => now;
    manager._probeTarget = async () => ({ id: "0000F00D", exeName: "editor.exe" });
    manager.textEditMonitor.isFocusedEditable = async (_target, _timeout, { details }) => {
      // The window helper answers first.
      await new Promise((resolve) => setImmediate(resolve));
      now += ms;
      Object.assign(details, { reason, step: "probe" });
      return { verdict: "unknown", context: null };
    };
    assert.deepEqual(await manager.isFocusWritable({ withContext: true }), {
      writable: false,
      context: null,
      check: { targetMs: 0, fieldMs: ms, answer: reason, step: "probe", processName: "editor.exe" },
      read: { step: "probe", reason, processName: "editor.exe", fieldContext: "unknown" },
    });
  }
});

// Each check reads the next answer: [window class, verdict, isTerminal]. The last one repeats.
function wakingManager(answers, firstCheckMs = 100) {
  const { manager, probes } = focusManager({});
  const targetTimeouts = [];
  let now = 1000;
  manager.now = () => now;
  const read = () => answers[Math.min(probes.length, answers.length) - 1];
  manager.textEditMonitor.isFocusedEditable = async (_target, timeout, { details }) => {
    probes.push(timeout);
    now += probes.length === 1 ? firstCheckMs : 100;
    const [windowClass, verdict] = read();
    details.reason = verdict;
    const context = { window: windowClass.length, before: windowClass, after: "" };
    return { verdict, context: verdict === "editable" ? context : null };
  };
  manager._probeTarget = async (timeout) => {
    targetTimeouts.push(timeout);
    await new Promise((resolve) => setImmediate(resolve));
    const [windowClass, , isTerminal = false] = read();
    return { id: windowClass.length.toString(16), windowClass, exeName: "app.exe", isTerminal };
  };
  return { manager, probes, targetTimeouts };
}
const CHROMIUM = "Chrome_WidgetWin_1";

test("Windows asks a Chromium page again until its field shows", async () => {
  const { manager, probes, targetTimeouts } = wakingManager([
    [CHROMIUM, "not_editable"],
    [CHROMIUM, "unknown"],
    [CHROMIUM, "editable"],
  ]);
  const result = await manager.isFocusWritable({ withContext: true });
  assert.equal(result.writable, true);
  assert.equal(result.context.before, CHROMIUM);
  // All checks share the 5 seconds.
  assert.deepEqual(probes, [5000, 4900, 4800]);
  assert.deepEqual(targetTimeouts, probes);
});

test("Windows refuses a Chromium page that shows no field within 900 ms after the first no", async () => {
  const { manager, probes } = wakingManager([[CHROMIUM, "not_editable"]]);
  const { writable, check } = await manager.isFocusWritable({ withContext: true });
  assert.equal(writable, false);
  assert.equal(probes.length, 10);
  assert.deepEqual([check.answer, check.fieldMs], ["not_editable", 1000]);
});

test("a slow first check in Chromium still gets a second one, inside the 5 seconds", async () => {
  for (const [firstCheckMs, timeouts, writable] of [
    [1200, [5000, 3800], true],
    [4960, [5000], false],
  ]) {
    const answers = [
      [CHROMIUM, "not_editable"],
      [CHROMIUM, "editable"],
    ];
    const { manager, probes } = wakingManager(answers, firstCheckMs);
    assert.equal((await manager.isFocusWritable({ withContext: true })).writable, writable);
    assert.deepEqual(probes, timeouts);
  }
});

test("a field in a window that comes in front during the Chromium checks takes the paste", async () => {
  const { manager } = wakingManager([
    [CHROMIUM, "not_editable"],
    ["Notepad", "editable"],
  ]);
  const result = await manager.isFocusWritable({ withContext: true });
  assert.equal(result.context?.before, "Notepad");
});

test("a window without a field that comes in front ends the Chromium checks", async () => {
  const { manager, probes } = wakingManager([
    [CHROMIUM, "not_editable"],
    ["Button", "not_editable"],
    [CHROMIUM, "editable"],
  ]);
  assert.equal((await manager.isFocusWritable({ withContext: true })).writable, false);
  assert.equal(probes.length, 2);
});

test("Windows asks only once in a terminal, a found field and a window that is not Chromium", async () => {
  for (const [answer, writable] of [
    [[CHROMIUM, "not_editable", true], true],
    [[CHROMIUM, "editable"], true],
    [["Notepad", "not_editable"], false],
  ]) {
    const { manager, probes } = wakingManager([answer, [CHROMIUM, "editable"]]);
    const result = await manager.isFocusWritable({ withContext: true });
    assert.deepEqual([result.writable, probes.length], [writable, 1], answer.join());
  }
});

test("a focused terminal takes the paste although it is not a text field", async () => {
  const { manager } = focusManager({ verdict: "not_editable", isTerminal: true });
  assert.equal(await manager.isFocusWritable(), true);
});

// The window program answers at once, the field program after fieldMs.
for (const [name, fieldMs, windows, writable, windowChecks] of [
  [
    "a slow check that began in a terminal refuses the window that is in front now",
    2000,
    ["terminal", "browser"],
    false,
    2,
  ],
  ["a slow check in a terminal still pastes", 5000, ["terminal", "terminal"], true, 2],
  [
    "a slow check in a terminal does not paste when the window can't be read again",
    2000,
    ["terminal", null],
    false,
    2,
  ],
  [
    "a normal check in a terminal asks for the window only once",
    500,
    ["terminal", "browser"],
    true,
    1,
  ],
]) {
  test(name, async () => {
    const { manager } = focusManager({});
    let now = 1000;
    let asked = 0;
    manager.now = () => now;
    manager._probeTarget = async () => {
      const window = windows[asked++];
      return window && { id: window, exeName: `${window}.exe`, isTerminal: window === "terminal" };
    };
    manager.textEditMonitor.isFocusedEditable = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      now += fieldMs;
      return "not_editable";
    };
    assert.equal(await manager.isFocusWritable(), writable);
    assert.equal(asked, windowChecks);
  });
}

test("Windows asks again when the field is in a window that is no longer in front", async () => {
  // The field program saw Slack, then the user went to another window.
  for (const [name, second, checkMs, expected] of [
    ["password", { field: false }, 100, { writable: false, answer: "not_editable", checks: 2 }],
    [
      "notepad",
      { field: true },
      100,
      { writable: true, window: "B2", before: "notepad", checks: 2 },
    ],
    [
      "terminal",
      { field: false, isTerminal: true },
      100,
      { writable: true, window: "B2", checks: 1 },
    ],
    ["notepad", { field: true }, 5000, { writable: false, answer: "focus_changed", checks: 1 }],
  ]) {
    const { manager } = focusManager({});
    let now = 1000;
    let checks = 0;
    manager.now = () => now;
    manager._probeTarget = async () => ({ id: "B2", exeName: `${name}.exe`, ...second });
    manager.textEditMonitor.isFocusedEditable = async () => {
      now += checkMs;
      const [window, before, field] = checks++ ? [0xb2, name, second.field] : [0xa1, "slack", true];
      return field
        ? { verdict: "editable", context: { window, before, after: "" } }
        : { verdict: "not_editable", context: null };
    };
    const { writable, context, check, window } = await manager.isFocusWritable({
      withContext: true,
    });
    assert.deepEqual(
      { writable, window, before: context?.before, answer: check?.answer, checks },
      { window: undefined, before: undefined, answer: undefined, ...expected },
      `${name}, ${checkMs} ms`
    );
  }
});

test("Windows reads only the window again when the user left a terminal during the check", async () => {
  const { manager, probes } = focusManager({
    verdict: { verdict: "editable", context: { window: 0xb2, before: "slack", after: "" } },
  });
  let checks = 0;
  manager._probeTarget = async () =>
    checks++ ? { id: "B2", isTerminal: false } : { id: "A1", isTerminal: true };
  const { writable, window, context } = await manager.isFocusWritable({ withContext: true });
  assert.deepEqual(
    { writable, window, before: context?.before },
    { writable: true, window: "B2", before: "slack" }
  );
  assert.deepEqual([checks, probes.length], [2, 1]);
});

test("without the probe binary the paste goes ahead as before", async () => {
  const { manager, probes } = focusManager({ verdict: "not_editable", binary: null });
  assert.equal(await manager.isFocusWritable(), true);
  assert.equal(probes.length, 0);
});

test("macOS probes the frontmost app, not the one from record start", async () => {
  const { manager, probes } = focusManager({ platform: "darwin", verdict: "not_editable" });
  assert.equal(await manager.isFocusWritable(), false);
  assert.deepEqual(probes, [
    [{ kind: "mac-pid", pid: 42 }, undefined, { allowSelection: true, fieldContext: null }],
  ]);
});

test("macOS and Linux paste when accessibility cannot see the focus", async () => {
  for (const platform of ["darwin", "linux"]) {
    const { manager } = focusManager({ platform, verdict: "unknown" });
    assert.equal(await manager.isFocusWritable(), true, platform);
  }
});

test("a slow probe counts as unknown, so the paste is not held up", async () => {
  const { manager } = focusManager({ platform: "darwin", verdict: "slow" });
  const startedAt = Date.now();
  assert.equal(await manager.isFocusWritable(), true);
  assert.ok(Date.now() - startedAt < 1500);
});

test("a macOS terminal takes the paste although it is not a text field", async () => {
  const { manager } = focusManager({
    platform: "darwin",
    verdict: "not_editable",
    terminalPid: true,
  });
  assert.equal(await manager.isFocusWritable(), true);
});

test("Linux probes the focused window's process and refuses a non-text focus", async () => {
  const { manager, probes } = focusManager({ platform: "linux", verdict: "not_editable" });
  assert.equal(await manager.isFocusWritable(), false);
  assert.equal(probes[0][0].pid, 42);
});

test("a Linux terminal window takes the paste although it is not a text field", async () => {
  const { manager } = focusManager({
    platform: "linux",
    verdict: "not_editable",
    linuxTarget: { kind: "hyprland-window", id: "0x1", windowClass: "kitty", pid: 42 },
  });
  assert.equal(await manager.isFocusWritable(), true);
});

test("Linux pastes as before when the focused window can't be read", async () => {
  const { manager, probes } = focusManager({
    platform: "linux",
    verdict: "not_editable",
    linuxTarget: null,
  });
  assert.equal(await manager.isFocusWritable(), true);
  assert.equal(probes.length, 0);
});

test("caret delivery pins the captured Windows HWND into the paste helper", async () => {
  const pastes = [];
  const manager = new SelectionManager({
    clipboardManager: {
      runClipboardOperation: (operation) => operation(),
      _pasteText: async (text, options) => {
        pastes.push({ text, options });
        return { restoreComplete: Promise.resolve() };
      },
    },
    textEditMonitor: {},
    platform: "win32",
    now: () => 1000,
  });
  manager.sessions.set("caret-session", {
    kind: "caret",
    target: { kind: "win-hwnd", id: "00001A2B" },
    expiresAt: 2000,
  });
  manager._readCurrentSelection = async () => ({ status: "editable" });

  assert.deepEqual(await manager.pasteAtCapturedTarget("caret-session", "Agent response"), {
    success: true,
  });
  assert.equal(pastes[0].options.targetWindow, "00001A2B");
});

// Replacement text typed into a shell executes on its embedded newlines, so a
// terminal target must read as no selection (standalone dictation), not as an
// editable selection.
test("a terminal target reads as no selection", async () => {
  const clipboardManager = {
    runClipboardOperation: (operation) => operation(),
    isLinuxTerminalWindowClass: (windowClass) => windowClass === "konsole",
  };
  const manager = new SelectionManager({
    clipboardManager,
    textEditMonitor: { isFocusedEditable: async () => "editable" },
    platform: "linux",
    now: () => 1000,
  });
  const terminalTarget = { kind: "kde-window", id: "9", windowClass: "konsole" };
  manager._getLinuxTarget = async () => terminalTarget;

  const result = await manager._readLinuxSelection(null);
  assert.equal(result.status, "none");
  assert.deepEqual(result.target, terminalTarget);
});

// Capture runs right after the voice assistant hotkey press, while its keys are
// often still down. A Ctrl+C sent into them copies nothing, so capture waits for
// the release and fails closed when the keys stay held.
for (const [modifiers, expectCopy] of [
  ["held", false],
  ["released", true],
  ["unknown", true],
]) {
  test(`Linux selection capture ${expectCopy ? "copies" : "sends no copy"} when modifiers are ${modifiers}`, async () => {
    let copyAttempts = 0;
    const manager = new SelectionManager({
      clipboardManager: {
        runClipboardOperation: (operation) => operation(),
        isLinuxTerminalWindowClass: () => false,
        resolveLinuxFastPasteBinary: () => "/tmp/linux-fast-paste",
        _awaitModifierRelease: async () => ({ state: modifiers, waitedMs: 0 }),
      },
      textEditMonitor: {},
      platform: "linux",
      now: () => 1000,
    });
    const target = { kind: "x11-window", id: "7", windowClass: "org.gnome.texteditor" };
    manager._getLinuxTarget = async () => target;
    manager._captureViaClipboard = async () => {
      copyAttempts += 1;
      return { status: "none", target };
    };

    const result = await manager._readLinuxSelection(null);

    assert.equal(copyAttempts, expectCopy ? 1 : 0);
    assert.deepEqual(
      result,
      expectCopy ? { status: "none", target } : { status: "unavailable", code: "modifiers_held" }
    );
  });
}

// The target was classified before the wait. If focus moved while the keys were
// held (say, to a terminal), a copy chord would reach a window nobody checked:
// a plain Ctrl+C there interrupts whatever is running.
for (const [waitedMs, focusMoved, expectCopy] of [
  [400, true, false],
  [400, false, true],
  [0, true, true],
]) {
  test(`Linux selection capture ${expectCopy ? "copies" : "sends no copy"} after a ${waitedMs} ms wait when focus ${focusMoved ? "moved" : "stayed"}`, async () => {
    let copyAttempts = 0;
    let targetReads = 0;
    const manager = new SelectionManager({
      clipboardManager: {
        runClipboardOperation: (operation) => operation(),
        isLinuxTerminalWindowClass: (windowClass) => windowClass === "konsole",
        resolveLinuxFastPasteBinary: () => "/tmp/linux-fast-paste",
        _awaitModifierRelease: async () => ({ state: "released", waitedMs }),
      },
      textEditMonitor: {},
      platform: "linux",
      now: () => 1000,
    });
    const target = { kind: "kde-window", id: "7", windowClass: "kate" };
    const terminal = { kind: "kde-window", id: "9", windowClass: "konsole" };
    manager._getLinuxTarget = async () => {
      targetReads += 1;
      return targetReads > 1 && focusMoved ? terminal : target;
    };
    manager._captureViaClipboard = async () => {
      copyAttempts += 1;
      return { status: "none", target };
    };

    const result = await manager._readLinuxSelection(null);

    assert.equal(copyAttempts, expectCopy ? 1 : 0);
    assert.equal(targetReads, waitedMs > 0 ? 2 : 1, "only a real wait pays for a second lookup");
    if (!expectCopy) assert.deepEqual(result, { status: "target_changed", code: "focus_moved" });
  });
}

// A capture that saw focus move runs the command on its own (nothing was
// checked), but a session being revalidated has a real target to protect: the
// selection edit or caret delivery is declined as a changed target.
test("a Linux session revalidation declines when focus moved during the modifier wait", async () => {
  let targetReads = 0;
  let pastes = 0;
  const manager = new SelectionManager({
    clipboardManager: {
      runClipboardOperation: (operation) => operation(),
      isLinuxTerminalWindowClass: () => false,
      resolveLinuxFastPasteBinary: () => "/tmp/linux-fast-paste",
      _awaitModifierRelease: async () => ({ state: "released", waitedMs: 400 }),
      _pasteText: async () => {
        pastes += 1;
        return { pasted: true };
      },
    },
    textEditMonitor: {},
    platform: "linux",
    now: () => 1000,
  });
  const target = { kind: "kde-window", id: "7", windowClass: "kate" };
  const other = { kind: "kde-window", id: "9", windowClass: "konsole" };
  manager._getLinuxTarget = async () => (++targetReads % 2 === 0 ? other : target);
  manager.sessions.set("edit", { kind: "selection", text: "old", target, expiresAt: 2000 });
  manager.sessions.set("caret", { kind: "caret", target, expiresAt: 2000 });

  assert.deepEqual(await manager.replaceSelectedText("edit", "new"), {
    success: false,
    code: "target_changed",
  });
  assert.deepEqual(await manager.pasteAtCapturedTarget("caret", "answer"), {
    success: false,
    code: "target_changed",
  });
  assert.equal(pastes, 0);
});

// macOS accessibility never resolves a focused element in Chromium browsers, so
// a synthetic ⌘C is the only way to tell a real selection from an empty field.
function makeMacClipboardHarness({ copyOutput = "COPY_OK 42 Dia", copied = null } = {}) {
  const writes = [];
  // The copied text only becomes visible after the helper runs; anything on the
  // clipboard beforehand is baselined as stale.
  let copySent = false;
  const clipboardManager = {
    runClipboardOperation: (operation) => operation(),
    resolveFastPasteBinary: () => "/bin/macos-fast-paste",
    isTerminalSignature: (signature) => /ghostty|iterm|terminal/i.test(signature || ""),
    _saveClipboard: () => ({ type: "text", data: "user clipboard" }),
    _restoreClipboard: () => {},
    _writeClipboardTextAll: (text) => writes.push(text),
    _readClipboardTextAll: () => {
      if (writes.length === 0) return ["user clipboard"];
      return copySent && copied !== null ? [copied, writes[0]] : [writes[0]];
    },
  };
  const manager = new SelectionManager({
    clipboardManager,
    textEditMonitor: { lastTargetPid: 42, getSelectedText: async () => ({ state: "unavailable" }) },
    platform: "darwin",
    now: () => 1000,
  });
  manager._runCopyHelper = async () => {
    copySent = true;
    return { success: true, stdout: copyOutput, stderr: "" };
  };
  return { manager, writes };
}

test("an inaccessible macOS target falls back to a synthetic copy", async () => {
  const { manager, writes } = makeMacClipboardHarness({ copied: "the selected paragraph" });
  const result = await manager.captureSelectedText();

  assert.equal(result.status, "selected");
  assert.equal(result.text, "the selected paragraph");
  assert.equal(writes.at(-1), "user clipboard");
});

test("nothing selected in an inaccessible macOS target reads as no selection", async () => {
  const { manager } = makeMacClipboardHarness({ copied: null });
  assert.equal((await manager.captureSelectedText()).status, "none");
});

test("a copy landing in a different app than expected reports the target changed", async () => {
  const { manager } = makeMacClipboardHarness({
    copyOutput: "COPY_OK 99 Some Other App",
    copied: "text from the wrong app",
  });
  assert.equal((await manager.captureSelectedText()).status, "target_changed");
});

// Replacement text typed into a shell executes on its embedded newlines, and
// terminals without an accessibility tree reach editing only via this path.
test("a macOS terminal selection reads as no selection", async () => {
  const { manager } = makeMacClipboardHarness({
    copyOutput: "COPY_OK 42 Ghostty",
    copied: "rm -rf important",
  });
  assert.equal((await manager.captureSelectedText()).status, "none");
});

// A bare caret in VS Code copies the whole line, which must never be mistaken
// for a selection and silently rewritten.
test("a macOS line copy in a line-copy editor reads as no selection", async () => {
  const { manager } = makeMacClipboardHarness({
    copyOutput: "COPY_OK 42 Code",
    copied: "const x = 1;\n",
  });
  assert.equal((await manager.captureSelectedText()).status, "none");
});

test("an unverifiable macOS field with no selection stays on the panel route", async () => {
  const { manager } = makeMacClipboardHarness({ copied: null });
  manager.textEditMonitor.isFocusedEditable = async () => "unknown";

  const result = await manager.captureSelectedText({ probeEditable: true });
  assert.equal(result.status, "none");
  assert.equal(result.sessionId, undefined);
});

test("a confirmed non-editable macOS focus stays on the panel route", async () => {
  const { manager } = makeMacClipboardHarness({ copied: null });
  manager.textEditMonitor.isFocusedEditable = async () => "not_editable";

  assert.equal((await manager.captureSelectedText({ probeEditable: true })).status, "none");
});

test("an unknown verdict in a terminal is still refused as a caret", async () => {
  const { manager } = makeMacClipboardHarness({ copyOutput: "COPY_OK 42 Ghostty", copied: null });
  manager.textEditMonitor.isFocusedEditable = async () => "unknown";

  assert.equal((await manager.captureSelectedText({ probeEditable: true })).status, "none");
});

// COPY_OK reports the app name best-effort; when it is missing, the executable
// must be resolved before an unnamed terminal can be trusted as a caret.
test("an unnamed macOS target resolves the executable before trusting a caret", async () => {
  const { manager } = makeMacClipboardHarness({ copyOutput: "COPY_OK 42", copied: null });
  manager.textEditMonitor.isFocusedEditable = async () => "editable";
  manager._readExecutablePath = async () => "/Applications/Ghostty.app/Contents/MacOS/ghostty";

  assert.equal((await manager.captureSelectedText({ probeEditable: true })).status, "none");
});

test("a caret verified after clipboard capture delivers the assistant response", async () => {
  const { manager } = makeMacClipboardHarness({ copied: null });
  const pastes = [];
  manager.textEditMonitor.isFocusedEditable = async () => "editable";
  manager.clipboardManager._pasteText = async (text, options) => {
    pastes.push({ text, options });
    return { restoreComplete: Promise.resolve() };
  };

  const capture = await manager.captureSelectedText({ probeEditable: true });
  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response"), {
    success: true,
  });
  assert.equal(pastes[0].text, "Agent response");
});

for (const { name, appName, copied } of [
  { name: "selection matches the clipboard", appName: "Dia", copied: "user clipboard" },
  { name: "selection is a full code line", appName: "Code", copied: "const value = 1;\n" },
  { name: "focus moves to an integrated terminal", appName: "Code", copied: null },
  { name: "focus moves to a browser page", appName: "Chrome", copied: null },
]) {
  test(`a verified caret stops delivery when AX becomes unknown and ${name}`, async () => {
    const { manager } = makeMacClipboardHarness({ copyOutput: `COPY_OK 42 ${appName}`, copied });
    const pastes = [];
    manager.textEditMonitor.getSelectedText = async () => ({ state: "none", editable: true });
    manager._readExecutablePath = async () => appName;
    manager.clipboardManager._pasteText = async (text) => {
      pastes.push(text);
      return { restoreComplete: Promise.resolve() };
    };
    const capture = await manager.captureSelectedText({ probeEditable: true });
    assert.equal(capture.status, "editable");

    // The app/PID is unchanged, but the focused field is no longer inspectable.
    manager.textEditMonitor.getSelectedText = async () => ({ state: "unknown" });
    manager.textEditMonitor.isFocusedEditable = async () => "unknown";

    assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response"), {
      success: false,
      code: "target_changed",
    });
    assert.deepEqual(pastes, []);
  });
}

test("an assistant answer remains available when a dormant browser has no input", async () => {
  const { createAssistantResponseDelivery, deliverAssistantResponse } =
    await import("../../src/helpers/assistantResponseDelivery.ts");
  const { manager } = makeMacClipboardHarness({ copyOutput: "COPY_OK 42 Chrome" });
  const pastes = [];
  const writes = [];
  manager.textEditMonitor.getSelectedText = async () => ({ state: "unknown" });
  manager.textEditMonitor.isFocusedEditable = async () => "unknown";
  // Posting Cmd+V succeeds even when there is no field to receive it.
  manager.clipboardManager._pasteText = async (text) => {
    pastes.push(text);
    return { restoreComplete: Promise.resolve() };
  };

  const capture = await manager.captureSelectedText({ probeEditable: true });
  const delivery = createAssistantResponseDelivery({
    autoPasteEnabled: true,
    deliverySessionId: capture.sessionId,
    restoreClipboard: true,
    allowClipboardFallback: false,
  });
  const result = await deliverAssistantResponse(delivery, "Agent response", {
    electronAPI: {
      pasteAtCapturedTarget: (...args) => manager.pasteAtCapturedTarget(...args),
      writeClipboard: async (text) => {
        writes.push(text);
        return { success: true };
      },
    },
    clipboard: {},
  });

  assert.deepEqual(result, { pasted: false, copied: true });
  assert.deepEqual(pastes, []);
  assert.deepEqual(writes, ["Agent response"]);
});

test("a failed macOS copy stays non-fatal so the command still runs", async () => {
  const { manager } = makeMacClipboardHarness({ copied: null });
  manager._runCopyHelper = async () => ({ success: false, stdout: "", stderr: "" });

  assert.deepEqual(await manager.captureSelectedText(), {
    status: "unavailable",
    code: "accessibility_unavailable",
  });
});

test("a missing copy helper stays non-fatal so the command still runs", async () => {
  const { manager } = makeMacClipboardHarness();
  manager.clipboardManager.resolveFastPasteBinary = () => null;

  assert.deepEqual(await manager.captureSelectedText(), {
    status: "unavailable",
    code: "accessibility_unavailable",
  });
});

// The clipboard fallback is macOS-only; Windows and Linux keep their own capture
// paths untouched.
test("a win32 read never reaches the macOS clipboard fallback", async () => {
  let macCalled = false;
  const manager = new SelectionManager({
    clipboardManager: {
      runClipboardOperation: (operation) => operation(),
      resolveWindowsFastPasteBinary: () => null,
    },
    textEditMonitor: { lastTargetPid: 42 },
    platform: "win32",
    now: () => 1000,
  });
  manager._readMacSelectionViaClipboard = async () => {
    macCalled = true;
    return { status: "selected", text: "wrong platform" };
  };

  const result = await manager._readCurrentSelection({ kind: "win-hwnd", id: "7" });

  assert.equal(macCalled, false);
  assert.deepEqual(result, { status: "unavailable", code: "copy_helper_unavailable" });
});

test("empty replacement output is rejected without consuming a paste", async () => {
  const { manager, pastes } = makeHarness({ selections: ["original"] });
  const capture = await manager.captureSelectedText();
  assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, ""), {
    success: false,
    code: "invalid_replacement",
  });
  assert.equal(pastes.length, 0);
});

test("a caret in a markdown-native macOS app is reported as accepting markdown", async () => {
  const { manager } = makeHarness({ selections: [{ state: "none", editable: true }] });
  manager._readExecutablePath = async () => "/Applications/Obsidian.app/Contents/MacOS/Obsidian";

  const result = await manager.captureSelectedText({ probeEditable: true });

  assert.equal(result.status, "editable");
  assert.equal(result.acceptsMarkdown, true);
});

test("a caret in a plain-text macOS app is reported as wanting plain text", async () => {
  const { manager } = makeHarness({ selections: [{ state: "none", editable: true }] });
  manager._readExecutablePath = async () =>
    "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit";

  const result = await manager.captureSelectedText({ probeEditable: true });

  assert.equal(result.status, "editable");
  assert.equal(result.acceptsMarkdown, false);
});

test("an unreadable pid defaults the caret to plain text", async () => {
  const { manager } = makeHarness({ selections: [{ state: "none", editable: true }] });
  manager._readExecutablePath = async () => "";

  const result = await manager.captureSelectedText({ probeEditable: true });

  assert.equal(result.status, "editable");
  assert.equal(result.acceptsMarkdown, false);
});

test("Windows and Linux caret targets are judged by the identity they already carry", async () => {
  const { manager } = makeHarness();
  manager._readExecutablePath = async () => {
    throw new Error("must not spawn ps for a target that names its app");
  };

  assert.equal(
    await manager._targetAcceptsMarkdown({
      kind: "win-hwnd",
      id: "00001A2B",
      exeName: "Obsidian.exe",
      windowClass: "Chrome_WidgetWin_1",
    }),
    true
  );
  assert.equal(
    await manager._targetAcceptsMarkdown({
      kind: "win-hwnd",
      id: "00001A2B",
      exeName: "WINWORD.EXE",
    }),
    false
  );
  assert.equal(
    await manager._targetAcceptsMarkdown({
      kind: "x11-window",
      id: "0x1",
      windowClass: "md.obsidian.obsidian",
    }),
    true
  );
  assert.equal(await manager._targetAcceptsMarkdown(null), false);
});

test("a Linux AT-SPI target resolves its executable like the terminal check does", async () => {
  const { manager } = makeHarness();
  manager._readExecutablePath = async (pid) => (pid === 77 ? "obsidian" : "");

  assert.equal(await manager._targetAcceptsMarkdown({ kind: "atspi-pid", id: 77 }), true);
  assert.equal(await manager._targetAcceptsMarkdown({ kind: "atspi-pid", id: 78 }), false);
});

test("a paste declined by a changed target logs the code and the probe verdict", async () => {
  logged.length = 0;
  const { manager } = makeHarness({
    selections: [
      { state: "none", editable: true },
      { state: "selected", text: "new selection" },
    ],
  });
  const capture = await manager.captureSelectedText({ probeEditable: true });
  await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response");

  assert.equal(declines().length, 1);
  const [entry] = declines();
  assert.equal(entry.level, "info");
  assert.equal(entry.scope, "clipboard");
  assert.equal(entry.meta.code, "target_changed");
  assert.equal(entry.meta.platform, "darwin");
  assert.equal(entry.meta.sessionFound, true);
  assert.equal(entry.meta.sessionKind, "caret");
  assert.equal(entry.meta.probeStatus, "selected");
});

test("a paste against a missing or expired session logs session_expired", async () => {
  logged.length = 0;
  const { manager, pastes } = makeHarness();

  assert.deepEqual(await manager.pasteAtCapturedTarget("missing-session", "Agent response"), {
    success: false,
    code: "session_expired",
  });
  assert.equal(pastes.length, 0);
  const [entry] = declines();
  assert.equal(entry.meta.code, "session_expired");
  assert.equal(entry.meta.sessionFound, false);
});

test("a selection session offered as a caret target logs its kind", async () => {
  logged.length = 0;
  const { manager } = makeHarness({ selections: ["some selected text"] });
  const capture = await manager.captureSelectedText();

  assert.equal(
    (await manager.pasteAtCapturedTarget(capture.sessionId, "x")).code,
    "session_expired"
  );
  const [entry] = declines();
  assert.equal(entry.meta.sessionFound, true);
  assert.equal(entry.meta.sessionKind, "selection");
});

test("empty text logs invalid_replacement before any clipboard work", async () => {
  logged.length = 0;
  const { manager, pastes } = makeHarness();

  assert.deepEqual(await manager.pasteAtCapturedTarget("any-session", ""), {
    success: false,
    code: "invalid_replacement",
  });
  assert.equal(pastes.length, 0);
  assert.equal(declines()[0].meta.code, "invalid_replacement");
});

test("a paste the clipboard helper reports as not pasted logs paste_failed", async () => {
  logged.length = 0;
  const { manager } = makeHarness({
    selections: [
      { state: "none", editable: true },
      { state: "none", editable: true },
    ],
    pasteResult: { pasted: false, restoreComplete: Promise.resolve() },
  });
  const capture = await manager.captureSelectedText({ probeEditable: true });

  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response"), {
    success: false,
    code: "paste_failed",
  });
  const [entry] = declines();
  assert.equal(entry.meta.code, "paste_failed");
  assert.equal(entry.meta.probeStatus, "editable");
});

// The field context: text around the cursor, read with the focus probe.
const fieldRead = (extra = {}) => ({
  pid: 42,
  window: 0xf00d,
  before: "Can you send me the ",
  selected: "",
  after: " before lunch?",
  atStart: true,
  atEnd: true,
  ...extra,
});

test("record start never reads a terminal", async () => {
  const windows = focusManager({ verdict: { verdict: "editable", context: fieldRead() } });
  windows.manager.lastTarget = { kind: "win-hwnd", id: "0000F00D", isTerminal: true };
  const details = {};
  assert.deepEqual(await windows.manager.readFieldContext(details), { status: "terminal" });
  assert.equal(details.reason, "terminal");
  assert.equal(windows.probes.length, 0);

  const linux = focusManager({
    platform: "linux",
    verdict: { verdict: "editable", context: fieldRead() },
  });
  linux.manager.lastTarget = { kind: "hyprland-window", id: "0x1", windowClass: "kitty", pid: 42 };
  assert.deepEqual(await linux.manager.readFieldContext(), { status: "terminal" });
  assert.equal(linux.probes.length, 0);

  const mac = focusManager({
    platform: "darwin",
    terminalPid: true,
    verdict: { verdict: "editable", context: fieldRead() },
  });
  mac.manager.textEditMonitor.lastTargetPid = 42;
  assert.deepEqual(await mac.manager.readFieldContext(), { status: "terminal" });
  assert.equal(mac.probes.length, 0);
});

test("record start keeps the context only for the captured window", async () => {
  const { manager, probes } = focusManager({
    verdict: { verdict: "editable", context: fieldRead() },
  });
  manager.lastTarget = { kind: "win-hwnd", id: "0000F00D", isTerminal: false };
  assert.deepEqual(await manager.readFieldContext(), fieldRead());
  assert.deepEqual(probes[0][2], {
    allowSelection: true,
    fieldContext: { before: 600, after: 300 },
    details: { step: "read", processName: undefined },
  });

  manager.lastTarget = { kind: "win-hwnd", id: "0000BEEF", isTerminal: false };
  assert.deepEqual(await manager.readFieldContext(), { status: "changed" });

  const linux = focusManager({
    platform: "linux",
    verdict: { verdict: "editable", context: fieldRead({ pid: 77 }) },
  });
  linux.manager.lastTarget = { kind: "hyprland-window", id: "0x1", windowClass: "gedit", pid: 42 };
  assert.deepEqual(await linux.manager.readFieldContext(), { status: "changed" });

  // The helper prints -1 when it can't tell which app owns the active window.
  for (const [pid, expected] of [
    [42, fieldRead()],
    [-1, { status: "changed" }],
  ]) {
    const read = focusManager({
      platform: "linux",
      verdict: { verdict: "editable", context: fieldRead({ pid }) },
    });
    read.manager.lastTarget = { kind: "hyprland-window", id: "0x1", windowClass: "gedit", pid: 42 };
    assert.deepEqual(await read.manager.readFieldContext(), expected);
  }
});

test("an unknown focus is not a confirmed non-editable field", async () => {
  const { manager } = focusManager({ verdict: { verdict: "unknown", context: null } });
  manager.lastTarget = { kind: "win-hwnd", id: "0000F00D", exeName: "editor.exe" };
  const details = {};
  assert.deepEqual(await manager.readFieldContext(details), { status: "unknown" });
  assert.equal(details.processName, "editor.exe");
});

test("record start without a target or a text field reads nothing", async () => {
  const { manager, probes } = focusManager({
    verdict: { verdict: "editable", context: fieldRead() },
  });
  const details = {};
  assert.deepEqual(await manager.readFieldContext(details), { status: "unknown" });
  assert.equal(details.reason, "no_target");
  assert.equal(probes.length, 0);
  const missing = focusManager({ binary: null });
  await missing.manager.readFieldContext(details);
  assert.equal(details.reason, "unavailable");
  const notText = focusManager({ verdict: { verdict: "not_editable", context: null } });
  notText.manager.lastTarget = { kind: "win-hwnd", id: "0000F00D", isTerminal: false };
  assert.deepEqual(await notText.manager.readFieldContext(), { status: "not_editable" });
  const old = focusManager({ verdict: { verdict: "editable", context: null } });
  old.manager.lastTarget = { kind: "win-hwnd", id: "0000F00D", isTerminal: false };
  assert.deepEqual(await old.manager.readFieldContext(details), { status: "unknown" });
  assert.equal(details.reason, "missing_header");
});

test("paste time keeps a context only for a non-terminal in the same window", async () => {
  const same = focusManager({ verdict: { verdict: "editable", context: fieldRead() } });
  const check = { targetMs: 0, fieldMs: 0 };
  assert.deepEqual(await same.manager.isFocusWritable({ withContext: true }), {
    writable: true,
    context: fieldRead(),
    window: "0000F00D",
    read: { fieldContext: "ok", step: "read", processName: undefined },
    check,
  });
  assert.deepEqual(same.probes[0][2], {
    allowSelection: true,
    fieldContext: { before: 80, after: 40 },
    details: {},
    contextTimeoutMs: 2000,
  });

  const terminal = focusManager({
    isTerminal: true,
    verdict: { verdict: "editable", context: fieldRead() },
  });
  assert.deepEqual(await terminal.manager.isFocusWritable({ withContext: true }), {
    writable: true,
    context: null,
    window: "0000F00D",
    read: { fieldContext: "terminal", reason: "terminal", processName: undefined },
    check,
  });

  // The window program gave no answer, but the field program did.
  same.manager._probeTarget = async () => null;
  assert.deepEqual(await same.manager.isFocusWritable({ withContext: true }), {
    writable: true,
    context: null,
    window: "f00d",
    read: { fieldContext: "unknown", reason: "no_target", processName: undefined },
    check,
  });
});

test("macOS and Linux check a terminal before reading at paste time", async () => {
  const mac = focusManager({
    platform: "darwin",
    terminalPid: true,
    verdict: { verdict: "editable", context: fieldRead() },
  });
  assert.deepEqual(await mac.manager.isFocusWritable({ withContext: true }), {
    writable: true,
    context: null,
  });
  assert.equal(mac.probes.length, 0);

  const linux = focusManager({
    platform: "linux",
    verdict: { verdict: "editable", context: fieldRead() },
  });
  assert.deepEqual(await linux.manager.isFocusWritable({ withContext: true }), {
    writable: true,
    context: fieldRead(),
  });
});
