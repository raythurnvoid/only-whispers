const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const { cleanupBuild, pickGraphics } = require("../../src/helpers/cleanupRuntime");
const { requestStart, PRESERVE_LANGUAGE } = require("../../src/helpers/localCleanupPrompt");
const { LocalSpeechModel } = require("../../src/helpers/localModel");
const { LocalCleanup } = require("../../src/helpers/localCleanup");

const cuda = { id: "CUDA0", name: "NVIDIA" };
const vulkan = { id: "Vulkan0", name: "Radeon", freeMiB: 4096 };
const model = "Qwen3.5-4B-IQ4_XS.gguf";
function setup(t, build = "ubuntu-vulkan-x64.tar.gz") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-fake-"));
  const runner = new LocalCleanup(dir, undefined, null, build);
  t.after(async () => {
    await runner.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return runner;
}

test("only Windows CUDA can select Kiita, even when cleanup has a working device", async (t) => {
  const runner = setup(t);
  for (const [windowsCuda, unsupported, kiita] of [
    [false, undefined, false],
    [true, "gpu", false],
    [true, "driver", false],
    [true, undefined, true],
  ]) {
    const speech = Object.create(LocalSpeechModel.prototype);
    speech.cuda = windowsCuda ? {} : null;
    speech.cleanup = { checkGpu: async () => ({ unsupported }) };
    speech.qwen = runner;
    runner.connection = { device: "Radeon", slow: 0 };
    assert.equal(await speech.runsKiita(), kiita, "Kiita still requires the existing CUDA check");
  }
});

test("Windows NVIDIA limits its old prompts and new runners keep none", async (t) => {
  const cp = require("child_process");
  const file = require.resolve("../../src/helpers/localCleanup");
  const previous = require.cache[file];
  delete require.cache[file];
  t.after(() => {
    require.cache[file] = previous;
  });
  let args;
  const spawn = t.mock.method(cp, "spawn", (_file, argv) => {
    args = argv;
    const child = new EventEmitter();
    child.exitCode = null;
    return child;
  });
  const { LocalCleanup: MockRunner } = require(file);
  spawn.mock.restore();
  const runner = new MockRunner(setup(t).root);
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async (_url, options) =>
    options.headers ? Response.json({ data: [{ id: model }] }) : new Response("", { status: 401 })
  );
  t.mock.method(runner, "complete", async () => {});
  const conn = await runner.launch({ signal: controller.signal, env: {} }, cuda);
  assert.deepEqual(args, [
    "-m",
    model,
    "--cache-ram",
    "1024",
    "--host",
    "127.0.0.1",
    "--port",
    new URL(conn.url).port,
    "-ngl",
    "99",
    "--device",
    "CUDA0",
    "--ctx-size",
    "4096",
    "--parallel",
    "1",
    "--jinja",
    "--reasoning",
    "off",
    "--no-webui",
    "-t",
    "8",
  ]);
  for (const device of [vulkan, { id: "Metal", name: "Apple" }, { id: "none", name: "CPU" }]) {
    const build = device.id === "Metal" ? "macos-arm64.tar.gz" : "ubuntu-vulkan-x64.tar.gz";
    const portable = new MockRunner(runner.root, undefined, null, build);
    t.mock.method(portable, "complete", async () => {});
    await portable.launch({ signal: controller.signal, env: {} }, device);
    const index = args.indexOf("--cache-ram");
    assert.equal(args[index + 1], "0", "disable automatic prompt history on new runners");
    assert.equal(args.includes("--slot-save-path"), device.id === "none");
  }
});

test("a CPU exit during the first rule read schedules a retry instead of publishing a dead runner", async (t) => {
  const file = require.resolve("../../src/helpers/localCleanup");
  const previous = require.cache[file];
  delete require.cache[file];
  t.after(() => {
    require.cache[file] = previous;
  });
  const child = new EventEmitter();
  child.exitCode = null;
  const spawn = t.mock.method(require("child_process"), "spawn", () => child);
  const { LocalCleanup: MockRunner } = require(file);
  spawn.mock.restore();
  const r = new MockRunner(setup(t).root, undefined, null, "win-cpu-x64.zip");
  t.after(() => r.shutdown());
  t.mock.method(process, "availableMemory", () => 8 * 1024 ** 3);
  t.mock.method(r, "isInstalled", async () => true);
  t.mock.method(globalThis, "fetch", async (_url, options) =>
    options.headers ? Response.json({ data: [{ id: model }] }) : new Response("", { status: 401 })
  );
  t.mock.method(r, "complete", async (_, prompt) => {
    if (prompt === "Hi") return;
    child.exitCode = 1;
    child.emit("close", 1);
    throw Error("offline");
  });
  r.slowDevice = "none";
  r.warm();
  await r.starting;
  assert.equal(child.exitCode, 1);
  assert.equal(r.isReady(), false, "a dead process cannot be ready");
  assert.ok(r.retryAt);
});

