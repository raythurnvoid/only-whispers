const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const util = require("node:util");
const Module = require("node:module");
const AdmZip = require("adm-zip");

const MODEL = "gemma-4-E2B-it-Q4_K_M.gguf";
const REVISION = "0314792d7f1f7e229411f620751375812bb9faf2";
const OLD_MODEL = "Qwen3.5-4B-IQ4_XS.gguf";
const OLD_REVISION = "e87f176479d0855a907a41277aca2f8ee7a09523";
const NVIDIA = "  CUDA0: NVIDIA GeForce RTX 4060 Laptop GPU (8187 MiB, 7179 MiB free)";

// The runner's child processes, downloads and port are fakes: no process
// starts and nothing goes over the network.
let userDataDir;
let deviceListing = "";
// What nvidia-smi prints for the driver; null: nvidia-smi is missing (no NVIDIA driver).
let driverVersion = "621.24";
let freeMiB;
let downloads = [];
let downloadOverride;
let spawned = [];
// The fake runner also ends when it is stopped, as the real one does.
let closeOnStop = false;
const sourcePath = require.resolve("../../src/helpers/localCleanup");
const speechPath = require.resolve("../../src/helpers/gpuSpeech");
const memoryPath = require.resolve("../../src/helpers/gpuMemory");
const pidFilePath = require.resolve("../../src/helpers/sidecarPidFile");
const execFile = () => {
  throw new Error("only the promisified form is used");
};
execFile[util.promisify.custom] = async (file, args) => {
  if (file.endsWith("nvidia-smi.exe")) {
    if (driverVersion instanceof Error) throw driverVersion;
    if (driverVersion === null) throw Object.assign(new Error("not found"), { code: "ENOENT" });
    if (args[0] === "--query-gpu=name,memory.free") {
      return { stdout: `NVIDIA GeForce RTX 4060 Laptop GPU, ${freeMiB}\r\n` };
    }
    if (args[0] === "--query-gpu=utilization.gpu,memory.free") {
      return { stdout: "97 %, 213 MiB\r\n" };
    }
    assert.deepEqual(args, ["--query-gpu=driver_version", "--format=csv,noheader"]);
    return { stdout: `${driverVersion}\r\n`, stderr: "" };
  }
  if (file.endsWith("typeperf.exe")) {
    assert.equal(args[0], "\\GPU Process Memory(pid_4242_*)\\Dedicated Usage");
    return {
      stdout: `"(PDH-CSV 4.0)","\\\\PC\\GPU Process Memory(pid_4242_luid_0_phys_0)\\Dedicated Usage"\r\n"12/23/2026 10:27:08.699","95420416.000000"\r\n`,
    };
  }
  if (args[0] === "doctor") {
    const device = {
      name: "Vulkan0",
      description:
        driverVersion === null ? "AMD Radeon RX 7600" : "NVIDIA GeForce RTX 4060 Laptop GPU",
      memory_free: 8192 * 1048576,
      type: "gpu",
    };
    return { stdout: JSON.stringify({ devices: [device] }) };
  }
  assert.deepEqual(args, ["--list-devices"]);
  if (deviceListing instanceof Error) throw deviceListing;
  return { stdout: deviceListing, stderr: "" };
};
const spawn = (file, args, options) => {
  const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null });
  if (args[0] === "serve" || closeOnStop)
    options.signal.addEventListener("abort", () => child.emit("close"));
  spawned.push({ file, args, options, child });
  return child;
};
const load = Module._load;
let LocalCleanup;
let GpuSpeech;
let pickDevice;
test.before(() => {
  Module._load = function (name, parent, isMain) {
    if (name === "child_process" && [speechPath, memoryPath].includes(parent?.filename)) {
      return { execFile, spawn };
    }
    if (parent?.filename === sourcePath) {
      if (name === "child_process") return { execFile, spawn };
      if (name === "./gpuSpeech") return { localPort: async () => 41234 };
      if (name === "./speechModelDownload") {
        return {
          downloadSpeechFile: async (url, target, file, size, checksum, onBytes, signal) => {
            downloads.push({ url, target, file, size, checksum });
            if (downloadOverride) return downloadOverride(target, onBytes, signal);
            fs.writeFileSync(target, file.endsWith(".zip") ? fakeZip() : "model");
            onBytes(size);
          },
        };
      }
    }
    if (name === "electron" && parent?.filename === pidFilePath) {
      return { app: { getPath: () => userDataDir } };
    }
    return load.call(this, name, parent, isMain);
  };
  ({ LocalCleanup, pickDevice } = require(sourcePath));
  ({ GpuSpeech } = require(speechPath));
});
test.after(() => {
  Module._load = load;
});

function fakeZip() {
  const zip = new AdmZip();
  for (const file of [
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
    "ggml-cpu-haswell.dll",
    "LICENSE-curl",
    "llama-cli.exe",
    "rpc-server.exe",
  ]) {
    zip.addFile(file, Buffer.from(file));
  }
  return zip.toBuffer();
}

function setup(t) {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "only-whispers-local-cleanup-"));
  const dir = userDataDir;
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  downloads = [];
  downloadOverride = null;
  spawned = [];
  closeOnStop = false;
  deviceListing = `Available devices:\n${NVIDIA}\n`;
  driverVersion = "621.24";
  freeMiB = 7179;
  return dir;
}

// llama-server's answers, as start() reads them. `openRoute` is the status the
// server gives a request without the key.
// `clean` answers the cleanups instead.
function mockServer(t, { openRoute = 401, cleanStatus = 200, clean, broken } = {}) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const auth = init.headers?.Authorization;
    requests.push({ url, auth, body: init.body });
    const env = spawned.at(-1)?.options.env;
    const key = env?.LLAMA_API_KEY ?? env?.NEMO_SPEECH_HTTP_API_KEY;
    if (url.endsWith("/v1/models")) {
      if (auth !== `Bearer ${key}`) return new Response("", { status: openRoute });
      if (env?.NEMO_SPEECH_HTTP_API_KEY) {
        return Response.json({ data: [{ capability: "transcription", device: "vulkan:0" }] });
      }
      const { args } = spawned.at(-1);
      const id = args[args.indexOf(args.includes("--alias") ? "--alias" : "-m") + 1];
      if (id === broken || (broken === "ngram-cache" && args.includes(broken))) {
        spawned.at(-1).child.emit("close", 1);
        return new Response("", { status: 500 });
      }
      return Response.json({ data: [{ id }] });
    }
    if (auth !== `Bearer ${key}`) return new Response("", { status: 401 });
    if (clean && !init.body.includes('"Hi"')) return clean(init);
    // The start's "Hi" request always works; the cleanups answer cleanStatus.
    if (cleanStatus !== 200 && !init.body.includes('"Hi"')) {
      return new Response("", { status: cleanStatus });
    }
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] });
  });
  return requests;
}

