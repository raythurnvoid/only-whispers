const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const handlers = new Map();
const ipcPath = require.resolve("../../src/helpers/ipcHandlers");
const model = {};
const sent = [];
const load = Module._load;
Module._load = function (name, parent, main) {
  if (name === "electron") {
    return {
      app: { getPath: require("node:os").tmpdir, getVersion: () => "test", on() {} },
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} },
      systemPreferences: { getMediaAccessStatus: () => "granted" },
    };
  }
  if (name === "./localModel" && parent.filename === ipcPath) return model;
  if (name === "./windowBroadcast" && parent.filename === ipcPath) {
    return { broadcastToWindows: (...args) => sent.push(args) };
  }
  return load.call(this, name, parent, main);
};
const IPCHandlers = require(ipcPath);
Module._load = load;

function setup() {
  const calls = [];
  const phoneDictation = {};
  for (const [, name] of SETTINGS_CALLS) {
    phoneDictation[name] = (...args) => calls.push([name, ...args]);
  }
  const pill = { mainFrame: {}, isDestroyed: () => false, send: (...args) => sent.push(args) };
  const panel = { mainFrame: {} };
  const main = {
    phoneDictation,
    _phoneTexts: new Map(),
    _retries: new Map(),
    windowManager: {
      mainWindow: { webContents: pill },
      controlPanelWindow: { webContents: panel },
    },
  };
  IPCHandlers.prototype.setupHandlers.call(main);
  sent.length = 0;
  const from = (sender, senderFrame = sender.mainFrame) => ({ sender, senderFrame });
  const call = (channel, event, ...args) => handlers.get(channel)(event, ...args);
  return { calls, main, pill, panel, other: { mainFrame: {} }, from, call };
}

const SETTINGS_CALLS = [
  ["get-phone-dictation", "getState"],
  ["set-phone-dictation-enabled", "setEnabled", true],
  ["allow-phone-in-firewall", "allowInFirewall"],
  ["remove-phone", "removePhone", "some-id", "generation"],
  ["start-phone-pairing", "startPairing"],
  ["stop-phone-pairing", "stopPairing"],
  ["answer-phone-digits", "answerDigits", "066487", true],
];

test("only the top frame of Settings changes the phone feature", async () => {
  const { calls, pill, panel, other, from, call } = setup();
  for (const [channel, method, ...args] of SETTINGS_CALLS) {
    for (const event of [from(pill), from(other), from(panel, {}), from(panel, null)]) {
      assert.equal(await call(channel, event, ...args), null);
    }
    assert.deepEqual(calls, [], channel);
    await call(channel, from(panel), ...args);
    assert.deepEqual(calls.splice(0), [[method, ...args]]);
  }
  await call("set-phone-dictation-enabled", from(panel), "yes");
  assert.deepEqual(calls, [["setEnabled", false]], "only true turns it on");
});

test("only the Phone panel can see or answer a pending approval", async () => {
  const { main, pill, panel, other, from, call } = setup();
  const answers = [];
  main.phoneLibrary = {
    approval: () => ({ id: "request" }),
    answer: (...args) => {
      answers.push(args);
      return true;
    },
  };
  for (const event of [from(pill), from(other), from(panel, {}), from(panel, null)]) {
    assert.equal(await call("get-phone-import", event), null);
    assert.equal(await call("answer-phone-import", event, "request", true), false);
  }
  assert.deepEqual(await call("get-phone-import", from(panel)), { id: "request" });
  assert.equal(await call("answer-phone-import", from(panel), "request", true), true);
  assert.deepEqual(answers, [["request", true]]);
});

test("a phone text goes to the pill window and comes back only from there", async () => {
  const { main, pill, panel, other, from, call } = setup();
  const { signal } = new AbortController();
  const work = IPCHandlers.prototype._cleanPhoneText.call(main, "raw", signal);
  const [[channel, id, text]] = sent;
  assert.deepEqual([channel, text], ["phone-text-to-clean", "raw"]);
  for (const event of [from(panel), from(other), from(pill, {})]) {
    await call("phone-text-cleaned", event, id, "wrong");
  }
  await call("phone-text-cleaned", from(pill), "another-id", "wrong");
  await call("phone-text-cleaned", from(pill), id, { text: "wrong" });
  await call("phone-text-cleaned", from(pill), id, "Clean.");
  assert.deepEqual(await work, { text: "Clean.", failed: false });
  assert.equal(main._phoneTexts.size, 0);
});

