const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setImmediate: turn } = require("node:timers/promises");
const { createDb } = require("./harness/db");
const PhoneLibrary = require("../../src/helpers/phoneLibrary");
const { replyFor } = require("../../src/helpers/phoneLibraryWire");

const operation = "a".repeat(32);
const other = "b".repeat(32);
const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.from("webm")]);
const grants = { home: "edit", dictionary: "edit", sound: true, discarded: true, delete: true };

function setup(t, db, converter) {
  const events = [];
  const tray = { updateTrayMenu() {} };
  const audioDir = path.join(path.dirname(db.db.name), "sound");
  fs.mkdirSync(audioDir);
  const main = {
    _retries: new Map(),
    databaseManager: db,
    _retentionSettingsSynced: true,
    _retentionSettings: { dataRetentionEnabled: true, audioRetentionDays: 1 },
    audioStorageManager: { audioDir, _buildFilename: (id) => `only-whispers-${id}.webm` },
    getTrayManager: () => tray,
    windowManager: { sendToControlPanel: (...args) => events.push(args) },
    phoneDictation: {
      getAccess: (identity) => (identity.generation === "now" ? grants : null),
      getPhoneName: () => "Example phone",
      closeLibrary() {},
    },
    _phoneChange: (op) => events.push(op),
    _retrySaved: async (_entry, _model, _stop, check, commit) => {
      check();
      commit({ text: "Finished.", rawText: "finished" });
    },
  };
  const library = new PhoneLibrary(main, converter);
  let n = 0;
  function connect(connection, peer = "phone") {
    const stop = new AbortController();
    const ctx = { connection, peer, signal: stop.signal, generation: "now", pairing: "pair" };
    const close = () => {
      stop.abort();
      library.close(ctx);
    };
    t.after(close);
    const call = async (op, fields = {}, bytes) => {
      const q = { v: 1, n: ++n, op, ...fields };
      return replyFor(q, await library.request(ctx, q, bytes));
    };
    return { call, ctx, close };
  }
  return { ...connect("control"), library, main, events, audioDir, tray, connect };
}

test("the first empty launch rules out an old Dictionary cache on restart", (t) => {
  const db = createDb(t);
  if (!db) return;
  assert.deepEqual(db.library.initializeDictionary([]).words, []);
  assert.deepEqual(db.library.initializeDictionary(["Old"]).words, [], "keep the empty marker");
});

test("an upgrade cannot resurrect the last word removed before a crash", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.applyDictionaryChanges({ add: ["Maple"] });
  db.db.prepare("DELETE FROM custom_dictionary").run();
  assert.deepEqual(db.library.initializeDictionary(["Maple"]).words, [], "ignore stale word cache");
});

test("cancel cleanup survives an expiry pass and Clear", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { id } = db.saveTranscription("Blue", null, { phoneState: "pending" }).transcription;
  db.library.finishTake(id, "cancelled");
  db.db.exec("UPDATE transcriptions SET created_at='2001-01-01'");
  assert.deepEqual(db.deleteTranscriptionsExpiredBefore(1).ids, [], "keep cancelled until cleanup");
  db.clearTranscriptions();
  assert.deepEqual(db.library.cancelledTakeIds(), [id]);
  assert.ok(db.deleteTranscription(id).success);
  assert.deepEqual(db.library.cancelledTakeIds(), []);
});

test("a cloud deletion immediately hides the row from the editor", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { id } = db.saveTranscription("Sample").transcription;
  db.db.exec("UPDATE transcriptions SET cloud_id='example'");
  db.deleteTranscription(id);
  assert.equal(db.getTranscriptionById(id), null, "deleted drafts must close");
});

test("late audio cannot claim success after deletion", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { id } = db.saveTranscription("Sample").transcription;
  db.deleteTranscription(id);
  assert.equal(db.updateTranscriptionAudio(id, { hasAudio: 1 }).success, false, "no late audio");
});

test("changes checks the open spelling and refuses the lookup without permission", async (t) => {
  const db = createDb(t);
  if (!db) return;
  db.library.initializeDictionary(["Maple"]);
  const { call, main } = setup(t, db);
  await call("hello");
  const { wordHandle } = (await call("words.list")).items[0];
  const fields = { wordHandle };
  assert.equal((await call("changes", fields)).state, "unchanged", "check the open word");
  db.applyDictionaryChanges({ remove: ["Maple"] });
  assert.equal((await call("changes", fields)).state, "gone", "the spelling was removed");
  main.phoneDictation.getAccess = () => ({ ...grants, dictionary: "off" });
  assert.equal((await call("changes", fields)).error, "denied");
});

