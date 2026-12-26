const assert = require("node:assert/strict");
const test = require("node:test");
const {
  createHotkeyRepeatGate,
  HOTKEY_REPEAT_WINDOW_MS,
} = require("../../src/helpers/hotkeyRepeatGate");

// The file as another system loads it.
function loadGate(platform, session) {
  const file = require.resolve("../../src/helpers/hotkeyRepeatGate");
  const loaded = require.cache[file];
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  const { XDG_SESSION_TYPE } = process.env;
  Object.defineProperty(process, "platform", { ...original, value: platform });
  process.env.XDG_SESSION_TYPE = session;
  delete require.cache[file];
  try {
    return require(file);
  } finally {
    Object.defineProperty(process, "platform", original);
    if (XDG_SESSION_TYPE === undefined) delete process.env.XDG_SESSION_TYPE;
    else process.env.XDG_SESSION_TYPE = XDG_SESSION_TYPE;
    require.cache[file] = loaded;
  }
}

function gateAt(times) {
  let index = 0;
  return createHotkeyRepeatGate(HOTKEY_REPEAT_WINDOW_MS, () => times[index++]);
}

test("a held key is one press: autorepeats renew the window instead of leaking through", () => {
  // macOS default: first repeat 375ms after the press, then every 90ms.
  const times = [0, 375, 465, 555, 645, 735, 825, 915, 1005];
  const isPress = gateAt(times);
  assert.deepEqual(
    times.map(() => isPress()),
    [true, false, false, false, false, false, false, false, false]
  );
});

// Measured with KDE's key daemon on X11: 661 ms, then every 40 ms. A busy PC adds to it.
test("on X11 the first autorepeat of a key that starts and stops is not a second press", () => {
  const { TOGGLE_REPEAT_WINDOW_MS } = loadGate("linux", "x11");
  const times = [0, 661, 701, 1600, 2700];
  const isPress = createHotkeyRepeatGate(TOGGLE_REPEAT_WINDOW_MS, () => times.shift());
  assert.deepEqual(
    [isPress(), isPress(), isPress(), isPress(), isPress()],
    [true, false, false, false, true]
  );
  for (const [platform, session] of [
    ["linux", "wayland"],
    ["darwin", ""],
    ["win32", ""],
  ]) {
    assert.equal(loadGate(platform, session).TOGGLE_REPEAT_WINDOW_MS, 600, platform);
  }
});

test("a deliberate second press after the window counts", () => {
  const isPress = gateAt([0, 700, 1300]);
  assert.deepEqual([isPress(), isPress(), isPress()], [true, true, true]);
});

test("a quick second tap inside the window is treated as a repeat", () => {
  const isPress = gateAt([0, 300]);
  assert.deepEqual([isPress(), isPress()], [true, false]);
});
