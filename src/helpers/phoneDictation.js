// Dictation with the phone as the microphone: this PC writes and cleans up the text and sends it
// back. Nothing is pasted or shown on this PC. phoneReceiver.js has the network part.
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const debugLogger = require("./debugLogger");
const { newWav, pauseCut } = require("./parakeetWorker");
const { createPhoneFirewall } = require("./phoneFirewall");
const { startReceiverProcess } = require("./phoneReceiverProcess");
const { generation, loadPhone } = require("./phoneAccess");
const { validRequest, replyFor, dictationReply, dictationParts } = require("./phoneLibraryWire");
const { writePhoneLog } = require("./startTimingLog");

// 16 kHz, 16-bit, mono.
const BYTES_PER_SECOND = 32000;
// One window of the speech models. A normal dictation never waits for more than one, also when
// several phones speak.
const PIECE_BYTES = 28 * BYTES_PER_SECOND;
const MIN_BYTES = BYTES_PER_SECOND / 10;
// After Stop. The phone waits 120 s.
const ANSWER_MS = 100_000;
const RESTART_MS = 5000;
// After a start that failed. The last one stays.
const START_AGAIN_MS = [RESTART_MS, 60_000, 5 * 60_000];
const NETWORK_MS = 10_000;
const SAVE_MS = 60_000;
const NO_SPEECH = "NO_SPEECH_DETECTED";

// The library still checks each action, the current row and the saved audio.
const pairedAccess = Object.freeze({
  home: "edit",
  dictionary: "edit",
  sound: true,
  discarded: true,
  delete: true,
});

class PhoneDictation {
  // waitForModel(isStart) ends when the speech model can write. isStart: a new dictation begins.
  // save() inserts a pending row. finishSave() decides its fate once the connection ends.
  // showNear(): see phoneReceiver.js. showCutOff() ends or starts the notice for the paired phones.
  // network: other ports than the normal ones, for tests.
  constructor({
    userData,
    safeStorage,
    isDictating,
    waitForModel,
    transcribe,
    clean,
    save,
    finishSave,
    library,
    libraryClose,
    onChange,
    showNear,
    showCutOff,
    answerMs,
    firewall = createPhoneFirewall(),
    network,
  }) {
    this.userData = userData;
    this.file = path.join(userData, "phone-dictation.json");
    // The sound for the speech model, one file at a time.
    this.piecesFolder = path.join(userData, "phone-pieces");
    this.pieces = Promise.resolve();
    this.safeStorage = safeStorage;
    this.isDictating = isDictating;
    this.waitForModel = waitForModel;
    this.transcribe = transcribe;
    this.clean = clean;
    this.save = save;
    this.finishSave = finishSave;
    this.library = library;
    this.libraryClose = libraryClose;
    this.streams = new Map();
    this.takes = new Set();
    this.activeDictations = 0;
    this.previousPhones = new Map();
    this.onChange = onChange;
    this.showNear = showNear;
    this.showCutOff = showCutOff;
    // Windows keeps the paired phones out.
    this.isCutOff = false;
    this.lastCheck = false;
    this.answerMs = answerMs ?? ANSWER_MS;
    this.firewall = firewall;
    this.isFirewallUnknown = false;
    this.network = network;
    this.receiver = null;
    this.tailscaleOnly = null;
    this.problem = null;
    this.failedStarts = 0;
    this.change = Promise.resolve();
    // Dictations after Stop that have no answer yet.
    this.finishing = new Set();
    this.closing = new AbortController();
    // relay: the address of our own relay, for the time when it is online. Empty means home only.
    this.state = { enabled: false, relay: "", key: "", phones: [] };
    try {
      Object.assign(this.state, JSON.parse(fs.readFileSync(this.file, "utf8")));
    } catch (error) {
      // No file: the feature was never on.
      if (error.code !== "ENOENT") {
        debugLogger.warn("Could not read phone-dictation.json", { code: error.code }, "phone");
      }
    }
    this.state.phones = Array.isArray(this.state.phones)
      ? this.state.phones.filter((phone) => typeof phone?.id === "string").map(loadPhone)
      : [];
  }

