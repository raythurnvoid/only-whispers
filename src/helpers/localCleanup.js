const fs = require("fs");
const path = require("path");
const { createHash, randomUUID } = require("crypto");
const { execFile, spawn } = require("child_process");
const { pipeline } = require("stream/promises");
const { setTimeout: delay } = require("timers/promises");
const { promisify } = require("util");
const { downloadSpeechFile } = require("./speechModelDownload");
const { localPort } = require("./gpuSpeech");
const { nvidiaMemory } = require("./gpuMemory");
const os = require("os");
const { cleanupRuntime, pickGraphics, installBuild } = require("./cleanupRuntime");
const {
  requestStart,
  PRESERVE_LANGUAGE,
  cleanupTranscriptStart,
  JSON_ASK,
} = require("./localCleanupPrompt");

// llama.cpp (MIT), Gemma and Qwen (Apache-2.0). Windows NVIDIA stays on CUDA.
// Speed and quality tests: .claude/skills/measure-dictation-speed/FINDINGS.md.
const execFileAsync = promisify(execFile);
const BUILD = "b13146";
// llama.cpp's own CUDA 12.4 build and its CUDA runtime zip (NVIDIA's cudart and
// cuBLAS, which the CUDA EULA lets apps ship). CUDA 12.4 runs on more drivers
// and GPUs than the 13.5 build, which needs driver 580.
const ZIPS = [
  [
    `llama-${BUILD}-bin-win-cuda-12.4-x64.zip`,
    377601578,
    "e37933603b409a1e0d92e13ae335a8e06986300c72e930d7571174141dff4ca0",
  ],
  [
    "cudart-llama-bin-win-cuda-12.4-x64.zip",
    391443627,
    "8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6",
  ],
];
const MODEL = "gemma-4-E2B-it-Q4_K_M.gguf";
// Up to 0.1.87 the app used Qwen. It cleans up until Gemma is downloaded and gave its first good
// answer, then its files are deleted. When nobody updates from such a version any more, remove
// OLD_MODEL and what reads it: findModel, useOldModel, removeOldModel, hasOld and badModel.
const OLD_MODEL = "Qwen3.5-4B-IQ4_XS.gguf";
const REVISIONS = {
  [MODEL]: "0314792d7f1f7e229411f620751375812bb9faf2",
  [OLD_MODEL]: "e87f176479d0855a907a41277aca2f8ee7a09523",
};
const MODEL_SIZES = { [MODEL]: 3106738272, [OLD_MODEL]: 2477053088 };
// Named after Qwen, and it must stay so: Kiita runs on the CUDA files in it, and a new name
// means a new download of them (0.8 GB).
const FOLDER = `${BUILD}-${REVISIONS[OLD_MODEL]}-Qwen3.5-4B-IQ4_XS`;
const DOWNLOADS = [
  ...ZIPS.map(([zip, size, checksum]) => [
    zip,
    `https://github.com/ggml-org/llama.cpp/releases/download/${BUILD}/${zip}`,
    size,
    checksum,
  ]),
  [
    MODEL,
    `https://huggingface.co/unsloth/gemma-4-E2B-it-GGUF/resolve/${REVISIONS[MODEL]}/${MODEL}`,
    MODEL_SIZES[MODEL],
    "740185b21d22ceb83a11c3aa62ad5842ef32c70f6096d756bbee85a1e4ec34b8",
  ],
];
const MODEL_DOWNLOAD = DOWNLOADS.at(-1);
const MODEL_BYTES = MODEL_DOWNLOAD[2];
const OLD_FILES = [OLD_MODEL, OLD_MODEL + ".download"];
const MODEL_FILES = [MODEL, MODEL + ".download", ...OLD_FILES];
const TOTAL_BYTES = DOWNLOADS.reduce((total, [, , bytes]) => total + bytes, 0);
const RUNTIME_BYTES = TOTAL_BYTES - MODEL_BYTES;
// On disk: the unpacked llama.cpp and CUDA files.
const UNPACKED_BYTES = 1.44e9;
// What llama-server needs from the zips (checked by starting it from only these
// files). The other tools are deleted.
// The hashes find a file that was damaged later. ggml-cpu-*.dll: one per CPU type.
const RUNTIME_HASHES = {
  "cublas64_12.dll": "e40202fe4223c1cd2d2dce7beec59e1ed61c7801bd827309183be9b50e358f4c",
  "cublasLt64_12.dll": "2a896460bef60ed57ef32b0875812f355a6984e671d638bb632f5e8c1d7a831f",
  "cudart64_12.dll": "d28e42265da7462162a54da6b7a99ea4fa2caf8139d862bb500db875d0b32dfc",
  "ggml-base.dll": "65fedf7d3d9f40b40f1ad53628229b20f82f42f8819f4e3777f570f69eafa228",
  "ggml-cpu-alderlake.dll": "3fb5b827faf5e868e53b904bd39450df360f0941d6eb1146d9d54b106a43a3fd",
  "ggml-cpu-cannonlake.dll": "b580c8fbe4ba17d63a9d15f2a1667ff0f93a3e5dccf9e477a9c01e004f8f1441",
  "ggml-cpu-cascadelake.dll": "85826db857c7123e6922758428e02a822b5b6d9a960d451fa09a7f433e3056e5",
  "ggml-cpu-cooperlake.dll": "51c845dc8f585c90316284ee77ddc2a74fa646a4c5d69383a3a50a7371407629",
  "ggml-cpu-haswell.dll": "da2dc2d33e0016dd25c7ba64636b9d0774b0e31da3c737d99aa8de8e97ac05d8",
  "ggml-cpu-icelake.dll": "c0eacb789caf529b90534c23e351ca218bf006a3a8f1666eb233e5faba559d31",
  "ggml-cpu-ivybridge.dll": "0ffccab660bf6102d3de152a9abff934ead270d5e11bba5c45d25796bcf06a0d",
  "ggml-cpu-piledriver.dll": "edb93eefafc1af6ac66afa6483f1e5569ecf01c0869132d23db943d9e4636865",
  "ggml-cpu-sandybridge.dll": "520b033304673a93898d61cee00ec94167ab258e65b5c52b219f85157571efbd",
  "ggml-cpu-sapphirerapids.dll": "4244ee68b7c02a625938c78125a30ae8af00ffd5f7aeb4f80fefdb9b8fcc9cfe",
  "ggml-cpu-skylakex.dll": "a69e6872178788e03718448d65a214d4e236fcca2031546454fc1b0eecb6edff",
  "ggml-cpu-sse42.dll": "6eddabed7ad56dd30955098bdeff4336ffdca09da4b320da15517e759fc9506c",
  "ggml-cpu-x64.dll": "c4f1008793e9d279e66845581d390e18f0d29d48bcd0ab4e666903d5338f9781",
  "ggml-cpu-zen4.dll": "a9edc20b58a65621185b3209c76345f2705386470055b5ae6a340b0cb4365000",
  "ggml-cuda.dll": "a12499bcf66134e4d6a71a0ab66ff59160d2033c929d77b59d762d837d83bf99",
  "ggml.dll": "d05d64b556bb75d3ffd85750e997017f7b1ca00f47e67efa8d318057b1a1d1c6",
  "libomp.dll": "1e4222f195d84e7355109d778e751dfe3c085e42c947f7fe3d7853181329dd40",
  "llama-common.dll": "64f369d327f4917c243f9f46d2de19daeb09b775eb83442c9eac149ff0ce60e1",
  "llama-server-impl.dll": "824f090d9788052feee6cc103a29a84d7e357c31f7c4658c8d3459633b183854",
  "llama-server.exe": "122d8cb015bf735ab2e6b620209a3f1f154a123b52ba615ecfe4b20fa950c15b",
  "llama.dll": "90619477d64bd278148f5b0ea02558d5c7e9c4f11f4d9e62895152d95a089f9c",
  "mtmd.dll": "acc2c97ece62faaf8cda6535a8fccc4a16a8a2b2024da14a5bb7331cb65436b5",
};
const RUNTIME_FILES = Object.keys(RUNTIME_HASHES).filter((file) => !file.startsWith("ggml-cpu-"));
const KEEP = (file) =>
  RUNTIME_FILES.includes(file) || /^ggml-cpu-[\w-]+\.dll$/.test(file) || /^LICENSE/.test(file);
