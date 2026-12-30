const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { fork } = require("child_process");
const { PassThrough } = require("stream");
const { getFFmpegPath } = require("./ffmpegUtils");
const { getSafeTempDir } = require("./safeTempDir");
const { downloadSpeechFile } = require("./speechModelDownload");
const { GpuSpeech, GPU_REVISION, V2_REVISION } = require("./gpuSpeech");
const { LocalCleanup } = require("./localCleanup");
const { cleanupBuild } = require("./cleanupRuntime");
const { CudaSpeech, MODEL: KIITA, REVISION: KIITA_REVISION } = require("./cudaSpeech");
const { ServiceSpeech } = require("./serviceSpeech");
const { ServiceCleanup } = require("./serviceCleanup");
const { programPath } = require("./modelkettle");
const { writeDictationTiming } = require("./startTimingLog");

// NVIDIA Parakeet TDT 0.6B v3 (CC BY 4.0), quantized by the sherpa-onnx project.
// The revision identifies the files on disk across app updates.
const MODEL = "parakeet-tdt-0.6b-v3";
const REVISION = "ed5d745623472f97cfc2e6c2916ee248798fc5a8";
const SOURCE = "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8";
const FILES = [
  [
    "encoder.int8.onnx",
    652282294,
    "1afbe69c1ffdabee94755f42e4daf1d93549131a3da11356bda84fcef0f2c479",
  ],
  [
    "decoder.int8.onnx",
    11845274,
    "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5",
  ],
  ["joiner.int8.onnx", 6355277, "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98"],
  ["tokens.txt", 93939, "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d"],
];
const RELEASE = { model: MODEL, revision: REVISION, files: FILES };
const ENGINE = "sherpa-nemo-transducer-v1";
// How long a recording waits for Kiita. Its first start can take minutes.
const CUDA_WAIT_MS = 30000;

class LocalSpeechModel {
  constructor(userDataPath, release = RELEASE) {
    this.userDataPath = userDataPath;
    this.release = release;
    this.root = path.join(userDataPath, "speech-model");
    this.directory = path.join(this.root, release.revision);
    this.totalBytes = release.files.reduce((sum, [, size]) => sum + size, 0);
    this.downloadedBytes = 0;
    this.queue = Promise.resolve();
    // The app's logger needs Electron; scripts and tests run this in plain Node.
    const logger = process.versions.electron ? require("./debugLogger") : undefined;
    this.logger = logger;
    if (process.platform === "win32" && process.arch === "x64") {
      this.gpu = new GpuSpeech(userDataPath, logger, () => this.preloadGpuWorker());
      const hasService = fs.existsSync(programPath());
      const usesService = hasService && ServiceSpeech.hasNormalRights();
      if (hasService && !usesService) {
        const error = "Could not confirm normal Windows rights.";
        logger?.warn("Speech does not use modelkettle", { error }, "gpu-speech");
        logger?.warn("Cleanup does not use modelkettle", { error }, "local-cleanup");
      }
      const Cleanup = usesService ? ServiceCleanup : LocalCleanup;
      this.cleanup = new Cleanup(userDataPath, logger, this.gpu);
      const Speech = usesService ? ServiceSpeech : CudaSpeech;
      this.cuda = new Speech(userDataPath, this.cleanup, logger);
      this.cuda.onLoss = (reason) => {
        const { cuda, cleanup } = this;
        if (!this.usesCuda || cuda.trial || cuda.closing || cuda.controller.signal.aborted) return;
        // This start would wait for the download. The shared service doesn't need it.
        if (cleanup.runtimeInstall && !cuda.service) return;
        cleanup.checkCard();
        if (cuda.retried) return;
        cuda.retried = true;
        void this.startCuda(reason).catch(() => {});
      };
      this.cleanup.speechUsesRuntime = () => this.usesCuda || !!this.cudaStart;
      // Only the shared service sees this while it runs.
      this.cuda.onCardLoss = () => this.cleanup.checkCard();
      this.cleanup.stopSpeech = () => {
        // The shared service doesn't use our files.
        if (this.cuda.service) return Promise.resolve(false);
        // A saved recording in the queue can be waiting for this repair.
        if (this.cudaStart && !this.cuda.ready) return this.cuda.stop().then(() => false);
        const stop = this.queue.then(async () => {
          const ran = this.cuda.ready;
          await this.cuda.stop();
          return ran;
        });
        this.queue = stop.catch(() => {});
        return stop;
      };
      this.cleanup.startSpeech = () => void this.startCuda().catch(() => {});
      this.gpu.canStart = () => !this.usesCuda && !this.cuda.switching;
    }
  }

