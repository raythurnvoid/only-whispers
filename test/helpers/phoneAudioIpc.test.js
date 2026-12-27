const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const threads = require("node:worker_threads");
const { setImmediate: turn } = require("node:timers/promises");
const { createDb } = require("./harness/db");
const { getUserDataDir } = require("./harness/electronStub");
const { loadAudioManager } = require("./harness/audioManager");
const AudioStorageManager = require("../../src/helpers/audioStorage");
const PhoneLibrary = require("../../src/helpers/phoneLibrary");
const { openSound } = require("../../src/helpers/phoneSound");
const logger = require("../../src/helpers/debugLogger");

const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.from("webm")]);
const handlers = new Map();
const events = [];
const model = {
  warmLocalModel: async () => true,
  canTranscribeLocalAudio: async () => false,
  transcribeLocalAudio: async () => ({ text: "Sample" }),
};
const electron = {
  app: { getPath: getUserDataDir, getVersion: () => "test", on() {} },
  ipcMain: {
    handle: (name, fn) => handlers.set(name, fn),
    on: (name, fn) => handlers.set(name, fn),
  },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  dialog: { showOpenDialog: async () => ({ filePaths: ["sample"] }) },
  net: { fetch: async () => assert.fail("Unexpected provider call") },
};

const load = Module._load;
Module._load = function (name, parent, main) {
  if (name === "electron") return electron;
  if (name === "./localModel") return model;
  if (name === "./windowBroadcast") return { broadcastToWindows: (...args) => events.push(args) };
  return load.call(this, name, parent, main);
};
test.after(() => {
  Module._load = load;
});

function setup(t, db) {
  const IPCHandlers = require("../../src/helpers/ipcHandlers");
  const storage = new AudioStorageManager();
  storage.compressAudio = t.mock.fn();
  const panel = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
  const main = Object.assign(Object.create(IPCHandlers.prototype), {
    databaseManager: db,
    audioStorageManager: storage,
    environmentManager: { getMistralKey: () => "" },
    windowManager: {
      isDictationActive: () => false,
      mainWindow: { webContents: panel },
      controlPanelWindow: { webContents: panel },
    },
    _retentionSettingsSynced: true,
    _retentionSettings: { dataRetentionEnabled: true, audioRetentionDays: 1 },
    _retries: new Map(),
    _cleanPhoneText: async (text) => ({ text }),
  });
  main.phoneLibrary = new PhoneLibrary(main);
  main.phoneDictation = main._createPhoneDictation();
  main.phoneDictation.log = () => {};
  main.phoneDictation.getAccess = () => ({
    home: "edit",
    sound: true,
    delete: true,
    dictionary: "off",
  });
  main.setupHandlers();
  events.length = 0;
  const call = (name, ...args) =>
    handlers.get(name)({ sender: panel, senderFrame: panel.mainFrame }, ...args);
  const ctx = {
    peer: "peer",
    generation: "now",
    pairing: "pair",
    connection: "control",
    signal: new AbortController().signal,
  };
  let n = 0;
  const phone = (op, args) => main.phoneLibrary.request(ctx, { v: 1, n: ++n, op, ...args });
  const save = async () => {
    const { id } = await call("db-save-transcription", "Sample");
    assert.ok((await call("save-transcription-audio", id, webm)).success);
    return db.getTranscriptionById(id);
  };
  return { main, storage, call, phone, save };
}

// Use the app's pairing and worker. Only pause inside its SQLite transaction.
async function holdPaste(t, main, holdMs = 0, beforePaste) {
  const phone = main.phoneDictation;
  delete phone.getAccess;
  phone.onChange = () => {};
  phone.state.enabled = true;
  phone.addPhone("phone", "Studio");
  const identity = phone.identities()[0];
  t.after(() => phone.shutdown());
  let n = 0;
  const request = (connection, op, fields) =>
    phone.request({ ...identity, connection }, { v: 1, n: ++n, op, ...fields });
  const hello = await request("paste", "hello");
  assert.ok(hello.ok);
  assert.ok(hello.d);
  assert.ok((await request("other", "hello")).ok);
  await beforePaste?.(identity);
  const paused = new Int32Array(new SharedArrayBuffer(8));
  const Worker = threads.Worker;
  t.mock.method(
    threads,
    "Worker",
    class extends Worker {
      constructor(file, options) {
        super(file, {
          ...options,
          execArgv: ["--require", require.resolve("./harness/pausePaste.cjs")],
          workerData: { ...options.workerData, paused, boundary: "writing", holdMs },
        });
      }
    }
  );
  const words = Array.from({ length: 256 }, (_, i) => "Studio" + i);
  const paste = request("paste", "words.add", { d: hello.d, operation: "a".repeat(32), words });
  await Promise.race([paste, Atomics.waitAsync(paused, 0, 0, 5000).value]);
  assert.equal(Atomics.load(paused, 0), 1, "the phone holds the SQLite writer");
  const release = () => {
    Atomics.store(paused, 0, 2);
    Atomics.notify(paused, 0);
    return paste;
  };
  return { identity, phone, request, release, words };
}

async function desktopRecording(t, db) {
  const { call, main, storage, phone } = setup(t, db);
  const { createManager, window } = await loadAudioManager(t, {
    cachePrefix: "pending-save-",
    settingsKey: "__pendingSave",
    settings: main._retentionSettings,
  });
  const entered = Promise.withResolvers();
  window.electronAPI.saveTranscription = async (...args) => {
    const pending = call("db-save-transcription", ...args);
    entered.resolve();
    const result = await pending;
    await turn(); // The renderer receives the IPC reply on a later turn.
    return result;
  };
  window.electronAPI.saveTranscriptionAudio = async (...args) => {
    const result = await call("save-transcription-audio", ...args);
    await turn();
    return result;
  };
  window.electronAPI.removeEmptyRecording = async (...args) =>
    call("db-remove-empty-recording", ...args);
  const manager = createManager({
    lastAudioBlob: new Blob([webm]),
    lastAudioMetadata: { durationMs: 8 },
  });
  return { manager, main, storage, call, phone, entered: entered.promise };
}

test("a desktop dictation stays responsive and saves once behind a phone paste", async (t) => {
  const db = createDb(t);
  if (!db) return;
  db.library.initializeDictionary([]);
  const { manager, main, storage } = await desktopRecording(t, db);
  const holdMs = process.env.TEST_HOLD_MS === "8000" ? 8000 : 0;
  const { release, words } = await holdPaste(t, main, holdMs);
  const start = performance.now();
  let last = start;
  let maxGap = 0;
  let samples = 0;
  const sample = () => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    samples++;
    last = now;
  };
  const timer = setInterval(sample, 10);
  t.after(() => clearInterval(timer));
  const tick = turn().then(() => performance.now() - start);
  const saving = manager.saveTranscription("Synthetic note", "Raw", {
    clientTranscriptionId: "made-up-dictation",
  });
  const delay = await tick;
  const pending = db.getTranscriptions().length;
  const result = await release();
  const saved = await saving;
  clearInterval(timer);
  sample();
  const rows = db.getTranscriptions();
  const timeout = db.db.pragma("busy_timeout", { simple: true });
  const receipts = db.db.prepare("SELECT count(*) FROM library_receipts").pluck().get();
  t.diagnostic(
    JSON.stringify({
      holdMs,
      timeout,
      delay,
      elapsed: last - start,
      intervalMs: 10,
      samples,
      maxGap,
      saved,
      rows: rows.length,
      words: result.added,
      receipts,
    })
  );
  assert.ok(delay < timeout, "the main event loop must run before the SQLite timeout");
  assert.ok(maxGap < timeout, "the main event loop must keep running through both saves");
  assert.equal(pending, 0, "the desktop save waits in the background");
  assert.equal(saved, true, "the recording must survive the writer wait");
  assert.equal(result.added, words.length);
  assert.deepEqual(db.getDictionary(), words);
  assert.equal(receipts, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].client_transcription_id, "made-up-dictation");
  assert.equal(rows[0].audio_duration_ms, 8);
  assert.ok(fs.readFileSync(storage.getAudioPath(rows[0].id)).equals(webm));
  assert.equal(storage.compressAudio.mock.callCount(), 1);
  assert.equal(
    events.filter(([name]) => name === "transcription-added").length,
    1,
    "announce the committed desktop row once"
  );
});

