const test = require("node:test");
const assert = require("node:assert/strict");
const { createDb } = require("./harness/db");

function access(overrides = {}, discarded = false) {
  return {
    rights: {
      home: "edit",
      dictionary: "edit",
      sound: true,
      discarded: true,
      delete: true,
      ...overrides,
    },
    discarded,
    generation: "grant",
    pairing: "pair",
    peer: "phone",
    retention: "on",
    canKeepSound: true,
    check: () => true,
  };
}

function save(db, options = {}) {
  const { id, transcription } = db.saveTranscription("Sample", "raw", options);
  return { id, row: transcription.client_transcription_id };
}

function clip(db, id, text) {
  db.updateTranscriptionAudio(id, {
    hasAudio: 1,
    audioDurationMs: 1250,
    provider: "local",
    model: "test",
    stt: text == null ? undefined : { text },
  });
}

function reopen(db) {
  db.db.close();
  db.initDatabase();
  return db.library;
}

test("same-time rows page once each way, including anchors and null dates", (t) => {
  const db = createDb(t);
  if (!db) return;
  const s = db.library;
  const ctx = access();
  const ids = [];
  db.db.transaction(() => {
    for (let i = 0; i < 93; i++) {
      const row = save(db);
      db.db
        .prepare("UPDATE transcriptions SET timestamp = ? WHERE id = ?")
        .run(i < 4 ? null : "2026-03-08 00:00:00", row.id);
      ids.unshift(row.row);
    }
  })();
  const first = s.historyList(ctx);
  let page = first;
  const order = [];
  do {
    order.push(...page.items.map((item) => item.row));
    if (!page.next) break;
    page = s.historyList(ctx, { cursor: page.next });
  } while (true);
  assert.ok(
    order.length === ids.length && order.every((row, i) => row === ids[i]),
    "same-time rows must all arrive once"
  );
  const back = [];
  while (page.previous) {
    page = s.historyList(ctx, { cursor: page.previous });
    back.unshift(...page.items.map((item) => item.row));
  }
  assert.ok(back.length === 90 && back.every((row, i) => row === ids[i]));
  assert.equal(first.items[0].at, "2026-03-08T00:00:00.000Z");
  const anchored = s.historyList(ctx, { anchor: ids[37] });
  assert.equal(anchored.items[0].row, ids[37]);
  assert.equal(s.historyList(ctx, { cursor: anchored.previous }).items[0].row, ids[7]);
  assert.equal(s.historyList(ctx, { anchor: ids.at(-1) }).items[0].at, null);
  assert.equal(s.historyList(ctx, { anchor: "missing" }).items[0].row, ids[0]);
  assert.throws(() => s.historyList(access({}, true), { cursor: first.next }), { code: "stale" });
  save(db);
  assert.throws(() => s.historyList(ctx, { cursor: first.next }), { code: "stale" });
});

test("hidden rows are gone before revision, action and cursor checks", (t) => {
  const db = createDb(t);
  if (!db) return;
  const s = db.library;
  const ctx = access({}, true);
  const show = save(db);
  for (const phoneState of ["pending", "private", "cancelled", null, "other"]) {
    const { id, row } = save(db, { phoneState });
    clip(db, id);
    assert.throws(
      () => s.historyGet(ctx, { row, rev: "old", field: "text" }),
      { code: "gone" },
      "a hidden direct get must be gone"
    );
    assert.equal(s.changes(ctx, { row, rev: "1" }).state, "gone");
    assert.equal(s.historyList(ctx, { anchor: row }).items[0].row, show.row);
    for (const action of [
      "audio.open",
      "history.retry",
      "history.edit",
      "review",
      "history.delete",
    ]) {
      assert.throws(() => s.entry(ctx, { row, action }), { code: "gone" });
    }
  }
  assert.equal(s.historyList(ctx).items.length, 1);
  assert.throws(() => s.entry(access({ home: "off" }), { row: "absent" }), { code: "denied" });
  assert.throws(() => s.historyList(access({ sound: false }, true)), { code: "denied" });
  assert.throws(() => s.historyList(access({ discarded: false }, true)), { code: "denied" });
  assert.deepEqual(s.changes(access({ dictionary: "off", home: "off" })), {});
});