async function until(done) {
  for (let i = 0; !done(); i++) {
    assert.ok(i < 1000, String(done));
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

test("pickDevice takes the CUDA GPU with the most free memory", () => {
  const memory = new Map([
    ["NVIDIA RTX A4000", 4000],
    ["NVIDIA GeForce RTX 4060 Laptop GPU", 5000],
  ]);
  assert.equal(
    pickDevice(`${NVIDIA}\n  CUDA1: NVIDIA RTX A4000 (16376 MiB, 16000 MiB free)\n`, memory).id,
    "CUDA0",
    "the driver's free memory decides which GPU to use"
  );
  assert.deepEqual(pickDevice(`Available devices:\r\n${NVIDIA}\r\n`, memory), {
    id: "CUDA0",
    name: "NVIDIA GeForce RTX 4060 Laptop GPU",
    freeMiB: 5000,
  });
  assert.equal(pickDevice("Available devices:\n", memory), null);
  assert.equal(
    pickDevice("  Vulkan0: AMD Radeon RX 7600 (8176 MiB, 7900 MiB free)", memory),
    null,
    "only CUDA GPUs run it"
  );
});

test("a PC without a CUDA GPU, or without free memory, reports why", async (t) => {
  const dir = setup(t);
  mockServer(t);
  for (const [listing, problem] of [
    ["Available devices:\n", "gpu"],
    [NVIDIA, "memory"],
  ]) {
    deviceListing = listing;
    freeMiB = 2047;
    const runner = new LocalCleanup(dir);
    t.mock.method(runner, "isInstalled", async () => true);
    await runner.install({ automatic: true });
    await runner.starting;
    const status = await runner.getStatus();
    assert.equal(status.problem, problem, "real free memory counts, even when CUDA says 7179");
    assert.equal(status.runtimeError, true, listing);
    assert.equal(minutesToRetry(runner), problem === "memory" ? 5 : 1);
    assert.equal(status.retrying, true);
    assert.equal(runner.isReady(), false);
    assert.equal(spawned.length, 0, "the server never starts");
    await runner.shutdown();
  }
});

function withSpeech(t) {
  const dir = setup(t);
  const onChange = t.mock.fn();
  const gpu = new GpuSpeech(dir, undefined, onChange);
  const runner = new LocalCleanup(dir, undefined, gpu);
  t.mock.method(gpu, "isInstalled", async () => true);
  t.mock.method(gpu, "start", async () => ({ device: "v3" }));
  t.mock.method(gpu.english, "isInstalled", async () => true);
  t.mock.method(runner, "isInstalled", async () => true);
  mockServer(t);
  t.after(() => gpu.english.shutdown());
  return { gpu, runner, onChange };
}

test("v3 can dictate while v2 waits for the Qwen download and start", async (t) => {
  const { gpu, runner } = withSpeech(t);
  const download = Promise.withResolvers();
  const started = Promise.withResolvers();
  const ready = Promise.withResolvers();
  runner.isInstalled.mock.mockImplementationOnce(async () => false);
  t.mock.method(runner, "installFiles", () => download.promise);
  t.mock.method(runner, "start", () => {
    started.resolve();
    return ready.promise;
  });
  const pending = runner.install();
  gpu.warm();
  await gpu.starting;
  assert.equal(gpu.connection?.device, "v3", "v3 does not wait for cleanup");
  assert.equal(gpu.english.isInstalled.mock.callCount(), 0, "v2 waits during the Qwen download");
  download.resolve();
  await started.promise;
  gpu.english.warm();
  assert.equal(gpu.english.isInstalled.mock.callCount(), 0, "v2 waits through Qwen startup");
  ready.resolve({ device: "Qwen" });
  await pending;
  await runner.starting;
  await gpu.english.starting;
  assert.ok(gpu.english.connection, "v2 joins after Qwen is ready");
});

test("v2 can start when Qwen is unsupported, not installed or failed outside memory", async (t) => {
  for (const reason of ["driver", "gpu", "never downloaded", "removed", "failed"]) {
    const { gpu, runner } = withSpeech(t);
    if (reason === "driver") driverVersion = "537.58";
    if (reason === "gpu") driverVersion = null;
    if (reason === "never downloaded")
      runner.isInstalled.mock.mockImplementation(async () => false);
    if (reason === "removed") runner.removed = true;
    if (reason === "failed") deviceListing = new Error("failed");
    await runner.install({ automatic: true });
    await runner.starting;
    gpu.warm();
    await gpu.starting;
    await gpu.english.starting;
    assert.ok(gpu.english.connection, "unused Qwen allows v2 for " + reason);
    await runner.shutdown();
    await gpu.english.shutdown();
  }
});

test("v2 checks its margin again after Qwen is removed", async (t) => {
  const { gpu, runner } = withSpeech(t);
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  freeMiB = 1535;
  gpu.warm();
  await gpu.starting;
  await runner.install({ automatic: true });
  await runner.starting;
  await gpu.english.starting;
  assert.equal(gpu.english.isInstalled.mock.callCount(), 0, "a memory failure keeps v2 paused");
  await runner.remove();
  await gpu.english.starting;
  assert.equal(spawned.length, 0, "1535 MiB is below the v2 margin");
  freeMiB = 1536;
  const { LocalSpeechModel } = require("../../src/helpers/localModel");
  const model = new LocalSpeechModel(userDataDir);
  model.gpu = gpu;
  t.mock.method(model, "run", async () => ({ text: "ok" }));
  await model.transcribe("clip.wav");
  assert.equal(gpu.english.starting, null, "do not check memory on every clip");
  t.mock.timers.tick(60000);
  await model.transcribe("clip.wav");
  assert.ok(gpu.english.starting, "recheck v2 memory after a later recording");
  await gpu.english.starting;
  assert.ok(gpu.english.connection, "1536 MiB is enough for v2");
});

test("Gemma keeps a running v2 when 2048 MiB is free", async (t) => {
  const { gpu, runner } = withSpeech(t);
  runner.removed = true;
  await runner.install({ automatic: true });
  gpu.warm();
  await gpu.starting;
  await gpu.english.starting;
  const original = gpu.english.connection;
  assert.ok(original);
  runner.removed = false;
  freeMiB = 2048;
  await runner.install();
  await runner.starting;
  assert.equal(gpu.english.connection, original, "2048 MiB leaves v2 running");
  assert.ok(runner.isReady(), "Gemma starts at 2048 MiB");
});

for (const v2Fits of [true, false]) {
  test("Gemma's retry releases v2, which returns only if it fits: " + v2Fits, async (t) => {
    const { gpu, runner, onChange } = withSpeech(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    deviceListing = new Error("device check failed");
    await runner.install({ automatic: true });
    await runner.starting;
    gpu.warm();
    await gpu.starting;
    await gpu.english.starting;
    assert.ok(gpu.english.connection);
    deviceListing = NVIDIA;
    freeMiB = 2047;
    const changes = onChange.mock.callCount();
    const stopEnglish = gpu.english.stop.bind(gpu.english);
    const stop = t.mock.method(gpu.english, "stop", async () => {
      await stopEnglish();
      freeMiB = 3700;
    });
    const start = runner.start.bind(runner);
    t.mock.method(runner, "start", async (signal) => {
      const connection = await start(signal);
      freeMiB = v2Fits ? 1600 : 1100;
      return connection;
    });
    const install = t.mock.method(runner, "install");
    t.mock.timers.tick(60000);
    await install.mock.calls[0].result;
    await runner.starting;
    assert.equal(stop.mock.callCount(), 1, "v2 is released below 2048 MiB");
    assert.ok(onChange.mock.callCount() > changes, "stopping v2 restarts Sherpa preload");
    assert.ok(runner.isReady(), "Gemma rechecks free memory after releasing v2");
    await gpu.english.starting;
    assert.equal(!!gpu.english.connection, v2Fits, "v2 returns only if it still fits");
  });
}

test("a failed device check retries after one minute and starts the installed runner", async (t) => {
  const warn = t.mock.fn();
  const runner = new LocalCleanup(setup(t), { info() {}, warn });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(runner, "isInstalled", async () => true);
  const install = t.mock.method(runner, "install");
  mockServer(t);
  deviceListing = Object.assign(new Error("Command failed: llama-server --list-devices"), {
    code: 1,
    killed: false,
  });
  await runner.install({ automatic: true });
  await runner.starting;
  assert.equal(runner.isReady(), false);
  const failure = warn.mock.calls.find(
    (call) => call.arguments[0] === "Local cleanup could not start"
  );
  assert.equal(failure.arguments[1].code, 1);
  assert.equal(failure.arguments[1].killed, false);
  deviceListing = NVIDIA;
  t.mock.timers.tick(59999);
  assert.equal(install.mock.callCount(), 1);
  t.mock.timers.tick(1);
  await install.mock.calls.at(-1).result;
  await runner.starting;
  assert.equal(runner.isReady(), true, "the runner recovers without a click after one minute");
  assert.equal(downloads.length, 0);
  assert.equal(spawned.length, 1);
  assert.ok(!runner.retryAt);
});

test("a start that keeps failing is tried every 15 minutes, with one line in Logs", async (t) => {
  const warn = t.mock.fn();
  const runner = new LocalCleanup(setup(t), { info() {}, warn });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(runner, "isInstalled", async () => true);
  const install = t.mock.method(runner, "install");
  const start = t.mock.method(runner, "start", async () => {
    throw new Error("Local cleanup stopped.");
  });
  const check = t.mock.method(runner, "checkRuntime", async () => false);
  await runner.install({ automatic: true });
  await runner.starting;
  for (const [index, minutes] of [1, 5, 15, 15, 15, 15].entries()) {
    t.mock.timers.tick(minutes * 60000 - 1);
    assert.equal(install.mock.callCount(), index + 1);
    t.mock.timers.tick(1);
    assert.equal(install.mock.callCount(), index + 2, "no last try");
    await install.mock.calls.at(-1).result;
    await runner.starting;
    assert.equal(start.mock.callCount(), index + 2);
  }
  assert.equal((await runner.getStatus()).retrying, true);
  const lines = () =>
    warn.mock.calls.filter(({ arguments: [m] }) => m.includes("could not start")).length;
  assert.equal(lines(), 1, "one line in Logs");
  assert.equal(check.mock.callCount(), 3, "the 1.4 GB check does not repeat forever");
  start.mock.mockImplementation(async () => {
    throw new Error("Local cleanup took too long to start.");
  });
  t.mock.timers.tick(15 * 60000);
  await install.mock.calls.at(-1).result;
  await runner.starting;
  assert.equal(lines(), 2, "a new failure gets its own line");
  await runner.shutdown();
});

test("Remove and shutdown cancel a pending runner retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const action of ["remove", "shutdown"]) {
    const runner = new LocalCleanup(setup(t));
    t.mock.method(runner, "isInstalled", async () => true);
    const install = t.mock.method(runner, "install");
    deviceListing = new Error("Device check failed");
    await runner.install({ automatic: true });
    await runner.starting;
    assert.equal(minutesToRetry(runner), 1);
    t.mock.timers.tick(30000);
    await runner[action]();
    await runner.starting;
    t.mock.timers.tick(30000);
    assert.equal(install.mock.callCount(), 1, action);
    await runner.shutdown();
  }
});

test("downloads are checked and staged in .partial before they are used", async (t) => {
  const dir = setup(t);
  const runner = new LocalCleanup(dir);
  t.mock.method(runner, "isInstalled", async () => false);
  await runner.installFiles(new AbortController().signal);

  assert.deepEqual(
    downloads.map(({ file, size, checksum }) => [file, size, checksum]),
    [
      [
        "llama-b13146-bin-win-cuda-12.4-x64.zip",
        377601578,
        "e37933603b409a1e0d92e13ae335a8e06986300c72e930d7571174141dff4ca0",
      ],
      [
        "cudart-llama-bin-win-cuda-12.4-x64.zip",
        391443627,
        "8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6",
      ],
      [MODEL, 3106738272, "740185b21d22ceb83a11c3aa62ad5842ef32c70f6096d756bbee85a1e4ec34b8"],
    ]
  );
  assert.equal(
    downloads.at(-1).url,
    `https://huggingface.co/unsloth/gemma-4-E2B-it-GGUF/resolve/${REVISION}/${MODEL}`
  );
  assert.deepEqual(
    downloads.map(({ target }) => path.dirname(target)),
    [`${runner.directory}.partial`, `${runner.directory}.partial`, runner.directory],
    "the model goes straight into the folder, where speech may already use the other files"
  );
  assert.equal(fs.existsSync(`${runner.directory}.partial`), false);
  const files = fs.readdirSync(runner.directory).sort();
  assert.ok(files.includes("llama-server.exe") && files.includes(MODEL));
  assert.ok(files.includes("ggml-cpu-haswell.dll") && files.includes("LICENSE-curl"));
  for (const removed of [
    "llama-cli.exe",
    "rpc-server.exe",
    "llama-b13146-bin-win-cuda-12.4-x64.zip",
    "cudart-llama-bin-win-cuda-12.4-x64.zip",
  ]) {
    assert.ok(!files.includes(removed), `${removed} is deleted`);
  }
});

test("a PC without an NVIDIA GPU, or with an old driver, never downloads", async (t) => {
  const dir = setup(t);
  for (const [driver, unsupported] of [
    [null, "gpu"],
    ["537.58", "driver"],
  ]) {
    driverVersion = driver;
    const runner = new LocalCleanup(dir);
    const status = await runner.getStatus();
    assert.equal(status.unsupported, unsupported, String(driver));
    await runner.install({ automatic: true });
    await assert.rejects(runner.install(), /NVIDIA GPU with driver 551.61/);
    assert.equal(downloads.length, 0, "nothing is downloaded");
  }
  driverVersion = "551.61";
  assert.equal((await new LocalCleanup(dir).getStatus()).unsupported, undefined);
});

test("a failed download is never used", async (t) => {
  const dir = setup(t);
  const runner = new LocalCleanup(dir);
  downloadOverride = () => {
    throw new Error("checksum mismatch");
  };
  await runner.install();
  assert.equal(fs.existsSync(runner.directory), false);
  const status = await runner.getStatus();
  assert.equal(status.state, "error");
  assert.equal(status.error, "checksum mismatch");
  assert.equal(spawned.length, 0);
  assert.ok(!runner.retryAt);
  assert.equal(runner.retryTimer, undefined);
});

test("the runner is ready only when a request without its key gets 401", async (t) => {
  const dir = setup(t);
  closeOnStop = true;
  const accepted = new LocalCleanup(dir);
  t.mock.method(accepted, "isInstalled", async () => true);
  mockServer(t, { openRoute: 200 });
  await accepted.install({ automatic: true });
  await accepted.starting;
  assert.equal(accepted.isReady(), false, "a server that answers without the key is not ours");
  assert.equal((await accepted.getStatus()).runtimeError, true);

  globalThis.fetch.mock.restore();
  const runner = new LocalCleanup(dir);
  t.mock.method(runner, "isInstalled", async () => true);
  const requests = mockServer(t);
  await runner.install({ automatic: true });
  await runner.starting;
  assert.equal(runner.isReady(), true);
  const { args, options } = spawned.at(-1);
  assert.deepEqual(args.slice(0, 2), ["-m", MODEL]);
  const key = options.env.LLAMA_API_KEY;
  assert.match(key, /^[0-9a-f-]{36}$/);
  assert.ok(!args.join(" ").includes(key), "the key is not on the command line");
  assert.equal(options.env.APPDATA, process.env.APPDATA, "CUDA keeps compiled code in APPDATA");
  assert.deepEqual(args.slice(args.indexOf("--host"), args.indexOf("--host") + 2), [
    "--host",
    "127.0.0.1",
  ]);
  assert.ok(requests.some((request) => request.url.endsWith("/v1/models") && !request.auth));
  assert.equal((await runner.getStatus()).device, "NVIDIA GeForce RTX 4060 Laptop GPU");
  const timeouts = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms) => (timeouts.push(ms), timeout(ms)));
  assert.equal(await runner.clean("Clean up.", "send the report"), "ok");
  assert.equal(JSON.parse(requests.at(-1).body).max_tokens, 71);
  // Chinese has no spaces: 6 words here, not 1.
  await runner.clean("Clean up.", "请把报告发给我们");
  assert.equal(JSON.parse(requests.at(-1).body).max_tokens, 77, "Chinese words are counted");
  // The field context is not part of the answer, so only the transcript counts.
  await runner.clean(
    "Clean up.",
    "<field_context>the text around the cursor in the field</field_context>\nsend the report",
    { budgetText: "send the report" }
  );
  assert.equal(JSON.parse(requests.at(-1).body).max_tokens, 71, "the field text is not counted");
  // Example turns go between the system prompt and the request.
  const examples = [
    { role: "user", content: "an example request" },
    { role: "assistant", content: "an example answer" },
  ];
  await runner.clean("Clean up.", "send the report", { examples });
  assert.deepEqual(JSON.parse(requests.at(-1).body).messages, [
    { role: "system", content: "Clean up." },
    ...examples,
    { role: "user", content: "send the report" },
  ]);
  assert.equal(JSON.parse(requests.at(-1).body).response_format, undefined);
  // The early load sends the same start. Also when the cache still holds it: Windows can
  // move an idle runner off the card, and this request brings it back.
  const sent = requests.length;
  runner.prime("Clean up.", examples);
  assert.equal(requests.length, sent + 1, "each recording wakes the runner");
  runner.prime("Clean up with field text.", examples);
  assert.equal(requests.length, sent + 2);
  assert.deepEqual(JSON.parse(requests.at(-1).body).messages, [
    { role: "system", content: "Clean up with field text." },
    ...examples,
    { role: "user", content: "ok" },
  ]);
  // A JSON request asks for the position first, then the text.
  await runner.clean("Clean up.", "send the report", { json: true });
  const format = JSON.parse(requests.at(-1).body).response_format;
  assert.equal(format.type, "json_schema");
  assert.deepEqual(Object.keys(format.json_schema.schema.properties), ["position", "text"]);
  // A long answer gets more time: 30 ms per token on top of 15 s.
  assert.deepEqual(timeouts, [
    15000 + 71 * 30,
    15000 + 77 * 30,
    15000 + 71 * 30,
    15000 + 71 * 30,
    15000,
    15000,
    15000 + 71 * 30,
  ]);

  const restart = new LocalCleanup(dir);
  t.mock.method(restart, "isInstalled", async () => true);
  // A fresh key for every start.
  await restart.install({ automatic: true });
  await restart.starting;
  assert.notEqual(spawned.at(-1).options.env.LLAMA_API_KEY, key);
});

