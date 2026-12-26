const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const PluginManager = require("../../../src/helpers/pluginManager");
const removeFolder = require("./removeFolder");
const sharedJson = require("./sharedJson");

const SHIPPED = path.join(__dirname, "../../../examples/plugins/t3code");
const FAKE_T3 = path.join(__dirname, "fakeT3.js");
const ID = "t3code";
const SLOT = `plugin:${ID}:talk`;

function replace(source, from, to) {
  assert.ok(source.includes(from), `the plugin has ${from}`);
  return source.replaceAll(from, () => to);
}

// A chat in "No project" of the fake T3 Code.
const otherChat = (threadId, changes) => ({
  threadId,
  title: "Other",
  projectId: "p",
  providerInstanceId: "codex",
  model: "gpt-6.1",
  runtimeMode: "full-access",
  messages: [],
  ...changes,
});

// The real plugin in the plugins folder of the app's real PluginManager, with its own home folder
// and a fake T3 Code. files are in its data folder before it starts, and saved is what the app has
// about it: { targets, chosen }. Without files it has one chat, "Login", and the user picked it.
async function setupT3Plugin(t, files, saved) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ow-t3code-"));
  const inHome = (...parts) => path.join(home, ...parts);
  const folder = inHome("plugins", ID);
  const dataDir = path.join(folder, "data");
  for (const name of [inHome(".t3/bin"), inHome(".t3/scratch"), dataDir]) {
    fs.mkdirSync(name, { recursive: true });
  }
  const command = `"${process.execPath}" "${FAKE_T3}" "${inHome("world.json")}"`;
  if (process.platform === "win32") {
    fs.writeFileSync(inHome(".t3/bin/t3.cmd"), `@${command} %*\r\n`);
  } else {
    fs.writeFileSync(inHome(".t3/bin/t3"), `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o755 });
  }
  for (const name of ["only-whispers-plugin.json", "page.html"]) {
    fs.copyFileSync(path.join(SHIPPED, name), path.join(folder, name));
  }
  const shipped = fs.readFileSync(path.join(SHIPPED, "plugin.mjs"), "utf8");
  let source = replace(shipped, "homedir()", JSON.stringify(home));
  // The time limit of each call to T3 Code. See say().
  const limitFile = inHome("limit");
  source = replace(source, "15_000", `Number(readFileSync(${JSON.stringify(limitFile)}, "utf8"))`);
  fs.writeFileSync(path.join(folder, "plugin.mjs"), source);
  fs.writeFileSync(limitFile, "15000");

  const login = { id: "login", name: "Login", chat: "mcp:login" };
  const inData = files ?? { "chats.json": JSON.stringify({ chats: [login] }) };
  for (const [name, content] of Object.entries(inData)) {
    fs.mkdirSync(path.dirname(path.join(dataDir, name)), { recursive: true });
    fs.writeFileSync(path.join(dataDir, name), content);
  }
  const chats = files ? [] : [otherChat("mcp:login", { title: "Login" })];
  fs.writeFileSync(inHome("world.json"), JSON.stringify({ modes: {}, chats, calls: [] }));
  const world = (change) => {
    const now = sharedJson.read(inHome("world.json"));
    // Only with a change: fakeT3 can write the file at the same time.
    if (change) {
      change(now);
      sharedJson.write(inHome("world.json"), now);
    }
    return now;
  };

  if (saved)
    fs.writeFileSync(inHome("plugins.json"), JSON.stringify({ [ID]: { hotkeys: {}, ...saved } }));
  let manager;
  let showTargets = () => {};
  const shown = []; // What the pill gets.
  let pageCalls = 0; // The ones without an answer.
  const create = () => {
    manager = new PluginManager(home, {
      hotkeyManager: { getSavedDictationHotkey: async () => "Control+Super" },
      windowManager: {
        isDictationActive: () => false,
        sendPluginTarget(change) {
          shown.push(change);
          // As in PluginPage.tsx.
          showTargets({ targets: change.targets, chosen: change.target?.id });
        },
      },
      confirmTurnOn: async () => true,
      onHotkeysChanged() {},
      onFilesChanged() {},
    });
    manager._writeAppPlugin = async () => {};
  };
  const targets = () => manager.state.get(ID).targets;
  const target = () => manager.getTarget({ slot: SLOT });
  // A start of the app. It gives "loaded" or why the plugin did not load.
  const restart = async () => {
    await manager.stopAll();
    create();
    await manager.restore();
    return manager.hosts
      .get(ID)
      .start()
      .then(
        () => "loaded",
        (error) => error.message
      );
  };
  t.after(async () => {
    await manager.stopAll();
    const { calls } = world();
    await removeFolder(home);
    assert.ok(!calls.includes("start"), "the plugin never makes a chat");
  });
  create();
  await manager.turnOn(ID);
  assert.ok(manager.hosts.has(ID), manager.failed.get(ID));
  const choose = (id) => manager.choose(ID, id);
  if (!files) choose(login.id);
  // What the page gets, or "error: ..."
  const page = async (message) => {
    const { result, error } = await manager.callPage(ID, message);
    return error ? `error: ${error}` : result;
  };
  const add = (chat) => page({ type: "add", chat });
  // T3 Code answers about this chat only after the call of the function that this gives. With a
  // number, it answers only the calls up to that one.
  const holdChat = (threadId) => {
    const setHeld = (held) =>
      world(({ chats }) => (chats.find((chat) => chat.threadId === threadId).held = held));
    setHeld(0);
    return setHeld;
  };

  return {
    home,
    world,
    restart,
    turnOffAndOn() {
      manager.turnOff(ID);
      return manager.turnOn(ID);
    },
    page,
    add,
    holdChat,
    dataDir,
    shown,
    target,
    file: path.join(dataDir, "chats.json"),
    names: () => targets().map(({ name }) => name),
    // Undefined when nothing is picked.
    chosen: () => target()?.name,
    pick: (name) => choose(targets().find((entry) => entry.name === name).id),
    pressNext: () => manager.next({ slot: `plugin:${ID}:next` }),
    // window.plugin of the page.
    bridge: {
      onTargets(listener) {
        showTargets = listener;
        listener({ targets: targets(), chosen: target()?.id });
      },
      choose,
      async call(message) {
        pageCalls++;
        const { result, error } = await manager.callPage(ID, message);
        pageCalls--;
        if (error) throw new Error(error);
        return result;
      },
    },
    // The fake T3 Code of a call must end before the next one starts or the test changes the world.
    pageSettled: () => until(() => !pageCalls),
    pageCalls: () => pageCalls,
    // What each chat in T3 Code got, by its title.
    messages: () =>
      Object.fromEntries(world().chats.map(({ title, messages }) => [title, messages])),
    // The text for the pill, or "error: ...". Without to, it goes to the target that the app has now.
    say: async (text, modes = {}, { limitMs, to = target() } = {}) => {
      const slow = Object.keys(modes).filter((command) => /late|never/.test(modes[command]));
      const limit = String(limitMs ?? (slow.length ? 2500 : 15000));
      // Only what is new, since the call for the text before can still use both files.
      const isNew = JSON.stringify(world().modes) !== JSON.stringify(modes);
      if (isNew) world((now) => (now.modes = modes));
      const before = world().calls.length;
      if (fs.readFileSync(limitFile, "utf8") !== limit) fs.writeFileSync(limitFile, limit);
      const plugin = { slot: SLOT, run: manager.hosts.get(ID).run, target: to };
      const answer = await manager.send(plugin, text);
      // On a slow PC the call can still be starting. It must read its mode before the next one is set.
      await until(() => slow.every((command) => world().calls.includes(command, before)));
      return answer.code ? `${answer.code}: ${answer.message}` : answer.text;
    },
  };
}

// Waits for something that fakeT3 does after the plugin gave up.
async function until(isTrue) {
  while (!isTrue()) await new Promise((resolve) => setTimeout(resolve, 50));
}

module.exports = { otherChat, setupT3Plugin, until };