test("the start of a phone dictation looks for a lost card, but not with a Mistral key", async (t) => {
  const { main } = setup();
  let key = "";
  main.environmentManager = { getMistralKey: () => key };
  model.warmLocalModel = t.mock.fn(async () => true);
  const phone = IPCHandlers.prototype._createPhoneDictation.call(main);
  await phone.waitForModel(true);
  await phone.waitForModel();
  key = "key";
  await phone.waitForModel(true);
  const asked = model.warmLocalModel.mock.calls.map((call) => call.arguments[0]);
  assert.deepEqual(asked, [true, undefined]);
});

test("the notice for a cut-off phone waits for the end of a dictation, and only the last state counts", async (t) => {
  const { main, pill } = setup();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const half = async () => {
    t.mock.timers.tick(500);
    for (let i = 0; i < 5; i++) await new Promise(setImmediate);
  };
  let isDictating = true;
  Object.assign(main, { _isPhoneCutOffShown: false });
  Object.assign(main.windowManager, {
    _onboardingActive: true,
    isDictationActive: () => isDictating,
  });
  Object.assign(main.windowManager.mainWindow, { isDestroyed: () => false });
  const change = (isCutOff) => {
    main.phoneDictation.isCutOff = isCutOff;
    void IPCHandlers.prototype._showPhoneCutOff.call(main);
  };
  change(true);
  await half();
  main.windowManager._onboardingActive = false;
  for (let i = 0; i < 4; i++) await half();
  assert.deepEqual(sent, [], "nothing changes the window of the pill during a dictation");
  isDictating = false;
  await half();
  assert.deepEqual(sent.splice(0), [["phone-cut-off", true]]);

  // It ends and comes again while the user speaks: the notice stays as it is.
  isDictating = true;
  change(false);
  change(true);
  await half();
  isDictating = false;
  await half();
  assert.deepEqual(sent, []);
  change(false);
  await half();
  assert.deepEqual(sent, [["phone-cut-off", false]]);
  assert.ok(pill);
});

test("the notice can open the phone page of Settings, and nothing else new", async () => {
  const { main, pill, from, call } = setup();
  const opened = [];
  main.windowManager.openSettings = async (section) => opened.push(section);
  for (const section of ["phone", "llms", "plugins", undefined]) {
    await call("open-settings-section", from(pill), section);
  }
  assert.deepEqual(opened, ["phone", "llms"]);
});

test("the shared service gets the priority of each kind of text", async (t) => {
  const { main, pill, from, call } = setup();
  model.isLocalCleanupReady = () => true;
  model.localCleanupModel = () => "gemma";
  model.localCleanupNgram = () => undefined;
  model.cleanLocally = t.mock.fn(async () => "Clean.");
  main.environmentManager = { getMistralKey: () => "" };
  main._cleanPhoneText = IPCHandlers.prototype._cleanPhoneText;
  const phone = IPCHandlers.prototype._createPhoneDictation.call(main);
  const { signal } = new AbortController();
  // Retry and Upload call it without a priority (_retrySaved).
  for (const start of [
    () => phone.clean("raw", signal),
    () => main._cleanPhoneText("raw", signal),
  ]) {
    const cleanup = start();
    const [[, phoneTextId]] = sent.splice(0);
    await call("local-cleanup-request", from(pill), "Clean up.", "raw", { phoneTextId });
    await call("phone-text-cleaned", from(pill), phoneTextId, "Clean.");
    await cleanup;
  }
  await call("local-cleanup-request", from(pill), "Clean up.", "raw");
  assert.deepEqual(
    model.cleanLocally.mock.calls.map((c) => c.arguments[2].priority),
    ["interactive", "background", undefined],
    "a dictation keeps the default, live"
  );
});

