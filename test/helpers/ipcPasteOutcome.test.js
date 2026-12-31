const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();
const listeners = new Map();
const dictionaryEvents = [];
const warnings = [];

const electronStub = {
  app: {
    getPath: () => "/tmp",
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: (channel, fn) => listeners.set(channel, fn),
    removeHandler: () => {},
  },
  net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }
    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithElectronStub(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath && request === "./debugLogger") {
    return new Proxy(
      {},
      {
        get: (_, key) =>
          key === "appendDictionaryEdit"
            ? (event) => dictionaryEvents.push(event)
            : key === "warn"
              ? (...args) => warnings.push(args)
              : () => {},
      }
    );
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (_target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

let target;
test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  target = {
    sessionId: "test-session",
    _getDictionarySafe: Ctor.prototype._getDictionarySafe,
    _autoLearnEnabled: false,
    textEditMonitor: null,
    selectionManager: null,
  };
  Ctor.prototype.setupHandlers.call(
    new Proxy(target, {
      get: (value, property) => (property in value ? value[property] : anything()),
    })
  );
  assert.ok(handlers.get("paste-text"), "paste-text must be registered");
});

test.after(() => {
  Module._load = originalLoad;
});

test("paste-text reports pasted only after the clipboard paste completes", async () => {
  const pastes = [];
  target.windowManager = {};
  target.clipboardManager = {
    pasteText: async (text, options) => {
      pastes.push({ text, options });
    },
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "normal transcript");

  assert.deepEqual(result, { success: true, pasted: true });
  assert.equal(pastes.length, 1);
});

test("paste-text preserves a clipboard-only fallback as not pasted", async () => {
  target.windowManager = {};
  target.clipboardManager = {
    pasteText: async () => ({ pasted: false, clipboardCopied: true }),
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "manual transcript", {
    allowClipboardFallback: true,
  });

  assert.deepEqual(result, { success: true, pasted: false, clipboardCopied: true });
});

// First in this file, since a later test loads the spell check.
test("paste-text pastes before the spell check is loaded", async (t) => {
  assert.equal(require("../../src/utils/correctionLearner").fieldWordChecks(), null);
  const field = { ...fieldAt("I ragazzi ", " finito presto."), selected: "ha" };
  assert.equal((await pasteFitted(t, "Hanno.", { fitToField: true }, field)).pasted, "Hanno");
  for (const before of ["Hi, ", "I sent the mail, "]) {
    const { pasted } = await pasteFitted(
      t,
      "But it is late.",
      { fitToField: true },
      fieldAt(before, "")
    );
    assert.equal(pasted, "But it is late. ");
  }
});

test("paste-text on Linux hands back the keyboard the assistant panel took before pasting", async () => {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    for (const [platform, expected] of [
      ["linux", ["blur", "return", "paste"]],
      ["win32", ["blur", "paste"]],
    ]) {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      const order = [];
      target.windowManager = {
        mainWindow: {
          isDestroyed: () => false,
          isFocused: () => true,
          blur: () => order.push("blur"),
        },
        // blur() leaves X focus on the Linux pill, so the paste would land in
        // the panel instead of the user's app.
        returnLinuxKeyboardFocus: () => order.push("return"),
      };
      target.clipboardManager = {
        pasteText: async () => {
          order.push("paste");
        },
      };

      await handlers.get("paste-text")({ sender: { id: 1 } }, "dictated with the panel open");

      assert.deepEqual(order, expected, platform);
    }
  } finally {
    Object.defineProperty(process, "platform", original);
  }
});

test("paste-text tells the renderer why a paste was held back", async () => {
  target.windowManager = {};
  target.clipboardManager = {
    pasteText: async () => ({ pasted: false, reason: "modifiers-held" }),
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "held transcript");

  assert.deepEqual(result, { success: true, pasted: false, reason: "modifiers-held" });
});