test("Delete closes a player with a held reply during Retry", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call, connect, main, audioDir, library } = setup(t, db);
  const { id } = db.saveTranscription("Blue");
  main._retries.set(id, new AbortController());
  db.updateTranscriptionAudio(id, { hasAudio: 1 });
  fs.writeFileSync(path.join(audioDir, `${id}.webm`), webm);
  const { session } = await call("hello");
  const [{ row, rev }] = (await call("history.list")).items;
  const target = { row, rev };
  const media = connect("media");
  await media.call("hello", { session });
  await media.call("audio.open", target);
  let live = true;
  main.phoneDictation.closeLibrary = (connection) => {
    if (connection === "media") live = false;
  };
  const held = await media.call("audio.read", { offset: "0", count: "65536" });
  assert.ok(held.ok && held.bytes.length);
  assert.ok((await call("history.delete", { ...target, operation: other })).ok);
  assert.equal(live ? held.bytes.length : 0, 0, "Delete drops the queued sound");
  assert.equal(library.streams.size, 1, "only the control connection remains");
});

test("Retry locks other edits to its row", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call, main } = setup(t, db);
  const { id } = db.saveTranscription("Blue");
  main._retries.set(id, new AbortController());
  await call("hello");
  const [{ row, rev }] = (await call("history.list")).items;
  const edit = await call("history.edit", { row, rev, operation, text: "Green" });
  assert.equal(edit.error, "busy", "Retry blocks edits");
});

test("long reviews recheck the same audio without rescanning the folder", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call, audioDir } = setup(t, db);
  const { id } = db.saveTranscription("Blue", "Blue");
  db.updateTranscriptionAudio(id, { hasAudio: 1 });
  db.setTranscriptionReference(id, "Blue".repeat(50000));
  const file = path.join(audioDir, `${id}.webm`);
  fs.writeFileSync(file, webm);
  await call("hello");
  const [{ row, rev }] = (await call("history.list")).items;
  const scan = t.mock.method(fs, "readdirSync");
  const request = { row, rev, field: "review" };
  const first = await call("history.get", request);
  assert.ok(first.nextPart);
  const next = { ...request, part: first.nextPart };
  assert.ok((await call("history.get", next)).ok);
  assert.equal(scan.mock.callCount(), 1, "one scan for the whole review");
  fs.unlinkSync(file);
  assert.equal((await call("history.get", next)).error, "audio_gone");
});

test("a connection holds at most sixteen cursors across lists, text and Copy", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { library } = setup(t, db);
  const stream = { tokens: new Map() };
  const edge = library.keep(stream, "history.list", 1);
  const part = library.keep(stream, "history.get", 2);
  for (let i = 0; i < 20; i++) library.keep(stream, "history.get", i, "copy");
  assert.ok(stream.tokens.size <= 16, "one shared cursor budget");
  assert.equal(library.resolve(stream, "history.list", edge), 1);
  assert.equal(library.resolve(stream, "history.get", part), 2);
});

function pairedDictionary(t, db) {
  const { main, library } = setup(t, db);
  const PhoneDictation = require("../../src/helpers/phoneDictation");
  const phone = new PhoneDictation({
    userData: path.dirname(db.db.name),
    onChange() {},
    firewall: {},
    library: (...args) => library.request(...args),
    libraryClose: (ctx) => library.close(ctx),
  });
  main.phoneDictation = phone;
  phone.log = () => {};
  phone.state.enabled = true;
  phone.addPhone("phone", "Studio");
  const identity = { ...phone.identities()[0], connection: "paste" };
  let n = 0;
  const call = (op, fields = {}) => phone.request(identity, { v: 1, n: ++n, op, ...fields });
  t.after(() => phone.shutdown());
  return { call, phone };
}

