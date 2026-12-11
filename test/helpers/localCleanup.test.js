const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const util = require("node:util");
const Module = require("node:module");
const AdmZip = require("adm-zip");

const MODEL = "Qwen3.5-4B-Q4_K_M.gguf";
const NVIDIA = "  CUDA0: NVIDIA GeForce RTX 4060 Laptop GPU (8187 MiB, 7179 MiB free)";

// The runner's child processes, downloads and port are fakes: no process
// starts and nothing goes over the network.
let userDataDir;
let deviceListing = "";
// What nvidia-smi prints for the driver; null: nvidia-smi is missing (no NVIDIA driver).
let driverVersion = "621.24";
let downloads = [];
let failDownload = false;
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
          downloadSpeechFile: async (url, target, file, size, checksum, onBytes) => {
            downloads.push({ url, target, file, size, checksum });
            if (failDownload) throw new Error("checksum mismatch");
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
  failDownload = false;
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
    await runner.setCleanupOn(true);
    await runner.starting;
    const status = await runner.getStatus();
    assert.equal(status.runtimeError, true, listing);
    assert.equal(status.problem, problem, listing);
    assert.equal(runner.isReady(), false);
    assert.equal(spawned.length, 0, "the server never starts");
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
      [MODEL, 2740937888, "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4"],
    ]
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
    await assert.rejects(runner.install(), /NVIDIA GPU with driver 551.61/);
    assert.equal(downloads.length, 0, "nothing is downloaded");
  }
  driverVersion = "551.61";
  assert.equal((await new LocalCleanup(dir).getStatus()).unsupported, undefined);
});

test("a failed download is never used", async (t) => {
  const dir = setup(t);
  const runner = new LocalCleanup(dir);
  failDownload = true;
  await assert.rejects(runner.install(), /checksum mismatch/);
  assert.equal(fs.existsSync(runner.directory), false);
  const status = await runner.getStatus();
  assert.equal(status.state, "error");
  assert.equal(status.error, "checksum mismatch");
  assert.equal(spawned.length, 0);

  // After a restart the stopped download's files can still be removed.
  const reopened = new LocalCleanup(dir);
  assert.equal((await reopened.getStatus()).partial, true, "a stopped download can be removed");
  assert.equal((await reopened.remove()).partial, false);
  assert.equal(fs.existsSync(`${runner.directory}.partial`), false);
});

test("the runner is ready only when a request without its key gets 401", async (t) => {
  const dir = setup(t);
  const accepted = new LocalCleanup(dir);
  t.mock.method(accepted, "isInstalled", async () => true);
  mockServer(t, { openRoute: 200 });
  await accepted.setCleanupOn(true);
  await accepted.starting;
  assert.equal(accepted.isReady(), false, "a server that answers without the key is not ours");
  assert.equal((await accepted.getStatus()).runtimeError, true);

  globalThis.fetch.mock.restore();
  const runner = new LocalCleanup(dir);
  t.mock.method(runner, "isInstalled", async () => true);
  const requests = mockServer(t);
  await runner.setCleanupOn(true);
  await runner.starting;
  assert.equal(runner.isReady(), true);
  const { args, options } = spawned.at(-1);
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
  // A long answer gets more time: 30 ms per token on top of 15 s.
  assert.deepEqual(timeouts, [15000 + 71 * 30, 15000 + 77 * 30]);

  const restart = new LocalCleanup(dir);
  t.mock.method(restart, "isInstalled", async () => true);
  // A fresh key for every start.
  await restart.setCleanupOn(true);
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
    await runner.setCleanupOn(true);
    await runner.starting;
    assert.equal(runner.isReady(), true);
    await assert.rejects(runner.clean("Clean up.", "send the report"), /HTTP/);
    assert.equal(runner.isReady(), !stops, `HTTP ${cleanStatus}`);
    assert.equal((await runner.getStatus()).runtimeError, stops);
    globalThis.fetch.mock.restore();
  }
});

test("turning local cleanup off is remembered, and removing it deletes the files", async (t) => {
  const dir = setup(t);
  const runner = new LocalCleanup(dir);
  let installed = false;
  t.mock.method(runner, "isInstalled", async () => installed);
  await assert.rejects(runner.setEnabled(true), /Download local cleanup first/);

  installed = true;
  fs.mkdirSync(runner.directory, { recursive: true });
  await runner.setEnabled(false);
  assert.equal(fs.existsSync(path.join(dir, "local-cleanup", "disabled")), true);
  const reopened = new LocalCleanup(dir);
  const reopenedInstalled = t.mock.method(reopened, "isInstalled", async () => true);
  const restart = t.mock.method(reopened, "start", async () => ({ device: "Test GPU" }));
  await reopened.setCleanupOn(true);
  await reopened.starting;
  assert.equal((await reopened.getStatus()).enabled, false, "off stays off after restart");
  assert.equal(restart.mock.callCount(), 0);
  assert.equal(reopened.isReady(), false);

  await reopened.setEnabled(true);
  await reopened.starting;
  assert.equal(reopened.isReady(), true);
  assert.equal(restart.mock.callCount(), 1);

  reopenedInstalled.mock.restore();
  const removed = await reopened.remove();
  assert.equal(fs.existsSync(path.join(dir, "local-cleanup")), false);
  assert.equal(reopened.isReady(), false);
  assert.equal(removed.enabled, false, "nothing is downloaded");
  assert.equal(reopened.enabled, true, "a later download starts turned on");
});