for (const [what, options] of [
  ["a dictation", { fitToField: true, recordingId: "made-up-id" }],
  ["paste last", { fitToField: true }],
]) {
  test(`${what} goes only to the checked window, and another one gets a line in the log`, async (t) => {
    t.after(() => {
      target.selectionManager = null;
    });
    const windows = [];
    target.windowManager = {};
    target.selectionManager = {
      isFocusWritable: async () => ({ writable: true, context: null, window: "0000F00D" }),
    };
    target.clipboardManager = {
      pasteText: async (_text, { onlyWindow }) => {
        windows.push(onlyWindow);
        return {
          pasted: false,
          clipboardCopied: true,
          reason: "other-window",
          processName: "slack.exe",
        };
      },
    };
    warnings.length = 0;

    const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "private text", options);

    assert.deepEqual(windows, ["0000F00D"]);
    assert.deepEqual(result, {
      success: true,
      pasted: false,
      clipboardCopied: true,
      reason: "other-window",
    });
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][0], "Another window came to the front, paste skipped");
    assert.equal(warnings[0][1].processName, "slack.exe");
    assert.doesNotMatch(JSON.stringify(warnings), /private text/);
  });
}

test("paste-text skips the paste when no text field has focus now", async (t) => {
  t.after(() => {
    target.selectionManager = null;
  });
  target.windowManager = {};
  target.selectionManager = { isFocusWritable: async () => false };
  target.clipboardManager = {
    pasteText: async () => assert.fail("must not paste without a text field in focus"),
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "kept in history");

  assert.deepEqual(result, { success: true, pasted: false, reason: "no-text-field" });
});

test("a refused paste leaves one warning with the checks and no text", async (t) => {
  t.after(() => {
    target.selectionManager = null;
  });
  const recordingId = "b1946ac9-2492-4d23-8f3c-4b1a2c3d4e5f";
  const check = { targetMs: 90, fieldMs: 2000, answer: "timeout", processName: "editor.exe" };
  target.windowManager = {};
  target.selectionManager = {
    isFocusWritable: async () => ({ writable: false, context: null, check }),
  };
  target.clipboardManager = { pasteText: async () => assert.fail("must not paste") };
  warnings.length = 0;

  await handlers.get("paste-text")({ sender: { id: 1 } }, "secret words", {
    fitToField: true,
    recordingId,
  });

  assert.equal(warnings.length, 1);
  const { focusCheckMs, ...meta } = warnings[0][1];
  assert.equal(typeof focusCheckMs, "number");
  assert.deepEqual(meta, { recordingId, reason: "no-text-field", ...check });
  assert.doesNotMatch(JSON.stringify(warnings), /secret/);
});

test("the timing log splits a paste into check, helper and rest", async (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "only-whispers-paste-timing-"));
  const getPath = electronStub.app.getPath;
  electronStub.app.getPath = () => userData;
  t.after(() => {
    electronStub.app.getPath = getPath;
    target.selectionManager = null;
    fs.rmSync(userData, { recursive: true, force: true });
  });
  const sender = { id: 1 };
  target.windowManager = { mainWindow: { isDestroyed: () => true, webContents: sender } };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let writable = true;
  target.selectionManager = {
    isFocusWritable: () =>
      wait(30).then(() => ({ writable, context: null, check: { targetMs: 9, fieldMs: 28 } })),
  };
  target.clipboardManager = { pasteText: () => wait(60) };
  const file = path.join(userData, "logs", "dictation-timing.jsonl");
  const paste = async (recordingId, loggedId = recordingId) => {
    fs.rmSync(file, { force: true });
    await handlers.get("paste-text")({ sender }, "secret words", { fitToField: true, recordingId });
    const entry = { recordingId: loggedId, delivery: "paste", pasteMs: 500 };
    listeners.get("log-dictation-timing")({ sender }, entry);
    while (!fs.existsSync(file) || !fs.statSync(file).size) await wait(5);
    return JSON.parse(fs.readFileSync(file, "utf8"));
  };
  const first = "b1946ac9-2492-4d23-8f3c-4b1a2c3d4e5f";
  const second = "c1946ac9-2492-4d23-8f3c-4b1a2c3d4e5f";

  const row = await paste(first);
  assert.ok(row.focusCheckMs >= 25 && row.pasteHelperMs >= 55, JSON.stringify(row));
  assert.equal(row.focusCheckMs + row.pasteHelperMs + row.pasteRestMs, row.pasteMs);
  assert.deepEqual([row.focusWindowMs, row.focusFieldMs], [9, 28]);

  // Another recording's paste says nothing about this one.
  assert.equal("focusCheckMs" in (await paste(first, second)), false);

  writable = false;
  const refused = await paste(second);
  assert.equal(refused.pasteHelperMs, 0);
  assert.equal(refused.focusCheckMs + refused.pasteRestMs, refused.pasteMs);
  assert.deepEqual([refused.focusWindowMs, refused.focusFieldMs], [9, 28]);
});

