const test = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const { pcm16Mono16kWav } = require("./harness/wavFixtures");
const { installElectronStub, setUserDataDir } = require("./harness/electronStub");
installElectronStub();

// The service, our own program and the card are made up. Everything between them is the app's code.
const PROOF_KEY = "proof-key";
let folder;
let service;
const spawned = [];
const { spawn } = childProcess;
childProcess.spawn = (_file, args, options) => {
  const script = path.join(__dirname, "harness", "fakeCard.js");
  const child = spawn(process.execPath, [script, "kiita", folder, "1", ...args], options);
  spawned.push(child);
  return child;
};
childProcess.execFile = Object.assign(() => assert.fail("not used"), {
  [promisify.custom]: async (file, args, options) => {
    assert.deepEqual([file, args], [path.join(folder, "home", "modelkettle.exe"), ["connect"]]);
    return { stdout: await service.connect(options) };
  },
});
require("../../src/helpers/gpuMemory").nvidiaMemory = async () => new Map([["GPU-1", 6000]]);
const downloads = [];
require("../../src/helpers/speechModelDownload").downloadSpeechFile = async (
  _url,
  target,
  file
) => {
  downloads.push(file);
  await fs.promises.writeFile(target, "model");
};
// The model file of these tests has the right checksum.
const source = fs.readFileSync(require.resolve("../../src/helpers/cudaSpeech"), "utf8");
const [, checksum] = /const CHECKSUM = "(\w+)"/.exec(source);
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const { createHash } = crypto;
const right = sha256("model");
crypto.createHash = (name) => {
  const hash = createHash(name);
  const digest = hash.digest.bind(hash);
  hash.digest = (encoding) => {
    const value = digest(encoding);
    return value === right ? checksum : value;
  };
  return hash;
};
const localModel = require("../../src/helpers/localModel");
const { LocalSpeechModel } = localModel;
const { CudaSpeech } = require("../../src/helpers/cudaSpeech");
const { ServiceSpeech } = require("../../src/helpers/serviceSpeech");
const { toFloat } = require("../../src/helpers/parakeetWorker");
const { getFFmpegPath } = require("../../src/helpers/ffmpegUtils");
const { RUNTIME_HASHES } = require("../../src/helpers/localCleanup");

const until = async (check, what) => {
  const end = Date.now() + 10000;
  while (!(await check())) {
    assert.ok(Date.now() < end, `too late: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const ownFinals = () =>
  fs
    .readFileSync(path.join(folder, "work"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("kiita final"));

// `jobs` has the priority of each job, and `sounds` its samples. A test changes `answer` and `lines` for what it needs.
function fakeService() {
  const service = { device: "cuda", suspect: false };
  const text = { status: 200, body: { text: " Service. ", service } };
  const it = {
    connects: 0,
    jobs: [],
    sounds: [],
    text,
    answer: async () => text,
    lines: () => ['{"device":null}', '{"device":"cuda"}'],
    die() {
      it.server?.closeAllConnections();
      it.server?.close();
      it.server = null;
    },
    async connect(options) {
      it.connects++;
      it.env = options.env;
      if (it.isBroken) throw new Error("no service");
      if (it.hangs)
        await new Promise((_, reject) => {
          options.signal.addEventListener("abort", () => reject(options.signal.reason));
        });
      if (!it.server) {
        it.server = http.createServer(it.serve);
        await new Promise((resolve) => it.server.listen(0, "127.0.0.1", resolve));
      }
      const url = `http://127.0.0.1:${it.server.address().port}`;
      return JSON.stringify({ version: "0.3.0", url, key: "job-key", proof_key: PROOF_KEY });
    },
    async serve(request, response) {
      const url = new URL(request.url, "http://localhost");
      const body = Buffer.concat(await request.toArray()).toString("latin1");
      const reply = ({ status, body: value }) =>
        response.writeHead(status).end(JSON.stringify(value));
      if (url.pathname === "/v1/service") {
        const nonce = url.searchParams.get("nonce");
        const proof = crypto.createHmac("sha256", PROOF_KEY).update(nonce).digest("hex");
        return reply({ status: 200, body: { proof } });
      }
      if (url.pathname === "/v1/hold") {
        const refused = it.refuses?.();
        if (refused) return reply(refused);
        it.held = response;
        for (const line of it.lines()) response.write(line + "\n");
        return;
      }
      const [, priority] = /name="priority"\r\n\r\n(\w+)/.exec(body);
      it.jobs.push(priority);
      const start = body.indexOf('filename="sound.wav"\r\n\r\n') + 24 + 44;
      it.sounds.push(Buffer.from(body.slice(start, body.lastIndexOf("\r\n--")), "latin1"));
      const answer = await it.answer(it.jobs.length, priority);
      if (answer) reply(answer);
    },
  };
  return it;
}
const refused = (status) => ({ status, body: { error: { message: `refused ${status}` } } });

