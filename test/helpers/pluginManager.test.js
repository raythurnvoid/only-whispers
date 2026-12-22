const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const PluginManager = require("../../src/helpers/pluginManager");
const removeFolder = require("./harness/removeFolder");

const MANIFEST = {
  api: 1,
  name: "T3 Code",
  main: "plugin.mjs",
  hotkeys: [{ id: "talk", title: "Talk to the agent", type: "dictation" }],
};
const CODE = `
  import fs from "node:fs";
  export default () => ({
    async onDictation({ hotkey, text }) {
      fs.appendFileSync("got", hotkey + " " + text + "\\n");
      if (text === "slow") await new Promise((resolve) => setTimeout(resolve, 60000));
      return "Got it";
    },
  });
`;

// Sets the targets of the file "first" while it loads, and the ones of a text that is a list.
const TARGETS_CODE = `
  import fs from "node:fs";
  export default (app) => {
    const set = (text) => app.setTargets(...JSON.parse(text));
    if (fs.existsSync("first")) set(fs.readFileSync("first", "utf8"));
    return {
      async onDictation({ text, target }) {
        if (text.startsWith("[")) set(text);
        if (text === "crash") process.exit(1);
        if (text === "slow") await new Promise((resolve) => setTimeout(resolve, 60000));
        return target + ": " + text;
      },
    };
  };
`;
const PAGE_CODE = `
  export default (app) => {
    app.setTargets([{ id: "a", name: "A" }, { id: "b", name: "B" }]);
    return {
      onPage(message) {
        if (message === "bad") throw new Error("Not this one.");
        return { got: message };
      },
    };
  };
`;
const NEXT = { id: "next", title: "Next chat", type: "next-target" };
const targets = (ids) => [...ids].map((id) => ({ id, name: id.toUpperCase() }));

function setup(t, { code = CODE, manifest = MANIFEST, appPlugins = new Map() } = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "ow-plugins-"));
  const folder = path.join(userData, "plugins", "t3code");
  fs.mkdirSync(folder, { recursive: true });
  const write = (name, content) => fs.writeFileSync(path.join(folder, name), content);
  // Some Windows editors write this mark first.
  write("only-whispers-plugin.json", "\uFEFF" + JSON.stringify(manifest));
  write("plugin.mjs", code);

  const world = {
    answer: true,
    recording: false,
    asked: [],
    changed: [],
    shown: [],
    notices: [],
    slots: new Map(),
    takenKey: "", // By the normal hotkey.
    savedNormalKey: "Control+Super",
    whileReadingNormalKey: () => {},
    whileAsking: () => {},
    registerMs: 0,
  };
  const managers = [];
  const create = () => {
    const manager = new PluginManager(userData, {
      hotkeyManager: {
        registerSlot: async (slot, key, _callback, { plugin }) => {
          if (key === world.takenKey) {
            return { success: false, error: "taken", conflictSlot: "dictation" };
          }
          if (world.registerMs) await new Promise((r) => setTimeout(r, world.registerMs));
          world.slots.delete(slot); // KDE does this before it asks.
          if (key === "F21") return { success: false, error: "taken" };
          world.slots.set(slot, { key, plugin });
          return { success: true };
        },
        unregisterSlot: (slot) => void world.slots.delete(slot),
        notifyRestoreFailures: (key) => world.notices.push(key),
        getSavedDictationHotkey: async () => {
          await world.whileReadingNormalKey();
          return world.savedNormalKey;
        },
      },
      windowManager: {
        createPluginHotkeyCallback: () => () => {},
        isDictationActive: () => world.recording,
        sendPluginTarget: (change) => world.shown.push(change),
      },
      confirmTurnOn: async (question) => {
        world.asked.push(question);
        world.whileAsking();
        return world.answer;
      },
      onHotkeysChanged: () => {},
      onFilesChanged: (name) => world.changed.push(name),
      appPlugins,
    });
    managers.push(manager);
    return manager;
  };
  t.after(async () => {
    await Promise.all(
      managers.flatMap((manager) => [manager.stopAll(), ...manager.ended.values()])
    );
    await removeFolder(userData);
  });
  const got = () => {
    const file = path.join(folder, "data", "got");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
  };
  return { userData, folder, write, world, create, manager: create(), got };
}

