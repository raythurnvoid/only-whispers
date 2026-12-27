const threads = require("node:worker_threads");
const { parseDbTimestamp } = require("./dbTimestamp");
const { installLibrary, visible } = require("./phoneLibraryStoreSchema");
const RECEIPT_MS = 10 * 60 * 1000;

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function grants(ctx) {
  if (!ctx.rights || ctx.check?.() !== true || ctx.signal?.aborted) fail("denied");
  return ctx.rights;
}

function viewOf(ctx) {
  const rights = grants(ctx);
  if (!["view", "edit"].includes(rights.home)) fail("denied");
  if (ctx.discarded) {
    if (rights.sound !== true || rights.discarded !== true) fail("denied");
    return "expanded";
  }
  return rights.sound === true ? "sound" : "ordinary";
}

function requireDictionary(ctx, edit = false) {
  const { dictionary } = grants(ctx);
  if (dictionary !== "edit" && (edit || dictionary !== "view")) fail("denied");
}

function requireAction(ctx, action) {
  if (["words.add", "words.rename", "words.remove"].includes(action)) {
    requireDictionary(ctx, true);
    return;
  }
  const view = viewOf(ctx);
  const read = ["audio.open", "text", "raw", "review"].includes(action);
  const edit = [
    "history.create",
    "history.edit",
    "history.retry",
    "history.delete",
    "import.begin",
  ].includes(action);
  if (!read && !edit) fail("invalid");
  if (edit && ctx.rights.home !== "edit") fail("denied");
  if (action === "history.delete" && ctx.rights.delete !== true) fail("denied");
  if (
    view === "ordinary" &&
    ["audio.open", "review", "history.retry", "import.begin"].includes(action)
  )
    fail("denied");
}

function describe(data, rights) {
  const { row, rev, timestamp, status } = data;
  const actions = [];
  const item = {
    row,
    rev,
    at: parseDbTimestamp(timestamp)?.toISOString() ?? null,
    status,
    actions,
  };
  const edit = rights.home === "edit";
  const discarded = status === "discarded";
  if (!discarded) {
    actions.push("text");
    if (status === "completed" && data.raw) actions.push("raw");
    if (status === "completed" && edit) actions.push("edit");
    if (status === "failed") {
      const code = data.error_code;
      item.reason = "failed";
      if (code === "NO_SPEECH_DETECTED" || code === "no_speech") item.reason = "no_speech";
      if (
        [
          "model_setup",
          "MODEL_NOT_FOUND",
          "MODEL_NOT_AVAILABLE",
          "PROVIDER_MODEL_NOT_FOUND",
        ].includes(code)
      ) {
        item.reason = "model_setup";
      }
    }
    if (data.preview != null) {
      const chars = Array.from(data.preview.toString("utf8"));
      item.preview = chars.slice(0, 180).join("");
      item.more = chars.length > 180;
    }
  }
  if (data.has_audio === 1 && rights.sound === true) {
    if (data.audio_duration_ms != null) item.durationMs = data.audio_duration_ms;
    actions.push("play");
    if (edit) actions.push(discarded ? "recover" : "retry");
    if (status === "completed" || (status === "failed" && data.silent)) {
      actions.push("review");
    }
  }
  if (edit && rights.delete === true) actions.push("delete");
  return item;
}

function historyColumns(view) {
  return `id, client_transcription_id AS row, timestamp, status, CAST(${view}_rev AS TEXT) AS rev,
    raw_text IS NOT NULL AS raw, error_code${
      view === "ordinary" ? "" : ", has_audio, audio_duration_ms, stt_raw_text = '' AS silent"
    }`;
}

const fields = {
  text: "text",
  raw: "raw_text",
  review: "reference_text",
};

