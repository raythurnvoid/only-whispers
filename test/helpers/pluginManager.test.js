const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const PluginManager = require("../../src/helpers/pluginManager");
const debugLogger = require("../../src/helpers/debugLogger");
const removeFolder = require("./harness/removeFolder");

const SHIPPED = path.join(__dirname, "../../examples/plugins/t3code");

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
        return message.pick ? message : { got: message };
      },
    };
  };
`;
const NEXT = { id: "next", title: "Next chat", type: "next-target" };
const targets = (ids) => [...ids].map((id) => ({ id, name: id.toUpperCase() }));

function setup(t, { code = CODE, manifest = MANIFEST } = {}) {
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
    askMs: 0, // GNOME has the key and asks the user about Hold.
    isLinuxDesktop: false, // GNOME, KDE or Hyprland.
    isHeldByDesktop: false,
  };
  const managers = [];
  const create = (options) => {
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
          if (world.askMs) await new Promise((r) => setTimeout(r, world.askMs));
          return { success: true };
        },
        unregisterSlot: (slot) => void world.slots.delete(slot),
        isUsingNativeShortcut: () => world.isLinuxDesktop,
        isPluginKeyHeldByDesktop: (slot) => slot === SLOT && world.isHeldByDesktop,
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
      ...options,
    });
    // Only the cases about the app's own plugin have it.
    if (!options) manager._writeAppPlugin = async () => {};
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
  test("Turn on asks first for a user plugin, then the hotkey works across restarts", async (t) => {
    const { folder, world, manager, create, got } = setup(t);
    const off = { on: false, hotkeys: [], page: false, problem: null };
    assert.deepEqual(await manager.list(), [
      { id: "t3code", name: "T3 Code", description: "", ...off },
    ]);
    world.answer = false;
    await manager.turnOn("t3code");
    assert.deepEqual(world.asked, [{ name: "T3 Code", folder }]);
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
      hotkeys: [
        {
          id: "talk",
          title: "Talk to the agent",
          type: "dictation",
          key: "F22",
          isPressOnly: false,
        },
      ],
      page: false,
      problem: null,
    });
    world.isLinuxDesktop = true;
    for (const isHeld of [false, true]) {
      world.isHeldByDesktop = isHeld;
      assert.equal((await manager.list())[0].hotkeys[0].isPressOnly, !isHeld);
    }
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
        onlyUserPicks: false,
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
    assert.equal(manager.getTarget(plugin(world)), undefined);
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
    manager.next(plugin(world));
    const { target, pressed } = world.shown.at(-1);
    assert.deepEqual([target, pressed], [null, true], "a press shows that there is none");
    assert.equal(await set("ab"), "A 1/2");
    await manager.send(
      plugin(world),
      JSON.stringify([[{ id: "a", name: ` a\n${"b".repeat(99)}` }]])
    );
    assert.equal(world.shown.at(-1).target.name, `a ${"b".repeat(78)}`, "one line of 80");
  });

  test("with null, a new list keeps the choice and never picks another one", async (t) => {
    const { world, manager } = setup(t, { code: TARGETS_CODE });
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "talk", "F22");
    const chosen = () => manager.getTarget(plugin(world));
    const set = (ids, id = null) =>
      manager.send(plugin(world), JSON.stringify([targets(ids), id])).then(chosen);
    // Without a pick, a key records nothing, and it says where to pick.
    const asks = () => {
      const before = world.shown.length;
      const isAsking = manager.askForPick(plugin(world));
      const said = world.shown.slice(before);
      assert.equal(said.length, isAsking ? 1 : 0);
      if (isAsking) {
        const { target, pressed, onlyUserPicks } = said[0];
        assert.deepEqual([target, pressed, onlyUserPicks], [null, true, true]);
      }
      return isAsking;
    };
    assert.equal(asks(), false, "it never gave a list");
    assert.equal(await set("ab"), null, "nothing was picked yet");
    assert.equal(asks(), true);
    const shown = world.shown.length;
    assert.equal(manager.askForPick(plugin(world), true), true);
    assert.equal(world.shown.length, shown, "a key that macOS repeats shows the hint once");
    manager.next(plugin(world));
    assert.equal(chosen(), null, "a press of Next does not make the first pick");
    assert.deepEqual([world.shown.at(-1).pressed, world.shown.at(-1).target], [true, null]);
    manager.choose("t3code", "a");
    assert.equal(asks(), false);
    assert.equal((await set("xab")).id, "a");
    assert.equal((await set("xab", "b")).id, "b");
    assert.equal(asks(), false, "this list has a choice of the plugin");
    await set("xab");
    manager.next(plugin(world), { id: "a", name: "A" });
    assert.equal(chosen().id, "b", "Next goes on from the target of the recording");
    manager.next(plugin(world));
    assert.equal(chosen().id, "x", "after the last one comes the first one");
    assert.equal(await set("ab"), null, "it is gone");
    assert.equal(world.shown.at(-1).target, null);
    assert.equal(await set("xab"), null, "it is back, but the user did not pick it again");
    assert.equal(await set("x"), null, "also with one");
    assert.equal(await set(""), null);
    assert.equal(asks(), true);
  });

  test("new code of a plugin that gives no list any more records without a pick", async (t) => {
    const { folder, write, world, manager, create } = setup(t, { code: TARGETS_CODE });
    fs.mkdirSync(path.join(folder, "data"));
    fs.writeFileSync(path.join(folder, "data", "first"), "[[], null]");
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "talk", "F22");
    write("plugin.mjs", `${TARGETS_CODE}// An edit that keeps the list.`);
    await manager.list(); // Settings finds the change and turns it off.
    await manager.turnOn("t3code");
    assert.equal(manager.askForPick(plugin(world)), true, "it still gives a list");

    write("plugin.mjs", CODE);
    await manager.list();
    await manager.turnOn("t3code");
    assert.equal(manager.askForPick(plugin(world)), false, "there is nothing to pick");
    await manager.stopAll();
    const next = create();
    await next.restore();
    assert.equal(next.askForPick(plugin(world)), false, "also after a restart of the app");
  });

  test("a plugin whose start failed gives its list after a press that asks for a pick", async (t) => {
    const { folder, world, manager, create } = setup(t, { code: TARGETS_CODE });
    const first = path.join(folder, "data", "first");
    const setFirst = (text) => fs.writeFileSync(first, text);
    fs.mkdirSync(path.dirname(first));
    setFirst(JSON.stringify([targets("ab"), null]));
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "talk", "F22");
    await manager.stopAll();

    setFirst("broken");
    const next = create();
    await next.restore();
    assert.equal(next.askForPick(plugin(world)), true, "before it has loaded");
    await until(() => next.hosts.get("t3code").error);
    setFirst(JSON.stringify([targets("ab"), "b"]));
    assert.equal(next.askForPick(plugin(world)), true);
    await until(() => next.getTarget(plugin(world))?.id === "b");
  });

  for (const api of [1, 2]) {
    test(`with api ${api}, a "pick" in an answer is only data for the page`, async (t) => {
      const manifest = { ...MANIFEST, api, page: "page.html" };
      const { write, world, manager } = setup(t, { code: PAGE_CODE, manifest });
      write("page.html", "");
      await manager.turnOn("t3code");
      assert.equal((await manager.getPage("t3code")).chosen, "a");
      assert.deepEqual(await manager.callPage("t3code", { pick: "b" }), { result: { pick: "b" } });
      assert.equal((await manager.getPage("t3code")).chosen, "a", "the choice stays");
      assert.deepEqual(world.shown, [], "the pill shows no change");
      manager.choose("t3code", "b");
      assert.equal((await manager.getPage("t3code")).chosen, "b", "a click still counts");
    });
  }

  test("the page gets its file and targets, picks a target and calls the plugin", async (t) => {
    const manifest = { ...MANIFEST, api: 3, page: "page.html" };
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

    const chosen = async () => (await manager.getPage("t3code")).chosen;
    assert.deepEqual(await manager.callPage("t3code", { pick: "a" }), { result: { pick: "a" } });
    assert.equal(await chosen(), "a", "the answer picks a target");
    await manager.callPage("t3code", { pick: "gone" });
    assert.equal(await chosen(), "a", "only one of the list");
    const answer = manager.callPage("t3code", { pick: "a" });
    manager.choose("t3code", "b");
    await answer;
    assert.equal(await chosen(), "b", "the user picked after the call");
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

  test("quit while a start checks the files keeps the plugin on for the next start", async (t) => {
    const { userData, folder, world, manager, create } = setup(t);
    const saved = () => fs.readFileSync(path.join(userData, "plugins.json"), "utf8");
    const main = path.join(folder, "plugin.mjs");
    await manager.turnOn("t3code");
    await manager.stopAll();
    const before = saved();
    const next = create();
    await next.restore();
    const loading = next.hosts.get("t3code").start();
    void next.stopAll();
    fs.renameSync(main, `${main}.away`); // It cannot be read, for longer than the check waits.
    await assert.rejects(loading);
    assert.deepEqual([saved(), world.changed], [before, []]);
    fs.renameSync(`${main}.away`, main);
    const last = create();
    await last.restore();
    assert.equal((await last.list())[0].on, true);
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

  test("Turn off finds the first key of a plugin while GNOME asks about it", async (t) => {
    const { world, manager } = setup(t);
    await manager.turnOn("t3code");
    world.askMs = 800; // Longer than the wait before the hotkeys of a plugin go.
    const picking = manager.setHotkey("t3code", "talk", "F22");
    assert.equal(world.slots.size, 1);
    manager.turnOff("t3code");
    assert.deepEqual(await picking, { success: true });
    assert.equal(world.slots.size, 0);
  });

  test("a refused key does not stay in the file when something else is saved", async (t) => {
    const { userData, world, manager } = setup(t, {
      manifest: { ...MANIFEST, hotkeys: [...MANIFEST.hotkeys, NEXT] },
    });
    await manager.turnOn("t3code");
    await manager.setHotkey("t3code", "talk", "F22");
    world.registerMs = 50;
    const refused = manager.setHotkey("t3code", "talk", "F21");
    world.registerMs = 0;
    await manager.setHotkey("t3code", "next", "F23");
    assert.equal((await refused).success, false);
    const saved = JSON.parse(fs.readFileSync(path.join(userData, "plugins.json"), "utf8"));
    assert.deepEqual(saved.t3code.hotkeys, { talk: "F22", next: "F23" });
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
    write("only-whispers-plugin.json", JSON.stringify({ api: 4, main: ["new"] }));
    assert.equal((await problem()).code, "newer");
    write("only-whispers-plugin.json", "{");
    assert.equal((await problem()).code, "manifest");
    fs.renameSync(folder, path.join(userData, "plugins", "T3 Code"));
    assert.match((await problem()).detail, /folder name/);
    await assert.rejects(manager.turnOn("../plugins/t3code"), /folder name/);
    assert.deepEqual(world.asked, []);
  });
});

// The app's own plugin, but small. ship() is a new version of the app. A start gives what
// Settings lists.
function setupApp(t) {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), "ow-app-plugin-"));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const ship = (name, content) => fs.writeFileSync(path.join(app, name), content);
  ship("only-whispers-plugin.json", JSON.stringify(MANIFEST));
  ship("plugin.mjs", CODE);
  const { userData, folder, world, create, manager: unused, ...rest } = setup(t);
  fs.rmSync(folder, { recursive: true });

  let manager = unused;
  const list = async () =>
    (await manager.list()).map(({ id, on, problem }) => [id, on, problem?.code]);
  const start = async () => {
    world.slots.clear();
    manager = create({ appPlugin: app });
    await manager.restore();
    return list();
  };
  const stop = () => Promise.all([manager.stopAll(), ...manager.ended.values()]);
  const say = (text, slot = SLOT) => manager.send(world.slots.get(slot).plugin, text);
  // The files of a folder with their content, without the data of the plugin.
  const read = (directory) =>
    Object.fromEntries(
      fs
        .readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map(({ name }) => [name, fs.readFileSync(path.join(directory, name), "utf8")])
    );
  const inPlugins = () => fs.readdirSync(path.join(userData, "plugins")).sort();
  // On, with a hotkey and with data.
  const turnOn = async (id = "t3code", key = "F22") => {
    await manager.turnOn(id);
    await manager.setHotkey(id, "talk", key);
  };
  const state = (change) => {
    const file = path.join(userData, "plugins.json");
    if (change) fs.writeFileSync(file, JSON.stringify(change));
    return JSON.parse(fs.readFileSync(file, "utf8"));
  };
  return {
    ...{ ...rest, app, ship, userData, folder, world, start, stop, list, say, read, inPlugins },
    ...{ turnOn, state, manager: () => manager },
  };
}
const NEW_CODE = CODE.replace("Got it", "Got it, new");

