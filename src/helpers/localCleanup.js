const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { execFile, spawn } = require("child_process");
const { setTimeout: delay } = require("timers/promises");
const { promisify } = require("util");
const { downloadSpeechFile } = require("./speechModelDownload");
const { localPort } = require("./gpuSpeech");
const { nvidiaMemory } = require("./gpuMemory");

// Optional cleanup on this PC: llama.cpp's llama-server (MIT) runs Qwen3.5-4B
// (Apache-2.0) on an NVIDIA GPU with CUDA. Its Vulkan build was slow (7 tokens/s
// instead of 65) in about half of the starts on an RTX 4060, so NVIDIA only for now.
// Speed and quality tests: .claude/skills/measure-dictation-speed/FINDINGS.md.
const execFileAsync = promisify(execFile);
const BUILD = "b13146";
const MODEL_REVISION = "e87f176479d0855a907a41277aca2f8ee7a09523";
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
const MODEL = "Qwen3.5-4B-IQ4_XS.gguf";
const DOWNLOADS = [
  ...ZIPS.map(([zip, size, checksum]) => [
    zip,
    `https://github.com/ggml-org/llama.cpp/releases/download/${BUILD}/${zip}`,
    size,
    checksum,
  ]),
  [
    MODEL,
    `https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/${MODEL_REVISION}/${MODEL}`,
    2477053088,
    "658a9e7e406deb06d0179755e3c14f6a82915a4be4962a2f92a64d948d2e572f",
  ],
];
const MODEL_DOWNLOAD = DOWNLOADS.at(-1);
const MODEL_BYTES = MODEL_DOWNLOAD[2];
const MODEL_FILES = [MODEL, MODEL + ".download"];
const TOTAL_BYTES = DOWNLOADS.reduce((total, [, , bytes]) => total + bytes, 0);
const RUNTIME_BYTES = TOTAL_BYTES - MODEL_BYTES;
// On disk, with the unpacked llama.cpp and CUDA files.
const INSTALLED_BYTES = 3.9e9;
// What llama-server needs from the zips (checked by starting it from only these
// files). The other tools are deleted. ggml-cpu-*.dll: one per CPU type.
const RUNTIME_FILES = [
  "cublas64_12.dll",
  "cublasLt64_12.dll",
  "cudart64_12.dll",
  "ggml-base.dll",
  "ggml-cuda.dll",
  "ggml.dll",
  "libomp.dll",
  "llama-common.dll",
  "llama-server-impl.dll",
  "llama-server.exe",
  "llama.dll",
  "mtmd.dll",
];
const KEEP = (file) =>
  RUNTIME_FILES.includes(file) || /^ggml-cpu-[\w-]+\.dll$/.test(file) || /^LICENSE/.test(file);
// IQ4_XS used 2727 MiB on an RTX 4060. Leave room for other GPU work.
const MIN_FREE_MIB = 3072;
// The CUDA 12.4 build has ready code for RTX 30 and 40 cards only. Other cards
// compile it on first use, which needs a driver for CUDA 12.4 or newer.
const MIN_DRIVER = 551.61;
const SIDECAR = "local-cleanup";
// On other cards the first start compiles the CUDA code: about 2.5 to 5 minutes
// on an RTX 4060 forced to do it (CUDA_FORCE_PTX_JIT). CUDA keeps the result in
// %APPDATA%\NVIDIA\ComputeCache, so later starts take seconds.
const START_MS = 10 * 60000;
const REQUEST_MS = 15000;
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

const RETRY_MINUTES = [1, 5, 15];
const SILENT = { info() {}, warn() {} };

class LocalCleanup {
  // `logger` is the app's debugLogger; tests and scripts leave it out. Logs
  // never hold dictated text.
  constructor(userData, logger = SILENT, gpu) {
    this.logger = logger;
    this.gpu = gpu;
    if (gpu) gpu.waitForCleanup = true;
    this.root = path.join(userData, "local-cleanup");
    // One revision can contain several models. Keep the old one until install succeeds.
    this.directory = path.join(this.root, `${BUILD}-${MODEL_REVISION}-${path.parse(MODEL).name}`);
    this.executable = path.join(this.directory, "llama-server.exe");
    this.preference = path.join(this.root, "disabled");
    // The old switch wrote an empty file. Only Remove writes a marker with content.
    this.removed = fs.statSync(this.preference, { throwIfNoEntry: false })?.size > 0;
    this.retries = 0;
    this.downloadedBytes = 0;
    this.runtimeBytes = 0;
    // Local speech runs on the same llama.cpp and CUDA files (localModel.js sets these).
    this.speechUsesRuntime = () => false;
    this.stopSpeech = async () => {};
  }

