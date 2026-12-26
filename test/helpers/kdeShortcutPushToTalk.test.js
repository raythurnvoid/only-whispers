const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const KDEShortcutManager = require("../../src/helpers/kdeShortcut");

test("modifier-only KDE shortcuts are rejected for push-to-talk on Wayland", async () => {
  const previousSessionType = process.env.XDG_SESSION_TYPE;
  process.env.XDG_SESSION_TYPE = "wayland";
  const component = new EventEmitter();
  const manager = new KDEShortcutManager();
  manager.bus = {
    invoke(_message, callback) {
      callback(null, []);
    },
    getService() {
      return {
        getInterface(_path, _interface, callback) {
          callback(null, component);
        },
      };
    },
  };
  manager.kglobalaccel = {
    unRegister(_actionId, callback) {
      callback(null);
    },
    doRegister(_actionId, callback) {
      callback(null);
    },
    setShortcut(_actionId, keys, _flags, callback) {
      callback(null, keys);
    },
  };

  try {
    assert.equal(
      await manager.registerKeybinding("Control+Super", "dictation", () => undefined, true),
      "modifier-only"
    );
  } finally {
    if (previousSessionType === undefined) delete process.env.XDG_SESSION_TYPE;
    else process.env.XDG_SESSION_TYPE = previousSessionType;
  }
});

test("KDE release events use the same friendly-name fallback as press events", async () => {
  const component = new EventEmitter();
  const phases = [];
  const manager = new KDEShortcutManager();
  manager.bus = {
    getService() {
      return {
        getInterface(path, _interface, callback) {
          assert.equal(path, "/component/only_whispers", "the path that KDE uses");
          callback(null, component);
        },
      };
    },
  };
  manager.registeredSlots.add("dictation");
  manager.callbacks.set("dictation", (_hotkey, phase) => phases.push(phase));

  // Two keys register at the same time at a start.
  const listen = () => manager._listenForComponent();
  assert.deepEqual(await Promise.all([listen(), listen()]), [true, true]);
  component.emit("globalShortcutReleased", "only-whispers", "only-whispers dictation");
  assert.deepEqual(phases, ["up"], "each report counts once");

  // Paste last takes every call as a press.
  for (const slot of ["plugin:t3code:talk", "pasteLast"]) {
    manager.callbacks.set(slot, (_hotkey, phase) => phases.push([slot, phase]));
    component.emit("globalShortcutPressed", "only-whispers", slot);
    component.emit("globalShortcutReleased", "only-whispers", slot);
  }
  component.emit("globalShortcutReleased", "only-whispers", "unknown");
  assert.deepEqual(phases.slice(1), [
    ["plugin:t3code:talk", "down"],
    ["plugin:t3code:talk", "up"],
    ["pasteLast", "down"],
  ]);
});