  getState() {
    const phones = this.state.phones.map(({ id, name, addedAt, generation, pending }) => ({
      id,
      name,
      addedAt,
      generation,
      ...(pending && { pending: true }),
    }));
    return {
      enabled: this.state.enabled,
      problem: this.problem,
      ...(this.tailscaleOnly && { tailscaleOnly: true }),
      phones,
      ...(this.accessWarning && { accessWarning: true }),
    };
  }

  write(change) {
    const next = { ...this.state, ...change };
    try {
      fs.writeFileSync(`${this.file}.new`, JSON.stringify(next, null, 2), { mode: 0o600 });
      fs.renameSync(`${this.file}.new`, this.file);
    } catch (error) {
      debugLogger.warn("Could not save phone-dictation.json", { code: error.code }, "phone");
      throw error;
    }
    this.state = next;
    this.accessWarning = false;
  }

  // Made once. Its public half is the ID that the phones know, so with a new key they pair again.
  secretKey() {
    try {
      const saved = this.safeStorage.decryptString(Buffer.from(this.state.key, "base64"));
      // Without a saved key this is empty, not an error.
      if (/^[0-9a-f]{64}$/.test(saved)) return Buffer.from(saved, "hex");
    } catch {
      // Another user or computer made it.
    }
    this.state.phones = [];
    this.previousPhones.clear();
    this.sendPhones();
    const key = crypto.randomBytes(32);
    let encrypted;
    try {
      encrypted = this.safeStorage.encryptString(key.toString("hex"));
    } catch (error) {
      // For example Linux without a keyring. This key is never saved as plain text.
      throw Object.assign(error, { code: "NO_KEY_STORAGE" });
    }
    this.write({ key: encrypted.toString("base64") });
    return key;
  }

  log(entry) {
    void writePhoneLog(this.userData, entry).catch(() => {});
  }

  // One change after the other: a quick off and on must not bind the ports twice.
  queue(work) {
    this.change = this.change.catch(() => {}).then(work);
    return this.change;
  }

  // Also when the feature is off: a crash can leave a piece.
  start() {
    this.networkTimer = setInterval(() => void this.checkNetwork(), NETWORK_MS).unref();
    return this.queue(async () => {
      await this.deletePieces();
      await this.apply();
    });
  }

  // A firewall rule can fit the last network and not this one, or only the last type of the same one.
  // A new network is "Public" for about 2 s before Windows gives it its type, so the check comes
  // later. The first round always checks: Wi-Fi often connects just after the start of the app.
  async checkNetwork() {
    if (!this.state.enabled) return;
    const event = await this.firewall.readNetworkEvent().catch(() => this.networkEvent);
    const vpn = this.firewall.tailscaleAddress?.();
    if (event !== this.networkEvent || vpn !== this.lastVpn) this.applyLater();
    this.lastVpn = vpn;
    this.networkEvent = event;
  }

  async deletePieces() {
    await fs.promises.rm(this.piecesFolder, { recursive: true, force: true }).catch(() => {});
  }

  setEnabled(enabled) {
    return this.queue(async () => {
      this.state.enabled = enabled;
      if (!enabled) {
        this.previousPhones.clear();
        for (const phone of this.state.phones) phone.generation = generation();
        this.sendPhones();
      }
      try {
        this.write({ enabled });
      } catch (error) {
        this.accessWarning = true;
        throw error;
      } finally {
        await this.apply();
      }
      return this.getState();
    });
  }

  // The app closes. Dictations without a text go to the history with their sound.
  async shutdown() {
    clearInterval(this.networkTimer);
    clearTimeout(this.saveTimer);
    this.closing.abort(new Error("The app was closed before the text was ready."));
    this.closeLibrary();
    await Promise.allSettled(this.finishing);
    await this.queue(() => this.closeReceiver());
    await this.deletePieces();
  }

  async closeReceiver() {
    this.closeLibrary();
    const receiver = this.receiver;
    this.receiver = null;
    this.tailscaleOnly = null;
    if (!receiver) return;
    await receiver.close();
    this.showNear(null);
  }

  // Without a rule the ports stay closed. An open port makes Windows ask the user itself, and
  // after a Cancel there Windows blocks the app, also when our rule comes later.
  async findFirewallProblem() {
    try {
      const problem = await this.firewall.findProblem(
        this.receiver !== null && !this.tailscaleOnly
      );
      this.isFirewallUnknown = false;
      return problem;
    } catch (error) {
      // For example a very busy PC. It tries again, with one line in Logs.
      if (!this.isFirewallUnknown) {
        debugLogger.warn(
          "Could not read the Windows Firewall rules",
          { code: error.code },
          "phone"
        );
      }
      this.isFirewallUnknown = true;
      this.applyLater();
      // Open ports had a rule before.
      return this.tailscaleOnly ? "firewall" : this.receiver ? null : "failed";
    }
  }