  // The llama.cpp and CUDA files, without the model.
  async hasRuntime() {
    const files = await fs.promises.readdir(this.directory).catch(ignoreMissing);
    return (
      !!files &&
      RUNTIME_FILES.every((file) => files.includes(file)) &&
      files.some((file) => file.startsWith("ggml-cpu-"))
    );
  }

  async isInstalled() {
    const model = await fs.promises.stat(path.join(this.directory, MODEL)).catch(ignoreMissing);
    return model?.size === MODEL_BYTES && (await this.hasRuntime());
  }

  async getStatus() {
    const state = this.installing
      ? "downloading"
      : this.installError
        ? "error"
        : (await this.isInstalled())
          ? "ready"
          : "missing";
    if (state === "missing") this.needsRuntime = !(await this.hasRuntime());
    const totalBytes = state === "ready" || this.needsRuntime ? TOTAL_BYTES : MODEL_BYTES;
    return {
      state,
      ...(await this.checkGpu()),
      starting: !!this.starting,
      device: this.connection?.device,
      runtimeError: !!this.runtimeError,
      // "gpu": no dedicated GPU; "memory": not enough free GPU memory.
      problem: this.runtimeError ? this.problem : undefined,
      error: this.installError,
      retryMinutes: this.retryAt
        ? Math.max(1, Math.ceil((this.retryAt - Date.now()) / 60000))
        : undefined,
      totalBytes,
      downloadedBytes:
        state === "ready"
          ? totalBytes
          : this.downloadedBytes + (this.needsRuntime ? this.runtimeBytes : 0),
      // What Remove frees: the CUDA files stay while speech uses them.
      installedBytes: this.speechUsesRuntime() ? MODEL_BYTES : INSTALLED_BYTES,
    };
  }