async function setup(t, { model: modelFile = "model" } = {}) {
  t.mock.method(ServiceSpeech, "hasNormalRights", () => true);
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "service-"));
  spawned.length = downloads.length = 0;
  service = fakeService();
  fs.writeFileSync(path.join(folder, "card"), "1");
  fs.writeFileSync(path.join(folder, "work"), "");
  const { platform, arch } = process;
  const env = { ...process.env };
  process.env.MODELKETTLE_HOME = path.join(folder, "home");
  fs.mkdirSync(process.env.MODELKETTLE_HOME);
  fs.writeFileSync(path.join(folder, "home", "modelkettle.exe"), "");
  fs.mkdirSync(path.join(folder, "cuda-speech"));
  fs.writeFileSync(path.join(folder, "cuda-speech", "use-modelkettle"), "");
  process.env.MISTRAL_API_KEY = "secret";
  const newModel = (create = () => new LocalSpeechModel(folder)) => {
    Object.defineProperty(process, "platform", { value: "win32" });
    Object.defineProperty(process, "arch", { value: "x64" });
    const model = create();
    Object.defineProperty(process, "platform", { value: platform });
    Object.defineProperty(process, "arch", { value: arch });
    model.logger = model.cuda.logger = model.cleanup.logger = { info() {}, warn, error: warn };
    model.getDictionary = () => ["Kiita"];
    t.mock.method(model.gpu, "warm", () => {});
    t.mock.method(model.cleanup, "checkGpu", async () => ({}));
    return model;
  };
  const warn = t.mock.fn();
  const model = newModel();
  const { cuda, cleanup } = model;
  t.mock.method(cleanup, "hasRuntime", async () => true);
  t.mock.method(cleanup, "checkRuntime", async () => false);
  const { copyFile } = fs.promises;
  t.mock.method(fs.promises, "copyFile", async (from, to) => {
    if (from === cuda.model) await copyFile(from, to);
  });
  fs.mkdirSync(cleanup.directory, { recursive: true });
  fs.writeFileSync(cuda.model, modelFile);
  await cuda.select("kiita");
  t.after(async () => {
    process.env = env;
    cuda.controller.abort();
    await cuda.close();
    service.die();
    await model.retireWorker("");
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 8 });
  });
  const sound = path.join(folder, "sound.wav");
  fs.writeFileSync(sound, pcm16Mono16kWav(Array(8000).fill(1000)));
  // Each start says first if it uses the service.
  const logged = () =>
    warn.mock.calls
      .map(({ arguments: [message] }) => message)
      .filter((message) => message !== "Speech uses modelkettle");
  return { model, cuda, cleanup, sound, warn, logged, newModel };
}

// A recording like the ones of our recorder, which goes through the waiting FFmpeg.
function newRecording() {
  const run = (args, input) => {
    const done = childProcess.spawnSync(getFFmpegPath(), ["-v", "error", ...args.split(" ")], {
      input,
    });
    assert.equal(done.status, 0, String(done.stderr));
    return done.stdout;
  };
  const webm = run("-f lavfi -i sine=duration=1 -c:a libopus -f webm pipe:1");
  return { webm, sound: run("-i pipe:0 -ac 1 -ar 16000 -f s16le pipe:1", webm) };
}

async function writeRecording(model, webm) {
  const recordingId = crypto.randomUUID();
  const { text } = await model.transcribe(webm, { recordingId });
  const file = path.join(folder, "logs", "dictation-timing.jsonl");
  const line = () =>
    fs.existsSync(file) &&
    fs
      .readFileSync(file, "utf8")
      .split("\n")
      .find((row) => row.includes(recordingId));
  await until(line, "the line of the timing log");
  return { text, ffmpegWaited: JSON.parse(line()).ffmpegWaited };
}

// Real time limits are too long for a test.
function shorten(t, ms) {
  const { setTimeout: wait } = globalThis;
  t.mock.method(globalThis, "setTimeout", (run, time, ...rest) =>
    wait(run, time === ms ? 300 : time, ...rest)
  );
}

test("a dead service gets the lost sound once more after its restart, and one text comes", async (t) => {
  const { model, cuda, sound, logged } = await setup(t);
  await model.startCuda();
  service.answer = async (count) => (count === 1 ? service.die() : service.text);
  const reply = await model.transcribe(sound);
  assert.equal(reply.text, "Service.");
  assert.deepEqual(service.jobs, ["live", "live"]);
  assert.equal(service.connects, 2);
  assert.equal(cuda.failures, 0);
  assert.equal(spawned.length, 0, "our own program is not needed");
  assert.deepEqual(logged(), ["Speech stopped and was started again"]);
  assert.equal(service.env.MISTRAL_API_KEY, undefined, "the service gets no key of the user");
  assert.equal(service.env.MODELKETTLE_HOME, path.join(folder, "home"));
});

test("a sound that the service loses two times goes to our own program, once", async (t) => {
  const { model, sound, logged } = await setup(t);
  await model.startCuda();
  service.answer = async () => service.die();
  assert.equal((await model.transcribe(sound)).text, "text");
  assert.equal(service.jobs.length, 2);
  assert.deepEqual(ownFinals(), ['kiita final 8000 "Kiita"'], "whole float sound");
  assert.equal(spawned.length, 1);
  // The next recordings don't ask the service again.
  assert.equal((await model.transcribe(sound)).text, "text");
  assert.equal(service.connects, 2);
  assert.equal(logged().length, 2);
});

