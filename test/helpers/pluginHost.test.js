const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const PluginHost = require("../../src/helpers/pluginHost");
const removeFolder = require("./harness/removeFolder");

const isRunning = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitForEnd = async (pid) => {
  assert.ok(pid);
  for (let i = 0; i < 50 && isRunning(pid); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(isRunning(pid), false);
};

// Each plugin notes its process id at load, and if an older process still runs then.
const HEAD = `
  import fs from "node:fs";
  import { spawn } from "node:child_process";
  const note = (name, value) => fs.appendFileSync(name, value + "\\n");
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  if (fs.existsSync("pids")) {
    for (const pid of fs.readFileSync("pids", "utf8").trim().split("\\n")) {
      try { process.kill(Number(pid), 0); note("two-at-once", pid); } catch {}
    }
  }
  note("pids", process.pid);
  const startProgram = () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    note("program", child.pid);
  };
`;

function setup(t, source, options) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ow-plugin-"));
  const main = path.join(folder, "plugin.mjs");
  const dataDir = path.join(folder, "data");
  fs.writeFileSync(main, HEAD + source);
  const host = new PluginHost({ main, dataDir, verify: async () => {}, ...options });
  t.after(async () => {
    await host.stop();
    await removeFolder(folder);
  });
  const read = (name) => {
    const file = path.join(dataDir, name);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
  };
  return { host, main, dataDir, read, say: (text) => host.dictate({ hotkey: "talk", text }) };
}

test("two quick dictations arrive in order, one at a time", async (t) => {
  const { host, say, read } = setup(
    t,
    `export default (app) => ({
      async onDictation({ hotkey, text }) {
        note("log", "start " + text);
        await wait(text === "one" ? 150 : 0);
        note("log", "end " + text);
        return hotkey + ": " + text + " " + app.dataDir.endsWith("data") + "\\n" + "x".repeat(99);
      },
    })`
  );
  const answers = await Promise.all([say("one"), say("two")]);
  assert.deepEqual(read("log"), ["start one", "end one", "start two", "end two"]);
  assert.equal(answers[0].text, `talk: one true ${"x".repeat(25)}`, "one line, 40 characters");
  assert.equal(read("pids").length, 1, "the process stays running");
  assert.equal(host.error, "");
});

test("the plugin sets its targets while it loads and later, and wrong ones throw", async (t) => {
  const calls = [];
  const { say } = setup(
    t,
    `export default (app) => {
      app.setTargets([{ id: "a", name: "A", more: 1 }]);
      return {
        onDictation({ text }) {
          app.setTargets(...JSON.parse(text));
          return "Set";
        },
      };
    }`,
    { onTargets: (...call) => calls.push(call) }
  );
  const [a, b] = ["a", "b"].map((id) => ({ id, name: id }));
  assert.deepEqual(await say(JSON.stringify([[a, b], "b"])), { text: "Set" });
  assert.deepEqual(await say(JSON.stringify([[]])), { text: "Set" });
  assert.deepEqual(calls, [
    [[{ id: "a", name: "A" }], undefined],
    [[a, b], "b"],
    [[], undefined],
  ]);
  for (const wrong of [
    [],
    [{}],
    [[null]],
    [[a, a]],
    [[{ id: "", name: "A" }]],
    [[{ id: 1, name: "A" }]],
    [[{ id: "a", name: " " }]],
    [[{ id: "a" }]],
    [[a], "b"],
  ]) {
    const { code } = await say(JSON.stringify(wrong));
    assert.equal(code, "error", JSON.stringify(wrong));
  }
  assert.equal(calls.length, 3);
});

test("a page call answers while a text is sent, and one that hangs ends nothing", async (t) => {
  const { host, say, read } = setup(
    t,
    `export default () => ({
      async onDictation({ text }) {
        note("log", "start");
        await wait(1500);
        return text;
      },
      async onPage({ type }) {
        if (type === "hang") await new Promise(() => {});
        if (type === "fail") throw new Error("No list.");
        return { type, more: [1] };
      },
    })`,
    { pageLimitMs: 300 }
  );
  const sending = say("one");
  while (!read("log").length) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(await host.page({ type: "list" }), { result: { type: "list", more: [1] } });
  assert.deepEqual(await host.page({ type: "fail" }), { error: "No list." });
  assert.match((await host.page({ type: "hang" })).error, /did not answer/);
  assert.deepEqual(await sending, { text: "one" });
  assert.equal(read("pids").length, 1);

  const cut = host.page({ type: "hang" });
  await host.stop();
  assert.match((await cut).error, /did not answer/);
  assert.match((await host.page({ type: "list" })).error, /off/);
});

