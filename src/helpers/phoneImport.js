const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const reserve = 512 * 1024 * 1024;

function fail(code) {
  throw Object.assign(new Error("Cannot import"), { code });
}

function space(dir) {
  const { bavail, bsize } = fs.statfsSync(dir);
  return Math.max(0, bavail * bsize - reserve);
}

// Only a link to this exact private output can be an orphan from a crashed save.
function recoverImports(storage, store) {
  const root = storage.audioDir;
  for (const name of fs.readdirSync(root)) {
    if (!/^phone-import-[a-zA-Z0-9]{6}$/.test(name)) continue;
    const dir = path.join(root, name);
    if (!fs.lstatSync(dir).isDirectory()) continue;
    const temp = path.join(dir, "audio.webm");
    const stat = fs.lstatSync(temp, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.nlink === 2) {
      for (const file of fs.readdirSync(root)) {
        const match = /^only-whispers-(?:\d{4}-(?:\d{2}-){5})?(\d+)\.webm$/.exec(file);
        if (!match) continue;
        const final = path.join(root, file);
        const saved = fs.lstatSync(final);
        if (saved.dev !== stat.dev || saved.ino !== stat.ino) continue;
        if (
          !store.db
            .prepare("SELECT 1 FROM transcriptions WHERE id = ? AND has_audio = 1")
            .get(match[1])
        ) {
          fs.unlinkSync(final);
        }
      }
    }
    fs.rmSync(temp, { force: true });
    fs.rmSync(path.join(dir, "source"), { force: true });
    fs.rmdirSync(dir);
  }
}

// One approval, one caller, one known source file. No process may run without a verified converter.
class PhoneImport {
  constructor(library, stream, ctx, request) {
    this.library = library;
    this.main = library.main;
    this.ctx = ctx;
    this.request = request;
    this.peer = ctx.peer;
    this.operation = request.operation;
    this.action = request.op;
    this.discarded = false;
    this.stop = new AbortController();
    this.state = "awaitingApproval";
    this.received = 0;
    this.storage = this.main.audioStorageManager;
    const budget = Math.floor(space(this.storage.audioDir) / 2);
    const { byteLength } = request;
    if (!budget || (byteLength != null && Number(byteLength) > budget)) fail("no_space");
    if (byteLength === "0") fail("bad_media");
    this.budget = byteLength ?? String(budget);
    const name = this.main.phoneDictation.getPhoneName(stream.context);
    if (!name) fail("denied");
    this.prompt = {
      id: randomUUID(),
      name,
      budget: this.budget,
      byteLength,
      expiresAt: Date.now() + 60000,
    };
    this.timer = setTimeout(() => this.cancel("declined"), 60000).unref();
    this.stop.signal.addEventListener(
      "abort",
      () => {
        if (this.state === "awaitingApproval" || this.state === "ready")
          this.finish(this.error ?? "cancelled");
      },
      { once: true }
    );
  }

  notify() {
    this.main.windowManager.sendToControlPanel("phone-import-changed", this.prompt);
    const tray = this.main.getTrayManager?.();
    if (tray) {
      tray.reviewPhoneImport = !!this.prompt;
      tray.updateTrayMenu();
    }
  }

  check() {
    if (!this.ctx.check()) fail("denied");
    if (this.stop.signal.aborted) fail("cancelled");
    if (!this.ctx.canKeepSound) fail("history_off");
  }

  answer(id, allow) {
    if (!this.prompt || id !== this.prompt.id) return false;
    if (Date.now() >= this.prompt.expiresAt || !this.ctx.check() || !this.ctx.canKeepSound) {
      this.cancel("declined");
      return false;
    }
    if (allow !== true) {
      this.cancel("declined");
      return true;
    }
    this.prompt = null;
    this.notify();
    clearTimeout(this.timer);
    this.state = "ready";
    this.timer = setTimeout(() => this.cancel("cancelled"), 30000).unref();
    return true;
  }

  status() {
    if (this.error) fail(this.error);
    if (this.state === "done") {
      const result = this.library.store.receipt(this.ctx, {
        action: this.action,
        operation: this.operation,
      });
      if (this.retryStopped && result.row) result.retryStopped = true;
      return result;
    }
    if (this.state === "working" && this.stop.signal.aborted) {
      return { state: "working", saved: !!this.saved };
    }
    this.check();
    return {
      state: this.state,
      budget: this.budget,
      offset: String(this.received),
      saved: !!this.saved,
    };
  }

