const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const http = require("node:http");
const { LocalSpeechModel } = require("../../src/helpers/localModel");
const { GPU_REVISION } = require("../../src/helpers/gpuSpeech");

test("warm starts the installed recognizer before the first clip and skips a missing model", async (t) => {
  const model = new LocalSpeechModel(os.tmpdir());
  const installed = { model: "local", directory: model.directory };
  const available = t.mock.method(model, "installedModel", async () => null);
  const worker = t.mock.method(model, "getWorker", () => ({}));
  assert.equal(await model.warm(), false);
  assert.equal(worker.mock.callCount(), 0);

  available.mock.mockImplementation(async () => installed);
  assert.equal(await model.warm(), true);
  assert.deepEqual(
    worker.mock.calls.map(({ arguments: args }) => args),
    [[model.directory, false]]
  );
});

test("GPU results use the GPU revision, and a failed file decode retries with the CPU", async (t) => {
  const model = new LocalSpeechModel(os.tmpdir());
  const { directory } = model;
  const connection = { url: "http://127.0.0.1:55321", key: "test" };
  model.gpu = {
    connection,
    warm() {},
    async stop() {
      this.connection = null;
    },
  };
  t.mock.method(model, "installedModel", async () => ({ model: "parakeet", directory }));
  const decode = t.mock.method(model, "decode", async () => "gpu");
  assert.equal((await model.transcribe("clip.wav")).modelRevision, GPU_REVISION);
  assert.equal(decode.mock.calls[0].arguments[5], connection);

  decode.mock.mockImplementation(async (_input, _ffmpeg, _live, _signal, _directory, gpu) => {
    if (gpu) throw Object.assign(new Error("GPU stopped"), { gpuFailure: true });
    return "cpu";
  });
  const result = await model.transcribe("clip.wav");
  assert.equal(result.text, "cpu");
  assert.equal(result.modelRevision, path.basename(directory));
  assert.equal(model.gpu.runtimeError, true);
  assert.deepEqual(
    decode.mock.calls.slice(1).map(({ arguments: args }) => args[5]),
    [connection, null]
  );
});

test("live recordings deliver every byte in order and keep file jobs in the same queue", async (t) => {
  const model = new LocalSpeechModel(os.tmpdir());
  const calls = [];
  t.mock.method(model, "run", async (audio) => {
    if (typeof audio === "string") {
      calls.push(audio);
      return { text: "file" };
    }
    const chunks = [];
    for await (const chunk of audio) chunks.push(chunk);
    calls.push(Buffer.concat(chunks).toString());
    return { text: "live" };
  });
  const live = model.startRecording();
  const file = model.transcribe("next file");
  await live.write(Buffer.from("one"));
  await live.write(Buffer.from("two"));
  assert.deepEqual(await live.finish(), { text: "live" });
  assert.deepEqual(await file, { text: "file" });
  assert.deepEqual(calls, ["onetwo", "next file"]);
});

test("the worker receives the live input before reporting a transcript", async (t) => {
  const model = new LocalSpeechModel(os.tmpdir());
  t.mock.method(model, "installedModel", async () => ({
    model: "local",
    directory: model.directory,
  }));
  const worker = new EventEmitter();
  worker.ref = worker.unref = () => {};
  worker.channel = { ref() {}, unref() {} };
  worker.kill = () => {};
  const bytes = [];
  worker.send = (message) => {
    if (message.chunk) {
      bytes.push(message.chunk);
      worker.emit("message", { written: true });
    } else if (message.finish) {
      worker.emit("message", { text: "done" });
    }
  };
  t.mock.method(model, "getWorker", () => worker);

  const recording = model.startRecording();
  const input = Buffer.alloc(96 * 1024, 1);
  await recording.write(input);
  assert.equal((await recording.finish()).text, "done");
  assert.deepEqual(bytes, [input]);
});

test("cancelling a queued recording settles its blocked write and finish before the worker is free", async () => {
  const model = new LocalSpeechModel(os.tmpdir());
  let release;
  model.queue = new Promise((resolve) => {
    release = resolve;
  });
  const live = model.startRecording();
  const write = live.write(Buffer.alloc(128 * 1024));
  const result = live.finish();
  live.cancel();
  try {
    await Promise.all([
      assert.rejects(write, { name: "AbortError" }),
      assert.rejects(result, { name: "AbortError" }),
    ]);
  } finally {
    release();
  }
  await model.queue;
});

test("live input overflow abandons the recording and allows another queued job", async () => {
  const model = new LocalSpeechModel(os.tmpdir());
  const live = model.startRecording();
  await assert.rejects(live.write(Buffer.alloc(1024 * 1024 + 1)), /input is full/);
  await assert.rejects(live.finish(), /input is full/);
  await model.queue;
});

test("a failed model update keeps the old files and can be retried", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "only-whispers-model-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const files = ["encoder", "tokens"].map((file) => [
    file,
    file.length,
    createHash("sha256").update(file).digest("hex"),
  ]);
  const old = new LocalSpeechModel(dir, { model: "old", files, revision: "a".repeat(40) });
  const next = new LocalSpeechModel(dir, { model: "new", files, revision: "b".repeat(40) });
  let corrupt = false;
  const downloads = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const file = url.split("/").pop();
    downloads.push(file);
    return new Response(corrupt && file === "tokens" ? "broken" : file);
  });

  assert.equal((await old.getStatus()).state, "missing");
  await Promise.all([old.install(), old.install()]);
  assert.deepEqual(downloads, ["encoder", "tokens"]);
  await old.install();
  assert.equal(downloads.length, 2);

  corrupt = true;
  const update = next.install();
  assert.equal((await next.getStatus()).state, "downloading");
  await assert.rejects(update, /checksum/);
  assert.equal((await next.getStatus()).state, "error");
  assert.equal((await old.getStatus()).state, "ready");
  assert.equal(await next.isInstalled(), false);
  assert.deepEqual(await next.installedModel(), { model: "old", directory: old.directory });

  corrupt = false;
  downloads.length = 0;
  const installed = await next.install();
  assert.deepEqual(downloads, ["tokens"]);
  assert.equal(installed.state, "ready");
  assert.equal(installed.downloadedBytes, installed.totalBytes);
  assert.deepEqual(await next.installedModel(), { model: "new", directory: next.directory });
  assert.deepEqual(await fs.readdir(next.root), [path.basename(next.directory)]);
  assert.equal(await fs.readFile(path.join(next.directory, "tokens"), "utf8"), "tokens");
});

test("live text decodes on the GPU outside the dictation queue, and only with a GPU", async (t) => {
  const model = new LocalSpeechModel(os.tmpdir());
  // One second of silence, 16 kHz mono WAV.
  const wav = Buffer.alloc(44 + 32000);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(32000, 40);

  model.gpu = { connection: null };
  assert.equal(await model.transcribeLive(wav), null, "no GPU runner: no live text");

  let status = 200;
  const keys = [];
  const server = http.createServer((request, response) => {
    keys.push(request.headers.authorization);
    request.resume();
    request.on("end", () => {
      response.statusCode = status;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ text: " live words " }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  model.gpu.connection = { url: `http://127.0.0.1:${server.address().port}`, key: "live-key" };
  // A dictation's decode holds the queue; live text must not wait for it.
  model.queue = new Promise(() => {});
  assert.equal(await model.transcribeLive(wav), "live words");
  assert.deepEqual(keys, ["Bearer live-key"]);
  status = 500;
  assert.equal(await model.transcribeLive(wav), null, "a failed GPU request gives no text");
});
