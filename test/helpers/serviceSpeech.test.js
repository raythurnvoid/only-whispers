const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { createHmac } = require("node:crypto");
const { CudaSpeech } = require("../../src/helpers/cudaSpeech");
const { ServiceSpeech } = require("../../src/helpers/serviceSpeech");
const { LocalSpeechModel } = require("../../src/helpers/localModel");
const { LocalCleanup, RUNTIME_HASHES } = require("../../src/helpers/localCleanup");

const KEY = "job-key";
const PROOF_KEY = "proof-key";
const pcm = Buffer.alloc(6400);
const terms = Buffer.from("Zelvaro");

// `answer` gets each job. `proofKey` is wrong for a program that is not the service.
async function setup(t, answer, proofKey = PROOF_KEY) {
  const seen = [];
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const body = Buffer.concat(await request.toArray()).toString("latin1");
    seen.push(`${url.pathname} ${JSON.stringify(request.headers)} ${body}`);
    if (url.pathname === "/v1/service") {
      const nonce = url.searchParams.get("nonce");
      response.end(
        JSON.stringify({ proof: createHmac("sha256", proofKey).update(nonce).digest("hex") })
      );
      return;
    }
    const [, priority] = /name="priority"\r\n\r\n(\w+)/.exec(body) ?? [];
    response.end(JSON.stringify(await answer(priority, response)));
  });
  const connections = t.mock.fn();
  server.on("connection", connections);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const speech = new ServiceSpeech(os.tmpdir(), {});
  speech.service = {
    url: `http://127.0.0.1:${server.address().port}`,
    key: KEY,
    proof_key: PROOF_KEY,
  };
  speech.ready = true;
  return { speech, seen, server, connections };
}

test("a wrong program at the address gets no key, no sound and no word", async (t) => {
  const { speech, seen } = await setup(t, () => ({ text: "x", service: {} }), "other");
  let lost = false;
  speech.onLoss = () => (lost = true);
  await assert.rejects(speech.decode(pcm, terms, false, true), /service is gone/);
  assert.equal(seen.length, 1);
  assert.doesNotMatch(seen[0], /job-key|proof-key|RIFF|Zelvaro/);
  assert.equal(lost, true, "the app starts it again");
});

test("the proof and its job share one connection, and the app ends it", async (t) => {
  const { speech, seen, server, connections } = await setup(t, () => ({ text: "", service: {} }));
  await speech.decode(pcm, terms, false, true);
  assert.equal(connections.mock.callCount(), 1);
  assert.match(seen[1], /"connection":"keep-alive"/);

  // The service ends right after its proof. No second connection can bring the sound to another program.
  server.prependListener("request", (_, response) => response.setHeader("connection", "close"));
  await assert.rejects(speech.decode(pcm, terms, false, true), /service is gone/);
  assert.equal(seen.length, 3);
  assert.equal(connections.mock.callCount(), 2);
});

test("sound from the worker process arrives whole", async (t) => {
  const { speech, seen } = await setup(t, () => ({ text: "Done.", service: {} }));
  assert.equal(speech.sampleBytes, 2);
  // A message between processes gives a Buffer that can start at any byte.
  const sound = Buffer.alloc(3201).subarray(1);
  sound.writeInt16LE(16384, 0);
  assert.equal(await speech.decode(sound, terms, false, true), "Done.");
  const wav = seen[1].slice(seen[1].indexOf("RIFF"));
  assert.equal(wav.slice(40, 46), "\x80\x0c\0\0\0\x40", "3,200 bytes, first sample 16384");
});

test("the final text does not wait for a draft", async (t) => {
  const draftRuns = Promise.withResolvers();
  const draftClosed = Promise.withResolvers();
  const { speech } = await setup(t, async (priority, response) => {
    if (priority === "live") return { text: " Done. ", service: { suspect: false } };
    response.on("close", draftClosed.resolve);
    draftRuns.resolve();
    return new Promise(() => {});
  });
  const draft = speech.decode(pcm, terms, true, true);
  await draftRuns.promise;
  assert.equal(await speech.decode(pcm, terms, false, true), "Done.");
  assert.equal(await draft, null);
  await draftClosed.promise;
  assert.equal(speech.ready, true, "a stopped draft is no failure");
});

test("a text that repeats itself also after the repair keeps the service", async (t) => {
  const { speech, seen } = await setup(t, () => ({
    text: "the the the",
    service: { suspect: true, suspect_reason: "repeats" },
  }));
  await assert.rejects(speech.decode(pcm, terms, false, true), { code: "NO_TRANSCRIPT" });
  assert.match(seen[1], /name="repair"\r\n\r\ntrue/);
  assert.match(seen[1], /name="hotwords_mode"\r\n\r\nchecked/);
  assert.equal(speech.ready, true, "the user can try again at once");
});

