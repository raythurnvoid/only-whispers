const test = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const timers = require("node:timers/promises");
const { promisify } = require("node:util");

// The waits for a service that is gone.
const { setTimeout: sleep } = timers;
timers.setTimeout = (ms, ...rest) => sleep(Math.min(ms, 20), ...rest);

// The service and our own runner are made up. Everything between them is the app's code.
const PROOF_KEY = "proof-key";
const MODEL = "gemma-4-E2B-it-Q4_K_M.gguf";
const NAME = `unsloth/gemma-4-E2B-it-GGUF@0314792d7f1f7e229411f620751375812bb9faf2/${MODEL}#sha256:740185b21d22ceb83a11c3aa62ad5842ef32c70f6096d756bbee85a1e4ec34b8`;
let service;
const run = promisify(childProcess.execFile);
childProcess.execFile = Object.assign(() => assert.fail("not used"), {
  [promisify.custom]: async (file, args, options) => {
    if (path.basename(file) === "powershell.exe") return run(file, args, options);
    if (/nvidia-smi|typeperf/.test(file)) return { stdout: "" };
    assert.deepEqual([path.basename(file), args], ["modelkettle.exe", ["connect"]]);
    return { stdout: await service.connect(options) };
  },
});
const { LocalCleanup, RUNTIME_HASHES } = require("../../src/helpers/localCleanup");
const { copyCudaFiles, hasCudaFiles } = require("../../src/helpers/modelkettle");
const { ServiceCleanup } = require("../../src/helpers/serviceCleanup");
const { cleanupModeFor } = require("../../src/utils/cleanupRoute.ts");

const until = async (check, what) => {
  const end = Date.now() + 5000;
  while (!(await check())) {
    assert.ok(Date.now() < end, `too late: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

// Every field that the contract of 0.5 allows (part 9). Any other one gives 400.
const FIELDS = [
  ...["model", "device", "priority", "messages", "max_tokens", "temperature", "top_p", "top_k"],
  ...["min_p", "seed", "stop", "response_format", "reasoning_effort", "stream"],
];
const refused = (status, code, param) => ({
  status,
  body: { error: { message: "refused raw words", param, code } },
});

// `events` has the holds, jobs and DELETE calls in order. A test changes `answer` and `lines`.
function fakeService() {
  const text = {
    status: 200,
    body: {
      choices: [{ message: { content: " Hello. " }, finish_reason: "stop" }],
      service: { device: "cuda", run_ms: 7 },
    },
  };
  const it = {
    connects: 0,
    events: [],
    jobs: [],
    contract: "0.5",
    text,
    answer: async () => text,
    lines: () => ['{"device":null}', '{"device":"cuda"}'],
    async close() {
      it.server?.closeAllConnections();
      await new Promise((resolve) => (it.server ? it.server.close(resolve) : resolve()));
      it.server = null;
    },
    async connect(options) {
      it.connects++;
      it.env = options.env;
      if (!it.server) {
        it.server = http.createServer(it.serve);
        await new Promise((resolve) => it.server.listen(0, "127.0.0.1", resolve));
      }
      const url = `http://127.0.0.1:${it.server.address().port}`;
      const { contract } = it;
      const version = contract + ".0";
      return JSON.stringify({ contract, version, url, key: "job-key", proof_key: PROOF_KEY });
    },
    async serve(request, response) {
      const url = new URL(request.url, "http://localhost");
      const body = Buffer.concat(await request.toArray()).toString();
      const reply = ({ status, body: value }) =>
        response.writeHead(status).end(JSON.stringify(value));
      if (url.pathname === "/v1/service") {
        const nonce = url.searchParams.get("nonce");
        const proof = crypto.createHmac("sha256", PROOF_KEY).update(nonce).digest("hex");
        return reply({ status: 200, body: { proof } });
      }
      assert.equal(request.headers.authorization, "Bearer job-key");
      if (request.method === "DELETE") {
        it.events.push(`delete ${url.searchParams.get("id")}`);
        if (it.hangs) return;
        it.held.end();
        return reply({ status: 200, body: { unloaded: true } });
      }
      if (url.pathname === "/v1/hold") {
        it.events.push("hold");
        const { kind, device, model } = Object.fromEntries(url.searchParams);
        assert.deepEqual([kind, device, model], ["text", "cuda", NAME]);
        const answer = it.refuses?.();
        if (answer) return reply(answer);
        it.held = response;
        const id = `h${it.events.filter((event) => event === "hold").length}`;
        response.on("close", () => it.events.push(`end ${id}`));
        response.write(`{"hold":"${id}","device":null}\n`);
        for (const line of it.lines()) response.write(line + "\n");
        return;
      }
      assert.equal(url.pathname, "/v1/chat/completions");
      const job = JSON.parse(body);
      it.jobs.push(job);
      it.events.push(job.max_tokens === 1 ? "warm-up" : "cleanup");
      if (Object.keys(job).some((field) => !FIELDS.includes(field))) return reply(refused(400));
      const answer = await it.answer(it.jobs.length, job, response);
      if (answer) reply(answer);
    },
  };
  return it;
}

