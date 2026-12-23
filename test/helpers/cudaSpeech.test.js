const test = require("node:test");
const { EventEmitter } = require("node:events");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { CudaSpeech, MODEL, REVISION } = require("../../src/helpers/cudaSpeech");
const { LocalSpeechModel } = require("../../src/helpers/localModel");

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cuda-speech-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // Only Windows x64 has these parts. Build them on every system.
  const { platform, arch } = process;
  Object.defineProperty(process, "platform", { value: "win32" });
  Object.defineProperty(process, "arch", { value: "x64" });
  const model = new LocalSpeechModel(dir);
  Object.defineProperty(process, "platform", { value: platform });
  Object.defineProperty(process, "arch", { value: arch });
  t.mock.method(model.cleanup, "checkGpu", async () => ({}));
  t.mock.method(model.gpu, "warm", () => {});
  model.getDictionary = () => [];
  return model;
}

function fakeWorker(t, model, send) {
  const worker = new EventEmitter();
  worker.ref = worker.unref = () => {};
  worker.channel = { ref() {}, unref() {} };
  worker.kill = t.mock.fn();
  worker.send = t.mock.fn((message) => send(worker, message));
  t.mock.method(model, "getWorker", () => (model.worker = worker));
  return worker;
}

test("a PC without a supported card keeps Parakeet, also after Kiita was used", async (t) => {
  const model = await setup(t);
  model.cleanup.checkGpu.mock.mockImplementation(async () => ({ unsupported: "driver" }));
  const prepare = t.mock.method(model.cuda, "prepare", async () => {});
  const files = t.mock.method(model, "installFiles", async () => {});
  await model.cuda.select("kiita");
  await model.install();
  assert.equal(model.usesCuda, false);
  assert.equal(files.mock.callCount(), 1);
  assert.equal(prepare.mock.callCount(), 0);
});

test("the old model works until Kiita gave its first text", async (t) => {
  const model = await setup(t);
  const { cuda, gpu } = model;
  const saved = () => new CudaSpeech(model.userDataPath, model.cleanup).selected;
  t.mock.method(model, "installedModel", async () => ({ directory: "old", model: "parakeet" }));
  const downloaded = Promise.withResolvers();
  t.mock.method(cuda, "prepare", async () => {
    cuda.download = { bytes: 42, total: 100 };
    await downloaded.promise;
    cuda.download = null;
  });
  const started = Promise.withResolvers();
  t.mock.method(cuda, "start", async () => {
    await started.promise;
    cuda.ready = true;
  });
  const stop = t.mock.method(gpu, "stop", async () => {});
  let text = "";
  const decode = t.mock.method(model, "decode", async () => ({ text }));
  const source = async () => (await model.transcribe("file")).source ?? "parakeet";
  const turn = () => new Promise(setImmediate);

  const install = model.install();
  await turn();
  assert.deepEqual(await model.getStatus(), {
    state: "downloading",
    percent: 42,
    problem: undefined,
    usable: true,
    provider: "parakeet",
    retries: false,
  });
  assert.equal(model.cleanup.speechUsesRuntime(), true, "Remove must not take the files now");
  assert.equal(gpu.canStart(), true);
  assert.equal(await source(), "parakeet");

  // The old GPU model leaves the card only after the active recording.
  const recording = Promise.withResolvers();
  decode.mock.mockImplementationOnce(() => recording.promise);
  const active = model.transcribe("file");
  await turn();
  downloaded.resolve();
  await turn();
  assert.equal(stop.mock.callCount(), 0);
  recording.resolve({ text: "old" });
  await active;
  await turn();
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(gpu.canStart(), false, "Kiita gets the card");
  assert.equal(await source(), "parakeet");
  assert.equal((await model.getStatus()).state, "starting");

  started.resolve();
  assert.deepEqual(await install, {
    state: "ready",
    percent: undefined,
    problem: undefined,
    usable: false,
    provider: "kiita",
    retries: true,
  });
  assert.equal(await source(), "kiita");
  assert.equal(saved(), "parakeet", "silence proves nothing");
  text = "ok";
  assert.equal(await source(), "kiita");
  assert.equal(saved(), "kiita");
});