// Leave room for a four-byte character. Each boundary can move back up to three bytes.
// The previous boundary can then be found without reading the whole field or a list of parts.
const stride = 32768 - 3;
function readPart(db, source, param, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0) fail("invalid");
  const grid = Math.ceil(offset / stride) * stride;
  const first = Math.max(0, grid - stride - 3);
  // SQLite can return NULL for a slice of an empty BLOB. An empty review means silence.
  const bytes = db
    .prepare(
      `SELECT CASE WHEN octet_length(${source.column}) = 0 THEN zeroblob(0)
    ELSE substr(CAST(${source.column} AS BLOB), ?, ?) END FROM ${source.from}`
    )
    .pluck()
    .get(first + 1, grid + stride - first + 1, param);
  if (bytes === undefined) fail("gone");
  if (bytes === null) return { value: null, nextPart: null, previousPart: null };
  function boundary(pos) {
    while ((bytes[pos - first] & 0xc0) === 0x80) pos--;
    return pos;
  }
  if (boundary(grid) !== offset || (offset && offset >= first + bytes.length)) fail("stale");
  const nextPart = first + bytes.length > grid + stride ? boundary(grid + stride) : null;
  const previousPart = offset ? boundary(grid - stride) : null;
  const value = bytes.toString(
    "utf8",
    offset - first,
    nextPart == null ? bytes.length : nextPart - first
  );
  return { value, nextPart, previousPart };
}

// The same whitespace as String.trim(), for a section saved entirely inside SQLite.
const whitespace = String.fromCodePoint(
  9,
  10,
  11,
  12,
  13,
  32,
  160,
  5760,
  8192,
  8193,
  8194,
  8195,
  8196,
  8197,
  8198,
  8199,
  8200,
  8201,
  8202,
  8232,
  8233,
  8239,
  8287,
  12288,
  65279
);

class PhoneLibraryStore {
  constructor(manager, existing) {
    this.manager = manager;
    this.db = manager.db;
    if (existing) {
      this.databaseId = existing;
      return;
    }
    installLibrary(this.db);
    // An import that was still transcribing when the app stopped has a saved row.
    this.db
      .prepare("UPDATE library_receipts SET expires = ? WHERE expires = 0")
      .run(Date.now() + RECEIPT_MS);
    this.databaseId = this.db.prepare("SELECT database_id FROM library_versions").pluck().get();
  }

  finishTake(id, outcome) {
    const cancel = outcome === "cancelled" || outcome === "cancel";
    if (!cancel && outcome !== "ready" && outcome !== "publish") return null;
    return this.db.transaction(() => {
      const changed = this.db
        .prepare(
          `UPDATE transcriptions SET phone_state =
          CASE WHEN ? THEN 'cancelled' WHEN status = 'discarded' THEN 'restricted' ELSE 'ready' END
          WHERE id = ? AND deleted_at IS NULL AND phone_state = 'pending'`
        )
        .run(Number(cancel), id);
      if (!changed.changes) return null;
      return cancel || this.manager.getTranscriptionById(id);
    })();
  }

  cancelledTakeIds() {
    return this.db
      .prepare(
        "SELECT id FROM transcriptions WHERE phone_state = 'cancelled' AND deleted_at IS NULL"
      )
      .pluck()
      .all();
  }

  desktopRevision() {
    return this.db.prepare("SELECT CAST(desktop AS TEXT) FROM library_versions").pluck().get();
  }

  desktopSnapshot(limit = 50, options = {}) {
    return this.db.transaction(() => ({
      transcriptions: this.manager.getTranscriptions(limit, options),
      revision: this.desktopRevision(),
    }))();
  }

  desktopEntry(id, rev) {
    const item = this.db
      .prepare(
        `SELECT id, desktop_rev, status FROM transcriptions WHERE id = ? AND ${visible("desktop")}`
      )
      .get(id);
    if (!item) fail("gone");
    if (String(item.desktop_rev) !== String(rev)) fail("stale");
    return item;
  }

  desktopClear(revision) {
    return this.db
      .transaction(() => {
        if (this.desktopRevision() !== String(revision)) fail("stale");
        return { ...this.manager.clearTranscriptions(), revision: this.desktopRevision() };
      })
      .immediate();
  }