test("turning history off while a dictation waits leaves manual entries available", async (t) => {
  const db = createDb(t);
  if (!db) return;
  db.library.initializeDictionary([]);
  const { manager, main, call, entered, storage } = await desktopRecording(t, db);
  const { release } = await holdPaste(t, main);
  const saving = manager.saveTranscription("Synthetic note", "Raw");
  await entered;
  call("retention-settings-changed", { dataRetentionEnabled: false });
  await release();
  assert.ok(await saving, "skipping history is not a dictation failure");
  assert.equal(db.getTranscriptions().length, 0, "a queued save must respect history off");
  assert.equal(storage.compressAudio.mock.callCount(), 0);
  assert.equal(events.filter(([name]) => name === "transcription-added").length, 0);

  const sender = { mainFrame: {} };
  main.windowManager.controlPanelWindow.webContents = sender;
  const save = handlers.get("db-save-transcription");
  const manual = await save({ sender, senderFrame: sender.mainFrame }, "Typed note");
  assert.equal(db.getTranscriptionById(manual.id).text, "Typed note");
});

test("normal quit saves the desktop clip and announces its row before exit", async (t) => {
  const db = createDb(t);
  if (!db) return;
  db.library.initializeDictionary([]);
  const { manager, main, storage, entered } = await desktopRecording(t, db);
  const { release } = await holdPaste(t, main);
  const saving = manager.saveTranscription("Synthetic note", "Raw", {
    clientTranscriptionId: "made-up-dictation",
  });
  await entered;
  const closed = Promise.withResolvers();
  const shutdown = main.phoneDictation.shutdown.bind(main.phoneDictation);
  main.phoneDictation.shutdown = async () => {
    await shutdown();
    closed.resolve();
  };
  const exit = main.shutdownPhoneDictation().then(() => {
    const rows = db.getTranscriptions();
    const file = rows.length && storage.getAudioPath(rows[0].id);
    return {
      rows,
      matchingClip: !!file && fs.readFileSync(file).equals(webm),
      added: events.filter(([name]) => name === "transcription-added").length,
    };
  });
  await closed.promise;
  await turn();
  await release();
  const atExit = await exit;
  assert.ok(await saving);
  assert.equal(atExit.rows.length, 1);
  assert.equal(atExit.rows[0].client_transcription_id, "made-up-dictation");
  assert.equal(atExit.added, 1);
  assert.ok(atExit.matchingClip, "the matching desktop clip must be on disk before exit");
  assert.equal(atExit.rows[0].audio_duration_ms, 8);
  assert.equal(main._pendingAudio, null);
});

test("quit during a delayed blob read keeps the text and waits for both clips", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { main, manager, storage } = await desktopRecording(t, db);
  const reading = Promise.withResolvers();
  const clip = Promise.withResolvers();
  manager.lastAudioBlob = {
    arrayBuffer() {
      reading.resolve();
      return clip.promise;
    },
  };
  const saved = manager.saveTranscription("First");
  assert.equal(db.getTranscriptions()[0]?.text, "First", "send text before reading audio");
  await reading.promise;
  manager.lastAudioBlob = new Blob(["second"]);
  await manager.saveFailedTranscription("Failed", null, {}, { transcript: "Second" });
  let exited = false;
  const quit = main.shutdownPhoneDictation().then(() => (exited = true));
  await turn();
  assert.equal(exited, false, "the first clip is still being read");
  clip.resolve(await new Blob([webm]).arrayBuffer());
  await quit;
  assert.ok(await saved);
  const [first, second] = db.getTranscriptions().sort((a, b) => a.id - b.id);
  assert.equal(second.text, "Second");
  assert.equal(second.status, "failed");
  assert.equal(fs.readFileSync(storage.getAudioPath(second.id), "utf8"), "second");
  assert.ok(fs.readFileSync(storage.getAudioPath(first.id)).equals(webm));
  assert.equal(events.filter(([name]) => name === "transcription-added").length, 2);
});

test("audio failures release quit and keep the saved text without a clip", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { manager, main, storage } = await desktopRecording(t, db);
  const sender = main.windowManager.mainWindow.webContents;
  const reading = Promise.withResolvers();
  const clip = Promise.withResolvers();
  manager.lastAudioBlob = {
    arrayBuffer() {
      reading.resolve();
      return clip.promise;
    },
  };
  const saved = manager.saveTranscription("Read failed");
  await reading.promise;
  const quit = main.shutdownPhoneDictation();
  clip.reject(new Error("unreadable"));
  assert.ok(await saved);
  assert.equal(main._pendingAudio, null, "failed reads must release quit");
  await quit;
  db.db.exec(`CREATE TRIGGER fail_clip BEFORE UPDATE OF has_audio ON transcriptions
    BEGIN SELECT RAISE(ABORT, 'rejected'); END;`);
  manager.lastAudioBlob = new Blob([webm]);
  assert.ok(await manager.saveTranscription("Link failed"));
  assert.equal(fs.readdirSync(storage.audioDir).length, 0, "a failed link must leave no clip");
  assert.equal(main._pendingAudio, null);
  db.db.exec("DROP TRIGGER fail_clip");
  for (const throws of [false, true]) {
    t.mock.method(
      storage,
      "saveAudio",
      () => {
        if (throws) throw new Error("full");
        return { success: false };
      },
      { times: 1 }
    );
    manager.lastAudioBlob = new Blob([webm]);
    assert.ok(await manager.saveTranscription("Write failed"));
    assert.equal(main._pendingAudio, null, "failed storage must release quit");
  }
  assert.deepEqual(
    db.getTranscriptions().map((row) => [row.text, row.has_audio]),
    [
      ["Write failed", 0],
      ["Write failed", 0],
      ["Link failed", 0],
      ["Read failed", 0],
    ]
  );
  assert.equal(events.filter(([name]) => name === "transcription-added").length, 4);
  assert.equal(sender.listenerCount("destroyed"), 0);
  assert.equal(storage.compressAudio.mock.callCount(), 0);
});