  applyLater() {
    setTimeout(() => void this.queue(() => this.apply()), RESTART_MS).unref();
  }

  // For example a PC that is very busy after the login, or another program with all the ports.
  startLater({ code }) {
    const wait = START_AGAIN_MS[this.failedStarts++] ?? START_AGAIN_MS.at(-1);
    // Without a place for the key: a Mac would ask the user for the keychain each time.
    if (code === "NO_KEY_STORAGE") return;
    this.startTimer = setTimeout(() => void this.queue(() => this.apply()), wait).unref();
  }

  // Only after a click in Settings: Windows asks for an administrator.
  async allowInFirewall() {
    await this.firewall.allow().catch((error) => {
      // Also after a No.
      debugLogger.warn("Windows did not add the firewall rule", { code: error.code }, "phone");
    });
    return this.queue(async () => {
      await this.apply();
      return this.getState();
    });
  }

  // Opens or closes the ports, so that they fit the switch.
  async apply() {
    if (this.closing.signal.aborted) return;
    clearTimeout(this.startTimer);
    if (!this.state.enabled) this.failedStarts = 0;
    this.problem = this.state.enabled ? await this.findFirewallProblem() : null;
    let tailscaleOnly = null;
    if (this.problem === "firewall" && this.state.phones.some((phone) => !phone.pending)) {
      const ip = this.firewall.tailscaleAddress?.();
      if (ip && (await this.firewall.allowsTailscale(ip).catch(() => false))) tailscaleOnly = ip;
    }
    const listen = this.state.enabled && (!this.problem || tailscaleOnly);
    if (!listen || this.tailscaleOnly !== tailscaleOnly) await this.closeReceiver();
    if (listen && !this.receiver) {
      try {
        this.receiver = await startReceiverProcess({
          ...this.network,
          tailscaleOnly,
          secretKey: this.secretKey(),
          name: os.hostname(),
          relay: this.state.relay,
          phones: this.identities(),
          addPhone: (id, name, pending) => this.addPhone(id, name, pending),
          takeBackPhone: (added) => this.takeBackPhone(added),
          confirmPhone: (added) => this.confirmPhone(added),
          showNear: this.showNear,
          startDictation: (context) => this.getAccess(context) && this.startDictation(context),
          library: (context, request, bytes) => this.request(context, request, bytes),
          libraryClose: (context) => this.endStream(context.connection),
          log: (entry) => this.log(entry),
          onCrash: () => {
            debugLogger.warn("The phone part ended by itself and starts again", {}, "phone");
            this.receiver = null;
            this.tailscaleOnly = null;
            this.showNear(null);
            this.applyLater();
          },
        });
        this.tailscaleOnly = tailscaleOnly;
        this.failedStarts = 0;
        // The user can remove a phone during the start.
        this.sendPhones();
      } catch (error) {
        this.problem = error.code === "PORTS_BUSY" ? "ports" : "failed";
        // One line in Logs until it starts.
        if (!this.failedStarts) {
          this.log({ event: "failed" });
          debugLogger.warn("Phone dictation did not start", { code: error.code }, "phone");
        }
        this.startLater(error);
      }
    }
    this.onChange(this.getState());
    await this.checkCutOff();
  }

  // The user gets one notice, until a phone can connect again. After sleep or in a new network,
  // Windows needs some seconds to know the type, so only two equal checks in a row count. Without a
  // network the notice does not come.
  async checkCutOff() {
    const isCutOff = !this.tailscaleOnly && ["firewall", "blocked"].includes(this.problem);
    let isUnknown = (this.problem && !isCutOff && !this.tailscaleOnly) || this.isFirewallUnknown;
    if (isCutOff && !this.isCutOff && this.state.phones.length) {
      isUnknown = !(await this.firewall.isInNetwork().catch(() => false));
    }
    if (!this.state.enabled || !this.state.phones.length) return this.setCutOff(false);
    if (isUnknown) {
      this.lastCheck = this.isCutOff;
      return;
    }
    if (isCutOff === this.lastCheck) return this.setCutOff(isCutOff);
    this.lastCheck = isCutOff;
    this.applyLater();
  }

