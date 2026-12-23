const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const registered = new Set();
require.cache[require.resolve("electron")] = {
  exports: {
    globalShortcut: {
      register: (accelerator) => !!registered.add(accelerator),
      unregister: (accelerator) => registered.delete(accelerator),
      isRegistered: () => false,
    },
    BrowserWindow: class {},
  },
};
const HotkeyManager = require("../../src/helpers/hotkeyManager");

const TALK = { slot: "plugin:t3code:talk", run: 1, name: "T3 Code", title: "Talk to the agent" };
const NEXT = {
  slot: "plugin:t3code:next",
  run: 1,
  name: "T3 Code",
  title: "Next chat",
  type: "next-target",
};

function setup(dictation = "F21") {
  const manager = new HotkeyManager();
  manager.slots.set("dictation", { hotkeys: [dictation], callback: null, accelerators: [] });
  const add = (plugin, key, options) =>
    manager.registerSlot(plugin.slot, key, () => {}, { atomic: true, plugin, ...options });
  return { manager, add };
}

test("a plugin hotkey is found by its key, and Hold watches it", async () => {
  const { manager, add } = setup();
  assert.equal((await add(TALK, "F22")).success, true);
  assert.deepEqual(manager.findPluginByHotkey("F22"), TALK);
  assert.equal(manager.findPluginByHotkey("F21"), null);
  assert.deepEqual(manager.getNativeListenerKeys("tap"), []);
  assert.deepEqual(manager.getNativeListenerKeys("push"), ["F21", "F22"]);

  manager.unregisterSlot(TALK.slot);
  assert.equal(manager.findPluginByHotkey("F22"), null);
  assert.deepEqual(manager.getNativeListenerKeys("push"), ["F21"]);
});

// globalShortcut cannot tell quick presses from a held key.
test("the key listener watches the Next key in Hold and Tap", async () => {
  const { manager, add } = setup();
  await add(TALK, "F22");
  await add(NEXT, "F20");
  assert.deepEqual(manager.getNativeListenerKeys("tap"), ["F20"]);
  assert.deepEqual(manager.getNativeListenerKeys("push"), ["F21", "F22", "F20"]);

  // Else a Linux user without this right gets a message about Hold.
  manager.nativeListenerProbe = () => ({ available: false, reason: "input_access_denied" });
  assert.deepEqual(manager.getNativeListenerKeys("tap"), []);
});

test("the key listener gets no Next key that it does not know", async () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, "../..", file), "utf8");
  const [codes] = read("src/components/ui/HotkeyInput.tsx").split("const MODIFIER_CODES");
  const names = [...codes.matchAll(/^ {2}\w+: "(.+)",$/gm)].map(([, name]) => name);
  const listeners = ["windows", "linux"].map((name) =>
    read(`resources/${name}-key-listener.c`).toLowerCase()
  );
  const watched = [];
  for (const name of names) {
    for (const key of [name, `Control+Alt+${name}`]) {
      const { manager, add } = setup("GLOBE");
      await add(NEXT, key);
      for (const mode of ["push", "tap"]) {
        if (!manager.getNativeListenerKeys(mode).length) continue;
        watched.push(key);
        const isKnown = (source) => name.length < 3 || source.includes(`"${name.toLowerCase()}"`);
        assert.ok(listeners.every(isKnown), key);
      }
    }
  }
  assert.ok(watched.includes("Control+Alt+J") && watched.includes("Home"));
  for (const key of ["Up", "Control+Alt+Right", "Enter", "num5", "MediaNextTrack"]) {
    assert.ok(!watched.includes(key), key);
  }
});

test("a key that is taken names the other hotkey", async () => {
  const { manager, add } = setup();
  await add(TALK, "F22");
  assert.match((await add(NEXT, "F22")).error, /T3 Code: Talk to the agent/);
  assert.match((await manager.registerSlot("pasteLast", "F22", () => {})).error, /Talk to the/);
  assert.equal((await add(NEXT, "F21")).conflictSlot, "dictation");
});