test("a failed request stops the runner until its retry; a request too big for it does not", async (t) => {
  const dir = setup(t);
  closeOnStop = true;
  for (const [cleanStatus, stops] of [
    [500, true],
    [400, false],
  ]) {
    const runner = new LocalCleanup(dir);
    t.mock.method(runner, "isInstalled", async () => true);
    mockServer(t, { cleanStatus });
    await runner.install({ automatic: true });
    await runner.starting;
    assert.equal(runner.isReady(), true);
    await assert.rejects(runner.clean("Clean up.", "send the report"), /HTTP/);
    assert.equal(runner.isReady(), !stops, `HTTP ${cleanStatus}`);
    const status = await runner.getStatus();
    assert.equal(status.runtimeError, stops);
    assert.equal(status.retrying, stops, "it comes back by itself");
    if (stops) {
      await runner.install({ automatic: true });
      await runner.starting;
      assert.equal(spawned.at(-1).args.includes("--spec-type"), false, "plain after HTTP 500");
    } else {
      assert.ok(runner.connection.ngram, "a request too large keeps the cache");
    }
    await runner.shutdown();
    globalThis.fetch.mock.restore();
  }
});

test("startup keeps Q4_K_M until IQ4_XS is installed at the same revision", async (t) => {
  const runner = new LocalCleanup(setup(t));
  const old = path.join(runner.root, `b13146-${OLD_REVISION}`, "Qwen3.5-4B-Q4_K_M.gguf");
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, "old model");
  downloadOverride = () => {
    throw new Error("checksum mismatch");
  };
  assert.equal((await runner.install({ automatic: true })).state, "error");
  assert.ok(fs.existsSync(old), "a failed download keeps the old model");

  downloadOverride = null;
  realModelSize(t, runner);
  const clear = runner.removeOldVersions.bind(runner);
  let oldPresent;
  t.mock.method(runner, "removeOldVersions", async () => {
    oldPresent = fs.existsSync(old);
    await clear();
  });
  t.mock.method(runner, "start", async () => ({ device: "Test GPU" }));
  const status = await runner.install({ automatic: true });
  assert.equal(oldPresent, true, "keep Q4_K_M until the new install is in place");
  assert.equal(status.state, "ready");
  assert.equal(status.totalBytes, 3875783477);
  assert.equal(fs.existsSync(old), false);
  assert.ok(fs.existsSync(path.join(runner.directory, MODEL)));
});

