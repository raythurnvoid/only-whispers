const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { readFileSync } = fs;
const { EventEmitter, once } = require("node:events");
const { PassThrough } = require("node:stream");
const { runInNewContext } = require("node:vm");
const { getFFmpegPath } = require("../../src/helpers/ffmpegUtils");

// The next waiting FFmpeg has its own tests (waitingFfmpeg.test.js).
const noTimers = { setTimeout() {}, clearTimeout() {} };

test("the live worker decodes a full segment before release and keeps the batch cut points", async () => {
  const worker = new EventEmitter();
  const decoded = [];
  let now = 0;
  const replies = new EventEmitter();
  const samples = Buffer.alloc(32 * 16000 * 4);
  worker.argv = ["node", "worker", "/model"];
  const progress = [];
  worker.send = (reply) =>
    reply.progress ? progress.push({ ...reply.timing }) : replies.emit("reply", reply);
  const modules = {
    os: require("node:os"),
    path: require("node:path"),
    child_process: {
      spawn(_ffmpeg, args) {
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.kill = () => {};
        child.stdout.once("end", () => child.emit("close", 0));
        if (args.includes("pipe:0")) child.stdin.pipe(child.stdout);
        else child.stdout.end(samples);
        return child;
      },
    },
    "sherpa-onnx-node": {
      OfflineRecognizer: class {
        constructor() {
          now += 300;
        }
        createStream() {
          return {
            acceptWaveform({ samples }) {
              this.length = samples.length;
            },
          };
        }
        decode(stream) {
          now += 50;
          decoded.push(stream.length);
        }
        getResult(stream) {
          return { text: String(stream.length) };
        }
      },
    },
    "./recordedDictationCue": require("../../src/helpers/recordedDictationCue"),
  };
  // Run as the forked worker: it is the main module.
  const workerModule = { exports: {} };
  runInNewContext(readFileSync(require.resolve("../../src/helpers/parakeetWorker"), "utf8"), {
    require: Object.assign((name) => modules[name], { main: workerModule }),
    module: workerModule,
    process: worker,
    performance: { now: () => now },
    ...noTimers,
    Buffer,
  });

  const batch = once(replies, "reply");
  worker.emit("message", { input: "recording.webm", ffmpeg: "ffmpeg", queuedEpochMs: 1 });
  const [expected] = await batch;
  assert.equal(expected.timing.cpuLoadMs, 300);
  assert.equal(expected.timing.cpuState, "cold");
  assert.equal(expected.timing.cpuMs, 100);
  assert.equal(expected.timing.gpuMs, undefined);
  assert.deepEqual(decoded, [416800, 95200]);
  decoded.length = 0;
  progress.length = 0;
  worker.emit("message", { live: true, ffmpeg: "ffmpeg", queuedEpochMs: Date.now() });
  const written = once(replies, "reply");
  worker.emit("message", { chunk: samples });
  assert.equal((await written)[0].written, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(decoded, [416800], "the first window must decode while the mic is open");
  assert.equal(progress[0]?.cpuMs, 50, "main has the first window before cancellation");
  const finished = once(replies, "reply");
  worker.emit("message", { finish: true });
  const [result] = await finished;
  assert.equal(result.timing.cpuState, "warm");
  assert.equal(result.timing.cpuLoadMs, undefined);
  assert.equal(result.timing.cpuMs, 100, "includes the live segment before release");
  assert.equal(result.timing.cpuCalls, 2);
  assert.equal(result.text, expected.text);
  assert.deepEqual(decoded, [416800, 95200]);
});

test("drafts decode only a copy of the tail and never change either quiet cut", async () => {
  const worker = new EventEmitter();
  const replies = new EventEmitter();
  worker.argv = ["node", "worker", "model", "--gpu"];
  const progress = [];
  worker.send = (reply) =>
    reply.progress ? progress.push({ ...reply.timing }) : replies.emit("reply", reply);
  const samples = Buffer.alloc(60 * 16000 * 4);
  let now = 0;
  const calls = [];
  let hold;
  let fail = false;
  const modules = {
    os: require("node:os"),
    path: require("node:path"),
    child_process: {
      spawn(_file, args) {
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.kill = () => {};
        child.stdout.once("end", () => child.emit("close", 0));
        if (args.includes("pipe:0")) child.stdin.pipe(child.stdout);
        else child.stdout.end(samples);
        return child;
      },
    },
    "./recordedDictationCue": {
      removeRecordedDictationCues(data) {
        data[0] += 0.1;
      },
    },
  };
  const mod = {};
  runInNewContext(readFileSync(require.resolve("../../src/helpers/parakeetWorker"), "utf8"), {
    module: mod,
    process: worker,
    performance: { now: () => now },
    Date: { now: () => now + 1000 },
    ...noTimers,
    require: Object.assign((name) => modules[name], { main: mod }),
    Buffer,
    FormData,
    Blob,
    AbortSignal,
    fetch: async (_url, opts) => {
      const wav = Buffer.from(await opts.body.get("file").arrayBuffer());
      const length = (wav.length - 44) / 2;
      calls.push([length, wav.readInt16LE(44)]);
      now += 17;
      if (hold) await hold.promise;
      return {
        ok: !fail,
        json: async () => ({ text: length === 416800 ? "Again, again." : "Tail!" }),
      };
    },
  });
  const ask = async (message) => {
    const reply = once(replies, "reply");
    worker.emit("message", message);
    return (await reply)[0];
  };
  const gpu = { url: "fake", key: "test" };
  const batch = await ask({ input: "batch", ffmpeg: "fake", gpu });
  const expected = calls.splice(0);
  assert.equal(batch.text, "Again, again. Again, again. Tail!");
  progress.length = 0;
  worker.emit("message", { live: true, ffmpeg: "fake", gpu, queuedEpochMs: 1 });
  const more = async (start, end) => {
    assert.ok((await ask({ chunk: samples.subarray(start * 64000, end * 64000) })).written);
    await new Promise(setImmediate);
  };
  await more(0, 3);
  fail = true;
  assert.equal((await ask({ draftId: 1 })).draft, null, "failed draft is optional");
  fail = false;
  calls.length = 0;
  await more(3, 31);
  assert.deepEqual(calls, expected.slice(0, 1), "cue filter changed only the copy");
  assert.equal(progress[0]?.gpuMs, 17, "main has the first GPU window before cancellation");
  const { draft } = await ask({ draftId: 2 });
  assert.equal(draft.text, "Again, again. Tail!");
  assert.equal(draft.finished, "Again, again.".length);
  assert.equal(draft.samples, 31 * 16000, "sample count includes the cut");
  assert.equal(calls.pop()[0], 31 * 16000 - 416800, "decode only the tail");
  hold = Promise.withResolvers();
  worker.emit("message", { draftId: 3 });
  await new Promise(setImmediate);
  await more(31, 60);
  assert.equal((await ask({ draftId: 4 })).draft, null, "skip during a cut");
  const stale = once(replies, "reply");
  hold.resolve();
  assert.equal((await stale)[0].draft, null, "drop a draft across a cut");
  hold = null;
  const stop = now + 1000;
  const final = await ask({ finish: true });
  assert.ok(final.timing.gpuStartEpochMs < stop);
  assert.equal(final.timing.lastGpuStartEpochMs, stop);
  assert.equal(final.timing.lastGpuMs, 17);
  assert.equal(final.timing.gpuMs, 51, "only the three final windows, including two before stop");
  assert.equal(final.timing.draftCalls, 3, "draft work is separate, including failed guesses");
  assert.equal(final.text, batch.text, "drafts cannot change the final");
  calls.splice(1, 1);
  assert.deepEqual(calls, expected, "same cuts and samples");

  // Kiita answers through main, by ID.
  worker.emit("message", { live: true, ffmpeg: "fake", gpu: { cuda: true }, queuedEpochMs: 1 });
  assert.equal((await ask({ chunk: samples.subarray(0, 3 * 64000) })).writtenAt, now + 1000);
  await new Promise(setImmediate);
  now += 60;
  const stopped = await ask({ draftId: 5 });
  assert.equal(stopped.isDraft, true);
  const none = await ask({ cudaResult: stopped.cudaId, text: null });
  assert.equal(none.draft, null, "a stopped draft is no text");
  const running = await ask({ draftId: 6 });
  const last = await ask({ finish: true });
  assert.equal(last.isDraft, false, "the final does not wait for the draft");
  assert.equal(
    last.ffmpegClosedEpochMs,
    now + 1000,
    "main has the close time before Kiita replies"
  );
  assert.equal(last.cudaPcm.length, 3 * 64000);
  const texts = [];
  replies.on("reply", ({ text, timing }) => {
    if (text) {
      assert.equal(timing.ffmpegClosedEpochMs, now + 1000);
      texts.push(text);
    }
  });
  for (const [{ cudaId }, text] of [
    [running, "Draft"],
    [last, "Final"],
  ]) {
    worker.emit("message", { cudaResult: cudaId, text });
    await new Promise(setImmediate);
  }
  assert.deepEqual(texts, ["Final"], "the draft text is not the final text");
});

test("the worker uses half the logical cores, from 4 up to 8 threads", () => {
  const threads = (cores) => {
    let config;
    const workerModule = { exports: {} };
    runInNewContext(readFileSync(require.resolve("../../src/helpers/parakeetWorker"), "utf8"), {
      module: workerModule,
      performance,
      require: Object.assign(
        (name) =>
          ({
            os: { availableParallelism: () => cores },
            path: require("node:path"),
            child_process: {},
            "sherpa-onnx-node": {
              OfflineRecognizer: class {
                constructor(value) {
                  config = value;
                }
              },
            },
            "./recordedDictationCue": {},
          })[name],
        { main: workerModule }
      ),
      process: { argv: ["node", "worker", "/model"], on() {} },
      Buffer,
    });
    return config.modelConfig.numThreads;
  };
  assert.equal(threads(32), 8);
  assert.equal(threads(12), 6);
  assert.equal(threads(8), 4);
  assert.equal(threads(2), 4);
});

test("importing transcribe for a replay loads no CPU model or worker handlers", () => {
  const on = [];
  const workerModule = { exports: {} };
  runInNewContext(readFileSync(require.resolve("../../src/helpers/parakeetWorker"), "utf8"), {
    module: workerModule,
    // Loaded by main: another file is the main module.
    require: Object.assign(
      (name) =>
        ({
          os: require("node:os"),
          path: require("node:path"),
          child_process: {},
          "sherpa-onnx-node": {
            OfflineRecognizer: class {
              constructor() {
                throw new Error("the CPU model must not load in main");
              }
            },
          },
          "./recordedDictationCue": {},
        })[name],
      { main: { exports: {} } }
    ),
    process: { argv: ["electron", "main.js"], on: (name) => on.push(name) },
    Buffer,
  });
  assert.deepEqual(on, [], "main's process gets no worker handlers");
  assert.equal(typeof workerModule.exports.transcribe, "function");
});

test("a short GPU clip in Cyrillic or Greek letters gets one second try on the CPU model", async () => {
  // A GPU worker with a fake runner, a fake CPU model and a recording of `seconds`.
  const gpuWorker = (preload, gpuOnly = false) => {
    const worker = new EventEmitter();
    worker.platform = "win32";
    const replies = new EventEmitter();
    worker.argv = ["node", "worker", "model", gpuOnly ? "--gpu-only" : "--gpu"];
    worker.send = (reply) => {
      if (reply.progress) state.progress.push({ ...reply.timing });
      else if (reply.gpuText) state.notices.push(reply.gpuText);
      else replies.emit("reply", reply);
    };
    const state = {
      now: 0,
      seconds: 2,
      gpuText: "",
      cpuText: "",
      // Texts for the next CPU decodes, one each, before cpuText.
      cpuTexts: [],
      preloads: 0,
      priority: [],
      loads: 0,
      loadFails: false,
      notices: [],
      progress: [],
      gpu: [],
      cpu: [],
    };
    const modules = {
      os: { ...require("node:os"), setPriority: (value) => state.priority.push(value) },
      path: require("node:path"),
      child_process: {
        spawn(_file, args) {
          const child = new EventEmitter();
          child.stdin = new PassThrough();
          child.stdout = new PassThrough();
          child.kill = () => {};
          child.stdout.once("end", () => child.emit("close", 0));
          if (args.includes("pipe:0")) child.stdin.pipe(child.stdout);
          else child.stdout.end(Buffer.alloc(state.seconds * 64000));
          return child;
        },
      },
      "sherpa-onnx-node": {
        OfflineRecognizer: class {
          static async createAsync() {
            state.preloads++;
            if (!preload) throw new Error("Preload failed");
            await preload;
            return new this();
          }
          constructor() {
            state.now += 6000;
            state.loads++;
            state.noticedBeforeLoad = state.notices.length === 1;
            if (state.loadFails) throw new Error("The CPU model did not load.");
          }
          createStream() {
            return {
              acceptWaveform({ samples }) {
                state.cpu.push([samples.length, samples[0]]);
              },
            };
          }
          decode() {
            state.now += 230;
          }
          getResult() {
            return { text: state.cpuTexts.shift() ?? state.cpuText };
          }
        },
      },
      // Like the real one: it changes the samples only at the start and the end.
      "./recordedDictationCue": {
        removeRecordedDictationCues(data, isStart, isEnd) {
          if (isStart) data[0] += 0.25;
          if (isEnd) data[0] += 0.5;
        },
      },
    };
    const mod = {};
    runInNewContext(readFileSync(require.resolve("../../src/helpers/parakeetWorker"), "utf8"), {
      module: mod,
      process: worker,
      performance: { now: () => state.now },
      ...noTimers,
      require: Object.assign((name) => modules[name], { main: mod }),
      Buffer,
      FormData,
      Blob,
      AbortSignal,
      fetch: async (_url, opts) => {
        const wav = Buffer.from(await opts.body.get("file").arrayBuffer());
        state.gpu.push([(wav.length - 44) / 2, wav.readInt16LE(44)]);
        state.now += 90;
        if (_url.startsWith("english/")) {
          if (state.v2Fails) throw new Error("v2 offline");
          return { ok: true, json: async () => ({ text: state.v2Text }) };
        }
        return { ok: true, json: async () => ({ text: state.gpuTexts?.shift() ?? state.gpuText }) };
      },
    });
    const ask = async (message) => {
      const reply = once(replies, "reply");
      worker.emit("message", message);
      // A plain copy: the reply was made inside the worker's context.
      return { ...(await reply)[0] };
    };
    const gpu = { url: "fake", key: "test" };
    if (gpuOnly) gpu.english = { url: "english", key: "other" };
    return { state, worker, ask, clip: () => ask({ input: "clip", ffmpeg: "fake", gpu }), gpu };
  };
  const CYRILLIC = "\u041f\u0440\u0438\u0432\u0435\u0442, \u043c\u0438\u0440.";
  const GREEK = "\u039a\u03b1\u03bb\u03b7\u03bc\u03ad\u03c1\u03b1.";

  const { state, worker, ask, clip, gpu } = gpuWorker();
  const en = gpuWorker(null, true);
  en.state.gpuText = CYRILLIC;
  en.state.v2Text = "In English.";
  en.state.cpuText = "From CPU.";
  assert.equal((await en.clip()).text, "In English.", "v2 gets the first retry");
  assert.deepEqual(
    en.state.gpu,
    [
      [32000, 24576],
      [32000, 24576],
    ],
    "both runners get the same samples"
  );
  assert.equal(en.state.preloads, 0, "a GPU-only worker skips Sherpa preload");
  assert.equal(en.state.loads, 0);
  en.state.gpuText = "Mein neues Büro.";
  assert.equal((await en.clip()).text, "Mein neues Büro.");
  assert.equal(en.state.gpu.length, 3, "three Latin words stay on v3");
  en.state.gpuText = "Tu?";
  en.state.v2Text = "Two.";
  const tiny = await en.ask({ input: "clip", ffmpeg: "fake", gpu: en.gpu, queuedEpochMs: 100 });
  assert.equal(tiny.text, "Two.");
  assert.equal(tiny.v2Retry, true);
  assert.equal(tiny.timing.retryReason, "short");
  assert.equal(tiny.timing.v2Ms, 90);
  en.state.gpuText = "Send it";
  en.state.v2Text = "Send it.";
  assert.equal((await en.clip()).text, "Send it.");
  en.state.v2Text = "";
  assert.equal((await en.clip()).text, "Send it");
  en.state.v2Text = "...";
  assert.equal((await en.clip()).text, "Send it", "punctuation alone cannot replace words");
  en.state.v2Text = "Send it";
  assert.equal((await en.clip()).v2Retry, undefined, "an identical answer stays on v3");
  en.state.v2Fails = true;
  assert.equal((await en.clip()).text, "Send it");
  assert.equal(en.state.loads, 0, "short Latin text never needs the CPU retry");
  en.state.v2Fails = false;
  en.state.v2Text = "In English.";
  en.state.seconds = 32;
  en.state.gpuTexts = ["First window.", GREEK];
  const mixed = await en.ask({ input: "clip", ffmpeg: "fake", gpu: en.gpu, queuedEpochMs: 100 });
  assert.equal(mixed.text, "First window. In English.", "v2 retries only the affected window");
  assert.equal(mixed.v2Retry, true);
  assert.deepEqual(structuredClone(mixed.timing.retryWindows), [
    { index: 1, startMs: 26050, endMs: 32000, model: "v2", result: "accepted" },
  ]);
  en.state.gpuTexts = [CYRILLIC, "Last window."];
  assert.equal((await en.clip()).text, "In English. Last window.");
  en.state.gpuText = GREEK;
  en.worker.emit("message", { live: true, ffmpeg: "fake", gpu: en.gpu });
  await en.ask({ chunk: Buffer.alloc(64000) });
  await new Promise(setImmediate);
  assert.equal((await en.ask({ draftId: 1 })).draft.text, GREEK, "drafts skip v2");
  assert.equal((await en.ask({ finish: true })).text, "In English.");
  en.state.seconds = 11;
  en.state.v2Text = "";
  assert.equal(
    (await en.clip()).text,
    GREEK,
    "the CPU limit still applies without a usable v2 answer"
  );
  en.state.seconds = 2;
  assert.equal((await en.clip()).text, "From CPU.", "empty v2 answers fall through to Sherpa");
  en.state.v2Text = CYRILLIC;
  assert.equal((await en.clip()).cpuRetry, true, "v2 must return a usable answer");
  en.state.v2Fails = true;
  const failedV2 = await en.clip();
  assert.equal(failedV2.v2Failed, true);
  assert.equal(failedV2.text, "From CPU.", "a failed v2 request keeps CPU fallback");
  state.cpuText = "Hello, world.";
  // German words on purpose are Latin letters.
  state.gpuText = "Sch\u00f6ne Gr\u00fc\u00dfe, okay.";
  assert.deepEqual(await clip(), { text: state.gpuText, cpuRetry: false });
  assert.equal(state.loads, 0, "Latin text never retries a failed preload");
  const { PRIORITY_BELOW_NORMAL, PRIORITY_NORMAL } = require("node:os").constants.priority;
  assert.deepEqual(
    state.priority,
    [PRIORITY_BELOW_NORMAL, PRIORITY_NORMAL],
    "restore normal priority after a failed preload"
  );
  assert.deepEqual(state.notices, []);

  state.gpuText = CYRILLIC;
  const loading = Promise.withResolvers();
  const background = gpuWorker(loading.promise);
  assert.equal(background.state.preloads, 1, "GPU worker starts CPU preload before any clip");
  background.state.gpuText = "Hello.";
  assert.equal((await background.clip()).text, "Hello.", "GPU work does not wait for preload");
  assert.deepEqual(background.state.priority, [PRIORITY_BELOW_NORMAL]);
  background.state.gpuText = CYRILLIC;
  background.state.cpuText = "Hello.";
  const pending = background.clip();
  await new Promise(setImmediate);
  assert.equal(background.state.notices.length, 1, "main has the GPU text before waiting");
  assert.equal(background.state.loads, 0, "retry shares the pending load");
  loading.resolve();
  assert.equal((await pending).cpuRetry, true);
  assert.equal((await background.clip()).cpuRetry, true);
  assert.equal(background.state.loads, 1, "the next retry reuses the loaded model");
  assert.deepEqual(background.state.priority, [PRIORITY_BELOW_NORMAL, PRIORITY_NORMAL]);
  state.gpu.length = 0;
  assert.deepEqual(
    await clip(),
    { text: "Hello, world.", cpuRetry: true },
    "a short Cyrillic clip takes the CPU model's Latin text"
  );
  assert.deepEqual(state.gpu, [[32000, 24576]]);
  assert.deepEqual(
    state.cpu,
    [[32000, 0.75]],
    "the second try reads the same samples, cues removed once"
  );
  assert.deepEqual(state.notices, [CYRILLIC]);
  assert.ok(state.noticedBeforeLoad, "main has the GPU text before the CPU model loads");

  state.gpuText = GREEK;
  assert.equal((await clip()).cpuRetry, true, "Greek letters get a second try too");
  assert.equal(state.loads, 1, "the CPU model loads once");

  state.gpuText = CYRILLIC;
  state.cpuText = "\u041f\u0440\u0438\u0432\u0435\u0442.";
  assert.deepEqual(
    await clip(),
    { text: CYRILLIC, cpuRetry: false },
    "a second try in the same letters keeps the GPU text"
  );
  state.cpuText = "";
  assert.deepEqual(
    await clip(),
    { text: CYRILLIC, cpuRetry: false },
    "an empty second try keeps the GPU text"
  );

  // The CPU model missed a clip that ended right after the last word.
  for (const first of ["", "Да."]) {
    state.cpu.length = 0;
    state.cpuTexts = [first, "Is this over engineering?"];
    assert.deepEqual(
      await clip(),
      { text: "Is this over engineering?", cpuRetry: true },
      "an empty or Cyrillic CPU text tries again with silence after the clip"
    );
    assert.deepEqual(
      state.cpu,
      [
        [32000, 0.75],
        [48000, 0.75],
      ],
      "one second of silence after the same samples"
    );
  }

  state.cpuText = "Hello, world.";
  state.seconds = 10;
  assert.equal((await clip()).cpuRetry, true, "a 10 s clip still gets a second try");
  state.cpu.length = 0;
  state.seconds = 11;
  assert.equal((await clip()).cpuRetry, false, "no second try for a clip over 10 s");
  state.seconds = 32;
  assert.equal(
    (await clip()).cpuRetry,
    false,
    "no second try for a recording with more than one window"
  );
  assert.deepEqual(state.cpu, []);

  // A live recording: the draft stays as it is, the final gets the second try.
  state.seconds = 2;
  worker.emit("message", { live: true, ffmpeg: "fake", gpu });
  assert.ok((await ask({ chunk: Buffer.alloc(2 * 64000) })).written);
  await new Promise(setImmediate);
  assert.equal((await ask({ draftId: 1 })).draft.text, CYRILLIC);
  assert.deepEqual(state.cpu, [], "a draft never gets a second try");
  assert.deepEqual(await ask({ finish: true }), { text: "Hello, world.", cpuRetry: true });

  const broken = gpuWorker();
  broken.state.loadFails = true;
  broken.state.gpuText = CYRILLIC;
  assert.deepEqual(
    await broken.clip(),
    { text: CYRILLIC, cpuRetry: false },
    "a CPU model that cannot load keeps the GPU text"
  );
  assert.equal(broken.state.loads, 1);

  const measured = gpuWorker();
  const measure = async (target) =>
    (
      await target.ask({
        input: "clip",
        ffmpeg: "fake",
        gpu,
        queuedEpochMs: 100,
      })
    ).timing;
  measured.state.gpuText = CYRILLIC;
  measured.state.cpuText = "Hello.";
  const cold = await measure(measured);
  assert.equal(cold.cpuLoadMs, 6000, "cold retry separates CPU load from decode");
  assert.equal(cold.cpuState, "cold");
  assert.equal(cold.cpuMs, 230);
  assert.equal(cold.gpuMs, 90);
  assert.equal(cold.retryReason, "cyrillic");
  assert.equal(cold.retryResult, "accepted");
  assert.equal(cold.retryCount, 1);
  assert.deepEqual(structuredClone(cold.retryWindows), [
    { index: 0, startMs: 0, endMs: 2000, model: "cpu", result: "accepted" },
  ]);
  measured.state.gpuText = GREEK;
  measured.state.cpuText = "";
  const warm = await measure(measured);
  assert.equal(warm.cpuState, "warm");
  assert.equal(warm.cpuLoadMs, undefined);
  assert.equal(warm.retryReason, "greek");
  assert.equal(warm.retryCount, 2);
  assert.deepEqual(
    structuredClone(warm.retryWindows).map((w) => w.result),
    ["rejected", "rejected"]
  );
  assert.equal(
    measured.state.progress[0]?.retryCount,
    2,
    "main knows about the padded retry before it can crash"
  );
  assert.equal(measured.state.progress[0].retryResult, "failed");
  assert.equal(measured.state.progress[0].cpuMs, 230);
  assert.equal(warm.cpuMs, 460);
  assert.equal(warm.retryResult, "rejected", "a rejected retry stays visible");
  const failed = await measure(broken);
  assert.equal(failed.retryResult, "failed");
  assert.equal(failed.cpuMs, undefined);
  assert.equal(failed.cpuLoadMs, 6000);
  measured.state.gpuText = "Hello.";
  measured.state.seconds = 32;
  const long = await measure(measured);
  assert.equal(long.gpuMs, 180);
  assert.equal(long.lastGpuMs, 90);
  assert.equal(long.cpuState, undefined);
});

test("16-bit sound for Kiita has the same cut and the same samples as float sound", async (t) => {
  const cues = require("../../src/config/dictationCues.json");
  // 32 s of noise with a pause at 27 s, and the start cue at 0.2 s.
  let seed = 1;
  const noise = () => ((seed = (seed * 48271) % 2147483647) % 2000) - 1000;
  const sound = Int16Array.from({ length: 32 * 16000 }, noise).fill(0, 27 * 16000, 27.1 * 16000);
  const note = Math.round(cues.noteDurationSeconds * 16000);
  for (const [n, frequency] of cues.startNotes.entries()) {
    const start = 3200 + n * Math.round((cues.noteDurationSeconds + cues.noteGapSeconds) * 16000);
    for (let i = 0; i < note; i++)
      sound[start + i] = Math.round(3000 * Math.sin((2 * Math.PI * frequency * i) / 16000));
  }
  const windows = async (sampleBytes, input = "clip", ffmpeg = "fake") => {
    const worker = new EventEmitter();
    const done = Promise.withResolvers();
    const heard = [];
    worker.argv = ["node", "worker", "model", "--gpu-only", "", String(sampleBytes)];
    worker.send = (reply) => {
      if (reply.progress) return;
      if (!reply.cudaPcm) return done.resolve(reply);
      heard.push(reply.cudaPcm);
      setImmediate(() => worker.emit("message", { cudaResult: reply.cudaId, text: "ok" }));
    };
    const modules = {
      fs,
      os,
      path,
      child_process: {
        spawn(file, args, options) {
          if (file !== "fake") return spawn(file, args, options);
          const child = new EventEmitter();
          child.stdout = new PassThrough();
          child.kill = () => {};
          child.stdout.once("end", () => child.emit("close", 0));
          const samples = args.includes("s16le")
            ? sound
            : Float32Array.from(sound, (sample) => sample / 32768);
          child.stdout.end(Buffer.from(samples.buffer));
          return child;
        },
      },
      "./recordedDictationCue": require("../../src/helpers/recordedDictationCue"),
    };
    const mod = {};
    runInNewContext(readFileSync(require.resolve("../../src/helpers/parakeetWorker"), "utf8"), {
      module: mod,
      process: worker,
      performance,
      ...noTimers,
      require: Object.assign((name) => modules[name], { main: mod }),
      Buffer,
    });
    worker.emit("message", { input, ffmpeg, gpu: { cuda: true } });
    assert.equal((await done.promise).text, "ok ok");
    return heard;
  };
  const short = await windows(2);
  const toShort = (pcm) =>
    Buffer.from(Int16Array.from(new Float32Array(pcm.buffer), (sample) => sample * 32768).buffer);
  const float = (await windows(4)).map(toShort);
  assert.deepEqual(
    short.map((pcm) => pcm.length / 2),
    [27.05 * 16000, 4.95 * 16000]
  );
  assert.ok(short.every((pcm, i) => pcm.equals(float[i])));
  assert.equal(short[0].readInt16LE(2 * 3300), 0, "the cue is gone");

  // The sound from a phone is already in a file of the app.
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "own-wav-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const wav = require("../../src/helpers/parakeetWorker").newWav(sound.byteLength);
  Buffer.from(sound.buffer).copy(wav, 44);
  fs.writeFileSync(path.join(folder, "piece.wav"), wav);
  const phone = await windows(2, path.join(folder, "piece.wav"));
  assert.ok(phone.every((pcm, i) => pcm.equals(short[i])));

  // The real FFmpeg makes mono sound from the two channels of a microphone.
  const ffmpeg = getFFmpegPath();
  const stereo = path.join(folder, "stereo.wav");
  const made = spawnSync(ffmpeg, ["-i", path.join(folder, "piece.wav"), "-ac", "2", stereo]);
  assert.equal(made.status, 0, String(made.stderr));
  const [mic] = await windows(2, stereo, ffmpeg);
  const micFloat = toShort((await windows(4, stereo, ffmpeg))[0]);
  assert.equal(mic.length, micFloat.length);
  let step = 0;
  for (let i = 0; i < mic.length; i += 2)
    step = Math.max(step, Math.abs(mic.readInt16LE(i) - micFloat.readInt16LE(i)));
  assert.ok(step <= 2, `the volume is the same (${step})`);

  // Float sound of a film with six channels stays as loud as it was.
  const film = path.join(folder, "film.wav");
  const six = `pan=5.1|${[0, 1, 2, 3, 4, 5].map((n) => `c${n}=c0`).join("|")}`;
  const filmMade = spawnSync(ffmpeg, ["-i", path.join(folder, "piece.wav"), "-af", six, film]);
  assert.equal(filmMade.status, 0, String(filmMade.stderr));
  const [loud] = await windows(4, film, ffmpeg);
  const place = sound.findIndex((sample, i) => i > 16000 && sample > 900);
  const times = (loud.readFloatLE(4 * place) * 32768) / sound[place];
  assert.ok(times > 3, `six channels are ${times.toFixed(1)} times as loud as one`);
});

test("the app's own WAV file needs no FFmpeg, and every sample stays", async (t) => {
  const { newWav, transcribe } = require("../../src/helpers/parakeetWorker");
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "own-wav-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_url, { body }) => {
    sent.push(Buffer.from(await body.get("file").arrayBuffer()));
    return Response.json({ text: "hello test" });
  });
  const wav = newWav(3 * 32000);
  for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(((i * 7919) % 65536) - 32768, i);
  const file = path.join(folder, "piece.wav");
  const write = (name) =>
    transcribe(name, "no-such-ffmpeg", false, { url: "http://gpu", key: "k" });
  fs.writeFileSync(file, wav);
  assert.equal((await write(file)).text, "hello test");
  assert.ok(sent[0].equals(wav));

  // Another WAV file, here with two channels, still goes through FFmpeg.
  wav.writeUInt16LE(2, 22);
  fs.writeFileSync(file, wav);
  await assert.rejects(write(file), /no-such-ffmpeg/);
});