test("each change counter and revision follows only its visible fields", (t) => {
  const db = createDb(t);
  if (!db) return;
  const s = db.library;
  const plain = access({ sound: false });
  const sound = access();
  const expanded = access({}, true);
  const { row, id } = save(db);
  const counters = (ctx) => [s.changes(ctx).h, s.entry(ctx, { row }).rev];
  const before = counters(plain);
  const full = counters(sound);
  const more = counters(expanded);
  clip(db, id, "first");
  db.setTranscriptionReference(id, "check");
  assert.deepEqual(counters(plain), before);
  assert.notDeepEqual(counters(sound), full);
  assert.notDeepEqual(counters(expanded), more);
  assert.ok(!("durationMs" in s.historyList(plain).items[0]));
  assert.throws(() => s.historyGet(plain, { row, field: "review" }), { code: "denied" });
  const saved = counters(sound);
  db.clearAudioFlags([id]);
  assert.deepEqual(counters(plain), before);
  assert.notDeepEqual(counters(sound), saved);
  const local = s.desktopRevision();
  const hidden = save(db, { phoneState: "private" });
  db.updateTranscriptionText(hidden.id, "local", null);
  assert.deepEqual(counters(plain), before);
  assert.notEqual(s.desktopRevision(), local);
  assert.equal(s.desktopSnapshot().transcriptions.length, 2);
  db.db.prepare("UPDATE transcriptions SET phone_state='private' WHERE id=?").run(id);
  assert.notEqual(s.changes(plain).h, before[0]);
  assert.equal(s.changes(sound, { row, rev: saved[1] }).state, "gone");
  const stamp = s.changes(expanded).h;
  db.deleteTranscription(id);
  assert.equal(s.changes(expanded).h, stamp);
});

test("migration keeps old discarded rows restricted and upgrades once", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.db.exec(`
    DROP TABLE transcriptions;
    DROP TABLE custom_dictionary;
    DROP TABLE library_versions;
    CREATE TABLE transcriptions (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL,
      timestamp DATETIME, created_at DATETIME, status TEXT, client_transcription_id TEXT);
    INSERT INTO transcriptions(text,status,client_transcription_id) VALUES
      ('old','completed','old'), ('discard','discarded','clip');
    CREATE TABLE custom_dictionary(id INTEGER PRIMARY KEY AUTOINCREMENT, word TEXT NOT NULL UNIQUE,
      created_at DATETIME, deleted_at DATETIME);
    INSERT INTO custom_dictionary(word,deleted_at) VALUES ('Écho','old');
  `);
  const s = reopen(db);
  assert.equal(s.entry(access(), { row: "old" }).rev, "1");
  assert.throws(() => s.entry(access(), { row: "clip" }), { code: "gone" });
  assert.equal(s.entry(access({}, true), { row: "clip" }).rev, "1");
  assert.equal(db.db.prepare("SELECT folded FROM custom_dictionary").pluck().get(), "écho");
  assert.equal(s.initializeDictionary(["stale"]).words.length, 0);
  assert.equal(reopen(db).databaseId, s.databaseId);
  assert.equal(db.getTranscriptionById(2).phone_state, "restricted");
});

const retry = { text: "New clean result", rawText: "New speech", provider: "local", model: "test" };