test("startup resumes the existing partial zip and clears older versions", async (t) => {
  const dir = setup(t);
  const runner = new LocalCleanup(dir);
  // The user clicked Download before the restart.
  fs.mkdirSync(path.dirname(runner.requested), { recursive: true });
  fs.writeFileSync(runner.requested, "");
  const staging = runner.directory + ".partial";
  const old = path.join(runner.root, "b12000-old.partial");
  const oldInstalled = path.join(runner.root, "b12000-old");
  fs.mkdirSync(staging, { recursive: true });
  fs.mkdirSync(old);
  fs.mkdirSync(oldInstalled);
  const file = path.join(staging, "llama-b13146-bin-win-cuda-12.4-x64.zip");
  const zip = fakeZip();
  fs.writeFileSync(file + ".download", zip.subarray(0, 80));
  const { downloadSpeechFile } = require("../../src/helpers/speechModelDownload");
  const checksum = require("node:crypto").createHash("sha256").update(zip).digest("hex");
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(zip.subarray(80), { status: 206 })
  );
  downloadOverride = async (target, onBytes, signal) => {
    downloadOverride = null;
    assert.equal(target, file);
    await downloadSpeechFile(
      "https://example.test/zip",
      target,
      file,
      zip.length,
      checksum,
      onBytes,
      signal
    );
  };
  t.mock.method(runner, "isInstalled", async () => fs.existsSync(runner.directory));
  t.mock.method(runner, "start", async () => ({ device: "Test GPU" }));
  await runner.install({ automatic: true });
  await runner.starting;
  assert.equal(fetch.mock.calls[0].arguments[1].headers.Range, "bytes=80-");
  assert.equal(runner.isReady(), true);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(oldInstalled), false);
  fs.mkdirSync(oldInstalled);
  await runner.install({ automatic: true });
  assert.equal(fs.existsSync(oldInstalled), false, "startup retries old folder removal");
  assert.equal(downloads.length, 3, "no download when installed");
});

test("a locked old folder does not block the new runner", async (t) => {
  const runner = new LocalCleanup(setup(t));
  t.mock.method(runner, "isInstalled", async () => fs.existsSync(runner.directory));
  t.mock.method(runner, "start", async () => ({ device: "Test GPU" }));
  t.mock.method(runner, "removeOldVersions", async () => {
    throw new Error("locked");
  });
  await runner.install();
  await runner.starting;
  assert.equal(runner.isReady(), true);
});

// Whether the setup window asks a user who is not signed in for Cleanup.
async function asksForCleanup(runner, chatgpt = {}) {
  const { setupNeeds } = await import("../../src/hooks/useSetupNeeds.ts");
  const facts = {
    setup: { mistralKey: "none", dictating: false },
    speech: { state: "ready" },
    cleanup: await runner.getStatus(),
    chatgpt: { signedIn: false, ...chatgpt },
  };
  return setupNeeds(facts, { speech: false, cleanup: false }).cleanup;
}

test("Qwen downloads only after a click on Download, and a restart goes on with it", async (t) => {
  const dir = setup(t);
  const fresh = new LocalCleanup(dir);
  await fresh.installRuntime();
  downloads = [];
  await fresh.install({ automatic: true });
  assert.equal(downloads.length, 0, "the CUDA files of Kiita are not a click");
  assert.equal((await fresh.getStatus()).retrying, false);
  assert.equal(await asksForCleanup(fresh), true);

  const started = Promise.withResolvers();
  downloadOverride = (target, onBytes, signal) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
      started.resolve();
    });
  const click = fresh.install();
  await started.promise;
  assert.equal(await asksForCleanup(fresh), false, "it downloads");
  await fresh.shutdown();
  await click;

  const next = new LocalCleanup(dir);
  assert.equal(await asksForCleanup(next), false, "the window does not open before it goes on");
  downloads = [];
  downloadOverride = null;
  await next.install({ automatic: true });
  assert.deepEqual(
    downloads.map(({ file }) => file),
    [MODEL]
  );
});

test("a download that an older version started by itself goes on", async (t) => {
  const runner = new LocalCleanup(setup(t));
  fs.mkdirSync(runner.directory, { recursive: true });
  fs.writeFileSync(path.join(runner.directory, MODEL + ".download"), "part");
  await runner.install({ automatic: true });
  assert.equal(downloads.at(-1)?.file, MODEL);
});

test("after Remove the setup window stays closed until OpenAI ends a login", async (t) => {
  const dir = setup(t);
  const runner = new LocalCleanup(dir);
  realModelSize(t, runner);
  t.mock.method(runner, "start", async () => ({ device: "Test GPU" }));
  await runner.install();
  assert.equal(await asksForCleanup(runner), false);
  await runner.remove();
  for (const current of [runner, new LocalCleanup(dir)]) {
    await current.install({ automatic: true });
    assert.equal(await asksForCleanup(current), false, "the user wants no cleanup");
    assert.equal(await asksForCleanup(current, { signedOut: true }), false);
    assert.equal(await asksForCleanup(current, { expired: true }), true);
  }
});

test("the setup window stays closed while Remove runs", async (t) => {
  const runner = new LocalCleanup(setup(t));
  downloadOverride = async () => {
    throw new TypeError("terminated");
  };
  await runner.install();
  assert.equal(await asksForCleanup(runner), false, "the download starts again by itself");
  const stopped = Promise.withResolvers();
  t.mock.method(runner, "stop", () => stopped.promise);
  const removing = runner.remove();
  assert.equal(await asksForCleanup(runner), false);
  stopped.resolve();
  await removing;
  assert.equal(await asksForCleanup(runner), false);
});

test("a new CUDA version for speech removes the old one, but never an old Qwen", async (t) => {
  const runner = new LocalCleanup(setup(t));
  const old = path.join(runner.root, "b12000-old");
  fs.mkdirSync(old, { recursive: true });
  await runner.installRuntime();
  assert.equal(fs.existsSync(old), false);

  fs.rmSync(runner.directory, { recursive: true });
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(old, "old.gguf"), "");
  await runner.installRuntime();
  assert.equal(fs.existsSync(old), true, "it works until the new Qwen is there");
});

test("Remove prevents automatic downloads after restart until Download", async (t) => {
  const dir = setup(t);
  const runner = new LocalCleanup(dir);
  fs.mkdirSync(runner.directory, { recursive: true });
  assert.equal((await runner.getStatus()).removed, false, "the download did not start yet");
  assert.equal((await runner.remove()).removed, true);
  assert.equal(fs.existsSync(runner.directory), false);
  const reopened = new LocalCleanup(dir);
  assert.equal((await reopened.getStatus()).removed, true);
  await reopened.install({ automatic: true });
  assert.equal(downloads.length, 0, "Remove must prevent automatic downloads");
  await reopened.install();
  assert.equal(downloads.length, 3);
  assert.equal(fs.existsSync(reopened.preference), false);
  assert.equal((await reopened.getStatus()).removed, false);
});

// The fake model has the right size without writing gigabytes in the test.
function realRuntimeHashes(t) {
  const { RUNTIME_HASHES } = require(sourcePath);
  const hashes = { ...RUNTIME_HASHES };
  t.after(() => Object.assign(RUNTIME_HASHES, hashes));
  for (const file in hashes) RUNTIME_HASHES[file] = createHash("sha256").update(file).digest("hex");
}

const minutesToRetry = (runner) => Math.ceil((runner.retryAt - Date.now()) / 60000);

function realModelSize(t, runner) {
  const stat = fs.promises.stat;
  t.mock.method(fs.promises, "stat", async (file, ...args) => {
    const info = await stat(file, ...args);
    if (file === path.join(runner.directory, MODEL)) info.size = 3106738272;
    return info;
  });
}

test("Remove keeps the CUDA files while speech uses them", async (t) => {
  const runner = new LocalCleanup(setup(t));
  t.mock.method(runner, "start", async () => ({ device: "Test GPU" }));
  realModelSize(t, runner);
  runner.speechUsesRuntime = () => true;
  runner.stopSpeech = t.mock.fn(async () => {});
  assert.equal((await runner.install()).installedBytes, 3106738272);
  runner.stopSpeech.mock.resetCalls();
  const removed = await runner.remove();
  assert.equal(await runner.hasRuntime(), true, "speech still has its files");
  assert.equal(runner.stopSpeech.mock.callCount(), 0, "speech keeps running");
  assert.equal(fs.existsSync(path.join(runner.directory, MODEL)), false);
  assert.equal(removed.state, "missing");
  assert.equal(removed.totalBytes, 3106738272, "only the model is downloaded again");
  downloads = [];
  assert.equal((await runner.install()).state, "ready");
  assert.deepEqual(
    downloads.map(({ file }) => file),
    [MODEL]
  );
  // Without speech, Remove deletes the whole folder, after speech has closed its files.
  runner.speechUsesRuntime = () => false;
  runner.stopSpeech = async () => assert.ok(fs.existsSync(runner.directory));
  assert.equal((await runner.getStatus()).installedBytes, 3106738272 + 1.44e9);
  await runner.remove();
  assert.equal(fs.existsSync(runner.directory), false);
});