test("Kiita's first recording fails: the old model writes it, and Try again starts Kiita", async (t) => {
  const model = await setup(t);
  const { cuda } = model;
  t.mock.method(model, "installedModel", async () => ({ directory: "old" }));
  t.mock.method(cuda, "prepare", async () => {});
  t.mock.method(model.cleanup, "checkRuntime", async () => false);
  t.mock.method(cuda, "start", async () => {
    cuda.ready = true;
  });
  const decode = async (_input, _ffmpeg, _live, _signal, directory) => {
    if (directory === cuda.directory) {
      throw Object.assign(new Error("no text"), { code: "NO_TRANSCRIPT" });
    }
    return { text: "old" };
  };
  t.mock.method(model, "decode", decode);
  await model.install();
  assert.equal((await model.transcribe("file")).text, "old");
  assert.equal(cuda.ready, false);
  assert.deepEqual(await model.getStatus(), {
    state: "error",
    percent: undefined,
    problem: "runtime",
    usable: true,
    provider: "parakeet",
    retries: false,
  });

  await model.install();
  assert.equal(model.usesCuda, true);
  // A live recording is sent again as a whole, so its error has no code that says "no text".
  const live = model.startRecording().finish();
  await assert.rejects(live, (error) => !error.code && /first recording/.test(error.message));
  assert.equal((await model.transcribe("file")).text, "old");

  await cuda.select("kiita");
  cuda.ready = true;
  await assert.rejects(model.transcribe("file"), { code: "NO_TRANSCRIPT" });
  assert.equal(model.usesCuda, true, "after its first text, Kiita stays");
});

test("a new install gets only Kiita, and says what went wrong", async (t) => {
  const model = await setup(t);
  const { cuda } = model;
  const parakeet = t.mock.method(model, "installFiles", async () => assert.fail());
  const fetched = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 503 }));
  await assert.rejects(model.install(), /HTTP 503/);
  assert.match(fetched.mock.calls[0].arguments[0], /kiita-nano-gguf/);
  assert.equal(model.usesCuda, true);
  const status = await model.getStatus();
  assert.equal(status.state, "error");
  assert.equal(status.problem, "download");
  assert.equal(status.usable, false);
  t.mock.method(cuda, "prepare", async () => {});
  t.mock.method(cuda, "start", async () => {
    cuda.problem = "memory";
    throw new Error("Not enough free NVIDIA memory for speech.");
  });
  await assert.rejects(model.install(), /memory/);
  assert.equal((await model.getStatus()).problem, "memory");
  assert.equal(parakeet.mock.callCount(), 0);
});

test("a choice of Kiita that could not be saved waits for Try again", async (t) => {
  const model = await setup(t);
  t.mock.method(model.cuda, "select", async () => {
    throw new Error("ENOSPC");
  });
  t.mock.method(model.cleanup, "checkRuntime", async () => false);
  await assert.rejects(model.install(), /ENOSPC/);
  const { state, usable, retries } = await model.getStatus();
  assert.deepEqual({ state, usable, retries }, { state: "error", usable: false, retries: false });
  assert.equal(await model.warm(), false, "a dictation does not start it");
});

test("Kiita takes the place of Nano only when its model and the CUDA files are on the PC", async (t) => {
  const { cuda, cleanup, userDataPath } = await setup(t);
  await cuda.select("nano");
  assert.equal(new CudaSpeech(userDataPath, cleanup).selected, "parakeet");
  await fs.mkdir(path.dirname(cuda.oldModel));
  await fs.writeFile(cuda.oldModel, "model");
  assert.equal(new CudaSpeech(userDataPath, cleanup).selected, "parakeet");
  await fs.mkdir(cleanup.directory, { recursive: true });
  await fs.writeFile(cleanup.executable, "");
  assert.equal(new CudaSpeech(userDataPath, cleanup).selected, "kiita");
});