test("the runner runs only while cleanup is on", async (t) => {
  const dir = setup(t);
  const runner = new LocalCleanup(dir);
  t.mock.method(runner, "isInstalled", async () => true);
  const start = t.mock.method(runner, "start", async () => ({ device: "Test GPU" }));
  runner.warm();
  await runner.starting;
  assert.equal(start.mock.callCount(), 0, "nothing starts before the app says cleanup is on");

  await runner.setCleanupOn(true);
  await runner.starting;
  assert.equal(runner.isReady(), true);
  await runner.setCleanupOn(false);
  assert.equal(runner.isReady(), false, "cleanup off stops the runner");
  runner.warm();
  await runner.starting;
  assert.equal(start.mock.callCount(), 1, "a dictation's warm-up does not start it while off");

  // Quick changes end in the last state.
  runner.setCleanupOn(true);
  runner.setCleanupOn(false);
  await runner.setCleanupOn(true);
  await runner.starting;
  assert.equal(runner.isReady(), true, "off and on again ends running");
  runner.setCleanupOn(false);
  runner.setCleanupOn(true);
  await runner.setCleanupOn(false);
  await runner.starting;
  assert.equal(runner.isReady(), false, "on and off again ends stopped");
});

test("Settings changed during a start never leave a runner the user turned off", async (t) => {
  const dir = setup(t);
  for (const turnOff of [
    (runner) => runner.setEnabled(false),
    (runner) => runner.setCleanupOn(false),
  ]) {
    const runner = new LocalCleanup(dir);
    t.mock.method(runner, "isInstalled", async () => true);
    let finish;
    const start = t.mock.method(
      runner,
      "start",
      () => new Promise((resolve) => (finish = () => resolve({ device: "Test GPU" })))
    );
    await runner.setCleanupOn(true);
    assert.ok(runner.starting, "the start is running");
    const off = turnOff(runner);
    finish();
    await off;
    assert.equal(runner.isReady(), false, "a start that ends after the change is not used");
    assert.equal((await runner.getStatus()).runtimeError, false);

    // Turning it back on starts it again.
    await runner.setEnabled(true);
    await runner.setCleanupOn(true);
    finish();
    await runner.starting;
    assert.equal(runner.isReady(), true);
    assert.equal(start.mock.callCount(), 2);
  }
});

test("nothing starts while Remove deletes the files", async (t) => {
  const dir = setup(t);
  const runner = new LocalCleanup(dir);
  t.mock.method(runner, "isInstalled", async () => true);
  let fail;
  const start = t.mock.method(
    runner,
    "start",
    () => new Promise((resolve, reject) => (fail = () => reject(new Error("files are gone"))))
  );
  // Cleanup is off. The user clicks Remove, then turns cleanup on before it ends.
  const removed = runner.remove();
  const on = runner.setCleanupOn(true);
  await removed;
  await on;
  fail?.();
  await runner.starting;
  assert.equal(start.mock.callCount(), 0, "nothing starts while Remove deletes the files");
  assert.equal((await runner.getStatus()).runtimeError, false, "a later download is not blocked");
});

test("a runner that exits after it was ready is not used until Retry", async (t) => {
  const dir = setup(t);
  const runner = new LocalCleanup(dir);
  t.mock.method(runner, "isInstalled", async () => true);
  mockServer(t);
  await runner.setCleanupOn(true);
  await runner.starting;
  assert.equal(runner.isReady(), true);

  // The runner process crashes.
  spawned.at(-1).child.exitCode = 3221225477;
  spawned.at(-1).child.emit("close");
  await runner.closed;
  assert.equal(runner.isReady(), false, "the next dictation sees no runner");
  const status = await runner.getStatus();
  assert.equal(status.runtimeError, true, "Settings shows Retry");
  assert.equal(status.enabled, true);

  // Retry in Settings turns it on again.
  await runner.setEnabled(true);
  await runner.starting;
  assert.equal(runner.isReady(), true, "Retry starts a new runner");
  assert.equal(spawned.length, 2);
});