test("the app sees at once that the service is gone", async (t) => {
  let connection;
  const { speech, seen } = await setup(t, (_, response) => {
    connection = response;
    response.write('{"device":null}\n{"device":"cuda"}\n');
    return new Promise(() => {});
  });
  const lost = Promise.withResolvers();
  speech.onLoss = lost.resolve;
  await speech.hold(speech.controller.signal);
  assert.equal(speech.ready, true);
  assert.match(seen[1], /^\/v1\/hold /);
  connection.destroy();
  assert.equal(await lost.promise, "exit");
  assert.equal(speech.ready, false);
});

test("the app lets the model go when it stops", async (t) => {
  const closed = Promise.withResolvers();
  const { speech } = await setup(t, (_, response) => {
    response.on("close", closed.resolve);
    response.write('{"device":"cuda"}\n');
    return new Promise(() => {});
  });
  speech.onLoss = () => assert.fail("a stop is no loss");
  await speech.hold(speech.controller.signal);
  await speech.stop();
  await closed.promise;
});

test("the shared service is off without its file or normal Windows rights", async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "service-setting-"));
  const { platform, arch } = process;
  const Module = require("node:module");
  const { _load } = Module;
  assert.equal(ServiceSpeech.hasNormalRights(), false, "plain Node has no app token");
  const own = { pid: process.pid, integrityLevel: "medium" };
  const app = {
    getAppMetrics: t.mock.fn(() => [{ pid: process.pid + 1, integrityLevel: "medium" }, own]),
  };
  t.mock.method(Module, "_load", function (name, ...args) {
    return name === "electron" ? { app } : _load.call(this, name, ...args);
  });
  const system = path.join(folder, "System32");
  const lookup = t.mock.method(fs.realpathSync, "native", () => system);
  const label = (level) => `"Name","Type","S-1-16-${level}",""`;
  const who = t.mock.method(require("child_process"), "execFileSync", () => label(8192));
  Object.defineProperty(process, "platform", { value: "win32" });
  Object.defineProperty(process, "arch", { value: "x64" });
  t.after(() => {
    Object.defineProperty(process, "platform", { value: platform });
    Object.defineProperty(process, "arch", { value: arch });
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const select = () => new LocalSpeechModel(folder).cuda;
  fs.mkdirSync(path.join(folder, "cuda-speech"));
  assert.equal(select().constructor, CudaSpeech, "no flag selects local speech");
  assert.equal(app.getAppMetrics.mock.callCount(), 0, "no check without the flag");
  fs.writeFileSync(path.join(folder, "cuda-speech", "use-modelkettle"), "");
  const start = t.mock.method(CudaSpeech.prototype, "start", async () => {});
  for (const level of ["high", "unknown", undefined]) {
    own.integrityLevel = level;
    const speech = select();
    assert.equal(speech.constructor, CudaSpeech, "only normal rights can select the service");
    await speech.start();
  }
  assert.equal(start.mock.callCount(), 3);
  own.integrityLevel = "medium";
  own.pid = -1;
  assert.equal(select().constructor, CudaSpeech, "no matching process keeps sharing off");
  own.pid = process.pid;
  assert.equal(who.mock.callCount(), 0, "no helper for high or unknown rights");
  lookup.mock.mockImplementationOnce(() => {
    throw new Error("no system folder");
  });
  assert.equal(select().constructor, CudaSpeech, "no system folder keeps sharing off");
  assert.equal(who.mock.callCount(), 0, "never search for a helper");
  assert.equal(select().constructor, ServiceSpeech, "normal rights allow sharing");
  assert.deepEqual(lookup.mock.calls.at(-1).arguments, ["\\\\?\\GLOBALROOT\\SystemRoot\\System32"]);
  const [file, args, options] = who.mock.calls[0].arguments;
  assert.equal(file, path.join(system, "whoami.exe"));
  assert.deepEqual(args, ["/groups", "/fo", "csv", "/nh"]);
  assert.equal(options.cwd, system);
  assert.deepEqual(options.env, {});
  for (const output of [
    label(8448),
    label(12288),
    "",
    '"S-1-16-8192"',
    label(8192) + "\n" + label(12288),
  ]) {
    who.mock.mockImplementation(() => output);
    assert.equal(select().constructor, CudaSpeech, "require one exact medium label");
  }
  who.mock.mockImplementation(() => {
    throw new Error("could not check");
  });
  assert.equal(select().constructor, CudaSpeech, "a failed check keeps sharing off");
});

