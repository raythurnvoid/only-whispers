const assert = require("node:assert/strict");
const test = require("node:test");
const { createHotkeyRepeatGate } = require("../../src/helpers/hotkeyRepeatGate");

function gateAt(times) {
  let index = 0;
  return createHotkeyRepeatGate(() => times[index++]);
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

// Measured with KDE on X11: 661 ms, then every 40 ms, and up to 699 ms on a busy PC.
test("on KDE the first autorepeat is not a second press", () => {
  const isPress = gateAt([0, 699, 739, 1400]);
  assert.deepEqual(
    [isPress(true), isPress(true), isPress(true), isPress(true)],
    [true, false, false, true]
  );
});

test("on KDE a press 700 ms after the last one looks like a repeat, but only once", () => {
  const isPress = gateAt([0, 700, 1400]);
  assert.deepEqual([isPress(true), isPress(true), isPress(true)], [true, false, true]);
});

test("a jump of the computer's clock does not make a repeat a press", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const isPress = createHotkeyRepeatGate();
  assert.equal(isPress(), true);
  t.mock.timers.tick(5000);
  assert.equal(isPress(), false);
});

test("a deliberate second press after the window counts", () => {
  const isPress = gateAt([0, 700, 1300]);
  assert.deepEqual([isPress(), isPress(), isPress()], [true, true, true]);
});

test("a quick second tap inside the window is treated as a repeat", () => {
  const isPress = gateAt([0, 300]);
  assert.deepEqual([isPress(), isPress()], [true, false]);
});