  get usesCuda() {
    return this.cuda?.selected === "kiita";
  }

  // Only cleanup can fall back to Vulkan, Metal or CPU. Speech still asks runsKiita.
  async cleanupRunner() {
    this.runnerChoice ??= this.chooseCleanup();
    return this.runnerChoice;
  }

  async chooseCleanup() {
    if (await this.runsKiita()) return (this.runner = this.cleanup);
    this.cleanup?.allowEnglish();
    const info = await require("electron")
      .app.getGPUInfo("basic")
      .catch(() => null);
    const devices = info?.gpuDevice || [];
    const build = cleanupBuild(process.platform, process.arch, devices);
    if (!build) return null;
    this.runner = new LocalCleanup(this.userDataPath, this.logger, undefined, build);
    return this.runner;
  }

  // Without an NVIDIA card the app keeps Parakeet.
  async runsKiita() {
    return !!this.cuda && !(await this.cleanup.checkGpu()).unsupported;
  }

  // Not in the speech queue, so a long first start does not hold a recording.
  startCuda(reason) {
    this.cudaStart ??= this.launchCuda(reason).finally(() => {
      this.cudaStart = null;
    });
    return this.cudaStart;
  }

  // Also moves an older install to Kiita. The old model works until Kiita gave its first text.
  async launchCuda(reason, repairing = false) {
    const cuda = this.cuda;
    if (cuda.ready && this.usesCuda) return;
    // The app closes. A sound that still comes must not start it again.
    cuda.controller.signal.throwIfAborted();
    // A working runner already loaded these files. Check them if the restart fails.
    const failedBefore = !reason && cuda.problem === "runtime" && !cuda.service;
    const started = Date.now();
    const times = {};
    let since = started;
    let stage = "filesMs";
    const step = (next) => {
      const now = Date.now();
      times[stage] = (times[stage] ?? 0) + now - since;
      since = now;
      stage = next;
    };
    const report = (message, details) => {
      if (cuda.closing) return;
      step();
      const data = { reason: reason ?? cuda.problem ?? "slow", ...details, ms: since - started };
      this.logger?.warn(message, { ...data, ...times }, "gpu-speech");
    };
    cuda.closing = false;
    cuda.problem = undefined;
    try {
      if (!(await this.runsKiita())) throw new Error("NVIDIA CUDA 12.4 is required.");
      // A new install never gets the old model.
      if (!this.usesCuda && !(await this.installedModel())) await cuda.select("kiita");
      if (failedBefore) await this.cleanup.checkRuntime();
      await cuda.prepare();
      if (this.usesCuda) await this.retireWorker(cuda.directory, true);
      this.gpu.resetRetries();
      this.gpu.english.resetRetries();
      cuda.switching = true;
      const stopOld = () => Promise.all([this.gpu.stop(), this.gpu.english.stop()]);
      if (this.usesCuda) await stopOld();
      else {
        // Let an active recording finish. The next ones use the old model on the CPU.
        const stopped = this.queue.then(stopOld);
        this.queue = stopped.catch(() => {});
        await stopped;
      }
      step("closeMs");
      await cuda.stop();
      step("memoryMs");
      await cuda.start(step);
      if (!this.usesCuda) {
        cuda.trial = true;
        cuda.selected = "kiita";
      }
      if (reason) report("Speech stopped and was started again");
      else if (Date.now() - started > 5000) report("Speech took long to start");
    } catch (error) {
      const failedAt = stage;
      cuda.verifiedId = null;
      // A full disk can stop it before the download starts.
      cuda.problem ??= cuda.download || !cuda.hasModel() ? "download" : "runtime";
      cuda.download = null;
      step("closeMs");
      await cuda.stop();
      step("filesMs");
      // A damaged file stops every start, so download it again.
      const repair =
        !repairing &&
        !failedBefore &&
        !cuda.closing &&
        !cuda.service &&
        cuda.problem === "runtime" &&
        (await this.cleanup.checkRuntime());
      if (repair && !cuda.closing) return this.launchCuda(reason, true);
      report("Speech could not start", { problem: cuda.problem, error: error.message, failedAt });
      throw error;
    } finally {
      cuda.switching = false;
      if (!this.usesCuda) this.gpu.warm();
    }
  }

