const { randomBytes } = require("node:crypto");
const { validRequest } = require("./phoneLibraryWire");
const { openSound, removeSound } = require("./phoneSound");
const PhoneTextTransfer = require("./phoneTextTransfer");
const { PhoneImport, recoverImports } = require("./phoneImport");

const token = () => randomBytes(16).toString("hex");
const errors = new Set([
  "invalid",
  "too_large",
  "unsupported",
  "denied",
  "busy",
  "stale",
  "gone",
  "duplicate",
  "audio_gone",
  "history_off",
  "not_ready",
  "no_speech",
  "model_setup",
  "failed",
  "partial",
  "declined",
  "no_space",
  "bad_media",
  "cancelled",
]);

function fail(code) {
  throw Object.assign(new Error("Phone request refused"), { code });
}

function samePhone(left, right) {
  return (
    left.peer === right.peer &&
    left.pairing === right.pairing &&
    left.generation === right.generation
  );
}

// Only the receiver supplies connection and identity. Tokens are local to this stream.
class PhoneLibrary {
  constructor(main, converter) {
    this.main = main;
    this.streams = new Map();
    this.takes = new Map();
    this.bindings = new Map();
    if (converter) {
      recoverImports(main.audioStorageManager, this.store);
      this.converter = converter;
    }
  }

  approval() {
    const job = this.activeJob;
    if (!job?.prompt) return null;
    if (!job.ctx.check() || !job.ctx.canKeepSound || Date.now() >= job.prompt.expiresAt) {
      job.cancel("declined");
      return null;
    }
    return job.prompt;
  }

  answer(id, allow) {
    return this.activeJob?.answer?.(id, allow) ?? false;
  }

  get store() {
    return this.main.databaseManager.library;
  }

  canSaveTake(context) {
    const phone = this.main.phoneDictation;
    if (phone.getAccess(context)) return true;
    // Shutdown closes access first. Keep a stopped recording only for an unchanged pairing.
    return (
      phone.closing.signal.aborted &&
      !context.signal?.aborted &&
      phone.identities().some((identity) => samePhone(identity, context))
    );
  }

  rememberTake(context, row) {
    if (!context?.id || !row) return;
    const rights = this.main.phoneDictation.getAccess(context);
    if (!rights || rights.home === "off") return;
    const key = JSON.stringify([context.peer, context.pairing, context.generation, context.id]);
    this.takes.set(key, row);
    setTimeout(() => {
      if (this.takes.get(key) === row) this.takes.delete(key);
    }, 600000).unref();
  }

  close(context) {
    const stream = this.streams.get(context.connection);
    if (!stream) return;
    this.streams.delete(context.connection);
    stream.sound?.close();
    stream.transfer?.cancel();
    stream.job?.stop.abort();
    const upload = stream.control.job;
    if (upload?.uploader === stream && upload.state === "ready") upload.stop.abort();
    if (stream.control === stream) this.closeMedia(stream);
  }

  invalidateSound(id) {
    for (const stream of this.streams.values()) {
      if (stream.sound && (id == null || stream.sound.id === id)) {
        this.close(stream.context);
        this.main.phoneDictation.closeLibrary(stream.context.connection);
      }
    }
  }

  closeMedia(control) {
    for (const stream of this.streams.values()) {
      if (stream.control === control && stream !== control) {
        this.close(stream.context);
        this.main.phoneDictation.closeLibrary(stream.context.connection);
      }
    }
  }

  hello(context, request) {
    if (this.streams.has(context.connection)) fail("invalid");
    const stream = {
      context,
      database: this.store.databaseId,
      tokens: new Map(),
      discarded: false,
    };
    if (request.session) {
      stream.control = [...this.streams.values()].find(
        (s) => s.session === request.session && samePhone(context, s.context)
      );
      if (!stream.control || stream.control.context.signal.aborted) fail("denied");
    } else {
      stream.session = token();
      stream.control = stream;
    }
    this.streams.set(context.connection, stream);
    return stream;
  }