test("a text with a slow check stays before a newer text", async (t) => {
  t.after(() => {
    target.selectionManager = null;
  });
  const pasted = [];
  target.windowManager = {};
  target.clipboardManager = { pasteText: async (text) => void pasted.push(text.trim()) };
  let answerOld;
  target.selectionManager = {
    isFocusWritable: () =>
      answerOld
        ? Promise.resolve({ writable: true, context: null })
        : new Promise((resolve) => {
            answerOld = () => resolve({ writable: true, context: null });
          }),
  };
  const paste = (text) =>
    handlers.get("paste-text")({ sender: { id: 1 } }, text, { fitToField: true });

  const old = paste("old text");
  const newer = paste("new text");
  await new Promise((resolve) => setImmediate(resolve));
  answerOld();
  await Promise.all([old, newer]);
  assert.deepEqual(pasted, ["old text", "new text"]);
});

// The renderer can be slow to answer a refusal. The newer paste can run by then.
test("a refused old text never gets into the paste of a newer dictation", async (t) => {
  t.after(() => {
    target.selectionManager = null;
  });
  const ClipboardManager = require("../../src/helpers/clipboard");
  const clipboardManager = Object.create(ClipboardManager.prototype);
  clipboardManager.pasteQueue = Promise.resolve();
  let clipboard = "";
  const pasted = [];
  let pressPaste;
  clipboardManager._pasteText = async (text) => {
    clipboard = text;
    await new Promise((resolve) => (pressPaste = resolve));
    pasted.push(clipboard);
  };
  clipboardManager.writeClipboard = async (text) => {
    clipboard = text;
    return { success: true };
  };
  target.clipboardManager = clipboardManager;
  target.windowManager = {};
  let refuseOld;
  target.selectionManager = {
    isFocusWritable: () =>
      refuseOld
        ? Promise.resolve({ writable: true, context: null })
        : new Promise((resolve) => {
            refuseOld = () => resolve({ writable: false, context: null });
          }),
  };
  const paste = (text) =>
    handlers.get("paste-text")({ sender: { id: 1 } }, text, { fitToField: true });
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  const old = paste("old text");
  const newer = paste("new text");
  await settled();
  refuseOld();
  assert.deepEqual(await old, { success: true, pasted: false, reason: "no-text-field" });
  await settled();
  // The renderer now keeps the old text on the clipboard, in the middle of the new paste.
  const kept = handlers.get("write-clipboard")({ sender: { id: 1 } }, "old text");
  await settled();
  pressPaste();
  assert.equal((await newer).pasted, true);
  await kept;
  assert.equal(pasted.length, 1);
  assert.match(pasted[0], /^new text/);
  assert.equal(clipboard, "old text");
});

test("paste-text does not schedule AutoLearn monitoring after a clipboard-only fallback", async (t) => {
  const originalSetTimeout = global.setTimeout;
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    target._autoLearnEnabled = false;
    target.textEditMonitor = null;
  });
  global.setTimeout = (callback) => {
    callback();
    return 1;
  };
  const monitored = [];
  target._autoLearnEnabled = true;
  target.textEditMonitor = {
    lastTargetPid: 42,
    startMonitoring: (...args) => monitored.push(args),
  };
  target.windowManager = {};
  target.clipboardManager = {
    pasteText: async () => ({ pasted: false }),
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "manual transcript", {
    allowClipboardFallback: true,
  });

  assert.deepEqual(result, { success: true, pasted: false });
  assert.deepEqual(monitored, []);
});

test("paste-text serializes only a copied Accessibility denial and skips AutoLearn", async (t) => {
  const originalTimeout = global.setTimeout;
  t.after(() => {
    global.setTimeout = originalTimeout;
    target._autoLearnEnabled = false;
    target.textEditMonitor = null;
  });
  let scheduled = 0;
  global.setTimeout = () => {
    scheduled += 1;
    return 1;
  };
  target._autoLearnEnabled = true;
  target.textEditMonitor = {
    startMonitoring: () => assert.fail("must not monitor denial"),
  };
  target.windowManager = {};
  target.clipboardManager = {
    pasteText: async (_text, options) => {
      assert.equal(options.silentAccessibilityCheck, true);
      throw Object.assign(new Error("internal detail"), {
        code: "ACCESSIBILITY_PERMISSION_REQUIRED",
        clipboardCopied: true,
      });
    },
  };
  assert.deepEqual(
    await handlers.get("paste-text")({ sender: {} }, "final text", {
      silentAccessibilityCheck: false,
    }),
    {
      success: false,
      pasted: false,
      code: "ACCESSIBILITY_PERMISSION_REQUIRED",
      clipboardCopied: true,
    }
  );
  assert.equal(scheduled, 0);
});

