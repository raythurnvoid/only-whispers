const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const PluginHost = require("../../../src/helpers/pluginHost");
const removeFolder = require("./removeFolder");

const PLUGIN = path.join(__dirname, "../../../examples/plugins/t3code/plugin.mjs");
const FAKE_T3 = path.join(__dirname, "fakeT3.js");

function replace(source, from, to) {
  assert.ok(source.includes(from), `the plugin has ${from}`);
  return source.replaceAll(from, () => to);
}

// The real example plugin in a real plugin process, with its own home folder and a fake T3 Code.
async function setupT3Plugin(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ow-t3code-"));
  const inHome = (...parts) => path.join(home, ...parts);
  for (const folder of [".t3/bin", ".t3/scratch", "data"]) {
    fs.mkdirSync(inHome(folder), { recursive: true });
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

  const settingsFile = inHome("data", "settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ provider: "claudeAgent", model: "test-model" }));
  fs.writeFileSync(inHome("world.json"), JSON.stringify({ modes: {}, chats: [], calls: [] }));
  const world = (change) => {
    const now = JSON.parse(fs.readFileSync(inHome("world.json"), "utf8"));
    // Only with a change: fakeT3 can write the file at the same time.
    if (change) {
      change(now);
      fs.writeFileSync(inHome("world.json"), JSON.stringify(now));
    }
    return now;
  };

  let host;
  // Gives "loaded" or why the plugin did not load.
  const restart = async () => {
    await host?.stop();
    host = new PluginHost({
      main: inHome("plugin.mjs"),
      dataDir: inHome("data"),
      verify: async () => {},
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
  assert.equal(await restart(), "loaded");

  return {
    home,
    world,
    restart,
    settingsFile,
    chatFile: inHome("data", "chat.json"),
    chatCount: () => world().chats.length,
    // How often this text is in a chat.
    timesSent: (text) =>
      world()
        .chats.flatMap((chat) => chat.messages)
        .filter((message) => message.endsWith(text)).length,
    // The text for the pill, or "error: ..."
    say: async (text, modes = {}, limitMs) => {
      const before = world((now) => (now.modes = modes)).calls.length;
      const slow = Object.keys(modes).filter((command) => /late|never/.test(modes[command]));
      fs.writeFileSync(limitFile, String(limitMs ?? (slow.length ? 2500 : 15000)));
      const answer = await host.dictate({ hotkey: "talk", text });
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

module.exports = { setupT3Plugin, until };