test("a signal during graphics startup stops polling immediately", async (t) => {
  const file = require.resolve("../../src/helpers/localCleanup");
  const previous = require.cache[file];
  delete require.cache[file];
  t.after(() => {
    require.cache[file] = previous;
  });
  const child = new EventEmitter();
  child.exitCode = null;
  const spawn = t.mock.method(require("child_process"), "spawn", () => child);
  const { LocalCleanup: MockRunner } = require(file);
  spawn.mock.restore();
  const r = new MockRunner(setup(t).root, undefined, null, "ubuntu-vulkan-x64.tar.gz");
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const poll = t.mock.method(globalThis, "fetch", async () => {
    if (child.signalCode) now += 60000;
    child.signalCode = "SIGSEGV";
    child.emit("close", null, child.signalCode);
    throw Error("offline");
  });
  await assert.rejects(r.launch({ signal: new AbortController().signal, env: {} }, vulkan));
  assert.equal(poll.mock.callCount(), 1, "stop polling after a signal");
});

test("if a slow card cannot wake during recording the CPU can still answer", async (t) => {
  const r = setup(t);
  r.slowDevice = vulkan.id;
  r.dictating = () => true;
  t.mock.method(process, "availableMemory", () => 8 * 1024 ** 3);
  t.mock.method(r, "listGraphics", async () => vulkan);
  t.mock.method(r, "launch", async (_, device) => {
    if (device.id === vulkan.id) throw Error("offline");
    return { device: device.name };
  });
  t.mock.method(r, "prepareRules", async () => {});
  const result = await r.start(new AbortController().signal).catch(() => null);
  assert.equal(result?.device, "CPU", "wake failure is not an interrupted speed test");
});

test("a missing rules file lets the CPU answer and is not retried on each request", async (t) => {
  const r = setup(t);
  r.slowDevice = "none";
  r.controller = new AbortController();
  r.connection = { device: "CPU", slow: 0 };
  r.rules = new Map([["plain", "missing.bin"]]);
  const restore = t.mock.method(r, "slot", async () => {
    throw Error("missing cache file");
  });
  t.mock.method(r, "answer", async () => "Clean.");
  for (let i = 0; i < 2; i++) assert.equal(await r.clean("plain", "clean"), "Clean.");
  assert.equal(restore.mock.callCount(), 1);
});

test("select a supported build and prefer a real device with room", () => {
  for (const vendorId of [0x1002, 0x8086, 0x10de]) {
    assert.equal(cleanupBuild("linux", "x64", [{ vendorId }]), "ubuntu-vulkan-x64.tar.gz");
    assert.equal(cleanupBuild("win32", "x64", [{ vendorId }]), "win-vulkan-x64.zip");
  }
  assert.equal(cleanupBuild("win32", "x64", []), "win-cpu-x64.zip");
  assert.equal(cleanupBuild("linux", "x64", []), "ubuntu-x64.tar.gz");
  assert.equal(cleanupBuild("darwin", "arm64", []), "macos-arm64.tar.gz");
  for (const [platform, arch] of [
    ["win32", "arm64"],
    ["linux", "arm64"],
    ["darwin", "x64"],
  ])
    assert.equal(cleanupBuild(platform, arch, []), null);
  assert.deepEqual(
    pickGraphics(
      "Vulkan0: Radeon (8192 MiB, 4096 MiB free)\n Vulkan1: llvmpipe (16384 MiB, 8192 MiB free)"
    ),
    vulkan
  );
  assert.equal(pickGraphics("Metal: Apple M2 (16384 MiB, 7168 MiB free)").id, "Metal");
});

