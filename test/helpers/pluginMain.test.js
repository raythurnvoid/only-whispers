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

// What main.js gives to the plugin manager.
function pluginOptions(globals) {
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
    confirmPluginTurnOn: null,
    ...globals,
  });
  return options;
}

test("only the Turn on button confirms a user plugin", async () => {
  let press;
  let shown;
  const confirm = runMain(
    "async function confirmPluginTurnOn(",
    "function initializeCoreManagers()",
    "confirmPluginTurnOn",
    {
      windowManager: {},
      i18nMain: { t: (key) => key },
      dialog: {
        showMessageBox: async (_window, options) => {
          shown = options.detail;
          return { response: press(options) };
        },
      },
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
  assert.match(shown, /dialog\.rights/);
  assert.match(shown, /dialog\.folder/);
});

test("a plugin change does not cut a normal dictation, and quit ends the plugins", () => {
  const events = [];
  const hotkeyManager = { emit: (event) => events.push(event) };
  const registered = {};
  const options = pluginOptions({
    hotkeyManager,
    windowManager: { reconcileNativeKeyListeners: () => events.push("listeners") },
    // "hotkey-changed" resets the state of the key that is held now.
    ipcMain: hotkeyManager,
    sidecarRegistry: { register: (name, stop) => (registered[name] = stop) },
  });
  options.onHotkeysChanged();
  assert.deepEqual(events, ["listeners", "plugin-hotkeys-changed"]);
  assert.equal(registered.plugins(), "all stopped");
});

test("the message about changed files waits until the pill can show", async () => {
  const sent = [];
  const windowManager = {
    _onboardingActive: true, // At every start, until the page has checked the microphone.
    mainWindow: { webContents: { send: (...message) => sent.push(message) } },
  };
  const { onFilesChanged } = pluginOptions({
    hotkeyManager: null,
    windowManager,
    sidecarRegistry: { register() {} },
    isLiveWindow: () => true,
    setTimeout: (run) => setTimeout(run, 5),
  });
  const done = onFilesChanged("T3 Code");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(sent, []);
  windowManager._onboardingActive = false;
  await done;
  assert.deepEqual(sent, [["plugin-files-changed", "T3 Code"]]);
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
  assert.match(main, /pluginManager\s*\.restore\(\)/);
  assert.doesNotMatch(main, /registerSlot\(\s*"voiceAgent"/);
});

test("the key listener is set again when GNOME took the plugin's key", () => {
  const hotkeyManager = new EventEmitter();
  let count = 0;
  runMain('hotkeyManager.on("plugin-hotkeys-changed", () =>', 'ipcMain.on("hotkey-changed"', "", {
    hotkeyManager,
    windowManager: { reconcileNativeKeyListeners: () => count++ },
    dropLostHold() {},
  });
  hotkeyManager.emit("plugin-hotkeys-changed");
  assert.equal(count, 1);
});

test("GNOME gets its Hold keys also when the plugins could not be restored", async () => {
  for (const restore of [async () => {}, () => Promise.reject(new Error("broken"))]) {
    let isReady = false;
    runMain("pluginManager\n    .restore()", "void ipcHandlers.phoneDictation.start();", "", {
      pluginManager: { restore },
      hotkeyManager: { setPluginKeysReady: () => (isReady = true) },
      debugLogger: { warn() {} },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(isReady, true);
  }
});

// Node cannot run a file inside app.asar.
test("the file that runs a plugin and the app's own plugin are outside app.asar", () => {
  const { files, asarUnpack } = JSON.parse(
    fs.readFileSync(path.join(root, "electron-builder.json"))
  );
  assert.ok(asarUnpack.includes("src/helpers/pluginRunner.mjs"));
  assert.ok(asarUnpack.includes("examples/plugins/**/*"));
  assert.ok(files.includes("examples/plugins/**/*"));
});