  access(stream, discarded) {
    const { context, control } = stream;
    const { peer, pairing, generation } = context;
    const rights = this.main.phoneDictation.getAccess(context);
    const check = () =>
      !context.signal.aborted &&
      !control.context.signal.aborted &&
      this.streams.get(context.connection) === stream &&
      this.streams.get(control.context.connection) === control &&
      this.store.databaseId === stream.database &&
      (!discarded || control.discarded) &&
      !!this.main.phoneDictation.getAccess(context);
    if (!rights || !check()) fail("denied");
    if (discarded && !(rights.sound && rights.discarded && rights.home !== "off")) fail("denied");
    const main = this.main;
    return {
      peer,
      pairing,
      generation,
      rights,
      discarded,
      check,
      get retention() {
        return !main._retentionSettingsSynced
          ? "starting"
          : main._retentionSettings.dataRetentionEnabled
            ? "on"
            : "off";
      },
      get canKeepSound() {
        return this.retention === "on" && main._retentionSettings.audioRetentionDays > 0;
      },
    };
  }

  // Keep the boundary of each page, never the history or its text.
  keep(stream, kind, value, group = kind) {
    if (value == null) return null;
    const id = token();
    // Reading a long field must not evict the list, the open editor or its page controls.
    // Three list pages need at most nine boundaries. Keep only the active tab.
    const peers = [...stream.tokens].filter(([, entry]) => entry.group === group);
    const limit = group.endsWith(".list")
      ? 9
      : group === "history.get"
        ? 4
        : group === "copy"
          ? 1
          : 2;
    if (peers.length >= limit) stream.tokens.delete(peers[0][0]);
    if (stream.tokens.size >= 16) stream.tokens.delete(stream.tokens.keys().next().value);
    stream.tokens.set(id, { kind, group, value });
    return id;
  }

  resolve(stream, kind, id) {
    const saved = stream.tokens.get(id);
    if (saved?.kind !== kind) fail("stale");
    return saved.value;
  }

  async request(context, request, bytes) {
    try {
      if (!validRequest(request, bytes)) fail("invalid");
      if (context.signal.aborted || !this.main.phoneDictation.getAccess(context)) fail("denied");
      const stream =
        request.op === "hello"
          ? this.hello(context, request)
          : this.streams.get(context.connection);
      if (!stream || !samePhone(stream.context, context)) fail("denied");
      const secondary = stream.control !== stream;
      if (
        request.op !== "hello" &&
        secondary !==
          (request.op.startsWith("audio.") ||
            request.op === "import.part" ||
            request.op === "import.finish")
      ) {
        fail("invalid");
      }
      if (
        request.op === "history.list" ||
        (request.op === "changes" && request.discarded != null)
      ) {
        const expanded = request.discarded === true;
        if (expanded !== stream.discarded) {
          this.closeMedia(stream);
          stream.job?.stop.abort();
          stream.transfer?.cancel();
          stream.tokens.clear();
          stream.discarded = expanded;
        }
      }
      const discarded =
        request.discarded ??
        request.base?.discarded ??
        stream.sound?.discarded ??
        (request.op.startsWith("text.") && stream.transfer?.discarded === true);
      const ctx = this.access(stream, discarded);
      const active = this.activeJob;
      if (
        active &&
        active.peer === ctx.peer &&
        request.op !== "operation.status" &&
        request.op !== "operation.cancel" &&
        request.op !== "import.part" &&
        request.op !== "import.finish" &&
        (request.operation ?? request.base?.operation) === active.operation
      )
        fail("duplicate");
      const reply = await this.handle(stream, ctx, request, bytes);
      if (!ctx.check()) fail("denied");
      return reply;
    } catch (error) {
      return { error: errors.has(error.code) ? error.code : "failed" };
    }
  }