test("CPU, Metal, Vulkan and NVIDIA routes cover both providers, instructions and all cutoffs", async (t) => {
  const route = await import("../../src/utils/cleanupRoute.ts");
  const old = globalThis.window;
  t.after(() => {
    globalThis.window = old;
  });
  for (const backend of ["NVIDIA", "Vulkan", "Metal", "CPU", "unavailable"]) {
    const ready = backend === "CPU" ? "slow" : backend !== "unavailable";
    for (const signedIn of [false, true])
      for (const rules of ["", "Use a list"]) {
        globalThis.window = {
          electronAPI: {
            localCleanupReady: async () => ready,
            chatgptStatus: async () => ({ signedIn }),
          },
        };
        const mode = await route.resolveCleanupMode(false, rules);
        for (const n of [1, 3, 4, 5, 6, 49, 50, 100]) {
          const text = Array(n).fill("word").join(" ");
          const skip = route.shouldSkipDictationCleanup("gpt-6-luna", text, mode, rules);
          const got = skip ? null : route.cleanupRouteFor(mode, text);
          let expected;
          if (!signedIn) expected = !ready || (!rules && n <= 3) ? null : "local";
          else if (rules) expected = "luna";
          else if (ready === true) expected = n <= 3 ? null : n >= 50 ? "luna" : "local";
          else expected = n <= 5 ? null : "luna";
          assert.equal(got, expected, "short route " + [backend, signedIn, rules, n].join(" "));
        }
      }
  }
});

test("graphics retries a slow start once and keeps a usable slow card", async (t) => {
  t.mock.method(process, "availableMemory", () => 8 * 1024 ** 3);
  let now = 0;
  t.mock.method(Date, "now", () => now);
  for (const [times, expected, route] of [
    [[1500, 1499], ["Vulkan0"], true],
    [[1500, 1501, 1500, 1500], ["Vulkan0", "Vulkan0"], true],
    [[1800, 1500, 2000, 4500], ["Vulkan0", "Vulkan0"], "slow"],
    [[4501], ["Vulkan0", "none"], "slow"],
    [[2000, 2000, 4501], ["Vulkan0", "Vulkan0", "none"], "slow"],
    [["wrong"], ["Vulkan0", "none"], "slow"],
  ]) {
    const r = setup(t);
    const launches = [];
    let last;
    t.mock.method(r, "listGraphics", async () => vulkan);
    t.mock.method(r, "launch", async ({ signal }, device) => {
      if (last) assert.ok(last.aborted, "stop the old runner before launching another");
      last = signal;
      launches.push(device.id);
      return { device: device.name, slow: 0 };
    });
    t.mock.method(r, "prepareRules", async () => {});
    t.mock.method(r, "complete", async (_, _s, user, n) => {
      if (n === 1) return;
      const elapsed = times.shift();
      const text =
        elapsed === "wrong" ? "wrong ".repeat(49) : user.match(/<transcript>\s*([^<]+)/)[1].trim();
      now += Number(elapsed) || 0;
      return {
        finish_reason: "stop",
        message: { content: JSON.stringify({ position: "new_sentence", text }) },
      };
    });
    t.mock.method(r, "isInstalled", async () => true);
    r.warm();
    await r.starting;
    assert.deepEqual(launches, expected, "restart slow graphics once before choosing the device");
    assert.equal(r.availability(), route, "keep slow graphics on the slow route");
    assert.equal(times.length, 0);
    if (r.connection.device === "Radeon" && route === "slow") {
      await r.stop();
      r.dictating = () => true;
      r.warm();
      await r.starting;
      assert.equal(
        r.connection?.device,
        "Radeon",
        "wake without running a benchmark during recording"
      );
      assert.equal(r.availability(), "slow");
    }
  }
});

test("a full card, failed start or fast result never pins the next startup", async (t) => {
  t.mock.method(process, "availableMemory", () => 8 * 1024 ** 3);
  for (const cause of ["memory", "exit", "fast"]) {
    const first = setup(t);
    fs.mkdirSync(first.runtime.directory, { recursive: true });
    const second = new LocalCleanup(
      path.dirname(first.root),
      undefined,
      null,
      "ubuntu-vulkan-x64.tar.gz"
    );
    t.after(() => second.shutdown());
    for (const r of [first, second]) {
      t.mock.method(r, "isInstalled", async () => true);
      t.mock.method(r, "listGraphics", async () => ({
        ...vulkan,
        freeMiB: r === first && cause === "memory" ? 500 : 4096,
      }));
      t.mock.method(r, "launch", async (_, d) => {
        if (r === first && cause === "exit" && d.id !== "none") throw Error("exit");
        return { device: d.name, slow: 0 };
      });
      t.mock.method(r, "prepareRules", async () => {});
      const speed = t.mock.method(r, "testSpeed", async () => true);
      await r.install({ automatic: true });
      await r.starting;
      if (r === second)
        assert.equal(speed.mock.callCount(), 1, "a new app start must check the card again");
      assert.equal(r.connection?.device, r === first && cause !== "fast" ? "CPU" : "Radeon");
      await r.shutdown();
    }
  }
});

