const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { createHmac } = require("node:crypto");
const { pcm16Mono16kWav } = require("./harness/wavFixtures");
const { CudaSpeech } = require("../../src/helpers/cudaSpeech");
const { ServiceSpeech } = require("../../src/helpers/serviceSpeech");
const { LocalCleanup } = require("../../src/helpers/localCleanup");
const { ServiceCleanup } = require("../../src/helpers/serviceCleanup");
const { LocalSpeechModel } = require("../../src/helpers/localModel");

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
    seen.push(`${request.url} ${JSON.stringify(request.headers)} ${body}`);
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
  speech.backend = "vulkan";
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
  const { speech, seen, server, connections } = await setup(t, () => ({
    text: "",
    service: { device: "vulkan" },
  }));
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
  const { speech, seen } = await setup(t, () => ({ text: "Done.", service: { device: "vulkan" } }));
  assert.equal(speech.sampleBytes, 2);
  // A message between processes gives a Buffer that can start at any byte.
  const sound = Buffer.alloc(3201).subarray(1);
  sound.writeInt16LE(16384, 0);
  assert.equal(await speech.decode(sound, terms, false, true), "Done.");
  assert.match(seen[1], /name="device"\r\n\r\nvulkan\r\n/);
  const wav = seen[1].slice(seen[1].indexOf("RIFF"));
  assert.equal(wav.slice(40, 46), "\x80\x0c\0\0\0\x40", "3,200 bytes, first sample 16384");
});

test("the wake-up and its retry send one second of silence without shortening recordings", async (t) => {
  let jobs = 0;
  const { speech, seen } = await setup(t, (_, response) => {
    if (++jobs === 2) response.statusCode = 500;
    return { text: "Done.", service: { device: "vulkan" } };
  });
  t.mock.method(performance, "now", () => 0);
  speech.slow = true;
  await speech.checkCard(terms);
  await speech.checkCard(terms);
  assert.equal(jobs, 3, "one wake-up, then a wake-up with one retry");
  assert.equal(speech.slow, true, "silence leaves the last speed unchanged");

  const wake = pcm16Mono16kWav(new Int16Array(16000));
  const sound = pcm16Mono16kWav(Array.from({ length: 32000 }, (_, i) => i - 16000));
  await speech.decode(sound.subarray(44), terms, true, true);
  assert.equal(speech.slow, false, "an ordinary draft updates the speed");
  await speech.decode(sound.subarray(44), terms, false, true);
  const wavs = seen
    .filter((line) => line.startsWith("/v1/audio/transcriptions "))
    .map((line) =>
      Buffer.from(line.slice(line.indexOf("RIFF"), line.lastIndexOf("\r\n--")), "latin1")
    );
  assert.deepEqual(
    wavs.map((wav) => (wav.length - 44) / 2),
    [16000, 16000, 16000, 32000, 32000]
  );
  for (const [i, expected] of [wake, wake, wake, sound, sound].entries()) {
    assert.ok(wavs[i].equals(expected), "WAV header and samples for job " + (i + 1));
  }
});

test("the final text does not wait for a draft", async (t) => {
  const draftRuns = Promise.withResolvers();
  const draftClosed = Promise.withResolvers();
  const { speech } = await setup(t, async (priority, response) => {
    if (priority === "live") return { text: " Done. ", service: { device: "vulkan" } };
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
    service: { device: "vulkan", suspect: true, suspect_reason: "repeats" },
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
    response.write('{"device":null}\n{"device":"vulkan"}\n');
    return new Promise(() => {});
  });
  const lost = Promise.withResolvers();
  speech.onLoss = lost.resolve;
  await speech.hold(speech.controller.signal);
  assert.equal(speech.ready, true);
  assert.match(seen[1], /^\/v1\/hold\?device=vulkan&model=/);
  connection.destroy();
  assert.equal(await lost.promise, "exit");
  assert.equal(speech.ready, false);
});

test("the app lets the model go when it stops", async (t) => {
  const closed = Promise.withResolvers();
  const { speech } = await setup(t, (_, response) => {
    response.on("close", closed.resolve);
    response.write('{"device":"vulkan"}\n');
    return new Promise(() => {});
  });
  speech.onLoss = () => assert.fail("a stop is no loss");
  await speech.hold(speech.controller.signal);
  await speech.stop();
  await closed.promise;
});

test("the installed service is used only with normal Windows rights", async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "service-setting-"));
  const { MODELKETTLE_HOME } = process.env;
  process.env.MODELKETTLE_HOME = folder;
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
    if (MODELKETTLE_HOME === undefined) delete process.env.MODELKETTLE_HOME;
    else process.env.MODELKETTLE_HOME = MODELKETTLE_HOME;
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const select = () => {
    const { cuda, cleanup } = new LocalSpeechModel(folder);
    const Cleanup = cuda.constructor === ServiceSpeech ? ServiceCleanup : LocalCleanup;
    assert.equal(cleanup.constructor, Cleanup, "speech and cleanup choose the same way");
    return cuda;
  };
  fs.mkdirSync(path.join(folder, "cuda-speech"));
  fs.writeFileSync(path.join(folder, "cuda-speech", "use-modelkettle"), "");
  assert.equal(select().constructor, CudaSpeech, "the old flag alone does nothing");
  assert.equal(app.getAppMetrics.mock.callCount(), 0, "no check without the program");
  fs.unlinkSync(path.join(folder, "cuda-speech", "use-modelkettle"));
  fs.writeFileSync(path.join(folder, "modelkettle.exe"), "");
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

test("only the model is shared, with a copy when a link fails", async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "service-files-"));
  const { MODELKETTLE_HOME } = process.env;
  const home = path.join(folder, "home");
  process.env.MODELKETTLE_HOME = home;
  t.after(() => {
    fs.rmSync(folder, { recursive: true, force: true });
    if (MODELKETTLE_HOME === undefined) delete process.env.MODELKETTLE_HOME;
    else process.env.MODELKETTLE_HOME = MODELKETTLE_HOME;
  });
  fs.mkdirSync(home);
  const speech = new ServiceSpeech(folder, {});
  fs.mkdirSync(speech.directory);
  fs.writeFileSync(speech.model, "model");
  await speech.shareModel();
  assert.equal(fs.statSync(speech.model).nlink, 2);

  t.mock.method(fs.promises, "link", async () => {
    throw new Error("EXDEV");
  });
  await speech.shareModel();
  assert.equal(fs.readFileSync(speech.sharedModel, "utf8"), "model");
  assert.equal(fs.statSync(speech.model).nlink, 1);

  // The user removed the service during a retry.
  fs.rmSync(home, { recursive: true });
  await assert.rejects(speech.shareModel(), { code: "ENOENT" });
  assert.equal(fs.existsSync(home), false, "a model retry cannot recreate the home");
});