  setCutOff(isCutOff) {
    this.lastCheck = isCutOff;
    if (isCutOff === this.isCutOff) return;
    this.isCutOff = isCutOff;
    this.showCutOff();
  }

  addPhone(id, name, pending = false) {
    const old = this.state.phones.find((phone) => phone.id === id);
    const others = this.state.phones.filter((phone) => phone.id !== id);
    const phone = loadPhone({ id, name, addedAt: new Date().toISOString(), pending });
    this.previousPhones.delete(id);
    if (pending && old && !old.pending) this.previousPhones.set(id, old);
    // Replacing a peer ends its old access before the new pairing can be used.
    this.state.phones = others;
    this.sendPhones();
    try {
      this.write({ phones: [...others, phone] });
    } catch (error) {
      this.previousPhones.delete(id);
      this.accessWarning = true;
      this.onChange(this.getState());
      throw error;
    }
    this.sendPhones();
    this.onChange(this.getState());
    return { id, pairing: phone.pairing };
  }

  confirmPhone({ id, pairing }) {
    const phone = this.state.phones.find((item) => item.id === id && item.pairing === pairing);
    if (!phone?.pending) return;
    this.previousPhones.delete(id);
    delete phone.pending;
    this.sendPhones();
    this.savePhones();
  }

  // A late Cancel cannot bring back a removed or replaced pairing.
  takeBackPhone({ id, pairing }) {
    const phone = this.state.phones.find((item) => item.id === id && item.pairing === pairing);
    if (!phone?.pending) return;
    const old = this.previousPhones.get(id);
    this.previousPhones.delete(id);
    this.state.phones = this.state.phones.filter((item) => item !== phone);
    if (old) this.state.phones.push({ ...old, generation: generation() });
    this.sendPhones();
    this.savePhones();
  }

  getAccess({ peer, pairing, generation, signal }) {
    if (!this.state.enabled || this.closing.signal.aborted || signal?.aborted) return null;
    const phone = this.state.phones.find((item) => item.id === peer);
    if (!phone || phone.pending || phone.pairing !== pairing || phone.generation !== generation) {
      return null;
    }
    return pairedAccess;
  }

  getPhoneName(context) {
    if (!this.getAccess(context)) return null;
    return this.state.phones.find((phone) => phone.id === context.peer).name;
  }

  async request(identity, request, bytes) {
    if (!validRequest(request, bytes)) return { error: "invalid" };
    if (!this.getAccess(identity)) return { error: "denied" };
    const { connection } = identity;
    if (!this.streams.has(connection)) {
      if (request.op !== "hello") return { error: "denied" };
      const controller = new AbortController();
      const context = { ...identity, signal: controller.signal };
      this.streams.set(connection, { context, controller });
    }
    const { context } = this.streams.get(connection);
    if (context.peer !== identity.peer || context.generation !== identity.generation) {
      return { error: "denied" };
    }
    try {
      const result = await this.library(context, request, bytes);
      if (!this.getAccess(context)) return { error: "denied" };
      return replyFor(request, result);
    } catch {
      return { error: "failed" };
    }
  }

  endStream(connection) {
    const stream = this.streams.get(connection);
    if (!stream) return;
    this.streams.delete(connection);
    stream.controller.abort();
    this.libraryClose(stream.context);
  }

  closeLibrary(connection) {
    if (connection === undefined) {
      for (const id of this.streams.keys()) this.closeLibrary(id);
      return;
    }
    this.endStream(connection);
    this.receiver?.closeLibrary(connection);
  }

  // With a full disk the file still has the phone, and it would be back after the next start.
  savePhones() {
    clearTimeout(this.saveTimer);
    try {
      this.write({});
    } catch (error) {
      this.accessWarning = true;
      this.saveTimer = setTimeout(() => {
        try {
          this.savePhones();
        } catch {
          // write() has logged it.
        }
      }, SAVE_MS).unref();
      throw error;
    } finally {
      this.onChange(this.getState());
    }
  }

  identities() {
    if (!this.state.enabled) return [];
    return this.state.phones
      .filter((phone) => !phone.pending)
      .map(({ id, pairing, generation }) => ({ peer: id, pairing, generation }));
  }