const until = async (check) => {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(check());
};
const SLOT = "plugin:t3code:talk";
const plugin = (world) => world.slots.get(SLOT).plugin;

// Four at a time: each case has its own folder and processes.
describe("the plugin manager", { concurrency: 4 }, () => {
  test("Turn on asks first, then the hotkey sends text, also after a restart", async (t) => {
    const { folder, world, manager, create, got } = setup(t);
    const off = { on: false, hotkeys: [], page: false, problem: null };
    assert.deepEqual(await manager.list(), [
      { id: "t3code", name: "T3 Code", description: "", ...off },
    ]);
    world.answer = false;
    await manager.turnOn("t3code");
    assert.deepEqual(world.asked, [{ name: "T3 Code", folder, fromApp: false }]);
    assert.equal((await manager.list())[0].on, false);
    assert.ok(!fs.existsSync(path.join(folder, "data")), "nothing ran before the yes");

    world.answer = true;
    await manager.turnOn("t3code");
    assert.deepEqual(await manager.setHotkey("t3code", "talk", "F21"), {
      success: false,
      message: "taken",
    });
    assert.deepEqual(await manager.setHotkey("t3code", "talk", "F22"), { success: true });
    assert.equal((await manager.setHotkey("t3code", "talk", "F21")).success, false);
    assert.equal(world.slots.get(SLOT)?.key, "F22", "a refused change keeps the old key");
    assert.deepEqual((await manager.list())[0], {
      id: "t3code",
      name: "T3 Code",
      description: "",
      on: true,
      hotkeys: [{ id: "talk", title: "Talk to the agent", type: "dictation", key: "F22" }],
      page: false,
      problem: null,
    });
    assert.deepEqual(await manager.send(plugin(world), "hello"), { text: "Got it" });
    await manager.stopAll();

    world.slots.clear();
    const next = create();
    await next.restore();
    assert.equal(world.slots.get(SLOT).key, "F22");
    assert.deepEqual(await next.send(plugin(world), "again"), { text: "Got it" });
    assert.deepEqual(got(), ["talk hello", "talk again"]);

    await next.setHotkey("t3code", "talk", "");
    assert.equal(world.slots.size, 0);
  });

  test("the app keeps the targets and the chosen one, and a text goes there", async (t) => {
    const manifest = { ...MANIFEST, api: 2, hotkeys: [...MANIFEST.hotkeys, NEXT] };
    const { folder, world, manager, create } = setup(t, { code: TARGETS_CODE, manifest });
    const first = path.join(folder, "data", "first");
    fs.mkdirSync(path.dirname(first));
    fs.writeFileSync(first, JSON.stringify([targets("abc")]));
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "talk", "F22");
    assert.equal(world.slots.get(SLOT).plugin.type, "dictation");
    const next = { slot: "plugin:t3code:next" };
    const chosen = (from = manager) => from.getTarget(plugin(world))?.name;
    const say = (text, from = manager) =>
      from.send({ ...plugin(world), target: from.getTarget(plugin(world)) }, text);
    assert.equal(chosen(), "A");

    manager.next(next);
    assert.deepEqual(world.shown, [
      {
        id: "t3code",
        name: "T3 Code",
        target: { id: "b", name: "B" },
        targets: targets("abc"),
        place: "2/3",
        pressed: true,
      },
    ]);
    assert.deepEqual(await say("hello"), { text: "b: hello" });

    // The loading plugin sets its targets again without a choice.
    manager.turnOff("t3code");
    manager.next(next);
    assert.equal(world.shown.length, 1, "it is off");
    await manager.turnOn("t3code");
    assert.equal(chosen(), "B");
    await manager.stopAll();
    fs.rmSync(first);
    const restarted = create();
    await restarted.restore();
    assert.equal(chosen(restarted), "B", "before the plugin has loaded");
    restarted.next(next);
    assert.equal(chosen(restarted), "C");
    restarted.next(next);
    assert.equal(chosen(restarted), "A", "the first one comes after the last one");
    assert.deepEqual(await say("again", restarted), { text: "a: again" });
  });

  test("a new list keeps the choice, or picks the one at its place", async (t) => {
    const { world, manager } = setup(t, { code: TARGETS_CODE });
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "talk", "F22");
    manager.next(plugin(world));
    assert.deepEqual(world.shown, [], "a plugin without targets");
    const set = async (ids, ...chosen) => {
      await manager.send(plugin(world), JSON.stringify([targets(ids), ...chosen]));
      const { target, place, pressed } = world.shown.at(-1);
      assert.deepEqual(manager.getTarget(plugin(world)), target);
      assert.equal(pressed, false);
      return target && `${target.name} ${place}`;
    };
    assert.equal(await set("abcd"), "A 1/4");
    assert.equal(await set("abcd", "c"), "C 3/4");
    assert.equal(await set("xabcd"), "C 4/5", "the same one at a new place");
    assert.equal(await set("xabd"), "D 4/4", "it is gone");
    assert.equal(await set("xa"), "A 2/2", "it was the last one");
    assert.equal(await set(""), null);
    assert.equal(await set("ab"), "A 1/2");
    await manager.send(
      plugin(world),
      JSON.stringify([[{ id: "a", name: ` a\n${"b".repeat(99)}` }]])
    );
    assert.equal(world.shown.at(-1).target.name, `a ${"b".repeat(78)}`, "one line of 80");
  });

  test("the page gets its file and targets, picks a target and calls the plugin", async (t) => {
    const manifest = { ...MANIFEST, page: "page.html" };
    const { write, world, manager } = setup(t, { code: PAGE_CODE, manifest });
    write("page.html", "<p>Hi</p>");
    assert.equal((await manager.list())[0].page, false, "it shows only while the plugin is on");
    assert.equal(await manager.getPage("t3code"), null);
    assert.equal(await manager.callPage("t3code", "hello"), null);
    manager.choose("t3code", "b");

    await manager.turnOn("t3code");
    assert.equal((await manager.list())[0].page, true);
    const page = { html: "<p>Hi</p>", targets: targets("ab"), chosen: "a" };
    assert.deepEqual(await manager.getPage("t3code"), page);
    manager.choose("t3code", "b");
    const { target, targets: all, pressed } = world.shown.at(-1);
    assert.deepEqual([target.id, all, pressed], ["b", targets("ab"), false]);
    manager.choose("t3code", "gone");
    assert.equal(world.shown.length, 1);
    assert.deepEqual(await manager.getPage("t3code"), { ...page, chosen: "b" });

    assert.deepEqual(await manager.callPage("t3code", { n: 1 }), { result: { got: { n: 1 } } });
    assert.deepEqual(await manager.callPage("t3code", "bad"), { error: "Not this one." });
  });

  test("a changed page turns the plugin off, also in the data folder", async (t) => {
    for (const page of ["page.html", "data/page.html"]) {
      const { folder, write, manager } = setup(t, { manifest: { ...MANIFEST, page } });
      fs.mkdirSync(path.join(folder, "data"));
      write(page, "old");
      await manager.turnOn("t3code");
      assert.equal((await manager.list())[0].on, true);
      write(page, "new");
      assert.deepEqual((await manager.list())[0].problem, { code: "changed" }, page);
    }
  });

  test("a switch works while the plugin sends a text and after a crash", async (t) => {
    const { world, manager } = setup(t, { code: TARGETS_CODE });
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "talk", "F22");
    await manager.send(plugin(world), JSON.stringify([targets("ab")]));
    const chosen = () => manager.getTarget(plugin(world)).name;
    const slow = manager.send(plugin(world), "slow");
    manager.next(plugin(world));
    assert.equal(chosen(), "B");
    manager.hosts.get("t3code").child.kill();
    assert.deepEqual(await slow, { code: "stopped" });
    manager.next(plugin(world));
    assert.equal(chosen(), "A");
    assert.deepEqual(await manager.send(plugin(world), "crash"), { code: "stopped" });
    manager.next(plugin(world));
    assert.equal(chosen(), "B");
  });

  // Rule A: Turn off with one text on its way, one that waits and one still being spoken.
  for (const how of ["Turn off", "changed files"]) {
    test(`${how} ends every text of the plugin, and none is sent later`, async (t) => {
      const { write, world, manager, got } = setup(t);
      await manager.turnOn("t3code");
      await manager.setHotkey("t3code", "talk", "F22");
      const before = plugin(world);
      const onItsWay = manager.send(before, "slow");
      const waiting = manager.send(before, "waiting");
      await until(() => got().length === 1);

      world.recording = true;
      if (how === "Turn off") {
        manager.turnOff("t3code");
      } else {
        write("plugin.mjs", `${CODE}// new`);
        assert.deepEqual((await manager.list())[0].problem, { code: "changed" });
        assert.deepEqual(world.changed, ["T3 Code"]);
      }
      assert.deepEqual(await onItsWay, { code: "stopped" }, "it may have arrived");
      assert.deepEqual(await waiting, { code: "off" });
      assert.ok(world.slots.has(SLOT), "the recording can still end with its key");

      await manager.turnOn("t3code");
      assert.deepEqual(await manager.send(before, "still spoken"), { code: "off" });
      assert.deepEqual(await manager.send(plugin(world), "new"), { text: "Got it" });
      assert.deepEqual(got(), ["talk slow", "talk new"]);

      manager.turnOff("t3code");
      world.recording = false;
      await until(() => !world.slots.has(SLOT));
    });
  }

  test("changed files turn the plugin off before its code runs again", async (t) => {
    const { folder, write, world, manager, create, got } = setup(t);
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "talk", "F22");
    // The plugin's own data and files that the system writes are not a change.
    write(".DS_Store", "x");
    fs.mkdirSync(path.join(folder, "node_modules"));
    write(path.join("node_modules", "x.js"), "x");
    write(path.join("data", "settings.json"), "{}");
    assert.equal((await manager.list())[0].on, true);
    await manager.stopAll();

    write("extra.mjs", "");
    const next = create();
    const restored = plugin(world);
    await next.restore();
    assert.deepEqual(await next.send(restored, "hello"), { code: "off" });
    await until(() => world.changed.length === 1);
    const row = (await next.list())[0];
    assert.deepEqual([row.on, row.problem], [false, { code: "changed" }]);
    assert.deepEqual(got(), []);

    await next.turnOn("t3code");
    assert.deepEqual((await next.list())[0].hotkeys[0].key, "F22", "the key is remembered");
    next.turnOff("t3code");
    assert.equal((await next.list())[0].problem, null);
  });

  for (const main of ["data/plugin.mjs", "linked/plugin.mjs"]) {
    test(`a changed main file is noticed in ${main}`, async (t) => {
      const { userData, folder, write, manager } = setup(t, { manifest: { ...MANIFEST, main } });
      if (main.startsWith("linked")) {
        fs.mkdirSync(path.join(userData, "elsewhere"));
        fs.symlinkSync(path.join(userData, "elsewhere"), path.join(folder, "linked"), "junction");
      } else {
        fs.mkdirSync(path.join(folder, path.dirname(main)));
      }
      write(main, CODE);
      await manager.turnOn("t3code");
      assert.equal((await manager.list())[0].on, true);
      write(main, `${CODE}// new`);
      assert.deepEqual((await manager.list())[0].problem, { code: "changed" });
    });
  }

  test("code that changes while the dialog is open does not run", async (t) => {
    const { write, world, manager } = setup(t);
    world.whileAsking = () => write("plugin.mjs", `${CODE}// new`);
    await manager.turnOn("t3code");
    const row = (await manager.list())[0];
    assert.deepEqual([row.on, row.problem.code], [false, "failed"]);
  });

  test("a folder named Data is the plugin's own data on Windows and macOS", async (t) => {
    const { folder, manager } = setup(t);
    fs.mkdirSync(path.join(folder, "Data"));
    await manager.turnOn("t3code");
    assert.equal((await manager.list())[0].on, true, "its log file is not a change");
  });

  test("Turn off works when plugins.json cannot be saved, and it is saved later", async (t) => {
    const { userData, world, manager, got } = setup(t);
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "talk", "F22");
    const onItsWay = manager.send(plugin(world), "slow");
    const waiting = manager.send(plugin(world), "waiting");
    await until(() => got().length === 1);

    // A folder in the way fails like a file that another program holds.
    const inTheWay = path.join(userData, "plugins.json.new");
    fs.mkdirSync(inTheWay);
    manager.turnOff("t3code");
    assert.deepEqual([await onItsWay, await waiting], [{ code: "stopped" }, { code: "off" }]);
    await until(() => world.slots.size === 0);
    const isOnAtTheNextStart = () =>
      Boolean(JSON.parse(fs.readFileSync(path.join(userData, "plugins.json"), "utf8")).t3code.hash);
    assert.equal(isOnAtTheNextStart(), true);
    fs.rmdirSync(inTheWay);
    await until(() => !isOnAtTheNextStart());
  });

  test("a Turn off that could not be saved is saved when the app quits", async (t) => {
    const { userData, manager } = setup(t);
    await manager.turnOn("t3code");
    const inTheWay = path.join(userData, "plugins.json.new");
    fs.mkdirSync(inTheWay);
    manager.turnOff("t3code");
    fs.rmdirSync(inTheWay);
    void manager.stopAll();
    const saved = JSON.parse(fs.readFileSync(path.join(userData, "plugins.json"), "utf8"));
    assert.equal(saved.t3code.hash, undefined);
  });

  // A press can find changed files. The pill reports the recording some milliseconds later.
  test("the hotkey stays when a recording starts right after a Turn off", async (t) => {
    const { world, manager } = setup(t);
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "talk", "F22");
    manager.turnOff("t3code");
    await new Promise((r) => setTimeout(r, 50));
    world.recording = true;
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(world.slots.has(SLOT), "the recording can still end with its key");
    world.recording = false;
    await until(() => !world.slots.has(SLOT));
  });

  test("the hotkey stays when the plugin is on again before the hotkey was removed", async (t) => {
    const { world, manager } = setup(t);
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "talk", "F22");
    world.recording = true;
    manager.turnOff("t3code");
    await manager.turnOn("t3code");
    world.recording = false;
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(world.slots.has(SLOT));
  });

  // GNOME and KDE set the normal hotkey some time after the plugins.
  test("at a start, the normal hotkey keeps its key", async (t) => {
    const { world, manager, create } = setup(t);
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "talk", "F22");
    await manager.stopAll();
    world.slots.clear();
    world.savedNormalKey = "F22";
    const next = create();
    await next.restore();
    assert.equal(world.slots.size, 0);
    assert.equal((await next.list())[0].hotkeys[0].key, "");
  });

  test("Settings knows at once which plugins are on at a start", async (t) => {
    const { world, manager, create } = setup(t);
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "talk", "F22");
    await manager.stopAll();
    world.slots.clear();
    const next = create();
    world.whileReadingNormalKey = async () => {
      assert.equal((await next.list())[0].on, true);
      await next.turnOn("t3code");
      assert.equal(world.asked.length, 1, "it does not ask again");
      next.turnOff("t3code");
    };
    await next.restore();
    assert.equal(world.slots.size, 0, "a Turn off in that time counts");
  });

  test("a key that is refused once at a start comes back at the next one", async (t) => {
    const { world, manager, create } = setup(t);
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "talk", "F22");
    await manager.stopAll();
    world.slots.clear();
    world.takenKey = "F22";
    const second = create();
    await second.restore();
    assert.equal(world.slots.size, 0);
    assert.deepEqual(world.notices, ["F22"]);
    second._save();
    await second.stopAll();
    world.takenKey = "";
    await create().restore();
    assert.equal(world.slots.get(SLOT).key, "F22");
  });

  test("quit ends a plugin that still loads", async (t) => {
    const { folder, manager } = setup(t, {
      code: `
        import fs from "node:fs";
        fs.writeFileSync("pid", String(process.pid));
        while (true) {}
      `,
    });
    const turningOn = manager.turnOn("t3code");
    const pidFile = path.join(folder, "data", "pid");
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8"));
    await manager.stopAll();
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.throws(() => process.kill(pid, 0), "it still runs");
    await turningOn;
    assert.equal((await manager.list())[0].on, false);
  });

  test("Turn on right after Turn off waits for the end of the old process", async (t) => {
    const { folder, manager } = setup(t, {
      code: `
      import fs from "node:fs";
      if (fs.existsSync("pid")) {
        try {
          process.kill(Number(fs.readFileSync("pid", "utf8")), 0);
          fs.writeFileSync("two-at-once", "");
        } catch {}
      }
      fs.writeFileSync("pid", String(process.pid));
      export default () => ({ onDictation: () => "Got it" });
    `,
    });
    await manager.turnOn("t3code");
    manager.turnOff("t3code");
    await manager.turnOn("t3code");
    assert.equal((await manager.list())[0].on, true);
    assert.equal(fs.existsSync(path.join(folder, "data", "two-at-once")), false);
  });

  test("a saved key that another hotkey has now is forgotten at Turn on", async (t) => {
    const { world, manager } = setup(t);
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "talk", "F22");
    manager.turnOff("t3code");
    await until(() => !world.slots.has(SLOT));
    world.takenKey = "F22";
    await manager.turnOn("t3code");
    assert.deepEqual(world.notices, ["F22"], "the user sees why");
    // At the next start it could take the key from the other hotkey.
    assert.equal((await manager.list())[0].hotkeys[0].key, "");
  });

  // Windows does not let the user remove or rename the folder of a running program.
  test(
    "a plugin whose folder is renamed while it is on is turned off",
    { skip: process.platform === "win32" },
    async (t) => {
      const { folder, world, manager } = setup(t);
      await manager.turnOn("t3code");
      await manager.setHotkey("t3code", "talk", "F22");
      const before = plugin(world);
      fs.renameSync(folder, `${folder}-old`);
      const rows = await manager.list();
      assert.deepEqual(
        rows.map(({ id, on }) => [id, on]),
        [["t3code-old", false]]
      );
      assert.deepEqual(await manager.send(before, "hello"), { code: "off" });
      assert.deepEqual(world.changed, []);
    }
  );

  // The page can still say "Turn on" while a slow plugin loads.
  test("a second Turn on while the plugin loads does nothing", async (t) => {
    const { folder, world, manager, got } = setup(t, {
      code: `${CODE}
        fs.appendFileSync("starts", "one ");
        await new Promise((resolve) => setTimeout(resolve, 500));
      `,
    });
    const starts = path.join(folder, "data", "starts");
    const first = manager.turnOn("t3code");
    await until(() => fs.existsSync(starts));
    assert.equal((await manager.list())[0].on, false);
    // With no second question, this answer is never used.
    world.answer = false;
    await manager.turnOn("t3code");
    await first;
    assert.equal(world.asked.length, 1, "no second question");
    assert.equal((await manager.list())[0].on, true);
    await manager.setHotkey("t3code", "talk", "F22");
    assert.deepEqual(await manager.send(plugin(world), "hello"), { text: "Got it" });
    assert.deepEqual(got(), ["talk hello"]);
    assert.equal(fs.readFileSync(starts, "utf8"), "one ", "one process");
  });

  test("Turn off counts while a start still sets the hotkeys", async (t) => {
    const hotkeys = ["one", "two"].map((id) => ({ id, title: id, type: "dictation" }));
    const { world, manager, create } = setup(t, { manifest: { ...MANIFEST, hotkeys } });
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "one", "F22");
    await manager.setHotkey("t3code", "two", "F23");
    await manager.stopAll();
    world.slots.clear();
    world.registerMs = 60;
    const next = create();
    world.whileReadingNormalKey = () => void setTimeout(() => next.turnOff("t3code"), 30);
    await next.restore();
    assert.deepEqual([...world.slots.keys()], ["plugin:t3code:one"], "no hotkey after it");
    await until(() => !world.slots.size);
  });

  test("a changed plugin does not stop the start of the next one", async (t) => {
    const hotkeys = ["one", "two"].map((id) => ({ id, title: id, type: "dictation" }));
    const { folder, write, world, manager, create } = setup(t, {
      manifest: { ...MANIFEST, hotkeys },
    });
    fs.cpSync(folder, path.join(path.dirname(folder), "z-next"), { recursive: true });
    for (const id of ["t3code", "z-next"]) await manager.turnOn(id);
    await manager.setHotkey("t3code", "one", "F22");
    await manager.setHotkey("t3code", "two", "F23");
    await manager.setHotkey("z-next", "one", "F24");
    await manager.stopAll();
    world.slots.clear();

    write("extra.mjs", "");
    world.registerMs = 600; // Longer than the wait before the hotkeys of a plugin go.
    const next = create();
    await next.restore();
    await until(() => world.changed.length === 1);
    await until(() => [...world.slots.keys()].join() === "plugin:z-next:one");
    assert.deepEqual(
      (await next.list()).map(({ on }) => on),
      [false, true]
    );
  });

  test("a plugin that cannot load stays off with its reason", async (t) => {
    const { write, manager } = setup(t, { code: 'throw new Error("Write settings.json first.");' });
    await manager.turnOn("t3code");
    const row = (await manager.list())[0];
    assert.equal(row.on, false);
    assert.deepEqual(row.problem, { code: "failed", detail: "Write settings.json first." });
    write("plugin.mjs", CODE);
    await manager.turnOn("t3code");
    assert.equal((await manager.list())[0].on, true);
  });

  test("a file that cannot be read for a moment does not turn the plugin off", async (t) => {
    const { folder, world, manager } = setup(t);
    await manager.turnOn("t3code");
    const main = path.join(folder, "plugin.mjs");
    fs.renameSync(main, `${main}.away`);
    setTimeout(() => fs.renameSync(`${main}.away`, main), 50);
    assert.equal((await manager.list())[0].on, true);
    assert.deepEqual(world.changed, []);
  });

  // Windows and macOS still find the folder by its old name.
  test("a folder with a new name in capitals turns the plugin off", async (t) => {
    const { userData, folder, manager, create } = setup(t);
    await manager.turnOn("t3code");
    await manager.stopAll();
    fs.renameSync(folder, path.join(userData, "plugins", "T3Code"));
    const next = create();
    await next.restore();
    assert.equal((await next.list())[0].on, false);
    assert.equal(next.hosts.size, 0);
  });

  test("a removed folder turns the plugin off without a message", async (t) => {
    const { folder, manager, create, world } = setup(t);
    await manager.turnOn("t3code");
    await manager.stopAll();
    fs.rmSync(folder, { recursive: true, maxRetries: 10, retryDelay: 100 });
    const next = create();
    await next.restore();
    assert.deepEqual(await next.list(), []);
    assert.deepEqual(world.changed, []);
  });

  test("a plugin of the app stays on after an update, next to the user's own copy", async (t) => {
    const app = fs.mkdtempSync(path.join(os.tmpdir(), "ow-app-plugin-"));
    t.after(() => fs.rmSync(app, { recursive: true, force: true }));
    const description = `Talk to\nan agent. ${"x".repeat(99)}`;
    const writeApp = (code) => fs.writeFileSync(path.join(app, "plugin.mjs"), code);
    fs.writeFileSync(
      path.join(app, "only-whispers-plugin.json"),
      JSON.stringify({ ...MANIFEST, description })
    );
    writeApp(CODE);
    const { userData, folder, write, world, manager, create, got } = setup(t, {
      appPlugins: new Map([["app-t3code", app]]),
    });
    // A folder of the user with the id of an app plugin does not count.
    fs.cpSync(folder, path.join(userData, "plugins", "app-t3code"), { recursive: true });
    const rows = await manager.list();
    assert.deepEqual(
      rows.map(({ id, on }) => [id, on]),
      [
        ["app-t3code", false],
        ["t3code", false],
      ]
    );
    assert.equal(rows[0].description, `Talk to an agent. ${"x".repeat(62)}`, "one line of 80");

    await manager.turnOn("app-t3code");
    assert.deepEqual(world.asked, [{ name: "T3 Code", folder: app, fromApp: true }]);
    assert.equal((await manager.list())[1].on, false, "the copy needs its own yes");
    await manager.setHotkey("app-t3code", "talk", "F22");
    const appSlot = () => world.slots.get("plugin:app-t3code:talk").plugin;
    assert.deepEqual(await manager.send(appSlot(), "hello"), { text: "Got it" });
    const data = path.join(userData, "plugin-data", "app-t3code");
    assert.equal(fs.readFileSync(path.join(data, "got"), "utf8"), "talk hello\n");
    assert.deepEqual(got(), []);
    assert.deepEqual(fs.readdirSync(app).sort(), ["only-whispers-plugin.json", "plugin.mjs"]);
    await manager.turnOn("t3code");
    await manager.stopAll();

    writeApp(CODE.replace("Got it", "Got it, new"));
    write("plugin.mjs", `${CODE}// new`);
    const next = create();
    await next.restore();
    assert.deepEqual(
      (await next.list()).map(({ id, on, problem }) => [id, on, problem?.code]),
      [
        ["app-t3code", true, undefined],
        ["t3code", false, "changed"],
      ]
    );
    assert.deepEqual(await next.send(appSlot(), "again"), { text: "Got it, new" });
  });

  test("the app has the T3 Code plugin, turned off", async (t) => {
    const { userData } = setup(t);
    const manager = new PluginManager(userData, {});
    const [row] = await manager.list();
    assert.deepEqual([row.id, row.name, row.on], ["app-t3code", "T3 Code", false]);
    assert.ok(row.description);
    assert.equal(row.problem, null);
  });

  test("bad manifests show a reason and cannot be turned on", async (t) => {
    const { userData, folder, write, manager, world } = setup(t);
    const problem = async () => (await manager.list())[0].problem;
    const talk = MANIFEST.hotkeys[0];
    fs.writeFileSync(path.join(userData, "outside.mjs"), CODE);
    fs.mkdirSync(path.join(folder, "src"));
    for (const [change, reason] of [
      [{ api: undefined }, /"api"/],
      [{ name: "" }, /"name"/],
      [{ name: "x".repeat(31) }, /"name"/],
      [{ name: 'Safe"?\n\nChecked' }, /"name"/],
      [{ main: "missing.mjs" }, /"main"/],
      [{ main: "src" }, /"main"/],
      [{ main: "../../outside.mjs" }, /"main"/],
      [{ main: path.join(userData, "outside.mjs") }, /"main"/],
      [{ page: "missing.html" }, /"page"/],
      [{ page: "../../outside.mjs" }, /"page"/],
      [{ page: null }, /"page"/],
      [{ hotkeys: [{ ...talk, id: "Talk!" }] }, /"id"/],
      [{ hotkeys: [{ ...talk, id: undefined }] }, /"id"/],
      [{ hotkeys: [talk, talk] }, /its own "id"/],
      [{ hotkeys: [{ ...talk, type: "press" }] }, /"type"/],
      [{ hotkeys: {} }, /hotkey/],
    ]) {
      write("only-whispers-plugin.json", JSON.stringify({ ...MANIFEST, ...change }));
      const { code, detail } = await problem();
      assert.equal(code, "manifest");
      assert.match(detail, reason, JSON.stringify(change));
      await assert.rejects(manager.turnOn("t3code"));
    }
    write("only-whispers-plugin.json", JSON.stringify({ api: 3, main: ["new"] }));
    assert.equal((await problem()).code, "newer");
    write("only-whispers-plugin.json", "{");
    assert.equal((await problem()).code, "manifest");
    fs.renameSync(folder, path.join(userData, "plugins", "T3 Code"));
    assert.match((await problem()).detail, /folder name/);
    await assert.rejects(manager.turnOn("../plugins/t3code"), /folder name/);
    assert.deepEqual(world.asked, []);
  });
});