test("quit only waits for kept audio from a live page", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { manager, main, call } = await desktopRecording(t, db);
  const sender = main.windowManager.mainWindow.webContents;
  main._retentionSettings.dataRetentionEnabled = false;
  assert.ok(await manager.saveTranscription("Private"));
  assert.equal(db.getTranscriptions().length, 0);
  main._retentionSettings.dataRetentionEnabled = true;
  main._retentionSettings.audioRetentionDays = 0;
  const read = t.mock.fn();
  manager.lastAudioBlob = { arrayBuffer: read };
  assert.ok(await manager.saveTranscription("Text only"));
  assert.equal(read.mock.callCount(), 0);
  main._retentionSettings.audioRetentionDays = 1;
  assert.ok(await manager.saveTranscription("No clip"));
  assert.equal(sender.listenerCount("destroyed"), 0);
  for (const reason of ["render-process-gone", "did-navigate", "destroyed"]) {
    await call("db-save-transcription", "Pending", null, { expectAudio: true });
    assert.equal(sender.listenerCount("destroyed"), 1);
    sender.emit(reason);
    assert.equal(main._pendingAudio, null, "a lost renderer must release quit");
    assert.equal(sender.listenerCount("destroyed"), 0);
  }
  const { id } = await call("db-save-transcription", "Pending", null, { expectAudio: true });
  call("retention-settings-changed", { audioRetentionDays: 0 });
  assert.equal(main._pendingAudio, null, "turning off retention must release quit");
  assert.equal((await call("save-transcription-audio", id, webm)).success, false);
  assert.equal(db.getTranscriptionById(id).has_audio, 0);
  await main.shutdownPhoneDictation();
});

test("reopening a committed recording leaves one row, one event and the original clip", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { manager, main, storage, call } = await desktopRecording(t, db);
  const sessionId = "made-up-dictation";
  const save = () =>
    manager.saveTranscription("Original", null, { clientTranscriptionId: sessionId });
  assert.ok(await save());
  db.db.close();
  db.initDatabase();
  manager.lastAudioBlob = new Blob(["duplicate"]);
  assert.equal(await save(), false);
  manager.mergeRecordedSegments = async () => new Blob(["unneeded recovery"]);
  assert.equal(
    await manager._saveInterruptedRecording({ sessionId, startedAt: 0 }, "Interrupted"),
    true,
    "the saved recording must leave the spool after reopen"
  );
  const rows = db.getTranscriptions();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].client_transcription_id, sessionId);
  assert.equal(rows[0].text, "Original");
  await call("save-transcription-audio", rows[0].id, Buffer.from("duplicate"));
  assert.ok(fs.readFileSync(storage.getAudioPath(rows[0].id)).equals(webm));
  assert.equal(storage.compressAudio.mock.callCount(), 1);
  assert.equal(events.filter(([name]) => name === "transcription-added").length, 1);
  assert.equal(main._pendingAudio, null);
});

test("recovery finishes a missing clip without replacing or removing saved text", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { manager, main, storage, call } = await desktopRecording(t, db);
  const sessionId = "pending-clip";
  const { id } = await call("db-save-transcription", "Keep", null, {
    clientTranscriptionId: sessionId,
    expectAudio: true,
  });
  main.windowManager.mainWindow.webContents.emit("render-process-gone");
  db.db.close();
  db.initDatabase();
  manager.mergeRecordedSegments = async () => new Blob([webm]);
  const recover = () =>
    manager._saveInterruptedRecording({ sessionId, startedAt: 0 }, "Interrupted");
  t.mock.method(storage, "saveAudio", () => ({ success: false }), { times: 1 });
  assert.equal(await recover(), false, "an unfinished clip must stay spooled");
  assert.equal(db.getTranscriptionById(id).text, "Keep");
  assert.equal(await recover(), true);
  assert.equal(db.getTranscriptions().length, 1);
  assert.equal(db.getTranscriptionById(id).has_audio, 1);
  assert.ok(fs.readFileSync(storage.getAudioPath(id)).equals(webm));
  assert.equal(events.filter(([name]) => name === "transcription-added").length, 1);
  assert.equal(main._pendingAudio, null);
});

test("recovery never brings back a recording removed after a failed attachment", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { manager, main, storage, call, phone } = await desktopRecording(t, db);
  await phone("hello");
  manager.mergeRecordedSegments = async () => new Blob([webm]);
  for (const action of ["desktop", "phone", "clear", "expiry"]) {
    const sessionId = "pending-" + action;
    const { id } = await call("db-save-transcription", "Keep", null, {
      clientTranscriptionId: sessionId,
      expectAudio: true,
    });
    main.windowManager.mainWindow.webContents.emit("render-process-gone");
    const recover = () =>
      manager._saveInterruptedRecording({ sessionId, startedAt: 0 }, "Interrupted");
    t.mock.method(storage, "saveAudio", () => ({ success: false }), { times: 1 });
    assert.equal(await recover(), false);
    const item = db.getTranscriptionById(id);
    assert.equal(item.text, "Keep");
    if (action === "desktop") {
      assert.ok(call("db-delete-transcription", id, item.desktop_rev).success);
    } else if (action === "phone") {
      const { items } = await phone("history.list");
      const { row, rev } = items[0];
      assert.ok((await phone("history.delete", { row, rev, operation: "e".repeat(32) })).h);
    } else if (action === "clear") {
      assert.ok(call("db-clear-transcriptions", db.library.desktopRevision()).success);
    } else {
      db.db.prepare("UPDATE transcriptions SET created_at='2000-01-01' WHERE id=?").run(id);
      main._retentionSettings.transcriptRetentionDays = 1;
      await main._runRetentionCleanup();
    }
    assert.equal(db.db.prepare("SELECT count(*) FROM transcriptions").pluck().get(), 0);
    db.db.close();
    db.initDatabase();
    assert.equal(await recover(), true);
    assert.equal(
      db.getTranscriptions().length,
      0,
      "removed recordings must stay gone after " + action
    );
    assert.equal(fs.readdirSync(storage.audioDir).length, 0);
  }
});

test("restart drops only confirmed missing spools after interrupted cleanup", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call } = setup(t, db);
  const pending = () =>
    db.db.prepare("SELECT session_id FROM recording_spools ORDER BY session_id").pluck().all();
  for (const id of ["active", "discarded", "missed", "other"]) {
    await call("db-save-transcription", "Keep", null, {
      clientTranscriptionId: id,
      spooled: id !== "other",
    });
  }
  await call("db-save-transcription", "No recording");
  assert.ok(call("db-clear-transcriptions", db.library.desktopRevision()).success);
  await handlers.get("db-sync-recording-spools")({ sender: {} }, { remaining: [] });
  assert.deepEqual(
    pending(),
    ["active", "discarded", "missed"],
    "only spooled recordings need markers"
  );
  await call("db-sync-recording-spools", { discarded: "discarded" });
  assert.deepEqual(pending(), ["active", "missed"]);
  db.db.close();
  db.initDatabase();
  await call("db-sync-recording-spools", { remaining: ["active"] });
  assert.deepEqual(pending(), ["active"], "restart must reconcile a missing confirmation");
  const result = await call("db-save-transcription", "", null, {
    errorCode: "CRASH_RECOVERY",
    clientTranscriptionId: "active",
  });
  assert.equal(result.existing, "complete", "Clear before first recovery must win");
  assert.equal(db.getTranscriptions().length, 0);
  await call("db-sync-recording-spools", { remaining: [] });
  assert.deepEqual(pending(), []);
});