// On an RTX 4060 Gemma used about 1615 MiB and Qwen 2727. Leave room for other GPU work.
const MIN_FREE_MIB = { [MODEL]: 2048, [OLD_MODEL]: 3072 };
// The CUDA 12.4 build has ready code for RTX 30 and 40 cards only. Other cards
// compile it on first use, which needs a driver for CUDA 12.4 or newer.
const MIN_DRIVER = 551.61;
const SIDECAR = "local-cleanup";
// How long the runner may take to stop its work before the app kills it. Killing a program while the
// card works for it can make all programs lose the card. The server looks only once a second if
// a request has ended, and then finishes the step that it reads.
const END_MS = 3000;
// On other cards the first start compiles the CUDA code: about 2.5 to 5 minutes
// on an RTX 4060 forced to do it (CUDA_FORCE_PTX_JIT). CUDA keeps the result in
// %APPDATA%\NVIDIA\ComputeCache, so later starts take seconds.
const START_MS = 10 * 60000;
const REQUEST_MS = 15000;
const SLOW_TIMEOUT_MS = 30000;
// A cleanup over this limit logs the state of the card. The graphics test uses it too. 9 of 273
// real calls took longer (5.5 s or more), the others up to 4.1 s (FINDINGS, 2026-12-23).
const SLOW_MS = 4500;
// The cleanup answer with a field context: the position first, then the text.
const CLEANUP_JSON = {
  type: "json_schema",
  json_schema: {
    name: "cleanup",
    schema: {
      type: "object",
      properties: {
        position: { type: "string", enum: ["mid_sentence", "new_sentence"] },
        text: { type: "string" },
      },
      required: ["position", "text"],
      additionalProperties: false,
    },
  },
};
const WORDS = new Intl.Segmenter("und", { granularity: "word" });

// Count words even in languages without spaces.
function wordCount(text) {
  return [...WORDS.segment(text)].filter((part) => part.isWordLike).length;
}

// "  CUDA0: NVIDIA GeForce RTX 4060 Laptop GPU (8187 MiB, 7179 MiB free)"
// With two NVIDIA GPUs, the one with the most free memory.
function pickDevice(listing, memory) {
  let best = null;
  for (const line of listing.split(/\r?\n/)) {
    const match = line.match(/^\s*(CUDA\d+): (.+) \((\d+) MiB, (\d+) MiB free\)\s*$/);
    if (!match) continue;
    const freeMiB = memory.get(match[2]);
    if (freeMiB !== undefined && (!best || freeMiB > best.freeMiB)) {
      best = { id: match[1], name: match[2], freeMiB };
    }
  }
  return best;
}

const ignoreMissing = (error) => {
  if (error.code !== "ENOENT") throw error;
};

// After the last wait, a runner keeps this wait and a download stops trying.
const RETRY_MINUTES = [1, 5, 15];
const MEMORY_RETRY_MINUTES = 5;
// Repairs of the 0.8 GB runtime in one app run. A broken disk damages each new file too.
const MAX_REPAIRS = 2;
const SILENT = { info() {}, warn() {} };

function defaultRules(field, model = MODEL) {
  const { cleanupPrompt } = require("../locales/en/prompts.json");
  const { systemPrompt, examples } = requestStart(
    cleanupPrompt + PRESERVE_LANGUAGE + "\n\nLANGUAGE CONTEXT: The user speaks English.",
    field
  );
  const filename =
    createHash("sha256")
      .update(JSON.stringify([BUILD, REVISIONS[model], systemPrompt, examples]))
      .digest("hex") + ".bin";
  return { systemPrompt, examples, filename };
}

async function folderBytes(directory) {
  const files = await fs.promises
    .readdir(directory, { recursive: true, withFileTypes: true })
    .catch(ignoreMissing);
  if (!files) return 0;
  const stats = await Promise.all(
    files
      .filter((file) => !file.isDirectory())
      .map((file) => fs.promises.lstat(path.join(file.parentPath, file.name)).catch(ignoreMissing))
  );
  return stats.reduce((total, stat) => total + (stat?.size || 0), 0);
}

class LocalCleanup {
  // `logger` is the app's debugLogger; tests and scripts leave it out. Logs
  // never hold dictated text.
  constructor(userData, logger = SILENT, gpu, build) {
    this.logger = logger;
    this.gpu = gpu;
    if (gpu) gpu.waitForCleanup = true;
    this.root = path.join(userData, "local-cleanup");
    this.directory = path.join(this.root, FOLDER);
    this.executable = path.join(this.directory, "llama-server.exe");
    if (build) {
      this.runtime = cleanupRuntime(this.root, build);
      this.executable = path.join(this.runtime.directory, this.runtime.executable);
      this.cacheDir = path.join(this.root, "rules");
      this.queue = Promise.resolve();
      this.installedRuntimeBytes = 0;
    }
    this.requested = path.join(this.root, "runtimes", "requested");
    this.preference = path.join(this.root, "disabled");
    // The old switch wrote an empty file. Only Remove writes a marker with content.
    this.removed = fs.statSync(this.preference, { throwIfNoEntry: false })?.size > 0;
    // The file that runs, or that runs next.
    this.model = null;
    this.hasOld = false;
    this.badModel = false;
    this.retries = 0;
    this.failures = new Set();
    this.downloadedBytes = 0;
    this.runtimeBytes = 0;
    this.damaged = false;
    this.repairs = 0;
    // Local speech runs on the same llama.cpp and CUDA files (localModel.js sets these).
    this.speechUsesRuntime = () => false;
    // Says if speech was running.
    this.stopSpeech = async () => false;
    this.startSpeech = () => {};
  }

  // The runner and its libraries, without the model.
  async hasRuntime() {
    if (this.runtime) return fs.existsSync(this.executable);
    const files = await fs.promises.readdir(this.directory).catch(ignoreMissing);
    return (
      !!files &&
      !this.damaged &&
      RUNTIME_FILES.every((file) => files.includes(file)) &&
      files.some((file) => file.startsWith("ggml-cpu-"))
    );
  }