test("a stopped phone cleanup ends its Qwen request, and cannot start another one", async (t) => {
  const { main, pill, from, call } = setup();
  model.isLocalCleanupReady = () => true;
  model.localCleanupModel = () => "gemma";
  model.localCleanupNgram = () => true;
  model.cleanLocally = t.mock.fn(async () => "Clean.");
  const stop = new AbortController();
  const cleanup = IPCHandlers.prototype._cleanPhoneText.call(main, "raw", stop.signal);
  const [[, phoneTextId]] = sent.splice(0);
  const ask = (options) =>
    call("local-cleanup-request", from(pill), "Clean up.", "raw", { ...options });

  const result = await ask({ phoneTextId });
  assert.equal(result.success, true);
  assert.equal(result.ngram, true);
  assert.equal(model.cleanLocally.mock.calls[0].arguments[2].cancel, stop.signal);
  stop.abort();
  await assert.rejects(cleanup, { name: "AbortError" });
  assert.deepEqual(sent, [["phone-text-cancelled", phoneTextId]]);
  assert.equal((await ask({ phoneTextId })).success, false);
  assert.equal(model.cleanLocally.mock.callCount(), 1);
  // A normal dictation has its own signal.
  assert.equal((await ask()).success, true);
  assert.equal(model.cleanLocally.mock.calls[1].arguments[2].cancel.aborted, false);
});

function savePhone(settings, row) {
  sent.length = 0;
  const calls = { rows: [], sounds: [], audio: [] };
  const main = {
    _retentionSettingsSynced: true,
    _retentionSettings: { dataRetentionEnabled: true, audioRetentionDays: 30 },
    databaseManager: {
      saveTranscription: (...args) => {
        calls.rows.push(args);
        return { transcription: { id: 7, timestamp: "2026-01-01 10:00:00" } };
      },
      updateTranscriptionAudio: (...args) => calls.audio.push(args),
      getTranscriptionById: (id) => ({ id }),
    },
    audioStorageManager: {
      saveAudio: (id, wav) => {
        calls.sounds.push([id, wav.length]);
        return { success: true, path: "sound.webm" };
      },
      compressAudio: (file) => calls.sounds.push(file),
    },
    ...settings,
  };
  calls.result = IPCHandlers.prototype._savePhoneDictation.call(main, row);
  return calls;
}
const WAV = Buffer.alloc(44 + 32_000);

test("a phone dictation is kept like a normal one", () => {
  const speech = { source: "kiita", model: "kiita", modelRevision: "r1" };
  const done = savePhone({}, { text: "Clean.", rawText: "clean", wav: WAV, speech });
  assert.deepEqual(done.result, { stored: true, rowId: 7 });
  assert.deepEqual(done.rows, [["Clean.", "clean", { phoneState: "pending" }]]);
  assert.deepEqual(done.sounds, [[7, WAV.length], "sound.webm"]);
  const audio = { hasAudio: 1, audioDurationMs: 1000, provider: "kiita", model: "kiita@r1" };
  assert.deepEqual(done.audio, [[7, audio]]);
  assert.deepEqual(sent, [], "a pending dictation must not be announced");

  const error = new DOMException("Too late.", "TimeoutError");
  const failed = savePhone({}, { text: "", rawText: null, error, wav: WAV });
  assert.deepEqual(failed.rows, [
    [
      "",
      null,
      {
        phoneState: "pending",
        status: "failed",
        errorMessage: "Phone dictation failed",
        errorCode: null,
      },
    ],
  ]);
  assert.equal(failed.sounds.length, 2, "Home needs the sound for Retry");
});

test("the history settings also count for a phone dictation", () => {
  const row = { text: "Clean.", rawText: "clean", wav: WAV };
  const settings = (dataRetentionEnabled, audioRetentionDays) => ({
    _retentionSettings: { dataRetentionEnabled, audioRetentionDays },
  });
  const noSound = savePhone(settings(true, 0), row);
  assert.equal(noSound.rows.length, 1);
  assert.deepEqual(noSound.sounds, []);
  for (const off of [settings(false, 30), { _retentionSettingsSynced: false }]) {
    const nothing = savePhone(off, row);
    assert.deepEqual(nothing.result, {
      stored: false,
      saveReason: off._retentionSettings ? "history_off" : "not_ready",
    });
    assert.deepEqual([nothing.rows, nothing.sounds, sent], [[], [], []]);
  }
});