  initializeDictionary(words) {
    return this.db
      .transaction(() => {
        if (!this.db.prepare("SELECT initialized FROM library_versions").pluck().get()) {
          // AUTOINCREMENT remembers even the last word removed just before an upgrade.
          const used = this.db
            .prepare("SELECT 1 FROM sqlite_sequence WHERE name='custom_dictionary' AND seq > 0")
            .get();
          if (!used && !this.db.prepare("SELECT 1 FROM custom_dictionary LIMIT 1").get()) {
            if (!Array.isArray(words)) fail("invalid");
            this.manager.applyDictionaryChanges({ add: words });
          }
          this.db.prepare("UPDATE library_versions SET initialized = 1").run();
        }
        return this.dictionarySnapshot();
      })
      .immediate();
  }

  _scope(ctx) {
    if (!ctx.peer || !ctx.generation) fail("denied");
    const { home, dictionary, sound, discarded, delete: remove } = ctx.rights;
    return JSON.stringify([
      ctx.pairing,
      ctx.generation,
      home,
      dictionary,
      sound,
      discarded,
      remove,
      !!ctx.discarded,
    ]);
  }

  checkOperation(ctx, { op, operation }) {
    requireAction(ctx, op);
    this._scope(ctx);
    if (!operation) fail("invalid");
    if (op === "history.create" || op === "import.begin") {
      if (ctx.retention === "starting") fail("not_ready");
      if (ctx.retention !== "on" || (op === "import.begin" && !ctx.canKeepSound))
        fail("history_off");
    }
    if (op.startsWith("words.")) this._dictionaryRevision();
    // Text, Retry and Import also check before doing work. Keep that check read-only.
    const counts = this.db
      .prepare(
        `SELECT count(*) AS total, sum(peer = ?) AS own, max(peer = ? AND operation = ?) AS duplicate
         FROM library_receipts WHERE expires = 0 OR expires > ?`
      )
      .get(ctx.peer, ctx.peer, operation, Date.now());
    if (counts.duplicate) fail("duplicate");
    if (counts.total >= 512 || counts.own >= 128) fail("busy");
  }

  receipt(ctx, { operation, action }) {
    requireAction(ctx, action);
    if (action.startsWith("words.")) this._dictionaryRevision();
    const scope = this._scope(ctx);
    return this.db.transaction(() => {
      const match = this.db
        .prepare(
          `SELECT target FROM library_receipts
        WHERE peer = ? AND operation = ? AND scope = ? AND action = ? AND (expires = 0 OR expires > ?)`
        )
        .get(ctx.peer, operation, scope, action, Date.now());
      if (!match) return { state: "unknown" };
      if (match.target && !action.startsWith("words.")) {
        const item = this._lookup(viewOf(ctx), match.target);
        if (item) return { state: "done", row: item.row, rev: item.rev };
      }
      return { state: "done" };
    })();
  }

  _homeRevision(view) {
    return this.db.prepare(`SELECT CAST(${view} AS TEXT) FROM library_versions`).pluck().get();
  }

  changes(ctx, { row, rev, wordHandle } = {}) {
    const rights = grants(ctx);
    return this.db.transaction(() => {
      const result = {};
      if (rights.home === "view" || rights.home === "edit" || row != null || ctx.discarded) {
        const view = viewOf(ctx);
        result.h = this._homeRevision(view);
        if (row != null) {
          const item = this._lookup(view, row);
          result.state = !item ? "gone" : item.rev === rev ? "unchanged" : "changed";
        }
      }
      if (wordHandle != null) {
        requireDictionary(ctx);
        const found = this.db
          .prepare(
            "SELECT 1 FROM custom_dictionary WHERE client_dict_id = ? AND deleted_at IS NULL"
          )
          .get(wordHandle);
        result.state = found ? "unchanged" : "gone";
      }
      if (rights.dictionary === "view" || rights.dictionary === "edit") {
        const d = this.db
          .prepare("SELECT CAST(d AS TEXT) FROM library_versions WHERE initialized = 1")
          .pluck()
          .get();
        if (d) result.d = d;
      }
      return result;
    })();
  }

