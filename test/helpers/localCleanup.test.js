const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const util = require("node:util");
const Module = require("node:module");
const AdmZip = require("adm-zip");

const MODEL = "Qwen3.5-4B-IQ4_XS.gguf";
const REVISION = "e87f176479d0855a907a41277aca2f8ee7a09523";
const NVIDIA = "  CUDA0: NVIDIA GeForce RTX 4060 Laptop GPU (8187 MiB, 7179 MiB free)";

// The runner's child processes, downloads and port are fakes: no process
// starts and nothing goes over the network.
let userDataDir;
let deviceListing = "";
// What nvidia-smi prints for the driver; null: nvidia-smi is missing (no NVIDIA driver).
let driverVersion = "621.24";
let downloads = [];
let downloadOverride;
let spawned = [];
const sourcePath = require.resolve("../../src/helpers/localCleanup");
const pidFilePath = require.resolve("../../src/helpers/sidecarPidFile");
const execFile = () => {
  throw new Error("only the promisified form is used");
};
execFile[util.promisify.custom] = async (file, args) => {
  if (file.endsWith("nvidia-smi.exe")) {
    assert.deepEqual(args, ["--query-gpu=driver_version", "--format=csv,noheader"]);
    if (driverVersion === null) throw Object.assign(new Error("not found"), { code: "ENOENT" });
    return { stdout: `${driverVersion}\r\n`, stderr: "" };
  }
  assert.deepEqual(args, ["--list-devices"]);
  if (deviceListing instanceof Error) throw deviceListing;
  return { stdout: deviceListing, stderr: "" };
};
const spawn = (file, args, options) => {
  const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null });
  spawned.push({ file, args, options, child });
  return child;
};
const load = Module._load;
let LocalCleanup;
let pickDevice;
test.before(() => {
  Module._load = function (name, parent, isMain) {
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
  deviceListing = `Available devices:\n${NVIDIA}\n`;
  driverVersion = "621.24";
  return dir;
}

// llama-server's answers, as start() reads them. `openRoute` is the status the
// server gives a request without the key.
function mockServer(t, { openRoute = 401, cleanStatus = 200 } = {}) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const auth = init.headers?.Authorization;
    requests.push({ url, auth, body: init.body });
    const key = spawned.at(-1)?.options.env.LLAMA_API_KEY;
    if (url.endsWith("/v1/models")) {
      if (auth !== `Bearer ${key}`) return new Response("", { status: openRoute });
      return Response.json({ data: [{ id: MODEL }] });
    }
    if (auth !== `Bearer ${key}`) return new Response("", { status: 401 });
    // The start's "Hi" request always works; the cleanups answer cleanStatus.
    if (cleanStatus !== 200 && !init.body.includes('"Hi"')) {
      return new Response("", { status: cleanStatus });
    }
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] });
  });
  return requests;
}

test("pickDevice takes the CUDA GPU with the most free memory", () => {
  assert.equal(
    pickDevice(`${NVIDIA}\n  CUDA1: NVIDIA RTX A4000 (16376 MiB, 16000 MiB free)\n`).id,
    "CUDA1",
    "the GPU with more free memory"
  );
  assert.deepEqual(pickDevice(`Available devices:\r\n${NVIDIA}\r\n`), {
    id: "CUDA0",
    name: "NVIDIA GeForce RTX 4060 Laptop GPU",
    freeMiB: 7179,
  });
  assert.equal(pickDevice("Available devices:\n"), null);
  assert.equal(
    pickDevice("  Vulkan0: AMD Radeon RX 7600 (8176 MiB, 7900 MiB free)"),
    null,
    "only CUDA GPUs run it"
  );
});