test("paste-text preserves rejection for generic errors and unconfirmed clipboard writes", async () => {
  target.windowManager = {};
  for (const error of [
    new Error("accessibility mentioned in an unrelated failure"),
    Object.assign(new Error("not copied"), { code: "ACCESSIBILITY_PERMISSION_REQUIRED" }),
  ]) {
    target.clipboardManager = {
      pasteText: async () => {
        throw error;
      },
    };
    await assert.rejects(
      handlers.get("paste-text")({ sender: {} }, "text"),
      (thrown) => thrown === error
    );
  }
});

test("Accessibility settings opens the macOS system pane and reports launch failure", async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin" });
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    delete electronStub.shell.openExternal;
  });
  const urls = [];
  electronStub.shell.openExternal = async (url) => {
    urls.push(url);
  };
  assert.deepEqual(await handlers.get("open-accessibility-settings")(), { success: true });
  assert.deepEqual(urls, [
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  ]);
  electronStub.shell.openExternal = async () => {
    throw new Error("launch failed");
  };
  assert.deepEqual(await handlers.get("open-accessibility-settings")(), {
    success: false,
    error: "launch failed",
  });
});

test("dictionary Undo and manual removal last for the current paste", async (t) => {
  const Ctor = require(handlersModulePath);
  Object.setPrototypeOf(target, Ctor.prototype);
  const words = new Set();
  const offers = [];
  const webContents = {
    send(channel, offer) {
      if (channel === "corrections-learned") offers.push(offer);
    },
  };
  const mainWindow = { isDestroyed: () => false, isFocused: () => false, webContents };
  t.mock.method(electronStub.BrowserWindow, "getAllWindows", () => [mainWindow]);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  target.windowManager = { mainWindow, showDictationPanel() {} };
  target.clipboardManager = { pasteText: async () => ({ pasted: true }) };
  target.databaseManager = {
    getDictionary: () => [...words],
    library: {
      learn(add) {
        for (const word of add) words.add(word);
        return { success: true, words: [...words], d: "1", undo: add };
      },
      undoLearned(remove) {
        return this.desktopDictionary({ remove });
      },
      desktopDictionary({ remove }) {
        const removed = remove.filter((word) => words.delete(word)).length;
        return { success: true, removed, words: [...words], d: "2" };
      },
    },
  };
  const monitor = Object.assign(new EventEmitter(), {
    startMonitoring(originalText) {
      this.currentOriginalText = originalText;
    },
    stopMonitoring() {
      this.currentOriginalText = null;
    },
  });
  target.textEditMonitor = monitor;
  target._setupTextEditMonitor();
  target._autoLearnEnabled = true;
  target._retentionSettingsSynced = true;
  target._retentionSettings = { dataRetentionEnabled: true };
  const sender = { sender: webContents };
  const originalText = "Meet Supabass about Voxtrel after lunch";
  const startPaste = async () => {
    await handlers.get("paste-text")(sender, originalText);
    t.mock.timers.tick(500);
  };
  const edit = (newFieldValue) => {
    monitor.emit("text-edited", { originalText, newFieldValue });
    t.mock.timers.tick(1500);
  };
  await startPaste();
  edit("Meet Supabase about Voxtrel after lunch");
  const first = offers[0];
  assert.deepEqual(first.words, ["Supabase"]);
  await handlers.get("undo-learned-corrections")(sender, first.words, first.pasteId);
  edit("Meet Supabase about Voxtral after lunch");
  assert.equal(
    words.has("Supabase"),
    false,
    "an undone word must stay removed after the next edit"
  );
  assert.deepEqual(offers[1].words, ["Voxtral"]);
  listeners.get("dictionary-toast-ended")(sender, first.pasteId, ["Voxtral"], "closed");
  assert.ok(words.has("Voxtral"), "closing the notice keeps the word");
  await handlers.get("db-apply-dictionary-changes")(sender, { remove: ["Voxtral"] });
  edit("Meet Supabase about Voxtral after lunch tomorrow");
  assert.deepEqual([...words], []);
  assert.equal(offers.length, 2);
  const event = (name) => dictionaryEvents.find((entry) => entry.event === name);
  assert.equal(event("added").candidates[0], event("undone").candidates[0]);
  assert.deepEqual(event("undone").candidates, event("repeat-suppressed").candidates);
  assert.deepEqual(event("removed-in-dictionary").candidates, event("toast-closed").candidates);
  assert.ok(dictionaryEvents.every((entry) => entry.pasteId === first.pasteId));
  assert.equal(
    dictionaryEvents.filter((entry) => entry.event === "edit-checked").at(-1).editNumber,
    3
  );
  assert.doesNotMatch(JSON.stringify(dictionaryEvents), /Supabase|Supabass|Voxtral|lunch/i);

  // A new paste may contain a genuine correction of the same word.
  monitor.emit("text-edited", {
    originalText,
    newFieldValue: "Meet Supa about Voxtrel after lunch",
  });
  await startPaste();
  t.mock.timers.tick(1500);
  assert.equal(offers.length, 2, "pending edits must stay with their original paste");
  edit("Meet Supabase about Voxtrel after lunch");
  const latest = offers.at(-1);
  assert.notEqual(latest.pasteId, first.pasteId);
  assert.deepEqual(latest.words, first.words);
  listeners.get("dictionary-toast-ended")(sender, latest.pasteId, latest.words, "timed-out");
  assert.ok(event("toast-timed-out"));
  const logLength = dictionaryEvents.length;
  target._retentionSettings.dataRetentionEnabled = false;
  edit("Meet Supabase about Voxtral after lunch");
  assert.ok(words.has("Voxtral"));
  assert.equal(dictionaryEvents.length, logLength, "history off stops the diagnostics");
  await handlers.get("paste-text")(sender, originalText);
  await handlers.get("db-apply-dictionary-changes")(sender, { remove: ["Supabase"] });
  t.mock.timers.tick(500);
  edit("Meet Supabase about Voxtrel after lunch");
  assert.equal(words.has("Supabase"), false, "a removal while the monitor starts must stick");
});