test("Remove does not stop a CUDA download that speech needs", async (t) => {
  const runner = new LocalCleanup(setup(t));
  runner.speechUsesRuntime = () => true;
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  downloadOverride = async (target, onBytes, signal) => {
    downloadOverride = null;
    started.resolve(signal);
    await finish.promise;
    fs.writeFileSync(target, fakeZip());
  };
  const speech = runner.installRuntime();
  const signal = await started.promise;
  const cleanup = runner.install();
  while (!runner.installing) await new Promise((resolve) => setImmediate(resolve));
  await runner.remove();
  assert.equal(signal.aborted, false);
  assert.ok(fs.existsSync(`${runner.directory}.partial`), "the download keeps its folder");
  finish.resolve();
  await Promise.all([speech, cleanup]);
  assert.equal(await runner.hasRuntime(), true);
  assert.ok(!downloads.some(({ file }) => file === MODEL), "the model is not downloaded");
});

test("a repair of the CUDA files stops speech first and keeps the model", async (t) => {
  const runner = new LocalCleanup(setup(t));
  t.mock.method(runner, "start", async () => ({ device: "Test GPU" }));
  realModelSize(t, runner);
  await runner.install();
  const broken = path.join(runner.directory, "ggml-cuda.dll");
  fs.rmSync(broken);
  downloads = [];
  runner.stopSpeech = t.mock.fn(async () => {
    assert.equal(fs.existsSync(broken), false, "the old folder is still in place");
  });
  assert.equal((await runner.install({ automatic: true })).state, "ready");
  assert.equal(runner.stopSpeech.mock.callCount(), 1);
  assert.equal(await runner.hasRuntime(), true);
  assert.ok(fs.existsSync(path.join(runner.directory, MODEL)));
});

test("a damaged CUDA file is found after a failed start and downloaded again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  realRuntimeHashes(t);
  const runner = new LocalCleanup(setup(t));
  const start = t.mock.method(runner, "start", async () => {
    throw new Error("Local cleanup stopped.");
  });
  realModelSize(t, runner);
  await runner.install();
  await runner.starting;
  assert.equal(await runner.hasRuntime(), true, "good files stay after a failed start");
  // The same size as before, so only its content shows the damage.
  fs.writeFileSync(path.join(runner.directory, "ggml-cuda.dll"), "ggml-cudA.dll");
  await runner.install();
  await runner.starting;
  assert.equal(await runner.hasRuntime(), false);
  assert.equal((await runner.getStatus()).state, "ready", "not shown as not installed");
  downloads = [];
  start.mock.mockImplementation(async () => ({ device: "Test GPU" }));
  await runner.install({ automatic: true });
  await runner.starting;
  // The model is asked for too, but a file with the right size is not fetched.
  assert.equal(downloads.filter(({ file }) => file.endsWith(".zip")).length, 2);
  assert.equal(await runner.checkRuntime(), false);
  assert.equal(runner.isReady(), true);
});

test("a CUDA file that can't be read is damaged, and only two repairs are tried", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  realRuntimeHashes(t);
  const runner = new LocalCleanup(setup(t));
  t.mock.method(runner, "start", async () => {
    // A folder can't be read as a file, like a bad part of a disk.
    const file = path.join(runner.directory, "ggml-cuda.dll");
    fs.rmSync(file, { recursive: true });
    fs.mkdirSync(file);
    throw new Error("Local cleanup stopped.");
  });
  const zips = () => downloads.filter(({ file }) => file.endsWith(".zip")).length;
  realModelSize(t, runner);
  await runner.install();
  await runner.starting;
  assert.equal(minutesToRetry(runner), 1, "a retry is planned");
  for (const total of [4, 6, 6]) {
    await runner.install({ automatic: true });
    await runner.starting;
    assert.equal(zips(), total);
  }
});

test("a slow nvidia-smi does not mean a PC without a card", async (t) => {
  const runner = new LocalCleanup(setup(t));
  driverVersion = Object.assign(new Error("timeout"), { killed: true });
  assert.equal((await runner.checkGpu()).unsupported, undefined);
  driverVersion = null;
  assert.equal((await runner.checkGpu()).unsupported, "gpu", "asked again");
});

test("a repair ends a Qwen that is still starting, and starts speech again", async (t) => {
  const runner = new LocalCleanup(setup(t));
  realModelSize(t, runner);
  await runner.installRuntime();
  t.mock.method(runner, "hasModel", async () => true);
  const started = Promise.withResolvers();
  const start = t.mock.method(runner, "start", async (signal) => {
    if (start.mock.callCount() > 0) return { device: "Test GPU" };
    started.resolve(signal);
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  });
  runner.stopSpeech = async () => true;
  runner.startSpeech = t.mock.fn(() => assert.ok(fs.existsSync(runner.directory)));
  runner.warm();
  const signal = await started.promise;
  runner.damaged = true;
  await runner.installRuntime();
  await runner.starting;
  assert.equal(signal.aborted, true, "its open files would block the repair");
  assert.equal(runner.isReady(), true);
  assert.equal(runner.startSpeech.mock.callCount(), 1);
});

test("a repair for speech restarts a running Qwen", async (t) => {
  const runner = new LocalCleanup(setup(t));
  const start = t.mock.method(runner, "start", async () => ({ device: "Test GPU" }));
  realModelSize(t, runner);
  await runner.install();
  await runner.starting;
  runner.damaged = true;
  await runner.installRuntime();
  await runner.starting;
  assert.equal(start.mock.callCount(), 2);
  assert.equal(runner.isReady(), true);
});

test("the old off switch does not block an installed runner", async (t) => {
  const dir = setup(t);
  const root = path.join(dir, "local-cleanup");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "disabled"), "");
  const runner = new LocalCleanup(dir);
  t.mock.method(runner, "isInstalled", async () => true);
  t.mock.method(runner, "start", async () => ({ device: "Test GPU" }));
  await runner.install({ automatic: true });
  await runner.starting;
  assert.equal(runner.isReady(), true);
  assert.equal(downloads.length, 0);
});

test("Remove aborts a running download before deleting the files", async (t) => {
  const runner = new LocalCleanup(setup(t));
  const started = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  downloadOverride = async (target, onBytes, signal) => {
    fs.writeFileSync(target + ".download", "partial");
    started.resolve(signal);
    await stopped.promise;
    throw new TypeError("terminated");
  };
  const download = runner.install();
  const signal = await started.promise;
  const removing = runner.remove();
  const aborted = signal?.aborted;
  stopped.resolve();
  await Promise.all([download, removing]);
  assert.equal(aborted, true, "Remove must abort the download signal");
  assert.equal(fs.existsSync(runner.directory + ".partial"), false);
  assert.equal(runner.retryTimer, undefined);
  assert.equal((await runner.getStatus()).state, "missing");
});

test("network retries wait 1, 5 and 15 minutes, then stop until a click or a restart", async (t) => {
  const dir = setup(t);
  const warn = t.mock.fn();
  const runner = new LocalCleanup(dir, { info() {}, warn });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const cause = Object.assign(new Error("connection lost"), { code: "ECONNRESET" });
  downloadOverride = (target, onBytes) => {
    onBytes(123);
    throw new TypeError("terminated", { cause });
  };
  const install = t.mock.method(runner, "install");
  await runner.install();
  for (const [index, minutes] of [1, 5, 15].entries()) {
    const status = await runner.getStatus();
    assert.equal(minutesToRetry(runner), minutes, "retry delay in minutes");
    assert.equal(status.retrying, true, "no Try again while it starts by itself");
    assert.equal(status.downloadedBytes, 123);
    t.mock.timers.tick(minutes * 60000 - 1);
    assert.equal(install.mock.callCount(), index + 1);
    t.mock.timers.tick(1);
    await install.mock.calls.at(-1).result;
    assert.equal(downloads.length, index + 2);
  }
  assert.equal(warn.mock.calls[0].arguments[1].code, "ECONNRESET");
  assert.equal((await runner.getStatus()).retrying, false, "now the user can click Try again");
  t.mock.timers.tick(3600000);
  assert.equal(install.mock.callCount(), 4);
  await runner.install();
  assert.equal(minutesToRetry(runner), 1, "a click gives the download all its retries again");
  await runner.shutdown();
  const restart = new LocalCleanup(dir);
  await restart.install({ automatic: true });
  assert.equal(downloads.length, 6);
  await restart.shutdown();
  t.mock.timers.tick(60000);
  assert.equal(downloads.length, 6);
});