test("startup accepts 3 GiB available on Mac and 3.5 GiB elsewhere", async (t) => {
  const r = setup(t, "macos-arm64.tar.gz");
  t.mock.method(os, "freemem", () => 512 * 1024 ** 2);
  const minimum = (process.platform === "darwin" ? 3 : 3.5) * 1024 ** 3;
  const available = t.mock.method(process, "availableMemory", () => minimum - 1);
  t.mock.method(r, "listGraphics", async () => null);
  const launch = t.mock.method(r, "launch", async () => ({ device: "CPU" }));
  t.mock.method(r, "prepareRules", async () => {});
  await assert.rejects(r.start(new AbortController().signal), { problem: "memory" });
  available.mock.mockImplementation(() => minimum);
  await assert.doesNotReject(
    r.start(new AbortController().signal),
    "allow the measured minimum even with few free pages"
  );
  assert.equal(launch.mock.callCount(), 1);
});

test("Windows packages install all three Microsoft libraries next to the executable", async (t) => {
  const { installBuild } = require("../../src/helpers/cleanupRuntime");
  const { Readable } = require("stream");
  const files = ["msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"];
  t.mock.method(require("unzipper").Open, "file", async () => ({
    files: [{ type: "File", path: "llama-server.exe", stream: () => Readable.from("fake") }],
  }));
  t.mock.method(fs.promises, "copyFile", async (src, dest) => {
    assert.equal(path.basename(path.dirname(src)), "cuda-speech");
    await fs.promises.writeFile(dest, path.basename(src));
  });
  for (const name of ["win-cpu-x64.zip", "win-vulkan-x64.zip"]) {
    const r = setup(t, name);
    const staging = r.runtime.directory + ".partial";
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(path.join(staging, r.runtime.file), "fake");
    await installBuild({ ...r.runtime, size: 4 }, () => {}, new AbortController().signal);
    assert.deepEqual(
      fs.readdirSync(r.runtime.directory).sort(),
      ["llama-server.exe", ...files],
      "load the three app-local libraries"
    );
    for (const f of files)
      assert.equal(fs.readFileSync(path.join(r.runtime.directory, f), "utf8"), f);
  }
});

test("only an explicit download resumes after a restart, until Remove", async (t) => {
  for (const phase of ["runtime", "between", "model"]) {
    const r = setup(t);
    const restart = () =>
      new LocalCleanup(path.dirname(r.root), undefined, null, "ubuntu-vulkan-x64.tar.gz");
    const fresh = restart();
    const untouched = t.mock.method(fresh, "installFiles", async () => {});
    await fresh.install({ automatic: true });
    assert.equal(untouched.mock.callCount(), 0);
    if (phase !== "runtime") {
      fs.mkdirSync(r.runtime.directory, { recursive: true });
      fs.writeFileSync(r.executable, "fake");
    }
    const fetch = t.mock.method(globalThis, "fetch", async () => {
      throw Error("close");
    });
    await r.install();
    await r.shutdown();
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
    if (phase === "model") fs.writeFileSync(path.join(r.directory, model + ".download"), "part");
    const next = restart();
    const resumed = t.mock.method(globalThis, "fetch", async () => {
      throw Error("offline");
    });
    await next.install({ automatic: true });
    assert.equal(resumed.mock.callCount(), 1, "resume a requested download on the next launch");
    if (phase === "model")
      assert.equal(resumed.mock.calls[0].arguments[1].headers.Range, "bytes=4-");
    await next.remove();
    await restart().install({ automatic: true });
    assert.equal(resumed.mock.callCount(), 1, "Remove stops the resume");
    resumed.mock.restore();
  }
});