test("Windows logs both field reads and the case decision for the same recording", async (t) => {
  require("../../src/utils/correctionLearner").getSpellCheck();
  const SelectionManager = require("../../src/helpers/selectionManager");
  const TextEditMonitor = require("../../src/helpers/textEditMonitor");
  const { append } = require("../../src/helpers/startTimingLog");
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "field-reads-"));
  t.mock.method(electronStub.app, "getPath", () => userData);
  t.after(() => {
    target.selectionManager = null;
    fs.rmSync(userData, { recursive: true, force: true });
  });
  const sender = { mainFrame: {} };
  target.windowManager = { mainWindow: { isDestroyed: () => true, webContents: sender } };
  const monitor = new TextEditMonitor();
  const header = "EDITABLE\nFIELD_CONTEXT 1\nPID 42\nWINDOW F00D\n";
  let output =
    header +
    "STEP end_caret\nRANGES 1 0\nBOUNDS 1 1\nCARET previous_compare\nREFUSED 1 0\nUNKNOWN\n";
  monitor.resolveBinary = () => ({
    command: process.execPath,
    args: ["-e", `process.stdout.write(${JSON.stringify(output)})`, "--"],
  });
  // Give the simulated Windows probe a valid target on all three test hosts.
  const probe = monitor.isFocusedEditable.bind(monitor);
  monitor.isFocusedEditable = (_, ...args) => probe({ kind: "mac-pid", pid: 42 }, ...args);
  const manager = new SelectionManager({
    platform: "win32",
    textEditMonitor: monitor,
    clipboardManager: {},
  });
  manager.lastTarget = { id: "F00D", exeName: "editor.exe" };
  manager._probeTarget = async () => manager.lastTarget;
  target.selectionManager = manager;
  const pastes = [];
  target.clipboardManager = { pasteText: async (text) => pastes.push(text) };
  const recordingId = crypto.randomUUID();
  const read = await handlers.get("capture-field-context")(
    { sender, senderFrame: sender.mainFrame },
    recordingId
  );
  assert.equal(read.status, "unknown");
  const paste = () =>
    handlers.get("paste-text")({ sender }, "But it is late.", { fitToField: true, recordingId });
  await paste();
  output = "EDITABLE\n"; // A helper from before field reads.
  await paste();
  for (const before of ["I sent the mail, ", "I sent the mail. "]) {
    output =
      header + `BEFORE_B64 ${Buffer.from(before).toString("base64")}\nAFTER_B64 \nAT_END 1\n`;
    await paste();
  }
  const b64 = (text) => Buffer.from(text).toString("base64");
  output =
    header +
    "RANGES 1 0\nBOUNDS 1 -1\n" +
    `BEFORE_B64 ${b64("I ragazzi ")}\nSELECTED_B64 ${b64("ha")}\nAFTER_B64 ${b64(" finito presto.")}\n`;
  await handlers.get("paste-text")({ sender }, "Hanno.", { fitToField: true, recordingId });
  output = output.replace("RANGES 1 0", "RANGES 2 0");
  await handlers.get("paste-text")({ sender }, "Hanno.", { fitToField: true, recordingId });
  output = "NOT_EDITABLE\n";
  await paste();
  await append(path.join(userData, "flush"), {}); // Wait for pending log writes.
  const log = fs.readFileSync(path.join(userData, "logs", "field-context.jsonl"), "utf8");
  assert.doesNotMatch(log, /mail|late|ragazzi|finito|[Hh]anno|BEFORE_B64|SELECTED_B64/);
  const rows = log
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    rows.map((r) => r.phase),
    ["start", "paste", "paste", "paste", "paste", "paste", "paste", "paste"]
  );
  assert.ok(rows.every((r) => r.recordingId === recordingId && r.ms >= 0 && r.atEpochMs > 0));
  for (const row of rows.slice(0, 2)) {
    assert.equal(row.caretCheck, "previous_compare");
    assert.equal(row.reason, "unavailable");
    assert.equal(row.fieldContext, "unknown");
  }
  assert.equal(rows[2].step, "missing_header");
  assert.equal(rows[5].fieldContext, "ok");
  assert.equal(rows[5].position, "mid_sentence");
  assert.equal(rows[5].selectedChars, 2);
  assert.ok(rows.slice(1).every((r) => r.focusFieldMs >= 0 && r.focusWindowMs >= 0));
  assert.deepEqual(
    rows.slice(1).map((r) => [r.firstLetter, r.letterReason]),
    [
      ["undecided", "no_context"],
      ["undecided", "no_context"],
      ["lowered", "continuation"],
      ["kept", "not_continuation"],
      ["lowered", "lowercase_selection"],
      ["undecided", "other_language"],
      ["undecided", "no_field"],
    ]
  );
  assert.deepEqual(pastes, [
    "But it is late. ",
    "But it is late. ",
    "but it is late. ",
    "But it is late. ",
    "hanno",
    "Hanno",
  ]);
});