// The hold is another connection than the job, so the app can see its end first.
test("a sound that is lost two times goes to our own program, also when the hold ends first", async (t) => {
  const { model, sound } = await setup(t);
  await model.startCuda();
  service.answer = async (count) => (count <= 2 ? void service.held.destroy() : service.text);
  assert.equal((await model.transcribe(sound)).text, "text");
  assert.equal(service.jobs.length, 2);
});

test("a job that hangs in a lost service does not hold its sound", async (t) => {
  const { model, sound } = await setup(t);
  await model.startCuda();
  service.answer = async (count) => (count === 1 ? void service.held.destroy() : service.text);
  assert.equal((await model.transcribe(sound)).text, "Service.");
  assert.equal(service.jobs.length, 2);
});

for (const status of [401, 409, 503]) {
  test(`a service that answers ${status} gets the sound again after a new connect`, async (t) => {
    const { model, sound } = await setup(t);
    await model.startCuda();
    service.answer = async (count) => (count === 1 ? refused(status) : service.text);
    assert.equal((await model.transcribe(sound)).text, "Service.");
    assert.equal(service.connects, 2);
    assert.equal(spawned.length, 0);
  });
}

test("a newer version of the service takes over, and no text is lost", async (t) => {
  const { model, cuda, sound } = await setup(t);
  await model.startCuda();
  const old = service;
  t.after(() => old.die());
  service = fakeService();
  // The old one ends after its last job. Until then it refuses all new ones, also their proof.
  old.answer = async () => {
    old.serve = (_, response) => response.writeHead(503).end(JSON.stringify(refused(503).body));
    old.server.removeAllListeners("request").on("request", old.serve);
    return old.text;
  };
  assert.equal((await model.transcribe(sound)).text, "Service.");
  assert.equal(service.connects, 0);
  assert.equal((await model.transcribe(sound)).text, "Service.");
  assert.deepEqual([old.jobs.length, service.jobs.length, service.connects], [1, 1, 1]);
  assert.equal(cuda.failures, 0);
  assert.equal(spawned.length, 0);
});

test("after the user removed the service, its folder does not come back", async (t) => {
  const { model, cuda, sound } = await setup(t);
  await model.startCuda();
  const home = path.join(folder, "home");
  assert.ok(fs.existsSync(cuda.sharedModel));
  fs.rmSync(home, { recursive: true });
  service.die();
  const { text } = await model.transcribe(sound);
  assert.equal(fs.existsSync(home), false);
  assert.equal(text, "text");
  assert.equal(service.connects, 1);
});

test("the user removes the service while our CUDA files download: its folder does not come back", async (t) => {
  const { model, cleanup } = await setup(t);
  cleanup.hasRuntime.mock.mockImplementation(async () => false);
  const done = Promise.withResolvers();
  t.mock.method(cleanup, "installRuntimeFiles", () => done.promise);
  await model.startCuda();
  const share = t.mock.method(model.cuda, "shareCuda");
  const home = path.join(folder, "home");
  fs.rmSync(home, { recursive: true });
  done.resolve();
  await until(() => share.mock.callCount(), "the end of the download");
  await share.mock.calls[0].result;
  assert.equal(fs.existsSync(home), false);
});

test("Logs says at the start if the service is used, or why not", async (t) => {
  const { model, warn, newModel } = await setup(t);
  await model.startCuda();
  service.die();
  await until(
    () => service.connects === 2 && model.cuda.ready,
    "a restart, which says nothing new"
  );
  fs.rmSync(path.join(folder, "home"), { recursive: true });
  const next = newModel();
  await next.cuda.select("kiita");
  t.mock.method(next.cleanup, "hasRuntime", async () => true);
  await next.startCuda();
  await next.cuda.close();
  assert.deepEqual(
    warn.mock.calls
      .map(({ arguments: [message, details] }) => [message, details])
      .filter(([message]) => /modelkettle/.test(message)),
    [
      ["Speech uses modelkettle", { version: "0.3.0", device: "cuda" }],
      ["Speech does not use modelkettle", { error: "It is not installed." }],
    ]
  );
});

test("the timing log says what the service used", async (t) => {
  const { model, sound } = await setup(t);
  const file = path.join(folder, "logs", "dictation-timing.jsonl");
  await model.transcribe(sound, { recordingId: crypto.randomUUID() });
  await until(() => fs.existsSync(file) && fs.statSync(file).size, "the line");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).serviceDevice, "cuda");
});

test("no clean-up and no download deletes the file that turns the service on", async (t) => {
  const { model, cuda, cleanup, newModel } = await setup(t, { model: "damaged" });
  service.isBroken = true;
  await model.startCuda();
  assert.equal(downloads.length, 1, "a new model file");
  await cuda.select("parakeet");
  await cuda.select("kiita");
  await cleanup.remove();
  await cleanup.removeOldVersions();
  await cuda.close();
  assert.ok(newModel().cuda instanceof ServiceSpeech);
});

