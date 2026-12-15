const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { EventEmitter, once } = require("node:events");
const { PassThrough } = require("node:stream");
const { runInNewContext } = require("node:vm");

test("the live worker decodes a full segment before release and keeps the batch cut points", async () => {
  const worker = new EventEmitter();
  const decoded = [];
  const replies = new EventEmitter();
  const samples = Buffer.alloc(32 * 16000 * 4);
  worker.argv = ["node", "worker", "/model"];
  worker.send = (reply) => replies.emit("reply", reply);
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
        createStream() {
          return {
            acceptWaveform({ samples }) {
              this.length = samples.length;
            },
          };
        }
        decode(stream) {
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
    Buffer,
  });

  const batch = once(replies, "reply");
  worker.emit("message", { input: "recording.webm", ffmpeg: "ffmpeg" });
  const [expected] = await batch;
  assert.deepEqual(decoded, [416800, 95200]);
  decoded.length = 0;
  worker.emit("message", { live: true, ffmpeg: "ffmpeg" });
  const written = once(replies, "reply");
  worker.emit("message", { chunk: samples });
  assert.equal((await written)[0].written, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(decoded, [416800], "the first window must decode while the mic is open");
  const finished = once(replies, "reply");
  worker.emit("message", { finish: true });
  const [result] = await finished;
  assert.equal(result.text, expected.text);
  assert.deepEqual(decoded, [416800, 95200]);
});

test("drafts decode only a copy of the tail and never change either quiet cut", async () => {
  const worker = new EventEmitter();
  const replies = new EventEmitter();
  worker.argv = ["node", "worker", "model", "--gpu"];
  worker.send = (reply) => replies.emit("reply", reply);
  const samples = Buffer.alloc(60 * 16000 * 4);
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
    require: Object.assign((name) => modules[name], { main: mod }),
    Buffer,
    FormData,
    Blob,
    AbortSignal,
    fetch: async (_url, opts) => {
      const wav = Buffer.from(await opts.body.get("file").arrayBuffer());
      const length = (wav.length - 44) / 2;
      calls.push([length, wav.readInt16LE(44)]);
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
  worker.emit("message", { live: true, ffmpeg: "fake", gpu });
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
  const final = await ask({ finish: true });
  assert.equal(final.text, batch.text, "drafts cannot change the final");
  calls.splice(1, 1);
  assert.deepEqual(calls, expected, "same cuts and samples");
});

test("the worker uses half the logical cores, from 4 up to 8 threads", () => {
  const threads = (cores) => {
    let config;
    const workerModule = { exports: {} };
    runInNewContext(readFileSync(require.resolve("../../src/helpers/parakeetWorker"), "utf8"), {
      module: workerModule,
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
  const gpuWorker = () => {
    const worker = new EventEmitter();
    const replies = new EventEmitter();
    worker.argv = ["node", "worker", "model", "--gpu"];
    worker.send = (reply) =>
      reply.gpuText ? state.notices.push(reply.gpuText) : replies.emit("reply", reply);
    const state = {
      seconds: 2,
      gpuText: "",
      cpuText: "",
      // Texts for the next CPU decodes, one each, before cpuText.
      cpuTexts: [],
      loads: 0,
      loadFails: false,
      notices: [],
      gpu: [],
      cpu: [],
    };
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
          else child.stdout.end(Buffer.alloc(state.seconds * 64000));
          return child;
        },
      },
      "sherpa-onnx-node": {
        OfflineRecognizer: class {
          constructor() {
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
          decode() {}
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
      require: Object.assign((name) => modules[name], { main: mod }),
      Buffer,
      FormData,
      Blob,
      AbortSignal,
      fetch: async (_url, opts) => {
        const wav = Buffer.from(await opts.body.get("file").arrayBuffer());
        state.gpu.push([(wav.length - 44) / 2, wav.readInt16LE(44)]);
        return { ok: true, json: async () => ({ text: state.gpuText }) };
      },
    });
    const ask = async (message) => {
      const reply = once(replies, "reply");
      worker.emit("message", message);
      // A plain copy: the reply was made inside the worker's context.
      return { ...(await reply)[0] };
    };
    const gpu = { url: "fake", key: "test" };
    return { state, worker, ask, clip: () => ask({ input: "clip", ffmpeg: "fake", gpu }), gpu };
  };
  const CYRILLIC = "\u041f\u0440\u0438\u0432\u0435\u0442, \u043c\u0438\u0440.";
  const GREEK = "\u039a\u03b1\u03bb\u03b7\u03bc\u03ad\u03c1\u03b1.";

  const { state, worker, ask, clip, gpu } = gpuWorker();
  state.cpuText = "Hello, world.";
  // German words on purpose are Latin letters.
  state.gpuText = "Sch\u00f6ne Gr\u00fc\u00dfe, okay.";
  assert.deepEqual(await clip(), { text: state.gpuText, cpuRetry: false });
  assert.equal(state.loads, 0, "Latin text never loads the CPU model");
  assert.deepEqual(state.notices, []);

  state.gpuText = CYRILLIC;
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
});