test("audio expiry keeps the text and cannot restore a stale recovery clip", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { manager, main, storage, call } = await desktopRecording(t, db);
  const sessionId = "audio-expiry";
  const { id } = await call("db-save-transcription", "Keep", null, {
    clientTranscriptionId: sessionId,
  });
  manager.mergeRecordedSegments = async () => new Blob([webm]);
  const recover = () =>
    manager._saveInterruptedRecording({ sessionId, startedAt: 0 }, "Interrupted");
  assert.ok(await recover());
  fs.utimesSync(storage.getAudioPath(id), new Date(0), new Date(0));
  await main._runRetentionCleanup();
  assert.equal(db.getTranscriptionById(id).has_audio, 0);
  db.db.close();
  db.initDatabase();
  assert.ok(await recover());
  assert.equal(db.getTranscriptionById(id).text, "Keep");
  assert.equal(db.getTranscriptionById(id).has_audio, 0, "expired clips must stay gone");
  assert.equal(storage.getAudioPath(id), null);
});

test("quit removes empty discarded and fresh recovery rows before the renderer replies", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { manager, main, storage } = await desktopRecording(t, db);
  const reading = Promise.withResolvers();
  const clip = Promise.withResolvers();
  const blob = {
    arrayBuffer() {
      reading.resolve();
      return clip.promise;
    },
  };
  const discarded = manager.saveDiscardedTranscription(blob, 3);
  await reading.promise;
  const readingRecovery = Promise.withResolvers();
  const bytes = Promise.withResolvers();
  manager.mergeRecordedSegments = async () => ({
    arrayBuffer() {
      readingRecovery.resolve();
      return bytes.promise;
    },
  });
  const sessionId = "fresh-recovery";
  const recover = () =>
    manager._saveInterruptedRecording({ sessionId, startedAt: 0 }, "Interrupted");
  const interrupted = recover();
  await readingRecovery.promise;
  const count = () => db.getTranscriptions(50, { includeDiscarded: true }).length;
  assert.equal(count(), 2);
  const closed = Promise.withResolvers();
  const shutdown = main.phoneDictation.shutdown.bind(main.phoneDictation);
  main.phoneDictation.shutdown = async () => {
    await shutdown();
    closed.resolve();
  };
  const exit = main.shutdownPhoneDictation().then(count);
  await closed.promise;
  await turn();
  t.mock.method(storage, "saveAudio", () => ({ success: false }), { times: 1 });
  clip.reject(new Error("unreadable"));
  bytes.resolve(webm);
  const atExit = await exit;
  await discarded;
  assert.equal(await interrupted, false);
  assert.equal(atExit, 0, "empty recordings must be gone before quit");
  db.db.close();
  db.initDatabase();
  manager.mergeRecordedSegments = async () => new Blob([webm]);
  assert.ok(await recover());
  assert.equal(count(), 1, "failed fresh recovery must retry after restart");
  assert.equal(db.getTranscriptions()[0].has_audio, 1);
});

test("a failed fresh recovery cannot undo a user Delete", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { manager, call } = await desktopRecording(t, db);
  const reading = Promise.withResolvers();
  const bytes = Promise.withResolvers();
  manager.mergeRecordedSegments = async () => ({
    arrayBuffer() {
      reading.resolve();
      return bytes.promise;
    },
  });
  const recover = () =>
    manager._saveInterruptedRecording(
      { sessionId: "deleted-recovery", startedAt: 0 },
      "Interrupted"
    );
  const pending = recover();
  await reading.promise;
  const [row] = db.getTranscriptions();
  assert.ok(call("db-delete-transcription", row.id, row.desktop_rev).success);
  bytes.reject(new Error("unreadable"));
  await pending;
  db.db.close();
  db.initDatabase();
  manager.mergeRecordedSegments = async () => new Blob([webm]);
  assert.ok(await recover());
  assert.equal(db.getTranscriptions().length, 0, "failed recovery must respect an earlier Delete");
});

test("direct saves, Learn and Undo wait for the worker and keep their order", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { main } = setup(t, db);
  const store = db.library;
  store.initializeDictionary([]);
  const { undo } = store.learn(["Cypress"]);
  const batch = await holdPaste(t, main);
  const first = db.saveTranscription("First");
  const learned = store.learn(["Maple"]);
  const undone = store.undoLearned(undo);
  const last = db.saveTranscription("Last");
  const pending = db.getTranscriptions().length;
  const result = await batch.release();
  assert.equal(pending, 0);
  assert.equal(result.added, batch.words.length);
  assert.ok((await first).id < (await last).id);
  assert.equal((await learned).added, 1);
  assert.equal((await undone).removed, 1);
  assert.deepEqual(db.getDictionary(), [...batch.words, "Maple"]);
});

test("revoking a held paste also denies queued phone changes and lets desktop writes through", async (t) => {
  const db = createDb(t);
  if (!db) return;
  db.library.initializeDictionary([]);
  const { main, call, save, storage } = setup(t, db);
  const row = await save();
  const clip = storage.getAudioPath(row.id);
  const { request, release, phone, identity } = await holdPaste(t, main);
  const [item] = (await request("other", "history.list")).items;
  const remote = request("other", "history.delete", {
    row: item.row,
    rev: item.rev,
    operation: "b".repeat(32),
  });
  const recording = main.phoneDictation.save({ text: "Fictional", wav: webm }, identity);
  const desktop = call("db-save-transcription", "Desktop");
  await turn();
  phone.removePhone("phone");
  phone.addPhone("phone", "Studio");
  const paste = await release();
  assert.equal(paste.error, "denied");
  assert.equal((await remote).error, "denied");
  assert.equal((await recording).stored, false, "revoked recording must not be stored");
  assert.ok((await desktop).success);
  assert.ok(fs.existsSync(clip), "revoked delete must leave the sound");
  assert.equal(db.db.prepare("SELECT count(*) FROM transcriptions").pluck().get(), 2);
  assert.equal(db.db.prepare("SELECT count(*) FROM library_receipts").pluck().get(), 0);
  assert.equal(db.getDictionary().length, 0);
});

test("Undo runs before the next learned correction after a phone paste", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { main, call } = setup(t, db);
  db.library.initializeDictionary([]);
  const words = ["Supabase"];
  const paste = { id: "c".repeat(36), excluded: new Set() };
  main._lastLearned = { words, pasteId: paste.id, undo: db.library.learn(words).undo };
  main._autoLearnEnabled = true;
  main._autoLearnPaste = paste;
  main._autoLearnLatestData = {
    originalText: "Meet Supabass about Voxtrel after lunch",
    newFieldValue: "Meet Supabase about Voxtral after lunch",
    paste,
  };
  main._logDictionaryEdit = () => {};
  main.windowManager.showDictationPanel = () => {};
  const batch = await holdPaste(t, main);
  const undo = call("undo-learned-corrections", words, paste.id);
  const learn = main._processCorrections();
  const announced = events.length;
  const result = await batch.release();
  assert.ok((await undo).success);
  await learn;
  assert.equal(announced, 0, "queued edits must not be announced early");
  assert.equal(result.added, batch.words.length);
  assert.deepEqual(db.getDictionary(), [...batch.words, "Voxtral"]);
  assert.deepEqual(main._lastLearned.words, ["Voxtral"]);
  assert.equal(events.filter(([name]) => name === "corrections-learned").length, 1);
});