test("a discarded clip can be recovered only in the expanded view and stays restricted", (t) => {
  const db = createDb(t);
  if (!db) return;
  const s = db.library;
  const ctx = access({}, true);
  const ordinary = s.changes(access()).h;
  const { id, row } = save(db, { status: "discarded" });
  clip(db, id);
  const [item] = s.historyList(ctx).items;
  assert.ok(!("preview" in item) && !("more" in item));
  assert.deepEqual(item.actions, ["play", "recover", "delete"]);
  const q = { row, rev: item.rev, operation: "recover", op: "history.retry" };
  for (const field of ["text", "raw", "review"]) {
    assert.throws(() => s.historyGet(ctx, { row, field }), { code: "denied" });
  }
  assert.throws(() => s.write(ctx, q, { retry }), { code: "denied" });
  assert.throws(() => s.write(access(), { ...q, recover: true }, { retry }), { code: "gone" });
  const { result } = s.write(ctx, { ...q, recover: true }, { retry });
  assert.equal(s.historyGet(ctx, { row, field: "text" }).value, retry.text);
  assert.equal(s.desktopSnapshot().transcriptions[0].status, "completed");
  db.clearAudioFlags([id]);
  s.write(ctx, {
    op: "history.edit",
    operation: "edit",
    row,
    rev: s.entry(ctx, { row }).rev,
    text: "Kept",
  });
  assert.equal(s.changes(access()).h, ordinary);
  assert.equal(s.historyList(access()).items.length, 0);
  assert.equal(db.getTranscriptionById(id).phone_state, "restricted");
  assert.throws(() => s.entry(access(), result), { code: "gone" });
  assert.throws(() =>
    db.db.prepare("UPDATE transcriptions SET phone_state='ready' WHERE id=?").run(id)
  );
  const other = save(db, { status: "discarded" });
  clip(db, other.id);
  s.desktopWrite(
    { op: "history.retry", id: other.id, rev: db.getTranscriptionById(other.id).desktop_rev },
    { retry }
  );
  assert.throws(() => s.entry(access(), { row: other.row }), { code: "gone" });
});

test("reviews are read-only even for a fully paired phone", (t) => {
  const db = createDb(t);
  if (!db) return;
  const s = db.library;
  const ctx = access();
  const view = access({ home: "view" });
  const { id, row } = save(db);
  clip(db, id, "first");
  const before = db.getTranscriptionById(id);
  const target = { row, rev: s.entry(ctx, { row }).rev };
  assert.ok(!s.entry(ctx, { row }).actions.includes("reviewSeed"));
  assert.throws(() => s.historyGet(ctx, { row, field: "reviewSeed" }), { code: "invalid" });
  const review = { ...target, op: "history.review", operation: "check", value: "Sample" };
  assert.throws(() => s.write(ctx, review), { code: "invalid" }, "phone cannot create a review");
  assert.deepEqual(db.getTranscriptionById(id), before);
  db.setTranscriptionReference(id, "Original");
  const saved = db.getTranscriptionById(id);
  const { rev } = s.entry(ctx, { row });
  for (const value of ["Edited", "", null]) {
    assert.throws(() => s._update(id, { ...review, value }), { code: "invalid" }, "whole review");
    assert.throws(() => s.write(ctx, { ...review, rev, value }), { code: "invalid" });
    assert.throws(() => s.desktopWrite({ ...review, id, rev: saved.desktop_rev, value }), {
      code: "invalid",
    });
    assert.deepEqual(db.getTranscriptionById(id), saved);
  }
  const section = { field: "review", start: 0, end: 1 };
  assert.throws(() => s._update(id, { ...review, section }), { code: "invalid" }, "review section");
  assert.throws(() => s._update(id, { op: "history.edit", section, text: "X" }), { code: "invalid" });
  assert.deepEqual(db.getTranscriptionById(id), saved);
  s.write(ctx, { row, rev, op: "history.edit", operation: "edit", text: "Updated" });
  assert.equal(db.getTranscriptionById(id).text, "Updated");
  assert.equal(s.historyGet(view, { row, field: "review" }).value, "Original");
  db.setTranscriptionReference(id, "");
  assert.equal(s.historyGet(view, { row, field: "review" }).value, "");
  const failed = save(db, {
    status: "failed",
    errorCode: "internal",
    errorMessage: "private details",
  });
  clip(db, failed.id);
  assert.throws(() => s.historyGet(ctx, { row: failed.row, field: "review" }), { code: "denied" });
  const item = s.historyGet(ctx, { row: failed.row, field: "text" });
  assert.equal(item.reason, "failed");
  assert.ok(!("id" in item) && !("errorMessage" in item) && !("timestamp" in item));
  clip(db, failed.id, "");
  assert.equal(s.historyGet(ctx, { row: failed.row, field: "review" }).value, null);
  assert.throws(() => s.historyGet(ctx, { row: failed.row, field: "raw" }), { code: "denied" });
});