  cancel(code) {
    if (!this.saved) this.error = code;
    this.stop.abort();
  }

  async finish(code) {
    clearTimeout(this.timer);
    if (this.saved) this.retryStopped = !!code;
    else this.error = code;
    this.state = "done";
    if (this.library.activeJob === this) this.library.activeJob = null;
    if (this.prompt) {
      this.prompt = null;
      this.notify();
    }
    // A locked temp file cannot undo a saved row. Startup retries private cleanup.
    try {
      if (this.fd != null) fs.closeSync(this.fd);
      if (this.dir) fs.rmSync(this.dir, { recursive: true, force: true });
    } catch {
      this.library.cleanupPending = true;
    }
    this.fd = null;
    if (this.saved) {
      try {
        const store = this.library.store;
        while (store.paste) await store.paste;
        this.saved.endImport();
      } catch {
        // Startup also expires receipts left open by a crash.
      }
    }
  }

  receive(stream, q, bytes) {
    if (this.state !== "ready" || (this.uploader && this.uploader !== stream)) fail("denied");
    this.uploader = stream;
    try {
      this.check();
      if (q.op === "import.finish") {
        if (
          !this.received ||
          Number(q.total) !== this.received ||
          (this.request.byteLength != null && this.received !== Number(this.request.byteLength))
        )
          fail("invalid");
        fs.closeSync(this.fd);
        this.fd = null;
        this.state = "working";
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.cancel("cancelled"), 120000).unref();
        this.convert().then(
          () => this.finish(),
          (error) => this.finish(this.error ?? error.code ?? "failed")
        );
        return this.status();
      }
      if (this.received !== Number(q.offset) || this.received + bytes.length > Number(this.budget))
        fail("invalid");
      if (space(this.storage.audioDir) < bytes.length) fail("no_space");
      if (!this.dir) {
        this.dir = fs.mkdtempSync(path.join(this.storage.audioDir, "phone-import-"));
        this.input = path.join(this.dir, "source");
        this.fd = fs.openSync(this.input, "wx", 0o600);
      }
      if (fs.writeSync(this.fd, bytes) !== bytes.length) fail("no_space");
      this.received += bytes.length;
      this.timer.refresh();
      return { offset: String(this.received) };
    } catch (error) {
      this.cancel(error.code === "ENOSPC" ? "no_space" : error.code);
      fail(this.error);
    }
  }

  async convert() {
    const output = path.join(this.dir, "audio.webm");
    let written = 0;
    await this.library.converter.convert(this.input, output, {
      signal: this.stop.signal,
      onProgress: (size) => {
        if (size > written) this.timer.refresh();
        written = size;
        if (!this.ctx.canKeepSound || !this.ctx.check()) this.cancel("denied");
      },
    });
    const store = this.library.store;
    while (store.paste) await store.paste;
    this.check();
    clearTimeout(this.timer);
    const stat = fs.lstatSync(output);
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size) fail("bad_media");
    if (!space(this.dir)) fail("no_space");
    fs.unlinkSync(this.input);
    let linked;
    try {
      this.saved = store.write(this.ctx, this.request, {
        saveAudio: (id, timestamp) => {
          this.check();
          const final = path.join(
            this.storage.audioDir,
            this.storage._buildFilename(id, timestamp)
          );
          fs.linkSync(output, final);
          linked = final;
        },
      });
    } catch (error) {
      if (linked) fs.unlinkSync(linked);
      throw error;
    }
    fs.unlinkSync(output);
    this.main._phoneChange(this.action, this.saved);
    const { row, rev } = this.saved.result;
    const check = () => {
      this.check();
      return store.entry(this.ctx, { row, rev, action: "history.retry" });
    };
    await this.main._retrySaved(check(), undefined, this.stop.signal, check, (retry) => {
      this.check();
      const change = store.finishImport(this.ctx, { operation: this.operation, row, rev }, retry);
      this.main._phoneChange("history.retry", change);
    });
  }
}

module.exports = { PhoneImport, recoverImports };