test("removing and pairing again before a paste commits leaves nothing", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { d } = db.library.initializeDictionary([]);
  const { call, phone } = pairedDictionary(t, db);
  assert.deepEqual((await call("hello")).actions, [
    "record", "home", "create", "discarded", "words", "changeWords",
  ]);
  const pending = call("words.add", {
    d,
    operation,
    words: Array.from({ length: 2048 }, (_, i) => "Word" + i),
  });
  await turn();
  phone.removePhone("phone");
  phone.addPhone("phone", "Studio");
  const result = await pending;
  assert.deepEqual(db.getDictionary(), [], "revocation rolls back the full batch");
  assert.equal(result.error, "denied", "old generation cannot get the result");
  assert.equal(db.db.prepare("SELECT count(*) FROM library_receipts").pluck().get(), 0);
});

test("a competing desktop change yields and rechecks the revision", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { d } = db.library.initializeDictionary([]);
  const { call, phone } = pairedDictionary(t, db);
  await call("hello");
  const pending = call("words.add", { d, operation, words: ["Blue", "blue", "Cloud"] });
  const edit = Promise.resolve().then(() => db.library.desktopDictionary({ d, replace: ["Pink"] }));
  const outcome = edit.catch((e) => e.code);
  await turn();
  assert.ok(db.library.paste, "UI runs before the batch commits");
  assert.equal((await pending).added, 2);
  assert.equal(await outcome, "stale", "the old desktop list cannot replace the paste");
  phone.removePhone("phone");
  assert.deepEqual(db.getDictionary(), ["Blue", "Cloud"], "a committed paste stays");
});

test("an older phone paste cannot follow a competing desktop commit", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { d } = db.library.initializeDictionary([]);
  const { call } = pairedDictionary(t, db);
  await call("hello");
  db.db.exec("BEGIN IMMEDIATE");
  const pending = call("words.add", { d, operation, words: ["School"] });
  try {
    await turn();
    db.applyDictionaryChanges({ add: ["Office"] });
  } finally {
    db.db.exec("COMMIT");
  }
  assert.equal((await pending).error, "stale", "check the revision after getting the writer");
  assert.deepEqual(db.getDictionary(), ["Office"]);
});

function pausePaste(t, boundary) {
  const threads = require("node:worker_threads");
  const paused = new Int32Array(new SharedArrayBuffer(4));
  const Original = threads.Worker;
  t.mock.method(
    threads,
    "Worker",
    class extends Original {
      constructor(file, options) {
        super(file, {
          ...options,
          execArgv: ["--require", require.resolve("./harness/pausePaste.cjs")],
          workerData: { ...options.workerData, paused, boundary },
        });
      }
    }
  );
  return async (action) => {
    try {
      await Atomics.waitAsync(paused, 0, 0, 5000).value;
      assert.equal(Atomics.load(paused, 0), 1, "worker reached " + boundary);
      action();
    } finally {
      Atomics.store(paused, 0, 2);
      Atomics.notify(paused, 0);
    }
  };
}

for (const boundary of ["busy", "inserted"]) {
  test(
    "revoke during paste at " + boundary + " rolls back all words and the receipt",
    async (t) => {
      const db = createDb(t);
      if (!db) return;
      const { d } = db.library.initializeDictionary([]);
      const { call, phone } = pairedDictionary(t, db);
      await call("hello");
      const atPause = pausePaste(t, boundary);
      if (boundary === "busy") db.db.exec("BEGIN IMMEDIATE");
      const pending = call("words.add", { d, operation, words: ["Blue", "Green"] });
      await atPause(() => {
        phone.removePhone("phone");
        phone.addPhone("phone", "Studio");
        if (boundary === "busy") db.db.exec("COMMIT");
      });
      const result = await pending;
      assert.deepEqual(db.getDictionary(), [], "no spelling survived " + boundary + " revoke");
      assert.equal(db.db.prepare("SELECT count(*) FROM library_receipts").pluck().get(), 0);
      assert.equal(result.error, "denied");
    }
  );
}

test("without a verified converter the normal app never offers, accepts or stages an import", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call, connect, library, audioDir, events } = setup(t, db);
  const { session, actions } = await call("hello");
  assert.equal(actions.includes("import"), false, "no import offer without isolation");
  assert.equal(
    (await call("import.begin", { operation, formatHint: "unknown" })).error,
    "not_ready"
  );
  assert.equal(library.approval(), null);
  const second = connect("file");
  await second.call("hello", { session });
  const request = { operation, offset: "0", length: "4" };
  assert.equal((await second.call("import.part", request, Buffer.from("file"))).error, "denied");
  assert.equal((await second.call("import.finish", { operation, total: "4" })).error, "denied");
  assert.deepEqual(fs.readdirSync(audioDir), []);
  assert.deepEqual(events, []);
});