test("quit keeps a current correction already queued by the edit timer", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { main } = setup(t, db);
  db.library.initializeDictionary([]);
  main.textEditMonitor = new EventEmitter();
  main._autoLearnEnabled = true;
  main._autoLearnPaste = { id: "edit", edits: 0, excluded: new Set() };
  main._logDictionaryEdit = () => {};
  main.windowManager.showDictationPanel = () => {};
  main._setupTextEditMonitor();
  const batch = await holdPaste(t, main);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  main.textEditMonitor.emit("text-edited", {
    originalText: "Meet Voxtrel after lunch",
    newFieldValue: "Meet Voxtral after lunch",
  });
  t.mock.timers.tick(1500);
  assert.equal(main._autoLearnDebounceTimer, null);
  main._cleanupTextEditMonitor();
  const exit = main.shutdownPhoneDictation().then(() => db.getDictionary());
  await batch.release();
  const words = await exit;
  assert.equal(
    words.filter((word) => word === "Voxtral").length,
    1,
    "a queued correction must finish before quit"
  );
  assert.equal(main.textEditMonitor.listenerCount("text-edited"), 0);
});

test("quit skips corrections with a pending timer or disabled learning", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { main, call } = setup(t, db);
  db.library.initializeDictionary([]);
  main.textEditMonitor = Object.assign(new EventEmitter(), { stopMonitoring() {} });
  main._logDictionaryEdit = () => {};
  main.windowManager.showDictationPanel = () => {};
  const batch = await holdPaste(t, main);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const fire of [true, false]) {
    main._autoLearnEnabled = true;
    main._autoLearnPaste = { id: "edit", edits: 0, excluded: new Set() };
    main._setupTextEditMonitor();
    main.textEditMonitor.emit("text-edited", {
      originalText: "Meet Voxtrel after lunch",
      newFieldValue: "Meet Voxtral after lunch",
    });
    if (fire) {
      t.mock.timers.tick(1500);
      call("auto-learn-changed", false);
    }
    main._cleanupTextEditMonitor();
    t.mock.timers.tick(1500);
    assert.equal(main._autoLearnLatestData, null);
  }
  await batch.release();
  assert.equal(db.getDictionary().includes("Voxtral"), false);
});

test("failed phone and desktop writes leave the next queued save and a retry intact", async (t) => {
  const db = createDb(t);
  if (!db) return;
  db.library.initializeDictionary([]);
  const { main, call } = setup(t, db);
  db.db.exec(`CREATE TRIGGER fail_paste BEFORE INSERT ON library_receipts
      BEGIN SELECT RAISE(ABORT, 'rejected'); END;
    CREATE TRIGGER fail_one BEFORE INSERT ON transcriptions WHEN NEW.text = 'First'
      BEGIN SELECT RAISE(ABORT, 'rejected'); END;`);
  const { release } = await holdPaste(t, main);
  const save = () =>
    call("db-save-transcription", "First", "Raw", { clientTranscriptionId: "first" });
  const refused = assert.rejects(save(), { code: "SQLITE_CONSTRAINT_TRIGGER" });
  const next = call("db-save-transcription", "Next");
  const paste = await release();
  await refused;
  assert.equal(paste.error, "failed");
  assert.ok((await next).success, "one error must not poison the queue");
  assert.equal(db.getDictionary().length, 0);
  assert.equal(db.db.prepare("SELECT count(*) FROM library_receipts").pluck().get(), 0);
  db.db.exec("DROP TRIGGER fail_one");
  assert.ok((await save()).success);
  assert.deepEqual(
    db.getTranscriptions().map((row) => row.text),
    ["First", "Next"]
  );
  assert.equal(events.filter(([name]) => name === "transcription-added").length, 2);
});

for (const cancel of [true, false]) {
  test(
    cancel
      ? "Cancel wins before a queued phone save"
      : "ordinary loss after Stop still saves a queued take",
    async (t) => {
      const db = createDb(t);
      if (!db) return;
      db.library.initializeDictionary([]);
      const { main, storage } = setup(t, db);
      const { identity, release } = await holdPaste(t, main);
      const phone = main.phoneDictation;
      const insert = t.mock.method(db, "saveTranscription");
      const write = t.mock.method(storage, "saveAudio");
      const save = phone.save;
      const queued = Promise.withResolvers();
      phone.save = (...args) => {
        const result = save(...args);
        queued.resolve();
        return result;
      };
      const take = phone.startDictation({ ...identity, origin: "app", id: "queued" });
      take.write(Buffer.alloc(3200));
      const reply = take.finish();
      await queued.promise;
      take.end(cancel);
      assert.equal(insert.mock.callCount(), 0);
      await release();
      const result = await reply;
      const count = cancel ? 0 : 1;
      assert.equal(insert.mock.callCount(), count, "Cancel must skip the queued insert");
      assert.equal(write.mock.callCount(), count, "Cancel must skip the queued clip");
      assert.equal(storage.compressAudio.mock.callCount(), count, "Cancel must skip compression");
      assert.equal(result.stored, !cancel);
      assert.equal(db.db.prepare("SELECT count(*) FROM transcriptions").pluck().get(), count);
      assert.equal(events.filter(([name]) => name === "transcription-added").length, count);
    }
  );
}

test("a queued publication checks access again and Cancel still removes its hidden row", async (t) => {
  const db = createDb(t);
  if (!db) return;
  db.library.initializeDictionary([]);
  const { main, storage } = setup(t, db);
  const pending = () => main._savePhoneDictation({ text: "Sample", wav: webm }).rowId;
  const keep = pending();
  const discard = pending();
  const { identity, phone, release } = await holdPaste(t, main);
  const publish = main.phoneDictation.finishSave(keep, "publish", identity);
  const cancel = main.phoneDictation.finishSave(discard, "cancel", identity);
  phone.removePhone("phone");
  phone.addPhone("phone", "Studio");
  await release();
  await Promise.all([publish, cancel]);
  assert.equal(db.getTranscriptions().length, 0, "revoked pending rows cannot be published");
  assert.equal(events.length, 0);
  assert.equal(
    db.db.prepare("SELECT phone_state FROM transcriptions WHERE id=?").pluck().get(keep),
    "pending"
  );
  assert.equal(storage.getAudioPath(discard), null);
  assert.equal(db.db.prepare("SELECT count(*) FROM transcriptions").pluck().get(), 1);
});

test("a failed queued publication stays hidden and a repeat can publish only once", async (t) => {
  const db = createDb(t);
  if (!db) return;
  db.library.initializeDictionary([]);
  const { main } = setup(t, db);
  const { rowId } = main._savePhoneDictation({ text: "Sample", wav: webm });
  db.db.exec(`CREATE TRIGGER reject_publish BEFORE UPDATE OF phone_state ON transcriptions
    BEGIN SELECT RAISE(ABORT, 'rejected'); END`);
  const warn = t.mock.method(logger, "warn", () => {});
  const { identity, release } = await holdPaste(t, main);
  const finish = () => main.phoneDictation.finishSave(rowId, "publish", identity);
  const first = finish();
  await release();
  await first;
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(db.getTranscriptions().length, 0);
  db.db.exec("DROP TRIGGER reject_publish");
  await finish();
  await finish();
  assert.equal(db.getTranscriptions().length, 1);
  assert.equal(events.filter(([name]) => name === "transcription-added").length, 1);
});