test("a retry starts the runner when speech repaired the files after a failed download", async (t) => {
  const runner = new LocalCleanup(setup(t));
  closeOnStop = true;
  t.after(() => runner.shutdown());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  mockServer(t);
  downloadOverride = () => {
    throw new TypeError("fetch failed");
  };
  const install = t.mock.method(runner, "install");
  await runner.install();
  assert.equal((await runner.getStatus()).state, "error");
  t.mock.method(runner, "isInstalled", async () => true);
  t.mock.timers.tick(60000);
  await install.mock.calls.at(-1).result;
  await runner.starting;
  assert.equal((await runner.getStatus()).state, "ready", "the old download error is gone");
  assert.equal(runner.isReady(), true);
});

test("Remove cancels a paused download's retry and deletes the partial files", async (t) => {
  const runner = new LocalCleanup(setup(t));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  downloadOverride = () => {
    throw new TypeError("fetch failed");
  };
  const install = t.mock.method(runner, "install");
  await runner.install();
  assert.equal(minutesToRetry(runner), 1);
  await runner.remove();
  t.mock.timers.tick(60000);
  assert.equal(install.mock.callCount(), 1);
  assert.equal(fs.existsSync(runner.directory + ".partial"), false);
});

test("Remove stops a start in progress and blocks new starts", async (t) => {
  const runner = new LocalCleanup(setup(t));
  t.mock.method(runner, "isInstalled", async () => true);
  const started = Promise.withResolvers();
  const start = t.mock.method(runner, "start", () => started.promise);
  runner.warm();
  await until(() => start.mock.callCount());
  const removing = runner.remove();
  runner.warm();
  started.resolve({ device: "Test GPU" });
  await removing;
  assert.equal(start.mock.callCount(), 1);
  assert.equal(runner.isReady(), false);
});

test("a runner that exits after it was ready is not used until it starts again", async (t) => {
  const dir = setup(t);
  const runner = new LocalCleanup(dir);
  t.mock.method(runner, "isInstalled", async () => true);
  mockServer(t);
  await runner.install({ automatic: true });
  await runner.starting;
  assert.equal(runner.isReady(), true);

  // The runner process crashes.
  spawned.at(-1).child.exitCode = 3221225477;
  spawned.at(-1).child.emit("close");
  await runner.closed;
  assert.equal(runner.isReady(), false, "the next dictation sees no runner");
  const status = await runner.getStatus();
  assert.equal(status.runtimeError, true);
  assert.equal(status.retrying, true, "it comes back by itself");

  await runner.install({ automatic: true });
  await runner.starting;
  assert.equal(runner.isReady(), true, "the retry starts a new runner");
  assert.equal(spawned.length, 2);
  assert.equal(spawned.at(-1).args.includes("--spec-type"), false, "plain after a crash");
});

// A ready runner whose cleanups wait for the test. The time limit of a request is a
// signal that the test ends itself.
async function slowRunner(t) {
  const warn = t.mock.fn();
  const runner = new LocalCleanup(setup(t), { info() {}, warn });
  closeOnStop = true;
  t.after(() => {
    const ended = runner.shutdown();
    if (runner.controller) t.mock.timers.tick(3000);
    return ended;
  });
  t.mock.method(runner, "isInstalled", async () => true);
  const install = t.mock.method(runner, "install");
  const calls = [];
  mockServer(t, {
    clean: ({ signal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
        calls.push({
          answer: (content = "ok") =>
            resolve(
              Response.json({
                choices: [{ finish_reason: "stop", message: { content } }],
                timings: { prompt_n: 900, prompt_ms: 8000, predicted_n: 9, predicted_ms: 150 },
              })
            ),
        });
      }),
  });
  await runner.install({ automatic: true });
  await runner.starting;
  const limits = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    const limit = new AbortController();
    limits.push({
      ms,
      end: () => limit.abort(new DOMException("aborted due to timeout", "TimeoutError")),
    });
    return limit.signal;
  });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const retry = async (minutes) => {
    const before = install.mock.callCount();
    t.mock.timers.tick(minutes * 60000 - 1);
    assert.equal(install.mock.callCount(), before, "not before " + minutes + " min");
    t.mock.timers.tick(1);
    assert.equal(install.mock.callCount(), before + 1, "retry after " + minutes + " min");
    await install.mock.calls.at(-1).result;
    await runner.starting;
  };
  const crash = async () => {
    spawned.at(-1).child.exitCode = 1;
    spawned.at(-1).child.emit("close", 1);
    await runner.closed;
  };
  return { runner, calls, limits, warn, retry, crash };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a slow answer is used, and Logs get the state of the card", async (t) => {
  const { runner, calls, limits, warn } = await slowRunner(t);
  const first = runner.clean("Clean up.", "send the report", { recordingId: "rec-1" });
  assert.equal(limits[0].ms, 15000 + 71 * 30);
  t.mock.timers.tick(12846);
  assert.equal(runner.isReady(), true);
  // The next dictation waits in the same runner.
  const second = runner.clean("Clean up.", "call Tom");
  calls[0].answer("Send the report.");
  calls[1].answer("Call Tom.");
  assert.equal(await first, "Send the report.");
  assert.equal(await second, "Call Tom.");
  await settle();
  assert.equal(spawned.length, 1, "without a restart");

  const [, entry] = warn.mock.calls.find(
    ({ arguments: [message, details] }) =>
      message === "Local cleanup done" && details.recordingId === "rec-1"
  ).arguments;
  assert.deepEqual(entry, {
    recordingId: "rec-1",
    ms: 12846,
    maxTokens: 71,
    inputChars: 15,
    outputChars: 16,
    finish: "stop",
    promptTokens: 900,
    promptMs: 8000,
    outputTokens: 9,
    outputMs: 150,
    tokensPerSecond: 0,
    card: "97 %, 213 MiB",
    runnerMiB: 91,
  });
});

test("a cancelled request ends alone: the runner stays and no failure is logged", async (t) => {
  const { runner, calls, warn } = await slowRunner(t);
  const stop = new AbortController();
  const cancelled = assert.rejects(
    runner.clean("Clean up.", "send the report", { cancel: stop.signal }),
    { name: "AbortError" }
  );
  const other = runner.clean("Clean up.", "call Tom");
  runner.primedPrompt = "Clean up.";
  stop.abort();
  await cancelled;
  await settle();
  assert.equal(runner.primedPrompt, null, "the rules are read again for the next dictation");
  assert.equal(runner.isReady(), true);
  calls[1].answer("Call Tom.");
  assert.equal(await other, "Call Tom.");
  assert.equal(spawned.length, 1);
  assert.equal(runner.connection.ngram, true);
  const lines = warn.mock.calls.filter(({ arguments: [m] }) => m.includes("request failed"));
  assert.equal(lines.length, 0);
});

test("refusing an incomplete answer leaves the cache enabled", async (t) => {
  const { runner, calls } = await slowRunner(t);
  const result = runner.clean("Clean up.", "send the report");
  calls[0].answer("");
  await assert.rejects(result, /incomplete/);
  assert.equal(runner.connection.ngram, true);
  assert.equal(runner.isReady(), true);
});

test("a stuck runner ends with a timeout and starts again after one minute", async (t) => {
  const { runner, limits, warn, retry } = await slowRunner(t);
  const timeout = { name: "TimeoutError" };
  const answer = assert.rejects(runner.clean("Clean up.", "send the report"), timeout);
  t.mock.timers.tick(5000);
  limits[0].end();
  await answer;
  await settle();
  assert.equal(runner.isReady(), false);
  const status = await runner.getStatus();
  assert.deepEqual([status.runtimeError, status.retrying], [true, true]);
  await retry(1);
  assert.equal(runner.isReady(), true, "back without a click");
  assert.equal(spawned.length, 2);

  const again = assert.rejects(runner.clean("Clean up.", "send the report"), timeout);
  t.mock.timers.tick(5000);
  limits.at(-1).end();
  await again;
  await settle();
  const lines = warn.mock.calls.filter(({ arguments: [m] }) => m.includes("request failed"));
  assert.equal(lines.length, 1, "one line in Logs");
  assert.equal(lines[0].arguments[1].card, "97 %, 213 MiB");
});

test("a runner that keeps failing waits longer each time, then 15 minutes with no last try", async (t) => {
  const { runner, calls, warn, retry, crash } = await slowRunner(t);
  for (const minutes of [1, 5]) {
    await crash();
    await retry(minutes);
    assert.equal(runner.isReady(), true);
  }
  // A good answer starts the waits again at one minute.
  const good = runner.clean("Clean up.", "send the report");
  calls.at(-1).answer("Send the report.");
  await good;
  for (const minutes of [1, 5, 15, 15, 15, 15]) {
    await crash();
    assert.equal((await runner.getStatus()).retrying, true);
    await retry(minutes);
    assert.equal(runner.isReady(), true);
  }
  const lines = warn.mock.calls.filter(({ arguments: [m] }) => m.includes("stopped by itself"));
  assert.equal(lines.length, 2, "one line in Logs before the good answer and one after it");
});

