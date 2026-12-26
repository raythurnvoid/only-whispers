const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

let sessionBus;
require.cache[require.resolve("@homebridge/dbus-native")] = {
  exports: { messageType: { methodCall: 1 }, sessionBus: () => sessionBus },
};
const KDEShortcutManager = require("../../src/helpers/kdeShortcut");

// The signals that KDE lists for a component. Frameworks 5.94 added the release.
const PRESSED = '<signal name="globalShortcutPressed"/>';
for (const [name, xml, isPressOnly] of [
  ["with the release signal", `${PRESSED}<signal name="globalShortcutReleased"/>`, false],
  ["without the release signal", PRESSED, true],
  ["that gives no list", new Error("no such object"), true],
]) {
  test(`KDE ${name}: ${isPressOnly ? "only the press counts" : "press and release"}`, async () => {
    const component = new EventEmitter();
    let isComponentThere = false;
    const kglobalaccel = {
      doRegister(_actionId, callback) {
        isComponentThere = true;
        callback(null);
      },
    };
    sessionBus = {
      connection: new EventEmitter(),
      getService: () => ({
        getInterface: (path, _interface, callback) =>
          callback(null, path === "/kglobalaccel" ? kglobalaccel : component),
      }),
      invoke({ path, member }, callback) {
        assert.deepEqual([path, member], ["/component/only_whispers", "Introspect"]);
        assert.ok(isComponentThere, "KDE makes our component at the first doRegister");
        if (xml instanceof Error) callback(xml);
        else callback(null, xml);
      },
    };
    const manager = new KDEShortcutManager();
    assert.equal(await manager.init(), true);
    assert.equal(manager.isPressOnly, isPressOnly);

    const phases = [];
    manager.callbacks.set("dictation", (_hotkey, phase) => phases.push(phase));
    await manager._listenForComponent();
    component.emit("globalShortcutPressed", "only-whispers", "dictation");
    assert.deepEqual(phases, [isPressOnly ? undefined : "down"]);
  });
}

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

// Measured with KDE 6.6.4 on X11 on a busy PC.
test("KDE: a key repeat right after the release is not a new press", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const component = new EventEmitter();
  const manager = new KDEShortcutManager();
  manager.bus = {
    getService: () => ({
      getInterface: (_path, _interface, callback) => callback(null, component),
    }),
  };
  const phases = [];
  for (const slot of ["dictation", "plugin:t3code:talk"]) {
    manager.callbacks.set(slot, (_hotkey, phase) => phases.push(`${slot} ${phase}`));
  }
  await manager._listenForComponent();
  const send = (event, slot) => component.emit(`globalShortcut${event}`, "only-whispers", slot);
  send("Pressed", "dictation");
  send("Released", "dictation");
  t.mock.timers.tick(2);
  send("Pressed", "dictation");
  send("Pressed", "plugin:t3code:talk"); // another key is a real press
  t.mock.timers.tick(50);
  send("Pressed", "dictation"); // the second press of a fast double tap
  assert.deepEqual(phases, [
    "dictation down",
    "dictation up",
    "plugin:t3code:talk down",
    "dictation down",
  ]);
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
