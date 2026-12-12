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

test("main loads the worker code for GPU live text without the CPU model or worker handlers", () => {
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