test("a full card is checked every 5 minutes until the runner fits again", async (t) => {
  const { runner, warn, retry, crash } = await slowRunner(t);
  await crash();
  freeMiB = 491;
  await retry(1);
  for (let i = 0; i < 6; i++) {
    const status = await runner.getStatus();
    assert.deepEqual([status.problem, status.retrying], ["memory", true]);
    await retry(5);
  }
  const lines = warn.mock.calls.filter(({ arguments: [m] }) => m.includes("could not start"));
  assert.equal(lines.length, 1, "one line in Logs");
  freeMiB = 4135;
  await retry(5);
  assert.equal(runner.isReady(), true);
  await crash();
  await retry(5);
  assert.equal(runner.isReady(), true, "the checks of a full card use up no retries");
});

for (const action of ["remove", "shutdown"]) {
  test(action + " ends a slow answer and a waiting retry for good", async (t) => {
    for (const moment of ["slow answer", "retry"]) {
      const { runner, crash } = await slowRunner(t);
      let slow;
      if (moment === "retry") await crash();
      else {
        slow = assert.rejects(runner.clean("Clean up.", "hello there"), { name: "AbortError" });
        t.mock.timers.tick(4500);
      }
      const ended = runner[action]();
      t.mock.timers.tick(3000);
      await ended;
      await slow;
      await settle();
      t.mock.timers.tick(3600000);
      await settle();
      assert.equal(spawned.length, 1, "no new start after " + action + " during a " + moment);
      assert.equal(runner.isReady(), false);
      t.mock.reset();
      t.mock.timers.reset();
    }
  });
}

// The update from a version up to 0.1.87, which used Qwen. The files have their real size, a
// part of a download ("part") has not.
const LISTINGS = {
  cuda: NVIDIA,
  "win-vulkan-x64.zip": "  Vulkan0: AMD Radeon RX 7600 (8176 MiB, 7900 MiB free)",
  "macos-arm64.tar.gz": "  Metal: Apple M3 (12288 MiB, 12000 MiB free)",
  "win-cpu-x64.zip": "",
};
const EVERYWHERE = Object.keys(LISTINGS);
function updateFrom(t, build, { model = "whole", rules = build === "win-cpu-x64.zip" } = {}) {
  const dir = setup(t);
  closeOnStop = true;
  deviceListing = LISTINGS[build];
  t.mock.method(process, "availableMemory", () => 16 * 1024 ** 3);
  const { stat } = fs.promises;
  t.mock.method(fs.promises, "stat", async (file, ...args) => {
    const info = await stat(file, ...args);
    const size = { [MODEL]: 3106738272, [OLD_MODEL]: 2477053088 }[path.basename(file)];
    if (size && fs.readFileSync(file, "utf8") !== "part") info.size = size;
    return info;
  });
  const logs = [];
  const open = () => {
    const log = (message, details) => logs.push([message, details]);
    const logger = { info: log, warn: log };
    const runner = new LocalCleanup(dir, logger, undefined, build === "cuda" ? undefined : build);
    // It reads the 1.4 GB, and these files are not the real ones.
    t.mock.method(runner, "checkRuntime", async () => false);
    t.mock.method(runner, "testSpeed", async () => true);
    t.mock.method(runner, "slot", async (_connection, action, file) => {
      if (action === "save") fs.writeFileSync(path.join(runner.cacheDir, file), "rules");
    });
    t.after(() => runner.shutdown());
    return runner;
  };
  const first = open();
  fs.mkdirSync(first.directory, { recursive: true });
  if (build === "cuda") {
    for (const file of [...Object.keys(require(sourcePath).RUNTIME_HASHES), "kiita.exe"])
      fs.writeFileSync(path.join(first.directory, file), file);
  } else {
    fs.mkdirSync(first.runtime.directory, { recursive: true });
    fs.writeFileSync(first.executable, "server");
    fs.writeFileSync(first.requested, "");
  }
  // The folder that every version up to 0.1.87 used.
  assert.equal(
    path.basename(first.directory),
    `b13146-${OLD_REVISION}-Qwen3.5-4B-IQ4_XS`,
    "a new folder name would download the CUDA files again and take them from Kiita"
  );
  if (model) {
    const name = model === "whole" ? OLD_MODEL : OLD_MODEL + ".download";
    fs.writeFileSync(path.join(first.directory, name), model);
  }
  if (rules) {
    fs.mkdirSync(first.cacheDir);
    for (const file of OLD_RULES) fs.writeFileSync(path.join(first.cacheDir, file), "rules");
  }
  const has = (name) => fs.existsSync(path.join(first.directory, name));
  return { open, has, logs, cacheDir: first.cacheDir, directory: first.directory };
}

// Rules that Qwen saved, with the prompt of an older version.
const OLD_RULES = ["0a.bin", "0b.bin"];

const modelOf = ({ args }) => path.basename(args[args.indexOf("-m") + 1]);

test("CUDA tries plain Gemma before returning to Qwen and remembers the fallback", async (t) => {
  const { open, directory, logs } = updateFrom(t, "cuda");
  fs.writeFileSync(path.join(directory, MODEL), "whole");
  mockServer(t, { broken: "ngram-cache" });
  const runner = open();
  await runner.install({ automatic: true });
  await runner.starting;
  assert.deepEqual(spawned.map(modelOf), [MODEL, MODEL]);
  assert.deepEqual(spawned.map(({ args }) => args.includes("--spec-type")), [true, false]);
  assert.equal(await runner.clean("rules", "text"), "ok");
  await runner.stop();
  runner.warm();
  await runner.starting;
  assert.equal(spawned.at(-1).args.includes("--spec-type"), false);
  assert.deepEqual(
    logs.filter(([message]) => message === "Local cleanup switching to plain Gemma"),
    [["Local cleanup switching to plain Gemma", { reason: "startup" }]]
  );
});

for (const action of ["remove", "shutdown", "low memory"]) {
  test("CUDA startup fallback respects " + action, async (t) => {
    const { open, directory } = updateFrom(t, "cuda");
    fs.writeFileSync(path.join(directory, MODEL), "whole");
    const runner = open();
    const started = Promise.withResolvers();
    t.mock.method(runner, "complete", async (_connection, _system, _user, _limit, _time, signal) => {
      started.resolve();
      if (action === "low memory") freeMiB = 100;
      else await new Promise((resolve) => signal.addEventListener("abort", resolve));
      throw new Error("failed check");
    });
    mockServer(t);
    await runner.install({ automatic: true });
    await started.promise;
    if (action === "low memory") {
      await runner.starting;
      assert.equal(runner.problem, "memory");
    } else await runner[action]();
    assert.equal(spawned.length, 1);
    assert.ok(spawned[0].args.includes("ngram-cache"));
    assert.equal(runner.isReady(), false);
  });
}

test("CUDA resets the table after 300 cleanups and five quiet minutes", async (t) => {
  const { open, directory } = updateFrom(t, "cuda");
  fs.writeFileSync(path.join(directory, MODEL), "whole");
  const runner = open();
  mockServer(t);
  await runner.install({ automatic: true });
  await runner.starting;
  const idle = 300000;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let recording = false;
  let lastEnd = -idle;
  runner.dictating = (ms = 0) => recording || Date.now() - lastEnd < ms;
  for (let i = 0; i < 299; i++) await runner.clean("rules", "text");
  await runner.oldRemoval;
  t.mock.timers.tick(idle);
  assert.equal(spawned.length, 1);
  await runner.clean("rules", "text");
  t.mock.timers.tick(idle - 1);
  assert.ok(runner.isReady());
  recording = true;
  t.mock.timers.tick(1);
  assert.ok(runner.isReady(), "still recording");
  t.mock.timers.tick(2000);
  recording = false;
  lastEnd = Date.now();
  t.mock.timers.tick(idle - 2000);
  assert.ok(runner.isReady(), "a later recording ended less than five minutes ago");
  const pending = Promise.withResolvers();
  globalThis.fetch.mock.mockImplementationOnce(() => pending.promise);
  const answer = runner.clean("rules", "text");
  t.mock.timers.tick(idle);
  const stayedReady = runner.isReady();
  pending.resolve(Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }));
  await answer;
  if (!stayedReady) t.mock.timers.tick(3000); // Let an incorrect stop finish.
  assert.ok(stayedReady, "still cleaning");
  t.mock.timers.tick(idle - 1);
  assert.ok(runner.isReady());
  t.mock.timers.tick(1);
  assert.equal(runner.isReady(), false, "restart after five quiet minutes");
  t.mock.timers.reset();
  await until(() => runner.isReady());
  assert.equal(spawned.length, 2);
  assert.ok(spawned.at(-1).args.includes("ngram-cache"));
  assert.equal(runner.connection.cleanups, 0);
  assert.equal(runner.retries, 0);
  assert.ok(!runner.retryAt);
});