test("only the chosen phone can reopen a published take, even with matching take ids", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call, ctx, connect, library, main } = setup(t, db);
  const hello = await call("hello");
  assert.ok(hello.ok && hello.actions.includes("record"));
  const second = connect("other", "other");
  assert.notEqual((await second.call("hello")).binding, hello.binding);
  const row = db.saveTranscription("Blue", null, { phoneState: "pending" }).transcription;
  library.rememberTake({ ...ctx, id: operation }, row.client_transcription_id);
  assert.equal((await call("history.fromTake", { id: operation })).error, "gone");
  db.library.finishTake(row.id, "ready");
  assert.equal((await second.call("history.fromTake", { id: operation })).error, "gone");
  const result = await call("history.fromTake", { id: operation });
  assert.equal(result.row, row.client_transcription_id, "take must return its own saved row");
  const target = { row: result.row, rev: result.rev };
  assert.equal((await call("history.get", { ...target, field: "text" })).value, "Blue");
  main.phoneDictation.getAccess = () => null;
  assert.equal((await call("history.delete", { ...target, operation })).error, "denied");
  assert.equal(db.getTranscriptionById(row.id).text, "Blue");
});

test("a long transfer commits once and its raw and text parts cannot be mixed", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call, events } = setup(t, db);
  await call("hello");
  const text = "rain 🌨 ".repeat(34500) + "End.";
  const bytes = Buffer.from(text);
  const begin = await call("text.begin", {
    field: "text",
    action: "history.create",
    byteLength: String(bytes.length),
    base: { operation },
  });
  assert.equal(begin.ok, true);
  const { transfer } = begin;
  for (let offset = 0; offset < bytes.length; offset += 65003) {
    const data = bytes.subarray(offset, offset + 65003);
    const ack = await call(
      "text.part",
      { transfer, offset: String(offset), length: String(data.length) },
      data
    );
    assert.equal(ack.offset, String(offset + data.length));
  }
  assert.equal((await call("history.list")).items.length, 0);
  const created = await call("text.finish", { transfer, total: String(bytes.length) });
  assert.equal(created.ok, true, "valid parts commit as one value");
  assert.deepEqual(events, ["history.create"]);
  assert.equal((await call("history.create", { operation, text: "again" })).error, "duplicate");
  const target = { row: created.row, rev: created.rev };
  let part = await call("history.get", { ...target, field: "text" });
  assert.equal(
    (await call("history.get", { ...target, field: "raw", part: part.nextPart })).error,
    "stale"
  );
  let value = part.value;
  while (part.nextPart) {
    part = await call("history.get", { ...target, field: "text", part: part.nextPart });
    assert.ok(part.ok);
    value += part.value;
  }
  assert.ok(value === text, "the last Unicode section survives");
  for (let attempt = 0; attempt < 2; attempt++) {
    let cursor;
    let copied = "";
    do {
      const piece = await call("history.get", {
        ...target,
        field: "text",
        copy: true,
        ...(cursor && { part: cursor }),
      });
      assert.ok(piece.ok);
      copied += piece.value;
      cursor = piece.nextPart;
    } while (cursor);
    assert.ok(copied === text, "Copy from the last section reads the full transcript");
  }
  const previous = await call("history.get", { ...target, field: "text", part: part.previousPart });
  assert.ok(previous.ok, "whole Copy keeps navigation on the open section");
  const edited = await call("history.edit", {
    ...target,
    operation: other,
    section: part.section,
    text: "Last.",
  });
  assert.ok(edited.ok);
  const receipt = await call("operation.status", { action: "history.edit", operation: other });
  assert.equal(receipt.rev, edited.rev);
});

test("a skipped input byte or invalid UTF-8 saves nothing", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call } = setup(t, db);
  await call("hello");
  const request = { field: "text", action: "history.create", byteLength: "2", base: { operation } };
  const { transfer } = await call("text.begin", request);
  const bad = await call("text.part", { transfer, offset: "1", length: "1" }, Buffer.of(65));
  assert.equal(bad.error, "invalid", "a skipped byte must fail immediately");
  const next = await call("text.begin", request);
  await call(
    "text.part",
    { transfer: next.transfer, offset: "0", length: "2" },
    Buffer.of(65, 0xff)
  );
  assert.equal(
    (await call("text.finish", { transfer: next.transfer, total: "2" })).error,
    "invalid"
  );
  assert.equal((await call("history.list")).items.length, 0);
});