test("a service with Vulkan: our own program does the work, and does not go back", async (t) => {
  const { model, cuda, sound, logged } = await setup(t);
  service.lines = () => ['{"device":null}', '{"device":"vulkan"}'];
  assert.equal((await model.transcribe(sound)).text, "text");
  assert.equal(service.jobs.length, 0);
  assert.deepEqual(logged(), ["Speech does not use modelkettle"]);
  await cuda.stop();
  assert.equal((await model.transcribe(sound)).text, "text");
  assert.equal(service.connects, 1);
});

test("the service changes to Vulkan in a job: it still writes this sound, and our own program the next one", async (t) => {
  const { model, cuda, sound } = await setup(t);
  await model.startCuda();
  service.answer = async () => {
    service.held.write('{"device":"vulkan"}\n');
    await until(() => cuda.device === "vulkan", "the change");
    // A new recording starts while the text of the last one is on its way.
    await model.warm(true);
    await new Promise(setImmediate);
    return service.text;
  };
  assert.equal((await model.transcribe(sound)).text, "Service.");
  assert.deepEqual(service.jobs, ["live"]);
  assert.equal(spawned.length, 0, "no change in a job");
  await model.warm(true);
  assert.equal((await model.transcribe(sound)).text, "text");
  assert.equal((await model.transcribe(sound)).text, "text");
  assert.deepEqual(service.jobs, ["live"], "the service gets no other sound");
  assert.equal(ownFinals().length, 2);
  assert.deepEqual([service.connects, spawned.length], [1, 1]);
});

test("while the CUDA files are missing, the service goes on with Vulkan, and after it our own program", async (t) => {
  const { model, cleanup, sound } = await setup(t);
  service.lines = () => ['{"device":null}', '{"device":"vulkan"}'];
  cleanup.hasRuntime.mock.mockImplementation(async () => false);
  const done = Promise.withResolvers();
  t.mock.method(cleanup, "installRuntimeFiles", () => done.promise);
  await model.startCuda();
  await model.warm(true);
  assert.equal((await model.transcribe(sound)).text, "Service.");
  cleanup.hasRuntime.mock.mockImplementation(async () => true);
  done.resolve();
  await model.warm(true);
  assert.equal((await model.transcribe(sound)).text, "text");
  assert.deepEqual([service.connects, spawned.length], [1, 1]);
});

test("a service with Vulkan ends while the CUDA files download: nothing stops our own program", async (t) => {
  const { model, cuda, cleanup, sound } = await setup(t);
  service.lines = () => ['{"device":"vulkan"}'];
  cleanup.hasRuntime.mock.mockImplementation(async () => false);
  const done = Promise.withResolvers();
  t.mock.method(cleanup, "installRuntimeFiles", () => done.promise);
  await model.startCuda();
  service.isBroken = true;
  service.die();
  await until(() => service.connects === 2, "the restart");
  cleanup.hasRuntime.mock.mockImplementation(async () => true);
  done.resolve();
  await until(() => cuda.ready, "our own program");
  await model.warm(true);
  assert.equal((await model.transcribe(sound)).text, "text");
  assert.equal(spawned.length, 1);
});

for (const [when, device] of [
  ["at the start", "vulkan"],
  ["later", "cuda"],
])
  test(`without room for our own program, the service with Vulkan is better than no text: ${when}`, async (t) => {
    const { model, cuda, sound } = await setup(t);
    service.lines = () => [`{"device":"${device}"}`];
    const own = t.mock.method(Object.getPrototypeOf(ServiceSpeech.prototype), "start", async () => {
      throw new Error("Not enough free NVIDIA memory for speech.");
    });
    await model.startCuda().catch(() => {});
    service.lines = () => ['{"device":"vulkan"}'];
    if (device === "cuda") service.held.write('{"device":"vulkan"}\n');
    await until(() => cuda.device === "vulkan", "Vulkan");
    await model.warm(true).catch(() => {});
    await until(() => own.mock.callCount() && !model.cudaStart, "our own program has no room");
    assert.equal((await model.transcribe(sound)).text, "Service.");
    await model.warm(true);
    assert.equal((await model.transcribe(sound)).text, "Service.");
    assert.equal(own.mock.callCount(), 1, "it is not tried again");
  });

test("our own program can't start with a damaged CUDA file: after the repair it does the work", async (t) => {
  const { model, cuda, cleanup, sound } = await setup(t);
  service.lines = () => ['{"device":"vulkan"}'];
  const own = t.mock.method(Object.getPrototypeOf(ServiceSpeech.prototype), "start", async () => {
    cuda.problem = "runtime";
    throw new Error("CUDA speech startup failed.");
  });
  cleanup.checkRuntime.mock.mockImplementation(async () => {
    cleanup.hasRuntime.mock.mockImplementation(async () => false);
    return true;
  });
  const done = Promise.withResolvers();
  t.mock.method(cleanup, "installRuntimeFiles", () => done.promise);
  await model.warm(true);
  assert.equal((await model.transcribe(sound)).text, "Service.");
  cleanup.hasRuntime.mock.mockImplementation(async () => true);
  own.mock.restore();
  done.resolve();
  await until(() => !cuda.takesVulkan, "the end of the download");
  await model.warm(true);
  assert.equal((await model.transcribe(sound)).text, "text");
});

