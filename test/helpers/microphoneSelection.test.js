const test = require("node:test");
const assert = require("node:assert/strict");

const mic = (deviceId, label) => ({ kind: "audioinput", deviceId, label });

test("system mode maps the native default name to an exact Chromium input", async () => {
  const { resolveMicrophoneSelection } = await import("../../src/helpers/microphoneSelection.js");
  const expected = mic("macbook", "MacBook Pro Microphone (Built-in)");
  const result = resolveMicrophoneSelection(
    [mic("default", "Default - MacBook Pro Microphone (Built-in)"), expected],
    { microphoneSelectionMode: "system" },
    { name: "MacBook Pro Microphone" }
  );

  assert.equal(result.device, expected);
  assert.equal(result.status, "native-exact");
});

test("system mode uses Chromium's explicit default device when native mapping is unavailable", async () => {
  const { isCacheableMicrophoneResolution, resolveMicrophoneSelection } =
    await import("../../src/helpers/microphoneSelection.js");
  const expected = mic("default", "Default - Microphone Array");
  const result = resolveMicrophoneSelection([expected, mic("continuity", "Joshua P Microphone")], {
    microphoneSelectionMode: "system",
  });

  assert.equal(result.device, expected);
  assert.equal(result.status, "chromium-default");
  assert.equal(isCacheableMicrophoneResolution(result), false);
});

test("the renderer does not pin the last system default between presses", async () => {
  const { isCacheableMicrophoneResolution, resolveMicrophoneSelection } =
    await import("../../src/helpers/microphoneSelection.js");
  const result = resolveMicrophoneSelection(
    [mic("default", "Default - USB Microphone"), mic("usb", "USB Microphone")],
    { microphoneSelectionMode: "system" },
    { name: "USB Microphone" }
  );

  assert.equal(isCacheableMicrophoneResolution(result), false, "refresh can change the next press");
});

test("system mode never guesses the first physical microphone", async () => {
  const { resolveMicrophoneSelection } = await import("../../src/helpers/microphoneSelection.js");
  const result = resolveMicrophoneSelection(
    [mic("continuity", "Joshua P Microphone"), mic("usb", "USB Microphone")],
    { microphoneSelectionMode: "system" },
    { name: "Missing System Microphone" }
  );

  assert.equal(result.device, null);
  assert.equal(result.status, "native-unmatched");
});

test("legacy microphone preferences retain their behavior", async () => {
  const { getMicrophoneSelectionMode } = await import("../../src/helpers/microphoneSelection.js");

  assert.equal(getMicrophoneSelectionMode({ preferBuiltInMic: true }), "built-in");
  assert.equal(
    getMicrophoneSelectionMode({ preferBuiltInMic: false, selectedMicDeviceId: "usb" }),
    "specific"
  );
  assert.equal(getMicrophoneSelectionMode({ preferBuiltInMic: false }), "system");
});

test("system mode ignores Chromium's Windows 'communications' alias when matching the native default", async () => {
  const { isCacheableMicrophoneResolution, resolveMicrophoneSelection } =
    await import("../../src/helpers/microphoneSelection.js");
  const expected = mic("9f2c1e5a7b3d", "Microphone (Realtek(R) Audio)");
  const result = resolveMicrophoneSelection(
    [
      mic("default", "Default - Microphone (Realtek(R) Audio)"),
      mic("communications", "Communications - Microphone (Realtek(R) Audio)"),
      expected,
    ],
    { microphoneSelectionMode: "system" },
    { name: "Microphone (Realtek(R) Audio)" }
  );

  assert.equal(result.device, expected);
  assert.equal(result.status, "native-exact");
  assert.equal(isCacheableMicrophoneResolution(result), false);
});

test("system mode ignores the alias when the native name is only contained in the Chromium label", async () => {
  const { isCacheableMicrophoneResolution, resolveMicrophoneSelection } =
    await import("../../src/helpers/microphoneSelection.js");
  const expected = mic("9f2c1e5a7b3d", "Microphone (Realtek(R) Audio)");
  const result = resolveMicrophoneSelection(
    [
      mic("default", "Default - Microphone (Realtek(R) Audio)"),
      mic("communications", "Communications - Microphone (Realtek(R) Audio)"),
      expected,
    ],
    { microphoneSelectionMode: "system" },
    { name: "Realtek(R) Audio" }
  );

  assert.equal(result.device, expected);
  assert.equal(result.status, "native-compatible");
  assert.equal(isCacheableMicrophoneResolution(result), false);
});