for (const build of EVERYWHERE) {
  test("Qwen works until Gemma gave its first good answer: " + build, async (t) => {
    const { open, has, cacheDir } = updateFrom(t, build);
    mockServer(t);
    const finish = Promise.withResolvers();
    downloadOverride = async (target) => {
      await finish.promise;
      fs.writeFileSync(target, "whole");
    };
    let runner = open();
    const updating = runner.install({ automatic: true });
    await until(() => downloads.length);
    await until(() => runner.connection);
    assert.equal(await runner.clean("rules", "text"), "ok", "Qwen works during the download");
    let status = await runner.getStatus();
    assert.deepEqual([status.state, status.model], ["ready", "qwen"]);
    assert.equal(await asksForCleanup(runner), false);
    finish.resolve();
    await updating;
    assert.deepEqual(
      downloads.map(({ file }) => file),
      [MODEL],
      "no CUDA files again"
    );
    assert.deepEqual(spawned.map(modelOf), [OLD_MODEL], "a runner that works is not changed");
    assert.equal(spawned[0].args.includes("--reasoning-budget"), false, "Qwen runs as before");
    assert.equal(spawned[0].args.includes("--spec-type"), false);
    assert.equal((await runner.getStatus()).model, "qwen");
    await runner.shutdown();

    // The app closes twice before Gemma was used.
    for (const used of [false, true]) {
      runner = open();
      await runner.install({ automatic: true });
      runner.warm();
      await until(() => runner.connection);
      assert.equal(modelOf(spawned.at(-1)), MODEL);
      const { args } = spawned.at(-1);
      assert.equal(args[args.indexOf("--reasoning-budget") + 1], "0");
      assert.equal(args.includes("--spec-type"), build === "cuda");
      if (build === "cuda") assert.equal(args[args.indexOf("--spec-type") + 1], "ngram-cache");
      status = await runner.getStatus();
      assert.deepEqual([status.state, status.model], ["ready", "gemma"]);
      assert.ok(has(OLD_MODEL), "Gemma gave no answer yet");
      if (used) {
        await runner.clean("rules", "text");
        await runner.oldRemoval;
      }
      await runner.shutdown();
    }
    assert.equal(has(OLD_MODEL), false);
    assert.ok(has(MODEL));
    assert.equal(downloads.length, 1);
    if (build === "cuda") assert.ok(has("kiita.exe") && has("ggml-cuda.dll"), "Kiita keeps them");
    if (build === "win-cpu-x64.zip") {
      const left = fs.readdirSync(cacheDir);
      assert.equal(left.length, 2, "the rules of Gemma stay");
      assert.ok(!OLD_RULES.some((file) => left.includes(file)));
    }
  });

  test("a full disk keeps Qwen and does not open the setup window: " + build, async (t) => {
    const { open, has, logs } = updateFrom(t, build);
    mockServer(t);
    downloadOverride = () => {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    };
    const runner = open();
    await runner.install({ automatic: true });
    runner.warm();
    await until(() => runner.connection);
    assert.equal(modelOf(spawned.at(-1)), OLD_MODEL);
    assert.equal(await runner.clean("rules", "text"), "ok");
    assert.ok(has(OLD_MODEL), "a good answer of Qwen deletes nothing");
    const status = await runner.getStatus();
    assert.deepEqual([status.state, status.model], ["ready", "qwen"]);
    assert.equal(await asksForCleanup(runner), false);
    assert.ok(logs.some(([message]) => message === "Local cleanup download failed"));
  });

  test("a half download of Qwen becomes a download of Gemma: " + build, async (t) => {
    const { open, has } = updateFrom(t, build, { model: "part", rules: false });
    mockServer(t);
    downloadOverride = (target) => {
      const half = path.join(path.dirname(target), OLD_MODEL + ".download");
      assert.equal(fs.statSync(half).size, 0, "Gemma can need the space");
      fs.writeFileSync(target, "whole");
    };
    const runner = open();
    await runner.install({ automatic: true });
    await until(() => runner.connection);
    assert.deepEqual(
      downloads.map(({ file }) => file),
      [MODEL]
    );
    assert.deepEqual(spawned.map(modelOf), [MODEL]);
    await runner.clean("rules", "text");
    await runner.oldRemoval;
    assert.equal(has(OLD_MODEL + ".download"), false);
  });

  test("Remove before the update means no download: " + build, async (t) => {
    const { open, has } = updateFrom(t, build, { model: null, rules: false });
    const removed = open();
    removed.speechUsesRuntime = () => true;
    await removed.remove();
    const runner = open();
    await runner.install({ automatic: true });
    runner.warm();
    assert.equal(downloads.length + spawned.length, 0);
    if (build === "cuda") assert.ok(has("ggml-cuda.dll"), "Kiita keeps its files");
  });

  test("Remove during the update deletes both models: " + build, async (t) => {
    const { open, has } = updateFrom(t, build);
    mockServer(t);
    downloadOverride = (target, _onBytes, signal) =>
      new Promise((_resolve, reject) => {
        fs.writeFileSync(target + ".download", "part");
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    const runner = open();
    runner.speechUsesRuntime = () => true;
    const updating = runner.install({ automatic: true });
    await until(() => downloads.length);
    const status = await runner.remove();
    await updating;
    assert.deepEqual([status.state, status.model, status.removed], ["missing", "gemma", true]);
    for (const file of [OLD_MODEL, MODEL, MODEL + ".download"]) assert.equal(has(file), false);
  });

  test("Qwen runs again when Gemma can't start, until the next app start: " + build, async (t) => {
    const { open, has, directory } = updateFrom(t, build);
    fs.writeFileSync(path.join(directory, MODEL), "whole");
    mockServer(t, { broken: MODEL });
    const runner = open();
    await runner.install({ automatic: true });
    runner.warm();
    await until(() => runner.connection);
    assert.equal(modelOf(spawned[0]), MODEL);
    assert.equal(modelOf(spawned.at(-1)), OLD_MODEL, "at once, without the wait of a minute");
    if (build === "cuda") assert.deepEqual(spawned.map(modelOf), [MODEL, MODEL, OLD_MODEL]);
    await runner.clean("rules", "text");
    assert.ok(has(OLD_MODEL) && has(MODEL));
    assert.equal((await runner.getStatus()).model, "qwen");
    await runner.shutdown();

    const next = open();
    const before = spawned.length;
    await next.install({ automatic: true });
    next.warm();
    await until(() => spawned.length > before);
    assert.equal(modelOf(spawned[before]), MODEL, "Gemma gets a new try");
  });
}

test("a first request that Gemma fails brings Qwen back", async (t) => {
  const { open, has, directory } = updateFrom(t, "cuda");
  fs.writeFileSync(path.join(directory, MODEL), "whole");
  mockServer(t, { cleanStatus: 500 });
  const runner = open();
  await runner.install({ automatic: true });
  await until(() => runner.connection);
  await assert.rejects(runner.clean("rules", "text"), /HTTP 500/);
  await until(() => runner.connection && spawned.length === 2);
  assert.deepEqual(spawned.map(modelOf), [MODEL, OLD_MODEL]);
  assert.ok(has(OLD_MODEL));
});

test("a full card is no reason to go back to Qwen, which needs more", async (t) => {
  const { open, directory } = updateFrom(t, "cuda");
  fs.writeFileSync(path.join(directory, MODEL), "whole");
  mockServer(t);
  freeMiB = 100;
  const runner = open();
  await runner.install({ automatic: true });
  await runner.starting;
  const status = await runner.getStatus();
  assert.deepEqual([status.problem, status.model], ["memory", "gemma"]);
  assert.equal(minutesToRetry(runner), 5);
});

test("Qwen still needs its own free memory during the update", async (t) => {
  const { open } = updateFrom(t, "cuda");
  mockServer(t);
  freeMiB = 3071;
  downloadOverride = () => {
    throw new Error("network failed");
  };
  const runner = open();
  await runner.install({ automatic: true });
  await runner.starting;
  const status = await runner.getStatus();
  assert.deepEqual([status.problem, status.model], ["memory", "qwen"]);
});

for (const rules of [false, true]) {
  test("when Gemma fails on the graphics, Qwen's old place decides: CPU " + rules, async (t) => {
    const { open, directory } = updateFrom(t, "win-vulkan-x64.zip", { rules });
    fs.writeFileSync(path.join(directory, MODEL), "whole");
    mockServer(t);
    const runner = open();
    t.mock.method(runner, "testSpeed", async () => {
      if (runner.modelName() === "gemma") throw new Error("Graphics trial was incomplete.");
      return true;
    });
    await runner.install({ automatic: true });
    await until(() => runner.connection);
    const { args } = spawned.at(-1);
    assert.deepEqual(
      [modelOf(spawned.at(-1)), args[args.indexOf("--device") + 1]],
      rules ? [MODEL, "none"] : [OLD_MODEL, "Vulkan0"]
    );
  });
}

test("a recording that stops the graphics trial says nothing about Gemma", async (t) => {
  const { open, directory } = updateFrom(t, "win-vulkan-x64.zip");
  fs.writeFileSync(path.join(directory, MODEL), "whole");
  mockServer(t);
  const runner = open();
  let recording = true;
  runner.dictating = () => recording;
  await runner.install({ automatic: true });
  await runner.starting;
  assert.equal(runner.isReady(), false);
  assert.equal(minutesToRetry(runner), 1);
  recording = false;
  await runner.install({ automatic: true });
  await until(() => runner.connection);
  assert.equal(modelOf(spawned.at(-1)), MODEL);
});