test("a PC without a CUDA GPU, or without free memory, reports why", async (t) => {
  const dir = setup(t);
  for (const [listing, problem] of [
    ["Available devices:\n", "gpu"],
    ["  CUDA0: NVIDIA GeForce RTX 3050 (4096 MiB, 3199 MiB free)", "memory"],
  ]) {
    deviceListing = listing;
    const runner = new LocalCleanup(dir);
    t.mock.method(runner, "isInstalled", async () => true);
    await runner.install({ automatic: true });
    await runner.starting;
    const status = await runner.getStatus();
    assert.equal(status.runtimeError, true, listing);
    assert.equal(status.problem, problem, listing);
    if (problem === "memory") assert.equal(status.retryMinutes, undefined);
    assert.equal(runner.isReady(), false);
    assert.equal(spawned.length, 0, "the server never starts");
    await runner.shutdown();
  }
});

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
  assert.equal((await runner.getStatus()).retryMinutes, undefined);
});

test("a persistent start failure stops after three retries", async (t) => {
  const runner = new LocalCleanup(setup(t));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(runner, "isInstalled", async () => true);
  const install = t.mock.method(runner, "install");
  const start = t.mock.method(runner, "start", async () => {
    throw new Error("Local cleanup stopped.");
  });
  await runner.install({ automatic: true });
  await runner.starting;
  for (const [index, minutes] of [1, 5, 15].entries()) {
    t.mock.timers.tick(minutes * 60000 - 1);
    assert.equal(install.mock.callCount(), index + 1);
    t.mock.timers.tick(1);
    await install.mock.calls.at(-1).result;
    await runner.starting;
    assert.equal(start.mock.callCount(), index + 2);
  }
  t.mock.timers.tick(3600000);
  assert.equal(install.mock.callCount(), 4);
  assert.equal((await runner.getStatus()).retryMinutes, undefined);
});

test("manual Retry, Remove and shutdown cancel a pending runner retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const action of ["install", "remove", "shutdown"]) {
    const runner = new LocalCleanup(setup(t));
    t.mock.method(runner, "isInstalled", async () => true);
    const install = t.mock.method(runner, "install");
    deviceListing = new Error("Device check failed");
    await runner.install({ automatic: true });
    await runner.starting;
    assert.equal((await runner.getStatus()).retryMinutes, 1);
    await runner[action]();
    await runner.starting;
    t.mock.timers.tick(60000);
    assert.equal(install.mock.callCount(), action === "install" ? 2 : 1, action);
    await runner.shutdown();
  }
});

test("downloads are checked and staged in .partial before they are used", async (t) => {
  const dir = setup(t);
  const runner = new LocalCleanup(dir);
  t.mock.method(runner, "isInstalled", async () => false);
  await runner.installFiles();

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
      [MODEL, 2477053088, "658a9e7e406deb06d0179755e3c14f6a82915a4be4962a2f92a64d948d2e572f"],
    ]
  );
  assert.equal(
    downloads.at(-1).url,
    `https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/${REVISION}/${MODEL}`
  );
  for (const { target } of downloads) {
    assert.equal(path.dirname(target), `${runner.directory}.partial`);
  }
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
    assert.equal(status.driver, driver ?? undefined);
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
  await runner.install({ automatic: true });
  assert.equal(fs.existsSync(runner.directory), false);
  const status = await runner.getStatus();
  assert.equal(status.state, "error");
  assert.equal(status.error, "checksum mismatch");
  assert.equal(spawned.length, 0);
  assert.equal(status.retryMinutes, undefined);
  assert.equal(runner.retryTimer, undefined);
});

test("the runner is ready only when a request without its key gets 401", async (t) => {
  const dir = setup(t);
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
    15000 + 71 * 30,
  ]);

  const restart = new LocalCleanup(dir);
  t.mock.method(restart, "isInstalled", async () => true);
  // A fresh key for every start.
  await restart.install({ automatic: true });
  await restart.starting;
  assert.notEqual(spawned.at(-1).options.env.LLAMA_API_KEY, key);
});

test("a failed request stops the runner until Retry; a request too big for it does not", async (t) => {
  const dir = setup(t);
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
    assert.equal((await runner.getStatus()).runtimeError, stops);
    globalThis.fetch.mock.restore();
  }
});

