const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const PluginHost = require("../../../src/helpers/pluginHost");
const removeFolder = require("./removeFolder");
const sharedJson = require("./sharedJson");

const PLUGIN = path.join(__dirname, "../../../examples/plugins/t3code/plugin.mjs");
const FAKE_T3 = path.join(__dirname, "fakeT3.js");

function replace(source, from, to) {
  assert.ok(source.includes(from), `the plugin has ${from}`);
  return source.replaceAll(from, () => to);
}

// The real plugin in a real plugin process, with its own home folder and a fake T3 Code.
// files are in its data folder before it starts. The account is picked when there are none.
async function setupT3Plugin(t, files) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ow-t3code-"));
  const inHome = (...parts) => path.join(home, ...parts);
  const dataDir = inHome("data");
  for (const folder of [inHome(".t3/bin"), inHome(".t3/scratch"), dataDir]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  const command = `"${process.execPath}" "${FAKE_T3}" "${inHome("world.json")}"`;
  if (process.platform === "win32") {
    fs.writeFileSync(inHome(".t3/bin/t3.cmd"), `@${command} %*\r\n`);
  } else {
    fs.writeFileSync(inHome(".t3/bin/t3"), `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o755 });
  }
  let source = replace(fs.readFileSync(PLUGIN, "utf8"), "homedir()", JSON.stringify(home));
  // The time limit of each call to T3 Code. See say().
  const limitFile = inHome("limit");
  source = replace(source, "15_000", `Number(readFileSync(${JSON.stringify(limitFile)}, "utf8"))`);
  fs.writeFileSync(inHome("plugin.mjs"), source);

  for (const [name, content] of Object.entries(files ?? {})) {
    fs.mkdirSync(path.dirname(path.join(dataDir, name)), { recursive: true });
    fs.writeFileSync(path.join(dataDir, name), content);
  }
  fs.writeFileSync(inHome("world.json"), JSON.stringify({ modes: {}, chats: [], calls: [] }));
  const world = (change) => {
    const now = sharedJson.read(inHome("world.json"));
    // Only with a change: fakeT3 can write the file at the same time.
    if (change) {
      change(now);
      sharedJson.write(inHome("world.json"), now);
    }
    return now;
  };

  let host;
  // As the app keeps them, only simpler: when the chosen one is gone, the first one is next.
  let targets = [];
  let chosen;
  let showTargets = () => {};
  let pageCalls = 0; // The ones without an answer.
  const onTargets = (list, wanted) => {
    targets = list;
    if (wanted) chosen = wanted;
    else if (!list.some(({ id }) => id === chosen)) chosen = list[0].id;
    showTargets({ targets, chosen });
  };
  // Gives "loaded" or why the plugin did not load.
  const restart = async () => {
    await host?.stop();
    host = new PluginHost({
      main: inHome("plugin.mjs"),
      dataDir,
      verify: async () => {},
      onTargets,
    });
    return host.start().then(
      () => "loaded",
      (error) => error.message
    );
  };
  t.after(async () => {
    await host.stop();
    await removeFolder(home);
  });
  fs.writeFileSync(limitFile, "15000");
  assert.equal(await restart(), "loaded");
  // What the page gets, or "error: ..."
  const page = async (message) => {
    const { result, error } = await host.page(message);
    return error ? `error: ${error}` : result;
  };
  if (!files) await page({ type: "account", provider: "claudeAgent", model: "test-model" });

  return {
    home,
    world,
    restart,
    page,
    dataDir,
    file: path.join(dataDir, "chats.json"),
    names: () => targets.map(({ name }) => name),
    chosen: () => targets.find(({ id }) => id === chosen).name,
    pick: (name) => (chosen = targets.find((target) => target.name === name).id),
    // window.plugin of the page.
    bridge: {
      onTargets(listener) {
        showTargets = listener;
        listener({ targets, chosen });
      },
      choose(id) {
        chosen = id;
        showTargets({ targets, chosen });
      },
      async call(message) {
        pageCalls++;
        const { result, error } = await host.page(message);
        pageCalls--;
        if (error) throw new Error(error);
        return result;
      },
    },
    // The fake T3 Code of a call must end before the next one starts or the test changes the world.
    pageSettled: () => until(() => !pageCalls),
    pageCalls: () => pageCalls,
    chatCount: () => world().chats.length,
    // How often this text is in a chat.
    timesSent: (text) =>
      world()
        .chats.flatMap((chat) => chat.messages)
        .filter((message) => message === text || message.startsWith(`${text}\n\n(The messages`))
        .length,
    // The text for the pill, or "error: ..."
    say: async (text, modes = {}, limitMs) => {
      const slow = Object.keys(modes).filter((command) => /late|never/.test(modes[command]));
      const limit = String(limitMs ?? (slow.length ? 2500 : 15000));
      // Only what is new, since the call for the text before can still use both files.
      const isNew = JSON.stringify(world().modes) !== JSON.stringify(modes);
      if (isNew) world((now) => (now.modes = modes));
      const before = world().calls.length;
      if (fs.readFileSync(limitFile, "utf8") !== limit) fs.writeFileSync(limitFile, limit);
      const answer = await host.dictate({ hotkey: "talk", text, target: chosen });
      // On a slow PC the call can still be starting. It must read its mode before the next one is set.
      await until(() => slow.every((command) => world().calls.includes(command, before)));
      return answer.code ? `${answer.code}: ${answer.message}` : answer.text;
    },
  };
}

// A chat in "No project" that the plugin did not make.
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

// Waits for something that fakeT3 does after the plugin gave up.
async function until(isTrue) {
  while (!isTrue()) await new Promise((resolve) => setTimeout(resolve, 50));
}

module.exports = { otherChat, setupT3Plugin, until };