async function setup(t, { cudaFiles = true, install = true } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "service-cleanup-"));
  const { MODELKETTLE_HOME, MISTRAL_API_KEY } = process.env;
  const home = path.join(folder, "home");
  Object.assign(process.env, { MODELKETTLE_HOME: home, MISTRAL_API_KEY: "secret" });
  fs.mkdirSync(path.join(home, "versions", "cuda-b13146"), { recursive: true });
  fs.writeFileSync(path.join(home, "modelkettle.exe"), "");
  if (cudaFiles)
    for (const file of ["ggml-cuda.dll", "cublas64_12.dll", "cublasLt64_12.dll", "cudart64_12.dll"])
      fs.writeFileSync(path.join(home, "versions", "cuda-b13146", file), "");
  const it = (service = fakeService());
  // Our own runner: when it starts, the service must have no model of ours.
  const own = t.mock.method(LocalCleanup.prototype, "start", async () => {
    it.events.push("own");
    return { url: "own", device: "RTX", openRequests: 0 };
  });
  const { send } = LocalCleanup.prototype;
  t.mock.method(LocalCleanup.prototype, "send", async function (connection, ...args) {
    if (connection.url !== "own") return send.call(this, connection, ...args);
    return { finish_reason: "stop", message: { content: "Own." } };
  });
  t.mock.method(LocalCleanup.prototype, "checkGpu", async () => ({}));
  t.mock.method(LocalCleanup.prototype, "isInstalled", async () => true);
  const logs = [];
  const log = (message, details) => logs.push([message, details]);
  const cleanup = new ServiceCleanup(folder, { info: log, warn: log });
  t.mock.method(cleanup, "findModel", async () => MODEL);
  fs.mkdirSync(cleanup.directory, { recursive: true });
  fs.writeFileSync(path.join(cleanup.directory, MODEL), "model");
  t.after(async () => {
    it.hangs = false;
    await cleanup.shutdown();
    await it.close();
    for (const [name, value] of Object.entries({ MODELKETTLE_HOME, MISTRAL_API_KEY })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 8 });
  });
  const start = async () => {
    await cleanup.install({ automatic: true });
    await cleanup.starting;
  };
  if (install) await start();
  return { cleanup, own, logs, home, start, ready: () => until(() => cleanup.isReady(), "ready") };
}

const clean = (cleanup, options) => cleanup.clean("Rules.", "raw words", options);
// The real waits are too long for a test.
function shorten(t, ms) {
  const { setTimeout: wait } = globalThis;
  const seen = [];
  t.mock.method(globalThis, "setTimeout", (run, time, ...rest) => {
    seen.push(time);
    return wait(run, time === ms ? 30 : time, ...rest);
  });
  return seen;
}

test("the shared Gemma cleans up a dictation, and our own runner does not start", async (t) => {
  const { cleanup, own, logs } = await setup(t);
  assert.equal(await clean(cleanup), "Hello.");
  assert.equal(own.mock.callCount(), 0);
  assert.equal((await cleanup.getStatus()).device, "cuda");
  assert.equal(service.env.MISTRAL_API_KEY, undefined, "the service gets no key of the user");
  assert.equal(fs.statSync(cleanup.sharedModel).nlink, 2, "a second name, no second file");
  assert.deepEqual(
    logs.filter(([message]) => /modelkettle/.test(message)),
    [["Cleanup uses modelkettle", { version: "0.5.0", device: "cuda" }]]
  );
  assert.doesNotMatch(JSON.stringify(logs), /raw words|Hello|job-key|proof-key/);
});