test("on trial, the service with Vulkan writes the first text, and then our own program", async (t) => {
  const { model, cuda, cleanup, sound } = await setup(t);
  service.lines = () => ['{"device":"vulkan"}'];
  cleanup.hasRuntime.mock.mockImplementation(async () => false);
  t.mock.method(cleanup, "installRuntimeFiles", () => new Promise(() => {}));
  await model.startCuda();
  cuda.trial = true;
  cleanup.hasRuntime.mock.mockImplementation(async () => true);
  await model.warm(true);
  assert.equal((await model.transcribe(sound)).text, "Service.");
  assert.equal(cuda.trial, false);
  await model.warm(true);
  assert.equal((await model.transcribe(sound)).text, "text");
});

test("the waiting FFmpeg makes the right sound, also after a change to our own program and back", async (t) => {
  const { model, cuda } = await setup(t);
  const { webm, sound } = newRecording();
  const own = [];
  const { decode } = CudaSpeech.prototype;
  t.mock.method(CudaSpeech.prototype, "decode", function (pcm, terms, isDraft, live) {
    if (!isDraft) own.push(pcm);
    return decode.call(this, pcm, terms, isDraft, live);
  });
  await model.startCuda();
  const worker = model.getWorker(cuda.directory, true);
  assert.deepEqual(await writeRecording(model, webm), { text: "Service.", ffmpegWaited: true });
  // The next FFmpeg starts 2 s after a text, so before each change.
  await new Promise((resolve) => setTimeout(resolve, 2500));

  service.held.write('{"device":"vulkan"}\n');
  await until(() => cuda.device === "vulkan", "Vulkan");
  await model.warm(true);
  assert.deepEqual(await writeRecording(model, webm), { text: "text", ffmpegWaited: true });
  await new Promise((resolve) => setTimeout(resolve, 2500));

  const start = t.mock.method(CudaSpeech.prototype, "start", async () => {
    throw new Error("Not enough free NVIDIA memory for speech.");
  });
  spawned[0].kill();
  await until(() => start.mock.callCount() && !model.cudaStart, "our own program has no room");
  assert.deepEqual(await writeRecording(model, webm), { text: "Service.", ffmpegWaited: true });

  assert.ok(model.worker === worker, "one worker for all three");
  assert.deepEqual([service.sounds.length, own.length], [2, 1]);
  for (const heard of service.sounds) assert.ok(heard.equals(sound), "16-bit samples");
  assert.ok(own[0].equals(toFloat(sound)), "float samples");
});

test("a cancel while the service writes starts a new worker at once", async (t) => {
  const { model, cuda } = await setup(t);
  const { webm } = newRecording();
  const answer = Promise.withResolvers();
  service.answer = (count) => (count === 1 ? answer.promise : service.text);
  await model.startCuda();
  const first = model.getWorker(cuda.directory, true);
  const live = model.startRecording(true);
  await live.write(webm);
  const cancelled = assert.rejects(live.finish());
  await until(() => service.jobs.length, "the job");
  live.cancel();
  await cancelled;
  await model.queue;
  await new Promise(setImmediate);
  assert.ok(model.worker && model.worker !== first, "a new worker");
  answer.resolve(service.text);
  assert.deepEqual(await writeRecording(model, webm), { text: "Service.", ffmpegWaited: true });
  assert.equal(spawned.length, 0);
});

test("the stop before an update also reaches the worker's FFmpeg when the service writes", async (t) => {
  const { newModel } = await setup(t);
  setUserDataDir(folder);
  let app;
  t.mock.method(LocalSpeechModel.prototype, "getStatus", function () {
    app = this;
  });
  newModel(() => {
    localModel.getLocalModelStatus();
    return app;
  });
  t.mock.method(app.cleanup, "hasRuntime", async () => true);
  t.mock.method(app.cleanup, "checkRuntime", async () => false);
  await app.cuda.select("kiita");
  await app.startCuda();
  const worker = app.getWorker(app.cuda.directory, true);
  t.after(() => app.retireWorker(""));
  let isStopped = false;
  worker.on("message", (reply) => (isStopped ||= !!reply.ffmpegStopped));
  await localModel.stopGpuSpeech();
  assert.ok(isStopped, "the worker's FFmpeg");
  await until(() => service.held.destroyed, "the end of our connection");
  assert.equal(spawned.length, 0);
});

test("our own program finishes its work before it ends, and nothing starts again", async (t) => {
  const { model, cuda, sound } = await setup(t);
  service.isBroken = true;
  fs.writeFileSync(path.join(folder, "hold"), "300");
  const text = model.transcribe(sound);
  await until(() => ownFinals().length, "the work");
  await cuda.stop();
  assert.match(fs.readFileSync(path.join(folder, "work"), "utf8"), /kiita ended\n$/, "no kill");
  assert.equal((await text).text, "text");
  assert.equal(model.cudaStart, null, "a stop is no loss");
});

