const test = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pcm16Mono16kWav } = require("./harness/wavFixtures");
const { installElectronStub, setUserDataDir } = require("./harness/electronStub");
installElectronStub();

// The programs and the card are made up, everything between them is the app's code.
let folder;
const card = (value) => fs.writeFileSync(path.join(folder, "card"), String(value));
const { spawn } = childProcess;
const spawned = [];
childProcess.spawn = (file, args, options) => {
  const kind = path.basename(file) === "kiita.exe" ? "kiita" : "qwen";
  const now = fs.readFileSync(path.join(folder, "card"), "utf8");
  const script = path.join(__dirname, "harness", "fakeCard.js");
  const child = spawn(process.execPath, [script, kind, folder, now, ...args], options);
  spawned.push({ kind, child });
  return child;
};
require("../../src/helpers/gpuMemory").nvidiaMemory = async () => new Map([["GPU-1", 6000]]);
// The model file of these tests has the right checksum.
const source = fs.readFileSync(require.resolve("../../src/helpers/cudaSpeech"), "utf8");
const [, checksum] = /const CHECKSUM = "(\w+)"/.exec(source);
const right = crypto.createHash("sha256").update("model").digest("hex");
const { createHash } = crypto;
crypto.createHash = (name) => {
  const hash = createHash(name);
  const digest = hash.digest.bind(hash);
  hash.digest = (encoding) => {
    const value = digest(encoding);
    return value === right ? checksum : value;
  };
  return hash;
};
const { LocalSpeechModel } = require("../../src/helpers/localModel");