  // Reads 1.4 GB, so only after Cleanup or Speech failed. The next install then
  // downloads the files again.
  checkRuntime() {
    this.runtimeCheck ??= (async () => {
      if (this.repairs === MAX_REPAIRS) return this.damaged;
      for (const [file, checksum] of Object.entries(RUNTIME_HASHES)) {
        if (this.damaged) break;
        const hash = createHash("sha256");
        // hasRuntime finds a missing file. One that Windows can't read is damaged too.
        const found = await pipeline(
          fs.createReadStream(path.join(this.directory, file), { highWaterMark: 4 * 1024 * 1024 }),
          hash
        ).then(
          () => hash.digest("hex"),
          (error) => (error.code === "ENOENT" ? checksum : error.code)
        );
        if (found === checksum) continue;
        this.damaged = true;
        this.repairs++;
        this.logger.warn("A CUDA file is damaged", { file }, "local-cleanup");
      }
      return this.damaged;
    })().finally(() => {
      this.runtimeCheck = null;
    });
    return this.runtimeCheck;
  }

  async hasModel(model = MODEL) {
    const file = await fs.promises.stat(path.join(this.directory, model)).catch(ignoreMissing);
    return file?.size === MODEL_SIZES[model];
  }

  async isInstalled(model = MODEL) {
    return (await this.hasModel(model)) && (await this.hasRuntime());
  }

  async findModel() {
    this.hasOld = await this.hasModel(OLD_MODEL);
    return this.hasOld && (this.badModel || !(await this.hasModel())) ? OLD_MODEL : MODEL;
  }

  // Gemma failed before its first good answer. Then Qwen runs until the next app start.
  useOldModel() {
    if (this.model !== MODEL || !this.hasOld) return false;
    this.badModel = true;
    return true;
  }

  // The rules that Qwen saved for the CPU, also with the prompt of an older version.
  oldRules() {
    const own = [false, true].map((field) => defaultRules(field).filename);
    const files = fs.existsSync(this.cacheDir) ? fs.readdirSync(this.cacheDir) : [];
    return files.filter((file) => !own.includes(file));
  }

  // Once per app run, after a good answer of Gemma.
  async removeOldModel() {
    this.hasOld = false;
    for (const folder of [this.directory, this.directory + ".partial"]) {
      for (const file of OLD_FILES) {
        await fs.promises.rm(path.join(folder, file), { force: true });
      }
    }
    if (!this.runtime) return;
    for (const file of this.oldRules()) {
      await fs.promises.rm(path.join(this.cacheDir, file), { force: true });
    }
    this.cacheBytes = await folderBytes(this.cacheDir);
  }

  // Only a click on Download starts the first download. Older versions started it by
  // themselves on NVIDIA cards, so an older or half downloaded model counts too.
  async wasRequested() {
    if (fs.existsSync(this.requested)) return true;
    const files = await fs.promises.readdir(this.root, { recursive: true }).catch(ignoreMissing);
    return !!files?.some((file) => file.includes(".gguf"));
  }

  async getStatus() {
    const model = this.model ?? (await this.findModel());
    // A damaged file is still installed until its repair starts.
    const usable =
      (await this.isInstalled(model)) || (this.damaged && (await this.hasModel(model)));
    // Qwen works while Gemma downloads, and also when that download fails.
    const old = usable && model === OLD_MODEL;
    const state =
      this.installing && !old
        ? "downloading"
        : this.installError && !old
          ? "error"
          : usable
            ? "ready"
            : "missing";
    if (state === "missing") this.needsRuntime = !(await this.hasRuntime());
    let totalBytes = state === "ready" || this.needsRuntime ? TOTAL_BYTES : MODEL_BYTES;
    let installedBytes = MODEL_SIZES[model] + (this.speechUsesRuntime() ? 0 : UNPACKED_BYTES);
    if (this.runtime) {
      totalBytes =
        (this.needsRuntime ? this.runtime.size : 0) +
        ((await this.hasModel()) && state === "missing" ? 0 : MODEL_BYTES);
      installedBytes = MODEL_SIZES[model] + this.installedRuntimeBytes + (this.cacheBytes || 0);
    }
    return {
      state,
      model: this.modelName(model),
      ...(this.runtime ? { slow: !!this.slowDevice } : await this.checkGpu()),
      // By the user, so the app does not download it again by itself.
      removed: this.removed,
      starting: !!this.starting,
      device: this.connection?.device,
      runtimeError: !!this.runtimeError,
      // The runner or the download starts again by itself, also at launch.
      retrying:
        !!this.retryAt || (state === "missing" && !this.removed && (await this.wasRequested())),
      // "gpu": no dedicated GPU; "memory": not enough free GPU memory; "busy": the shared
      // service can't take the model now.
      problem: this.runtimeError ? this.problem : undefined,
      error: this.installError,
      totalBytes,
      downloadedBytes:
        state === "ready"
          ? totalBytes
          : this.downloadedBytes + (this.needsRuntime ? this.runtimeBytes : 0),
      // What Remove frees: the CUDA files stay while speech uses them.
      installedBytes,
    };
  }

  // For the pill, Settings and the logs.
  modelName(model = this.model) {
    return model === OLD_MODEL ? "qwen" : "gemma";
  }