  _lookup(view, row) {
    return this.db
      .prepare(
        `SELECT ${historyColumns(view)}, sort_at FROM transcriptions
      WHERE client_transcription_id = ? AND ${visible(view)}`
      )
      .get(row);
  }

  entry(ctx, { row, rev, action, recover = false }) {
    const view = viewOf(ctx);
    if (action) requireAction(ctx, action);
    const data = this._lookup(view, row);
    if (!data) fail("gone");
    if (rev != null && data.rev !== rev) fail("stale");
    const item = describe(data, ctx.rights);
    const { actions, status } = item;
    if (action) {
      if (["audio.open", "history.retry", "review"].includes(action) && !data.has_audio)
        fail("audio_gone");
      if (action === "history.retry" && recover !== (status === "discarded")) fail("denied");
      const need =
        {
          "audio.open": "play",
          "history.retry": recover ? "recover" : "retry",
          "history.edit": "edit",
          "history.delete": "delete",
        }[action] ?? action;
      if (!actions.includes(need) && !(action === "raw" && status === "completed")) fail("denied");
    }
    return { ...item, id: data.id, timestamp: data.timestamp, hasAudio: data.has_audio === 1 };
  }

  historyList(ctx, { cursor, anchor } = {}) {
    const view = viewOf(ctx);
    return this.db.transaction(() => {
      const h = this._homeRevision(view);
      if (cursor && (anchor != null || cursor.h !== h || cursor.view !== view)) fail("stale");
      const start = anchor ? this._lookup(view, anchor) : cursor;
      const back = cursor?.back === true;
      const order = back ? "ASC" : "DESC";
      const op = anchor ? "<=" : back ? ">" : "<";
      const where = visible(view);
      const values = start ? [start.sort_at, start.id] : [];
      const rows = this.db
        .prepare(
          `SELECT ${historyColumns(view)}, sort_at,
        CASE WHEN status != 'discarded' THEN substr(CAST(text AS BLOB), 1, 724) END AS preview
        FROM transcriptions WHERE ${where}
        ${start ? `AND (sort_at,id) ${op} (?,?)` : ""}
        ORDER BY sort_at ${order}, id ${order} LIMIT 31`
        )
        .all(...values);
      const more = rows.length > 30;
      if (more) rows.pop();
      if (back) rows.reverse();
      const before =
        !!cursor ||
        (start &&
          this.db
            .prepare(
              `SELECT 1 FROM transcriptions
        WHERE ${where} AND (sort_at,id) > (?,?) LIMIT 1`
            )
            .get(...values));
      const link = ({ id, sort_at }, back) => ({ id, sort_at, h, view, back });
      return {
        h,
        items: rows.map((row) => describe(row, ctx.rights)),
        next: rows.length && (back || more) ? link(rows.at(-1), false) : null,
        previous: rows.length && (back ? more : before) ? link(rows[0], true) : null,
      };
    })();
  }

  historyGet(ctx, { row, rev, field, offset = 0 }) {
    if (!Object.hasOwn(fields, field)) fail("invalid");
    if (offset && !rev) fail("stale");
    return this.db.transaction(() => {
      const {
        id,
        timestamp: _time,
        hasAudio: _audio,
        ...item
      } = this.entry(ctx, { row, rev, action: field });
      const part = readPart(
        this.db,
        { column: fields[field], from: "transcriptions WHERE id = ?" },
        id,
        offset
      );
      const editable = field === "text" && item.actions.includes("edit");
      const section =
        editable && (part.nextPart != null || offset > 0)
          ? {
              row,
              rev: item.rev,
              field,
              start: offset,
              end: offset + Buffer.byteLength(part.value),
              view: viewOf(ctx),
            }
          : null;
      return { ...item, ...part, section };
    })();
  }