test("each recording start sends a silent job, which the final text does not wait for", async (t) => {
  const { model, sound } = await setup(t);
  await model.startCuda();
  service.answer = async (_, priority) => priority === "live" && service.text;
  await model.warm(true);
  await until(() => service.jobs.length, "the silent job");
  assert.equal((await model.transcribe(sound)).text, "Service.");
  assert.deepEqual(service.jobs, ["interactive", "live"]);
});

test("a service that ends right after it loaded the model does not count as ready", async (t) => {
  const { model, cuda, sound } = await setup(t);
  const { stat } = fs.promises;
  const { mock } = t.mock.method(fs.promises, "stat", async (...args) => {
    service.isBroken = true;
    service.die();
    await new Promise((resolve) => setTimeout(resolve, 50));
    mock.restore();
    return stat(...args);
  });
  await model.startCuda();
  assert.equal(cuda.service, null);
  assert.equal((await model.transcribe(sound)).text, "text");
});

test("after a close, a start opens no hold", async (t) => {
  const { model, cuda } = await setup(t);
  const { connect } = service;
  const hold = t.mock.method(cuda, "hold");
  service.connect = async (options) => {
    await cuda.close();
    return connect(options);
  };
  await assert.rejects(model.startCuda(), /was stopped/);
  assert.equal(hold.mock.callCount(), 1);
  assert.equal(service.held, undefined);
  assert.equal(spawned.length, 0);
});

test("on trial, the first text of the service counts, and a lost sound is not sent again", async (t) => {
  const { model, cuda, sound } = await setup(t);
  await model.startCuda();
  cuda.trial = true;
  assert.equal((await model.transcribe(sound)).text, "Service.");
  assert.equal(cuda.trial, false);
  cuda.trial = true;
  service.answer = async () => service.die();
  // Without Parakeet on the disk, the recording stays in Home.
  await assert.rejects(model.transcribe(sound));
  assert.equal(service.jobs.length, 2);
  assert.equal(service.connects, 1);
});

test("our own program gets the same sound as float samples, and the silence as it is", async (t) => {
  const { cuda } = await setup(t);
  const { SILENCE } = require("../../src/helpers/cudaSpeech");
  const own = t.mock.method(CudaSpeech.prototype, "decode", async () => "text");
  // A message between processes gives a Buffer that can start at any byte.
  const pcm = Buffer.alloc(5).subarray(1);
  pcm.writeInt16LE(16384, 0);
  pcm.writeInt16LE(-32768, 2);
  await cuda.decode(pcm, Buffer.from("Kiita"), false, true);
  await cuda.decode(SILENCE, Buffer.alloc(0), true, true);
  const [first, second] = own.mock.calls.map((call) => call.arguments);
  assert.equal(first[0].length, 8, "4 bytes for each sample");
  assert.deepEqual([first[0].readFloatLE(0), first[0].readFloatLE(4)], [0.5, -1]);
  assert.deepEqual(first.slice(1), [Buffer.from("Kiita"), false, true]);
  // assert.equal would print a diff of both sounds when it fails, which takes many GB.
  assert.ok(second[0] === SILENCE, "the silence as it is");
});

test("a service that does not come back: our own program also writes a recording that already runs", async (t) => {
  const { model, sound, logged } = await setup(t);
  await model.startCuda();
  const live = model.startRecording();
  const wav = fs.readFileSync(sound);
  await live.write(wav.subarray(0, 4000));
  service.isBroken = true;
  service.die();
  await until(() => spawned.length === 1, "our own program starts at once");
  await live.write(wav.subarray(4000));
  assert.equal((await live.finish()).text, "text");
  assert.deepEqual(ownFinals(), ['kiita final 8000 "Kiita"']);
  assert.equal(service.connects, 2, "one try, no wait for a second one");
  assert.equal(service.jobs.length, 0);
  assert.ok(logged().includes("Speech does not use modelkettle"));
});

test("a service that hangs at its start holds nobody for long", async (t) => {
  const { model, sound } = await setup(t);
  shorten(t, 20000);
  service.hangs = true;
  assert.equal((await model.transcribe(sound)).text, "text");
  assert.equal(service.connects, 1);
});

test("the start limit does not end a service that runs", async (t) => {
  const { model, cuda } = await setup(t);
  shorten(t, 20000);
  await model.startCuda();
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(cuda.ready, true);
  assert.equal(service.connects, 1);
});