test("a player is tied to one stream and reads checked ranges to exact EOF", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call, connect, audioDir, close } = setup(t, db);
  const { id } = db.saveTranscription("Music", "music");
  db.updateTranscriptionAudio(id, { hasAudio: 1, audioDurationMs: null });
  const file = path.join(audioDir, `${id}.webm`);
  fs.writeFileSync(file, Buffer.from("RIFF0000WAVE"));
  fs.truncateSync(file, 40 * 1024 * 1024);
  const { session } = await call("hello");
  const [item] = (await call("history.list")).items;
  const target = { row: item.row, rev: item.rev };
  const wrong = connect("wrong", "second");
  assert.equal((await wrong.call("hello", { session })).error, "denied");
  const media = connect("media");
  await media.call("hello", { session });
  const opened = await media.call("audio.open", target);
  assert.equal(opened.format, "wav");
  const range = (pos) => media.call("audio.read", { offset: String(pos), count: "65536" });
  assert.equal((await range(41943038)).length, "2", "short final range must not be padded");
  assert.equal((await range(41943040)).length, "0");
  fs.appendFileSync(file, "x");
  assert.equal((await range(0)).error, "audio_gone", "a modified recording cannot continue");
  fs.unlinkSync(file);
  assert.equal((await call("history.get", { ...target, field: "review" })).error, "audio_gone");
  close();
  assert.equal((await range(0)).error, "denied");
});

test("a late retry after Cancel cannot publish or replace the old text", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call, main } = setup(t, db);
  const { id } = db.saveTranscription("Original", null);
  db.updateTranscriptionAudio(id, { hasAudio: 1 });
  await call("hello");
  const [{ row, rev }] = (await call("history.list")).items;
  const delayed = Promise.withResolvers();
  main._retrySaved = async (_entry, _model, _signal, _check, commit) => {
    await delayed.promise;
    commit({ text: "Late", rawText: "late" });
  };
  const status = { operation, action: "history.retry" };
  assert.equal((await call("history.retry", { operation, row, rev })).state, "working");
  assert.equal((await call("history.retry", { operation: other, row, rev })).error, "busy");
  await call("operation.cancel", status);
  delayed.resolve();
  await turn();
  assert.equal(db.getTranscriptionById(id).text, "Original", "Cancel must win before the commit");
  assert.equal((await call("operation.status", status)).error, "cancelled");
});

const converter = {
  available: async () => true,
  convert: async (input, output, { onProgress }) => {
    assert.equal(fs.statSync(input).size, 4);
    fs.writeFileSync(output, webm, { flag: "wx" });
    onProgress(webm.length);
  },
};

async function upload(t, db, engine = converter, size = "4") {
  const env = setup(t, db, engine);
  const { call, connect, library } = env;
  const { session, actions } = await call("hello");
  assert.ok(actions.includes("import"));
  const media = connect("file");
  await media.call("hello", { session });
  const begin = await call("import.begin", {
    operation,
    formatHint: "mp4",
    byteLength: size ?? undefined,
  });
  assert.equal(begin.state, "awaitingApproval");
  const allow = () => library.answer(library.approval().id, true);
  const part = (offset = "0") =>
    media.call("import.part", { operation, offset, length: "4" }, Buffer.from("file"));
  const finish = (total = "4") => media.call("import.finish", { operation, total });
  const status = (action = "status") =>
    call(`operation.${action}`, { operation, action: "import.begin" });
  return { ...env, allow, part, finish, status };
}