test("a slower Retry cannot replace a newer phone or desktop edit", (t) => {
  const db = createDb(t);
  if (!db) return;
  const s = db.library;
  const ctx = access();
  const { id, row } = save(db);
  clip(db, id, "first");
  db.setTranscriptionReference(id, "spoken");
  const { rev } = s.entry(ctx, { row });
  const desktop = db.getTranscriptionById(id).desktop_rev;
  const edit = s.desktopWrite({ op: "history.edit", id, rev: desktop, text: "  Fixed  " });
  const q = { row, rev, operation: "late", op: "history.retry" };
  assert.throws(
    () => s.write(ctx, q, { retry }),
    { code: "stale" },
    "slow Retry must reject a newer edit"
  );
  assert.equal(db.getTranscriptionById(id).text, "Fixed");
  assert.equal(edit.transcription.reference_text, "spoken");
  assert.equal(edit.transcription.raw_text, "raw");
  assert.equal(s.changes(ctx, { row, rev }).state, "changed");
  assert.equal(edit.revision, s.desktopRevision());
  const updated = s.write(ctx, {
    row,
    rev: s.entry(ctx, { row }).rev,
    operation: "new",
    op: "history.edit",
    text: " Another edit ",
  });
  assert.equal(db.getTranscriptionById(id).raw_text, "raw");
  assert.throws(
    () =>
      s.desktopWrite({ op: "history.retry", id, rev: edit.transcription.desktop_rev }, { retry }),
    { code: "stale" }
  );
  assert.equal(db.getTranscriptionById(id).text, "Another edit");
  const current = { ...q, rev: updated.result.rev, operation: "current" };
  assert.throws(() => s.write(ctx, current, { retry: { ...retry, rawText: "" } }), {
    code: "no_speech",
  });
  assert.equal(db.getTranscriptionById(id).text, "Another edit");
  s.write(ctx, current, { retry });
  const done = db.getTranscriptionById(id);
  assert.equal(done.text, retry.text);
  assert.equal(done.raw_text, retry.rawText);
  assert.equal(done.model, retry.model);
  assert.equal(done.stt_raw_text, "first");
  assert.equal(done.reference_text, "spoken");
});