test("a request has only the fields of the contract", async (t) => {
  const { cleanup } = await setup(t);
  const examples = [{ role: "user", content: "an example" }];
  await clean(cleanup, { json: true, examples });
  const [job] = service.jobs;
  const { response_format: format, ...rest } = job;
  assert.deepEqual(rest, {
    model: NAME,
    device: "cuda",
    priority: "live",
    messages: [
      { role: "system", content: "Rules." },
      ...examples,
      { role: "user", content: "raw words" },
    ],
    temperature: 0,
    max_tokens: 68,
    reasoning_effort: "none",
  });
  assert.equal(format.type, "json_schema");
  assert.deepEqual(format.json_schema.schema.required, ["position", "text"]);
});

test("each recording wakes the shared model with its rules and examples", async (t) => {
  const { cleanup } = await setup(t);
  const examples = [{ role: "user", content: "an example" }];
  for (const [rules, turns] of [
    ["Plain.", []],
    ["Plain.", []],
    ["Field.", examples],
  ]) {
    const before = service.jobs.length;
    await cleanup.prime(rules, turns);
    assert.equal(service.jobs.length, before + 1, "one early read per recording");
    assert.deepEqual(service.jobs.at(-1).messages, [
      { role: "system", content: rules },
      ...turns,
      { role: "user", content: "ok" },
    ]);
  }
});

test("a dictation's early read and its cleanup have the same priority", async (t) => {
  const { cleanup } = await setup(t);
  await cleanup.primePrompt("Rules.", []);
  await clean(cleanup);
  await clean(cleanup, { priority: "interactive" });
  await clean(cleanup, { priority: "background" });
  assert.deepEqual(
    service.jobs.map((job) => [job.max_tokens, job.priority]),
    [
      [1, "live"],
      [68, "live"],
      [68, "interactive"],
      [68, "background"],
    ]
  );
});

for (const [why, change] of [
  ["contract 0.4", () => (service.contract = "0.4")],
  ["a hold that is refused for good", () => (service.refuses = () => refused(400))],
  [
    "a model that does not load",
    () => (service.lines = () => ['{"device":null,"error":"x","code":"card_failed"}']),
  ],
]) {
  test(`our own runner works until the app ends after ${why}`, async (t) => {
    const { cleanup, own, logs, start } = await setup(t, { install: false });
    change();
    await start();
    assert.equal(await clean(cleanup), "Own.");
    assert.equal(service.jobs.length, 0);
    if (why === "contract 0.4") {
      assert.deepEqual(service.events, ["own"], "no hold before");
      assert(!fs.existsSync(cleanup.sharedModel), "no model copy for an old service");
    }
    await cleanup.stop();
    cleanup.warm();
    await cleanup.starting;
    assert.equal(own.mock.callCount(), 2);
    assert.equal(service.connects, 1);
    assert.equal(logs.filter(([m]) => m === "Cleanup does not use modelkettle").length, 1);
  });
}

test("contract 0.10 is newer than 0.5", async (t) => {
  const { cleanup, own, start } = await setup(t, { install: false });
  service.contract = "0.10";
  await start();
  assert.ok(cleanup.isReady());
  assert.equal(own.mock.callCount(), 0);
});

const dlls = ["ggml-cuda.dll", "cublas64_12.dll", "cublasLt64_12.dll", "cudart64_12.dll"];

async function withoutCuda(t) {
  const app = await setup(t, { cudaFiles: false, install: false });
  const folder = path.join(app.home, "versions", "cuda-b13146");
  fs.rmdirSync(folder);
  for (const name of dlls) {
    fs.writeFileSync(path.join(app.cleanup.directory, name), name);
    const old = RUNTIME_HASHES[name];
    t.after(() => (RUNTIME_HASHES[name] = old));
    RUNTIME_HASHES[name] = crypto.createHash("sha256").update(name).digest("hex");
  }
  return { ...app, folder };
}