// What 0.1.65 leaves: the plugin is on with two hotkeys and two chats.
function writeOldVersion({ userData, state }, { on = true } = {}) {
  const data = path.join(userData, "plugin-data", "app-t3code");
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, "chats.json"), '{"chats":[1,2]}');
  fs.writeFileSync(path.join(data, "plugin.log"), "");
  const entry = {
    hotkeys: { talk: "F22", next: "F23" },
    targets: targets("ab"),
    chosen: "b",
    ...(on && { hash: "not checked" }),
  };
  state({ "app-t3code": entry });
}

describe("the app's own plugin", { concurrency: 4 }, () => {
  test("is a folder in the plugins folder, turned off", async (t) => {
    const { userData, create } = setup(t);
    fs.rmSync(path.join(userData, "plugins"), { recursive: true });
    const manager = create({});
    await manager.restore();
    const [row, ...others] = await manager.list();
    assert.deepEqual([row.id, row.name, row.on, others], ["t3code", "T3 Code", false, []]);
    assert.equal(row.description, "");
    assert.equal(row.problem, null);
    const folder = path.join(userData, "plugins", "t3code");
    assert.deepEqual(fs.readdirSync(folder).sort(), fs.readdirSync(SHIPPED).sort());
  });

  test("turns on without a confirmation and keeps its data in its folder", async (t) => {
    const { app, world, start, turnOn, say, got } = setupApp(t);
    await start();
    await turnOn();
    assert.deepEqual(world.asked, []);
    assert.deepEqual(await say("hello"), { text: "Got it" });
    assert.deepEqual(got(), ["talk hello"]);
    assert.deepEqual(fs.readdirSync(app).sort(), ["only-whispers-plugin.json", "plugin.mjs"]);
  });

  test("turns on without a confirmation again when an edit is put back", async (t) => {
    const { write, world, start, list, turnOn } = setupApp(t);
    await start();
    await turnOn();
    write("plugin.mjs", CODE + "// mine");
    assert.deepEqual(await list(), [["t3code", false, "changed"]]);
    write("plugin.mjs", CODE);
    await turnOn();
    assert.deepEqual(await list(), [["t3code", true, undefined]]);
    assert.deepEqual(world.asked, []);
  });

  test("only the unmodified app page can float over other rows", async (t) => {
    const { app, ship, start, turnOn, manager, write, folder } = setupApp(t);
    ship("only-whispers-plugin.json", JSON.stringify({ ...MANIFEST, page: "page.html" }));
    ship("page.html", "<p>Example</p>");
    await start();
    await turnOn();
    const get = (id = "t3code") => manager().getPage(id);
    assert.equal((await get()).fromApp, true);
    fs.cpSync(app, path.join(path.dirname(folder), "copy"), { recursive: true });
    await manager().turnOn("copy");
    assert.ok(!(await get("copy")).fromApp);
    write("page.html", "<p>Changed while running</p>");
    assert.ok(!(await get()).fromApp);
    write("page.html", "<p>Example</p>");
    write("plugin.mjs", NEW_CODE);
    assert.ok(!(await get()).fromApp);
  });

  test("a pick during the page check is the one Settings gets", async (t) => {
    const { ship, start, turnOn, manager, folder } = setupApp(t);
    ship("only-whispers-plugin.json", JSON.stringify({ ...MANIFEST, api: 3, page: "page.html" }));
    ship("plugin.mjs", PAGE_CODE);
    ship("page.html", "<p>Example</p>");
    await start();
    await turnOn();
    const read = fs.promises.readdir;
    t.mock.method(fs.promises, "readdir", async (dir, ...args) => {
      if (dir === folder) manager().choose("t3code", "b");
      return read(dir, ...args);
    });
    assert.equal((await manager().getPage("t3code")).chosen, "b");
  });

  test("comes back as the original, turned off, when its folder is deleted", async (t) => {
    const { app, folder, write, world, start, stop, turnOn, read } = setupApp(t);
    await start();
    write("plugin.mjs", NEW_CODE);
    await turnOn();
    await stop();
    await removeFolder(folder);
    assert.deepEqual(await start(), [["t3code", false, undefined]]);
    assert.deepEqual(read(folder), read(app));
    assert.deepEqual(world.changed, []);
  });

  for (const on of [true, false]) {
    test(`gets the new files of an update and stays ${on ? "on" : "off"}`, async (t) => {
      const all = setupApp(t);
      const { app, ship, folder, write, world, start, stop, turnOn, say, read, got } = all;
      ship("old.txt", "x");
      await start();
      await turnOn();
      await say("before");
      fs.mkdirSync(path.join(folder, ".git"));
      write(path.join(".git", "HEAD"), "x");
      if (!on) all.manager().turnOff("t3code");
      await stop();

      ship("plugin.mjs", NEW_CODE);
      fs.rmSync(path.join(app, "old.txt"));
      for (const what of ["the update", "the next start"]) {
        assert.deepEqual(await start(), [["t3code", on, undefined]], what);
        assert.deepEqual(read(folder), read(app));
        await stop();
      }
      assert.deepEqual(got(), ["talk before"]);
      assert.equal(fs.readFileSync(path.join(folder, ".git", "HEAD"), "utf8"), "x");
      assert.deepEqual(all.inPlugins(), ["t3code"], "nothing is left next to it");
      assert.deepEqual([world.asked, world.changed], [[], []]);
      if (!on) return;
      await start();
      assert.deepEqual(await say("after"), { text: "Got it, new" });
    });
  }

  // Up to 0.1.79 the list ended with "New chat" (n), and the app could pick it. T3 Code never
  // made the chat c.
  const oldChats = [
    { id: "a", chat: "mcp:a" },
    { id: "b", chat: "mcp:b" },
    { id: "c", starting: "C", at: 0 },
  ];
  const oldFile = JSON.stringify({ chats: oldChats, next: "n" });
  for (const [what, chosen, atOnce, kept, file = oldFile] of [
    ["a chat is picked", "b", "b", "b"],
    ["New chat is picked", "n"],
    ["a chat that was never made is picked", "c"],
    ["the picked chat is not in chats.json", "d"],
    ["there is only New chat", "n", undefined, undefined, '{"chats":[],"next":"n"}'],
    ["chats.json is broken", "b", undefined, "b", '{"chats":'],
    ["chats.json is gone", "b", undefined, "b", null],
  ]) {
    test(`the first press after an update from 0.1.79 when ${what}`, async (t) => {
      const { ship, folder, world, start, stop, turnOn, manager } = setupApp(t);
      const inData = (name, text) => fs.writeFileSync(path.join(folder, "data", name), text);
      const press = () => {
        const target = manager().getTarget(plugin(world));
        assert.equal(manager().askForPick(plugin(world)), !target);
        return target?.id;
      };
      const slowly = "await new Promise((resolve) => setTimeout(resolve, 1000));";
      ship("plugin.mjs", TARGETS_CODE);
      await start();
      fs.mkdirSync(path.join(folder, "data"));
      inData("first", JSON.stringify([targets("abcdn"), chosen]));
      if (file) inData("chats.json", file);
      await turnOn();
      assert.equal(press(), chosen);
      await stop();

      ship("plugin.mjs", slowly + TARGETS_CODE);
      inData("first", JSON.stringify([targets("ab"), null]));
      await start();
      assert.equal(press(), atOnce, "before it has loaded");
      await manager().hosts.get("t3code").start();
      assert.equal(press(), kept, "with the list of the new version");
      await stop();

      ship("plugin.mjs", `${slowly}${TARGETS_CODE}// The next update.`);
      await start();
      assert.equal(press(), kept, "at once, since the list is new");
    });
  }

  for (const [what, change] of [
    ["a changed file", ({ write }) => write("plugin.mjs", CODE + "// mine")],
    ["a new file", ({ write }) => write("mine.mjs", "")],
    ["a removed file", ({ folder }) => fs.rmSync(path.join(folder, "plugin.mjs"))],
    ["a broken manifest", ({ write }) => write("only-whispers-plugin.json", "{")],
    [
      "a link to a folder",
      ({ folder, userData }) => {
        fs.renameSync(folder, path.join(userData, "elsewhere"));
        fs.symlinkSync(path.join(userData, "elsewhere"), folder, "junction");
      },
    ],
  ]) {
    test(`an update never replaces ${what} of the user`, async (t) => {
      const all = setupApp(t);
      const { ship, folder, world, start, stop, read } = all;
      await start();
      await stop();
      change(all);
      const mine = read(folder);
      ship("plugin.mjs", NEW_CODE);
      for (let i = 0; i < 2; i++) {
        const [[id, on]] = await start();
        assert.deepEqual([id, on, read(folder)], ["t3code", false, mine]);
        await stop();
      }
      assert.deepEqual([all.inPlugins(), world.changed], [["t3code"], []]);
    });
  }

  test("changed code runs only after its own yes, and that stays after an update", async (t) => {
    const { ship, folder, write, world, start, stop, list, turnOn, say, got } = setupApp(t);
    await start();
    await turnOn();
    await stop();
    const mine = CODE.replace("Got it", "Mine");
    write("plugin.mjs", mine);
    ship("plugin.mjs", NEW_CODE);
    await start();
    await until(() => world.changed.length === 1);
    assert.deepEqual(await list(), [["t3code", false, "changed"]]);
    assert.deepEqual(got(), []);

    world.answer = false;
    await turnOn();
    assert.deepEqual(world.asked, [{ name: "T3 Code", folder }]);
    assert.deepEqual(await list(), [["t3code", false, "changed"]], "Cancel keeps it off");
    world.answer = true;
    await turnOn();
    assert.equal(world.asked.length, 2);
    await stop();
    ship("plugin.mjs", NEW_CODE + "// 2");
    assert.deepEqual(await start(), [["t3code", true, undefined]]);
    assert.deepEqual(await say("hello"), { text: "Mine" });
    assert.equal(world.changed.length, 1);
  });

  test("never replaces a t3code folder that the user made", async (t) => {
    const { ship, folder, write, world, start, stop, turnOn, say, inPlugins } = setupApp(t);
    fs.mkdirSync(folder);
    write("only-whispers-plugin.json", JSON.stringify(MANIFEST));
    write("plugin.mjs", CODE + "// mine");
    const both = (on) => [
      ["app-t3code", on, undefined],
      ["t3code", on, undefined],
    ];
    assert.deepEqual(await start(), both(false), "the app's one has another name");
    await turnOn();
    await turnOn("app-t3code", "F23");
    assert.deepEqual(world.asked, [{ name: "T3 Code", folder }], "only the user's one asks");
    await stop();
    ship("plugin.mjs", NEW_CODE);
    assert.deepEqual(await start(), both(true));
    assert.deepEqual(await say("hello"), { text: "Got it" });
    assert.deepEqual(inPlugins(), ["app-t3code", "t3code"]);
  });

  for (const [what, breakState] of [
    ["lost", (file) => fs.rmSync(file)],
    ["broken", (file) => fs.writeFileSync(file, "{")],
  ]) {
    test(`is not written a second time when plugins.json is ${what}`, async (t) => {
      const all = setupApp(t);
      const { app, ship, userData, folder, world, start, stop, turnOn, say, read, got } = all;
      await start();
      await turnOn();
      await say("before");
      await stop();
      breakState(path.join(userData, "plugins.json"));
      assert.deepEqual(await start(), [["t3code", false, undefined]]);
      await turnOn();
      assert.deepEqual(world.asked, []);
      await stop();
      ship("plugin.mjs", NEW_CODE);
      assert.deepEqual(await start(), [["t3code", true, undefined]], "an update still works");
      assert.deepEqual(read(folder), read(app));
      assert.deepEqual([all.inPlugins(), got()], [["t3code"], ["talk before"]]);
    });
  }

  test("the chats of 0.1.65 stay when plugins.json is lost", async (t) => {
    const all = setupApp(t);
    const { userData, folder, write, start, stop } = all;
    writeOldVersion(all);
    fs.rmSync(path.join(userData, "plugins.json"));
    fs.mkdirSync(folder); // A copy that the user made.
    write("only-whispers-plugin.json", JSON.stringify(MANIFEST));
    write("plugin.mjs", CODE);
    for (const what of ["the first start", "the next start"]) {
      await start();
      await stop();
      const chats = path.join(userData, "plugins", "app-t3code", "data", "chats.json");
      assert.ok(fs.existsSync(chats), what);
    }
  });

  for (const on of [true, false]) {
    test(`keeps everything of 0.1.65 and stays ${on ? "on" : "off"}`, async (t) => {
      const all = setupApp(t);
      const { userData, folder, world, start, stop } = all;
      writeOldVersion(all, { on });
      for (const what of ["the first start", "the next start"]) {
        assert.deepEqual(await start(), [["t3code", on, undefined]], what);
        const { hotkeys, targets: list, chosen } = all.state().t3code;
        assert.deepEqual(
          [hotkeys.talk, hotkeys.next, list, chosen],
          ["F22", "F23", targets("ab"), "b"]
        );
        assert.equal(world.slots.get(SLOT)?.key, on ? "F22" : undefined);
        const chats = fs.readFileSync(path.join(folder, "data", "chats.json"), "utf8");
        assert.equal(chats, '{"chats":[1,2]}');
        await stop();
      }
      assert.deepEqual([world.asked, world.changed], [[], []], "no dialog and no message");
      assert.deepEqual(Object.keys(all.state()), ["t3code"]);
      assert.ok(!fs.existsSync(path.join(userData, "plugin-data", "app-t3code")));
    });
  }

  test("works next to a t3code folder of the user, also after the next updates", async (t) => {
    const all = setupApp(t);
    const { app, ship, userData, folder, write, world, start, stop, say, read, got } = all;
    fs.mkdirSync(folder);
    write("only-whispers-plugin.json", JSON.stringify(MANIFEST));
    write("plugin.mjs", CODE.replace("Got it", "Mine"));
    const mine = read(folder);
    await all.manager().turnOn("t3code");
    await stop();
    const own = all.state().t3code;
    writeOldVersion(all);
    all.state({ ...all.state(), t3code: { ...own, hotkeys: { talk: "F24" } } });

    const both = [
      ["app-t3code", true, undefined],
      ["t3code", true, undefined],
    ];
    const appFolder = path.join(userData, "plugins", "app-t3code");
    for (const answer of ["Got it", "Got it, new"]) {
      ship("plugin.mjs", CODE.replace("Got it", answer));
      assert.deepEqual(await start(), both);
      assert.deepEqual(await say("to the app's", "plugin:app-t3code:talk"), { text: answer });
      assert.deepEqual(await say("to mine"), { text: "Mine" });
      assert.deepEqual([read(folder), read(appFolder)], [mine, read(app)]);
      await stop();
    }
    assert.deepEqual(got(), ["talk to mine", "talk to mine"]);
    assert.ok(fs.existsSync(path.join(appFolder, "data", "chats.json")));
    assert.deepEqual([world.asked.length, world.changed], [1, []]);
  });

  test("a copy with a new name is a second plugin", async (t) => {
    const all = setupApp(t);
    const { ship, userData, folder, world, start, stop, list, turnOn, say, got } = all;
    await start();
    await turnOn();
    await say("one");
    const copy = path.join(userData, "plugins", "my-plugin");
    fs.cpSync(folder, copy, {
      recursive: true,
      filter: (file) => path.basename(file) !== "data",
    });
    const manifest = JSON.stringify({ ...MANIFEST, name: "Mine" });
    fs.writeFileSync(path.join(copy, "only-whispers-plugin.json"), manifest);
    assert.deepEqual(await list(), [
      ["my-plugin", false, undefined],
      ["t3code", true, undefined],
    ]);
    await turnOn("my-plugin", "F23");
    assert.deepEqual(world.asked, [{ name: "Mine", folder: copy }]);
    await stop();

    ship("plugin.mjs", NEW_CODE);
    assert.deepEqual(await start(), [
      ["my-plugin", true, undefined],
      ["t3code", true, undefined],
    ]);
    assert.deepEqual([...world.slots.values()].map(({ key }) => key).sort(), ["F22", "F23"]);
    assert.deepEqual(await say("two", "plugin:my-plugin:talk"), { text: "Got it" });
    assert.deepEqual(await say("three"), { text: "Got it, new" });
    assert.deepEqual(got(), ["talk one", "talk three"]);
    assert.equal(fs.readFileSync(path.join(copy, "data", "got"), "utf8"), "talk two\n");
    assert.deepEqual([world.asked.length, world.changed], [1, []]);
  });

  test("a copy with the old name of the app's plugin keeps its hotkeys", async (t) => {
    const all = setupApp(t);
    const { userData, folder, world, start, stop, turnOn } = all;
    const copyFolder = path.join(userData, "plugins", "app-t3code");
    await start();
    fs.cpSync(folder, copyFolder, { recursive: true });
    await turnOn();
    await turnOn("app-t3code", "F23");
    assert.deepEqual(world.asked, [{ name: "T3 Code", folder: copyFolder }], "only the copy asks");
    await stop();
    await removeFolder(folder);
    assert.deepEqual(await start(), [
      ["app-t3code", true, undefined],
      ["t3code", false, undefined],
    ]);
    const { "app-t3code": copy, t3code } = all.state();
    assert.deepEqual([copy.hotkeys.talk, t3code.hotkeys.talk], ["F23", "F22"]);
  });
});