  async isInstalled(directory = this.directory, files = this.release.files) {
    for (const [file, size] of files) {
      const stat = await fs.promises.stat(path.join(directory, file)).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!stat?.isFile() || stat.size !== size) return false;
    }
    return true;
  }

  async installedModel() {
    if (await this.isInstalled()) return { directory: this.directory, model: this.release.model };
    // An offline app update can still use the last verified model when its
    // files work with this decoder. Ignore partial and unrelated directories.
    const entries = await fs.promises.readdir(this.root).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const revision of entries) {
      if (revision === this.release.revision || !/^[a-f0-9]{40}$/.test(revision)) continue;
      const directory = path.join(this.root, revision);
      const receipt = await fs.promises
        .readFile(path.join(directory, "installed.json"), "utf8")
        .then(JSON.parse)
        .catch(() => null);
      if (receipt?.engine !== ENGINE || typeof receipt.model !== "string") continue;
      const files = this.release.files.map(([name]) => [name, receipt.sizes?.[name]]);
      if (await this.isInstalled(directory, files)) return { directory, model: receipt.model };
    }
    return null;
  }

  // usable: an older model still writes the text. provider: the model Settings names.
  // retries: the next local recording starts it again.
  async getStatus() {
    if (await this.runsKiita()) {
      const { progress, problem, ready } = this.cuda;
      const state =
        progress !== undefined
          ? "downloading"
          : problem
            ? "error"
            : ready && this.usesCuda
              ? "ready"
              : "starting";
      const usable = !this.usesCuda && !!(await this.installedModel());
      const provider = usable ? "parakeet" : "kiita";
      return { state, percent: progress, problem, usable, provider, retries: this.usesCuda };
    }
    const state = this.installing
      ? "downloading"
      : this.error
        ? "error"
        : (await this.isInstalled())
          ? "ready"
          : "missing";
    return {
      state,
      percent: Math.floor((100 * this.downloadedBytes) / this.totalBytes),
      problem: this.error && "download",
      usable: !!(await this.installedModel()),
      provider: "parakeet",
    };
  }

  async install() {
    if (await this.runsKiita()) {
      await this.startCuda();
      return this.getStatus();
    }
    // The card is gone, or its driver is too old now.
    if (this.usesCuda) {
      await this.cuda.select("parakeet").catch((error) => {
        // Not saved, for example on a full disk. The next app start tries again.
        this.logger?.warn("Speech choice not saved", { error: error.message }, "local-model");
        this.cuda.selected = "parakeet";
      });
    }
    if (!this.installing) {
      this.error = null;
      this.downloadedBytes = 0;
      this.installing = this.installFiles()
        .catch((error) => {
          this.error = error.message;
          this.logger?.warn("Speech download failed", { error: error.message }, "local-model");
          throw error;
        })
        .finally(() => {
          this.installing = null;
        });
    }
    await this.installing;
    this.gpu?.warm();
    return this.getStatus();
  }

  async installFiles() {
    if (await this.isInstalled()) return;
    const staging = this.directory + ".partial";
    await fs.promises.mkdir(staging, { recursive: true });
    const { revision, files } = this.release;
    for (const [file, size, checksum] of files) {
      await downloadSpeechFile(
        `${SOURCE}/resolve/${revision}/${file}`,
        path.join(staging, file),
        file,
        size,
        checksum,
        (bytes) => {
          this.downloadedBytes += bytes;
        }
      );
    }
    // Keep the previous revision until every new file passes its checksum.
    const receipt = {
      engine: ENGINE,
      model: this.release.model,
      sizes: Object.fromEntries(files.map(([name, size]) => [name, size])),
    };
    await fs.promises.writeFile(path.join(staging, "installed.json"), JSON.stringify(receipt));
    await fs.promises.rm(this.directory, { recursive: true, force: true });
    await fs.promises.rename(staging, this.directory);
    // Let a dictation using the previous revision finish before removing its files.
    const cleanup = this.queue.then(() => this.removeOldModels());
    this.queue = cleanup.catch(() => {});
    await cleanup;
  }

  async retireWorker(directory, usesGpu = false) {
    const gpuOnly =
      usesGpu && (directory === this.cuda?.directory || !!this.gpu?.english?.connection);
    if (
      this.worker &&
      (this.workerDirectory !== directory ||
        this.workerUsesGpu !== usesGpu ||
        !!this.worker.gpuOnly !== gpuOnly)
    ) {
      const worker = this.worker;
      this.worker = null;
      await new Promise((resolve) => {
        worker.ref();
        worker.once("exit", resolve);
        worker.kill();
      });
    }
  }

  async removeOldModels() {
    await this.retireWorker(this.directory);
    for (const entry of await fs.promises.readdir(this.root)) {
      if (entry !== this.release.revision && /^[a-f0-9]{40}(\.partial)?$/.test(entry)) {
        await fs.promises.rm(path.join(this.root, entry), { recursive: true, force: true });
      }
    }
  }

  getWorker(directory, usesGpu) {
    if (this.worker) return this.worker;
    const unpack = (file) => file.replace(/app\.asar([/\\])/, "app.asar.unpacked$1");
    const platform = process.platform === "win32" ? "win" : process.platform;
    const libs = unpack(
      path.dirname(require.resolve(`sherpa-onnx-${platform}-${process.arch}/package.json`))
    );
    const libPath = process.platform === "darwin" ? "DYLD_LIBRARY_PATH" : "LD_LIBRARY_PATH";
    const gpuOnly =
      usesGpu && (directory === this.cuda?.directory || !!this.gpu?.english?.connection);
    const mode = gpuOnly ? "--gpu-only" : usesGpu ? "--gpu" : "--cpu";
    const sampleBytes = directory === this.cuda?.directory ? this.cuda.sampleBytes : 4;
    const args = [directory, mode, getFFmpegPath() ?? "", String(sampleBytes)];
    const worker = fork(unpack(path.join(__dirname, "parakeetWorker.js")), args, {
      execArgv: [],
      serialization: "advanced",
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        [libPath]: [libs, process.env[libPath]].filter(Boolean).join(path.delimiter),
      },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const clearWorker = () => {
      if (this.worker === worker) this.worker = null;
    };
    worker.once("exit", clearWorker);
    worker.once("error", clearWorker);
    worker.unref();
    worker.channel?.unref();
    this.workerDirectory = directory;
    this.workerUsesGpu = usesGpu;
    worker.gpuOnly = gpuOnly;
    this.worker = worker;
    return worker;
  }

  // Windows can't replace FFmpeg while one waits in the worker. A running job goes on.
  async stopWaitingFfmpeg() {
    const { worker } = this;
    if (!worker?.connected) return;
    await new Promise((resolve) => {
      worker.on("message", (reply) => reply.ffmpegStopped && resolve());
      worker.once("exit", resolve);
      worker.send({ stopFfmpeg: true }, (error) => error && resolve());
    });
  }

  preloadGpuWorker() {
    // Let an active recording finish. Never put the preload in the speech queue.
    const idle = this.queue;
    void idle
      .then(async () => {
        const installed = await this.installedModel();
        if (!installed || !this.gpu?.connection || idle !== this.queue) return;
        await this.retireWorker(installed.directory, true);
        if (idle === this.queue && this.gpu.connection) this.getWorker(installed.directory, true);
      })
      .catch(() => {});
  }

  warm(details = false) {
    if (details === "waitForGpu") {
      if (this.usesCuda) return Promise.resolve(!!this.cuda.ready);
      return Promise.resolve(this.gpu?.starting).then(() => !!this.gpu?.connection);
    }
    // The child loads its weights while the mic records. The first clip can
    // reach the same worker as soon as the key is released.
    this.gpu?.warm({ forRecording: true });
    if (this.usesCuda) {
      if (details) {
        // Each new recording can restart a lost Kiita once.
        this.cuda.retried = false;
        void this.cuda.checkCard(this.getTerms());
      }
      return this.startCuda().then(() => {
        // Its start takes up to a second.
        if (this.usesCuda) this.getWorker(this.cuda.directory, true);
        return details ? { gpuReady: true, starting: false, provider: "kiita" } : true;
      });
    }
    const result = this.queue.then(async () => {
      const installed = await this.installedModel();
      if (!installed) return false;
      const usesGpu = !!this.gpu?.connection;
      await this.retireWorker(installed.directory, usesGpu);
      this.getWorker(installed.directory, usesGpu);
      return details ? { gpuReady: usesGpu, starting: !!this.gpu?.starting } : true;
    });
    this.queue = result.catch(() => {});
    return result;
  }

  transcribe(audio, { signal, recordingId, onProgress } = {}) {
    const queued = performance.now();
    const timing = recordingId && {
      recordingId,
      queuedEpochMs: Date.now(),
      speech: audio instanceof PassThrough ? "live" : "batch",
    };
    const gpuReady = this.usesCuda ? !!this.cuda.ready : !!this.gpu?.connection;
    this.gpu?.warm({ forRecording: true });
    const result = this.queue.then(async () => {
      if (timing) {
        timing.queueMs = Math.round(performance.now() - queued);
        timing.status = "failed";
      }
      try {
        const reply = await this.run(audio, signal, timing, gpuReady, onProgress);
        if (timing) timing.status = "completed";
        // Check after speech, at most once a minute, only while the app is in use.
        if (this.gpu?.english?.retryMemoryAt <= Date.now()) this.gpu.english.warm();
        return reply;
      } finally {
        if (timing) {
          if (signal?.aborted) timing.status = "cancelled";
          void writeDictationTiming(this.userDataPath, timing).catch(() => {});
        }
      }
    });
    this.queue = result.catch(() => {});
    return result;
  }

  startRecording(early = false, recordingId) {
    const input = new PassThrough({ highWaterMark: 64 * 1024 });
    input.early = early;
    const controller = new AbortController();
    // Cancel immediately, even when a file transcription still owns the worker.
    const result = Promise.race([
      this.transcribe(input, { signal: controller.signal, recordingId }),
      new Promise((_resolve, reject) => input.once("error", reject)),
    ]);
    result.catch((error) => input.destroy(error));
    const cancel = (error) => {
      input.dropDraft?.();
      controller.abort(error);
      input.destroy(controller.signal.reason);
    };
    return {
      draft: () => input.draft?.() ?? null,
      write(chunk) {
        if (input.destroyed || input.writableEnded) {
          return Promise.reject(input.errored || new Error("Local recording has ended."));
        }
        // If the worker cannot keep up, use the complete recording kept by the mic.
        if (input.readableLength + input.writableLength + chunk.length > 1024 * 1024) {
          const error = new Error("Local recording input is full.");
          cancel(error);
          return Promise.reject(error);
        }
        return new Promise((resolve, reject) => {
          // A write waiting for the reader may never get its callback after destroy().
          input.once("error", reject);
          input.write(chunk, (error) => {
            input.off("error", reject);
            if (error) reject(error);
            else resolve();
          });
        });
      },
      finish(stopEpochMs) {
        if (Number.isFinite(stopEpochMs)) input.stopEpochMs = stopEpochMs;
        input.dropDraft?.();
        input.end();
        return result;
      },
      cancel: () => cancel(),
    };
  }

  getTerms() {
    return Buffer.from(
      this.getDictionary()
        .map((word) => word.replace(/[\r\n\0]/g, " "))
        .join("\n")
    );
  }

  // After the wait, or a cancel, the start itself goes on.
  async waitForCuda(signal) {
    signal?.throwIfAborted();
    const stopped = Promise.withResolvers();
    const cancel = () => stopped.reject(signal.reason);
    const timer = setTimeout(
      () =>
        stopped.reject(new Error("Local speech is still starting. Try again in a few minutes.")),
      CUDA_WAIT_MS
    );
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      // A cancelled recording can still run on the card. If it ends the program, start it again.
      const start = async () => {
        await this.cudaCall;
        await this.startCuda();
      };
      await Promise.race([start(), stopped.promise]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }

  // A sound that was lost with the program goes once more to the new one. Without a restart
  // on its way (onLoss), for example when the app closes, it fails.
  async writeText(pcm, terms, live, signal, tries = this.cuda.tries) {
    // In its trial, a lost Kiita is not started again (run).
    if (!this.cuda.trial) await this.waitForCuda(signal);
    if (tries === 1 && this.cuda.service)
      throw new Error("The speech service lost the recording twice.");
    // Each sound can restart a lost Kiita once, also if the recording start already did.
    if (tries > 1) this.cuda.retried = false;
    const call = this.cuda.decode(pcm, terms, false, live, signal);
    this.cudaCall = call.catch(() => {});
    try {
      return await call;
    } catch (error) {
      if (tries === 1 || this.cuda.ready || !this.cudaStart) throw error;
      return this.writeText(pcm, terms, live, signal, tries - 1);
    }
  }

  async run(audio, signal, timing, gpuReady, onProgress) {
    signal?.throwIfAborted();
    const cuda = this.usesCuda ? this.cuda : null;
    const installed = cuda ? null : await this.installedModel();
    if (!cuda && !installed)
      throw Object.assign(new Error("Download the local speech model in Settings."), {
        code: "model_setup",
      });
    const ffmpeg = getFFmpegPath();
    if (!ffmpeg) throw new Error("FFmpeg is missing. Reinstall Only Whispers.");
    const live = audio instanceof PassThrough;
    const temp =
      live || typeof audio === "string"
        ? null
        : path.join(getSafeTempDir(), `only-whispers-${randomUUID()}.audio`);
    try {
      if (temp) await fs.promises.writeFile(temp, audio, { mode: 0o600 });
      const input = temp || audio;
      if (cuda) {
        if (timing) {
          timing.speechModel = KIITA;
          timing.speechRevision = KIITA_REVISION;
          timing.gpuState = gpuReady ? "warm" : "cold";
        }
        try {
          await this.waitForCuda(signal);
          const reply = await this.decode(
            input,
            ffmpeg,
            live,
            signal,
            cuda.directory,
            { cuda: true },
            timing,
            this.getTerms(),
            onProgress
          );
          if (timing && cuda.service) timing.serviceDevice = cuda.jobDevice;
          if (cuda.trial && reply.text) await cuda.select("kiita");
          return {
            text: reply.text,
            source: "kiita",
            model: KIITA,
            modelRevision: KIITA_REVISION,
          };
        } catch (error) {
          if (timing && !signal?.aborted && !cuda.ready) timing.gpuFailed = true;
          if (!cuda.trial || error.serviceOnly || signal?.aborted || !(await this.installedModel()))
            throw error;
          // Kiita has not given a text yet. Go back to the old model until the next app start.
          this.logger?.warn(
            "Kiita's first recording failed",
            { error: error.message },
            "gpu-speech"
          );
          if (timing) timing.speechModel = timing.speechRevision = undefined;
          cuda.trial = false;
          cuda.selected = "parakeet";
          await cuda.close();
          cuda.problem = "runtime";
          this.gpu.warm();
          // The renderer still has the complete recording.
          if (live) throw new Error("Kiita's first recording failed.", { cause: error });
          return this.run(audio, signal, timing, false, onProgress);
        }
      }
      let gpu = this.gpu?.connection;
      if (timing && gpu) timing.gpuState = gpuReady ? "warm" : "cold";
      // The runner can exit between warm-up and the first queued write.
      if (live && input.early && !gpu) throw new Error("GPU speech is no longer ready.");
      let reply;
      try {
        reply = await this.decode(
          input,
          ffmpeg,
          live,
          signal,
          installed.directory,
          gpu,
          timing,
          undefined,
          onProgress
        );
      } catch (error) {
        // Cancelling kills the input worker, but the GPU server is still healthy.
        if (!gpu || signal?.aborted || !error.gpuFailure) throw error;
        if (timing) timing.gpuFailed = true;
        this.gpu.retryLater("GPU speech request failed");
        await this.gpu.stop();
        if (live) throw error; // The renderer still has the complete recording.
        gpu = null;
        reply = await this.decode(
          input,
          ffmpeg,
          false,
          signal,
          installed.directory,
          gpu,
          timing,
          undefined,
          onProgress
        );
      }
      return {
        text: reply.text,
        model: reply.v2Retry ? "parakeet-tdt-0.6b-v2" : installed.model,
        modelRevision: reply.v2Retry
          ? V2_REVISION
          : gpu && !reply.cpuRetry
            ? GPU_REVISION
            : path.basename(installed.directory),
      };
    } finally {
      // On Windows, FFmpeg can hold this file briefly after cancellation kills the worker.
      if (temp) await fs.promises.rm(temp, { force: true, recursive: true, maxRetries: 8 });
    }
  }

  async decode(input, ffmpeg, live, signal, directory, gpu, timing, terms, onProgress) {
    const usesGpu = !!gpu;
    await this.retireWorker(directory, usesGpu);
    signal?.throwIfAborted();
    if (timing && !usesGpu) timing.cpuState = "unknown";
    const worker = this.getWorker(directory, usesGpu);
    const english = gpu && !gpu.cuda && this.gpu.english?.connection;
    return new Promise((resolve, reject) => {
      worker.ref();
      worker.channel.ref();
      let settled = false;
      let written;
      let pending;
      let gpuText;
      if (live && usesGpu) {
        input.dropDraft = () => {
          pending?.resolve(null);
          pending = null;
        };
        input.draft = () => {
          if (settled || pending || input.destroyed || input.writableEnded) return null;
          // On a very busy card, a draft can delay the final text.
          if (gpu.cuda && this.cuda.slow) return null;
          const draftId = randomUUID();
          return new Promise((resolve) => {
            pending = { draftId, resolve };
            worker.send({ draftId }, (error) => {
              if (error && pending?.draftId === draftId) input.dropDraft();
            });
          });
        };
      }
      const onMessage = (reply) => {
        if (reply.cudaPcm && gpu?.cuda) {
          const { cudaId, isDraft } = reply;
          if (!isDraft && timing && input.stopEpochMs) {
            timing.lastAudioMs = timing.lastAudioEpochMs - input.stopEpochMs;
            timing.ffmpegClosedMs = reply.ffmpegClosedEpochMs - input.stopEpochMs;
            timing.sentToKiitaMs = Date.now() - input.stopEpochMs;
          }
          const call = isDraft
            ? this.cuda.decode(reply.cudaPcm, terms, true, live, signal)
            : this.writeText(reply.cudaPcm, terms, live, signal);
          call
            .catch((error) => {
              if (!isDraft) throw error;
              return null;
            })
            .then((text) => worker.send({ cudaResult: cudaId, text }, onSend))
            .catch(onError);
          return;
        }
        if (timing && reply.timing) Object.assign(timing, reply.timing);
        if (reply.progress) return onProgress?.();
        if (reply.draftId) {
          if (pending?.draftId === reply.draftId) {
            pending.resolve(reply.draft);
            pending = null;
          }
          return;
        }
        if (reply.written) {
          if (timing) timing.lastAudioEpochMs = reply.writtenAt;
          written?.();
          return;
        }
        if (reply.gpuText) {
          gpuText = reply.gpuText;
          // A rejected v2 answer loaded Sherpa on demand. Free it when idle.
          if (worker.gpuOnly) {
            worker.gpuOnly = false;
            this.preloadGpuWorker();
          }
          return;
        }
        if (reply.v2Failed && english && this.gpu.english.connection === english) {
          this.gpu.english.retryLater("English GPU retry failed");
          void this.gpu.english.stop();
          this.preloadGpuWorker();
        }
        cleanup();
        if (reply.error)
          reject(Object.assign(new Error(reply.error), { gpuFailure: reply.gpuFailure }));
        else resolve(reply);
      };
      const onWorkerError = (error) => onError(Object.assign(error, { gpuFailure: usesGpu }));
      const onExit = () => {
        // The worker died in its CPU second try. The GPU and its text are fine.
        if (gpuText) {
          cleanup();
          resolve({ text: gpuText });
        } else onWorkerError(new Error("The local speech engine stopped."));
      };
      const onAbort = () => onError(signal.reason);
      const cleanup = () => {
        settled = true;
        input.dropDraft?.();
        written?.();
        worker.off("message", onMessage);
        worker.off("exit", onExit);
        worker.off("error", onWorkerError);
        signal?.removeEventListener("abort", onAbort);
        worker.channel?.unref();
        worker.unref();
      };
      const onError = (error) => {
        if (settled) return;
        cleanup();
        // A broken pipe or a cancelled input may leave FFmpeg waiting for bytes.
        if (this.worker === worker) {
          this.worker = null;
          worker.kill();
          if (usesGpu && !gpu.cuda && signal?.aborted) this.preloadGpuWorker();
          // The next recording finds a worker with a waiting FFmpeg.
          if (gpu?.cuda && signal?.aborted && this.cuda.ready) this.warm().catch(() => {});
        }
        reject(error);
      };
      worker.on("message", onMessage);
      worker.once("exit", onExit);
      worker.once("error", onWorkerError);
      signal?.addEventListener("abort", onAbort, { once: true });
      const onSend = (error) => {
        if (error) onWorkerError(error);
      };
      worker.send(
        {
          input: live ? undefined : input,
          ffmpeg,
          live,
          gpu: english ? { ...gpu, english } : gpu,
          queuedEpochMs: timing?.queuedEpochMs,
        },
        onSend
      );
      if (live) {
        const sendAudio = async () => {
          for await (const chunk of input) {
            if (settled) return;
            // Only one chunk is in flight until FFmpeg accepts the bytes.
            await new Promise((accept) => {
              written = accept;
              worker.send({ chunk }, onSend);
            });
          }
          if (!settled) worker.send({ finish: true }, onSend);
        };
        sendAudio().catch(onError);
      }
    });
  }
}

let model;
function getModel() {
  model ??= new LocalSpeechModel(require("electron").app.getPath("userData"));
  return model;
}

module.exports = {
  LocalSpeechModel,
  getLocalModelStatus: () => getModel().getStatus(),
  canTranscribeLocalAudio: async () => getModel().usesCuda || !!(await getModel().installedModel()),
  localProvider: () => model?.cuda?.selected ?? "parakeet",
  setSpeechDictionary: (read) => {
    getModel().getDictionary = read;
  },
  warmLocalModel: (details) => getModel().warm(details),
  startLocalRecording: (early, recordingId) => getModel().startRecording(early, recordingId),
  downloadLocalModel: () => getModel().install(),
  upgradeGpuSpeech: async () => {
    const local = getModel();
    if (local.usesCuda) return local.warm();
    // The dictation window moves this PC to Kiita (install).
    if (!(await local.runsKiita())) return local.gpu?.upgrade();
  },
  stopGpuSpeech: async () => {
    const local = getModel();
    local.cuda?.controller.abort();
    await Promise.all([local.cuda?.close(), local.gpu?.shutdown(), local.stopWaitingFfmpeg()]);
  },
  stopEnglishGpuSpeech: () => getModel().gpu?.english.shutdown(),
  transcribeLocalAudio: (audio, options) => getModel().transcribe(audio, options),
  getLocalCleanupStatus: async () => (await getModel().cleanupRunner())?.getStatus() ?? null,
  downloadLocalCleanup: async () => (await getModel().cleanupRunner())?.install() ?? null,
  removeLocalCleanup: async () => (await getModel().cleanupRunner())?.remove() ?? null,
  isLocalCleanupReady: () => getModel().runner?.availability() ?? false,
  localCleanupModel: () => model?.runner?.modelName(),
  localCleanupNgram: () => model?.runner?.connection?.ngram,
  startLocalCleanup: async (dictating) => {
    const runner = await getModel().cleanupRunner();
    if (!runner) return;
    runner.dictating = dictating;
    return runner.install({ automatic: true });
  },
  warmLocalCleanup: (systemPrompt, examples) => {
    const cleanup = getModel().runner;
    cleanup?.warm();
    if (systemPrompt) cleanup?.prime(systemPrompt, examples);
  },
  cleanLocally: (systemPrompt, text, options) =>
    getModel().runner.clean(systemPrompt, text, options),
  stopLocalCleanup: async (forUpdate) => (await getModel().runnerChoice)?.shutdown(forUpdate),
};