test("an older service gets no CUDA copies", async (t) => {
  const { start, folder } = await withoutCuda(t);
  service.contract = "0.4";
  await start();
  assert.equal(fs.existsSync(folder), false, "no CUDA folder for 0.4");
});

test("a full disk keeps our runner and logs the copy failure once", async (t) => {
  const { start, cleanup, logs, folder } = await withoutCuda(t);
  t.mock.method(fs.promises, "statfs", async () => ({ bavail: 1, bsize: 1 }));
  await start();
  assert.equal(fs.existsSync(folder), false, "check free space before copying");
  assert.equal(await clean(cleanup), "Own.");
  assert.deepEqual(logs.filter(([m]) => m === "Cleanup does not use modelkettle"), [
    ["Cleanup does not use modelkettle", { error: "Not enough disk space for the CUDA files." }],
  ]);
});

const windows = { skip: process.platform !== "win32" };
test("startup copies CUDA in the background without making dictation wait", windows, async (t) => {
  const { cleanup, folder, own } = await withoutCuda(t);
  const pending = Promise.withResolvers();
  const statfs = t.mock.method(fs.promises, "statfs", () => pending.promise);
  try {
    await cleanup.install({ automatic: true });
    await until(() => statfs.mock.callCount(), "copy started");
    assert.equal(cleanup.availability(), false, "dictation can use its fallback now");
    await assert.rejects(
      Promise.race([clean(cleanup), sleep(500).then(() => "dictation waited")]),
      /not ready/
    );
    assert.equal(service.jobs.length, 0);
  } finally {
    pending.resolve({ bavail: 100, bsize: 4096 });
  }
  await cleanup.starting;
  assert.equal(own.mock.callCount(), 0, "use the running service after the copy");
  assert.equal(await clean(cleanup), "Hello.");
  for (const name of dlls) {
    assert.equal(fs.statSync(path.join(folder, name)).nlink, 1, "plain copy");
    assert.equal(fs.readFileSync(path.join(folder, name), "utf8"), name);
  }
});

test("a damaged CUDA copy stays hidden", windows, async (t) => {
  const { start, cleanup, logs, folder } = await withoutCuda(t);
  fs.writeFileSync(path.join(cleanup.directory, dlls[3]), "broken");
  await start();
  assert.equal(hasCudaFiles(), false, "no complete set after a failed copy");
  assert.equal(fs.existsSync(path.join(folder, dlls[3])), false, "never publish a bad copy");
  assert.equal(await clean(cleanup), "Own.");
  assert.equal(logs.filter(([m]) => m === "Cleanup does not use modelkettle").length, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(folder)), ["cuda-b13146"]);
  assert.deepEqual(fs.readdirSync(folder).sort(), dlls.slice(0, 3).sort());
});

test("two apps can finish a partial CUDA copy together", windows, async (t) => {
  const { cleanup, folder } = await withoutCuda(t);
  fs.mkdirSync(folder);
  const first = path.join(folder, dlls[0]);
  fs.writeFileSync(first, "already here");
  for (const name of dlls.slice(1, 3)) fs.writeFileSync(path.join(folder, name), name);
  await Promise.all([1, 2].map(() => copyCudaFiles(cleanup.directory, RUNTIME_HASHES)));
  assert.equal(hasCudaFiles(), true, "second app sees a complete set");
  assert.equal(fs.readFileSync(first, "utf8"), "already here", "keep an existing file");
  assert.equal(fs.readFileSync(path.join(folder, dlls[3]), "utf8"), dlls[3]);
});

test("a competing app can supply a file after the disk check", windows, async (t) => {
  const { cleanup, folder } = await withoutCuda(t);
  const last = path.join(folder, dlls[3]);
  const { mkdtemp } = fs.promises;
  t.mock.method(fs.promises, "mkdtemp", async (prefix) => {
    const stage = await mkdtemp(prefix);
    fs.writeFileSync(last, "winner");
    fs.unlinkSync(path.join(cleanup.directory, dlls[3]));
    return stage;
  });
  await copyCudaFiles(cleanup.directory, RUNTIME_HASHES);
  assert.equal(fs.readFileSync(last, "utf8"), "winner", "never replace the winner");
  assert.equal(hasCudaFiles(), true);
});

