const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "../..");
const main = fs.readFileSync(path.join(root, "main.js"), "utf8");

// Runs the code of main.js between two marks and gives the value of `result`.
function runMain(from, to, result, globals) {
  const start = main.indexOf(from);
  const end = main.indexOf(to, start);
  assert.ok(start !== -1 && end !== -1);
  return vm.runInNewContext(`${main.slice(start, end)}\n${result}`, globals);
}

test("only the Turn on button turns a plugin on", async () => {
  let press;
  const confirm = runMain(
    "async function confirmPluginTurnOn(",
    "function initializeCoreManagers()",
    "confirmPluginTurnOn",
    {
      windowManager: {},
      i18nMain: { t: (key) => key },
      dialog: { showMessageBox: async (_window, options) => ({ response: press(options) }) },
    }
  );
  const answer = (choice) => {
    press = choice;
    return confirm({ name: "Test", folder: "folder" });
  };
  assert.equal(await answer(({ buttons }) => buttons.indexOf("plugins.turnOn")), true);
  assert.equal(await answer(({ buttons }) => buttons.indexOf("common.cancel")), false);
  assert.equal(await answer(({ cancelId }) => cancelId), false, "Esc or the X");
  assert.equal(await answer(({ defaultId }) => defaultId), false, "Enter");
});

test("a plugin change does not cut a normal dictation, and quit ends the plugins", async () => {
  const events = [];
  const hotkeyManager = { emit: (event) => events.push(event) };
  const registered = {};
  let options;
  class PluginManager {
    constructor(_userData, given) {
      options = given;
    }
    stopAll = () => "all stopped";
  }
  runMain("pluginManager = new PluginManager(", "// IPC handlers must be registered", "", {
    PluginManager,
    pluginManager: null,
    app: { getPath: () => "" },
    hotkeyManager,
    windowManager: { reconcileNativeKeyListeners: () => events.push("listeners") },
    // "hotkey-changed" resets the state of the key that is held now.
    ipcMain: hotkeyManager,
    confirmPluginTurnOn: null,
    sidecarRegistry: { register: (name, stop) => (registered[name] = stop) },
  });
  options.onHotkeysChanged();
  assert.deepEqual(events, ["listeners", "plugin-hotkeys-changed"]);
  assert.equal(registered.plugins(), "all stopped");
});

test("macOS watches the mouse button of a plugin as soon as it is set", () => {
  const HotkeyManager = require("../../src/helpers/hotkeyManager");
  const hotkeyManager = new HotkeyManager();
  const configurations = [];
  const globeKeyManager = new EventEmitter();
  globeKeyManager.setConfiguration = (configuration) => configurations.push(configuration);
  const globals = { hotkeyManager, globeKeyManager };
  vm.createContext(globals);
  const from = (start, end) => main.slice(main.indexOf(start), main.indexOf(end));
  vm.runInContext(
    from("const syncMacNativeHotkeyConfiguration", "// Mouse Button 4/5 handling") +
      from('hotkeyManager.on("hotkey-loaded", sync', 'ipcMain.on("hotkey-listening-mode-changed"'),
    globals
  );
  hotkeyManager.slots.set("plugin:t3code:talk", { hotkeys: ["MouseButton4"] });
  hotkeyManager.emit("plugin-hotkeys-changed");
  assert.deepEqual(configurations[0].mouseButtons, ["MouseButton4"]);
});

test("the app starts the plugins and not the hidden voice assistant", () => {
  assert.match(main, /pluginManager\.restore\(\)/);
  assert.doesNotMatch(main, /registerSlot\(\s*"voiceAgent"/);
});

// Node cannot run a file inside app.asar.
test("the file that runs a plugin is outside app.asar", () => {
  const { asarUnpack } = JSON.parse(fs.readFileSync(path.join(root, "electron-builder.json")));
  assert.ok(asarUnpack.includes("src/helpers/pluginRunner.mjs"));
});