test("normal shutdown waits for a recording published by the final close", async (t) => {
  const db = createDb(t);
  if (!db) return;
  db.library.initializeDictionary([]);
  const { main } = setup(t, db);
  const phone = main.phoneDictation;
  const closed = Promise.withResolvers();
  const shutdown = phone.shutdown.bind(phone);
  phone.shutdown = async () => {
    await shutdown();
    closed.resolve();
  };
  const { release } = await holdPaste(t, main, 0, async (identity) => {
    const take = phone.startDictation({ ...identity, origin: "app", id: "c".repeat(32) });
    take.write(Buffer.alloc(3200));
    assert.ok((await take.finish()).stored);
    assert.equal(db.getTranscriptions().length, 0);
    phone.showNear = () => {};
    phone.receiver = { closeLibrary() {}, close: () => take.end(false) };
  });
  const exit = main.shutdownPhoneDictation().then(() => db.getTranscriptions().length);
  await closed.promise;
  await turn();
  await release();
  assert.equal(await exit, 1, "the stopped recording must be visible before normal exit");
  assert.equal(events.filter(([name]) => name === "transcription-added").length, 1);
});

test("a queued Retry allows Cancel and checks it before saving", async (t) => {
  const db = createDb(t);
  if (!db) return;
  db.library.initializeDictionary([]);
  const { main, save } = setup(t, db);
  const first = await save();
  const { request, release } = await holdPaste(t, main);
  const [item] = (await request("other", "history.list")).items;
  const cleaned = Promise.withResolvers();
  main._cleanPhoneText = async () => {
    cleaned.resolve();
    return { text: "Replacement" };
  };
  const operation = "b".repeat(32);
  const retry = await request("other", "history.retry", {
    row: item.row,
    rev: item.rev,
    operation,
  });
  assert.equal(retry.state, "working", "read-only admission must not need the writer");
  await cleaned.promise;
  await turn();
  const job = main.phoneLibrary.activeJob;
  await request("other", "operation.cancel", { operation, action: "history.retry" });
  const result = await release();
  await turn();
  assert.equal(result.added, 256);
  assert.ok(job, "Retry must still be waiting for the writer");
  assert.equal(db.getTranscriptionById(first.id).text, "Sample");
  assert.equal(db.db.prepare("SELECT count(*) FROM library_receipts").pluck().get(), 1);
});

test("Delete and Clear win over a late recording", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { main, storage, call, phone } = setup(t, db);
  const write = t.mock.method(storage, "saveAudio");
  await phone("hello");
  for (const clear of [false, true]) {
    const { id } = await call("db-save-transcription", "Sample", null, { expectAudio: true });
    if (clear) db.db.prepare("UPDATE transcriptions SET cloud_id = 'cloud' WHERE id = ?").run(id);
    const audio = Promise.withResolvers();
    const saving = audio.promise.then((bytes) => call("save-transcription-audio", id, bytes));
    if (clear) {
      assert.ok(call("db-clear-transcriptions", db.library.desktopRevision()).success);
    } else {
      const { items } = await phone("history.list");
      const { row, rev } = items[0];
      const removed = await phone("history.delete", { row, rev, operation: "a".repeat(32) });
      assert.ok(removed.h);
      assert.equal(events.at(-1)[1].id, id);
    }
    assert.equal(main._pendingAudio, null, "removed rows must release quit");
    audio.resolve(webm);
    const result = await saving;
    assert.equal(write.mock.callCount(), 0, "late audio must never reach storage");
    assert.equal(fs.readdirSync(storage.audioDir).length, 0, "late audio must leave no file");
    assert.equal(result.success, false);
    assert.equal(storage.compressAudio.mock.callCount(), 0);
    assert.ok(events.every(([name]) => name !== "transcription-updated"));
  }
});

test("Cancel keeps a hidden row until a failed directory read can be retried", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { main, storage } = setup(t, db);
  const { rowId } = main._savePhoneDictation({ text: "Sample", wav: Buffer.alloc(48) });
  const file = storage.getAudioPath(rowId);
  t.mock.method(
    fs,
    "readdirSync",
    () => {
      throw new Error("locked");
    },
    { times: 1 }
  );
  main._finishPhoneSave(rowId, "cancel");
  assert.ok(fs.existsSync(file));
  assert.equal(db.library.cancelledTakeIds().length, 1, "failed Cancel must keep its cleanup row");
  assert.equal(db.getTranscriptions().length, 0);
  assert.equal(events.length, 0);
  main._runRetentionCleanup();
  assert.equal(fs.existsSync(file), false, "the next sweep must remove the cancelled clip");
  assert.equal(db.library.cancelledTakeIds().length, 0);
});

test("failed discarded and interrupted recordings leave no empty rows", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call } = setup(t, db);
  const { createManager, window } = await loadAudioManager(t, {
    cachePrefix: "audio-fix-recovery-",
    settingsKey: "__phoneAudioRecovery",
  });
  const blob = new Blob([webm]);
  const manager = createManager({ mergeRecordedSegments: async () => blob });
  window.electronAPI.saveTranscription = (...args) => call("db-save-transcription", ...args);
  window.electronAPI.removeEmptyRecording = async (...args) =>
    call("db-remove-empty-recording", ...args);
  window.electronAPI.saveTranscriptionAudio = async () => {
    throw new Error("full");
  };
  await manager.saveDiscardedTranscription(blob, 3);
  const count = () => db.getTranscriptions(50, { includeDiscarded: true }).length;
  assert.equal(count(), 0, "discarded cleanup must use the original revision");
  const interrupted = { sessionId: "rejected-clip", startedAt: 0 };
  assert.equal(await manager._saveInterruptedRecording(interrupted, "Interrupted"), false);
  assert.equal(count(), 0, "a rejected audio call must roll back its own empty row");
  db.db.close();
  db.initDatabase();
  window.electronAPI.saveTranscriptionAudio = async () => ({ success: false });
  await manager.saveDiscardedTranscription(blob, 3);
  assert.equal(count(), 0, "discarded cleanup must also handle a failed reply");
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(
      await manager._saveInterruptedRecording(interrupted, "Interrupted"),
      false,
      "a rejected audio call must allow another recovery"
    );
    assert.equal(count(), 0, "interrupted cleanup must use the original revision");
  }
  db.db.close();
  db.initDatabase();
  window.electronAPI.saveTranscriptionAudio = (...args) =>
    call("save-transcription-audio", ...args);
  assert.ok(await manager._saveInterruptedRecording(interrupted, "Interrupted"));
  const [recovered] = db.getTranscriptions();
  assert.equal(recovered.has_audio, 1, "the next launch must save the clip");
  await call("db-remove-empty-recording", recovered.id, recovered.desktop_rev);
  assert.equal(count(), 1, "a late cleanup must keep a saved clip");
  window.electronAPI.saveTranscriptionAudio = async (...args) => {
    assert.ok(call("db-clear-transcriptions", db.library.desktopRevision()).success);
    return call("save-transcription-audio", ...args);
  };
  assert.equal(
    await manager._saveInterruptedRecording(
      { sessionId: "clear-clip", startedAt: 0 },
      "Interrupted"
    ),
    true,
    "Clear must also discard the interrupted recording from the spool"
  );
  assert.equal(count(), 0);
});