test("a wrong file in the hub is replaced once", async (t) => {
  const { cleanup, own, start } = await setup(t, { install: false });
  fs.mkdirSync(path.dirname(cleanup.sharedModel), { recursive: true });
  fs.writeFileSync(cleanup.sharedModel, "other");
  const right = () => fs.readFileSync(cleanup.sharedModel, "utf8") === "model";
  service.refuses = () => (right() ? undefined : refused(409, undefined, "model"));
  await start();
  assert.ok(cleanup.isReady());
  assert.equal(own.mock.callCount(), 0);
});

for (const when of ["at the start", "later", "in a job"]) {
  test(`a full card ${when} starts no copy of ours, and Gemma comes back by itself`, async (t) => {
    const waits = shorten(t, 5 * 60000);
    const { cleanup, own, logs, start } = await setup(t, { install: false });
    const full = '{"device":null,"error":"The card has only 300 MiB.","code":"card_full"}';
    const { lines } = service;
    let room = false;
    const block = () => (service.lines = () => (room ? lines() : [full]));
    if (when === "at the start") block();
    await start();
    if (when !== "at the start") {
      block();
      if (when === "later") service.held.write(full + "\n");
      else {
        service.answer = async () => refused(409, "card_full", "device");
        await assert.rejects(clean(cleanup), /card_full/);
      }
    }
    await until(() => !cleanup.isReady() && cleanup.retryAt, "the wait");
    assert.equal(cleanup.availability(), false);
    // What the user gets now: ChatGPT when signed in, else the raw text.
    assert.equal(cleanupModeFor(cleanup.availability(), true, ""), "luna-only");
    assert.equal(cleanupModeFor(cleanup.availability(), false, ""), "none");
    const { state, runtimeError, problem, retrying } = await cleanup.getStatus();
    assert.deepEqual(
      { state, runtimeError, problem, retrying },
      { state: "ready", runtimeError: true, problem: "memory", retrying: true },
      "the same as for our own runner"
    );
    await until(() => service.events.filter((event) => event === "hold").length > 2, "retries");
    assert.ok(waits.includes(5 * 60000) && !waits.includes(0), "not at once");
    assert.equal(own.mock.callCount(), 0);
    const failed = logs.filter(([message]) => message === "Local cleanup could not start");
    assert.equal(failed[0][1].error, "Not enough free GPU memory.");

    room = true;
    service.answer = async () => service.text;
    await until(() => cleanup.isReady(), "Gemma is back");
    assert.equal(await clean(cleanup), "Hello.");
    assert.equal(cleanup.serviceFailures, 0);
    assert.equal(own.mock.callCount(), 0);
  });
}

for (const code of ["vulkan_in_use", "cuda_in_use"]) {
  test(`${code} is no failure: we ask again later`, async (t) => {
    shorten(t, 60000);
    const { cleanup, own, start, ready } = await setup(t, { install: false });
    let left = 1;
    service.refuses = () => (left-- > 0 ? refused(409, code, "device") : undefined);
    await start();
    assert.equal(cleanup.isReady(), false);
    await ready();
    assert.equal(own.mock.callCount(), 0);
    assert.equal(cleanup.serviceFailures, 0);
  });
}

test("a request that does not fit, or a full queue, changes nothing", async (t) => {
  const { cleanup, own } = await setup(t);
  for (const status of [400, 429, 400, 429]) {
    service.answer = async () => refused(status);
    await assert.rejects(clean(cleanup), new RegExp(`HTTP ${status}`));
    assert.ok(cleanup.isReady());
  }
  assert.equal(cleanup.serviceFailures, 0);
  assert.equal(service.connects, 1);
  assert.equal(own.mock.callCount(), 0);
});

test("an answer that was cut is not used, and says nothing about the service", async (t) => {
  const { cleanup } = await setup(t);
  const [choice] = service.text.body.choices;
  service.text.body.choices = [{ ...choice, finish_reason: "length" }];
  await assert.rejects(clean(cleanup), /incomplete/);
  assert.ok(cleanup.isReady());
  assert.equal(cleanup.serviceFailures, 0);
});