test("memory pressure and a live recording prevent a graphics trial", async (t) => {
  const r = setup(t);
  const launch = t.mock.method(r, "launch", async () => {});
  t.mock.method(r, "listGraphics", async () => vulkan);
  const memory = t.mock.method(process, "availableMemory", () => 1024 ** 3);
  await assert.rejects(r.start(new AbortController().signal), { problem: "memory" });
  memory.mock.mockImplementation(() => 8 * 1024 ** 3);
  r.dictating = () => true;
  await assert.rejects(r.start(new AbortController().signal), /Recording/);
  assert.equal(launch.mock.callCount(), 0);
});

test("the saved slots contain only built-in rules and never a user request", async (t) => {
  const r = setup(t);
  r.controller = new AbortController();
  const c = { device: "CPU", slow: 0 };
  const calls = [],
    writes = [];
  t.mock.method(r, "complete", async (_, system, user, _n, _ms, _signal, examples) => {
    calls.push({ systemPrompt: system, examples, user });
    return { finish_reason: "stop", message: { content: "Clean result." } };
  });
  t.mock.method(r, "slot", async (_, action) => {
    if (action === "save") writes.push(calls.at(-1));
  });
  await r.prepareRules(c, r.controller.signal);
  r.connection = c;
  r.slowDevice = "none";
  const input = "Invented private request";
  r.prime(input, []);
  await r.clean(input, input, { examples: [{ role: "user", content: input }] });
  const base =
    require("../../src/locales/en/prompts.json").cleanupPrompt +
    PRESERVE_LANGUAGE +
    "\n\nLANGUAGE CONTEXT: The user speaks English.";
  const plain = requestStart(base, false);
  await r.clean(plain.systemPrompt, input, { examples: plain.examples });
  assert.deepEqual(
    writes,
    [false, true].map((f) => ({ ...requestStart(base, f), user: "ok" })),
    "no save after a user request"
  );
  assert.equal(calls.at(-1).user, input);
});

test("a slow runner that misses its deadline stops and backs off before retrying", async (t) => {
  const r = setup(t, "win-cpu-x64.zip");
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const complete = t.mock.method(r, "complete", async (_, _s, user, _n, _ms, signal) =>
    user === "first step"
      ? { finish_reason: "stop", message: { content: "Clean." } }
      : new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
  );
  for (const minutes of [1, 5, 15, 15]) {
    const expire = new AbortController();
    const timer = t.mock.method(AbortSignal, "timeout", () => expire.signal);
    r.slowDevice = "none";
    r.runtimeError = false;
    r.controller = new AbortController();
    r.connection = { device: "CPU", slow: 0 };
    if (minutes !== 1) await r.clean("rules", "first step", { instructionsFollow: true });
    const pending = r.clean("rules", "hello");
    await new Promise(setImmediate);
    expire.abort(new DOMException("deadline", "TimeoutError"));
    await assert.rejects(pending, /timed out/);
    await r.queue;
    assert.equal(r.availability(), false, "do not make the next dictation wait again");
    assert.equal(r.connection, null);
    assert.equal(
      r.retryAt,
      now + minutes * 60000,
      "a first step must not reset instruction retries"
    );
    await assert.rejects(r.clean("rules", "next"), /not ready/);
    clearTimeout(r.retryTimer);
    timer.mock.restore();
  }
  assert.equal(complete.mock.callCount(), 7);
});

test("skip an answer that cannot fit but keep the slow runner for short requests", async (t) => {
  const r = setup(t);
  r.slowDevice = vulkan.id;
  r.controller = new AbortController();
  r.connection = { device: "Radeon", slow: 0 };
  const complete = t.mock.method(r, "complete", async () => ({
    message: { content: "Clean." },
    finish_reason: "stop",
    timings: { predicted_per_second: 5 },
  }));
  await assert.rejects(r.clean("rules", "expired", { startedAt: Date.now() - 31000 }), /timed out/);
  assert.equal(r.availability(), "slow", "no runner failure when the call was never started");
  const long = { budgetText: "word ".repeat(200) };
  const first = r.clean("rules", "first", long);
  const queued = r.clean("rules", "queued", long);
  assert.equal(await first, "Clean.", "try without speed data");
  await assert.rejects(queued, /too long/, "check speed again after waiting");
  await assert.rejects(r.clean("rules", "next", long), /too long/, "skip a predicted timeout");
  await assert.rejects(
    r.clean("rules", "ten ".repeat(10), { startedAt: Date.now() - 29000 }),
    /too long/
  );
  assert.equal(complete.mock.callCount(), 1);
  assert.equal(r.availability(), "slow");
  assert.equal(await r.clean("rules", "short"), "Clean.");
  assert.equal(complete.mock.callCount(), 2);
  // 7.4 tokens/s on the slow Linux CPU. The wrapper adds seven words.
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  r.tokensPerSecond = 7.4;
  await assert.rejects(
    r.clean("rules", "word ".repeat(152), { json: true }),
    /too long/,
    "skip 145 field words on the slow CPU"
  );
  assert.equal(await r.clean("rules", "word ".repeat(151), { json: true }), "Clean.");
});