test("the plugin gets system variables and none of the app's keys", async (t) => {
  process.env.MISTRAL_API_KEY = "secret-1";
  process.env.SOME_NEW_TOKEN = "secret-2";
  t.after(() => {
    delete process.env.MISTRAL_API_KEY;
    delete process.env.SOME_NEW_TOKEN;
  });
  const { say, read } = setup(
    t,
    `export default () => ({
      onDictation() { note("env", JSON.stringify(process.env)); },
    })`
  );
  assert.deepEqual(await say("hi"), { text: "" });
  const env = JSON.parse(read("env")[0]);
  assert.ok(Object.keys(env).some((name) => name.toUpperCase() === "PATH"));
  assert.ok(!JSON.stringify(env).includes("secret-"));
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
});

test("a crash ends the running call, and the waiting one goes to a new process", async (t) => {
  const { say, read } = setup(
    t,
    `export default () => ({
      onDictation({ text }) {
        if (text === "two") return "Got two";
        startProgram();
        process.exit(3);
      },
    })`
  );
  const answers = await Promise.all([say("one"), say("two")]);
  assert.deepEqual(answers, [{ code: "stopped" }, { text: "Got two" }]);
  assert.equal(read("pids").length, 2);
  assert.deepEqual(read("two-at-once"), []);
  await waitForEnd(Number(read("program")[0]));
});

test("a hang ends with the time limit, with the programs the plugin started", async (t) => {
  const { host, say, read } = setup(
    t,
    `export default () => ({
      async onDictation({ text }) {
        if (text === "two") return "Got two";
        startProgram();
        await new Promise(() => {});
      },
    })`,
    { callLimitMs: 1500 }
  );
  const first = say("one");
  const second = say("two");
  assert.deepEqual(await first, { code: "stopped" });
  void host.start().catch(() => {}); // A key press at the same time must not start one more.
  assert.deepEqual(await second, { text: "Got two" });
  assert.equal(read("pids").length, 2);
  assert.deepEqual(read("two-at-once"), []);
  await waitForEnd(Number(read("program")[0]));
});

test("Turn off ends the running and the waiting text, and nothing starts again", async (t) => {
  const { host, say, read } = setup(
    t,
    `export default () => ({
      async onDictation({ text }) { note("got", text); await wait(60000); },
    })`
  );
  const answers = [];
  for (const text of ["one", "two"]) void say(text).then((answer) => answers.push(answer));
  while (!read("got").length) await new Promise((r) => setTimeout(r, 20));
  const ended = host.stop();
  // At once: while the process ends, the plugin could still answer with an error of its own.
  await new Promise(setImmediate);
  assert.deepEqual(answers, [{ code: "stopped" }, { code: "off" }]);
  await ended;
  assert.deepEqual(await say("three"), { code: "off" });
  assert.deepEqual(read("got"), ["one"]);
  assert.equal(read("pids").length, 1);
});

test("the plugin ends when the app is gone", async (t) => {
  const { host, read } = setup(
    t,
    `export default () => { setInterval(() => {}, 1000); return { onDictation() {} }; };`
  );
  await host.start();
  host.child.disconnect();
  await waitForEnd(Number(read("pids")[0]));
});

test("a plugin that cannot load gives its reason and is tried again", async (t) => {
  const { host, main, dataDir, say, read } = setup(
    t,
    `throw new Error("No settings.\\n  Write them.");`
  );
  assert.deepEqual(await say("one"), { code: "start", message: "No settings. Write them." });
  assert.equal(host.error, "No settings. Write them.");
  assert.match(read("plugin.log").join("\n"), /at file:/, "the log has the full error");

  fs.writeFileSync(main, "export const other = 1;");
  assert.match((await say("two")).message, /default export/);
  fs.writeFileSync(main, "process.exit(1);");
  assert.ok((await say("three")).message.endsWith(` ${path.join(dataDir, "plugin.log")}`));
  fs.writeFileSync(main, "export default () => ({ ondictation() {} });");
  assert.deepEqual(await say("four"), {
    code: "error",
    message: "The plugin has no onDictation.",
  });
  assert.equal(host.error, "");
});

test("a plugin that hangs while it loads is stopped", async (t) => {
  const { say, read } = setup(t, "while (true);", { loadLimitMs: 1500 });
  assert.match((await say("one")).message, /in time/);
  const pid = Number(read("pids")[0]);
  for (let i = 0; i < 50 && isRunning(pid); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(isRunning(pid), false);
});

test("no process starts when the check before it fails", async (t) => {
  const { host, say, read } = setup(t, "export default () => ({});", {
    verify: async () => {
      host.off = true; // What Turn off does when the files changed.
      throw new Error("changed");
    },
  });
  assert.deepEqual(await say("one"), { code: "off" });
  assert.deepEqual(read("pids"), []);
});