  async wordsList(ctx, { query, cursor, anchor, signal } = {}) {
    requireDictionary(ctx);
    const d = this._dictionaryRevision(cursor?.d);
    if (cursor && (anchor != null || (query != null && cursor.query !== query))) fail("stale");
    if (signal?.aborted) fail("cancelled");
    query ??= cursor?.query ?? "";
    const data = await new Promise((resolve) => {
      const file = require
        .resolve("./phoneLibraryStoreSearch")
        .replace(/app\.asar([/\\])/, "app.asar.unpacked$1");
      const worker = new threads.Worker(file, {
        workerData: {
          query,
          anchor,
          d,
          databaseId: this.databaseId,
          file: this.db.name,
          cursor: cursor && { position: cursor.position, back: cursor.back },
        },
      });
      const stop = () => {
        resolve({ error: "cancelled" });
        worker.terminate();
      };
      signal?.addEventListener("abort", stop, { once: true });
      worker.once("message", resolve);
      worker.once("error", () => resolve({ error: "failed" }));
      worker.once("exit", () => {
        signal?.removeEventListener("abort", stop);
        resolve({ error: "failed" });
      });
    });
    requireDictionary(ctx);
    if (signal?.aborted) fail("cancelled");
    if (data.error) fail(data.error);
    this._dictionaryRevision(d);
    const link = (position, back) => (position == null ? null : { position, back, d, query });
    return {
      items: data.items,
      d,
      next: link(data.next, false),
      previous: link(data.previous, true),
    };
  }

  wordsGet(ctx, { wordHandle, d, offset = 0 }) {
    requireDictionary(ctx);
    return this.db.transaction(() => {
      if (this._dictionaryRevision() !== d) fail("stale");
      const part = readPart(
        this.db,
        {
          column: "word",
          from: "custom_dictionary WHERE deleted_at IS NULL AND client_dict_id = ?",
        },
        wordHandle,
        offset
      );
      return { wordHandle, d, ...part };
    })();
  }

  _changeWords({ add = [], remove = [] }, source) {
    const incoming = this.manager._normalizeDictionaryWords(add);
    const old = this.manager._normalizeDictionaryWords(remove);
    const matches = this.manager._dictionaryMatches(new Set([...incoming.keys(), ...old.keys()]));
    for (const [key, word] of old) {
      const found = matches.get(key);
      if (!found || found.deleted_at || found.word !== word) fail("stale");
    }
    for (const key of incoming.keys()) {
      const found = matches.get(key);
      if (!found || found.deleted_at || old.has(key)) continue;
      if (old.size) fail("duplicate");
      incoming.delete(key);
    }
    const delta = { add: [...incoming.values()], remove: [...old.values()] };
    const result = this.manager.applyDictionaryChanges(delta, source, matches);
    const rename = [...old.keys()].filter((key) => incoming.has(key)).length;
    if (result.added !== incoming.size - rename || result.removed !== old.size - rename)
      fail("duplicate");
    if (old.size && incoming.size) {
      const after = this.manager._dictionaryMatches(incoming.keys());
      for (const [key, spelling] of incoming) {
        const word = after.get(key);
        if (!word || word.deleted_at || word.word !== spelling) fail("duplicate");
      }
    }
    return { result, delta };
  }

