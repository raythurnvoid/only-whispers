const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { createHash } = require("crypto");
const { createInterface } = require("readline");
const { pipeline } = require("stream/promises");
const { downloadSpeechFile } = require("./speechModelDownload");
const { nvidiaMemory } = require("./gpuMemory");

const BUILD = "b13581";
const ZIPS = [
  [
    "llama-b13581-bin-win-cuda-12.4-x64.zip",
    407687033,
    "575b27262f9548d58430a73e972ce47fae294393fdabe09958d06949439f9285",
  ],
  [
    "cudart-llama-bin-win-cuda-12.4-x64.zip",
    391443627,
    "8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6",
  ],
];
const CUDA = {
  "cublas64_12.dll": "e40202fe4223c1cd2d2dce7beec59e1ed61c7801bd827309183be9b50e358f4c",
  "cublasLt64_12.dll": "2a896460bef60ed57ef32b0875812f355a6984e671d638bb632f5e8c1d7a831f",
  "cudart64_12.dll": "d28e42265da7462162a54da6b7a99ea4fa2caf8139d862bb500db875d0b32dfc",
};
const LLAMA = {
  "ggml-base.dll": "9cb27eb0e2c54dfb74725be830d3041295792aceb91f9d86237491c24801bc07",
  "ggml-cpu-alderlake.dll": "e6a2d38d852ac50bc995a3fe4e300a8396ba32b0b6782b0c0dba183e3f01fc1e",
  "ggml-cuda.dll": "cd13225b535c6392bceda8b9380c51e7b684389eedd677873368eac3f7706c69",
  "ggml.dll": "e649e39991c3c3b557a48bfa091c478e7aec2c289f4c23e11d45ee0195d9c131",
  "libomp.dll": "1e4222f195d84e7355109d778e751dfe3c085e42c947f7fe3d7853181329dd40",
  "LICENSE-LLVM-OpenMP": "fdad1758a9e1f9d5a81e18879b3406772115edc92c24bfa36b70c654f325e8e4",
  "llama.dll": "c29b2972fa6de226e46eb403561696e1d63e9b5656345cb2e0a8b0731421dcae",
  "mtmd.dll": "230168cf7f085f004857a35ae1c06ee6aa85305d99810f4ac4b784da26bcdae5",
  "ggml-cpu-x64.dll": "ca41e33960c5ecbb64ebe48c1f2c74a15a32510b748df41748571922c84e6bea",
};

const RUNTIME = new Map([
  [ZIPS[0], LLAMA],
  [ZIPS[1], CUDA],
]);

// Both are English Clean. Kiita's verification head needs its own decoder.
const MODELS = {
  nano: {
    model: "cohere-transcribe-2.0-nano-clean-q8_0",
    repo: "ggml-org/cohere-transcribe-2.0-nano-GGUF",
    revision: "b136349f147af4160b079e667e00601eda37a4a8",
    files: [
      [
        "cohere-transcribe-2.0-nano-Q8_0.gguf",
        89564544,
        "f74c2d3aad7fd4d21a35d4f073c52f773174f23f08e45714310defbc5ca711b7",
      ],
      [
        "mmproj-cohere-transcribe-2.0-nano-Q8_0.gguf",
        383457888,
        "8d63b09ac86cea21f190e35a3e7dabd0a1357499590fa9c7984c6e72c51ef90c",
      ],
    ],
  },
  kiita: {
    model: "kiita-nano-v1.7.0-r2-strict-q5_k_m",
    repo: "cattworks/kiita-nano-gguf",
    revision: "3be067a8413ead612bc246ef5630f56d5fb7eeb8",
    files: [
      [
        "kiita-nano-v1.7.0-r2_edge-rec_ctc-Q5_K_M.gguf",
        367251072,
        "93f372f3d15b8f0d6cfe92d31220ed8bf672ac1ac8b5fb45dc9517616dcbd491",
      ],
    ],
  },
};