test("receipts commit with the write, survive restart and never reveal hidden rows", (t) => {
  const db = createDb(t);
  if (!db) return;
  const ctx = access();
  const q = { op: "history.create", operation: "add", text: "  Made up  " };
  const lookup = { action: q.op, operation: q.operation };
  assert.throws(() => db.library.write({ ...ctx, retention: "off" }, q), { code: "history_off" });
  assert.throws(() => db.library.write({ ...ctx, retention: "starting" }, q), {
    code: "not_ready",
  });
  assert.throws(() => db.library.write(access({ home: "view" }), q), { code: "denied" });
  db.db.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON library_receipts
    BEGIN SELECT RAISE(ABORT,'receipt failed'); END`);
  assert.throws(() => db.library.write(ctx, q), /receipt failed/);
  assert.equal(db.getTranscriptions().length, 0);
  db.db.exec("DROP TRIGGER reject_receipt");
  const { result, id } = db.library.write(ctx, q);
  assert.equal(db.getTranscriptionById(id).text, "Made up");
  const s = reopen(db);
  assert.throws(() => s.write(ctx, q), { code: "duplicate" });
  assert.throws(
    () => s.write(ctx, { ...q, op: "history.edit", row: result.row, rev: result.rev }),
    { code: "duplicate" }
  );
  assert.equal(s.receipt(ctx, lookup).row, result.row);
  for (const change of [
    { generation: "next" },
    { peer: "second" },
    { pairing: "next" },
    { discarded: true },
    { rights: { ...ctx.rights, sound: false } },
  ]) {
    assert.equal(s.receipt({ ...ctx, ...change }, lookup).state, "unknown");
  }
  assert.equal(s.receipt(ctx, { ...lookup, action: "history.edit" }).state, "unknown");
  db.db.prepare("UPDATE transcriptions SET phone_state='private' WHERE id=?").run(id);
  assert.deepEqual(s.receipt(ctx, lookup), { state: "done" });
  db.deleteTranscription(id);
  assert.deepEqual(s.receipt(ctx, lookup), { state: "done" });
  db.db.exec("UPDATE library_receipts SET expires = 1");
  assert.equal(s.receipt(ctx, lookup).state, "unknown");
  s.write(ctx, q);
  db.db.exec(`WITH RECURSIVE n(k) AS (VALUES(1) UNION ALL SELECT k+1 FROM n WHERE k<127)
    INSERT INTO library_receipts SELECT peer, 'more-'||k, scope, action, NULL, expires
    FROM library_receipts, n WHERE operation='add'`);
  assert.throws(() => s.write(ctx, { ...q, operation: "again" }), { code: "busy" });
  assert.equal(s.receipt(ctx, lookup).state, "done");
  db.db.exec(`INSERT INTO library_receipts SELECT peer||k,operation,scope,action,NULL,expires
    FROM library_receipts, (SELECT 1 AS k UNION SELECT 2 UNION SELECT 3)`);
  assert.throws(() => s.write({ ...ctx, peer: "fresh" }, q), { code: "busy" });
});

test("Delete checks Edit, Delete, view, revision and grant before unlink and repairs lost sound", (t) => {
  const db = createDb(t);
  if (!db) return;
  const s = db.library;
  const { id, row } = save(db);
  clip(db, id);
  const ctx = access();
  const request = {
    op: "history.delete",
    operation: "delete",
    row,
    rev: s.entry(ctx, { row }).rev,
  };
  let unlinks = 0;
  const hooks = {
    removeAudio: () => {
      unlinks++;
      return true;
    },
  };
  assert.throws(
    () => s.write(access({ home: "view" }), request, hooks),
    { code: "denied" },
    "View cannot delete with a forged Delete flag"
  );
  assert.throws(
    () => s.write(access({ delete: false }), request, hooks),
    { code: "denied" },
    "Edit alone cannot delete"
  );
  let checks = 0;
  assert.throws(
    () => s.write({ ...ctx, check: () => ++checks < 4 }, request, hooks),
    { code: "denied" },
    "revocation must stop removal before unlink"
  );
  assert.equal(unlinks, 0);
  assert.throws(
    () =>
      s.write(ctx, request, {
        removeAudio: () => {
          throw new Error("busy");
        },
      }),
    /busy/
  );
  assert.equal(db.getTranscriptionById(id).has_audio, 1);
  db.updateTranscriptionText(id, "changed", null);
  assert.throws(() => s.write(ctx, request, hooks), { code: "stale" });
  assert.equal(unlinks, 0);
  db.db.exec(
    "CREATE TRIGGER block_delete BEFORE DELETE ON transcriptions BEGIN SELECT RAISE(ABORT,'failed'); END"
  );
  request.rev = s.entry(ctx, { row }).rev;
  assert.throws(() => s.write(ctx, request, hooks), { code: "partial" });
  assert.equal(unlinks, 1);
  assert.equal(db.getTranscriptionById(id).has_audio, 0);
  db.db.exec("DROP TRIGGER block_delete");
  const noSound = access({ sound: false });
  request.rev = s.entry(noSound, { row }).rev;
  s.write(noSound, request, { removeAudio: () => false });
  assert.equal(db.getTranscriptionById(id), null);
  assert.deepEqual(s.receipt(noSound, { operation: "delete", action: request.op }), {
    state: "done",
  });
});

test("the first import commit saves one retryable entry with its receipt", (t) => {
  const db = createDb(t);
  if (!db) return;
  const ctx = access();
  const s = db.library;
  const q = { op: "import.begin", operation: "import" };
  assert.throws(() => s.write({ ...ctx, canKeepSound: false }, q), { code: "history_off" });
  assert.throws(() => s.write(ctx, q, { saveAudio: () => false }), { code: "failed" });
  assert.equal(db.getTranscriptions().length, 0);
  const { result, id, endImport } = s.write(ctx, q, { saveAudio: () => true });
  assert.equal(db.db.prepare("SELECT expires FROM library_receipts").pluck().get(), 0);
  assert.throws(() => s.write(ctx, q), { code: "duplicate" });
  assert.equal(db.getTranscriptionById(id).status, "failed");
  assert.equal(s.receipt(ctx, { action: q.op, operation: q.operation }).row, result.row);
  const updated = s.finishImport(ctx, { ...result, operation: q.operation }, retry);
  assert.throws(() => s.finishImport(ctx, { ...updated.result, operation: q.operation }, retry), {
    code: "duplicate",
  });
  endImport();
  assert.ok(db.db.prepare("SELECT expires FROM library_receipts").pluck().get() > Date.now());
  assert.equal(db.getTranscriptionById(id).status, "completed");
  assert.equal(db.getTranscriptions().length, 1);
});

test("the startup marker keeps an empty Dictionary empty after a crash", (t) => {
  const db = createDb(t);
  if (!db) return;
  const s = db.library;
  const ctx = access();
  assert.throws(() => s.dictionarySnapshot(), { code: "not_ready" });
  assert.throws(() => s.learn(["too early"]), { code: "not_ready" });
  assert.equal(s.changes(ctx).d, undefined);
  const original = s.initializeDictionary(["First"]);
  assert.deepEqual(s.initializeDictionary(["Other"]), original);
  const empty = s.desktopDictionary({ d: original.d, remove: ["First"] });
  assert.equal(empty.words.length, 0);
  const after = reopen(db).initializeDictionary(["First"]);
  assert.equal(after.words.length, 0, "last-word deletion must survive a stale cache at restart");
  assert.equal(after.d, empty.d);
});

test("Dictionary edits and Undo keep later changes from either writer", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const s = db.library;
  const ctx = access();
  const original = s.initializeDictionary([]);
  const learned = s.learn(["Écho"]);
  assert.notEqual(learned.d, original.d);
  const add = { op: "words.add", operation: "add", d: learned.d, words: ["ÉCHO", "Blue", "blue"] };
  assert.throws(() => s.write(access({ dictionary: "view" }), add), { code: "denied" });
  const result = s.write(ctx, add).result;
  assert.equal(result.added, 1);
  assert.deepEqual(db.getDictionary(), ["Écho", "Blue"]);
  assert.equal(
    db.db.prepare("SELECT source FROM custom_dictionary ORDER BY id").pluck().get(),
    "learned"
  );
  assert.throws(
    () => s.desktopDictionary({ d: learned.d, replace: [] }),
    { code: "stale" },
    "a delayed desktop clear must be stale"
  );
  assert.throws(() => s.desktopDictionary({ d: learned.d, add: ["New"], remove: ["Blue"] }), {
    code: "stale",
  });
  const page = await s.wordsList(ctx);
  const wordHandle = page.items[0].wordHandle;
  const change = { op: "words.rename", operation: "rename", wordHandle, d: result.d };
  assert.throws(() => s.write(ctx, { ...change, word: "blue" }), { code: "duplicate" });
  for (const word of [" ", "bad,word", "bad\nword", "a" + String.fromCharCode(0x202e)]) {
    assert.throws(() => s.write(ctx, { ...change, word }), { code: "invalid" });
  }
  const changed = s.write(ctx, { ...change, word: "ÉCHO" });
  assert.deepEqual(db.getDictionary(), ["ÉCHO", "Blue"]);
  assert.equal(changed.result.added, 0);
  assert.throws(() => s.undoLearned(learned.undo), { code: "stale" });
  const remove = { op: "words.remove", operation: "remove", d: changed.result.d, wordHandle };
  const removed = s.write(ctx, remove);
  assert.equal(removed.result.removed, 1);
  assert.deepEqual(removed.delta.remove, ["ÉCHO"]);
  const again = s.learn(["Écho"]);
  assert.throws(() => s.undoLearned(learned.undo), { code: "stale" });
  assert.throws(() => s.write(ctx, { ...remove, operation: "new" }), { code: "stale" });
  assert.equal(s.undoLearned(again.undo).removed, 1);
  db.db.prepare("INSERT INTO custom_dictionary(word) VALUES (?)").run("BLUE");
  const latest = s.changes(ctx).d;
  assert.throws(() => s.desktopDictionary({ d: latest, remove: ["Blue"] }), { code: "duplicate" });
  assert.deepEqual(db.getDictionary(), ["Blue", "BLUE"]);
});

test("a read-only worker pages the whole Dictionary with filters, anchors and long words", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const s = db.library;
  const ctx = access();
  const { d } = s.initializeDictionary([]);
  const word = "名".repeat(90000) + "Écho";
  const words = Array.from({ length: 2700 }, (_, i) => (i % 40 ? "Other" : "Find") + i);
  const add = { op: "words.add", operation: "batch", d, words: [...words, word, "OTHER1"] };
  const batch = s.write(ctx, add);
  assert.equal(batch.result.added, 2701);
  const first = await s.wordsList(ctx, { query: " FiND " });
  const next = await s.wordsList(ctx, { cursor: first.next });
  const last = await s.wordsList(ctx, { cursor: next.next });
  assert.equal(last.next, null);
  const expected = words.filter((w) => w.startsWith("Find"));
  assert.deepEqual(
    [...first.items, ...next.items, ...last.items].map((x) => x.spelling),
    expected
  );
  assert.deepEqual((await s.wordsList(ctx, { cursor: last.previous })).items, next.items);
  const anchor = next.items[9].wordHandle;
  const anchored = await s.wordsList(ctx, { query: "Find", anchor });
  assert.equal(anchored.items[0].wordHandle, anchor);
  assert.ok(anchored.previous);
  const other = await s.wordsList(ctx, { query: "other", anchor });
  assert.equal(other.items[0].spelling, "Other1");
  await assert.rejects(() => s.wordsList(ctx, { cursor: first.next, query: "other" }), {
    code: "stale",
  });
  const rare = await s.wordsList(ctx, { query: word.toLowerCase() });
  assert.equal(rare.items.length, 1);
  const { wordHandle, more, part } = rare.items[0];
  assert.ok(more && part === 0);
  let rebuilt = "";
  let offset = part;
  do {
    const data = s.wordsGet(ctx, { wordHandle, d: rare.d, offset });
    assert.ok(Buffer.byteLength(data.value) <= 32768);
    rebuilt += data.value;
    offset = data.nextPart;
  } while (offset != null);
  assert.ok(rebuilt === word, "the long spelling is complete");
  const waiting = s.wordsList(ctx, { query: "other" });
  s.learn(["New"]);
  await assert.rejects(waiting, { code: "stale" });
  await assert.rejects(() => s.wordsList(ctx, { cursor: first.next }), { code: "stale" });
  assert.throws(() => s.wordsGet(ctx, { wordHandle, d: rare.d }), { code: "stale" });
  const controller = new AbortController();
  const cancelled = s.wordsList(ctx, { query: "old", signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, { code: "cancelled" });
  await assert.rejects(() => s.wordsList(access({ dictionary: "off" })), { code: "denied" });
  let active = true;
  const revoked = s.wordsList({ ...ctx, check: () => active });
  active = false;
  await assert.rejects(revoked, { code: "denied" });
});

test("a 300 KiB transcript reads both ways and the last section stays editable", (t) => {
  const db = createDb(t);
  if (!db) return;
  const s = db.library;
  const ctx = access();
  const base = "🙂".repeat(76800) + "\n\nLast";
  const { id, transcription } = db.saveTranscription(base, base);
  clip(db, id, base);
  const row = transcription.client_transcription_id;
  const { rev } = s.entry(ctx, { row });
  const first = s.historyList(ctx).items[0];
  assert.ok(first.more && Array.from(first.preview).length === 180);
  const read = (offset, field = "text") => s.historyGet(ctx, { row, rev, field, offset });
  let offset = 0;
  let text = "";
  let last;
  let count = 0;
  do {
    const part = read(offset);
    assert.ok(part.section && Buffer.byteLength(part.value) <= 32768);
    assert.ok(!part.value.includes("�") && part.value === read(offset, "raw").value);
    assert.equal(part.previousPart, last?.section.start ?? null);
    text += part.value;
    last = part;
    offset = part.nextPart;
    count++;
    assert.ok(count < 20);
  } while (offset != null);
  assert.ok(
    text === base && last.value.endsWith("Last"),
    "a 300 KiB text must reach its last paragraph"
  );
  const section = last.section;
  assert.equal(read(last.previousPart).nextPart, section.start);
  const modify = {
    op: "history.edit",
    operation: "section",
    row,
    rev,
    section,
    text: "  fixed\n ",
  };
  assert.throws(() => s.write(ctx, { ...modify, section: { ...section, end: 9 } }), {
    code: "stale",
  });
  assert.throws(() => s.write(access({}, true), modify), { code: "stale" });
  const changed = s.write(ctx, modify);
  const saved = db.getTranscriptionById(id);
  assert.ok(
    saved.text === base.slice(0, -last.value.length) + modify.text,
    "section edges keep all spaces"
  );
  assert.ok(saved.raw_text === base);
  assert.throws(() => s.write(ctx, { ...modify, operation: "stale" }), { code: "stale" });
  assert.throws(() => read(0), { code: "stale" });
  const current = changed.result.rev;
  const start = s.historyGet(ctx, { row, field: "text", rev: current }).section;
  assert.throws(() => s.write(ctx, {
    ...modify, rev: current, operation: "check", section: { ...start, field: "review" },
  }));
  assert.deepEqual(db.getTranscriptionById(id), saved);
});

test("a section cannot make the final value blank or target hidden content", (t) => {
  const db = createDb(t);
  if (!db) return;
  const s = db.library;
  const ctx = access();
  const { id, transcription } = db.saveTranscription("Start" + " ".repeat(48000));
  const row = transcription.client_transcription_id;
  const { rev, section } = s.historyGet(ctx, { row, field: "text" });
  const q = { op: "history.edit", operation: "blank", row, rev, section, text: " " };
  assert.throws(() => s.write(ctx, q), { code: "invalid" });
  assert.equal(s.entry(ctx, { row }).rev, rev);
  db.db.prepare("UPDATE transcriptions SET phone_state='private' WHERE id=?").run(id);
  assert.throws(() => s.write(ctx, { ...q, text: "later" }), { code: "gone" });
});

test("pending recordings stay hidden through Cancel, restart and Clear", (t) => {
  const db = createDb(t);
  if (!db) return;
  const s = db.library;
  const ctx = access();
  const before = s.changes(ctx);
  const local = s.desktopRevision();
  const first = save(db, { phoneState: "pending" });
  const second = save(db, { phoneState: "pending" });
  clip(db, first.id);
  assert.equal(s.historyList(ctx).items.length, 0, "the second phone sees no pending row");
  assert.equal(s.desktopSnapshot().transcriptions.length, 0);
  assert.equal(db.getTranscriptionById(first.id), null);
  assert.equal(s.finishTake(first.id, "cancelled"), true);
  assert.equal(s.finishTake(first.id, "cancelled"), null);
  assert.equal(s.finishTake(first.id, "ready"), null);
  assert.equal(s.finishTake(second.id, "unknown"), null);
  assert.equal(s.desktopRevision(), local);
  assert.deepEqual(s.changes(ctx), before);
  const later = reopen(db);
  assert.equal(later.historyList(access({}, true)).items.length, 0);
  assert.equal(later.desktopSnapshot().transcriptions.length, 0);
  assert.ok(db.deleteTranscription(first.id).success);
  const allowed = save(db, { phoneState: "pending" });
  assert.equal(later.finishTake(allowed.id, "ready").client_transcription_id, allowed.row);
  assert.equal(later.finishTake(allowed.id, "cancelled"), null);
  assert.equal(later.historyList(ctx).items[0].row, allowed.row);
  assert.throws(() => later.desktopClear(local), { code: "stale" });
  later.desktopClear(later.desktopRevision());
  assert.equal(later.finishTake(second.id, "ready"), null);
});