  async addWords(ctx, request, signal) {
    requireDictionary(ctx, true);
    if (this.paste) fail("busy");
    const { peer, pairing, generation, rights } = ctx;
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const revoke = () => Atomics.compareExchange(gate, 0, 0, 1);
    signal.addEventListener("abort", revoke, { once: true });
    try {
      const file = __filename.replace(/app\.asar([/\\])/, "app.asar.unpacked$1");
      const worker = new threads.Worker(file, {
        workerData: {
          paste: request,
          file: this.db.name,
          databaseId: this.databaseId,
          gate,
          context: { peer, pairing, generation, rights },
        },
      });
      // One SQLite writer. Every waiter gets its turn even if this batch failed.
      // On a worker error, wait for exit so its connection has released the lock.
      this.paste = new Promise((resolve) => {
        let result;
        worker.once("message", (reply) => {
          result = reply;
        });
        worker.once("error", () => {
          result = null;
        });
        worker.once("exit", () => resolve(result ?? { error: "failed" }));
      });
      const reply = await this.paste;
      if (reply.error) fail(reply.error);
      return reply;
    } finally {
      this.paste = null;
      signal.removeEventListener("abort", revoke);
    }
  }

  desktopDictionary({ d, replace, add, remove }) {
    // Let the window keep processing events while the phone owns the writer.
    if (this.paste)
      return this.paste.then(() => this.desktopDictionary({ d, replace, add, remove }));
    return this.db
      .transaction(() => {
        if (this._dictionaryRevision() !== d) fail("stale");
        for (const words of [replace, add, remove]) {
          if (words !== undefined && !Array.isArray(words)) fail("invalid");
        }
        const result =
          replace === undefined
            ? this._changeWords({ add, remove }, "manual").result
            : this.manager.setDictionary(replace);
        return { ...result, ...this.dictionarySnapshot() };
      })
      .immediate();
  }

  learn(words) {
    if (this.paste) return this.paste.then(() => this.learn(words));
    return this.db
      .transaction(() => {
        this._dictionaryRevision();
        const { result, delta } = this._changeWords({ add: words }, "learned");
        const entries = this.manager._dictionaryMatches(
          delta.add.map((word) => word.toLowerCase())
        );
        const undo = [...entries.values()].map(({ client_dict_id, word_rev, word }) => ({
          wordHandle: client_dict_id,
          rev: word_rev,
          word,
        }));
        return { ...result, ...this.dictionarySnapshot(), undo };
      })
      .immediate();
  }

  undoLearned(undo) {
    if (this.paste) return this.paste.then(() => this.undoLearned(undo));
    return this.db
      .transaction(() => {
        this._dictionaryRevision();
        const learned = this.db.prepare(`SELECT 1 FROM custom_dictionary WHERE client_dict_id = ?
        AND word_rev = ? AND word = ? AND source = 'learned' AND deleted_at IS NULL`);
        const remove = undo.map(({ wordHandle, rev, word }) => {
          if (!learned.get(wordHandle, rev, word)) fail("stale");
          return word;
        });
        const { result } = this._changeWords({ remove }, "manual");
        return { ...result, ...this.dictionarySnapshot() };
      })
      .immediate();
  }