test("two failures in a row end the hold before our own runner starts", async (t) => {
  const { cleanup, own, ready, logs } = await setup(t);
  service.answer = async () => refused(500);
  await assert.rejects(clean(cleanup), /HTTP 500/);
  await ready();
  assert.equal(own.mock.callCount(), 0, "one failure only connects again");
  assert.ok(!service.events.some((event) => event.startsWith("delete")));
  await assert.rejects(clean(cleanup), /HTTP 500/);
  await until(() => own.mock.callCount(), "our own runner");
  await ready();
  assert.deepEqual(service.events.slice(-4), ["cleanup", "delete h2", "end h2", "own"]);
  assert.equal(await clean(cleanup), "Own.");
  assert.doesNotMatch(JSON.stringify(logs), /raw words/, "also not from an error of the service");
});

test("a good answer between two failures keeps the service", async (t) => {
  const { cleanup, own, ready } = await setup(t);
  for (let i = 0; i < 3; i++) {
    service.answer = async () => refused(500);
    await assert.rejects(clean(cleanup));
    await ready();
    service.answer = async () => service.text;
    assert.equal(await clean(cleanup), "Hello.");
  }
  assert.equal(own.mock.callCount(), 0);
});

test("a model that dies in a job counts once, and early reads that work do not hide it", async (t) => {
  const { cleanup, own, ready } = await setup(t);
  service.answer = async (_, job) => {
    if (job.max_tokens === 1) return service.text;
    service.held.write('{"device":null,"error":"The model ended."}\n');
    return refused(500);
  };
  await assert.rejects(clean(cleanup));
  await ready();
  assert.equal(cleanup.serviceFailures, 1);
  await cleanup.primePrompt("Rules.", []);
  await assert.rejects(clean(cleanup));
  await until(() => own.mock.callCount(), "our own runner");
});

test("a cancel closes the connection of its job, and the hold stays", async (t) => {
  const { cleanup } = await setup(t);
  const closed = Promise.withResolvers();
  service.answer = (_count, _job, response) => {
    response.on("close", closed.resolve);
    return new Promise(() => {});
  };
  const cancel = new AbortController();
  const answer = clean(cleanup, { cancel: cancel.signal });
  await until(() => service.jobs.length, "the job");
  cancel.abort();
  await assert.rejects(answer, { name: "AbortError" });
  await closed.promise;
  assert.ok(cleanup.isReady());
  assert.equal(cleanup.serviceFailures, 0);
  assert.equal(service.connects, 1);
});

for (const priority of ["live", "background"]) {
  test(`a late answer to a ${priority} job`, async (t) => {
    const { cleanup } = await setup(t);
    service.answer = () => new Promise(() => {});
    const { timeout } = AbortSignal;
    t.mock.method(AbortSignal, "timeout", (ms) => timeout.call(AbortSignal, ms > 9000 ? 100 : ms));
    // The app pastes the raw text for this error.
    await assert.rejects(clean(cleanup, { priority }), { name: "TimeoutError" });
    // A Retry can wait behind other apps.
    assert.equal(cleanup.serviceFailures, priority === "live" ? 1 : 0);
  });
}

test("the service loads the model again: not ready until the hold names a device", async (t) => {
  const { cleanup, own, ready } = await setup(t);
  service.held.write('{"device":null}\n{"later":1}\n');
  await until(() => !cleanup.isReady(), "loading");
  assert.equal((await cleanup.getStatus()).runtimeError, false);
  await assert.rejects(clean(cleanup), /not ready/);
  service.held.write('{"device":"cuda"}\n');
  await ready();
  assert.equal(service.connects, 1);
  assert.equal(own.mock.callCount(), 0);
});

test("an update of the service answers 503 and ends the hold, and we connect again", async (t) => {
  const { cleanup, own, ready } = await setup(t);
  for (let i = 1; i < 4; i++) {
    const old = service;
    old.answer = async () => refused(503);
    service = fakeService();
    t.after(() => service.close());
    // The new one is not there for a moment.
    let busy = true;
    service.refuses = () => {
      if (!busy) return;
      busy = false;
      return refused(503);
    };
    await assert.rejects(clean(cleanup), /HTTP 503/);
    await old.close();
    await ready();
  }
  assert.equal(await clean(cleanup), "Hello.");
  assert.equal(cleanup.serviceFailures, 0);
  assert.equal(own.mock.callCount(), 0);
});

