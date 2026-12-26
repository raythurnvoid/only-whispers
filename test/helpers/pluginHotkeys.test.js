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
const GnomeShortcutManager = require("../../src/helpers/gnomeShortcut");

const TALK = {
  slot: "plugin:t3code:talk",
  run: 1,
  name: "T3 Code",
  title: "Talk to the agent",
  type: "dictation",
};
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

// With a key that it does not know, a listener would watch only the modifiers. Then every
// Ctrl+Alt shortcut would press a Control+Alt+Right hotkey.
test("both key listeners know every key that the hotkey field gives", () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, "../..", file), "utf8");
  const [codes] = read("src/components/ui/HotkeyInput.tsx").split("const MODIFIER_CODES");
  const names = [...codes.matchAll(/^ {2}\w+: (".+"),$/gm)].map(([, name]) => JSON.parse(name));
  assert.ok(names.includes("Right") && names.includes("num5"));
  for (const listener of ["windows", "linux"]) {
    const source = read(`resources/${listener}-key-listener.c`).toLowerCase();
    const isKnown = (name) => name.length === 1 || source.includes(`"${name.toLowerCase()}"`);
    assert.deepEqual(
      names.filter((name) => !isKnown(name)),
      [],
      listener
    );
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
    heldPlugins: new Set(),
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

// macOS has other rules for the keys that can hold.
const platform = Object.getOwnPropertyDescriptor(process, "platform");
const setLinux = () => Object.defineProperty(process, "platform", { ...platform, value: "linux" });
test.afterEach(() => Object.defineProperty(process, "platform", platform));

// The real GNOME manager. Only the two places that GNOME keeps keys in are fake: `held` (the
// portal: press and release) and `pressed` (gsettings: press only). Like GNOME, each call to the
// portal replaces all its keys, and `ask` is the user's answer.
function setupGnome({ mode = "push", ask = () => true } = {}) {
  setLinux();
  const { manager, add } = setup("F8");
  const gnome = new GnomeShortcutManager();
  const world = { manager, add, ask, calls: [], held: new Map(), pressed: new Map(), phases: [] };
  const normalSlot = "dictation";
  gnome.registerKeybinding = async (shortcut, slot = normalSlot) => {
    world.pressed.set(slot, shortcut);
    return !!gnome.registeredSlots.add(slot);
  };
  // GNOME lets go of a removed key 50 ms later. A key that it still has does nothing in the portal.
  const leaving = new Set();
  gnome.unregisterKeybinding = async (slot = normalSlot) => {
    if (world.pressed.delete(slot)) {
      leaving.add(slot);
      setTimeout(() => leaving.delete(slot), 50);
    }
    gnome.registeredSlots.delete(slot);
  };
  gnome.globalShortcutsPortal = {
    isAvailable: () => true,
    unregisterKeybinding: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5)); // GNOME needs some ms too.
      world.held.clear();
    },
    registerKeybinding: async (trigger, callback, plugins) => {
      const all = [{ id: normalSlot, trigger, callback }, ...plugins];
      world.held.clear();
      world.calls.push(all.map((shortcut) => shortcut.trigger));
      if (!(await world.ask(all))) return false;
      for (const shortcut of all) {
        const isLeaving = [...leaving].some((slot) => shortcut.id.startsWith(slot));
        if (!isLeaving) world.held.set(shortcut.trigger, shortcut);
      }
      return true;
    },
  };
  Object.assign(manager, {
    useGnome: true,
    gnomeManager: gnome,
    activationMode: mode,
    currentHotkey: "F8",
    hotkeyCallback: (_hotkey, phase) => world.phases.push(["normal", phase]),
    notifyHotkeyFailure() {},
  });
  world.addTalk = (key, options) =>
    manager.registerSlot(TALK.slot, key, (_hotkey, phase) => world.phases.push(["plugin", phase]), {
      atomic: true,
      plugin: TALK,
      ...options,
    });
  world.start = () => manager.registerGnomeDictationHotkey("F8", manager.hotkeyCallback);
  // GNOME's next question stays open until `answer`. It says yes to the ones after it.
  world.question = () => {
    const question = {};
    question.asked = new Promise((seen) => {
      world.ask = () =>
        new Promise((resolve) => {
          world.ask = () => true;
          question.answer = resolve;
          seen();
        });
    });
    return question;
  };
  // A changed key of a plugin goes to GNOME in the background.
  world.settled = async () => {
    for (let i = 0; i < 6; i++) {
      await manager.gnomeQueue;
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  world.isHeld = () => manager.isPluginKeyHeldByDesktop(TALK.slot);
  return world;
}

test("GNOME reports the release of a plugin's key like the one of the normal key", async () => {
  const world = setupGnome();
  await world.start();
  assert.equal((await world.addTalk("Control+Alt+N")).success, true);
  assert.deepEqual(world.calls.at(-1), ["F8", "CTRL+ALT+n"], "one call has both");
  assert.deepEqual([...world.pressed], [], "a press never comes twice");
  assert.equal(world.isHeld(), true);
  for (const phase of ["down", "up"]) {
    world.held.get("F8").callback(undefined, phase);
    world.held.get("CTRL+ALT+n").callback(undefined, phase);
  }
  assert.deepEqual(world.phases, [
    ["normal", "down"],
    ["plugin", "down"],
    ["normal", "up"],
    ["plugin", "up"],
  ]);

  // GNOME keeps the first key of an id.
  const { id } = world.held.get("CTRL+ALT+n");
  await world.addTalk("Control+Alt+M");
  assert.deepEqual([...world.held.keys()], ["F8", "CTRL+ALT+m"]);
  assert.notEqual(world.held.get("CTRL+ALT+m").id, id);

  const calls = world.calls.length;
  await world.addTalk("Control+Alt+M"); // After a key was picked in Settings.
  assert.equal(world.calls.length, calls, "nothing to ask");

  world.manager.unregisterSlot(TALK.slot);
  await world.settled();
  assert.deepEqual([...world.held.keys()], ["F8"]);
  assert.equal(world.isHeld(), false);
});

test("GNOME gets the keys that cannot hold as press only", async () => {
  const world = setupGnome();
  await world.start();
  await world.add(NEXT, "Control+Alt+M");
  await world.addTalk("Control+Alt");
  assert.deepEqual(world.calls, [["F8"]]);
  assert.deepEqual([...world.pressed.keys()], [NEXT.slot]);
  assert.equal(world.isHeld(), false);
});

test("GNOME moves the plugin's key when the user switches between Hold and Tap", async () => {
  const world = setupGnome({ mode: "tap" });
  await world.start();
  await world.addTalk("Control+Alt+N");
  const inTap = [
    ["dictation", "F8"],
    [TALK.slot, "<Control><Alt>n"],
  ];
  assert.deepEqual([...world.pressed], inTap);
  for (let i = 0; i < 2; i++) {
    assert.equal(await world.manager.setActivationMode("push"), true);
    assert.deepEqual([...world.held.keys()], ["F8", "CTRL+ALT+n"]);
    assert.deepEqual([...world.pressed], []);
    assert.equal(world.isHeld(), true);
    assert.equal(await world.manager.setActivationMode("tap"), true);
    assert.deepEqual([...world.held], []);
    assert.deepEqual([...world.pressed], inTap);
    assert.equal(world.isHeld(), false);
  }

  world.ask = (all) => all.length === 1;
  assert.equal(await world.manager.setActivationMode("push"), true);
  assert.deepEqual([...world.held.keys()], ["F8"], "a no to the plugin's key only");
  assert.deepEqual([...world.pressed], [inTap[1]]);
  await world.manager.setActivationMode("tap");

  world.ask = () => false;
  assert.equal(await world.manager.setActivationMode("push"), false);
  assert.deepEqual([...world.pressed].sort(), inTap, "a no to both keeps them as they were");
});

test("GNOME: a change while the switch to Hold or Tap waits for the user", async () => {
  const world = setupGnome({ mode: "tap" });
  await world.start();
  let question = world.question();
  const toHold = world.manager.setActivationMode("push");
  await question.asked;
  const adding = world.addTalk("Control+Alt+N");
  question.answer(true);
  assert.deepEqual([await toHold, (await adding).success], [true, true]);
  assert.deepEqual([...world.held.keys()], ["F8", "CTRL+ALT+n"], "the new key holds too");

  const toTap = () => world.manager.setActivationMode("tap");
  const turnOff = () => world.manager.unregisterSlot(TALK.slot);
  for (const steps of [
    [toTap, turnOff],
    [turnOff, toTap],
  ]) {
    await world.manager.setActivationMode("push");
    question = world.question();
    const changing = world.addTalk("Control+Alt+M");
    await question.asked;
    const done = [];
    for (const step of steps) {
      done.push(step());
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    question.answer(true);
    await Promise.all([changing, ...done]);
    await world.settled();
    assert.deepEqual([...world.held], [], "Hold does not come back");
    assert.deepEqual([...world.pressed], [["dictation", "F8"]]);
  }
});

test("a no to the plugin's key in GNOME keeps Hold for the normal key", async () => {
  const world = setupGnome({ ask: (all) => all.length === 1 });
  await world.start();
  assert.equal((await world.addTalk("Control+Alt+N")).success, true);
  assert.deepEqual([...world.held.keys()], ["F8"]);
  assert.deepEqual([...world.pressed], [[TALK.slot, "<Control><Alt>n"]], "press to start");
  assert.equal(world.isHeld(), false, "Settings says so");

  // Leaving a hotkey field registers everything again.
  const calls = world.calls.length;
  await world.start();
  await world.manager.registerSlot(TALK.slot, ["Control+Alt+N"], () => {});
  assert.deepEqual(world.calls.slice(calls), [["F8"]], "it does not ask again");

  world.ask = () => true;
  await world.addTalk("Control+Alt+M");
  assert.deepEqual([...world.held.keys()], ["F8", "CTRL+ALT+m"], "a new key asks");
});

test("GNOME gets one call at a time while it waits for the user", async () => {
  const world = setupGnome();
  await world.start();
  const question = world.question();
  const adding = world.addTalk("Control+Alt+N");
  await question.asked;
  const start = world.start();
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(world.calls.length, 2);
  question.answer(true);
  await Promise.all([adding, start]);
  assert.deepEqual([...world.held.keys()], ["F8", "CTRL+ALT+n"]);
});

for (const answer of [true, false]) {
  const name = `a key that changed while GNOME asked about it, answer ${answer}`;
  test(name, async () => {
    const world = setupGnome();
    await world.start();
    let question = world.question();
    const adding = world.addTalk("Control+Alt+N");
    await question.asked;
    world.manager.unregisterSlot(TALK.slot); // Turn off.
    question.answer(answer);
    await adding;
    await world.settled();
    assert.deepEqual([...world.held.keys()], ["F8"]);
    assert.deepEqual([...world.pressed], [], "GNOME lets go of it");

    question = world.question();
    const first = world.addTalk("Control+Alt+N");
    await question.asked;
    const second = world.addTalk("Control+Alt+M");
    question.answer(answer);
    await Promise.all([first, second]);
    assert.deepEqual([...world.held.keys()], ["F8", "CTRL+ALT+m"], "only the new key");
    assert.deepEqual([...world.pressed], []);
  });
}

test("a no to the key of a second plugin in GNOME keeps Hold for the first one", async () => {
  const world = setupGnome({ ask: (all) => !all.some(({ trigger }) => trigger === "CTRL+ALT+m") });
  const other = { ...TALK, slot: "plugin:other:talk" };
  const addOther = async (key) => {
    await world.manager.gnomeManager.unregisterPushToTalk(); // The open hotkey field does this.
    await world.manager.registerSlot(other.slot, key, () => {}, { atomic: true, plugin: other });
  };
  await world.start();
  await world.addTalk("Control+Alt+N");
  await addOther("Control+Alt+M");
  assert.deepEqual([...world.held.keys()], ["F8", "CTRL+ALT+n"]);
  assert.deepEqual([...world.pressed], [[other.slot, "<Control><Alt>m"]]);

  // The same for a new key of a plugin whose old key holds.
  await addOther("Control+Alt+J");
  assert.deepEqual([...world.held.keys()], ["F8", "CTRL+ALT+n", "CTRL+ALT+j"]);
  await world.addTalk("Control+Alt+M");
  assert.deepEqual([...world.held.keys()], ["F8", "CTRL+ALT+j"]);
  assert.deepEqual([...world.pressed], [[TALK.slot, "<Control><Alt>m"]]);
});

test("the key listener hears that GNOME holds the plugin's key", async () => {
  const world = setupGnome();
  await world.start();
  const seen = [];
  world.manager.on("plugin-hotkeys-changed", () => seen.push(world.isHeld()));
  await world.addTalk("Control+Alt+N");
  assert.deepEqual(seen, [true]);
});

test("Hyprland binds the release of a plugin's key in Hold only", async () => {
  setLinux();
  const { manager, add } = setup("F8");
  const keys = [];
  manager.useHyprland = true;
  manager.currentHotkey = "F8";
  manager.hyprlandManager = {
    bindingPtt: {},
    updateKeybinding: async () => true,
    registerSlotKeybinding: async (key, slot, _callback, push) => {
      manager.hyprlandManager.bindingPtt[slot] = push;
      return !!keys.push([key, slot, push]);
    },
  };
  const isHeld = () => manager.isPluginKeyHeldByDesktop(TALK.slot);
  await add(TALK, "Alt+N");
  await add(NEXT, "Alt+M");
  assert.equal(isHeld(), false);
  for (const [mode, push] of [
    ["push", true],
    ["tap", false],
  ]) {
    keys.length = 0;
    assert.equal(await manager.setActivationMode(mode), true);
    assert.deepEqual(keys, [
      ["Alt+N", TALK.slot, push],
      ["Alt+M", NEXT.slot, false],
    ]);
    assert.equal(isHeld(), push);
  }
  await manager.setActivationMode("push");
  keys.length = 0;
  await add(TALK, "Alt+B");
  await add(TALK, "Control+Alt");
  assert.deepEqual(keys, [
    ["Alt+B", TALK.slot, true],
    ["Control+Alt", TALK.slot, false],
  ]);
  assert.equal(isHeld(), false);
});

test("KDE reports the release of every plugin key but one with only modifiers", async () => {
  const { manager, add } = setup("F8");
  manager.useKDE = true;
  manager.kdeManager = {
    registerKeybinding: async () => true,
    unregisterKeybinding: async () => {},
  };
  await add(NEXT, "Alt+M");
  assert.equal(manager.isPluginKeyHeldByDesktop(NEXT.slot), false);
  for (const [key, isHeld] of [
    ["Alt+N", true],
    ["Control+Alt", false],
  ]) {
    await add(TALK, key);
    assert.equal(manager.isPluginKeyHeldByDesktop(TALK.slot), isHeld, key);
  }
  assert.equal(manager.isPluginKeyHeldByDesktop("plugin:other:talk"), false);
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