test("a file in place of the CUDA folder still lets the service connect", async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "service-cpu-"));
  const { MODELKETTLE_HOME } = process.env;
  const home = path.join(folder, "home");
  process.env.MODELKETTLE_HOME = home;
  t.after(() => {
    fs.rmSync(folder, { recursive: true, force: true });
    if (MODELKETTLE_HOME === undefined) delete process.env.MODELKETTLE_HOME;
    else process.env.MODELKETTLE_HOME = MODELKETTLE_HOME;
  });
  const runtime = new LocalCleanup(folder);
  fs.mkdirSync(runtime.directory, { recursive: true });
  for (const name of Object.keys(RUNTIME_HASHES))
    fs.writeFileSync(path.join(runtime.directory, name), "");
  assert.equal(await runtime.hasRuntime(), true);
  const install = t.mock.method(runtime, "installRuntime", async () => {});
  const speech = new ServiceSpeech(folder, runtime);
  fs.mkdirSync(path.dirname(speech.sharedModel), { recursive: true });
  fs.writeFileSync(speech.sharedModel, "");
  fs.writeFileSync(speech.program, "");
  const cuda = path.join(home, "cuda");
  fs.writeFileSync(cuda, "");
  const connect = t.mock.method(speech, "connect", async () => {
    speech.service = { version: "0.3.0" };
    speech.device = "cpu";
  });
  assert.equal(await speech.startService(), true, "connect without CUDA");
  assert.equal(connect.mock.callCount(), 1);
  assert.ok(fs.statSync(cuda).isFile());
  assert.equal(runtime.damaged, false);
  assert.equal(install.mock.callCount(), 0);

  fs.unlinkSync(cuda);
  fs.unlinkSync(speech.program);
  assert.equal(await speech.startService(), false, "no connection after removal");
  await speech.shareCuda();
  assert.equal(fs.existsSync(cuda), false, "no sharing after the program is gone");

  // Removal after the program check, just before the first mkdir.
  fs.writeFileSync(speech.program, "");
  const { mkdir } = fs.promises;
  t.mock.method(fs.promises, "mkdir", async (...args) => {
    fs.rmSync(home, { recursive: true });
    return mkdir(...args);
  });
  await speech.shareCuda();
  assert.equal(fs.existsSync(home), false, "removal wins during mkdir");
  fs.promises.mkdir.mock.restore();
  await assert.rejects(speech.shareModel(), { code: "ENOENT" });
  assert.equal(fs.existsSync(home), false, "a model retry cannot recreate the home");
});

test("the service gets the model and the four CUDA files as links", async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "service-files-"));
  const { MODELKETTLE_HOME } = process.env;
  t.after(() => {
    fs.rmSync(folder, { recursive: true, force: true });
    if (MODELKETTLE_HOME === undefined) delete process.env.MODELKETTLE_HOME;
    else process.env.MODELKETTLE_HOME = MODELKETTLE_HOME;
  });
  const names = ["cublas64_12.dll", "cublasLt64_12.dll", "cudart64_12.dll", "ggml-cuda.dll"];
  for (const name of names) fs.writeFileSync(path.join(folder, name), name);
  const checkRuntime = t.mock.fn(async () => false);
  const runtime = { directory: folder, hasRuntime: async () => true, checkRuntime };
  process.env.MODELKETTLE_HOME = path.join(folder, "home");
  fs.mkdirSync(process.env.MODELKETTLE_HOME);
  const speech = new ServiceSpeech(folder, runtime);
  fs.mkdirSync(speech.directory);
  fs.writeFileSync(speech.model, "model");

  await speech.shareModel();
  fs.writeFileSync(speech.program, "");
  await speech.prepareCuda();
  await speech.prepareCuda();
  const cuda = path.join(folder, "home", "cuda", "b13146");
  assert.deepEqual(fs.readdirSync(cuda).sort(), names);
  assert.equal(checkRuntime.mock.callCount(), 1, "the files are read once");
  for (const file of [speech.model, ...names.map((name) => path.join(folder, name))])
    assert.equal(fs.statSync(file).nlink, 2, "a link, not a copy");

  // The service removes a wrong file. The next start gives it only this one again.
  fs.rmSync(path.join(cuda, "ggml-cuda.dll"));
  const link = t.mock.method(fs.promises, "link");
  await speech.prepareCuda();
  assert.deepEqual(fs.readdirSync(cuda).sort(), names);
  assert.equal(link.mock.callCount(), 2, "one try and one link");
  assert.equal(checkRuntime.mock.callCount(), 2);

  // A home on another drive gets a copy of the model, and no CUDA files.
  process.env.MODELKETTLE_HOME = path.join(folder, "other");
  fs.mkdirSync(process.env.MODELKETTLE_HOME);
  link.mock.mockImplementation(async () => {
    throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
  });
  const other = new ServiceSpeech(folder, runtime);
  await other.shareModel();
  fs.writeFileSync(other.program, "");
  await other.prepareCuda();
  assert.equal(checkRuntime.mock.callCount(), 2, "does not read the files for nothing");
  const files = fs.readdirSync(path.join(folder, "other"), { recursive: true });
  assert.deepEqual(
    files.map((file) => path.basename(file)).filter((name) => /\.(gguf|dll)/.test(name)),
    [path.basename(speech.model)]
  );
});
