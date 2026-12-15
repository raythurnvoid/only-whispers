const test = require("node:test");
const assert = require("node:assert/strict");

let route;

test.before(async () => {
  route = await import("../../src/utils/cleanupRoute.ts");
});

const wordsText = (count) => Array.from({ length: count }, (_, i) => `w${i}`).join(" ");

test("the cleanup mode follows the settings, the runner and the ChatGPT sign-in", async (t) => {
  const original = globalThis.window;
  t.after(() => {
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  });
  const cases = [
    // [useCleanupModel, localCleanupOnly, voiceAgent, runner ready, signed in, mode]
    [false, false, false, true, true, "none"],
    [true, false, true, true, true, "none"],
    [true, true, false, true, true, "local-only"],
    [true, true, false, true, false, "local-only"],
    [true, true, false, false, true, "none"],
    [true, false, false, false, true, "luna-only"],
    [true, false, false, false, false, "none"],
    [true, false, false, true, true, "local-and-luna"],
    [true, false, false, true, false, "local-only"],
  ];
  for (const [useCleanupModel, localCleanupOnly, voiceAgent, ready, signedIn, mode] of cases) {
    globalThis.window = {
      electronAPI: {
        localCleanupReady: async () => ready,
        chatgptStatus: async () => ({ signedIn }),
      },
    };
    assert.equal(
      await route.resolveCleanupMode({ useCleanupModel, localCleanupOnly }, voiceAgent),
      mode,
      JSON.stringify({ useCleanupModel, localCleanupOnly, voiceAgent, ready, signedIn })
    );
  }

  // A failing IPC call reads as not ready or not signed in.
  globalThis.window = {
    electronAPI: {
      localCleanupReady: async () => {
        throw new Error("no handler");
      },
      chatgptStatus: async () => ({ signedIn: true }),
    },
  };
  const settings = { useCleanupModel: true, localCleanupOnly: false };
  assert.equal(await route.resolveCleanupMode(settings), "luna-only");
  globalThis.window = {
    electronAPI: {
      localCleanupReady: async () => true,
      chatgptStatus: async () => {
        throw new Error("no handler");
      },
    },
  };
  assert.equal(await route.resolveCleanupMode(settings), "local-only");
  globalThis.window.electronAPI.localCleanupReady = async () => false;
  assert.equal(await route.resolveCleanupMode(settings), "none");
});

test("local cleanup takes up to 49 words; Luna takes 50 and more", () => {
  assert.equal(route.cleanupRouteFor("local-and-luna", wordsText(49)), "local");
  assert.equal(route.cleanupRouteFor("local-and-luna", wordsText(50)), "luna");
  assert.equal(route.cleanupRouteFor("local-only", wordsText(200)), "local");
  assert.equal(route.cleanupRouteFor("luna-only", wordsText(3)), "luna");
  assert.equal(route.cleanupRouteFor("none", wordsText(10)), null);
  assert.equal(route.cleanupRouteFor(null, wordsText(10)), null);
});