test("a download fetches the model and lets cleanup install the shared CUDA files", async (t) => {
  const { cuda, cleanup } = await setup(t);
  const fetched = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 503 }));
  const install = t.mock.method(cleanup, "installRuntime", async () => {});
  await assert.rejects(cuda.prepare(), /HTTP 503/);
  assert.match(fetched.mock.calls[0].arguments[0], /kiita-nano-gguf\/resolve\/3be067a8/);
  assert.equal(install.mock.callCount(), 0);
  // An older copy with wrong bytes is not trusted.
  await fs.mkdir(path.dirname(cuda.oldModel));
  await fs.writeFile(cuda.oldModel, "wrong bytes");
  await assert.rejects(cuda.prepare(), /HTTP 503/);
  assert.equal(fetched.mock.callCount(), 2);
  assert.equal(await fs.readFile(cuda.oldModel, "utf8"), "wrong bytes", "0.1.57 keeps its file");
});

test("Kiita receives the full saved list, refreshed between recordings", async (t) => {
  const model = await setup(t);
  let entries = Array.from({ length: 300 }, (_, i) => String(i));
  model.getDictionary = t.mock.fn(() => entries);
  t.mock.method(
    model,
    "decode",
    async (_input, _ffmpeg, _live, _signal, _dir, gpu, _timing, terms) => {
      assert.deepEqual(gpu, { cuda: true });
      assert.ok(terms.equals(Buffer.from(entries.join("\n"))));
      return { text: "ok" };
    }
  );
  model.cuda.selected = "kiita";
  model.cuda.ready = true;
  for (let i = 0; i < 2; i++) {
    const timing = {};
    const reply = await model.run("file", undefined, timing, true);
    assert.equal(reply.source, "kiita");
    assert.equal(reply.model, MODEL);
    assert.equal(reply.modelRevision, REVISION);
    assert.equal(timing.speechModel, reply.model);
    assert.equal(timing.speechRevision, reply.modelRevision);
    entries = [String(entries.length)];
  }
  assert.equal(model.getDictionary.mock.callCount(), 2);
});