  sendPhones() {
    for (const { context } of this.streams.values()) {
      if (!this.getAccess(context)) this.endStream(context.connection);
    }
    this.receiver?.setPhones(this.identities());
  }

  removePhone(id, expected) {
    const current = this.state.phones.find((phone) => phone.id === id);
    if (!current || (expected !== undefined && current.generation !== expected)) return null;
    const phones = this.state.phones.filter((phone) => phone.id !== id);
    // Cut it off first, also when the file can't be saved.
    this.previousPhones.delete(id);
    this.state = { ...this.state, phones };
    this.sendPhones();
    if (!phones.length) this.setCutOff(false);
    this.savePhones();
    return this.getState();
  }

  startPairing() {
    return this.queue(async () => {
      if (!this.receiver || this.tailscaleOnly) return null;
      const { link, until } = await this.receiver.pairingLink();
      // A camera needs the empty border of 4 blocks.
      const svg = require("uqr").renderSVG(link, { border: 4 });
      return { image: `data:image/svg+xml,${encodeURIComponent(svg)}`, until };
    });
  }

  stopPairing() {
    this.receiver?.stopPairing();
  }

  answerDigits(digits, isEqual) {
    this.receiver?.answerDigits(digits, isEqual);
  }

  // A normal dictation on this PC goes first.
  async waitForQuiet(signal) {
    signal.throwIfAborted();
    while (this.isDictating()) await delay(100, undefined, { signal });
  }

  isDictationActive(quietMs) {
    return this.activeDictations > 0 || Date.now() - this.lastDictationEnd < quietMs;
  }