test("built-in mode pins the physical built-in device, not Chromium's Windows aliases", async () => {
  const { resolveMicrophoneSelection } = await import("../../src/helpers/microphoneSelection.js");
  const expected = mic("9f2c1e5a7b3d", "Microphone Array (Realtek(R) Audio)");
  const result = resolveMicrophoneSelection(
    [
      mic("default", "Default - Microphone Array (Realtek(R) Audio)"),
      mic("communications", "Communications - Microphone Array (Realtek(R) Audio)"),
      expected,
      mic("7a1b", "Jabra Evolve2 65"),
    ],
    { microphoneSelectionMode: "built-in" }
  );

  assert.equal(result.device, expected);
  assert.equal(result.status, "built-in");
});

test("a cold press uses Chromium, then follows a changed default after refresh", async () => {
  const { resolvePreferredMicrophone } = await import("../../src/helpers/microphoneSelection.js");
  const { createSystemDefaultMicrophoneResolver } = require("../../src/helpers/systemDefaultMicrophone");
  const browser = mic("default", "Default - Desk");
  const desk = mic("desk", "Desk");
  const headset = mic("headset", "Headset");
  let answer = Promise.withResolvers();
  const resolve = createSystemDefaultMicrophoneResolver({
    platform: "win32",
    run: () => answer.promise,
  });
  const press = () =>
    resolvePreferredMicrophone({
      settings: { microphoneSelectionMode: "system" },
      mediaDevices: { enumerateDevices: async () => [browser, desk, headset] },
      getSystemDefault: resolve,
    });
  const pending = Symbol("pending");
  const first = await Promise.race([press(), new Promise((done) => setImmediate(done, pending))]);
  assert.notEqual(first, pending, "a stalled lookup must not delay a press");
  assert.equal(first.device, browser, "cold start uses Chromium");
  answer.resolve(JSON.stringify({ name: "Desk" }));
  await resolve();
  assert.equal((await press()).device, desk, "warm press uses the resolved device");

  answer = Promise.withResolvers();
  const refresh = resolve({ refresh: true });
  const during = await Promise.race([press(), new Promise((done) => setImmediate(done, pending))]);
  assert.equal(during.device, desk, "use the old default during refresh");
  answer.resolve(JSON.stringify({ name: "Headset" }));
  await refresh;
  assert.equal((await press()).device, headset, "the next press uses the new default");
});

test("pinned microphones skip native lookup and stay cacheable", async () => {
  const { resolvePreferredMicrophone, isCacheableMicrophoneResolution } =
    await import("../../src/helpers/microphoneSelection.js");
  const pinned = mic("pinned", "USB microphone");
  let lookups = 0;
  const result = await resolvePreferredMicrophone({
    settings: { microphoneSelectionMode: "specific", selectedMicDeviceId: "pinned" },
    mediaDevices: { enumerateDevices: async () => [mic("default", "Default"), pinned] },
    getSystemDefault: () => lookups++,
  });
  assert.equal(result.device, pinned);
  assert.equal(lookups, 0);
  assert.equal(isCacheableMicrophoneResolution(result), true, "keep the chosen mic pinned");
});

test("retry after unplug skips the stale device even if it is still listed", async () => {
  const { resolvePreferredMicrophone } = await import("../../src/helpers/microphoneSelection.js");
  const browser = mic("default", "Default - Headset");
  const result = await resolvePreferredMicrophone({
    settings: { microphoneSelectionMode: "specific", selectedMicDeviceId: "desk" },
    forceSystemDefault: true,
    refreshSystemDefault: true,
    mediaDevices: { enumerateDevices: async () => [browser, mic("desk", "Desk")] },
    getSystemDefault: async () => ({ name: "Desk" }),
  });
  assert.equal(result.device, browser, "do not reopen the failed endpoint");
});
