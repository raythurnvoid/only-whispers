const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Module = require("node:module");

const modulePath = require.resolve("../../src/helpers/gnomeGlobalShortcutsPortal");
const originalLoad = Module._load;

function loadPortal(sessionBus, translate = (key) => key) {
  delete require.cache[modulePath];
  const dbusPath = require.resolve("@homebridge/dbus-native");
  require.cache[dbusPath] = { exports: { sessionBus } };
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "./i18nMain") return { i18nMain: { t: translate } };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

function createBus() {
  const calls = { invoke: [], invokeDbus: [] };
  const connection = new EventEmitter();
  connection.end = () => undefined;
  const bus = {
    calls,
    connection,
    name: ":1.42",
    signals: new EventEmitter(),
    invoke(message, callback) {
      calls.invoke.push(message);
      if (message.member === "Get") callback(null, ["u", [1]]);
      else callback(null);
    },
    invokeDbus(message, callback) {
      calls.invokeDbus.push(message);
      callback(null, "bus-id");
    },
    mangle(path, iface, member) {
      return JSON.stringify({ path, interface: iface, member });
    },
    addMatch(_match, callback) {
      callback(null);
    },
    removeMatch(_match, callback) {
      callback?.(null);
    },
  };
  return bus;
}

test("initialization sends GetId through the D-Bus helper with complete headers", async () => {
  const bus = createBus();
  const previousFlatpakId = process.env.FLATPAK_ID;
  process.env.FLATPAK_ID = "com.raythurnvoid.OnlyWhispers";
  const GnomeGlobalShortcutsPortal = loadPortal(() => bus);

  try {
    const portal = new GnomeGlobalShortcutsPortal();
    assert.equal(await portal.init(), true);
    assert.deepEqual(bus.calls.invokeDbus, [{ member: "GetId" }]);
    assert.equal(
      bus.calls.invoke.some(({ member }) => member === "GetId"),
      false
    );
  } finally {
    if (previousFlatpakId === undefined) delete process.env.FLATPAK_ID;
    else process.env.FLATPAK_ID = previousFlatpakId;
  }
});

test("D-Bus method calls reject when the service never replies", async () => {
  const GnomeGlobalShortcutsPortal = loadPortal(() => createBus());
  const portal = new GnomeGlobalShortcutsPortal({ callTimeoutMs: 5 });
  portal.bus = { invoke: () => undefined };

  const deadline = new Promise((_, reject) => {
    setTimeout(() => reject(new Error("test deadline expired")), 100);
  });

  await assert.rejects(
    Promise.race([portal._invoke({ member: "Get" }), deadline]),
    /D-Bus call "Get" timed out/
  );
});

test("portal requests time out and remove their response listener", async () => {
  const GnomeGlobalShortcutsPortal = loadPortal(() => createBus());
  const portal = new GnomeGlobalShortcutsPortal({ requestTimeoutMs: 5 });
  const signals = new EventEmitter();
  const removedMatches = [];
  portal.bus = {
    name: ":1.42",
    signals,
    mangle: (path, iface, member) => JSON.stringify({ path, iface, member }),
    addMatch: (_match, callback) => callback(null),
    removeMatch: (match, callback) => {
      removedMatches.push(match);
      callback?.(null);
    },
    invoke: () => undefined,
  };

  const request = portal._request("BindShortcuts", "", [], "request_token");
  const deadline = new Promise((_, reject) => {
    setTimeout(() => reject(new Error("test deadline expired")), 100);
  });
  await assert.rejects(
    Promise.race([request, deadline]),
    /Portal request "BindShortcuts" timed out/
  );
  assert.equal(signals.eventNames().length, 0);
  assert.equal(removedMatches.length, 1);
});

test("close waits for Session.Close before ending the connection", async () => {
  const GnomeGlobalShortcutsPortal = loadPortal(() => createBus());
  const portal = new GnomeGlobalShortcutsPortal();
  let invokeCallback;
  let connectionEnded = false;
  portal.sessionHandle = "/org/freedesktop/portal/desktop/session/1";
  portal.bus = {
    signals: new EventEmitter(),
    invoke(_message, callback) {
      invokeCallback = callback;
    },
    connection: {
      end() {
        connectionEnded = true;
      },
    },
  };

  const closePromise = portal.close();
  assert.equal(connectionEnded, false);
  invokeCallback(null);
  await closePromise;
  assert.equal(connectionEnded, true);
});

test("one portal call has the normal key and the plugin keys, and each gets its own events", async () => {
  const bus = createBus();
  const GnomeGlobalShortcutsPortal = loadPortal(() => bus);
  const portal = new GnomeGlobalShortcutsPortal();
  const session = "/org/freedesktop/portal/desktop/session/1";
  const id = "plugin:t3code:talk:CTRL+ALT+n";
  const events = [];
  const binds = [];
  let granted = ["dictation", id];
  portal.init = async () => true;
  portal.bus = bus;
  portal._request = async (member, _signature, body) => {
    if (member === "CreateSession") return [["session_handle", ["o", [session]]]];
    binds.push(
      body[1].map(([name, values]) => [name, new Map(values).get("preferred_trigger")[1]])
    );
    return [["shortcuts", ["a(sa{sv})", [granted.map((name) => [name, []])]]]];
  };
  const plugin = {
    id,
    description: "T3 Code: Talk to the agent",
    trigger: "CTRL+ALT+n",
    callback: (_hotkey, phase) => events.push(["plugin", phase]),
  };
  const register = () =>
    portal.registerKeybinding("F8", (_hotkey, phase) => events.push(["normal", phase]), [plugin]);
  const signal = (member, ...body) =>
    bus.signals.emit(
      bus.mangle(
        "/org/freedesktop/portal/desktop",
        "org.freedesktop.portal.GlobalShortcuts",
        member
      ),
      body
    );

  assert.equal(await register(), true);
  assert.deepEqual(binds, [
    [
      ["dictation", "F8"],
      [id, "CTRL+ALT+n"],
    ],
  ]);
  signal("Activated", session, id);
  signal("Activated", session, "dictation");
  signal("Deactivated", session, id);
  signal("Activated", session, "unknown");
  signal("Activated", "another session", id);
  assert.deepEqual(events, [
    ["plugin", "down"],
    ["normal", "down"],
    ["plugin", "up"],
  ]);

  granted = ["dictation"];
  assert.equal(await register(), false, "one key is missing");
  signal("Activated", session, "dictation");
  assert.equal(events.length, 3, "nothing is bound then");
});

test("portal registration uses the current UI language for its description", async () => {
  const GnomeGlobalShortcutsPortal = loadPortal(
    () => createBus(),
    (key) => (key === "onboarding.activation.holdDescription" ? "Mantener mientras hablas" : key)
  );
  const portal = new GnomeGlobalShortcutsPortal();
  let bindBody;
  portal.init = async () => true;
  portal.unregisterKeybinding = async () => undefined;
  portal._listenForShortcutEvents = () => undefined;
  portal._request = async (member, _signature, body) => {
    if (member === "CreateSession") {
      return [["session_handle", ["o", ["/org/freedesktop/portal/desktop/session/1"]]]];
    }
    bindBody = body;
    return [["shortcuts", ["a(sa{sv})", [[["dictation", []]]]]]];
  };

  assert.equal(await portal.registerKeybinding("ALT+R", () => undefined), true);
  const description = bindBody[1][0][1].find(([key]) => key === "description");
  assert.equal(description[1][1], "Mantener mientras hablas");
});