async function verified(file, checksum, signal) {
  try {
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk);
    return hash.digest("hex") === checksum;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

class CudaSpeech {
  constructor(userData) {
    this.directory = path.join(userData, "cuda-speech", BUILD);
    this.preference = path.join(userData, "cuda-speech", "selected");
    this.controller = new AbortController();
    try {
      this.selected = fs.readFileSync(this.preference, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.selected = "parakeet";
    }
  }

  async select(key) {
    await fs.promises.mkdir(path.dirname(this.preference), { recursive: true });
    await fs.promises.writeFile(this.preference + ".tmp", key);
    await fs.promises.rename(this.preference + ".tmp", this.preference);
    this.selected = key;
  }

  async status() {
    const files = await fs.promises.readdir(this.directory).catch(() => []);
    const runtime = ZIPS.filter((zip) =>
      Object.keys(RUNTIME.get(zip)).some((file) => !files.includes(file))
    );
    const models = {};
    for (const [key, { files: weights }] of Object.entries(MODELS)) {
      const pending = [...runtime, ...weights.filter(([file]) => !files.includes(file))];
      models[key] = pending.reduce((sum, [, size]) => sum + size, 0);
    }
    return {
      selected: this.selected,
      models,
      pending: this.pending,
      ready: this.ready === this.selected,
      starting: !!this.starting,
      problem: this.problem,
      failedChoice: this.failedChoice,
      progress: this.progress,
    };
  }

  async prepare(key, download) {
    const { signal } = this.controller;
    const dir = this.directory;
    const { files, repo, revision } = MODELS[key];
    await fs.promises.mkdir(dir, { recursive: true });
    const validRuntime = async (zip) => {
      for (const [file, sum] of Object.entries(RUNTIME.get(zip))) {
        if (!(await verified(path.join(dir, file), sum, signal))) return false;
      }
      return true;
    };
    const archives = [];
    for (const zip of ZIPS) {
      if (!(await validRuntime(zip))) archives.push(zip);
    }
    const missing = [];
    for (const item of files) {
      if (!(await verified(path.join(dir, item[0]), item[2], signal))) missing.push(item);
    }
    if (archives.length || missing.length) {
      if (!download) throw new Error("Repair the local speech installation in Settings.");
      const total = [...archives, ...missing].reduce((n, [, size]) => n + size, 0);
      let done = 0;
      const fetchFile = async (base, [name, size, sum]) => {
        const target = path.join(dir, name);
        if (!(await verified(target, sum, signal))) await fs.promises.rm(target, { force: true });
        await downloadSpeechFile(
          base + "/" + name,
          target,
          name,
          size,
          sum,
          (n) => {
            done += n;
            this.progress = Math.floor((100 * done) / total);
          },
          signal
        );
      };
      this.progress = 0;
      for (const zip of archives) {
        await fetchFile("https://github.com/ggml-org/llama.cpp/releases/download/" + BUILD, zip);
        const archive = path.join(dir, zip[0]);
        const { files: entries } = await require("unzipper").Open.file(archive);
        for (const entry of entries) {
          if (!Object.hasOwn(RUNTIME.get(zip), entry.path)) continue;
          const file = path.join(dir, entry.path);
          await pipeline(entry.stream(), fs.createWriteStream(file + ".tmp"), { signal });
          await fs.promises.rename(file + ".tmp", file);
        }
        if (!(await validRuntime(zip))) throw new Error("GPU speech runtime checksum failed.");
        await fs.promises.unlink(archive);
      }
      for (const item of missing)
        await fetchFile("https://huggingface.co/" + repo + "/resolve/" + revision, item);
      this.progress = undefined;
    }
  }

  async start(key) {
    const { signal } = this.controller;
    // Give the helper one visible GPU, so CUDA0 is the card we checked.
    const free = await nvidiaMemory(signal, "uuid");
    const device = [...free.keys()].find((id) => free.get(id) >= (key === "nano" ? 1152 : 896));
    if (!device) {
      this.problem = "memory";
      throw new Error("Not enough free NVIDIA memory for speech.");
    }
    const bin =
      process.versions.electron && require("electron").app.isPackaged
        ? path.join(process.resourcesPath, "bin")
        : path.resolve(__dirname, "../../resources/bin");
    const exe = path.join(this.directory, key + ".exe");
    for (const name of [key + ".exe", "msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"]) {
      await fs.promises.copyFile(
        path.join(bin, "cuda-speech", name),
        path.join(this.directory, name)
      );
    }
    signal.throwIfAborted();
    const child = spawn(
      exe,
      MODELS[key].files.map(([file]) => path.join(this.directory, file)),
      {
        cwd: this.directory,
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
      }
    );
    this.child = child;
    this.closed = new Promise((resolve) => child.once("close", resolve));
    this.lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    child.on("error", () => child.kill());
    child.stdin.on("error", () => child.kill());
    child.once("close", () => {
      if (this.child === child) {
        this.ready = false;
        this.failedChoice = key;
        this.problem = "runtime";
      }
    });
    if ((await this.read(600000)) !== "READY" || child.exitCode !== null)
      throw new Error("CUDA speech startup failed.");
    this.ready = key;
    this.problem = undefined;
  }

  async read(timeout) {
    const child = this.child;
    const timer = setTimeout(() => child.kill(), timeout);
    try {
      const { value } = await this.lines.next();
      if (value === undefined) throw new Error("CUDA speech stopped. Retry in Settings.");
      return value;
    } finally {
      clearTimeout(timer);
    }
  }

  async decode(pcm, terms) {
    const header = Buffer.alloc(8);
    header.writeUInt32LE(pcm.length / 4);
    header.writeUInt32LE(terms.length, 4);
    this.child.stdin.write(Buffer.concat([header, terms, pcm]));
    const line = await this.read(60000);
    if (!/^OUT (?:[0-9a-fA-F]{2})*$/.test(line)) throw new Error("Invalid GPU speech response.");
    return Buffer.from(line.slice(4), "hex").toString("utf8").trim();
  }

  async stop() {
    this.ready = false;
    this.child?.kill();
    this.child = null;
    await this.closed;
  }
}

module.exports = { CudaSpeech, MODELS };
