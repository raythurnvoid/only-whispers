const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { execFile, spawn } = require("child_process");
const { setTimeout: delay } = require("timers/promises");
const { promisify } = require("util");
const { downloadSpeechFile } = require("./speechModelDownload");
const { localPort } = require("./gpuSpeech");

// Optional cleanup on this PC: llama.cpp's llama-server (MIT) runs Qwen3.5-4B
// (Apache-2.0) on the GPU with Vulkan. Speed and quality tests:
// .claude/skills/measure-dictation-speed/FINDINGS.md.
const execFileAsync = promisify(execFile);
const BUILD = "b13146";
const MODEL_REVISION = "e87f176479d0855a907a41277aca2f8ee7a09523";
const ZIP = `llama-${BUILD}-bin-win-vulkan-x64.zip`;
const MODEL = "Qwen3.5-4B-Q4_K_M.gguf";
const MODEL_NAME = "Qwen3.5 4B";
const DOWNLOADS = [
  [
    ZIP,
    `https://github.com/ggml-org/llama.cpp/releases/download/${BUILD}/${ZIP}`,
    38788427,
    "58b409381586c749e74fca92e13223056a1723180e15600c27fc421a69b32257",
  ],
  [
    MODEL,
    `https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/${MODEL_REVISION}/${MODEL}`,
    2740937888,
    "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
  ],
];
const TOTAL_BYTES = DOWNLOADS.reduce((total, [, , bytes]) => total + bytes, 0);
// What llama-server needs from the zip (checked by starting it from only these
// files). The other tools are deleted. ggml-cpu-*.dll: one per CPU type.
const RUNTIME_FILES = [
  "ggml-base.dll",
  "ggml-vulkan.dll",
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
// The 4B needs about 2.9 GB of GPU memory (measured). Integrated GPUs were not
// tested, so only a dedicated GPU runs it.
const MIN_FREE_MIB = 3200;
const DEDICATED_GPU = /NVIDIA|Radeon(?:\(TM\))? (?:RX|Pro)|Arc(?:\(TM\))? [AB]\d/i;
const SIDECAR = "local-cleanup";
// The first request of a new build compiles Vulkan shaders (about 20 s once).
const FIRST_REQUEST_MS = 60000;
const REQUEST_MS = 15000;

// "  Vulkan0: NVIDIA GeForce RTX 4060 Laptop GPU (7956 MiB, 7179 MiB free)"
function pickDevice(listing) {
  const devices = [];
  for (const line of listing.split(/\r?\n/)) {
    const match = line.match(/^\s*(Vulkan\d+): (.+) \((\d+) MiB, (\d+) MiB free\)\s*$/);
    if (match) devices.push({ id: match[1], name: match[2], freeMiB: Number(match[4]) });
  }
  return devices.find((device) => DEDICATED_GPU.test(device.name)) ?? null;
}

class LocalCleanup {
  constructor(userData) {
    this.root = path.join(userData, "local-cleanup");
    this.directory = path.join(this.root, `${BUILD}-${MODEL_REVISION}`);
    this.executable = path.join(this.directory, "llama-server.exe");
    this.preference = path.join(this.root, "disabled");
    this.enabled = !fs.existsSync(this.preference);
    this.downloadedBytes = 0;
  }

  async isInstalled() {
    try {
      const [files, model] = await Promise.all([
        fs.promises.readdir(this.directory),
        fs.promises.stat(path.join(this.directory, MODEL)),
      ]);
      return (
        model.size === DOWNLOADS[1][2] &&
        RUNTIME_FILES.every((file) => files.includes(file)) &&
        files.some((file) => file.startsWith("ggml-cpu-"))
      );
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
      enabled: this.enabled && (state === "ready" || fs.existsSync(this.directory)),
      starting: !!this.starting,
      device: this.connection?.device,
      model: MODEL_NAME,
      runtimeError: !!this.runtimeError,
      // "gpu": no dedicated GPU; "memory": not enough free GPU memory.
      problem: this.runtimeError ? this.problem : undefined,
      error: this.installError,
      totalBytes: TOTAL_BYTES,
      downloadedBytes: state === "ready" ? TOTAL_BYTES : this.downloadedBytes,
    };
  }

  // Ready for a dictation now; a dictation never waits for a start.
  isReady() {
    return !!this.connection && this.enabled && !this.runtimeError;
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
    await this.starting;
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
    for (const entry of await fs.promises.readdir(staging, { withFileTypes: true })) {
      if (entry.name === MODEL || (entry.isFile() && KEEP(entry.name))) continue;
      await fs.promises.rm(path.join(staging, entry.name), { recursive: true, force: true });
    }
    await fs.promises.access(path.join(staging, "llama-server.exe"));
    await fs.promises.rm(this.directory, { recursive: true, force: true });
    await fs.promises.rename(staging, this.directory);
  }

  async setEnabled(enabled) {
    if (enabled) {
      if (!(await this.isInstalled())) throw new Error("Download local cleanup first.");
      await fs.promises.rm(this.preference, { force: true });
      if (this.runtimeError) await this.stop();
    } else {
      await fs.promises.mkdir(this.root, { recursive: true });
      await fs.promises.writeFile(this.preference, "");
    }
    this.enabled = enabled;
    this.runtimeError = false;
    if (enabled) this.warm();
    else await this.stop();
    return this.getStatus();
  }

  // Deletes the download (about 2.8 GB). A later download starts turned on.
  async remove() {
    if (this.installing) throw new Error("Wait for the download to finish.");
    await this.stop();
    await fs.promises.rm(this.root, { recursive: true, force: true });
    this.enabled = true;
    this.runtimeError = false;
    this.installError = undefined;
    this.downloadedBytes = 0;
    return this.getStatus();
  }

  warm() {
    if (this.shuttingDown || !this.enabled || this.runtimeError || this.controller) {
      return;
    }
    const controller = new AbortController();
    this.controller = controller;
    this.problem = undefined;
    this.starting = this.isInstalled()
      .then(async (installed) => {
        if (!installed || controller.signal.aborted) return;
        const connection = await this.start(controller.signal);
        if (!controller.signal.aborted) this.connection = connection;
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          this.problem = error.problem;
          this.runtimeError = true;
          controller.abort();
        }
      })
      .finally(() => {
        this.starting = null;
        if (!this.connection && !controller.signal.aborted) this.controller = null;
      });
  }

  async start(signal) {
    const env = { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP };
    const options = { cwd: this.directory, env, windowsHide: true, signal };
    const { stdout } = await execFileAsync(this.executable, ["--list-devices"], {
      ...options,
      timeout: 6000,
    });
    const device = pickDevice(stdout);
    if (!device) {
      throw Object.assign(new Error("No dedicated GPU is available."), { problem: "gpu" });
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
    const deadline = Date.now() + 60000;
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
        // The first request of a new build compiles shaders, so a dictation never pays for it.
        await this.complete(connection, "Hi", "ok", 1, FIRST_REQUEST_MS, signal);
        return connection;
      }
      await response?.body?.cancel();
      if (response?.status === 401) throw new Error("Local cleanup did not accept its key.");
      await delay(150, undefined, { signal });
    }
    throw new Error("Local cleanup took too long to start.");
  }

  async complete(connection, systemPrompt, userText, maxTokens, timeoutMs, signal) {
    const response = await fetch(connection.url + "/v1/chat/completions", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      headers: { Authorization: "Bearer " + connection.key, "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userText },
        ],
        temperature: 0,
        max_tokens: maxTokens,
        cache_prompt: true,
        chat_template_kwargs: { enable_thinking: false },
        stream: false,
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      // 400: this request does not fit (for example longer than the context).
      throw Object.assign(new Error(`Local cleanup failed (HTTP ${response.status}).`), {
        runnerFailure: response.status !== 400,
      });
    }
    const { choices } = await response.json();
    return choices?.[0];
  }

  // Fills the prompt cache with the cleanup prompt while the user speaks.
  prime(systemPrompt) {
    const connection = this.isReady() && this.connection;
    if (!connection || this.primedPrompt === systemPrompt) return;
    this.primedPrompt = systemPrompt;
    this.complete(connection, systemPrompt, "ok", 1, REQUEST_MS, this.controller.signal).catch(
      () => {
        this.primedPrompt = null;
      }
    );
  }

  async clean(systemPrompt, userText) {
    const connection = this.isReady() && this.connection;
    if (!connection) throw new Error("Local cleanup is not ready.");
    const words = userText.split(/\s+/).filter(Boolean).length;
    // The same budget as the tests; a cut answer throws, so it is never pasted.
    const maxTokens = Math.min(1500, Math.round(words * 2.2 + 64));
    let choice;
    try {
      choice = await this.complete(
        connection,
        systemPrompt,
        userText,
        maxTokens,
        REQUEST_MS,
        this.controller.signal
      );
    } catch (error) {
      // A runner that does not answer is not used again until it is restarted.
      if (error.runnerFailure !== false && this.connection === connection) {
        this.runtimeError = true;
        void this.stop();
      }
      throw error;
    }
    this.primedPrompt = systemPrompt;
    const text = choice?.message?.content?.trim();
    if (choice?.finish_reason !== "stop" || !text) {
      throw new Error("Local cleanup returned an incomplete answer.");
    }
    return text;
  }

  async stop() {
    this.connection = null;
    this.primedPrompt = null;
    this.controller?.abort();
    await this.starting;
    await this.closed;
    this.controller = null;
  }

  shutdown() {
    this.shuttingDown = true;
    return this.stop();
  }
}

module.exports = { LocalCleanup, pickDevice };