  async handle(stream, ctx, q, bytes) {
    const { rights } = ctx;
    const store = this.store;
    switch (q.op) {
      case "hello":
      case "changes": {
        const changes = store.changes(ctx, q);
        if (rights.home !== "off") changes.retention = ctx.retention;
        if (rights.sound) changes.canKeepSound = ctx.canKeepSound;
        if (q.op === "changes") return changes;
        const actions = ["record"];
        if (rights.home !== "off") actions.push("home");
        if (rights.home === "edit") actions.push("create");
        if (rights.discarded && rights.sound) actions.push("discarded");
        if (rights.dictionary !== "off") actions.push("words");
        if (rights.dictionary === "edit") actions.push("changeWords");
        if (
          rights.home === "edit" &&
          rights.sound &&
          this.converter &&
          (await this.converter.available())
        ) {
          actions.push("import");
        }
        // A picker can outlive the connection. Never send a peer or pairing identifier.
        const old = this.bindings.get(ctx.peer);
        if (!old || !samePhone(old, ctx) || old.database !== stream.database) {
          this.bindings.set(ctx.peer, {
            peer: ctx.peer,
            pairing: ctx.pairing,
            generation: ctx.generation,
            database: stream.database,
            token: token(),
          });
        }
        const binding = this.bindings.get(ctx.peer).token;
        return { version: 1, session: stream.control.session, binding, actions, ...changes };
      }
      case "history.fromTake": {
        if (rights.home === "off") fail("denied");
        const key = JSON.stringify([ctx.peer, ctx.pairing, ctx.generation, q.id]);
        const saved = this.takes.get(key);
        if (!saved) fail("gone");
        const { row, rev } = store.entry(ctx, { row: saved });
        return { row, rev };
      }
      case "history.list":
      case "words.list": {
        for (const [id, entry] of stream.tokens) {
          if (entry.group.startsWith("words.") !== (q.op === "words.list"))
            stream.tokens.delete(id);
        }
        const cursor = q.cursor && this.resolve(stream, q.op, q.cursor);
        const page =
          q.op === "history.list"
            ? store.historyList(ctx, { cursor, anchor: q.anchor })
            : await store.wordsList(ctx, {
                cursor,
                anchor: q.anchor,
                query: q.query,
                signal: stream.context.signal,
              });
        // A page may contain more long words than there are cursor slots.
        const long = page.items.filter((item) => item.part != null);
        if (long.length) {
          const first = this.keep(
            stream,
            "words.get",
            {
              handles: new Set(long.map((item) => item.wordHandle)),
              d: page.d,
              offset: 0,
            },
            "words.list"
          );
          for (const item of long) item.part = first;
        }
        page.next = this.keep(stream, q.op, page.next);
        page.previous = this.keep(stream, q.op, page.previous);
        return page;
      }
      case "history.get":
      case "words.get": {
        const part = q.part && this.resolve(stream, q.op, q.part);
        if (part?.handles && !part.handles.has(q.wordHandle)) fail("stale");
        if (
          part &&
          Object.keys(part).some(
            (key) =>
              key !== "offset" &&
              key !== "handles" &&
              part[key] !== (key === "discarded" ? ctx.discarded : q[key])
          )
        )
          fail("stale");
        const args = { ...q, offset: part?.offset ?? 0 };
        if (q.op === "history.get" && q.field === "review") {
          const entry = store.entry(ctx, { ...q, action: q.field });
          if (part && stream.review?.id === entry.id && stream.review.rev === entry.rev) {
            if (!stream.review.recheck()) fail("audio_gone");
          } else {
            const sound = openSound(this.main.audioStorageManager, entry);
            sound.close();
            stream.review = { id: entry.id, rev: entry.rev, recheck: sound.recheck };
          }
        }
        const value =
          q.op === "history.get" ? store.historyGet(ctx, args) : store.wordsGet(ctx, args);
        const binding =
          q.op === "history.get"
            ? { row: q.row, field: q.field, rev: value.rev, discarded: ctx.discarded }
            : { wordHandle: q.wordHandle, d: value.d };
        if (q.copy) {
          value.section = value.previousPart = null;
          if (value.nextPart != null) {
            value.nextPart = this.keep(
              stream,
              q.op,
              { ...binding, offset: value.nextPart },
              "copy"
            );
          }
          return value;
        }
        for (const key of ["nextPart", "previousPart"]) {
          if (value[key] != null)
            value[key] = this.keep(stream, q.op, { ...binding, offset: value[key] });
        }
        if (value.section) value.section = this.keep(stream, "section", value.section);
        return value;
      }
      case "audio.open": {
        if (stream.sound || [...this.streams.values()].filter((s) => s.sound).length >= 2)
          fail("busy");
        const entry = store.entry(ctx, { ...q, action: q.op });
        const sound = openSound(this.main.audioStorageManager, entry);
        stream.sound = sound;
        sound.id = entry.id;
        sound.discarded = ctx.discarded;
        sound.entry = { row: q.row, rev: q.rev, action: q.op };
        return { format: sound.format, byteLength: String(sound.size) };
      }
      case "audio.read": {
        const { sound } = stream;
        if (!sound) fail("invalid");
        try {
          store.entry(ctx, sound.entry);
          const data = sound.read(Number(q.offset), Number(q.count));
          return { length: String(data.length), bytes: data };
        } catch (error) {
          sound.close();
          stream.sound = null;
          throw error;
        }
      }
      case "text.begin": {
        if (stream.transfer?.blocks || stream.transfer?.worker) fail("busy");
        const base = { op: q.action, ...q.base };
        if (q.action === "words.list") {
          if (rights.dictionary === "off") fail("denied");
        } else {
          store.checkOperation(ctx, base);
          if (base.row) store.entry(ctx, { ...base, action: q.action });
          if (base.section) this.resolve(stream, "section", base.section);
          if (base.d && base.d !== store.changes(ctx).d) fail("stale");
        }
        stream.transfer = new PhoneTextTransfer(q, token());
        return { transfer: stream.transfer.id };
      }
      case "text.part":
      case "text.finish": {
        const transfer = stream.transfer;
        if (!transfer || transfer.id !== q.transfer) fail("stale");
        if (q.op === "text.part") return transfer.append(q.offset, bytes);
        try {
          const value = await transfer.finish(q.total);
          if (!ctx.check()) fail("denied");
          return await this.handle(stream, ctx, value);
        } finally {
          transfer.cancel();
          stream.transfer = null;
        }
      }
      case "history.create":
      case "history.edit":
      case "history.delete":
      case "words.remove":
      case "words.rename": {
        // Check the live session, revision and any media again on our turn.
        while (store.paste) await store.paste;
        if (!ctx.check()) fail("denied");
        const section = q.section && this.resolve(stream, "section", q.section);
        if (q.op === "history.edit") {
          const entry = store.entry(ctx, { ...q, action: q.op });
          if (this.main._retries.has(entry.id)) fail("busy");
        }
        const change = store.write(
          ctx,
          { ...q, section },
          {
            removeAudio: (id) => removeSound(this.main.audioStorageManager, id),
          }
        );
        if (q.op === "history.delete") this.invalidateSound(change.id);
        this.main._phoneChange(q.op, change);
        return change.result;
      }
      case "words.add": {
        const change = await store.addWords(ctx, q, stream.context.signal);
        this.main._phoneChange(q.op, change);
        return change.result;
      }
      case "import.begin": {
        store.checkOperation(ctx, q);
        if (!this.converter || !(await this.converter.available())) fail("not_ready");
        if (!ctx.check()) fail("denied");
        if (this.activeJob) fail("busy");
        if (this.cleanupPending) {
          recoverImports(this.main.audioStorageManager, store);
          this.cleanupPending = false;
        }
        const job = new PhoneImport(this, stream, ctx, q);
        stream.job = this.activeJob = job;
        job.notify();
        return job.status();
      }
      case "import.part":
      case "import.finish": {
        const job = stream.control.job;
        if (!(job instanceof PhoneImport) || job.operation !== q.operation || stream.sound)
          fail("denied");
        return job.receive(stream, q, bytes);
      }
      case "history.retry": {
        store.checkOperation(ctx, q);
        if (this.activeJob) fail("busy");
        const check = () => store.entry(ctx, { ...q, action: q.op });
        const entry = check();
        const job = {
          peer: ctx.peer,
          operation: q.operation,
          action: q.op,
          discarded: ctx.discarded,
          stop: new AbortController(),
          state: "working",
        };
        stream.job = this.activeJob = job;
        this.main
          ._retrySaved(entry, undefined, job.stop.signal, check, (retry) => {
            job.stop.signal.throwIfAborted();
            const change = store.write(ctx, q, { retry });
            job.state = "done";
            job.cleanupFailed = retry.cleanupFailed;
            this.main._phoneChange(q.op, change);
          })
          .catch((error) => {
            if (job.state === "done") return;
            job.error = job.stop.signal.aborted
              ? "cancelled"
              : error.code === "NO_SPEECH_DETECTED"
                ? "no_speech"
                : errors.has(error.code)
                  ? error.code
                  : "failed";
          })
          .finally(() => {
            this.activeJob = null;
          });
        return { state: "working" };
      }
      case "operation.cancel":
      case "operation.status": {
        const job = stream.job;
        if (
          job &&
          job.operation === q.operation &&
          job.action === q.action &&
          job.discarded === ctx.discarded
        ) {
          if (job instanceof PhoneImport) {
            if (q.op === "operation.cancel" && job.state !== "done") job.stop.abort();
            return job.status();
          }
          if (job.error) fail(job.error);
          if (job.state === "working") {
            if (q.op === "operation.cancel") job.stop.abort();
            return { state: "working" };
          }
          const receipt = store.receipt(ctx, q);
          if (receipt.state === "done" && job.cleanupFailed) receipt.cleanupFailed = true;
          return receipt;
        }
        return store.receipt(ctx, q);
      }
      default:
        fail("unsupported");
    }
  }
}

module.exports = PhoneLibrary;