// The paste fit: the same focus probe reads a little text around the cursor.
async function pasteFitted(t, text, options, context) {
  const pastes = [];
  const checks = [];
  t.after(() => {
    target.selectionManager = null;
  });
  target.windowManager = {};
  target.selectionManager = {
    isFocusWritable: async (check) => {
      checks.push(check);
      return check.withContext ? { writable: true, context } : true;
    },
  };
  target.clipboardManager = { pasteText: async (pasted) => pastes.push(pasted) };
  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, text, options);
  assert.deepEqual(result, { success: true, pasted: true });
  return { pasted: pastes[0], checks };
}
const fieldAt = (before, after) => ({
  pid: 1,
  before,
  selected: "",
  after,
  atStart: true,
  atEnd: true,
});

test("paste-text fits the first letter, spacing and a final period to the current field", async (t) => {
  const { pasted, checks } = await pasteFitted(
    t,
    "Design.",
    { fitToField: true },
    fieldAt("Send it to the", " team.")
  );
  assert.equal(pasted, " design");
  assert.deepEqual(checks, [{ withContext: true }]);
});

test("paste-text without a selection starts small only inside an English sentence", async (t) => {
  const paste = async (text, before, after = "") =>
    (await pasteFitted(t, text, { fitToField: true }, fieldAt(before, after))).pasted;
  assert.equal(await paste("But it is late.", "I sent the mail,"), " but it is late. ");
  assert.equal(await paste("But it is late.", "I sent the mail. "), "But it is late. ");
  assert.equal(await paste("Anna is late.", "I sent the mail, "), "Anna is late. ");
  assert.equal(await paste("But it is late.", "Hi Priya, "), "but it is late. ");
  assert.equal(await paste("But it is late.", "First line\u000b"), "But it is late. ");
  assert.equal(await paste("But it is late.", "Ich habe das nicht gesehen, "), "But it is late. ");

  const { databaseManager } = target;
  t.after(() => (target.databaseManager = databaseManager));
  target.databaseManager = { getDictionary: () => ["Slack"] };
  assert.equal(await paste("Slack is down.", "I sent the mail, "), "Slack is down. ");
});

