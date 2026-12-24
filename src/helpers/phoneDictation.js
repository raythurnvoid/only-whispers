// Dictation with the phone as the microphone: this PC writes and cleans up the text and sends it
// back. Nothing is pasted or shown on this PC. phoneReceiver.js has the network part.
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const debugLogger = require("./debugLogger");
const { startReceiverProcess } = require("./phoneReceiverProcess");
const { getSafeTempDir } = require("./safeTempDir");
const { writePhoneLog } = require("./startTimingLog");

// 16 kHz, 16-bit, mono.
const BYTES_PER_SECOND = 32000;
// One window of the speech models. A normal dictation never waits for more than one.
const PIECE_BYTES = 28 * BYTES_PER_SECOND;
const MIN_BYTES = BYTES_PER_SECOND / 10;
// After Stop. The phone waits 120 s.
const ANSWER_MS = 100_000;
const RESTART_MS = 5000;

class PhoneDictation {
  // transcribe(file) and clean(text, signal) give the text. save() writes the history row.
  constructor({
    userData,
    safeStorage,
    isDictating,
    warm,
    transcribe,
    clean,
    save,
    onChange,
    answerMs,
  }) {
    this.userData = userData;
    this.file = path.join(userData, "phone-dictation.json");
    this.safeStorage = safeStorage;
    this.isDictating = isDictating;
    this.warm = warm;
    this.transcribe = transcribe;
    this.clean = clean;
    this.save = save;
    this.onChange = onChange;
    this.answerMs = answerMs ?? ANSWER_MS;
    this.receiver = null;
    this.problem = null;
    this.change = Promise.resolve();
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
  }

  getState() {
    return { enabled: this.state.enabled, problem: this.problem, phones: this.state.phones };
  }

