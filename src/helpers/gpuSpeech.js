const fs = require("fs");
const net = require("net");
const path = require("path");
const { randomUUID } = require("crypto");
const { execFile, spawn } = require("child_process");
const { setTimeout: delay } = require("timers/promises");
const { promisify } = require("util");
const { downloadSpeechFile } = require("./speechModelDownload");
const { decodeWithGpu } = require("./parakeetWorker");

const execFileAsync = promisify(execFile);
const RUNNER_VERSION = "0.3.1";
const RETRY_MINUTES = [1, 5, 15];
const GPU_REVISION = "541d1f99c6b0c3cd0b11a95167540bb8edefd82b";
const RUNTIME = `nemo-speech-${RUNNER_VERSION}-windows-x86_64-vulkan`;
const ZIP = RUNTIME + ".zip";
const MODEL = "parakeet-tdt-0.6b-v3.q8_0.gguf";
const DOWNLOADS = [
  [
    ZIP,
    `https://github.com/NVIDIA/NeMo-Speech.cpp/releases/download/v${RUNNER_VERSION}/${ZIP}`,
    22426828,
    "3427c6c73003fbb68faa6ff1c0a71adabf22a1814688da6bde05ed8a144a91ea",
  ],
  [
    MODEL,
    `https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3/resolve/${GPU_REVISION}/${MODEL}`,
    713975456,
    "e3880d0aaaaf2c308ea2c35016b2b895c423eb3fda924c1b463d1c19b7f4d32e",
  ],
];
const TOTAL_BYTES = DOWNLOADS.reduce((total, [, , bytes]) => total + bytes, 0);
const EXECUTABLE = path.join(RUNTIME, "bin", "nemo-speech.exe");
const RUNTIME_FILES = [
  "concrt140.dll",
  "ggml-base.dll",
  "ggml-cpu.dll",
  "ggml-vulkan.dll",
  "ggml.dll",
  "llama-common.dll",
  "llama.dll",
  "msvcp140.dll",
  "msvcp140_1.dll",
  "msvcp140_2.dll",
  "msvcp140_atomic_wait.dll",
  "msvcp140_codecvt_ids.dll",
  "nemo-speech.exe",
  "nemo_speech_asr.dll",
  "nemo_speech_asr_c.dll",
  "nemo_speech_nmt.dll",
  "nemo_speech_nmt_c.dll",
  "nemo_speech_speechlm.dll",
  "nemo_speech_tts.dll",
  "vcomp140.dll",
  "vcruntime140.dll",
  "vcruntime140_1.dll",
];
const SIDECAR = "gpu-speech";

async function localPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

class GpuSpeech {
  constructor(userData, logger, onReady) {
    this.logger = logger;
    this.onReady = onReady;
    this.root = path.join(userData, "gpu-speech");
    this.directory = path.join(this.root, `${RUNNER_VERSION}-${GPU_REVISION}`);
    this.executable = path.join(this.directory, EXECUTABLE);
    this.downloadedBytes = 0;
    this.retries = 0;
  }

