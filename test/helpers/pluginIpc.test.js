const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const handlers = new Map();
const ipcPath = require.resolve("../../src/helpers/ipcHandlers");
const load = Module._load;
Module._load = function (name, parent, main) {
  if (name === "electron") {
    return {
      app: { getPath: () => "/tmp", getVersion: () => "test", on() {} },
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} },
      systemPreferences: { getMediaAccessStatus: () => "granted" },
    };
  }
  return load.call(this, name, parent, main);
};
const IPCHandlers = require(ipcPath);
Module._load = load;

const TALK = { slot: "plugin:t3code:talk", run: 1, name: "T3 Code", title: "Talk to the agent" };

function setup() {
  const calls = [];
  const pluginManager = {};
  const names = ["list", "turnOn", "turnOff", "setHotkey", "getPage", "choose", "callPage", "send"];
  for (const name of names) {
    pluginManager[name] = (...args) => calls.push([name, ...args]);
  }
  const pill = { mainFrame: {} };
  const panel = { mainFrame: {} };
  IPCHandlers.prototype.setupHandlers.call({
    pluginManager,
    windowManager: {
      mainWindow: { webContents: pill },
      controlPanelWindow: { webContents: panel },
    },
  });
  const from = (sender, senderFrame = sender.mainFrame) => ({ sender, senderFrame });
  const call = (channel, event, ...args) => handlers.get(channel)(event, ...args);
  return { calls, pill, panel, other: { mainFrame: {} }, from, call };
}

const SETTINGS_CALLS = [
  ["get-plugins", "list"],
  ["turn-on-plugin", "turnOn", "t3code"],
  ["turn-off-plugin", "turnOff", "t3code"],
  ["set-plugin-hotkey", "setHotkey", "t3code", "talk", "F22"],
  ["get-plugin-page", "getPage", "t3code"],
  ["choose-plugin-target", "choose", "t3code", "a"],
  ["call-plugin-page", "callPage", "t3code", { type: "search" }],
];

test("only the top frame of Settings changes plugins", async () => {
  const { calls, pill, panel, other, from, call } = setup();
  for (const [channel, method, ...args] of SETTINGS_CALLS) {
    for (const event of [from(pill), from(other), from(panel, {}), from(panel, null)]) {
      assert.equal(await call(channel, event, ...args), null);
    }
    assert.deepEqual(calls, [], channel);
    await call(channel, from(panel), ...args);
    assert.deepEqual(calls.splice(0), [[method, ...args]]);
  }
  await call("open-plugins-folder", from(pill)); // It would throw: there is no folder here.
});

test("only the top frame of the pill window sends text to a plugin", async () => {
  const { calls, pill, panel, other, from, call } = setup();
  for (const event of [from(panel), from(other), from(pill, {}), from(pill, null)]) {
    assert.equal(await call("send-to-plugin", event, TALK, "hello"), null);
  }
  assert.deepEqual(calls, []);
  await call("send-to-plugin", from(pill), TALK, "hello");
  assert.deepEqual(calls, [["send", TALK, "hello"]]);
});