test("Upload and audio expiry announce the committed list revision", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call, main, storage } = setup(t, db);
  const invalidated = t.mock.method(main.phoneLibrary, "invalidateSound");
  t.mock.method(require("../../src/helpers/ffmpegUtils"), "convertToWebm", async (_, file) =>
    fs.writeFileSync(file, webm)
  );
  const result = await call("import-audio-file");
  assert.ok(result.success);
  const { id, desktop_rev: rev } = result.transcription;
  t.mock.method(model, "transcribeLocalAudio", async () => ({ text: "" }));
  assert.equal((await call("retry-transcription", id, { rev })).success, false);
  assert.equal(
    events.at(-1)?.[0],
    "transcription-added",
    "failed speech must leave the upload visible"
  );
  assert.equal(result.revision, db.library.desktopRevision());
  assert.equal(events.at(-1)[1].revision, result.revision);
  fs.utimesSync(storage.getAudioPath(id), new Date(0), new Date(0));
  main._runRetentionCleanup();
  assert.equal(invalidated.mock.calls[0].arguments[0], id);
  assert.equal(events.at(-1)[0], "transcription-updated", "expiry must refresh the window");
  assert.equal(events.at(-1)[1].revision, db.library.desktopRevision());
  assert.equal(call("db-get-transcription", id).has_audio, 0);
  assert.equal(handlers.get("db-get-transcription")({ sender: {} }, id), null);
});

test("a locked Retry copy does not stop startup cleanup or leak paths", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { storage } = setup(t, db);
  const first = path.join(storage.audioDir, "retry-aaaaaa");
  const second = path.join(storage.audioDir, "retry-bbbbbb");
  for (const dir of [first, second]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "audio.wav"), webm);
  }
  const remove = fs.rmSync;
  t.mock.method(fs, "rmSync", (file, options) => {
    if (file === path.join(first, "audio.wav"))
      throw Object.assign(new Error(file), { code: "EBUSY" });
    return remove(file, options);
  });
  const warnings = t.mock.method(logger, "warn", () => {});
  t.mock.method(fs, "readdirSync", () => [path.basename(first), path.basename(second)], {
    times: 1,
  });
  new AudioStorageManager();
  assert.ok(fs.existsSync(first));
  assert.equal(fs.existsSync(second), false, "startup cleanup must continue after a locked copy");
  assert.ok(warnings.mock.callCount() > 0);
  for (const {
    arguments: [, meta],
  } of warnings.mock.calls) {
    assert.deepEqual(Object.keys(meta), ["code"]);
  }
});

test("Dictionary waits for a pending write before it sends the new words", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call } = setup(t, db);
  const write = Promise.withResolvers();
  t.mock.method(db.library, "desktopDictionary", () => write.promise);
  const saving = call("db-apply-dictionary-changes", { add: ["Sample"] });
  assert.equal(events.length, 0, "the Dictionary must not announce an unfinished write");
  const snapshot = { words: ["Sample"], d: "2" };
  write.resolve(snapshot);
  assert.deepEqual(await saving, snapshot);
  assert.deepEqual(events, [["dictionary-updated", snapshot]]);
  t.mock.method(db.library, "dictionarySnapshot", () => snapshot);
  t.mock.method(db.library, "desktopDictionary", async () => {
    throw new Error("busy");
  });
  assert.equal((await call("db-apply-dictionary-changes", {})).success, false);
  assert.equal(events.length, 1);
});

test("review parts can check the same file after close without another directory scan", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { storage, save } = setup(t, db);
  const row = await save();
  const file = storage.getAudioPath(row.id);
  const scans = t.mock.method(fs, "readdirSync");
  const sound = openSound(storage, row);
  sound.close();
  assert.equal(sound.recheck(), true);
  fs.renameSync(file, file + ".old");
  assert.equal(sound.recheck(), false, "a missing clip must end the review");
  fs.writeFileSync(file, webm);
  assert.equal(sound.recheck(), false, "a replacement is a different file");
  assert.equal(scans.mock.callCount(), 1);
});

test("app, keyboard and Retry warnings omit the speech provider body", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { main, call, save } = setup(t, db);
  const marker = "FictionalEcho";
  main.environmentManager.getMistralKey = () => "fake";
  t.mock.method(electron.net, "fetch", async () => ({
    ok: false,
    status: 401,
    text: async () => marker,
  }));
  const warnings = t.mock.method(logger, "warn");
  t.mock.method(console, "warn", () => {});
  const stored = t.mock.method(logger, "appendErrorLog", () => {});
  for (const origin of ["app", "keyboard"]) {
    const take = main.phoneDictation.startDictation({ origin, test: true, id: "sample" });
    take.write(Buffer.alloc(3200));
    assert.equal((await take.finish()).error, "failed");
    take.end(false);
  }
  const { id, desktop_rev: rev } = await save();
  assert.equal((await call("retry-transcription", id, { rev })).success, false);
  for (const spy of [warnings, stored]) {
    const calls = spy.mock.calls.map((c) => c.arguments);
    assert.equal(calls.length, 3);
    assert.ok(!JSON.stringify(calls).includes(marker), "provider echo must stay out of logs");
  }
});

test("only desktop Retry gets an allowed cleanup message after a failure", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { main, call, save } = setup(t, db);
  const { id } = await save();
  const key = "hooks.audioRecording.errorDescriptions.localCleanupFailed";
  let message = key;
  const pill = {
    mainFrame: {},
    send(_, request, text) {
      handlers.get("phone-text-cleaned")(
        { sender: pill, senderFrame: pill.mainFrame },
        request,
        text,
        true,
        message
      );
    },
  };
  delete main._cleanPhoneText;
  main._phoneTexts = new Map();
  main.windowManager.mainWindow = { webContents: pill };
  const retry = () =>
    call("retry-transcription", id, { rev: db.getTranscriptionById(id).desktop_rev });
  assert.equal((await retry()).cleanupMessageKey, key, "desktop Retry needs its cleanup reason");
  const remote = await main._retrySaved(
    db.getTranscriptionById(id),
    undefined,
    new AbortController().signal,
    () => {},
    (row) => row
  );
  assert.ok(remote.cleanupFailed);
  assert.ok(!("cleanupMessageKey" in remote), "the key must stay on the desktop");
  message = "unknown";
  assert.ok(!("cleanupMessageKey" in (await retry())), "reject an unknown cleanup key");
});