// Pressing the longer key would also start the shorter one.
test("keys that contain each other are refused when one is a plugin key", async () => {
  for (const [first, second] of [
    ["Control+Alt", "Alt+Ctrl+N"],
    ["Alt+Ctrl+N", "Control+Alt"],
    ["F9", "Control+F9"],
    ["Control+F9", "F9"],
    ["RightControl", "Control+F9"],
    ["Alt+J", "RightAlt"],
  ]) {
    const { manager, add } = setup(first);
    assert.equal((await add(TALK, second)).conflictSlot, "dictation", "normal key");
    assert.equal(manager.findPluginByHotkey(second), null);

    const others = setup();
    await others.add(TALK, first);
    assert.equal((await others.add(NEXT, second)).conflictSlot, TALK.slot, "two plugin keys");
    const paste = await others.manager.registerSlot("pasteLast", second, () => {});
    assert.equal(paste.conflictSlot, TALK.slot, "Paste last");
    const normal = await others.manager.updateHotkey(second, () => {});
    assert.equal(normal.reason, "slot_conflict", "the normal key changes later");

    // As before plugins.
    assert.equal(others.manager._findSlotConflict("pasteLast", "F21").conflictSlot, "dictation");
    const plain = setup(first);
    assert.equal(plain.manager._findSlotConflict("pasteLast", second), null);
  }
});

test("other keys with the same modifiers are fine", async () => {
  const { add } = setup("Control+Super");
  assert.equal((await add(TALK, "Control+Alt+N")).success, true);
  assert.equal((await add(NEXT, "Control+Alt+M")).success, true);
  const others = setup("Control+F9");
  assert.equal((await others.add(TALK, "Shift+F9")).success, true);
  assert.equal((await others.add(NEXT, "F10")).success, true);
  // The default dictation key is Control+Super.
  assert.equal((await setup("Control+Super").add(TALK, "RightControl")).success, true);
});

test("GNOME and Hyprland get the key of a plugin through their own shortcuts", async () => {
  const gnome = setup();
  const calls = [];
  gnome.manager.useGnome = true;
  gnome.manager.gnomeManager = {
    pluginCallbacks: new Map(),
    registerKeybinding: async (...args) => !!calls.push(args),
    unregisterKeybinding: async (slot) => !!calls.push([slot]),
  };
  assert.equal((await gnome.add(TALK, "Control+Alt+N")).success, true);
  assert.equal(typeof gnome.manager.gnomeManager.pluginCallbacks.get(TALK.slot), "function");
  await gnome.manager.unregisterSlot(TALK.slot);
  assert.deepEqual(calls, [["<Control><Alt>n", TALK.slot], [TALK.slot]]);

  const hyprland = setup();
  const keys = [];
  hyprland.manager.useHyprland = true;
  hyprland.manager.hyprlandManager = {
    registerSlotKeybinding: async (key, slot) => !!keys.push([key, slot]),
    unregisterKeybinding: async (slot) => !!keys.push([slot]),
  };
  assert.equal((await hyprland.add(TALK, "Control+Alt+N")).success, true);
  await hyprland.manager.unregisterSlot(TALK.slot);
  assert.deepEqual(keys, [["Control+Alt+N", TALK.slot], [TALK.slot]]);
});

// GNOME and KDE read the saved dictation hotkey 1 s after startup. Until then the slot holds
// the default Control+Super.
test("a saved plugin key comes back while the dictation key is not loaded yet", async () => {
  const { manager, add } = setup("Control+Super");
  const keys = [];
  manager.useKDE = true;
  manager.kdeManager = {
    registerKeybinding: async (key, slot, _callback, push) => !!keys.push([key, slot, push]),
    unregisterKeybinding: async () => {},
  };
  manager.activationMode = "push";
  assert.equal((await add(TALK, "Control+Super+Space")).success, false);
  assert.equal((await add(TALK, "Control+Super+Space", { restoring: true })).success, true);
  assert.deepEqual(keys, [["Control+Super+Space", TALK.slot, false]]);
});