test("a long first start holds a recording for 30 seconds, and a cancel ends the wait", async (t) => {
  const model = await setup(t);
  const { cuda } = model;
  cuda.selected = "kiita";
  t.mock.method(cuda, "prepare", async () => {});
  const started = Promise.withResolvers();
  const start = t.mock.method(cuda, "start", async () => {
    await started.promise;
    cuda.ready = true;
  });
  const idle = model.queue;
  const warm = model.warm();
  assert.equal(model.queue, idle, "the start does not hold the speech queue");
  const controller = new AbortController();
  const cancelled = model.transcribe("file", { signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waiting = model.transcribe("file");
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(29999);
  t.mock.timers.tick(1);
  await assert.rejects(waiting, /still starting/);
  assert.equal(start.mock.callCount(), 1, "the same start goes on");
  started.resolve();
  assert.equal(await warm, true);
});

test("a start does not hold a recording longer, also right after a stopped start", async (t) => {
  const model = await setup(t);
  const { cuda } = model;
  const gate = Promise.withResolvers();
  t.mock.method(cuda, "prepare", async () => {});
  t.mock.method(cuda, "start", async () => {
    await gate.promise;
    if (cuda.closing) throw new Error("GPU speech was stopped.");
    cuda.ready = true;
  });
  await cuda.select("kiita");
  const start = assert.rejects(model.startCuda(), /was stopped/);
  await new Promise(setImmediate);
  await cuda.close();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const text = assert.rejects(model.transcribe("file"), /still starting/);
  await new Promise(setImmediate);
  t.mock.timers.tick(30000);
  await text;
  gate.resolve();
  await start;
  await model.startCuda();
  assert.equal(cuda.ready, true);
});

test("a start that fails on a damaged CUDA file downloads it once and starts again", async (t) => {
  const model = await setup(t);
  const { cuda, cleanup } = model;
  await cuda.select("kiita");
  const check = t.mock.method(cleanup, "checkRuntime", async () => cleanup.damaged);
  let downloads = 0;
  t.mock.method(cuda, "prepare", async () => {
    if (!cleanup.damaged) return;
    downloads++;
    // The installer ends the program that uses the old files.
    await cleanup.stopSpeech();
    cleanup.damaged = false;
  });
  let failures = 2;
  t.mock.method(cuda, "start", async () => {
    if (cuda.closing) throw new Error("GPU speech was stopped.");
    if (failures-- > 0) throw new Error("CUDA speech startup failed.");
    cuda.ready = true;
  });
  await assert.rejects(model.startCuda(), /startup failed/);
  assert.equal(downloads, 0, "good files are not downloaded again");
  cuda.problem = undefined;
  check.mock.mockImplementation(async () => (cleanup.damaged = true));
  await model.startCuda();
  assert.equal(downloads, 1);
  assert.equal(cuda.ready, true);
  assert.equal(cuda.problem, undefined);
  // The program ended in a recording: look at the files before the next start.
  cuda.ready = false;
  cuda.problem = "runtime";
  await model.startCuda();
  assert.equal(downloads, 2);
  // Cleanup found the damage: it stops speech, puts the new files in place and starts it again.
  assert.equal(await cleanup.stopSpeech(), true);
  cleanup.damaged = false;
  cuda.ready = false;
  cleanup.startSpeech();
  await model.cudaStart;
  assert.equal(cuda.ready, true);
  assert.equal(downloads, 2);
});

test("a failed recording keeps its worker, and a late text keeps its own ID", async (t) => {
  const model = await setup(t);
  const late = Promise.withResolvers();
  t.mock.method(model.cuda, "decode", () => late.promise);
  t.mock.method(model, "retireWorker", async () => {});
  model.cuda.selected = "kiita";
  model.cuda.ready = true;
  const worker = fakeWorker(t, model, (worker) => {
    worker.emit("message", { cudaPcm: Buffer.alloc(1280), cudaId: 7 });
    worker.emit("message", { error: "FFmpeg failed" });
  });
  await assert.rejects(model.transcribe("file"), /FFmpeg failed/);
  worker.send = t.mock.fn();
  late.resolve("late");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(worker.send.mock.calls[0].arguments[0], { cudaResult: 7, text: "late" });
  assert.equal(worker.kill.mock.callCount(), 0);
  worker.send = () => worker.emit("message", { text: "ok" });
  assert.equal((await model.transcribe("file")).text, "ok");
});

test("a cancel leaves Kiita running", async (t) => {
  const model = await setup(t);
  model.cuda.selected = "kiita";
  model.cuda.ready = true;
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  t.mock.method(model.cuda, "decode", () => {
    started.resolve();
    return reply.promise;
  });
  const stop = t.mock.method(model.cuda, "stop");
  fakeWorker(t, model, (worker) => worker.emit("message", { cudaPcm: Buffer.alloc(1280) }));
  const controller = new AbortController();
  const run = model.transcribe("file", { signal: controller.signal });
  await started.promise;
  controller.abort();
  await assert.rejects(run, { name: "AbortError" });
  reply.resolve("late");
  assert.equal(stop.mock.callCount(), 0);
  assert.equal(model.cuda.ready, true, "the next recording needs no new start");
  assert.equal(model.cuda.problem, undefined);
});

// A running program: `line` is its next answer, undefined when it has ended.
function running(t, cuda, line) {
  const child = { stdin: { write: t.mock.fn() }, kill: t.mock.fn() };
  Object.assign(cuda, { child, ready: true, lines: { next: async () => ({ value: line }) } });
  return child;
}

test("GPU protocol keeps UTF-8 bytes intact and rejects a malformed reply", async (t) => {
  const { cuda } = await setup(t);
  const { stdin } = running(t, cuda, "OUT c3a9");
  const terms = Buffer.from("é");
  const pcm = Buffer.alloc(320 * 4);
  assert.equal(await cuda.decode(pcm, terms), "é");
  const [data] = stdin.write.mock.calls[0].arguments;
  assert.equal(data.readUInt32LE(), 320);
  assert.equal(data.readUInt32LE(4), 2);
  assert.ok(data.subarray(8).equals(Buffer.concat([terms, pcm])));
  for (const [line, error] of [
    ["OUT bad", /Invalid/],
    [undefined, /stopped/],
  ]) {
    const child = running(t, cuda, line);
    await assert.rejects(cuda.decode(pcm, terms), error);
    if (line) {
      assert.equal(child.kill.mock.callCount(), 1);
      assert.equal(cuda.ready, false);
      assert.equal(cuda.problem, "runtime");
    }
  }
});

test("audio that the strict checks reject keeps its repaired text and the program", async (t) => {
  const { cuda } = await setup(t);
  cuda.logger = { warn: t.mock.fn() };
  const pcm = Buffer.alloc(64000);
  running(t, cuda, "FAIL " + Buffer.from("repaired").toString("hex"));
  assert.equal(await cuda.decode(pcm, Buffer.alloc(0)), "repaired");
  const child = running(t, cuda, "FAIL ");
  await assert.rejects(cuda.decode(pcm, Buffer.alloc(0)), { code: "NO_TRANSCRIPT" });
  assert.equal(child.kill.mock.callCount(), 0, "the audio failed, not the card");
  assert.equal(cuda.ready, true);
  assert.equal(cuda.problem, undefined);
  assert.deepEqual(
    cuda.logger.warn.mock.calls.map((call) => call.arguments[1]),
    [
      { seconds: 1, empty: false },
      { seconds: 1, empty: true },
    ],
    "the log never holds the text"
  );
});

test("a slow card gets a short limit for live audio and 60 seconds for saved audio", async (t) => {
  const { cuda } = await setup(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [seconds, live, limit] of [
    [2, true, 14000],
    [20, true, 20000],
    [2, false, 60000],
  ]) {
    const child = running(t, cuda);
    const ended = Promise.withResolvers();
    cuda.lines.next = () => ended.promise;
    child.kill.mock.mockImplementation(() => ended.resolve({ value: undefined }));
    const result = cuda.decode(Buffer.alloc(seconds * 64000), Buffer.alloc(0), false, live);
    t.mock.timers.tick(limit - 1);
    assert.equal(child.kill.mock.callCount(), 0);
    t.mock.timers.tick(1);
    assert.equal(child.kill.mock.callCount(), 1);
    await assert.rejects(result, /stopped/);
    assert.equal(cuda.ready, false);
  }
});

test("the saved audio waits for the cancelled live one, and starts Kiita again if it ended", async (t) => {
  const model = await setup(t);
  const { cuda } = model;
  cuda.selected = "kiita";
  cuda.ready = true;
  t.mock.method(cuda, "prepare", async () => {});
  t.mock.method(model.cleanup, "checkRuntime", async () => false);
  t.mock.method(model, "retireWorker", async () => {});
  const start = t.mock.method(cuda, "start", async () => {
    cuda.ready = true;
  });
  const hangs = Promise.withResolvers();
  const decode = t.mock.method(cuda, "decode", async () => "text");
  decode.mock.mockImplementationOnce(() => hangs.promise);
  fakeWorker(t, model, (worker, { cudaResult, text }) =>
    worker.emit("message", cudaResult ? { text } : { cudaPcm: Buffer.alloc(1280), cudaId: 1 })
  );
  const controller = new AbortController();
  const live = model.transcribe("file", { signal: controller.signal });
  const turn = () => new Promise(setImmediate);
  await turn();
  controller.abort();
  await assert.rejects(live, { name: "AbortError" });
  const saved = model.transcribe("file");
  await turn();
  assert.equal(decode.mock.callCount(), 1, "the card still works on the live one");
  // Its time limit ends the program.
  cuda.ready = false;
  hangs.reject(new Error("CUDA speech stopped."));
  assert.equal((await saved).text, "text");
  assert.equal(start.mock.callCount(), 1);
});

test("a draft is marked, never fails, and only finished work says if the card is slow", async (t) => {
  const { cuda } = await setup(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const pcm = Buffer.alloc(320 * 4);
  const ask = (line, ms, isDraft) => {
    const child = running(t, cuda, line);
    child.stdin.write.mock.mockImplementation(() => (now += ms));
    return cuda.decode(pcm, Buffer.from("é"), isDraft).then((text) => {
      const [data] = child.stdin.write.mock.calls[0].arguments;
      assert.equal(data.readUInt32LE(4), isDraft ? 0x80000002 : 2);
      return text;
    });
  };
  assert.equal(await ask("OUT 6f6b", 1001, true), "ok");
  assert.equal(cuda.slow, true);
  assert.equal(await ask("STOP", 5, true), null);
  assert.equal(cuda.slow, true, "a stopped draft says nothing about the card");
  assert.equal(await ask("OUT 6f6b", 1000, false), "ok");
  assert.equal(cuda.slow, false);
  assert.equal(await ask("FAIL 6f6b", 5, true), null, "Luna never reads a repaired draft");
  assert.equal(cuda.ready, true);
  await assert.rejects(ask("STOP", 5, false), /Invalid/, "only a draft can stop");
});

test("Kiita leaves Qwen running, and a slow or broken draft never hurts the recording", async (t) => {
  const model = await setup(t);
  const stop = t.mock.method(model.cleanup, "stop", async () => {});
  t.mock.method(model.cuda, "prepare", async () => {});
  t.mock.method(model.cuda, "start", async () => {
    model.cuda.ready = true;
  });
  t.mock.method(model, "retireWorker", async () => {});
  const decode = t.mock.method(model.cuda, "decode", async () => {
    throw new Error("The card failed.");
  });
  const worker = fakeWorker(t, model, (worker, { chunk, finish, draftId, cudaResult, text }) => {
    if (chunk) worker.emit("message", { written: true });
    if (draftId) {
      worker.draftId = draftId;
      worker.emit("message", { cudaPcm: Buffer.alloc(1280), cudaId: 1, isDraft: true });
    }
    if (cudaResult) worker.emit("message", { draftId: worker.draftId, draft: text });
    if (finish) worker.emit("message", { text: "done" });
  });
  await model.startCuda();
  const recording = model.startRecording();
  await recording.write(Buffer.alloc(96 * 1024));
  model.cuda.slow = true;
  assert.equal(recording.draft(), null, "no draft on a slow card");
  model.cuda.slow = false;
  assert.equal(await recording.draft(), null);
  assert.deepEqual(decode.mock.calls[0].arguments.slice(2), [true, true], "a draft, live");
  assert.equal((await recording.finish()).text, "done");
  assert.equal(worker.kill.mock.callCount(), 0);
  assert.equal(stop.mock.callCount(), 0);
});

test("a wake keeps the card fast, never repeats while it is awake and says nothing about the load", async (t) => {
  const { cuda } = await setup(t);
  let now = 5000;
  let ms = 1200;
  t.mock.method(performance, "now", () => now);
  const terms = Buffer.from("é");
  const child = running(t, cuda, "OUT ");
  child.stdin.write.mock.mockImplementation(() => (now += ms));
  cuda.slow = false;
  await cuda.wake(terms);
  const [data] = child.stdin.write.mock.calls[0].arguments;
  assert.equal(data.readUInt32LE(4), 0x80000002, "a draft, so the final text stops it");
  assert.equal(cuda.slow, false, "a sleeping card is slow, not busy");
  now += 499;
  await cuda.wake(terms);
  assert.equal(child.stdin.write.mock.callCount(), 1, "still awake");
  now += 1;
  await cuda.wake(terms);
  assert.equal(child.stdin.write.mock.callCount(), 2);
  now += 5000;
  const working = Promise.withResolvers();
  cuda.lines.next = () => working.promise;
  const final = cuda.decode(Buffer.alloc(1280), terms);
  now += 5000;
  void cuda.wake(terms);
  assert.equal(child.stdin.write.mock.callCount(), 3, "no wake while the card works");
  working.resolve({ value: "OUT 6f6b" });
  assert.equal(await final, "ok");
  now += 5000;
  const lines = [Promise.withResolvers(), Promise.withResolvers()];
  let read = 0;
  cuda.lines.next = () => lines[read++].promise;
  const draft = cuda.decode(Buffer.alloc(1280), terms, true);
  const next = cuda.decode(Buffer.alloc(1280), terms);
  lines[0].resolve({ value: "STOP" });
  assert.equal(await draft, null);
  now += 5000;
  void cuda.wake(terms);
  assert.equal(child.stdin.write.mock.callCount(), 5, "the final text still runs");
  lines[1].resolve({ value: "OUT 6f6b" });
  assert.equal(await next, "ok");
  now += 5000;
  ms = 0;
  lines.push(Promise.withResolvers(), Promise.withResolvers());
  const wake = cuda.wake(terms);
  const later = cuda.decode(Buffer.alloc(1280), terms, true);
  now += 600;
  lines[2].resolve({ value: "OUT " });
  await wake;
  await cuda.wake(terms);
  now += 600;
  void cuda.wake(terms);
  assert.equal(child.stdin.write.mock.callCount(), 7, "no wake behind a draft");
  lines[3].resolve({ value: "OUT 6f6b" });
  assert.equal(await later, "ok");
  assert.equal(cuda.slow, false, "the wait for a wake is not load");
  now += 5000;
  running(t, cuda, undefined);
  await cuda.wake(terms); // The program stopped.
  const restarted = running(t, cuda, "OUT ");
  now += 5000;
  await cuda.wake(terms);
  assert.equal(restarted.stdin.write.mock.callCount(), 1, "a restarted program is woken too");
});

test("the card wakes when a recording starts and stays awake until its text", async (t) => {
  const model = await setup(t);
  model.getDictionary = () => ["Zapfen"];
  model.cuda.selected = "kiita";
  model.cuda.ready = true;
  t.mock.method(model, "retireWorker", async () => {});
  const wake = t.mock.method(model.cuda, "wake", async () => {});
  await model.warm();
  assert.equal(wake.mock.callCount(), 0, "not at the app start");
  await model.warm(true);
  assert.equal(wake.mock.callCount(), 1);
  assert.equal(String(wake.mock.calls[0].arguments[0]), "Zapfen", "the words of the real request");
  fakeWorker(t, model, (worker, { chunk, finish }) => {
    if (chunk) worker.emit("message", { written: true });
    if (finish) worker.emit("message", { text: "done" });
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const live = model.startRecording();
  await live.write(Buffer.alloc(96 * 1024));
  t.mock.timers.tick(500);
  assert.equal(wake.mock.callCount(), 3);
  model.cuda.slow = true;
  t.mock.timers.tick(1000);
  assert.equal(wake.mock.callCount(), 3, "a busy card is awake already");
  model.cuda.slow = false;
  const text = live.finish();
  t.mock.timers.tick(1000);
  assert.equal(wake.mock.callCount(), 3, "no wake after the release");
  await text;
  t.mock.timers.tick(5000);
  assert.equal(wake.mock.callCount(), 3, "no wake after the text");
});