  // Checked once per app run, before any download. nvidia-smi comes with the
  // NVIDIA driver. `unsupported`: "gpu" (no NVIDIA GPU) or "driver" (too old).
  checkGpu() {
    this.gpuCheck ??= execFileAsync(
      path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "nvidia-smi.exe"),
      ["--query-gpu=driver_version", "--format=csv,noheader"],
      { windowsHide: true, timeout: 10000 }
    ).then(
      ({ stdout }) => {
        const driver = stdout.trim().split(/\r?\n/)[0];
        return Number(driver) >= MIN_DRIVER ? {} : { unsupported: "driver", driver };
      },
      () => ({ unsupported: "gpu" })
    );
    return this.gpuCheck;
  }

  // Ready for a dictation now; a dictation never waits for a start.
  isReady() {
    return !!this.connection && !this.runtimeError;
  }

  scheduleRetry() {
    const minutes = RETRY_MINUTES[this.retries];
    if (!minutes) return;
    this.retries++;
    this.retryAt = Date.now() + minutes * 60000;
    this.retryTimer = setTimeout(() => {
      this.install({ automatic: true }).catch((cause) => {
        this.logger.warn("Local cleanup retry failed", { error: cause.message }, "local-cleanup");
      });
    }, minutes * 60000);
    this.retryTimer.unref();
  }

  allowEnglish() {
    if (!this.gpu || this.shuttingDown || this.removing || this.installing || this.starting) return;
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
    if ((await this.checkGpu()).unsupported) {
      if (automatic) return;
      throw new Error(`Local cleanup needs an NVIDIA GPU with driver ${MIN_DRIVER} or newer.`);
    }
    const installed = await this.isInstalled();
    if (this.shuttingDown || this.removing || (automatic && this.removed)) return;
    clearTimeout(this.retryTimer);
    this.retryAt = null;
    if (installed) {
      if (this.runtimeError) {
        await this.stop();
        this.runtimeError = false;
      }
    } else if (!this.installing) {
      this.downloadController = new AbortController();
      const { signal } = this.downloadController;
      this.installError = undefined;
      this.downloadedBytes = 0;
      const startedAt = Date.now();
      this.logger.info("Local cleanup download started", { bytes: TOTAL_BYTES }, "local-cleanup");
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
    await this.installing;
    if (!this.installError && !this.removing && !this.shuttingDown) {
      this.warm();
      // Windows can lock an old folder during an update. Try again on launch.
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
    await fs.promises.rm(this.preference, { force: true });
    this.removed = false;
    this.needsRuntime = !(await this.hasRuntime());
    signal.throwIfAborted();
    // Remove must not wait for a download that speech still needs.
    await Promise.race([
      this.installRuntime(),
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    ]);
    signal.throwIfAborted();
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
      if (entry.name.startsWith(MODEL) || (entry.isFile() && KEEP(entry.name))) continue;
      await fs.promises.rm(path.join(staging, entry.name), { recursive: true, force: true });
    }
    await fs.promises.access(path.join(staging, "llama-server.exe"));
    // Windows can't delete a DLL that a program has open.
    await this.stopSpeech();
    signal.throwIfAborted();
    // Repairing the runtime keeps the model, also one that is half downloaded.
    for (const file of MODEL_FILES) {
      await fs.promises
        .rename(path.join(this.directory, file), path.join(staging, file))
        .catch(ignoreMissing);
    }
    await fs.promises.rm(this.directory, { recursive: true, force: true });
    await fs.promises.rename(staging, this.directory);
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
      await this.removeOldVersions();
      if (keepRuntime) {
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
    this.retries = 0;
    this.runtimeError = false;
    this.installError = undefined;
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
    this.starting = this.isInstalled()
      .then(async (installed) => {
        if (!installed || controller.signal.aborted) return;
        const connection = await this.start(controller.signal);
        if (!controller.signal.aborted) {
          this.connection = connection;
          this.retries = 0;
          this.logger.info(
            "Local cleanup ready",
            { device: connection.device, ms: Date.now() - startedAt },
            "local-cleanup"
          );
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          this.problem = error.problem;
          this.runtimeError = true;
          controller.abort();
          if (error.problem !== "memory") this.scheduleRetry();
          this.logger.warn(
            "Local cleanup could not start",
            {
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
    // A v2 start may already have passed its memory check when Retry was pressed.
    if (this.gpu?.english.starting) await this.gpu.english.starting;
    let device = pickDevice(stdout, await nvidiaMemory(signal));
    if (device && device.freeMiB < MIN_FREE_MIB && this.gpu?.english.connection) {
      await this.gpu.releaseEnglish();
      device = pickDevice(stdout, await nvidiaMemory(signal));
    }
    if (!device) {
      throw Object.assign(new Error("No NVIDIA GPU is available."), { problem: "gpu" });
    }
    if (device.freeMiB < MIN_FREE_MIB) {
      throw Object.assign(new Error("Not enough free GPU memory."), { problem: "memory" });
    }
    const port = await localPort();
    signal.throwIfAborted();
    const url = `http://127.0.0.1:${port}`;
    const key = randomUUID();
    const connection = { url, key, device: device.name };
    // Measured settings (FINDINGS.md): one slot keeps the system prompt cached,
    // thinking off, 8 threads, plain decoding.
    const child = spawn(
      this.executable,
      [
        "-m",
        MODEL,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "-ngl",
        "99",
        "--device",
        device.id,
        "--ctx-size",
        "4096",
        "--parallel",
        "1",
        "--jinja",
        "--reasoning",
        "off",
        "--no-webui",
        "-t",
        "8",
      ],
      // The key goes in the environment, so it is not on the command line.
      { ...options, env: { ...env, LLAMA_API_KEY: key }, stdio: "ignore" }
    );
    const pidFile = require("./sidecarPidFile");
    pidFile.write(SIDECAR, child.pid);
    let childError;
    child.on("error", (error) => {
      childError = error;
    });
    this.closed = new Promise((resolve) => {
      child.once("close", () => {
        pidFile.clear(SIDECAR);
        if (this.connection === connection) {
          this.connection = null;
          if (!signal.aborted) this.runtimeError = true;
        }
        resolve();
      });
    });

    // /health answers without the key, so check the key on /v1/models: the
    // fresh key must work and no key must get 401, in case another app took the port.
    const deadline = Date.now() + START_MS;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (childError || child.exitCode !== null) throw new Error("Local cleanup stopped.");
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
          child.exitCode !== null ||
          protectedRoute.status !== 401 ||
          !data?.some((model) => model.id === MODEL)
        ) {
          throw new Error("Could not verify the local cleanup runner.");
        }
        // The first request sets up the GPU, so a dictation never pays for it.
        await this.complete(connection, "Hi", "ok", 1, START_MS, signal);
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
  async complete(
    connection,
    systemPrompt,
    userText,
    maxTokens,
    timeoutMs,
    signal,
    examples = [],
    json = false
  ) {
    const response = await fetch(connection.url + "/v1/chat/completions", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      headers: { Authorization: "Bearer " + connection.key, "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [
          { role: "system", content: systemPrompt },
          ...examples,
          { role: "user", content: userText },
        ],
        temperature: 0,
        max_tokens: maxTokens,
        cache_prompt: true,
        chat_template_kwargs: { enable_thinking: false },
        stream: false,
        ...(json && { response_format: CLEANUP_JSON }),
      }),
    });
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
    const connection = this.isReady() && this.connection;
    if (!connection || this.primedPrompt === systemPrompt) return;
    this.primedPrompt = systemPrompt;
    const { signal } = this.controller;
    this.complete(connection, systemPrompt, "ok", 1, REQUEST_MS, signal, examples).catch(() => {
      this.primedPrompt = null;
    });
  }

  // budgetText: the text the answer's length is measured against (the user
  // text without the field context); defaults to the whole user text.
  async clean(
    systemPrompt,
    userText,
    { budgetText = userText, examples = [], json = false, recordingId } = {}
  ) {
    const connection = this.isReady() && this.connection;
    if (!connection) throw new Error("Local cleanup is not ready.");
    // Words as the routing counts them, so Chinese or Japanese text without
    // spaces gets a fair budget too.
    const words = [...WORDS.segment(budgetText)].filter((part) => part.isWordLike).length;
    // The same budget as the tests; a cut answer throws, so it is never pasted.
    const maxTokens = Math.min(1500, Math.round(words * 2.2 + 64));
    const startedAt = Date.now();
    let choice;
    try {
      choice = await this.complete(
        connection,
        systemPrompt,
        userText,
        maxTokens,
        // A long answer takes longer: 30 ms per token is half the normal speed.
        REQUEST_MS + maxTokens * 30,
        this.controller.signal,
        examples,
        json
      );
    } catch (error) {
      const failed = { recordingId, error: error.message, ms: Date.now() - startedAt };
      this.logger.warn("Local cleanup request failed", failed, "local-cleanup");
      // A runner that does not answer is not used again until it is restarted.
      if (error.runnerFailure !== false && this.connection === connection) {
        this.runtimeError = true;
        void this.stop();
      }
      throw error;
    }
    this.primedPrompt = systemPrompt;
    const text = choice?.message?.content?.trim();
    this.logger.info(
      "Local cleanup done",
      {
        recordingId,
        ms: Date.now() - startedAt,
        inputChars: userText.length,
        outputChars: text?.length ?? 0,
        finish: choice?.finish_reason,
        promptTokens: choice?.timings?.prompt_n,
        promptMs: Math.round(choice?.timings?.prompt_ms ?? 0),
        tokensPerSecond: Math.round(choice?.timings?.predicted_per_second ?? 0),
      },
      "local-cleanup"
    );
    if (choice?.finish_reason !== "stop" || !text) {
      throw new Error("Local cleanup returned an incomplete answer.");
    }
    return text;
  }

  async stop() {
    if (this.controller) this.logger.info("Local cleanup stopping", {}, "local-cleanup");
    this.connection = null;
    this.primedPrompt = null;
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

module.exports = { LocalCleanup, pickDevice, RUNTIME_BYTES };