test("startup keeps Q4_K_M until IQ4_XS is installed at the same revision", async (t) => {
  const runner = new LocalCleanup(setup(t));
  const old = path.join(runner.root, `b13146-${REVISION}`, "Qwen3.5-4B-Q4_K_M.gguf");
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, "old model");
  downloadOverride = () => {
    throw new Error("checksum mismatch");
  };
  assert.equal((await runner.install({ automatic: true })).state, "error");
  assert.ok(fs.existsSync(old), "a failed download keeps the old model");

  downloadOverride = null;
  // The fake model has the right size without writing gigabytes in the test.
  const stat = fs.promises.stat;
  t.mock.method(fs.promises, "stat", async (file, ...args) => {
    const info = await stat(file, ...args);
    if (file === path.join(runner.directory, MODEL)) info.size = 2477053088;
    return info;
  });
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
  assert.equal(status.totalBytes, 3246098293);
  assert.equal(fs.existsSync(old), false);
  assert.ok(fs.existsSync(path.join(runner.directory, MODEL)));
});

test("startup resumes the existing partial zip and clears older versions", async (t) => {
  const dir = setup(t);
  const runner = new LocalCleanup(dir);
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
  await runner.install({ automatic: true });
  await runner.starting;
  assert.equal(runner.isReady(), true);
});

test("Remove prevents automatic downloads after restart until Download", async (t) => {
  const dir = setup(t);
  const runner = new LocalCleanup(dir);
  fs.mkdirSync(runner.directory, { recursive: true });
  await runner.remove();
  assert.equal(fs.existsSync(runner.directory), false);
  const reopened = new LocalCleanup(dir);
  await reopened.install({ automatic: true });
  assert.equal(downloads.length, 0, "Remove must prevent automatic downloads");
  await reopened.install();
  assert.equal(downloads.length, 3);
  assert.equal(fs.existsSync(reopened.preference), false);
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
  const download = runner.install({ automatic: true });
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

test("network retries wait 1, 5 and 15 minutes, then stop until restart", async (t) => {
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
  await runner.install({ automatic: true });
  for (const [index, minutes] of [1, 5, 15].entries()) {
    const status = await runner.getStatus();
    assert.equal(status.retryMinutes, minutes, "retry delay in minutes");
    assert.equal(status.downloadedBytes, 123);
    t.mock.timers.tick(minutes * 60000 - 1);
    assert.equal(install.mock.callCount(), index + 1);
    t.mock.timers.tick(1);
    await install.mock.calls.at(-1).result;
    assert.equal(downloads.length, index + 2);
  }
  assert.equal(warn.mock.calls[0].arguments[1].code, "ECONNRESET");
  assert.equal((await runner.getStatus()).retryMinutes, undefined);
  t.mock.timers.tick(3600000);
  assert.equal(install.mock.callCount(), 4);
  const restart = new LocalCleanup(dir);
  await restart.install({ automatic: true });
  assert.equal(downloads.length, 5);
  await restart.shutdown();
  t.mock.timers.tick(60000);
  assert.equal(downloads.length, 5);
});

test("Remove cancels a paused download's retry and deletes the partial files", async (t) => {
  const runner = new LocalCleanup(setup(t));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  downloadOverride = () => {
    throw new TypeError("fetch failed");
  };
  const install = t.mock.method(runner, "install");
  await runner.install({ automatic: true });
  assert.equal((await runner.getStatus()).retryMinutes, 1);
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
  await Promise.resolve();
  const removing = runner.remove();
  runner.warm();
  started.resolve({ device: "Test GPU" });
  await removing;
  assert.equal(start.mock.callCount(), 1);
  assert.equal(runner.isReady(), false);
});

test("a runner that exits after it was ready is not used until Retry", async (t) => {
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
  assert.equal(status.runtimeError, true, "Settings shows Retry");

  await runner.install();
  await runner.starting;
  assert.equal(runner.isReady(), true, "Retry starts a new runner");
  assert.equal(spawned.length, 2);
});
