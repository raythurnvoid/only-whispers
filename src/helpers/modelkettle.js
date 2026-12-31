const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { createHmac, randomBytes } = require("crypto");
const { promisify } = require("util");
const { pluginEnv } = require("./pluginHost");

// modelkettle loads a model once for all apps of the user. Speech (serviceSpeech.js) and cleanup
// (serviceCleanup.js) use it. Its docs/contract.md has the rules.
const CUDA_FILES = ["ggml-cuda.dll", "cublas64_12.dll", "cublasLt64_12.dll", "cudart64_12.dll"];

function programPath() {
  const home = process.env.MODELKETTLE_HOME ?? path.join(os.userInfo().homedir, ".modelkettle");
  return path.join(home, "modelkettle.exe");
}

function cudaFolder() {
  return path.join(path.dirname(programPath()), "versions", "cuda-b13146");
}

// The service verifies the files itself.
function hasCudaFiles() {
  const folder = cudaFolder();
  return CUDA_FILES.every((name) => fs.existsSync(path.join(folder, name)));
}

// File.Move on Windows refuses to replace a file. Node's rename can overwrite the other app's copy.
// Check each copy outside the CUDA folder, away from the thread that handles dictation.
// Use .NET directly. Loading PowerShell modules can take seconds.
const copyCuda = `
$ErrorActionPreference = 'Stop'
$sha = [Security.Cryptography.SHA256]::Create()
foreach ($file in $env:OW_FILES.Split(';')) {
  $name, $hash = $file.Split('=')
  $dest = [IO.Path]::Combine($env:OW_CUDA, $name)
  if ([IO.File]::Exists($dest)) { continue }
  $next = [IO.Path]::Combine($env:OW_STAGE, 'part')
  [IO.File]::Copy([IO.Path]::Combine($env:OW_SOURCE, $name), $next)
  $stream = [IO.File]::OpenRead($next)
  try { $actual = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
  finally { $stream.Dispose() }
  if ($actual -ne $hash) { throw 'Wrong CUDA file' }
  try { [IO.File]::Move($next, $dest) }
  catch {
    if (![IO.File]::Exists($dest)) { throw }
    [IO.File]::Delete($next)
  }
}
exit 0
`;

async function copyCudaFiles(source, hashes, signal) {
  const folder = cudaFolder();
  const files = CUDA_FILES.filter((name) => !fs.existsSync(path.join(folder, name)));
  if (!files.length) return;
  const versions = path.dirname(folder);
  const { bavail, bsize } = await fs.promises.statfs(versions);
  let bytes = 0;
  for (const name of files) bytes += (await fs.promises.stat(path.join(source, name))).size;
  if (bavail * bsize < bytes) throw new Error("Not enough disk space for the CUDA files.");
  await makeSharedFolder(folder);
  const stage = await fs.promises.mkdtemp(path.join(versions, "cuda-copy-"));
  try {
    const powershell = path.join(
      process.env.SystemRoot,
      "System32/WindowsPowerShell/v1.0/powershell.exe"
    );
    await promisify(execFile)(powershell, ["-NoProfile", "-NonInteractive", "-Command", copyCuda], {
      windowsHide: true,
      signal,
      env: {
        ...pluginEnv(),
        OW_FILES: files.map((name) => `${name}=${hashes[name]}`).join(";"),
        OW_STAGE: stage,
        OW_CUDA: folder,
        OW_SOURCE: source,
      },
    });
  } catch {
    throw new Error("Could not copy the CUDA files.");
  } finally {
    await fs.promises.rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

// One new connection for the proof and the request after it, and never a second one. Else another
// program could take the address of the service in between. This agent also never uses a proxy.
function newConnection() {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const connect = agent.createConnection;
  let used = false;
  agent.createConnection = (options, done) => {
    if (used) return void done(new Error("The service is gone."));
    used = true;
    return connect.call(agent, options);
  };
  return agent;
}

async function readAnswer(answer) {
  const body = JSON.parse(Buffer.concat(await answer.toArray()).toString());
  return { status: answer.statusCode, body };
}

function request(url, options, body) {
  return new Promise((resolve, reject) => {
    http
      .request(url, options, (answer) => readAnswer(answer).then(resolve, reject))
      .on("error", reject)
      .end(body);
  });
}

function refusal({ status, body }) {
  const { message, param, code } = body.error ?? {};
  // Two builds report 0.4.0. Only the newer one accepts the library names.
  const reason =
    status === 400 && param === "device"
      ? "Update modelkettle. This build cannot select a GPU library."
      : (message ?? "Invalid answer of the service.");
  return Object.assign(new Error(reason), { status, param, code });
}

// Finds the service or starts it.
async function connect(contract, signal) {
  const { stdout } = await promisify(execFile)(programPath(), ["connect"], {
    // Our own environment has the user's API keys.
    env: { ...pluginEnv(), MODELKETTLE_HOME: process.env.MODELKETTLE_HOME },
    windowsHide: true,
    signal,
  });
  const service = JSON.parse(stdout);
  if (service.contract.localeCompare(contract, "en", { numeric: true }) < 0)
    throw new Error(`This needs modelkettle ${contract} or newer.`);
  return service;
}

// Another program can have the address now, so ask for the proof before each request.
async function prove({ url, proof_key: key }, agent, signal) {
  const nonce = randomBytes(16).toString("hex");
  const { body } = await request(`${url}/v1/service?nonce=${nonce}`, {
    agent,
    signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
  });
  if (body.proof === createHmac("sha256", key).update(nonce).digest("hex")) return;
  agent.destroy();
  throw new Error("The service is gone.");
}

// Create only folders below the home. A recursive mkdir can undo a removal during a retry.
async function makeSharedFolder(folder) {
  let dir = path.dirname(programPath());
  for (const name of path.relative(dir, folder).split(path.sep)) {
    dir = path.join(dir, name);
    try {
      await fs.promises.mkdir(dir);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

// A second name for our model file, in the folder of the service.
async function shareModel(model, sharedModel) {
  const next = `${sharedModel}.${randomBytes(8).toString("hex")}`;
  await makeSharedFolder(path.dirname(next));
  try {
    // Windows can't make a link on another drive.
    await fs.promises.link(model, next).catch(() => fs.promises.copyFile(model, next));
    // Windows refuses it while the service uses the file that is there.
    await fs.promises.rename(next, sharedModel).catch(() => {});
  } finally {
    await fs.promises.rm(next, { force: true });
  }
}

module.exports = {
  programPath,
  hasCudaFiles,
  copyCudaFiles,
  newConnection,
  readAnswer,
  request,
  refusal,
  connect,
  prove,
  shareModel,
};