for (const [name, answer] of [
  ["refuses a sound (400)", refused(400)],
  ["fails with a sound (500)", refused(500)],
  ["gives an answer that the app does not know", { status: 200, body: { text: "Other." } }],
  ["hangs in a job", null],
]) {
  test(`a service that ${name} does not get it again`, async (t) => {
    const { model, cuda, sound } = await setup(t);
    await model.startCuda();
    service.answer = async () => answer;
    const { timeout } = AbortSignal;
    t.mock.method(AbortSignal, "timeout", (ms) =>
      timeout.call(AbortSignal, ms === 60000 ? 300 : ms)
    );
    assert.equal((await model.transcribe(sound)).text, "text");
    assert.equal(service.jobs.length, 1);
    assert.equal(service.connects, 1);
    assert.equal(cuda.service, null);
  });
}

test("a refused sound does not end the service while our own program can't run yet", async (t) => {
  const { model, cleanup, sound } = await setup(t);
  cleanup.hasRuntime.mock.mockImplementation(async () => false);
  t.mock.method(cleanup, "installRuntimeFiles", () => new Promise(() => {}));
  await model.startCuda();
  service.answer = async () => refused(500);
  await assert.rejects(model.transcribe(sound), /refused 500/);
  assert.equal(service.jobs.length, 1, "the refused sound is not sent again");
  service.answer = async () => service.text;
  assert.equal((await model.transcribe(sound)).text, "Service.");
  assert.equal(service.connects, 1);
});

test("while our own program can't run yet, a service that died two times is asked again", async (t) => {
  const { model, cleanup, sound } = await setup(t);
  cleanup.hasRuntime.mock.mockImplementation(async () => false);
  t.mock.method(cleanup, "installRuntimeFiles", () => new Promise(() => {}));
  await model.startCuda();
  service.answer = async (count) => (count < 3 ? service.die() : service.text);
  assert.equal((await model.transcribe(sound)).text, "Service.");
  assert.equal(service.connects, 3);
  assert.equal(spawned.length, 0);
});

test("a full service gets the sound again after 2 seconds", async (t) => {
  const { model, sound, logged } = await setup(t);
  await model.startCuda();
  service.answer = async (count) => (count === 1 ? refused(429) : service.text);
  const start = performance.now();
  assert.equal((await model.transcribe(sound)).text, "Service.");
  assert.ok(performance.now() - start > 1900);
  assert.deepEqual(service.jobs, ["live", "live"]);
  assert.deepEqual(logged(), [], "that is no failure");
});

test("when our own program can't start, the next start asks the service again", async (t) => {
  const { model, cuda, sound } = await setup(t);
  service.isBroken = true;
  const own = t.mock.method(Object.getPrototypeOf(ServiceSpeech.prototype), "start", async () => {
    throw new Error("Not enough free NVIDIA memory for speech.");
  });
  await assert.rejects(model.transcribe(sound), /memory/);
  assert.equal(own.mock.callCount(), 1);
  service.isBroken = false;
  assert.equal((await model.transcribe(sound)).text, "Service.");
  assert.equal(cuda.ready, true);
});

test("a lost service is started again without a look at our CUDA files", async (t) => {
  const { model, cuda, cleanup, sound } = await setup(t);
  await model.startCuda();
  const reads = cleanup.checkRuntime.mock;
  const before = reads.callCount();
  // Two losses without a text between: the second one waits for the next recording.
  service.die();
  await until(() => service.connects === 2 && cuda.ready, "the first restart");
  service.die();
  await until(() => !cuda.ready, "the second loss");
  await model.warm(true);
  assert.equal((await model.transcribe(sound)).text, "Service.");
  assert.equal(service.connects, 3);
  assert.equal(reads.callCount(), before, "1.4 GB are not read");
});

test("the service answers 409: we check our model file, and give it once more", async (t) => {
  // Our own file is damaged too.
  const { model, cuda } = await setup(t, { model: "damaged" });
  service.refuses = () =>
    fs.readFileSync(cuda.sharedModel, "utf8") === "model" ? null : refused(409);
  await model.startCuda();
  assert.equal(service.connects, 2);
  assert.equal(downloads.length, 1);
  assert.equal(spawned.length, 0);
  assert.equal(fs.readFileSync(cuda.model, "utf8"), "model");
  assert.equal(fs.statSync(cuda.sharedModel).ino, fs.statSync(cuda.model).ino, "the same file");
  assert.deepEqual(fs.readdirSync(path.dirname(cuda.sharedModel)), [path.basename(cuda.model)]);
});

test("a wrong file of another app goes away, and a second 409 starts our own program", async (t) => {
  const { model, cuda, sound } = await setup(t);
  fs.mkdirSync(path.dirname(cuda.sharedModel), { recursive: true });
  fs.writeFileSync(cuda.sharedModel, "wrong");
  service.refuses = () => refused(409);
  assert.equal((await model.transcribe(sound)).text, "text");
  assert.equal(service.connects, 2);
  assert.equal(downloads.length, 0, "ours was right");
  assert.equal(fs.readFileSync(cuda.sharedModel, "utf8"), "model");
});