const until = async (check, what) => {
  const end = Date.now() + 10000;
  while (!(await check())) {
    assert.ok(Date.now() < end, `too late: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const starts = (kind) => spawned.filter((program) => program.kind === kind).length;
const works = (kind) =>
  fs
    .readFileSync(path.join(folder, "work"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith(kind))
    .map((line) => line.slice(kind.length + 1));

async function setup(t) {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "card-reset-"));
  setUserDataDir(folder);
  spawned.length = 0;
  card(1);
  fs.writeFileSync(path.join(folder, "work"), "");
  const { platform, arch } = process;
  Object.defineProperty(process, "platform", { value: "win32" });
  Object.defineProperty(process, "arch", { value: "x64" });
  const model = new LocalSpeechModel(folder);
  Object.defineProperty(process, "platform", { value: platform });
  Object.defineProperty(process, "arch", { value: arch });
  const { cuda, cleanup } = model;
  const warn = t.mock.fn();
  model.logger = cuda.logger = cleanup.logger = { info() {}, warn, error: warn };
  model.getDictionary = () => ["Kiita", "Qwen"];
  t.mock.method(model.gpu, "warm", () => {});
  t.mock.method(cleanup, "checkGpu", async () => ({}));
  t.mock.method(cleanup, "checkRuntime", async () => false);
  t.mock.method(cleanup, "hasRuntime", async () => true);
  t.mock.method(cleanup, "isInstalled", async () => true);
  t.mock.method(cleanup, "start", (signal) =>
    cleanup.launch(
      { cwd: folder, env: process.env, windowsHide: true, signal },
      { id: "CUDA0", name: "Card" }
    )
  );
  t.mock.method(fs.promises, "copyFile", async () => {});
  fs.mkdirSync(cleanup.directory, { recursive: true });
  fs.mkdirSync(cuda.directory, { recursive: true });
  fs.writeFileSync(cuda.model, "model");
  await cuda.select("kiita");
  t.after(async () => {
    cuda.controller.abort();
    await Promise.all([cuda.close(), cleanup.shutdown()]);
    await model.retireWorker("");
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 8 });
  });
  await model.startCuda();
  const sound = path.join(folder, "sound.wav");
  fs.writeFileSync(sound, pcm16Mono16kWav(Array(8000).fill(1000)));
  const logged = () => warn.mock.calls.map((call) => call.arguments);
  return { model, cuda, cleanup, sound, logged };
}

test("a recording start finds the lost card, and a very short dictation still gets its text", async (t) => {
  const { model, cuda, sound, logged } = await setup(t);
  card(2);
  await model.warm(true);
  assert.equal(cuda.ready, true, "an idle program does not notice the reset");
  // The user has already released the key.
  assert.equal((await model.transcribe(sound)).text, "text");
  assert.equal(starts("kiita"), 2);
  assert.equal(works("kiita")[0], 'draft 16000 "Kiita\\nQwen"');
  assert.equal(logged().length, 1);
  const [message, details] = logged()[0];
  assert.equal(message, "Speech stopped and was started again");
  assert.equal(details.reason, "check-exit", "the log says that the silent job found it");
});

test("each new recording can restart Kiita, also after a cancel and without a text between", async (t) => {
  const { model, cuda, logged } = await setup(t);
  for (const reset of [2, 3, 4]) {
    card(reset);
    // The user cancels this recording, so no sound comes.
    await model.warm(true);
    await until(() => starts("kiita") === reset && cuda.ready, `restart ${reset}`);
  }
  assert.equal(logged().length, 3, "one line for each");
});

test("a card that always fails starts Kiita only with a recording", async (t) => {
  const { model, cuda, sound } = await setup(t);
  card("broken");
  const { readFileSync } = fs;
  // Each new program gets another card than the one it works on.
  t.mock.method(fs, "readFileSync", (file, ...rest) =>
    file === path.join(folder, "card") ? "other" : readFileSync(file, ...rest)
  );
  await model.warm(true);
  await until(() => starts("kiita") === 2 && cuda.ready, "the restart for the recording");
  await assert.rejects(model.transcribe(sound), /stopped/);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(starts("kiita"), 3, "one restart for the recording, one for its sound, and no more");
});

test("a sound that is lost with the program goes to the new one, but only once", async (t) => {
  const { model, cuda, sound, logged } = await setup(t);
  // Without a recording start before it: Retry, Upload or a later part of a long recording.
  card(2);
  assert.equal((await model.transcribe(sound)).text, "text");
  assert.equal(works("kiita").filter((line) => line.startsWith("final")).length, 2);
  assert.equal(starts("kiita"), 2);
  assert.equal(logged()[0][1].reason, "exit");
  // Two more resets: the recording start finds the first one, its sound the second one.
  card(3);
  await model.warm(true);
  await until(() => starts("kiita") === 3 && cuda.ready, "the restart");
  card(4);
  assert.equal((await model.transcribe(sound)).text, "text");
  assert.equal(logged().length, 3);
});

test("after a cancel or a quit, nothing starts and nothing is logged", async (t) => {
  const { model, cuda, sound, logged } = await setup(t);
  await model.warm(true);
  const live = model.startRecording();
  live.cancel();
  await assert.rejects(live.finish(), { name: "AbortError" });
  assert.equal((await model.transcribe(sound)).text, "text");
  fs.writeFileSync(path.join(folder, "hold"), "");
  const lost = assert.rejects(model.transcribe(sound), /stopped/);
  const finals = () => works("kiita").filter((line) => line.startsWith("final")).length;
  await until(() => finals() === 2, "Kiita works on the second sound");
  cuda.controller.abort();
  await cuda.close();
  await lost;
  await assert.rejects(model.transcribe(sound), { name: "AbortError" });
  assert.equal(starts("kiita"), 1, "the lost sound starts nothing");
  assert.equal(logged().length, 0);
});

test("after the reset, Qwen is checked with a real request before any dictation", async (t) => {
  const { model, cleanup } = await setup(t);
  cleanup.warm();
  await cleanup.starting;
  const { url, key } = cleanup.connection;
  card(2);
  const health = await fetch(url + "/v1/models", { headers: { Authorization: "Bearer " + key } });
  assert.equal(health.status, 200, "the broken Qwen looks healthy");
  assert.equal(cleanup.isReady(), true);
  // A phone dictation without words: nothing asks Qwen.
  await model.warm(true);
  await until(() => !cleanup.isReady(), "Qwen is not used until it answers");
  await until(() => cleanup.isReady(), "Qwen is back without a minute of waiting");
  assert.equal(starts("qwen"), 2);
  assert.equal(starts("kiita"), 2);
});

test("only the first start after a lost card comes at once, then Qwen waits a minute", async (t) => {
  const { model, cleanup } = await setup(t);
  cleanup.warm();
  await cleanup.starting;
  cleanup.start.mock.mockImplementation(async () => {
    throw new Error("The card is not back yet.");
  });
  const starting = cleanup.start.mock.callCount();
  card(2);
  await model.warm(true);
  await until(() => cleanup.start.mock.callCount() > starting && cleanup.retries, "a failed start");
  assert.equal(cleanup.start.mock.callCount(), starting + 1);
  const wait = cleanup.retryAt - Date.now();
  assert.ok(wait > 55000 && wait <= 60000, `the next one in ${wait} ms`);
});

const hold = (ms) => fs.writeFileSync(path.join(folder, "hold"), ms);
const timed = async (ending) => {
  const start = performance.now();
  await ending;
  return performance.now() - start;
};

test("Kiita finishes its work before it ends", async (t) => {
  const { model, cuda, sound } = await setup(t);
  hold("300");
  const text = model.transcribe(sound);
  await until(() => works("kiita").length, "the work");
  await cuda.close();
  assert.equal(works("kiita").at(-1), "ended", "no kill");
  assert.equal((await text).text, "text");
});

test("a Kiita that hangs in its work is killed after 1.5 seconds, one that loads at once", async (t) => {
  const { model, cuda, sound } = await setup(t);
  hold("");
  const lost = assert.rejects(model.transcribe(sound), /stopped/);
  await until(() => works("kiita").length, "the work");
  const ms = await timed(cuda.stop());
  assert.ok(ms > 1400 && ms < 2900, `${ms} ms`);
  await lost;
  assert.equal(spawned[0].child.signalCode, "SIGTERM");

  fs.writeFileSync(path.join(folder, "loads"), "");
  const start = assert.rejects(model.startCuda());
  await until(() => works("kiita").at(-1) === "loads", "the second start");
  assert.ok((await timed(cuda.stop())) < 1400, "nothing reads its input yet");
  await start;
});

test("a stop in the moment when Kiita gets ready ends it", async (t) => {
  const { model, cuda } = await setup(t);
  await cuda.stop();
  const read = cuda.read.bind(cuda);
  let stopped;
  t.mock.method(cuda, "read", async (limit) => {
    const line = await read(limit);
    stopped = cuda.stop();
    return line;
  });
  await assert.rejects(model.startCuda(), /startup failed/);
  await stopped;
  assert.equal(cuda.ready, false, "not ready without a program");
  await cuda.stop();
});

test("Qwen can drop its open request before it is killed", async (t) => {
  const { cleanup } = await setup(t);
  const clean = (options) => cleanup.clean("Clean up.", "send the report", options);
  const dropped = () => works("qwen").filter((line) => line === "dropped").length;
  const requests = () => works("qwen").filter((line) => line === "request").length;
  const start = async () => {
    fs.rmSync(path.join(folder, "hold"), { force: true });
    cleanup.warm();
    await cleanup.starting;
    assert.equal(await clean(), "text");
    hold("");
  };
  await start();
  const before = requests();
  const open = assert.rejects(clean(), { name: "AbortError" });
  await until(() => requests() > before, "the request");
  await Promise.all([cleanup.stop(), open]);
  assert.equal(dropped(), 1, "before the kill");

  // The phone has just cancelled its request, and Qwen still works on it.
  await start();
  const cancel = new AbortController();
  const last = requests();
  const cancelled = assert.rejects(clean({ cancel: cancel.signal }), { name: "AbortError" });
  await until(() => requests() > last, "the request of the phone");
  cancel.abort();
  await cancelled;
  await new Promise((resolve) => setTimeout(resolve, 1600));
  await cleanup.stop();
  assert.equal(dropped(), 2, "also after a cancel");

  await start();
  assert.ok((await timed(cleanup.stop())) < 1400, "without a request it ends at once");
});

test("a reset while both models load: the next recording finds Kiita, and Qwen tries again", async (t) => {
  const { model, cuda, cleanup, sound } = await setup(t);
  await cuda.stop();
  spawned.length = 0;
  cleanup.warm();
  const starting = model.startCuda();
  await until(() => starts("kiita") && starts("qwen"), "both start");
  card(2);
  await Promise.all([starting, cleanup.starting]);
  assert.equal(cuda.ready, true, "Kiita had no work after the reset");
  assert.equal(cleanup.connection ?? null, null, "Qwen's first request fails");
  assert.ok(cleanup.retryAt > Date.now(), "Qwen comes back by its normal retry");
  await model.warm(true);
  assert.equal((await model.transcribe(sound)).text, "text");
  assert.equal(starts("kiita"), 2);
  assert.ok(cleanup.retryAt > Date.now(), "the loss of Kiita does not change that");
});

test("a restart checks the model file again only if it changed or the start failed", async (t) => {
  const { model, cuda } = await setup(t);
  const read = t.mock.method(fs, "createReadStream");
  const checks = async () => {
    const before = read.mock.callCount();
    await cuda.prepare();
    return read.mock.callCount() - before;
  };
  assert.equal(await checks(), 0, "the same file in the same run");
  const time = new Date(1e12);
  fs.utimesSync(cuda.model, time, time);
  assert.equal(await checks(), 1, "another change time");
  assert.equal(await checks(), 0);
  fs.writeFileSync(cuda.model + ".new", "model");
  fs.utimesSync(cuda.model + ".new", time, time);
  fs.renameSync(cuda.model + ".new", cuda.model);
  assert.equal(await checks(), 1, "another file with the same size and time");
  await cuda.stop();
  t.mock.method(cuda, "start", async () => {
    throw new Error("CUDA speech startup failed.");
  });
  const before = read.mock.callCount();
  await assert.rejects(model.startCuda(), /startup failed/);
  assert.equal(read.mock.callCount(), before, "a restart does not read it");
  assert.equal(await checks(), 1, "after a failed start");
});