test("a service that always ends our hold is broken, and our own runner starts", async (t) => {
  const { cleanup, start } = await setup(t, { install: false });
  service.lines = () => {
    service.held.end();
    return [];
  };
  await start();
  assert.equal(await clean(cleanup), "Own.");
  assert.equal(service.connects, 5, "at once and then for 30 s");
});

test("a service that dies in two cleanups in a row is not used again", async (t) => {
  const { cleanup, own, ready } = await setup(t);
  for (const count of [1, 2]) {
    service.answer = async () => void service.close();
    await assert.rejects(clean(cleanup));
    await until(() => cleanup.serviceFailures === count, "one failure for each");
    await ready();
  }
  assert.equal(own.mock.callCount(), 1);
});

test("a full card first ends the English speech model", async (t) => {
  const { cleanup, own, start } = await setup(t, { install: false });
  const { lines } = service;
  service.lines = () => ['{"device":null,"error":"full","code":"card_full"}'];
  const english = { connection: {}, warm() {} };
  const releaseEnglish = t.mock.fn(async () => {
    english.connection = null;
    service.lines = lines;
  });
  cleanup.gpu = { english, releaseEnglish };
  await start();
  assert.equal(releaseEnglish.mock.callCount(), 1);
  assert.ok(cleanup.isReady());
  assert.equal(own.mock.callCount(), 0);
});

test("a hold that ends without a job is no failure", async (t) => {
  const { cleanup, own, ready } = await setup(t);
  for (let i = 1; i < 4; i++) {
    service.held.destroy();
    await until(() => service.connects > i, "a new connect");
    await ready();
  }
  assert.equal(cleanup.serviceFailures, 0);
  assert.equal(own.mock.callCount(), 0);
});

test("after the user removed the service, its folder does not come back", async (t) => {
  const { cleanup, home, ready } = await setup(t);
  fs.rmSync(home, { recursive: true });
  service.held.destroy();
  await until(() => service.events.includes("own"), "our own runner");
  await ready();
  assert.equal(await clean(cleanup), "Own.");
  assert.equal(fs.existsSync(home), false);
});

test("a quit unloads the model, and an app update only closes the connection", async (t) => {
  for (const forUpdate of [false, true]) {
    const { cleanup } = await setup(t);
    const { events } = service;
    await cleanup.shutdown(forUpdate);
    await until(() => events.includes("end h1"), "the end of the hold");
    assert.deepEqual(events, forUpdate ? ["hold", "end h1"] : ["hold", "delete h1", "end h1"]);
  }
});

test("a quit does not wait long for a service that hangs", async (t) => {
  const { cleanup } = await setup(t);
  service.hangs = true;
  const start = Date.now();
  await cleanup.shutdown();
  assert.ok(Date.now() - start < 4000);
  await until(() => service.events.includes("end h1"), "our connection is closed anyway");
});

test("a quit while the model loads also ends the hold", async (t) => {
  const { cleanup } = await setup(t, { install: false });
  service.lines = () => [];
  void cleanup.install({ automatic: true });
  await until(() => cleanup.held?.id, "loading");
  await cleanup.shutdown();
  assert.deepEqual(service.events.slice(0, 2), ["hold", "delete h1"]);
});

test("Remove unloads the model and deletes its name in the hub", async (t) => {
  const { cleanup } = await setup(t);
  await cleanup.remove();
  assert.deepEqual(service.events.slice(0, 2), ["hold", "delete h1"]);
  assert.equal(fs.existsSync(cleanup.sharedModel), false);
  assert.equal(fs.existsSync(cleanup.leftover), false);
});

test("a name that another app uses is deleted at the next app start", async (t) => {
  const { cleanup } = await setup(t);
  const { rm } = fs.promises;
  const locked = t.mock.method(fs.promises, "rm", async (file, options) => {
    if (file === cleanup.sharedModel) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return rm(file, options);
  });
  await cleanup.remove();
  assert.ok(fs.existsSync(cleanup.sharedModel));
  locked.mock.restore();
  const next = new ServiceCleanup(path.dirname(cleanup.root));
  assert.equal(next.removed, true);
  await next.install({ automatic: true });
  assert.equal(fs.existsSync(cleanup.sharedModel), false);
  assert.equal(fs.existsSync(cleanup.leftover), false);
});