  write(change) {
    const next = { ...this.state, ...change };
    fs.writeFileSync(`${this.file}.new`, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(`${this.file}.new`, this.file);
    this.state = next;
  }

  // Made once. Its public half is the ID that the phones know, so with a new key they pair again.
  secretKey() {
    try {
      const key = this.safeStorage.decryptString(Buffer.from(this.state.key, "base64"));
      return Buffer.from(key, "hex");
    } catch {
      const key = crypto.randomBytes(32);
      const encrypted = this.safeStorage.encryptString(key.toString("hex"));
      this.write({ key: encrypted.toString("base64"), phones: [] });
      return key;
    }
  }

  // One change after the other: a quick off and on must not bind the ports twice.
  queue(work) {
    this.change = this.change.catch(() => {}).then(work);
    return this.change;
  }

  start() {
    return this.queue(() => this.apply());
  }

  setEnabled(enabled) {
    return this.queue(async () => {
      this.state = { ...this.state, enabled };
      try {
        this.write({ enabled });
      } finally {
        await this.apply();
      }
      return this.getState();
    });
  }

  shutdown() {
    return this.queue(() => this.closeReceiver());
  }

  async closeReceiver() {
    const receiver = this.receiver;
    this.receiver = null;
    await receiver?.close();
  }

  // Opens or closes the ports, so that they fit the switch.
  async apply() {
    this.problem = null;
    if (!this.state.enabled) await this.closeReceiver();
    else if (!this.receiver) {
      const log = (entry) => void writePhoneLog(this.userData, entry).catch(() => {});
      try {
        const secretKey = this.secretKey();
        this.receiver = await startReceiverProcess({
          secretKey,
          name: os.hostname(),
          relay: this.state.relay,
          phones: this.state.phones.map((phone) => phone.id),
          addPhone: (id, name) => this.addPhone(id, name),
          startDictation: () => this.startDictation(),
          log,
          onCrash: () => {
            this.receiver = null;
            setTimeout(() => void this.start(), RESTART_MS).unref();
          },
        });
      } catch (error) {
        this.problem = error.code === "PORTS_BUSY" ? "ports" : "failed";
        log({ event: "failed" });
        debugLogger.warn("Phone dictation did not start", { code: error.code }, "phone");
      }
    }
    this.onChange(this.getState());
  }

  addPhone(id, name) {
    const others = this.state.phones.filter((phone) => phone.id !== id);
    this.write({ phones: [...others, { id, name, addedAt: new Date().toISOString() }] });
    this.sendPhones();
    this.onChange(this.getState());
  }

  sendPhones() {
    this.receiver?.setPhones(this.state.phones.map((phone) => phone.id));
  }

  removePhone(id) {
    const phones = this.state.phones.filter((phone) => phone.id !== id);
    // Cut it off first, also when the file can't be saved.
    this.state = { ...this.state, phones };
    this.sendPhones();
    this.write({ phones });
    this.onChange(this.getState());
    return this.getState();
  }

  async startPairing() {
    if (!this.receiver) return null;
    const { link, until } = await this.receiver.pairingLink();
    const svg = require("uqr").renderSVG(link);
    return { image: `data:image/svg+xml,${encodeURIComponent(svg)}`, until };
  }

  stopPairing() {
    this.receiver?.stopPairing();
  }

  // A normal dictation on this PC goes first.
  async waitForQuiet(signal) {
    signal.throwIfAborted();
    while (this.isDictating()) await delay(100, undefined, { signal });
  }

  // The sound is written in pieces while the user speaks. After Stop only the last one is left.
  startDictation() {
    const stop = new AbortController();
    const sound = [];
    const texts = [];
    let rest = Buffer.alloc(0);
    let speech;
    let work = Promise.resolve();
    const addPiece = (pcm) => {
      work = work.then(async () => {
        await this.waitForQuiet(stop.signal);
        speech = await this.transcribePiece(pcm);
        texts.push(speech.text.trim());
      });
      // finish() reports it.
      work.catch(() => {});
    };
    const saveRow = (row) => {
      try {
        const { source, model } = speech ?? {};
        this.save({ ...row, wav: toWav(Buffer.concat(sound)), provider: source, model });
      } catch (error) {
        debugLogger.warn("Could not save a phone dictation", { code: error.code }, "phone");
      }
    };
    this.warm();
    return {
      write: (part) => {
        sound.push(part);
        rest = Buffer.concat([rest, part]);
        while (rest.length > PIECE_BYTES) {
          const cut = pauseCut(rest.subarray(0, PIECE_BYTES));
          addPiece(rest.subarray(0, cut));
          rest = rest.subarray(cut);
        }
      },
      finish: async () => {
        if (rest.length >= MIN_BYTES) addPiece(rest.subarray(0, rest.length - (rest.length % 2)));
        const late = AbortSignal.timeout(this.answerMs);
        const signal = AbortSignal.any([stop.signal, late]);
        try {
          await orAbort(work, signal);
        } catch (error) {
          stop.signal.throwIfAborted();
          const isBusy = late.aborted && this.isDictating();
          // The pieces that still wait are not needed any more.
          stop.abort();
          // Home can write the text later, from the sound (Retry).
          saveRow({ text: "", rawText: null, error });
          return { error: isBusy ? "busy" : "failed" };
        }
        const rawText = texts.filter(Boolean).join(" ");
        if (!rawText) return { error: "no_speech" };
        // Late or failed: the phone gets the text without cleanup.
        const text = await this.cleanUp(rawText, signal).catch(() => rawText);
        stop.signal.throwIfAborted();
        saveRow({ text, rawText });
        // The speech models are set to English.
        return { text, language: "en" };
      },
      cancel: () => stop.abort(),
    };
  }

  async transcribePiece(pcm) {
    const file = path.join(getSafeTempDir(), `only-whispers-phone-${crypto.randomUUID()}.wav`);
    try {
      await fs.promises.writeFile(file, toWav(pcm), { mode: 0o600 });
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

// The middle of the quietest 100 ms in the last 4 s, so the cut is usually between two words.
function pauseCut(pcm) {
  const frame = BYTES_PER_SECOND / 10;
  let quietest = Infinity;
  let cut = pcm.length;
  for (let start = pcm.length - 4 * BYTES_PER_SECOND; start < pcm.length; start += frame) {
    let energy = 0;
    for (let i = start; i < start + frame; i += 2) energy += pcm.readInt16LE(i) ** 2;
    if (energy < quietest) {
      quietest = energy;
      cut = start + frame / 2;
    }
  }
  return cut;
}

function toWav(pcm) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(BYTES_PER_SECOND, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

module.exports = PhoneDictation;