  // The sound is written in pieces while the user speaks. After Stop only the last one is left.
  startDictation(context = { origin: "keyboard" }) {
    const app = context.origin === "app";
    if (app) {
      if (this.takes.has(context.id)) return null;
      this.takes.add(context.id);
    }
    this.activeDictations++;
    // Bind a recording result to its original hello.
    const control = app && context.replyParts === 1 && this.streams.get(context.control)?.context;
    let parts;
    const canReply = () =>
      control &&
      !outcome &&
      control.peer === context.peer &&
      control.pairing === context.pairing &&
      control.generation === context.generation &&
      this.getAccess(control);
    const stop = new AbortController();
    const texts = [];
    let sound = [];
    let rest = Buffer.alloc(0);
    let isFinishing = false;
    let speech, outcome, saved;
    let finished = false;
    const settle = () => {
      if (!outcome || (isFinishing && !finished)) return;
      this.activeDictations--;
      this.lastDictationEnd = Date.now();
      if (app) this.takes.delete(context.id);
      if (!saved?.stored) return;
      const { rowId } = saved;
      saved = null;
      try {
        this.finishSave(rowId, outcome, context);
      } catch {
        debugLogger.warn("Could not finish a phone dictation", {}, "phone");
      }
    };
    let work = Promise.resolve();
    const addPiece = (pcm) => {
      work = work.then(async () => {
        // Here and not in the speech queue, where it would hold a normal dictation.
        await orAbort(this.waitForModel(), stop.signal);
        this.pieces = this.pieces
          .catch(() => {})
          .then(async () => {
            await this.waitForQuiet(stop.signal);
            speech = await this.transcribePiece(pcm);
            texts.push(speech.text.trim());
          });
        await this.pieces;
      });
      // finish() reports it.
      work.catch(() => {});
    };
    const saveRow = async (row) => {
      if (context.test) return;
      try {
        const wav = newWav(sound.reduce((size, part) => size + part.length, 0));
        Buffer.concat(sound).copy(wav, 44);
        saved = await this.save({ ...row, wav, speech }, context, stop.signal);
      } catch {
        debugLogger.warn("Could not save a phone dictation", {}, "phone");
      }
      sound = [];
    };
    const finish = async () => {
      const stopped = performance.now();
      if (rest.length >= MIN_BYTES) addPiece(rest.subarray(0, rest.length - (rest.length % 2)));
      const late = AbortSignal.timeout(this.answerMs);
      const signal = AbortSignal.any([stop.signal, late, this.closing.signal]);
      try {
        await orAbort(work, signal);
      } catch (cause) {
        stop.signal.throwIfAborted();
        const isBusy = late.aborted && this.isDictating();
        const error = late.aborted ? new Error("The text was not ready in time.") : cause;
        // Home can write the text later, from the sound (Retry).
        await saveRow({ text: "", rawText: null, error });
        // The pieces that still wait are not needed any more.
        stop.abort();
        return { error: isBusy ? "busy" : "failed" };
      }
      const rawText = texts.filter(Boolean).join(" ");
      if (!rawText) {
        // The speech model can miss words. Like a normal dictation, it stays in Home for Retry.
        const error = new Error("No speech detected in audio");
        if (texts.length) {
          await saveRow({
            text: "",
            rawText: null,
            error: Object.assign(error, { code: NO_SPEECH }),
          });
        }
        return { error: "no_speech" };
      }
      // Late or failed: the phone gets the text without cleanup.
      const written = performance.now();
      const text = await this.cleanUp(rawText, signal).catch(() => rawText);
      const cleaned = performance.now();
      stop.signal.throwIfAborted();
      await saveRow({ text, rawText });
      const speechMs = Math.round(written - stopped);
      this.log({ event: "written", speechMs, cleanupMs: Math.round(cleaned - written) });
      // English only for now.
      return { text, language: "en" };
    };
    // The model can load while the user speaks. addPiece() reports an error.
    this.waitForModel(true).catch(() => {});
    return {
      write: (part) => {
        sound.push(part);
        rest = Buffer.concat([rest, part]);
        while (rest.length > PIECE_BYTES) {
          const cut = pauseCut(rest.subarray(0, PIECE_BYTES), 2);
          addPiece(rest.subarray(0, cut));
          rest = rest.subarray(cut);
        }
      },
      finish: () => {
        isFinishing = true;
        const reply = finish()
          .then((result) => {
            if (!app) return dictationReply(result);
            const stored = saved?.stored === true;
            const reason = saved?.saveReason;
            const saveReason = ["history_off", "not_ready"].includes(reason) ? reason : "failed";
            const complete = {
              ...result,
              id: context.id,
              stored,
              ...(!stored && { saveReason }),
            };
            const answer = dictationReply(complete);
            if (context.replyParts === 1) {
              if (!canReply()) throw new Error("closed");
              if (answer.error === "too_large" && !result.error) {
                parts = dictationParts(complete);
                return { parts: true };
              }
            }
            return answer;
          })
          .finally(() => {
            finished = true;
            settle();
          });
        this.finishing.add(reply);
        const forget = () => this.finishing.delete(reply);
        reply.then(forget, forget);
        return reply;
      },
      // The receiver asks for the next piece only after sending the previous one.
      replyPart: () => {
        if (!parts || !canReply()) throw new Error("closed");
        const part = parts.next().value;
        if (part.last) parts = null;
        return part;
      },
      // After Stop, only a Cancel throws the dictation away. Without a phone it goes to the history.
      end: (reason) => {
        if (outcome) return;
        parts = null;
        outcome = reason === "unknown" ? "unknown" : reason ? "cancel" : "publish";
        if (!isFinishing || reason === true) stop.abort();
        settle();
      },
    };
  }

  async transcribePiece(pcm) {
    const file = path.join(this.piecesFolder, `${crypto.randomUUID()}.wav`);
    try {
      await fs.promises.mkdir(this.piecesFolder, { recursive: true });
      const wav = newWav(pcm.length);
      pcm.copy(wav, 44);
      await fs.promises.writeFile(file, wav, { mode: 0o600 });
      return await this.transcribe(file);
    } finally {
      await fs.promises.rm(file, { force: true });
    }
  }

  // A normal dictation on this PC stops the cleanup. It starts again after that dictation.
  async cleanUp(text, signal) {
    for (;;) {
      await this.waitForQuiet(signal);
      const pause = new AbortController();
      const timer = setInterval(() => this.isDictating() && pause.abort(), 50);
      const either = AbortSignal.any([signal, pause.signal]);
      try {
        return await orAbort(this.clean(text, either), either);
      } catch (error) {
        if (!pause.signal.aborted) throw error;
      } finally {
        clearInterval(timer);
      }
    }
  }
}

function orAbort(work, signal) {
  signal.throwIfAborted();
  const aborted = new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  return Promise.race([work, aborted]);
}

module.exports = PhoneDictation;