for (const [name, checks, before, after] of [
  ["not for the file that the service just loaded", 0],
  ["when it was loaded before", 1, () => (service.lines = () => ['{"device":"cuda"}'])],
  [
    "when the service got a copy",
    1,
    ({ t }) => t.mock.method(fs.promises, "link", async () => Promise.reject(new Error("EXDEV"))),
  ],
  ["when it changed later", 1, null, ({ cuda }) => fs.utimesSync(cuda.model, 1, 1)],
]) {
  test(`only our own program needs a check of the model file: ${name}`, async (t) => {
    const app = await setup(t);
    const { model, cuda, sound } = app;
    const read = t.mock.method(fs, "createReadStream");
    const reads = () => read.mock.calls.filter((call) => call.arguments[0] === cuda.model).length;
    before?.({ ...app, t });
    await model.startCuda();
    assert.equal(cuda.ready, true);
    assert.equal(reads(), 0, "the service checks the file itself");
    after?.(app);
    service.isBroken = true;
    service.die();
    assert.equal((await model.transcribe(sound)).text, "text");
    assert.equal(reads(), checks);
  });
}

test("a card that needs minutes for its first start: the service still gets the sound", async (t) => {
  const { model, cuda, sound } = await setup(t);
  // As the real service: the processor starts only when a job waits.
  service.lines = () => ['{"device":null}', '{"device":null,"card_starts":true}'];
  service.answer = async () => {
    service.held.write('{"device":"cpu","card_starts":true}\n');
    return service.text;
  };
  await model.startCuda();
  assert.equal((await model.transcribe(sound)).text, "Service.");
  assert.equal(cuda.ready, true);
});

test("lines that the app does not know change nothing", async (t) => {
  const { model, cuda, cleanup } = await setup(t);
  const check = t.mock.method(cleanup, "checkCard", () => {});
  service.lines = () => ['{"news":1}', '{"device":null}', "no JSON", "null", '{"device":"cpu"}'];
  await model.startCuda();
  assert.equal(cuda.ready, true);
  service.held.write('{"device":"cuda"}\n{"news":2}\n{"dev');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(check.mock.callCount(), 0);
  service.held.write('ice":"cpu"}\n');
  await until(() => check.mock.callCount(), "the service lost the card, so Qwen is checked too");
  assert.equal(cuda.ready, true);
  service.held.write('{"device":"cuda"}\n{"dev');
  service.die();
  await until(() => service.connects === 2, "a line that ends in the middle is no error");
});

test("a damaged CUDA file: speech waits for nothing, one line in Logs, and the next start reads nothing", async (t) => {
  const { model, cuda, cleanup, logged, newModel } = await setup(t);
  const hashes = { ...RUNTIME_HASHES };
  t.after(() => Object.assign(RUNTIME_HASHES, hashes));
  const files = [...Object.keys(hashes), "ggml-cpu-x64.dll"];
  const fill = () =>
    files.forEach((name) => fs.writeFileSync(path.join(cleanup.directory, name), name));
  for (const name of Object.keys(hashes)) RUNTIME_HASHES[name] = sha256(name);
  cleanup.hasRuntime.mock.restore();
  cleanup.checkRuntime.mock.restore();
  fill();
  fs.writeFileSync(path.join(cleanup.directory, "cublas64_12.dll"), "damaged");
  const read = t.mock.method(fs, "createReadStream");
  const isShared = () => fs.readdirSync(cuda.sharedCuda).length;

  // The download does not end before the app does.
  const install = t.mock.method(cleanup, "installRuntimeFiles", () => new Promise(() => {}));
  await model.startCuda();
  assert.equal(cuda.ready, true, "with Vulkan");
  assert.equal(install.mock.callCount(), 1, "the repair runs in the background");
  assert.deepEqual(logged(), ["A CUDA file is damaged"]);
  assert.equal(isShared(), 0, "the service gets none of the files");
  service.die();
  await until(() => service.connects === 2 && cuda.ready, "a loss during the download");

  // The next app start.
  await cuda.close();
  read.mock.resetCalls();
  const next = newModel();
  await next.cuda.select("kiita");
  t.after(() => next.cuda.close());
  const done = Promise.withResolvers();
  let stopped;
  const repair = t.mock.method(next.cleanup, "installRuntimeFiles", async () => {
    await done.promise;
    stopped = await next.cleanup.stopSpeech();
    fs.rmSync(cleanup.directory, { recursive: true });
    fs.mkdirSync(cleanup.directory);
    fill();
    next.cleanup.damaged = false;
  });
  await next.startCuda();
  assert.equal(read.mock.callCount(), 0);
  assert.equal(repair.mock.callCount(), 1);
  assert.equal(logged().filter((line) => line === "A CUDA file is damaged").length, 1);
  done.resolve();
  await until(() => isShared() === 4, "the service gets the new files");
  assert.equal(stopped, false, "the service does not have our files open");
  assert.equal(next.cuda.ready, true);

  // And the start after that has nothing to read or to load.
  await next.cuda.close();
  read.mock.resetCalls();
  const last = newModel();
  await last.cuda.select("kiita");
  t.after(() => last.cuda.close());
  const again = t.mock.method(last.cleanup, "installRuntimeFiles", async () => {});
  await last.startCuda();
  assert.equal(read.mock.callCount(), 0);
  assert.equal(again.mock.callCount(), 0);
});
