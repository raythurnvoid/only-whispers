const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { createHash } = require("crypto");
const { createInterface } = require("readline");
const { downloadSpeechFile } = require("./speechModelDownload");
const { nvidiaMemory } = require("./gpuMemory");
const { RUNTIME_BYTES } = require("./localCleanup");

// Kiita, an English speech model that knows the user's Dictionary. Our own
// program (resources/cuda-speech) runs it on local cleanup's llama.cpp and CUDA files.
const MODEL = "kiita-nano-v1.7.0-r2-strict-q5_k_m";
const REVISION = "3be067a8413ead612bc246ef5630f56d5fb7eeb8";
const FILE = "kiita-nano-v1.7.0-r2_edge-rec_ctc-Q5_K_M.gguf";
const SOURCE = `https://huggingface.co/cattworks/kiita-nano-gguf/resolve/${REVISION}/${FILE}`;
const BYTES = 367251072;
const CHECKSUM = "93f372f3d15b8f0d6cfe92d31220ed8bf672ac1ac8b5fb45dc9517616dcbd491";

// One second, the same sound that the program runs at each start.
const SILENCE = Buffer.alloc(64000);

// How long Kiita may take to finish its work before the app kills it. Local cleanup has its own time.
const END_MS = 1500;

async function verified(file, signal) {
  try {
    const hash = createHash("sha256");
    // In Electron, the default pieces of 64 KB make this about 7 times slower.
    const options = { signal, highWaterMark: 4 * 1024 * 1024 };
    for await (const chunk of fs.createReadStream(file, options)) hash.update(chunk);
    return hash.digest("hex") === CHECKSUM;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

// The same file on the disk, with nothing changed in it.
async function fileId(file) {
  const { dev, ino, size, mtimeNs } = await fs.promises.stat(file, { bigint: true });
  return [dev, ino, size, mtimeNs].join(" ");
}

class CudaSpeech {
  // `runtime` is the LocalCleanup that owns the llama.cpp and CUDA files.
  constructor(userData, runtime, logger) {
    this.runtime = runtime;
    this.logger = logger;
    this.directory = path.join(userData, "cuda-speech");
    this.model = path.join(this.directory, FILE);
    // 0.1.57 kept the model beside its own CUDA files.
    this.oldModel = path.join(this.directory, "b13581", FILE);
    this.preference = path.join(this.directory, "selected");
    this.controller = new AbortController();
    this.sampleBytes = 4;
    // How often one sound is sent when the program is lost with it.
    this.tries = 2;
    this.ready = false;
    this.openJobs = 0;
    try {
      this.selected = fs.readFileSync(this.preference, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.selected = "parakeet";
    }
    // Kiita gets the old model's place for good with its first text (localModel.js).
    this.trial = this.selected === "nano";
    // Nano is gone. Kiita takes its place at once only when no download is needed.
    if (this.trial)
      this.selected =
        this.hasModel() && fs.existsSync(this.runtime.executable) ? "kiita" : "parakeet";
  }

  hasModel() {
    return fs.existsSync(this.model) || fs.existsSync(this.oldModel);
  }

  async select(key) {
    await fs.promises.mkdir(this.directory, { recursive: true });
    await fs.promises.writeFile(this.preference + ".tmp", key);
    await fs.promises.rename(this.preference + ".tmp", this.preference);
    this.selected = key;
    this.trial = false;
  }

  get progress() {
    const { download } = this;
    if (!download) return undefined;
    const bytes = download.bytes + (download.runtime ? this.runtime.runtimeBytes : 0);
    return Math.floor((100 * bytes) / download.total);
  }

  async prepare(needsRuntime = true) {
    const { signal } = this.controller;
    await fs.promises.mkdir(this.directory, { recursive: true });
    if (!fs.existsSync(this.model)) {
      await fs.promises.link(this.oldModel, this.model).catch(() => {});
    }
    // A restart in the same run doesn't read the same file again (launchCuda forgets it
    // after a failed start).
    const id = await fileId(this.model).catch(() => null);
    const hasModel = (!!id && id === this.verifiedId) || (await verified(this.model, signal));
    this.verifiedId = hasModel ? id : null;
    const hasRuntime = !needsRuntime || (await this.runtime.hasRuntime());
    if (hasModel && hasRuntime) return;
    this.download = {
      bytes: 0,
      runtime: !hasRuntime,
      total: (hasModel ? 0 : BYTES) + (hasRuntime ? 0 : RUNTIME_BYTES),
    };
    if (!hasModel) {
      await fs.promises.rm(this.model, { force: true });
      await downloadSpeechFile(
        SOURCE,
        this.model,
        FILE,
        BYTES,
        CHECKSUM,
        (bytes) => {
          this.download.bytes += bytes;
        },
        signal
      );
    }
    if (!hasRuntime) await this.runtime.installRuntime();
    this.download = null;
  }

  async start(step = () => {}) {
    const { signal } = this.controller;
    // Give the helper one visible GPU, so CUDA0 is the card we checked.
    const free = await nvidiaMemory(signal, "uuid");
    const device = [...free.keys()].find((id) => free.get(id) >= 896);
    if (!device) {
      this.problem = "memory";
      throw new Error("Not enough free NVIDIA memory for speech.");
    }
    step("copyMs");
    const bin = path.join(
      process.versions.electron && require("electron").app.isPackaged
        ? path.join(process.resourcesPath, "bin")
        : path.resolve(__dirname, "../../resources/bin"),
      "cuda-speech"
    );
    // The program loads its DLLs from its own folder only.
    const cwd = this.runtime.directory;
    const exe = path.join(cwd, "kiita.exe");
    await fs.promises.copyFile(path.join(bin, "kiita.exe"), exe);
    for (const name of ["msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"]) {
      // The cleanup program may have these open.
      if (fs.existsSync(path.join(cwd, name))) continue;
      await fs.promises.copyFile(path.join(bin, name), path.join(cwd, name));
    }
    signal.throwIfAborted();
    if (this.closing) throw new Error("GPU speech was stopped.");
    step("readyMs");
    const child = spawn(exe, [this.model], {
      cwd,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        CUDA_VISIBLE_DEVICES: device,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        APPDATA: process.env.APPDATA,
        CRISPASR_COHERE_V2_BATCH: "1",
        CRISPASR_COHERE_V2_DIRECT_CONV: "1",
        CRISPASR_COHERE_V2_VERIFIED_PRESET: "strict",
        GGML_OP_OFFLOAD_MIN_BATCH: "1",
        OMP_NUM_THREADS: "2",
        OMP_THREAD_LIMIT: "2",
      },
    });
    this.child = child;
    this.closed = new Promise((resolve) => child.once("close", resolve));
    this.lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    child.on("error", () => child.kill());
    child.stdin.on("error", () => child.kill());
    child.once("close", () => this.fail(child));
    // Some cards compile the CUDA code first, for some minutes.
    const line = await this.read(600000);
    // A stop can come in the moment when the program gets ready.
    if (line !== "READY" || child.exitCode !== null || this.child !== child)
      throw new Error("CUDA speech startup failed.");
    this.ready = true;
    this.problem = undefined;
  }

  // After a graphics driver reset the program has lost the card, but it notices that only
  // with its next work. So each recording starts with a short one, and a dead program ends now.
  // It also wakes a sleeping card while the user speaks. Work that already runs finds a dead
  // card by itself, and behind a long one this job could reach its time limit.
  async checkCard(terms) {
    if (!this.ready || this.trial || this.openJobs) return;
    this.checking = true;
    await this.decode(SILENCE, terms, true, true).catch(() => {});
    this.checking = false;
  }

  fail(child, reason = "exit") {
    if (this.child !== child) return;
    const wasReady = this.ready;
    this.ready = false;
    child.kill();
    if (!wasReady) return;
    this.problem = "runtime";
    this.onLoss?.(this.checking ? `check-${reason}` : reason);
  }

  async read(timeout) {
    const child = this.child;
    const timer = setTimeout(() => this.fail(child, "timeout"), timeout);
    try {
      const { value } = await this.lines.next();
      if (value === undefined) {
        this.fail(child);
        throw new Error("CUDA speech stopped. Retry in Settings.");
      }
      return value;
    } finally {
      clearTimeout(timer);
    }
  }

  // A final request stops a running draft, which then gives null.
  async decode(pcm, terms, isDraft = false, live = false) {
    const child = this.child;
    if (!this.ready) throw new Error("GPU speech is not running.");
    const header = Buffer.alloc(8);
    header.writeUInt32LE(pcm.length / 4);
    header.writeUInt32LE((terms.length | (isDraft ? 0x80000000 : 0)) >>> 0, 4);
    const start = performance.now();
    child.stdin.write(Buffer.concat([header, terms, pcm]));
    // On a full card, 27 s of audio took up to 3.3 s, or 8.7 s with every repair.
    // A live recording that fails is decoded again from its saved audio, which gets
    // more time. The live one gives up 15 s after the release (liveLocalRecording.js).
    const seconds = pcm.length / 64000;
    this.openJobs++;
    const line = await this.read(live ? Math.max(14000, 10000 + 500 * seconds) : 60000).finally(
      () => this.openJobs--
    );
    if (isDraft && line === "STOP") return null;
    // Silence says nothing about the speed of a real text.
    if (pcm !== SILENCE) this.slow = performance.now() - start > 1000;
    const [, kind, hex] = /^(OUT|FAIL) ((?:[0-9a-fA-F]{2})*)$/.exec(line) ?? [];
    if (!kind) {
      this.fail(child, "bad-reply");
      throw new Error("Invalid GPU speech response.");
    }
    const text = Buffer.from(hex, "hex").toString("utf8").trim();
    if (kind === "FAIL") {
      if (isDraft) return null;
      // The strict checks rejected this audio. The text comes from the model's
      // normal repair, and is empty when it still repeats itself.
      this.logger?.warn("GPU speech was repaired", { seconds, empty: !text }, "gpu-speech");
      if (!text)
        throw Object.assign(new Error("The speech model could not write this recording."), {
          code: "NO_TRANSCRIPT",
        });
    }
    if (text && !isDraft && this.child === child && this.ready) this.retried = false;
    return text;
  }

  async stop() {
    const child = this.child;
    const wasReady = this.ready;
    this.ready = false;
    this.child = null;
    // Without more input the program finishes its work and ends by itself. While it loads, it
    // doesn't read its input.
    if (wasReady) child.stdin.end();
    else child?.kill();
    const timer = wasReady && setTimeout(() => child.kill(), END_MS);
    await this.closed;
    clearTimeout(timer);
  }

  // Also ends a start that has no program yet.
  close() {
    this.closing = true;
    return this.stop();
  }
}

module.exports = { CudaSpeech, MODEL, REVISION, FILE, CHECKSUM, SILENCE, fileId };