  // Checked once per app run, before any download. nvidia-smi comes with the
  // NVIDIA driver. `unsupported`: "gpu" (no NVIDIA GPU) or "driver" (too old).
  checkGpu() {
    this.gpuCheck ??= execFileAsync(
      path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "nvidia-smi.exe"),
      ["--query-gpu=driver_version", "--format=csv,noheader"],
      { windowsHide: true, timeout: 30000 }
    ).then(
      ({ stdout }) => {
        const driver = stdout.trim().split(/\r?\n/)[0];
        return Number(driver) >= MIN_DRIVER ? {} : { unsupported: "driver" };
      },
      (error) => {
        if (!error.killed) return { unsupported: "gpu" };
        // Too slow, but the program is there, so the card is too. Ask again next time.
        this.gpuCheck = null;
        return {};
      }
    );
    return this.gpuCheck;
  }

  // A CPU process can be asleep while the model is available.
  isReady() {
    return !!this.connection && !this.runtimeError && !this.connection.checking;
  }

  availability() {
    if (!this.slowDevice) return this.isReady();
    return !this.removed && !this.removing && !this.runtimeError && !this.shuttingDown && "slow";
  }

  idle() {
    clearTimeout(this.idleTimer);
    if (this.shuttingDown || this.removing || !this.slowDevice) return;
    this.idleTimer = setTimeout(() => {
      if (this.dictating?.()) this.idle();
      else this.queue = this.stop();
    }, 5 * 60000);
    this.idleTimer.unref();
  }

  // b13146 keeps adding n-grams until the process exits. Wait for a quiet gap.
  resetWhenIdle(connection) {
    clearTimeout(this.idleTimer);
    const quiet = 5 * 60000;
    this.idleTimer = setTimeout(async () => {
      if (this.connection !== connection) return;
      if (this.starting || connection.openRequests || this.dictating?.(quiet)) {
        this.resetWhenIdle(connection);
        return;
      }
      await this.stop();
      this.warm();
    }, quiet);
    this.idleTimer.unref();
  }

  usePlainGemma(reason) {
    this.plainGemma = true;
    this.logger.info("Local cleanup switching to plain Gemma", { reason }, "local-cleanup");
  }

  async listGraphics(options) {
    const { stdout } = await execFileAsync(this.executable, ["--list-devices"], {
      ...options,
      timeout: 30000,
    });
    return pickGraphics(stdout);
  }

  async startPortable(signal) {
    // The Mac ran with 3.1 GiB available. Leave room above the Windows peak of 3,285 MiB.
    if (process.availableMemory() < (process.platform === "darwin" ? 3 : 3.5) * 1024 ** 3) {
      throw Object.assign(new Error("Not enough available memory."), { problem: "memory" });
    }
    const { directory, graphics } = this.runtime;
    const env =
      process.platform === "win32"
        ? {
            SystemRoot: process.env.SystemRoot,
            TEMP: process.env.TEMP,
            APPDATA: process.env.APPDATA,
            LOCALAPPDATA: process.env.LOCALAPPDATA,
          }
        : {
            HOME: process.env.HOME,
            TMPDIR: process.env.TMPDIR,
            XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
            LD_LIBRARY_PATH: directory,
          };
    const options = { cwd: directory, env, windowsHide: true, signal };
    // Only a sleeping slow device is reused. Each app launch checks graphics afresh.
    if (graphics && this.slowDevice !== "none") {
      let probe;
      let watch;
      try {
        const device = await this.listGraphics(options);
        if (device && device.freeMiB >= MIN_FREE_MIB[this.model ?? MODEL]) {
          for (let attempt = 0; attempt < 2; attempt++) {
            signal.throwIfAborted();
            probe = new AbortController();
            const trial = AbortSignal.any([signal, probe.signal]);
            if (this.slowDevice) {
              if (device.id !== this.slowDevice) break;
              return await this.launch({ ...options, signal: trial }, device);
            }
            if (this.dictating?.()) throw new Error("Recording in progress.");
            if (this.dictating) {
              watch = setInterval(() => {
                if (this.dictating()) probe.abort();
              }, 100);
            }
            const connection = await this.launch({ ...options, signal: trial }, device);
            const fast = await this.testSpeed(connection, trial);
            trial.throwIfAborted();
            if (fast || attempt === 1) {
              this.slowDevice = fast ? null : device.id;
              return connection;
            }
            // Vulkan can be slow on one launch and fast on the next.
            clearInterval(watch);
            probe.abort();
            await this.closed;
          }
        }
      } catch (error) {
        const interrupted = probe?.signal.aborted;
        probe?.abort();
        await this.closed;
        signal.throwIfAborted();
        if (interrupted || (!this.slowDevice && this.dictating?.())) {
          throw Object.assign(error, { interrupted: true });
        }
        // Qwen has worked on these graphics when it saved no rules for the CPU. That is better
        // than Gemma on the CPU.
        if (this.hasOld && this.model === MODEL && !this.oldRules().length) throw error;
        this.logger.warn(
          "Local graphics cleanup failed, trying CPU",
          { error: error instanceof SyntaxError ? "Invalid runner JSON." : error.message },
          "local-cleanup"
        );
      } finally {
        clearInterval(watch);
      }
    }
    await fs.promises.mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
    const connection = await this.launch(options, { id: "none", name: "CPU" });
    await this.prepareRules(connection, signal);
    this.slowDevice = "none";
    return connection;
  }

  async testSpeed(connection, signal) {
    const { systemPrompt, examples } = defaultRules(true);
    await this.complete(connection, systemPrompt, "ok", 1, 60000, signal, examples);
    let fast = true;
    for (const first of ["please", "kindly"]) {
      if (this.dictating?.()) throw new Error("Recording in progress.");
      const text =
        first +
        " check the blue folder before we send the report to the team on friday and make sure the new totals include the last delivery because the old file was missing several items from the order we placed at the start of the month after our visit to the store";
      const user =
        cleanupTranscriptStart(text, { before: "Thanks. ", after: "", selected: "" }) + JSON_ASK;
      const start = Date.now();
      const answer = await this.complete(
        connection,
        systemPrompt,
        user,
        180,
        SLOW_MS,
        signal,
        examples,
        true
      ).catch((error) => {
        if (error.name === "TimeoutError")
          throw new Error(`Graphics trial exceeded ${SLOW_MS} ms.`);
        throw error;
      });
      const elapsed = Date.now() - start;
      if (elapsed > SLOW_MS) throw new Error("Graphics trial took " + elapsed + " ms.");
      if (answer.finish_reason !== "stop") throw new Error("Graphics trial was incomplete.");
      let result;
      try {
        result = JSON.parse(answer.message.content);
      } catch {
        throw new Error("Graphics trial returned invalid JSON.");
      }
      // Count each expected word once. Small wording and punctuation changes are fine.
      const words = text.split(" ");
      const missing = [...words];
      const output =
        typeof result?.text === "string" ? (result.text.toLowerCase().match(/[a-z]+/g) ?? []) : [];
      for (const word of output) {
        const index = missing.indexOf(word);
        if (index >= 0) missing.splice(index, 1);
      }
      // Matching words in a scrambled answer do not prove the model works.
      const pairs = new Set(output.slice(1).map((word, i) => output[i] + " " + word));
      const broken = words.slice(1).filter((word, i) => !pairs.has(words[i] + " " + word));
      if (missing.length > 2 || output.length > words.length + 2 || broken.length > 5) {
        throw new Error(
          `Graphics trial missing ${missing.length} of ${words.length} words, got ${output.length}, ${broken.length} broken pairs.`
        );
      }
      if (elapsed > 1500) fast = false;
    }
    return fast;
  }

  async slot(connection, action, filename, signal) {
    const response = await fetch(connection.url + "/slots/0?action=" + action, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      headers: { Authorization: "Bearer " + connection.key, "Content-Type": "application/json" },
      body: JSON.stringify({ filename }),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error("Could not " + action + " cleanup rules.");
  }

  // This runs before the connection is published. Only built-in text has used this slot.
  async prepareRules(connection, signal) {
    this.rules = new Map();
    for (const field of [false, true]) {
      const { systemPrompt, examples, filename } = defaultRules(field, this.model ?? MODEL);
      const file = path.join(this.cacheDir, filename);
      try {
        if (fs.existsSync(file)) {
          try {
            await this.slot(connection, "restore", filename, signal);
            this.rules.set(systemPrompt, filename);
            this.primedPrompt = systemPrompt;
            continue;
          } catch {
            signal.throwIfAborted();
            await fs.promises.rm(file, { force: true });
          }
        }
        await this.complete(connection, systemPrompt, "ok", 1, 90000, signal, examples);
        this.primedPrompt = systemPrompt;
        await this.slot(connection, "save", filename, signal);
        this.rules.set(systemPrompt, filename);
      } catch (error) {
        signal.throwIfAborted();
        this.logger.warn(
          "CPU cleanup rules unavailable",
          { error: error.message },
          "local-cleanup"
        );
      }
    }
    this.cacheBytes = await folderBytes(this.cacheDir);
  }

  // A failure that comes back gives one line in Logs, until the next good answer.
  failureLevel(failure) {
    if (this.failures.has(failure)) return "info";
    this.failures.add(failure);
    return "warn";
  }

  // atOnce: this start comes now, and the normal waits follow if it fails.
  scheduleRetry(atOnce = false) {
    const lowMemory = this.runtimeError && this.problem === "memory";
    const minutes = lowMemory
      ? MEMORY_RETRY_MINUTES
      : (RETRY_MINUTES[this.retries] ?? (this.runtimeError && RETRY_MINUTES.at(-1)));
    if (!minutes) return;
    if (!lowMemory && !atOnce) this.retries++;
    const wait = atOnce ? 0 : minutes * 60000;
    this.retryAt = Date.now() + wait;
    this.retryTimer = setTimeout(() => {
      this.install({ automatic: true }).catch((cause) => {
        this.logger.warn("Local cleanup retry failed", { error: cause.message }, "local-cleanup");
      });
    }, wait);
    this.retryTimer.unref();
  }

  allowEnglish() {
    if (!this.gpu || this.shuttingDown || this.removing || this.starting) return;
    if (this.installing && !this.connection) return;
    if (this.runtimeError && this.problem === "memory") return;
    this.gpu.waitForCleanup = false;
    this.gpu.english.warm();
  }

  async install(options) {
    if (this.gpu) this.gpu.waitForCleanup = true;
    try {
      return await this.prepare(options);
    } finally {
      // Unsupported, removed or failed downloads can still use English speech.
      this.allowEnglish();
    }
  }

  async prepare({ automatic = false } = {}) {
    if (!this.runtime && (await this.checkGpu()).unsupported) {
      if (automatic) return;
      throw new Error(`Local cleanup needs an NVIDIA GPU with driver ${MIN_DRIVER} or newer.`);
    }
    const installed = await this.isInstalled();
    if (automatic && !installed && !(await this.wasRequested())) return;
    if (this.shuttingDown || this.removing || (automatic && this.removed)) return;
    const retry = !!this.retryAt;
    clearTimeout(this.retryTimer);
    if (!automatic) this.retries = 0;
    if (this.runtimeError) {
      await this.stop();
      if (this.removing || this.shuttingDown || (automatic && this.removed)) return;
      this.runtimeError = false;
    }
    this.retryAt = null;
    // Speech can have repaired the files since a failed download.
    this.installError = undefined;
    // A runner that works is not changed, so Gemma comes with the next app start.
    if (!this.controller) this.model = await this.findModel();
    const old = this.model === OLD_MODEL;
    const start = async () => {
      if (this.removing || this.removed || this.shuttingDown) return;
      if (this.runtime) {
        this.installedRuntimeBytes = await folderBytes(path.join(this.root, "runtimes"));
        this.cacheBytes = await folderBytes(this.cacheDir);
        // A CPU installation with saved rules can sleep until the next recording.
        if (!this.controller) {
          const saved =
            (installed || old) &&
            !this.runtime.graphics &&
            [false, true].every((field) =>
              fs.existsSync(path.join(this.cacheDir, defaultRules(field, this.model).filename))
            );
          this.slowDevice = saved ? "none" : null;
          this.rules = null;
        }
      }
      if (!this.slowDevice || !automatic || retry) this.warm();
    };
    if (!installed && !this.installing) {
      this.downloadController = new AbortController();
      const { signal } = this.downloadController;
      this.downloadedBytes = 0;
      if (this.runtime) this.runtimeBytes = 0;
      const startedAt = Date.now();
      this.logger.info(
        "Local cleanup download started",
        { bytes: this.runtime ? this.runtime.size + MODEL_BYTES : TOTAL_BYTES },
        "local-cleanup"
      );
      this.installing = this.installFiles(signal)
        .then(() => {
          if (signal.aborted) return;
          this.retries = 0;
          const seconds = Math.round((Date.now() - startedAt) / 1000);
          this.logger.info("Local cleanup download done", { seconds }, "local-cleanup");
        })
        .catch((error) => {
          if (signal.aborted) return;
          this.installError = error.message;
          this.logger.warn(
            "Local cleanup download failed",
            {
              error: error.message,
              cause: error.cause?.message,
              code: error.cause?.code,
              name: error.cause?.name,
            },
            "local-cleanup"
          );
          // Only a dropped connection retries here. Bad files wait for Resume or a restart.
          if (error instanceof TypeError && /^(fetch failed|terminated)$/.test(error.message)) {
            this.scheduleRetry();
          }
        })
        .finally(() => {
          this.downloadController = null;
          this.installing = null;
        });
    }
    // Qwen works during the download of Gemma.
    if (old && !installed) await start();
    await this.installing;
    if ((!this.installError || old) && !this.removing && !this.removed && !this.shuttingDown) {
      await start();
      // Windows can lock an old folder during an update. Try again on launch.
      if (!this.runtime)
        await this.removeOldVersions().catch((error) => {
          this.logger.warn(
            "Could not remove an old local cleanup version",
            { error: error.message },
            "local-cleanup"
          );
        });
    }
    return this.getStatus();
  }

  async installFiles(signal) {
    // Remember the click even if the app quits between downloads. Remove deletes runtimes.
    await fs.promises.mkdir(path.dirname(this.requested), { recursive: true });
    await fs.promises.writeFile(this.requested, "");
    await fs.promises.rm(this.preference, { force: true });
    this.removed = false;
    this.needsRuntime = !(await this.hasRuntime());
    signal.throwIfAborted();
    if (this.runtime) {
      await fs.promises.mkdir(this.directory, { recursive: true });
      if (this.needsRuntime)
        await installBuild(
          this.runtime,
          (bytes) => {
            this.runtimeBytes += bytes;
          },
          signal
        );
    } else {
      // Remove must not wait for a download that speech still needs.
      await Promise.race([
        this.installRuntime(),
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      ]);
    }
    signal.throwIfAborted();
    // Half of the old model is of no use, and Gemma may need its space on the disk. The empty file
    // stays until the end, since it can be the only sign of a click on Download.
    const half = path.join(this.directory, OLD_MODEL + ".download");
    if (fs.existsSync(half)) await fs.promises.truncate(half);
    const [file, url, size, checksum] = MODEL_DOWNLOAD;
    await downloadSpeechFile(
      url,
      path.join(this.directory, file),
      file,
      size,
      checksum,
      (bytes) => {
        this.downloadedBytes += bytes;
      },
      signal
    );
  }

  // Cleanup and speech can ask at the same time. Both wait for one download.
  installRuntime() {
    this.runtimeInstall ??= this.installRuntimeFiles().finally(() => {
      this.runtimeInstall = null;
    });
    return this.runtimeInstall;
  }

  async installRuntimeFiles() {
    this.runtimeController = new AbortController();
    const { signal } = this.runtimeController;
    this.runtimeBytes = 0;
    if (await this.hasRuntime()) return;
    const staging = this.directory + ".partial";
    await fs.promises.mkdir(staging, { recursive: true });
    for (const [file, url, size, checksum] of DOWNLOADS.slice(0, -1)) {
      await downloadSpeechFile(
        url,
        path.join(staging, file),
        file,
        size,
        checksum,
        (bytes) => {
          this.runtimeBytes += bytes;
        },
        signal
      );
    }
    const unzipper = require("unzipper");
    for (const [zip] of ZIPS) {
      signal.throwIfAborted();
      await fs
        .createReadStream(path.join(staging, zip))
        .pipe(unzipper.Extract({ path: staging }))
        .promise();
    }
    for (const entry of await fs.promises.readdir(staging, { withFileTypes: true })) {
      if (MODEL_FILES.includes(entry.name) || (entry.isFile() && KEEP(entry.name))) continue;
      await fs.promises.rm(path.join(staging, entry.name), { recursive: true, force: true });
    }
    await fs.promises.access(path.join(staging, "llama-server.exe"));
    // Windows can't delete a DLL that a program has open.
    const speechRan = await this.stopSpeech();
    // Also one that is still starting.
    const wasRunning = !!this.controller;
    if (wasRunning) await this.stop();
    signal.throwIfAborted();
    // Repairing the runtime keeps the model, also one that is half downloaded.
    for (const file of MODEL_FILES) {
      await fs.promises
        .rename(path.join(this.directory, file), path.join(staging, file))
        .catch(ignoreMissing);
    }
    await fs.promises.rm(this.directory, { recursive: true, force: true });
    await fs.promises.rename(staging, this.directory);
    this.damaged = false;
    // Without a cleanup model, nothing else removes the files of an older version.
    if (!(await this.wasRequested())) await this.removeOldVersions().catch(() => {});
    if (wasRunning) this.warm();
    if (speechRan) this.startSpeech();
  }

  async removeOldVersions() {
    for (const entry of await fs.promises.readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^b\d+-/.test(entry.name)) continue;
      const folder = path.join(this.root, entry.name);
      if (this.runtimeInstall && folder === this.directory + ".partial") continue;
      if (folder !== this.directory) await fs.promises.rm(folder, { recursive: true, force: true });
    }
  }

  async remove() {
    this.removing = true;
    clearTimeout(this.retryTimer);
    this.retryAt = null;
    this.installError = undefined;
    this.downloadController?.abort();
    const keepRuntime = this.speechUsesRuntime();
    if (!keepRuntime) this.runtimeController?.abort();
    try {
      await this.stop();
      await this.installing;
      if (!keepRuntime) await this.runtimeInstall?.catch(() => {});
      await fs.promises.mkdir(this.root, { recursive: true });
      await fs.promises.writeFile(this.preference, "removed");
      this.removed = true;
      if (!this.runtime) await this.removeOldVersions();
      for (const dir of ["rules", "runtimes"]) {
        await fs.promises.rm(path.join(this.root, dir), { recursive: true, force: true });
      }
      this.slowDevice = null;
      this.tokensPerSecond = undefined;
      if (keepRuntime || this.runtime) {
        for (const folder of [this.directory, this.directory + ".partial"]) {
          for (const file of MODEL_FILES) {
            await fs.promises.rm(path.join(folder, file), { force: true });
          }
        }
      } else {
        await this.stopSpeech();
        await fs.promises.rm(this.directory, { recursive: true, force: true });
      }
    } finally {
      this.removing = false;
    }
    this.model = null;
    this.hasOld = false;
    this.badModel = false;
    this.retries = 0;
    this.runtimeError = false;
    this.downloadedBytes = 0;
    this.allowEnglish();
    return this.getStatus();
  }

  warm() {
    if (
      this.shuttingDown ||
      this.removing ||
      this.removed ||
      this.runtimeError ||
      this.controller
    ) {
      return;
    }
    const controller = new AbortController();
    this.controller = controller;
    this.problem = undefined;
    if (this.gpu) this.gpu.waitForCleanup = true;
    const startedAt = Date.now();
    const findModel = this.model ? Promise.resolve(this.model) : this.findModel();
    this.starting = findModel
      .then((model) => this.isInstalled((this.model = model)))
      .then(async (installed) => {
        if (!installed || controller.signal.aborted) return;
        const connection = await this.start(controller.signal);
        if (!controller.signal.aborted) {
          if (connection.closed) throw new Error("Local cleanup stopped during startup.");
          this.connection = connection;
          if (this.slowDevice) this.idle();
          this.logger.info(
            "Local cleanup ready",
            { model: this.modelName(), device: connection.device, ms: Date.now() - startedAt },
            "local-cleanup"
          );
        }
      })
      .catch(async (error) => {
        if (!controller.signal.aborted) {
          this.problem = error.problem;
          this.runtimeError = true;
          this.scheduleRetry(!error.problem && !error.interrupted && this.useOldModel());
          controller.abort();
          // Not on every later try, since it reads 1.4 GB.
          if (!this.runtime && !error.problem && this.retries <= RETRY_MINUTES.length)
            await this.checkRuntime();
          this.logger[this.failureLevel(error.message)](
            "Local cleanup could not start",
            {
              model: this.modelName(),
              problem: error.problem,
              error: error.message,
              code: error.code,
              signal: error.signal,
              killed: error.killed,
              ms: Date.now() - startedAt,
              uptimeMs: Math.round(process.uptime() * 1000),
            },
            "local-cleanup"
          );
        }
      })
      .finally(() => {
        this.starting = null;
        if (!this.connection && !controller.signal.aborted) this.controller = null;
        if (this.connection || this.runtimeError) this.allowEnglish();
      });
  }

  async start(signal) {
    if (this.runtime) return this.startPortable(signal);
    // APPDATA: where CUDA keeps its compiled code between starts.
    const env = {
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      APPDATA: process.env.APPDATA,
    };
    const options = { cwd: this.directory, env, windowsHide: true, signal };
    const { stdout } = await execFileAsync(this.executable, ["--list-devices"], {
      ...options,
      timeout: 30000,
    });
    // A v2 start may already have passed its memory check when this runner starts again.
    if (this.gpu?.english.starting) await this.gpu.english.starting;
    const needed = MIN_FREE_MIB[this.model ?? MODEL];
    let device = pickDevice(stdout, await nvidiaMemory(signal));
    if (device && device.freeMiB < needed && this.gpu?.english.connection) {
      await this.gpu.releaseEnglish();
      device = pickDevice(stdout, await nvidiaMemory(signal));
    }
    if (!device) {
      throw Object.assign(new Error("No NVIDIA GPU is available."), { problem: "gpu" });
    }
    if (device.freeMiB < needed) {
      throw Object.assign(new Error("Not enough free GPU memory."), { problem: "memory" });
    }
    if (this.model !== MODEL || this.plainGemma) return this.launch(options, device);

    // Try plain Gemma before startup recovery can switch back to Qwen.
    const probe = new AbortController();
    const trial = AbortSignal.any([signal, probe.signal]);
    try {
      return await this.launch({ ...options, signal: trial }, device, true);
    } catch {
      probe.abort();
      await this.closed;
      signal.throwIfAborted();
      this.usePlainGemma("startup");
      return this.start(signal); // Check free memory again.
    }
  }

  async launch(options, device, ngram = false) {
    const { signal, env } = options;
    const cpu = device.id === "none";
    const model = this.model ?? MODEL;
    const port = await localPort();
    signal.throwIfAborted();
    const url = `http://127.0.0.1:${port}`;
    const key = randomUUID();
    const connection = { url, key, device: device.name, openRequests: 0, ngram, cleanups: 0 };
    // When `signal` aborts, our open requests end first. The program ends after that.
    const end = new AbortController();
    const stop = () => {
      if (cpu || !connection.openRequests) end.abort();
      else setTimeout(() => end.abort(), END_MS);
    };
    signal.addEventListener("abort", stop, { once: true });
    // Measured settings (FINDINGS.md): one slot keeps the system prompt cached,
    // thinking off, up to 4 CPU threads or 8 for graphics, n-grams only on CUDA Gemma.
    const child = spawn(
      this.executable,
      [
        "-m",
        this.runtime ? path.join(this.directory, model) : model,
        // With an absolute -m path, llama-server can report that whole path as its id.
        ...(this.runtime ? ["--alias", model] : []),
        // Old prompts kept in normal memory, in MiB. New runners keep only the active slot.
        // On CUDA there is room for each kind of request, so a change reads no rules again.
        "--cache-ram",
        this.runtime ? "0" : "1024",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "-ngl",
        cpu ? "0" : "99",
        "--device",
        device.id,
        "--ctx-size",
        "4096",
        "--parallel",
        "1",
        "--jinja",
        "--reasoning",
        "off",
        // "off" is only a request to the model. With field text, Gemma still wrote thoughts, and the
        // answer was cut off at its limit (7 of 48). This ends them at once.
        ...(model === MODEL ? ["--reasoning-budget", "0"] : []),
        ...(ngram ? ["--spec-type", "ngram-cache"] : []),
        "--no-webui",
        "-t",
        cpu ? String(Math.min(4, os.availableParallelism())) : "8",
        ...(cpu ? ["--slot-save-path", this.cacheDir] : []),
      ],
      // The key goes in the environment, so it is not on the command line.
      { ...options, signal: end.signal, env: { ...env, LLAMA_API_KEY: key }, stdio: "ignore" }
    );
    const pidFile = require("./sidecarPidFile");
    pidFile.write(SIDECAR, child.pid);
    connection.pid = child.pid;
    let childError;
    child.on("error", (error) => {
      childError = error;
    });
    const kill = () => {
      const timer = setTimeout(() => {
        if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
      }, 4000);
      timer.unref();
      child.once("close", () => clearTimeout(timer));
    };
    if (this.runtime && process.platform !== "win32")
      end.signal.addEventListener("abort", kill, { once: true });
    this.closed = new Promise((resolve) => {
      child.once("close", (code) => {
        connection.closed = true;
        signal.removeEventListener("abort", stop);
        end.signal.removeEventListener("abort", kill);
        pidFile.clear(SIDECAR);
        if (this.connection === connection) {
          this.connection = null;
          if (!signal.aborted) {
            if (ngram) this.usePlainGemma("exit");
            this.logger[this.failureLevel("exit " + code)](
              "Local cleanup stopped by itself",
              { code },
              "local-cleanup"
            );
            this.runtimeError = true;
            this.scheduleRetry(connection.checking || this.useOldModel());
          }
        }
        resolve();
      });
    });

    // /health answers without the key, so check the key on /v1/models: the
    // fresh key must work and no key must get 401, in case another app took the port.
    const timeout = this.runtime ? 60000 : START_MS;
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (childError || connection.closed || child.exitCode !== null)
        throw new Error("Local cleanup stopped.");
      const request = () => ({
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
      });
      const response = await fetch(url + "/v1/models", {
        ...request(),
        headers: { Authorization: "Bearer " + key },
      }).catch(() => null);
      if (response?.ok) {
        const { data } = await response.json();
        const protectedRoute = await fetch(url + "/v1/models", request());
        await protectedRoute.body?.cancel();
        if (
          connection.closed ||
          child.exitCode !== null ||
          protectedRoute.status !== 401 ||
          !data?.some(({ id }) => id === model)
        ) {
          throw new Error("Could not verify the local cleanup runner.");
        }
        // The first request sets up the GPU, so a dictation never pays for it.
        await this.complete(connection, "Hi", "ok", 1, timeout, signal);
        return connection;
      }
      await response?.body?.cancel();
      if (response?.status === 401) throw new Error("Local cleanup did not accept its key.");
      await delay(150, undefined, { signal });
    }
    throw new Error("Local cleanup took too long to start.");
  }

  // examples: user and assistant turns that go before the request.
  // json: the answer is {"position", "text"}, the position decided first.
  // priority: "live" for a dictation, whose cleanup waits for the early read of its rules.
  async complete(
    connection,
    systemPrompt,
    userText,
    maxTokens,
    timeoutMs,
    signal,
    examples = [],
    json = false,
    priority = "live"
  ) {
    const job = {
      messages: [
        { role: "system", content: systemPrompt },
        ...examples,
        { role: "user", content: userText },
      ],
      temperature: 0,
      max_tokens: maxTokens,
      ...(json && { response_format: CLEANUP_JSON }),
    };
    const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    return this.send(connection, job, limit, priority);
  }

  // Only the shared service has a priority (serviceCleanup.js).
  async send(connection, job, signal) {
    connection.openRequests++;
    const done = () => connection.openRequests--;
    const response = await fetch(connection.url + "/v1/chat/completions", {
      method: "POST",
      redirect: "error",
      signal,
      headers: { Authorization: "Bearer " + connection.key, "Content-Type": "application/json" },
      body: JSON.stringify({
        ...job,
        cache_prompt: true,
        chat_template_kwargs: { enable_thinking: false },
        stream: false,
      }),
    }).catch((error) => {
      // The server can still work on a request that we ended.
      setTimeout(done, END_MS).unref();
      throw error;
    });
    done();
    if (!response.ok) {
      await response.body?.cancel();
      // 400: this request does not fit (for example longer than the context).
      throw Object.assign(new Error(`Local cleanup failed (HTTP ${response.status}).`), {
        runnerFailure: response.status !== 400,
      });
    }
    const { choices, timings } = await response.json();
    return { ...choices?.[0], timings };
  }

  // Fills the prompt cache with the start of the next request while the user
  // speaks. Each kind of request has its own system prompt, so that names it.
  prime(systemPrompt, examples) {
    if (!this.slowDevice) return this.primePrompt(systemPrompt, examples);
    this.idle();
    if (this.slowDevice === "none") return;
    // A slow card may still be waking up. Queue the read before the final request.
    this.queue = this.queue.then(async () => {
      this.warm();
      await this.starting;
      if (this.slowDevice !== "none") await this.primePrompt(systemPrompt, examples);
    });
  }

  // Speech lost the card, and this runner can have lost it too. It doesn't notice that before
  // its next request, so send one now: the last rules again, which keeps them in memory.
  // It is not ready until it answers, so Luna or the raw text goes first.
  checkCard() {
    if (!this.connection) return;
    this.connection.checkAfterLoss = true;
    void this.primePrompt(...(this.lastRead ?? ["Hi"]));
  }

  async primePrompt(systemPrompt, examples) {
    const connection = this.isReady() && this.connection;
    if (!connection) return;
    this.lastRead = [systemPrompt, examples];
    const check = connection.checkAfterLoss;
    // Windows can move an idle runner off the card, and only a request brings it back.
    // So each recording sends one, also when the rules are still in memory.
    if (!check && this.slowDevice && this.primedPrompt === systemPrompt) return;
    // A recording must not wait behind a check of a broken runner.
    if (check) {
      connection.checkAfterLoss = false;
      connection.checking = true;
    }
    this.primedPrompt = systemPrompt;
    const { signal } = this.controller;
    try {
      await this.complete(connection, systemPrompt, "ok", 1, REQUEST_MS, signal, examples);
    } catch (error) {
      if (this.connection === connection) this.primedPrompt = null;
      if (check || connection.ngram) this.runnerFailed(connection, signal, error);
    } finally {
      if (check) connection.checking = false;
    }
  }

  runnerFailed(connection, signal, error) {
    if (signal?.aborted || this.shuttingDown || error.runnerFailure === false) return;
    if (this.connection !== connection) return;
    if (connection.ngram) this.usePlainGemma("request");
    this.runtimeError = true;
    // After a lost card, the first start comes at once.
    this.scheduleRetry(connection.checking || this.useOldModel());
    void this.stop();
  }

  async clean(systemPrompt, userText, options = {}) {
    if (!this.slowDevice) return this.answer(systemPrompt, userText, options);
    if (!this.availability()) throw new Error("Local cleanup is not ready.");
    const now = Date.now();
    const remaining = SLOW_TIMEOUT_MS - Math.max(0, now - (options.startedAt ?? now));
    if (remaining <= 0) throw new Error("Local cleanup timed out.");
    // Allow time to read the input and write the JSON around a field answer.
    const words = wordCount(options.budgetText ?? userText);
    const tokens = words * 1.4 + (options.json ? 10 : 0);
    const checkTime = () => {
      const left = remaining - (Date.now() - now);
      if (this.tokensPerSecond && tokens * 1000 > left * this.tokensPerSecond)
        throw new Error("Local cleanup would take too long.");
    };
    checkTime();
    const deadline = AbortSignal.timeout(remaining);
    clearTimeout(this.idleTimer);
    const answer = this.queue.then(async () => {
      deadline.throwIfAborted();
      options.cancel?.throwIfAborted();
      this.warm();
      await this.starting;
      deadline.throwIfAborted();
      if (!this.isReady()) throw new Error("Local cleanup is not ready.");
      const signal = AbortSignal.any([this.controller.signal, deadline]);
      const file = this.rules?.get(systemPrompt);
      if (file && this.primedPrompt !== systemPrompt) {
        this.primedPrompt = null;
        try {
          await this.slot(this.connection, "restore", file, signal);
        } catch {
          // A lost cache only costs another read of the prompt.
          signal.throwIfAborted();
          this.rules.delete(systemPrompt);
        }
      }
      signal.throwIfAborted();
      checkTime();
      return this.answer(systemPrompt, userText, options, signal);
    });
    this.queue = answer.catch(() => {}).finally(() => this.idle());
    const timeout = new Promise((_, reject) => {
      deadline.addEventListener("abort", () => reject(new Error("Local cleanup timed out.")), {
        once: true,
      });
    });
    try {
      return await Promise.race([answer, timeout]);
    } catch (error) {
      // The deadline can also expire during startup or while reading rules.
      if (
        deadline.aborted &&
        this.controller &&
        !this.controller.signal.aborted &&
        !this.runtimeError
      ) {
        this.runtimeError = true;
        this.scheduleRetry();
        void this.stop();
      }
      throw error;
    }
  }

  // budgetText: the text the answer's length is measured against (the user
  // text without the field context); defaults to the whole user text.
  // cancel: a signal that ends only this request, never the runner.
  async answer(
    systemPrompt,
    userText,
    { budgetText = userText, examples = [], json = false, recordingId, cancel, priority } = {},
    signal
  ) {
    const connection = this.isReady() && this.connection;
    if (!connection) throw new Error("Local cleanup is not ready.");
    const words = wordCount(budgetText);
    // The same budget as the tests; a cut answer throws, so it is never pasted.
    const maxTokens = Math.min(1500, Math.round(words * 2.2 + 64));
    const startedAt = Date.now();
    let card;
    const timer = setTimeout(() => {
      card = this.runtime ? {} : this.readCard(connection.pid);
    }, SLOW_MS);
    // Never text.
    const log = async (level, message, details) => {
      const entry = { recordingId, ms: Date.now() - startedAt, maxTokens, ...details };
      this.logger[level](message, { ...entry, ...(await card) }, "local-cleanup");
    };
    return this.complete(
      connection,
      systemPrompt,
      userText,
      maxTokens,
      // A long answer takes longer: 30 ms per token is half the normal speed.
      signal ? SLOW_TIMEOUT_MS : REQUEST_MS + maxTokens * 30,
      AbortSignal.any([signal ?? this.controller.signal, ...(cancel ? [cancel] : [])]),
      examples,
      json,
      priority
    )
      .finally(() => {
        clearTimeout(timer);
        if (connection.ngram && this.connection === connection && ++connection.cleanups >= 300) {
          this.resetWhenIdle(connection);
        }
      })
      .then(
        (choice) => {
          this.primedPrompt = systemPrompt;
          this.retries = 0;
          this.failures.clear();
          const text = choice?.message?.content?.trim();
          // The time that is not reading (promptMs) or writing (outputMs) was waiting.
          // Saved at every log level only for a slow call.
          void log(card ? "warn" : "info", "Local cleanup done", {
            inputChars: userText.length,
            outputChars: text?.length ?? 0,
            finish: choice?.finish_reason,
            promptTokens: choice?.timings?.prompt_n,
            promptMs: Math.round(choice?.timings?.prompt_ms ?? 0),
            outputTokens: choice?.timings?.predicted_n,
            outputMs: Math.round(choice?.timings?.predicted_ms ?? 0),
            tokensPerSecond: Math.round(choice?.timings?.predicted_per_second ?? 0),
            ...(choice?.serviceMs !== undefined && { serviceMs: choice.serviceMs }),
          });
          if (choice?.finish_reason !== "stop" || !text) {
            throw new Error("Local cleanup returned an incomplete answer.");
          }
          if (this.model === MODEL && !this.oldRemoval) {
            this.oldRemoval = this.removeOldModel().catch((error) => {
              this.logger.warn(
                "Could not remove the old cleanup model",
                { error: error.message },
                "local-cleanup"
              );
            });
          }
          if (signal && choice.timings?.predicted_per_second > 0) {
            this.tokensPerSecond = choice.timings.predicted_per_second;
          }
          return text;
        },
        (error) => {
          if (cancel?.aborted) {
            // The runner has read a part of this request over the rules.
            this.primedPrompt = null;
            throw error;
          }
          void log(this.failureLevel(error.message), "Local cleanup request failed", {
            error: error.message,
          });
          // A runner that does not answer is not used again until it is restarted.
          this.runnerFailed(connection, signal, error);
          throw error;
        }
      );
  }

  // Read during a slow call. Windows can move the runner's memory off a full
  // card, so this says how much of it is still there.
  async readCard(pid) {
    const run = async (file, args) => {
      const program = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", file);
      const options = { windowsHide: true, timeout: 10000 };
      return (await execFileAsync(program, args, options)).stdout;
    };
    const query = ["--query-gpu=utilization.gpu,memory.free", "--format=csv,noheader"];
    const counter = `\\GPU Process Memory(pid_${pid}_*)\\Dedicated Usage`;
    const [card, memory] = await Promise.all([
      run("nvidia-smi.exe", query).catch(() => ""),
      // A Windows in another language has another name for this counter.
      run("typeperf.exe", [counter, "-sc", "1"]).catch(() => ""),
    ]);
    const bytes = memory.match(/:\d\d\.\d+","([\d.]+)"/)?.[1];
    return { card: card.trim(), runnerMiB: bytes && Math.round(bytes / 1048576) };
  }

  async stop() {
    if (this.controller) this.logger.info("Local cleanup stopping", {}, "local-cleanup");
    this.connection = null;
    this.primedPrompt = null;
    clearTimeout(this.idleTimer);
    this.controller?.abort();
    await this.starting;
    await this.closed;
    this.controller = null;
  }

  shutdown() {
    this.shuttingDown = true;
    clearTimeout(this.retryTimer);
    this.downloadController?.abort();
    this.runtimeController?.abort();
    return this.stop();
  }
}

module.exports = {
  LocalCleanup,
  pickDevice,
  BUILD,
  MODEL,
  REVISION: REVISIONS[MODEL],
  CHECKSUM: MODEL_DOWNLOAD[3],
  RUNTIME_BYTES,
  RUNTIME_HASHES,
};