  async isInstalled() {
    try {
      const [files, model] = await Promise.all([
        fs.promises.readdir(path.dirname(this.executable)),
        fs.promises.stat(path.join(this.directory, MODEL)),
      ]);
      return model.size === DOWNLOADS[1][2] && RUNTIME_FILES.every((file) => files.includes(file));
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  }

  async getStatus() {
    const state = this.installing
      ? "downloading"
      : this.installError
        ? "error"
        : (await this.isInstalled())
          ? "ready"
          : "missing";
    return {
      state,
      starting: !!this.starting,
      device: this.connection?.device,
      runtimeError: !!this.runtimeError,
      error: this.installError,
      totalBytes: TOTAL_BYTES,
      downloadedBytes: state === "ready" ? TOTAL_BYTES : this.downloadedBytes,
    };
  }

  async install() {
    if (!this.installing) {
      this.installError = undefined;
      this.downloadedBytes = 0;
      this.installing = this.installFiles()
        .catch((error) => {
          this.installError = error.message;
          throw error;
        })
        .finally(() => {
          this.installing = null;
        });
    }
    await this.installing;
    // Let a check that started before the download finish.
    await this.starting;
    this.resetRetries();
    if (this.runtimeError) await this.stop();
    this.runtimeError = false;
    this.warm();
    return this.getStatus();
  }

  async installFiles() {
    if (await this.isInstalled()) return;
    const staging = this.directory + ".partial";
    await fs.promises.mkdir(staging, { recursive: true });
    for (const [file, url, size, checksum] of DOWNLOADS) {
      await downloadSpeechFile(url, path.join(staging, file), file, size, checksum, (bytes) => {
        this.downloadedBytes += bytes;
      });
    }
    const archive = path.join(staging, ZIP);
    const unzipper = require("unzipper");
    await fs
      .createReadStream(archive)
      .pipe(unzipper.Extract({ path: staging }))
      .promise();
    await fs.promises.access(path.join(staging, EXECUTABLE));
    await fs.promises.rm(this.directory, { recursive: true, force: true });
    await fs.promises.rename(staging, this.directory);
    await fs.promises.unlink(path.join(this.directory, ZIP)).catch(() => {});
  }

  async remove() {
    this.removing = true;
    this.resetRetries();
    try {
      await this.stop();
      await fs.promises.rm(this.root, { recursive: true, force: true });
      this.runtimeError = false;
      this.downloadedBytes = 0;
      return this.getStatus();
    } finally {
      this.removing = false;
    }
  }

  resetRetries() {
    clearTimeout(this.retryTimer);
    this.retries = 0;
  }

  // The CPU can switch languages on English speech. A failed GPU start or
  // request should not leave every later dictation on the CPU.
  retryLater(message, details) {
    if (this.runtimeError || this.shuttingDown || this.removing) return;
    this.runtimeError = true;
    const minutes = RETRY_MINUTES[this.retries];
    this.logger?.warn(
      message,
      { ...details, retryMinutes: minutes, uptimeMs: Math.round(process.uptime() * 1000) },
      "gpu-speech"
    );
    if (!minutes) return;
    this.retries++;
    this.retryTimer = setTimeout(async () => {
      await this.stop();
      this.runtimeError = false;
      this.warm();
    }, minutes * 60000);
    this.retryTimer.unref();
  }

  warm({ forRecording = false } = {}) {
    if (forRecording) this.prime?.abort();
    if (this.shuttingDown || this.removing || this.runtimeError || this.controller) {
      return;
    }
    const controller = new AbortController();
    this.controller = controller;
    const prime = forRecording ? null : new AbortController();
    this.prime = prime;
    const startedAt = Date.now();
    this.starting = this.isInstalled()
      .then(async (installed) => {
        if (!installed || controller.signal.aborted) return;
        const connection = await this.start(controller.signal);
        if (controller.signal.aborted) return;
        this.connection = connection;
        this.onReady?.();
        // The first decode is slow. Send 200 ms of silence in the background
        // only if a real recording has not already asked for the server.
        if (prime && !prime.signal.aborted) {
          const signal = AbortSignal.any([
            controller.signal,
            prime.signal,
            AbortSignal.timeout(5000),
          ]);
          void decodeWithGpu(new Float32Array(3200), connection, signal).catch(() => {});
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          this.retryLater("GPU speech could not start", {
            error: error.message,
            code: error.code,
            signal: error.signal,
            killed: error.killed,
            ms: Date.now() - startedAt,
          });
          controller.abort();
        }
      })
      .finally(() => {
        this.starting = null;
        if (!this.connection && !controller.signal.aborted) this.controller = null;
      });
  }

  async start(signal) {
    const env = {
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
    };
    const options = { cwd: this.directory, env, windowsHide: true, signal };
    const { stdout } = await execFileAsync(this.executable, ["doctor", "--json"], {
      ...options,
      timeout: 30000,
    });
    const devices = JSON.parse(stdout).devices.filter((device) => /^Vulkan\d+$/.test(device.name));
    const device = devices.find((candidate) => candidate.type === "gpu") ?? devices[0];
    if (!device) throw new Error("No Vulkan GPU is available.");
    const port = await localPort();
    signal.throwIfAborted();
    const url = `http://127.0.0.1:${port}`;
    const key = randomUUID();
    const backend = "vulkan:" + device.name.slice(6);
    const connection = { url, key, device: device.description };
    const child = spawn(
      this.executable,
      [
        "serve",
        "--asr-model",
        "./" + MODEL,
        "--device",
        backend,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--no-ui",
        "--max-upload-mb",
        "2",
        "--no-warmup",
        "--asr.batching.enabled=false",
      ],
      { ...options, env: { ...env, NEMO_SPEECH_HTTP_API_KEY: key }, stdio: "ignore" }
    );
    const pidFile = require("./sidecarPidFile");
    pidFile.write(SIDECAR, child.pid);
    let childError;
    child.on("error", (error) => {
      childError = error;
    });
    this.closed = new Promise((resolve) => {
      child.once("close", (code, exitSignal) => {
        pidFile.clear(SIDECAR);
        if (this.connection === connection) {
          this.connection = null;
          if (!signal.aborted) {
            this.retryLater("GPU speech stopped unexpectedly", { code, signal: exitSignal });
          }
        }
        resolve();
      });
    });

    // The pinned runner reports readiness only after its listener has bound.
    // Check the fresh key too, in case another app took the port.
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (childError || child.exitCode !== null) throw new Error("GPU speech stopped.");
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
          !data.some((model) => model.capability === "transcription" && model.device === backend)
        ) {
          throw new Error("Could not verify the GPU speech runner.");
        }
        return connection;
      }
      await response?.body?.cancel();
      if (response?.status === 401) throw new Error("GPU speech did not accept its key.");
      await delay(150, undefined, { signal });
    }
    throw new Error("GPU speech took too long to start.");
  }

  async stop() {
    this.connection = null;
    this.controller?.abort();
    await this.starting;
    await this.closed;
    this.controller = null;
  }

  shutdown() {
    this.shuttingDown = true;
    this.resetRetries();
    return this.stop();
  }
}

module.exports = { GpuSpeech, GPU_REVISION, localPort };