test("a fresh desktop approval gates the first byte and produces one saved result", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call, part, tray, library, allow, finish, audioDir, status, events } = await upload(
    t,
    db
  );
  assert.equal(tray.reviewPhoneImport, true);
  assert.equal(library.answer("wrong", true), false);
  assert.equal((await part()).error, "denied", "approval must precede any file write");
  assert.deepEqual(fs.readdirSync(audioDir), []);
  const id = library.approval().id;
  assert.equal(allow(), true);
  assert.equal(library.answer(id, true), false);
  assert.equal(tray.reviewPhoneImport, false);
  assert.equal((await status()).state, "ready");
  assert.equal((await part()).offset, "4");
  await finish();
  await turn();
  const result = await status();
  assert.equal(result.state, "done");
  const list = await call("history.list");
  assert.equal(list.items.length, 1, "an import and Retry must share one row");
  assert.equal(list.items[0].row, result.row);
  assert.equal(list.items[0].preview, "Finished.");
  assert.equal((await call("import.begin", { operation, formatHint: "mp4" })).error, "duplicate");
  assert.deepEqual(
    events.filter((e) => typeof e === "string"),
    ["import.begin", "history.retry"]
  );
  assert.equal(fs.readdirSync(audioDir).length, 1);
  const closed = library.streams.get("control");
  const repeated = t.mock.method(closed.job, "finish");
  library.close(closed.context);
  assert.equal(repeated.mock.callCount(), 0, "closing a finished job must not finalize it again");
});

for (const why of ["expiry", "offset", "size", "close", "retention"]) {
  test(`import ${why} leaves no partial file or visible row`, async (t) => {
    const db = createDb(t);
    if (!db) return;
    const { audioDir, call, part, finish, close, library, allow, main } = await upload(t, db);
    if (why === "expiry") {
      const prompt = library.approval();
      prompt.expiresAt = Date.now() - 1;
      assert.equal(library.answer(prompt.id, true), false);
    } else {
      allow();
      if (why === "offset") {
        assert.equal((await part("1")).error, "invalid", "only the next offset is accepted");
      } else {
        await part();
        if (why === "size") assert.equal((await finish("3")).error, "invalid");
        if (why === "close") close();
        if (why === "retention") {
          main._retentionSettings.dataRetentionEnabled = false;
          assert.equal((await finish()).error, "history_off");
        }
      }
    }
    assert.equal(library.activeJob, null);
    assert.deepEqual(fs.readdirSync(audioDir), []);
    if (why !== "close") assert.equal((await call("history.list")).items.length, 0);
  });
}

test("a locked private folder cannot undo the receipt or block the next approval", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { call, allow, part, finish, status, audioDir, library } = await upload(t, db);
  allow();
  await part();
  const remove = fs.rmSync;
  const locked = t.mock.method(fs, "rmSync", (dir, options) => {
    if (path.basename(dir).startsWith("phone-import-")) throw new Error("locked");
    return remove(dir, options);
  });
  await finish();
  await turn();
  locked.mock.restore();
  assert.equal((await status()).state, "done");
  assert.equal(library.activeJob, null);
  const next = await call("import.begin", { operation: other, formatHint: "unknown" });
  assert.equal(next.state, "awaitingApproval");
  assert.equal(
    fs.readdirSync(audioDir).some((file) => file.startsWith("phone-import-")),
    false
  );
  library.answer(library.approval().id, false);
});

test("revoking a file during conversion drops even a late successful output", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const delayed = Promise.withResolvers();
  const engine = {
    ...converter,
    convert: async (...args) => {
      await delayed.promise;
      await converter.convert(...args);
    },
  };
  const { call, allow, part, finish, close, audioDir } = await upload(t, db, engine);
  allow();
  await part();
  assert.equal((await finish()).state, "working");
  close();
  delayed.resolve();
  await turn();
  assert.equal((await call("history.list")).error, "denied");
  assert.deepEqual(fs.readdirSync(audioDir), []);
  assert.equal(
    db.library.desktopSnapshot().transcriptions.length,
    0,
    "an abandoned upload must stay unpublished"
  );
});

test("stopping after import keeps exactly the retryable recording", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const { main, part, finish, allow, status, call } = await upload(t, db, converter, null);
  const delayed = Promise.withResolvers();
  main._retrySaved = async (_entry, _model, signal) => {
    await delayed.promise;
    signal.throwIfAborted();
  };
  allow();
  await part();
  await finish();
  await turn();
  assert.ok((await status()).saved);
  await status("cancel");
  delayed.resolve();
  await turn();
  assert.equal((await status()).retryStopped, true);
  const list = (await call("history.list")).items;
  assert.equal(list.length, 1);
  assert.ok(list[0].status === "failed" && list[0].actions.includes("retry"));
});