test("one 30 second budget includes both calls and a late answer cannot paste again", async (t) => {
  const r = setup(t);
  r.slowDevice = "none";
  r.controller = new AbortController();
  r.connection = { device: "CPU", slow: 0 };
  const late = Promise.withResolvers();
  const expire = new AbortController();
  const timers = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    timers.push(ms);
    return expire.signal;
  });
  t.mock.method(r, "answer", async (_, text) => (text === "first" ? "Clean." : late.promise));
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const first = await r.clean("rules", "first", { startedAt: now });
  const pasted = [];
  const request = r.clean("rules", "second", { startedAt: now - 29000 }).then(
    (text) => pasted.push(text),
    () => pasted.push(first)
  );
  await new Promise(setImmediate);
  assert.deepEqual(timers, [30000, 1000], "only one second remains for the instructions");
  expire.abort();
  await request;
  late.resolve("Late instructions.");
  await r.queue;
  assert.deepEqual(pasted, ["Clean."]);
});

test("Remove cancels startup, a slow card or sleeping CPU and survives a restart", async (t) => {
  t.mock.method(process, "availableMemory", () => 8 * 1024 ** 3);
  for (const phase of ["reading", "sleeping", "slow graphics", "fast graphics", "retry"]) {
    const runner = setup(t);
    fs.mkdirSync(runner.runtime.directory, { recursive: true });
    fs.mkdirSync(runner.directory, { recursive: true });
    fs.writeFileSync(runner.executable, "fake");
    fs.writeFileSync(path.join(runner.directory, model), "fake weights");
    const hasModel = t.mock.method(runner, "hasModel", async () =>
      fs.existsSync(path.join(runner.directory, model))
    );
    const reading = Promise.withResolvers();
    const launch = t.mock.method(runner, "launch", async (_opts, device) => ({
      device: device.name,
      slow: 0,
    }));
    t.mock.method(runner, "listGraphics", async () => (phase.includes("graphics") ? vulkan : null));
    t.mock.method(runner, "testSpeed", async () => phase !== "slow graphics");
    t.mock.method(runner, "complete", async (_c, _s, _u, _n, _ms, signal) => {
      if (phase === "reading") {
        reading.resolve();
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        signal.throwIfAborted();
      }
    });
    t.mock.method(runner, "slot", async (_c, _a, name) =>
      fs.writeFileSync(path.join(runner.cacheDir, name), "rules")
    );
    await runner.install();
    if (phase === "reading") await reading.promise;
    else await runner.starting;
    if (phase === "sleeping") await runner.stop();
    if (phase === "retry") {
      runner.runtimeError = true;
      runner.scheduleRetry();
    }
    const started = launch.mock.callCount();
    const status = await runner.remove();
    assert.equal(status.removed, true);
    assert.equal(status.state, "missing");
    assert.equal(runner.availability(), false);
    assert.equal(runner.retryAt, null);
    assert.equal(fs.existsSync(runner.cacheDir), false);
    assert.equal(fs.existsSync(runner.runtime.directory), false);
    assert.equal(await runner.hasModel(), false);
    runner.warm();
    await runner.install({ automatic: true });
    assert.equal(launch.mock.callCount(), started);
    hasModel.mock.restore();
    const next = new LocalCleanup(
      path.dirname(runner.root),
      undefined,
      null,
      "ubuntu-vulkan-x64.tar.gz"
    );
    const download = t.mock.method(next, "installFiles", async () => {});
    await next.install({ automatic: true });
    next.warm();
    assert.equal(next.removed, true);
    assert.equal(next.controller, undefined);
    assert.equal(download.mock.callCount(), 0);
  }
});