  _phoneDictionary(q) {
    if (this._dictionaryRevision() !== q.d) fail("stale");
    const add = q.op === "words.rename" ? [q.word] : q.op === "words.add" ? q.words : [];
    if (
      !Array.isArray(add) ||
      (q.op === "words.add" && !add.length) ||
      add.some(
        (word) =>
          typeof word !== "string" ||
          !word.trim() ||
          /[,\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(word)
      )
    )
      fail("invalid");
    const remove = [];
    if (q.op !== "words.add") {
      const original = this.db
        .prepare(
          `SELECT word FROM custom_dictionary
        WHERE client_dict_id = ? AND deleted_at IS NULL`
        )
        .pluck()
        .get(q.wordHandle);
      if (original == null) fail("gone");
      if (original === add[0]?.trim()) fail("duplicate");
      remove.push(original);
    }
    const { result, delta } = this._changeWords({ add, remove }, "manual");
    return {
      delta,
      result: { added: result.added, removed: result.removed, d: this._dictionaryRevision() },
    };
  }

  _update(id, request, hooks) {
    const { op, section } = request;
    if (op === "history.retry") {
      const { text, rawText, provider, model } = hooks.retry;
      if (!text?.trim() || !rawText?.trim()) fail("no_speech");
      const result = this.db
        .prepare(
          `UPDATE transcriptions SET
        text = ?, raw_text = ?, status = 'completed', error_code = NULL, error_message = NULL,
        provider = ?, model = ? WHERE id = ? AND has_audio = 1`
        )
        .run(text, rawText, provider ?? null, model ?? null, id);
      if (!result.changes) fail("audio_gone");
      return;
    }
    if (op !== "history.edit") fail("invalid");
    const value = request.text;
    if (section) {
      const { field, start, end } = section;
      if (typeof value !== "string" || field !== "text") fail("invalid");
      const source = "CAST(text AS BLOB)";
      // Use byte ranges so that all whitespace outside the section survives.
      this.db
        .prepare(
          `UPDATE transcriptions SET text = CAST(
        substr(${source},1,?) || ? || substr(${source},?) AS TEXT) WHERE id = ?`
        )
        .run(start, value, end + 1, id);
      const blank = this.db
        .prepare("SELECT trim(text, ?) = '' FROM transcriptions WHERE id = ?")
        .pluck()
        .get(whitespace, id);
      if (blank) fail("invalid");
    } else {
      if (!value.trim()) fail("invalid");
      this.db.prepare("UPDATE transcriptions SET text = ? WHERE id = ?").run(value.trim(), id);
    }
  }

  _transaction(work) {
    let removed;
    try {
      return this.db
        .transaction(() =>
          work((id, removeAudio) => {
            if (typeof removeAudio !== "function") fail("failed");
            const done = removeAudio(id);
            if (typeof done !== "boolean") fail("failed");
            if (done) removed = id;
            if (!this.manager.deleteTranscription(id).success) fail("gone");
          })
        )
        .immediate();
    } catch (error) {
      if (removed != null) {
        // Rolling back SQLite cannot restore a file that has already gone.
        try {
          this.manager.clearAudioFlags([removed]);
        } catch {
          // A storage failure can also prevent the repair. Always report the lost file.
        }
        fail("partial");
      }
      throw error;
    }
  }

  desktopWrite(request, hooks = {}) {
    const { op, id, rev } = request;
    return this._transaction((remove) => {
      const item = this.desktopEntry(id, rev);
      if (op === "history.delete") {
        remove(id, hooks.removeAudio);
      } else {
        if (op === "history.edit" && item.status !== "completed") fail("denied");
        if (request.section) fail("invalid");
        this._update(id, request, hooks);
      }
      const transcription = op === "history.delete" ? null : this.manager.getTranscriptionById(id);
      return { transcription, revision: this.desktopRevision() };
    });
  }

  _historyChange(ctx, q, hooks, remove) {
    const { op, rev, recover, section } = q;
    let { row } = q;
    let id;
    if (op === "history.create" || op === "import.begin") {
      const importing = op === "import.begin";
      const text = importing ? "" : q.text.trim();
      if (!importing && !text) fail("invalid");
      const saved = this.manager.saveTranscription(
        text,
        null,
        importing ? { status: "failed" } : {}
      );
      id = saved.id;
      row = saved.transcription.client_transcription_id;
      if (importing) {
        requireAction(ctx, op);
        const attached = hooks.saveAudio(id, saved.transcription.timestamp);
        if (attached === false || attached?.then) fail("failed");
        this.manager.updateTranscriptionAudio(id, { hasAudio: 1, audioDurationMs: null });
      }
    } else {
      if (!rev) fail("stale");
      id = this.entry(ctx, { row, rev, action: op, recover }).id;
      if (section) {
        if (section.row !== row || section.rev !== rev || section.view !== viewOf(ctx))
          fail("stale");
        const exact = this.historyGet(ctx, {
          row,
          rev,
          field: section.field,
          offset: section.start,
        }).section;
        if (!exact || exact.end !== section.end) fail("stale");
      }
      requireAction(ctx, op);
      if (op === "history.delete") remove(id, hooks.removeAudio);
      else this._update(id, q, hooks);
    }
    const view = viewOf(ctx);
    const result = { h: this._homeRevision(view) };
    if (op !== "history.delete") {
      result.row = row;
      result.rev = this.entry(ctx, { row }).rev;
    }
    return { result, id, desktopRevision: this.desktopRevision() };
  }

  write(ctx, request, hooks = {}) {
    const { operation, op } = request;
    return this._transaction((remove) => {
      this.checkOperation(ctx, request);
      this.db.prepare("DELETE FROM library_receipts WHERE expires BETWEEN 1 AND ?").run(Date.now());
      const scope = this._scope(ctx);
      const change = op.startsWith("words.")
        ? this._phoneDictionary(request)
        : this._historyChange(ctx, request, hooks, remove);
      requireAction(ctx, op);
      if (scope !== this._scope(ctx)) fail("denied");
      this.db
        .prepare(
          `INSERT INTO library_receipts (peer, operation, scope, action, target, expires)
        VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          ctx.peer,
          operation,
          scope,
          op,
          change.result.row ?? request.row ?? request.wordHandle ?? null,
          op === "import.begin" ? 0 : Date.now() + RECEIPT_MS
        );
      if (op === "import.begin") {
        const { peer } = ctx;
        change.endImport = () => this._endImport(peer, operation, scope);
      }
      hooks.beforeCommit?.();
      return change;
    });
  }

  _endImport(peer, operation, scope) {
    return this.db
      .prepare(
        `UPDATE library_receipts SET expires = ?
        WHERE peer = ? AND operation = ? AND scope = ? AND expires = 0`
      )
      .run(Date.now() + RECEIPT_MS, peer, operation, scope).changes;
  }

  finishImport(ctx, { operation, row, rev }, retry) {
    return this.db
      .transaction(() => {
        const saved = this.receipt(ctx, { operation, action: "import.begin" });
        if (saved.row !== row || saved.rev !== rev) fail("stale");
        if (!this._endImport(ctx.peer, operation, this._scope(ctx))) fail("duplicate");
        return this._historyChange(ctx, { op: "history.retry", row, rev }, { retry });
      })
      .immediate();
  }

  _dictionaryRevision(expected) {
    const d = this.db
      .prepare("SELECT CAST(d AS TEXT) FROM library_versions WHERE initialized = 1")
      .pluck()
      .get();
    if (!d) fail("not_ready");
    if (expected !== undefined && d !== expected) fail("stale");
    return d;
  }

  dictionarySnapshot() {
    return this.db.transaction(() => ({
      d: this._dictionaryRevision(),
      words: this.manager.getDictionary(),
    }))();
  }
}

module.exports = PhoneLibraryStore;

// Use the very same transaction, duplicate check and receipt as a short edit.
if (threads.workerData?.paste && require.main === module) {
  const Database = require("better-sqlite3");
  const DictionaryWrites = require("./dictionaryWrites");
  const { paste, file, databaseId, context, gate } = threads.workerData;
  let db;
  let reply;
  try {
    db = new Database(file, { fileMustExist: true });
    db.function("foldWord", (word) => word.toLowerCase());
    const store = new PhoneLibraryStore(new DictionaryWrites(db), databaseId);
    context.check = () => Atomics.load(gate, 0) === 0;
    const { result } = store.write(context, paste, {
      beforeCommit() {
        if (db.prepare("SELECT database_id FROM library_versions").pluck().get() !== databaseId)
          fail("stale");
        // The same gate settles revocation and the final decision, after the writer wait.
        if (Atomics.compareExchange(gate, 0, 0, 2) !== 0) fail("denied");
      },
    });
    reply = { result };
  } catch (error) {
    reply = { error: error.code === "SQLITE_BUSY" ? "busy" : error.code || "failed" };
  } finally {
    db?.close();
  }
  threads.parentPort.postMessage(reply);
}