function desktopDevelopment(t) {
  const mode = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  electron.app.isPackaged = false;
  t.after(() => {
    if (mode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = mode;
    delete electron.app.isPackaged;
  });
}

test("only the development desktop can change a spoken-word review", async (t) => {
  const db = createDb(t);
  if (!db) return;
  desktopDevelopment(t);
  const { main, call, phone, save } = setup(t, db);
  const row = await save();
  const { id, desktop_rev: rev } = row;
  const channel = "set-transcription-reference";
  const set = (value, version = rev) => call(channel, id, value, version);
  electron.app.isPackaged = true;
  assert.equal(set("Blocked").success, false, "packaged desktop rejects developer writes");
  electron.app.isPackaged = false;
  process.env.NODE_ENV = "production";
  assert.equal(set("Blocked").success, false);
  process.env.NODE_ENV = "development";
  const sender = main.windowManager.controlPanelWindow.webContents;
  const other = { mainFrame: {} };
  for (const event of [{ sender, senderFrame: {} }, { sender: other, senderFrame: other.mainFrame }]) {
    assert.equal(handlers.get(channel)(event, id, "Blocked", rev).success, false, "wrong frame");
  }
  // The trusted window or mode can change while a paste holds the writer.
  for (const change of ["frame", "mode", "packaged"]) {
    db.library.paste = Promise.resolve();
    const pending = set("Blocked");
    db.library.paste = null;
    if (change === "frame") sender.mainFrame = {};
    if (change === "mode") process.env.NODE_ENV = "production";
    if (change === "packaged") electron.app.isPackaged = true;
    assert.equal((await pending).success, false, `queued review must recheck ${change}`);
    process.env.NODE_ENV = "development";
    electron.app.isPackaged = false;
  }
  assert.deepEqual(db.getTranscriptionById(id), row);
  const first = set("Original").transcription;
  assert.equal(first.desktop_rev, db.getTranscriptionById(id).desktop_rev, "current review revision");
  assert.equal(events.at(-1)[1].desktop_rev, first.desktop_rev);
  assert.equal(call(channel, id, null, rev).success, false, "stale review");
  const saved = db.getTranscriptionById(id);
  await phone("hello");
  const [item] = (await phone("history.list")).items;
  for (const value of ["Changed", "", null]) {
    const result = await phone("history.review", {
      row: item.row, rev: item.rev, operation: "d".repeat(32), value,
    });
    assert.equal(result.error, "invalid");
    assert.deepEqual(db.getTranscriptionById(id), saved);
  }
  const silent = set("", first.desktop_rev).transcription;
  assert.equal(silent.reference_text, "");
  assert.equal(set(null, silent.desktop_rev).transcription.reference_text, null);
});

test("Retry blocks edits, but Delete stops Retry and wins", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call, main, phone, save } = setup(t, db);
  const row = await save();
  await phone("hello");
  const { id, desktop_rev: rev } = row;
  const [item] = (await phone("history.list")).items;
  const target = { row: item.row, rev: item.rev };
  const started = Promise.withResolvers();
  const work = Promise.withResolvers();
  t.mock.method(model, "transcribeLocalAudio", (_, { signal }) => {
    started.resolve(signal);
    return work.promise;
  });
  const commit = t.mock.fn();
  const retry = main._retrySaved(
    row,
    undefined,
    new AbortController().signal,
    () => db.library.desktopEntry(id, rev),
    commit
  );
  const signal = await started.promise;
  const edit = call("update-transcription-text", id, "Edited", rev);
  desktopDevelopment(t);
  const review = call("set-transcription-reference", id, "Review", rev);
  const removed = await phone("history.delete", { ...target, operation: "a".repeat(32) });
  const stopped = signal.aborted;
  work.resolve({ text: "Sample" });
  await assert.rejects(retry);
  assert.equal(edit.code, "busy", "Retry must block text edits");
  assert.equal(review.code, "busy", "Retry must block review edits");
  assert.ok(removed.h);
  assert.equal(stopped, true, "Delete must stop Retry immediately");
  assert.equal(commit.mock.callCount(), 0, "deleted row must not be updated");
  assert.equal(db.getTranscriptionById(id), null);
  assert.equal(main._retries.size, 0);
});

test("a desktop Retry blocks phone edits until it finishes", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call, phone, save } = setup(t, db);
  const { id, desktop_rev: rev } = await save();
  await phone("hello");
  const [item] = (await phone("history.list")).items;
  const target = { row: item.row, rev: item.rev };
  const started = Promise.withResolvers();
  const work = Promise.withResolvers();
  t.mock.method(model, "transcribeLocalAudio", () => {
    started.resolve();
    return work.promise;
  });
  const retry = call("retry-transcription", id, { rev });
  await started.promise;
  const edit = await phone("history.edit", { ...target, operation: "a".repeat(32), text: "Edit" });
  const review = await phone("history.review", {
    ...target,
    operation: "b".repeat(32),
    value: "Review",
  });
  work.resolve({ text: "Sample" });
  const result = await retry;
  assert.equal(edit.error, "busy");
  assert.equal(review.error, "invalid");
  assert.ok(result.success);
  const [current] = (await phone("history.list")).items;
  const changed = await phone("history.edit", {
    ...target,
    rev: current.rev,
    operation: "c".repeat(32),
    text: "New",
  });
  assert.ok(changed.rev);
  assert.equal(events.at(-1)[1].desktop_rev, db.getTranscriptionById(id).desktop_rev);
});

test("desktop Delete stops one Retry and Clear stops the others", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { main, call, save } = setup(t, db);
  const first = await save();
  const second = await save();
  const one = new AbortController();
  const two = new AbortController();
  main._retries.set(first.id, { stop: one });
  main._retries.set(second.id, { stop: two });
  const invalidated = t.mock.method(main.phoneLibrary, "invalidateSound");
  assert.equal(call("db-delete-transcription", first.id, 0).success, false);
  assert.equal(one.signal.aborted, false, "a stale Delete must leave Retry alone");
  assert.ok(call("db-delete-transcription", first.id, first.desktop_rev).success);
  assert.ok(one.signal.aborted, "desktop Delete must stop Retry");
  assert.equal(two.signal.aborted, false);
  assert.equal(invalidated.mock.calls[0].arguments[0], first.id);
  assert.ok(call("db-clear-transcriptions", db.library.desktopRevision()).success);
  assert.ok(two.signal.aborted, "Clear must stop every Retry");
  assert.equal(invalidated.mock.calls[1].arguments[0], undefined);
});

for (const origin of ["app", "keyboard"]) {
  test(
    "live " + origin + " speech gets the local engine before a long Retry times out",
    async (t) => {
      const db = createDb(t);
      if (!db) return;
      const { main, save } = setup(t, db);
      const row = await save();
      const started = Promise.withResolvers();
      const held = Promise.withResolvers();
      t.mock.method(model, "transcribeLocalAudio", (_, { signal, onProgress }) => {
        if (!onProgress) return { text: "Live" };
        started.resolve(signal);
        signal.addEventListener("abort", () => held.reject(signal.reason));
        return held.promise;
      });
      const retry = main
        ._retrySaved(
          row,
          undefined,
          new AbortController().signal,
          () => {},
          () => "committed"
        )
        .catch((error) => error.code);
      const signal = await started.promise;
      t.mock.timers.enable({ apis: ["setTimeout"] });
      t.mock.method(AbortSignal, "timeout", (ms) => {
        const deadline = new AbortController();
        setTimeout(() => deadline.abort(), ms);
        return deadline.signal;
      });
      // Warm-up shares the speech queue. A missed preemption costs the entire live deadline.
      t.mock.method(model, "warmLocalModel", async (start) => {
        if (!start && !signal.aborted) t.mock.timers.tick(100000);
        if (!start) held.resolve({ text: "Saved" });
        await held.promise.catch(() => {});
      });
      const take = main.phoneDictation.startDictation({ origin, test: true, id: "sample" });
      take.write(Buffer.alloc(3200));
      const result = await take.finish();
      take.end(false);
      const outcome = await retry;
      assert.equal(result.text, "Live", "live speech must beat the 100-second deadline");
      assert.equal(outcome, "busy");
    }
  );
}