test("download counts only missing files and Remove includes the two saved prefixes", async (t) => {
  const r = setup(t, "win-cpu-x64.zip");
  assert.equal((await r.getStatus()).totalBytes, 2477053088 + 25679655);
  t.mock.method(r, "hasModel", async () => true);
  assert.equal((await r.getStatus()).totalBytes, 25679655);
  fs.mkdirSync(r.runtime.directory, { recursive: true });
  fs.writeFileSync(r.executable, "file");
  fs.mkdirSync(r.cacheDir);
  fs.writeFileSync(path.join(r.cacheDir, "one"), "one");
  fs.writeFileSync(path.join(r.cacheDir, "two"), "two");
  t.mock.method(r, "warm", () => {});
  await r.install({ automatic: true });
  assert.equal((await r.getStatus()).installedBytes, 2477053088 + 4 + 3 + 3);
});

test("the trial rejects a cut or reversed answer even with a normal stop", async (t) => {
  const r = setup(t);
  for (const cut of [0, 40, 45]) {
    const complete = t.mock.method(r, "complete", async (_, _s, user, n) => {
      if (n === 1) return;
      const words = user
        .match(/<transcript>\s*([^<]+)/)[1]
        .trim()
        .split(" ");
      const text = (cut ? words.slice(0, cut) : words.reverse()).join(" ");
      return { finish_reason: "stop", message: { content: JSON.stringify({ text }) } };
    });
    await assert.rejects(
      r.testSpeed({}, new AbortController().signal),
      /missing/,
      cut ? `reject ${cut} of 50 words` : "reject reversed words"
    );
    complete.mock.restore();
  }
});

test("invalid runner JSON cannot put response text in the graphics warning", async (t) => {
  const r = setup(t);
  const warnings = [];
  r.logger = { warn: (_, details) => warnings.push(details.error) };
  t.mock.method(process, "availableMemory", () => 8 * 1024 ** 3);
  t.mock.method(r, "listGraphics", async () => vulkan);
  t.mock.method(r, "launch", async () => ({ url: "http://localhost" }));
  t.mock.method(r, "prepareRules", async () => {});
  t.mock.method(globalThis, "fetch", async () => new Response("private malformed data"));
  await r.start(new AbortController().signal);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /private/, "never log response fragments");
});

test("the graphics trial allows a changed word and never logs answer text", async (t) => {
  const r = setup(t);
  const signal = new AbortController().signal;
  const complete = t.mock.method(r, "complete", async (_, _s, user, n) => {
    if (n === 1) return;
    const text = user
      .match(/<transcript>\s*([^<]+)/)[1]
      .trim()
      .replace("blue", "green");
    return { finish_reason: "stop", message: { content: JSON.stringify({ text }) } };
  });
  await assert.doesNotReject(r.testSpeed({}, signal), "allow one changed word without position");
  for (const [content, finish_reason, reason] of [
    ["private malformed data", "stop", /invalid JSON/],
    ['{"text":"private"}', "stop", /missing \d+ of \d+ words/],
    ['{"text":""}', "stop", /missing \d+ of \d+ words/],
    ['{"text":"private"}', "length", /incomplete/],
  ]) {
    complete.mock.mockImplementation(async () => ({ finish_reason, message: { content } }));
    await assert.rejects(
      r.testSpeed({}, signal),
      (error) => reason.test(error.message) && !error.message.includes("private")
    );
  }
  complete.mock.mockImplementation(async (_, _s, _user, n) => {
    if (n > 1) throw new DOMException("private", "TimeoutError");
  });
  await assert.rejects(r.testSpeed({}, signal), /4500 ms/);
});

test("a sleeping slow card reads the prompt while recording and shares the answer budget", async (t) => {
  const r = setup(t);
  r.slowDevice = vulkan.id;
  const priming = Promise.withResolvers();
  const calls = [];
  t.mock.method(r, "isInstalled", async () => true);
  t.mock.method(r, "start", async () => ({ device: "Radeon", slow: 0 }));
  t.mock.method(r, "complete", async (_, prompt, user) => {
    calls.push([prompt, user]);
    if (prompt === "plain") await priming.promise;
  });
  t.mock.method(r, "answer", async () => "Clean.");
  r.warm();
  r.prime("field", []);
  await r.starting;
  await r.queue;
  assert.deepEqual(calls, [["field", "ok"]], "warm the slow card before release");
  r.prime("field", []);
  await r.queue;
  assert.equal(calls.length, 1, "a slow card does not read the same rules again");
  r.prime("plain", []);
  await new Promise(setImmediate);
  assert.deepEqual(calls.at(-1), ["plain", "ok"]);
  const expired = new AbortController();
  const timer = t.mock.method(AbortSignal, "timeout", () => expired.signal);
  const answer = r.clean("plain", "raw");
  await new Promise(setImmediate);
  assert.equal(timer.mock.calls[0].arguments[0], 30000);
  expired.abort();
  await assert.rejects(answer, /timed out/);
  priming.resolve();
  await r.queue;
  assert.equal(r.availability(), false, "back off if the pending rule read used the deadline");
  assert.equal(r.answer.mock.callCount(), 0);
});