// One at a time: these change fs for the whole process.
describe("the app's own plugin when a step fails", () => {
  // On, with a hotkey and with data, and the app has new files for it.
  async function prepareUpdate(all) {
    await all.start();
    const saved = all.state().t3code;
    all.state({ t3code: { ...saved, hash: saved.written, hotkeys: { talk: "F22" } } });
    fs.mkdirSync(path.join(all.folder, "data"));
    all.write(path.join("data", "chats.json"), '{"chats":[1,2]}');
    all.ship("plugin.mjs", NEW_CODE);
    all.ship("new.txt", "");
  }

  // Stops the app at each step that changes files: the step does not run and nothing comes after
  // it. A copy that stops has made a part of the files.
  const CHANGES = ["cp", "rename", "rm"];
  async function cutAt(t, step, run) {
    let steps = 0;
    let cut;
    const isCut = new Promise((resolve) => (cut = resolve));
    const mocks = CHANGES.map((name) => {
      const real = fs.promises[name];
      return t.mock.method(fs.promises, name, async (from, to, ...more) => {
        if (steps++ !== step) return real.call(fs.promises, from, to, ...more);
        if (name === "cp") {
          fs.mkdirSync(to, { recursive: true });
          const [file] = fs.readdirSync(from);
          fs.copyFileSync(path.join(from, file), path.join(to, file));
        }
        cut();
        return new Promise(() => {});
      });
    });
    const ended = await Promise.race([run().then(() => "done"), isCut]);
    for (const { mock } of mocks) mock.restore();
    return ended !== "done";
  }

  for (const [what, prepare] of [
    ["an update", prepareUpdate],
    ["the first start after 0.1.65", async (all) => writeOldVersion(all)],
  ]) {
    test(`the end of the app at any step of ${what} loses nothing`, async (t) => {
      let step = 0;
      for (; ; step++) {
        const all = setupApp(t);
        await prepare(all);
        const files = () => (fs.existsSync(all.folder) ? all.read(all.folder) : "no folder");
        const whole = [files(), all.read(all.app), "no folder"].map((v) => JSON.stringify(v));
        if (!(await cutAt(t, step, all.start))) break;
        assert.ok(whole.includes(JSON.stringify(files())), `half-written at step ${step}`);
        assert.deepEqual(await all.start(), [["t3code", true, undefined]], `step ${step}`);
        assert.deepEqual(all.read(all.folder), all.read(all.app), `step ${step}`);
        const chats = fs.readFileSync(path.join(all.folder, "data", "chats.json"), "utf8");
        assert.equal(chats, '{"chats":[1,2]}', `step ${step}`);
        assert.equal(all.world.slots.get(SLOT).key, "F22");
        assert.deepEqual(all.inPlugins(), ["t3code"], `step ${step}`);
        const oldData = path.join(all.userData, "plugin-data", "app-t3code");
        assert.ok(!fs.existsSync(oldData), `step ${step}`);
        assert.deepEqual([all.world.asked, all.world.changed], [[], []]);
        await all.stop();
      }
      assert.ok(step >= 4, `it was stopped at ${step} steps`);
    });
  }

  test("the data stays when the user makes the folder again after a cut", async (t) => {
    let cuts = 0;
    for (let step = 0; ; step++) {
      const all = setupApp(t);
      await prepareUpdate(all);
      if (!(await cutAt(t, step, all.start))) break;
      if (fs.existsSync(all.folder)) continue;
      cuts++;
      fs.cpSync(all.app, all.folder, { recursive: true });
      await all.start();
      const chats = fs.readFileSync(path.join(all.folder, "data", "chats.json"), "utf8");
      assert.equal(chats, '{"chats":[1,2]}', `step ${step}`);
      await all.stop();
    }
    assert.ok(cuts >= 2, `the folder was away at ${cuts} steps`);
  });

  test("a file that the user saves during an update stays", async (t) => {
    const all = setupApp(t);
    await prepareUpdate(all);
    const real = fs.promises.cp;
    const { mock } = t.mock.method(fs.promises, "cp", async (...args) => {
      await real.apply(fs.promises, args);
      all.write("plugin.mjs", CODE + "// mine");
    });
    await all.start();
    mock.restore();
    assert.equal(all.read(all.folder)["plugin.mjs"], CODE + "// mine");
    assert.ok(fs.existsSync(path.join(all.folder, "data", "chats.json")));
    assert.deepEqual(all.inPlugins(), ["t3code"]);
    assert.deepEqual(await all.list(), [["t3code", false, "changed"]], "it needs a new yes");
  });

  test("the first start after 0.1.65 waits until plugins.json can be saved", async (t) => {
    const all = setupApp(t);
    writeOldVersion(all);
    const inTheWay = path.join(all.userData, "plugins.json.new");
    fs.mkdirSync(inTheWay);
    assert.deepEqual(await all.start(), []);
    clearTimeout(all.manager().saveRetry); // The app ends before it can save.
    fs.rmdirSync(inTheWay);
    assert.deepEqual(await all.start(), [["t3code", true, undefined]]);
    assert.ok(fs.existsSync(path.join(all.folder, "data", "chats.json")));
    assert.deepEqual([all.world.asked, all.world.changed], [[], []]);
  });

  // Another program holds plugins.json while the app starts.
  const startHeld = async (t, all) => {
    const { readFileSync } = fs;
    const { mock } = t.mock.method(fs, "readFileSync", (file, ...rest) => {
      if (path.basename(String(file)) !== "plugins.json") return readFileSync(file, ...rest);
      throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    });
    await all.start();
    mock.restore();
  };

  test("a Turn on after a start with a held plugins.json keeps the other plugins", async (t) => {
    const all = setupApp(t);
    const { app, userData, world, start, stop, turnOn } = all;
    await start();
    fs.cpSync(app, path.join(userData, "plugins", "mine"), { recursive: true });
    await turnOn("mine", "F23");
    await stop();
    const before = all.state();
    const { mock } = t.mock.method(debugLogger, "warn", () => {});
    await startHeld(t, all);
    await turnOn();
    await stop();
    assert.deepEqual(all.state(), before);
    const skipped = mock.calls.filter((call) => call.arguments[0].includes("not saved"));
    assert.equal(skipped.length, 1, "one warning for all skipped saves");
    const rows = [
      ["mine", true, undefined],
      ["t3code", false, undefined],
    ];
    assert.deepEqual(await start(), rows);
    assert.equal(world.slots.get("plugin:mine:talk").key, "F23");
  });

  test("a start with a held plugins.json writes no second plugin", async (t) => {
    const all = setupApp(t);
    await all.start();
    all.write("plugin.mjs", CODE + "// mine");
    await all.turnOn();
    await all.stop();
    const before = all.state();
    await startHeld(t, all);
    await all.stop();
    assert.deepEqual(all.state(), before);
    assert.deepEqual(await all.start(), [["t3code", true, undefined]]);
    assert.deepEqual(all.inPlugins(), ["t3code"]);
  });

  // Each step of an update that Windows or a full disk can refuse.
  for (const [what, name, isRefused] of [
    ["a full disk", "cp", () => true],
    ["a folder in use", "rename", (from) => path.basename(from) === "t3code"],
    ["data in use", "rename", (from) => path.basename(from) === "data"],
    ["new files in use", "rename", (from) => from.endsWith("new")],
  ]) {
    test(`${what} keeps the old version and its data`, async (t) => {
      const all = setupApp(t);
      const { app, folder, world, start, stop, say, read } = all;
      await prepareUpdate(all);
      const old = read(folder);
      const real = fs.promises[name];
      const { mock } = t.mock.method(fs.promises, name, async (from, to, ...more) => {
        if (!isRefused(from)) return real.call(fs.promises, from, to, ...more);
        if (name === "cp") fs.mkdirSync(to);
        throw Object.assign(new Error("refused"), { code: name === "cp" ? "ENOSPC" : "EPERM" });
      });
      assert.deepEqual(await start(), [["t3code", true, undefined]]);
      mock.restore();
      assert.deepEqual(await say("one"), { text: "Got it" });
      assert.deepEqual([read(folder), all.inPlugins()], [old, ["t3code"]]);
      const chats = fs.readFileSync(path.join(folder, "data", "chats.json"), "utf8");
      assert.equal(chats, '{"chats":[1,2]}');
      await stop();
      assert.deepEqual(await start(), [["t3code", true, undefined]]);
      assert.deepEqual(read(folder), read(app));
      assert.deepEqual([world.asked, world.changed], [[], []]);
    });
  }

  test("a full disk at the first start after 0.1.65 changes nothing", async (t) => {
    const all = setupApp(t);
    writeOldVersion(all);
    const before = all.state();
    const { mock } = t.mock.method(fs.promises, "cp", async () => {
      throw Object.assign(new Error("full"), { code: "ENOSPC" });
    });
    assert.deepEqual(await all.start(), []);
    mock.restore();
    assert.deepEqual(all.state(), before);
    await all.stop();
    assert.deepEqual(await all.start(), [["t3code", true, undefined]]);
    assert.ok(fs.existsSync(path.join(all.folder, "data", "chats.json")));
    assert.deepEqual([all.world.asked, all.world.changed], [[], []]);
  });
});