test("paste-text follows one lowercase word selected inside a non-English sentence", async (t) => {
  const { getSpellCheck, fieldWordChecks } = require("../../src/utils/correctionLearner");
  getSpellCheck();
  const { normalizeFieldContext } = require("../../src/helpers/fieldContext");
  const { databaseManager } = target;
  t.after(() => (target.databaseManager = databaseManager));
  target.databaseManager = { getDictionary: () => ["Sole"] };
  const paste = async (before, selected, after, text) => {
    const field = { ...fieldAt(before, after), selected };
    return (await pasteFitted(t, text, { fitToField: true }, field)).pasted;
  };
  const field = { ...fieldAt("I ragazzi ", " finito presto."), selected: "ha" };
  assert.deepEqual(normalizeFieldContext(field, fieldWordChecks()), { status: "other_language" });
  assert.equal(await paste(field.before, field.selected, field.after, "Hanno."), "hanno");
  assert.equal(await paste("I ragazzi ", "ha ", "finito presto.", "Hanno."), "hanno ");
  assert.equal(await paste("Je préfère ", "café\u00a0", "chaud.", "Thé"), "thé ");
  assert.equal(await paste("Ho visto ", "lui", " arrivare presto.", "Giacomo."), "giacomo");
  assert.equal(await paste("Ho visto Giacomo e ", "lui", " ieri sera.", "Giacomo."), "Giacomo");
  assert.equal(await paste("I ragazzi ", "ascoltano", ", poi parlano.", "Scrivono."), "scrivono");

  for (const selected of ["", "Ha", "ha già", "ha\n", "ha,", "a".repeat(80)]) {
    assert.equal(await paste("I ragazzi ", selected, " finito presto.", "Hanno."), "Hanno");
  }
  assert.equal(await paste("I ragazzi c", "ha", " finito presto.", "Hanno."), " Hanno");
  assert.equal(await paste("I ragazzi ", "ha", "nno finito presto.", "Hanno."), "Hanno ");
  assert.equal(await paste("Tutti qui. ", "loro", " finito presto.", "Hanno."), "Hanno.");
  assert.equal(await paste("I ragazzi\n", "loro", " finito presto.", "Hanno."), "Hanno.");
  for (const text of ["Sole", "NASA", "GitHub", "Hanno già"]) {
    assert.equal(await paste("I ragazzi ", "ha", " finito presto.", text), text);
  }
  assert.equal(await paste("The boys ", "have", " finished early.", "Hanno."), "Hanno");
});

test("paste-text spaces from the field at paste time, not from record start", async (t) => {
  // The focus moved to an empty field: the usual trailing space.
  const { pasted } = await pasteFitted(t, "Design.", { fitToField: true }, fieldAt("", ""));
  assert.equal(pasted, "Design. ");
});

test("paste-text without a field read keeps today's smart spacing", async (t) => {
  const none = await pasteFitted(t, "Design.", { fitToField: true }, null);
  assert.equal(none.pasted, "Design. ");
  const off = await pasteFitted(t, "Design.", undefined, fieldAt("Send it to the", " team."));
  assert.equal(off.pasted, "Design. ");
  assert.deepEqual(off.checks, [{ withContext: false }], "no read without the option");
});

test("open-dictionary-word accepts a word only from the dictation window", async () => {
  const opened = [];
  const mainContents = { id: 1 };
  target.windowManager = {
    mainWindow: { webContents: mainContents },
    openDictionaryWord: async (word) => opened.push(word),
  };
  const open = handlers.get("open-dictionary-word");

  assert.deepEqual(await open({ sender: { id: 2 } }, "qwen"), { success: false });
  assert.deepEqual(await open({ sender: mainContents }, "  "), { success: false });
  assert.deepEqual(await open({ sender: mainContents }, " qwen "), { success: true });
  assert.deepEqual(opened, ["qwen"]);
});
