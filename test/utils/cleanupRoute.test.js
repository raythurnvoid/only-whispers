const test = require("node:test");
const assert = require("node:assert/strict");

let route;

test.before(async () => {
  route = await import("../../src/utils/cleanupRoute.ts");
});

const wordsText = (count) => Array.from({ length: count }, (_, i) => `w${i}`).join(" ");

test("the cleanup mode follows the runner and the ChatGPT sign-in", async (t) => {
  const original = globalThis.window;
  t.after(() => {
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  });
  const cases = [
    // [voiceAgent, runner ready, signed in, mode]
    [true, true, true, "none"],
    [false, false, true, "luna-only"],
    [false, false, false, "none"],
    [false, true, true, "local-and-luna"],
    [false, true, false, "local-only"],
  ];
  for (const [voiceAgent, ready, signedIn, mode] of cases) {
    globalThis.window = {
      electronAPI: {
        localCleanupReady: async () => ready,
        chatgptStatus: async () => ({ signedIn }),
      },
    };
    assert.equal(
      await route.resolveCleanupMode(voiceAgent),
      mode,
      JSON.stringify({ voiceAgent, ready, signedIn })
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
  assert.equal(await route.resolveCleanupMode(), "luna-only");
  globalThis.window = {
    electronAPI: {
      localCleanupReady: async () => true,
      chatgptStatus: async () => {
        throw new Error("no handler");
      },
    },
  };
  assert.equal(await route.resolveCleanupMode(), "local-only");
  globalThis.window.electronAPI.localCleanupReady = async () => false;
  assert.equal(await route.resolveCleanupMode(), "none");
});

test("local cleanup takes up to 100 words; Luna takes 101 and more", () => {
  assert.equal(route.cleanupRouteFor("local-and-luna", wordsText(100)), "local");
  assert.equal(route.cleanupRouteFor("local-and-luna", wordsText(101)), "luna");
  assert.equal(route.cleanupRouteFor("local-only", wordsText(200)), "local");
  assert.equal(route.cleanupRouteFor("luna-only", wordsText(3)), "luna");
  assert.equal(route.cleanupRouteFor("none", wordsText(10)), null);
  assert.equal(route.cleanupRouteFor(null, wordsText(10)), null);
});

test("only Cyrillic or Greek letters change the signed-in route", () => {
  for (const word of ["δοκιμή", "тест"]) {
    const mixed = `please check the word ${word} today`;
    assert.equal(route.cleanupRouteFor("local-and-luna", mixed), "luna");
    assert.equal(route.cleanupRouteFor("local-only", mixed), "local");
    assert.equal(route.cleanupRouteFor("none", mixed), null);
  }
  for (const word of ["Größe", "中文", "҂"]) {
    assert.equal(route.cleanupRouteFor("local-and-luna", word), "local");
    assert.equal(route.shouldSkipDictationCleanup("gpt-6-luna", word, "local-and-luna"), true);
  }
});