test("a fast trial needs two full answers and stops if recording starts", async (t) => {
  const r = setup(t);
  const signal = new AbortController().signal;
  const complete = t.mock.method(r, "complete", async (_, _s, user, n) => ({
    finish_reason: "stop",
    message: {
      content: JSON.stringify({
        position: "new_sentence",
        text: n === 1 ? "" : user.match(/<transcript>\s*([^<]+)/)[1].trim(),
      }),
    },
  }));
  await r.testSpeed({}, signal);
  assert.equal(complete.mock.callCount(), 3);
  assert.equal(complete.mock.calls[0].arguments[3], 1);
  assert.equal(complete.mock.calls[1].arguments[7], true);
  complete.mock.mockImplementation(async () => ({
    finish_reason: "stop",
    message: { content: '{"text":"short"}' },
  }));
  await assert.rejects(r.testSpeed({}, signal), /missing/);
  fs.mkdirSync(r.runtime.directory, { recursive: true });
  t.mock.method(process, "availableMemory", () => 8 * 1024 ** 3);
  t.mock.method(r, "listGraphics", async () => vulkan);
  let speaking = false;
  r.dictating = () => speaking;
  t.mock.method(r, "launch", async () => ({ device: "Radeon" }));
  const started = Promise.withResolvers();
  complete.mock.mockImplementation(async (_c, _s, _text, _n, _ms, abort) => {
    started.resolve();
    await new Promise((resolve) => abort.addEventListener("abort", resolve, { once: true }));
    abort.throwIfAborted();
  });
  const trial = r.start(signal);
  await started.promise;
  speaking = true;
  await assert.rejects(trial, { name: "AbortError" });
  assert.ok(!r.slowDevice);
});

test("incomplete CPU rule setup resumes before the next recording", async (t) => {
  const r = setup(t, "win-cpu-x64.zip");
  t.mock.method(r, "isInstalled", async () => true);
  const warm = t.mock.method(r, "warm", () => {});
  fs.mkdirSync(r.cacheDir, { recursive: true });
  t.mock.method(r, "complete", async () => {});
  t.mock.method(r, "slot", async (_, action, file) => {
    if (action === "save") fs.writeFileSync(path.join(r.cacheDir, file), "rules");
  });
  await r.prepareRules({}, new AbortController().signal);
  await r.install({ automatic: true });
  assert.equal(warm.mock.callCount(), 0);
  fs.unlinkSync(path.join(r.cacheDir, fs.readdirSync(r.cacheDir)[0]));
  await r.install({ automatic: true });
  assert.equal(warm.mock.callCount(), 1, "resume the missing prefix in the background");
});

test("a request at the five-minute boundary can wait for the previous runner to exit", async (t) => {
  const r = setup(t);
  r.slowDevice = "Vulkan0";
  r.controller = new AbortController();
  r.connection = { device: "Radeon", slow: 0 };
  const stopped = Promise.withResolvers();
  r.closed = stopped.promise;
  t.mock.method(r, "isInstalled", async () => true);
  t.mock.method(r, "start", async () => ({ device: "Radeon", slow: 0 }));
  t.mock.method(r, "answer", async () => "Clean.");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  r.idle();
  t.mock.timers.tick(300000);
  const answer = r.clean("rules", "clean").catch(() => null);
  await new Promise(setImmediate);
  stopped.resolve();
  assert.equal(await answer, "Clean.", "wake again after an idle stop");
});

test("an idle CPU process stops after five minutes", async (t) => {
  const r = setup(t);
  r.slowDevice = "none";
  r.connection = { device: "CPU", slow: 0 };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  r.idle();
  t.mock.timers.tick(299999);
  assert.ok(r.connection);
  t.mock.timers.tick(1);
  assert.equal(r.connection, null);
  assert.equal(r.availability(), "slow");
});
