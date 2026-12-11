const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

test("main reads Hold as the default activation mode", (t) => {
  const environmentPath = require.resolve("../../src/helpers/environment");
  const original = require.cache[environmentPath];
  const originalLoad = Module._load;
  delete require.cache[environmentPath];
  Module._load = function load(request, parent, isMain) {
    if (request === "electron") {
      return { app: { getPath: () => "", getAppPath: () => "", isReady: () => false } };
    }
    if (request === "./secretCrypto") return { isAvailable: () => false };
    return originalLoad.call(this, request, parent, isMain);
  };
  let EnvironmentManager;
  try {
    EnvironmentManager = require(environmentPath);
  } finally {
    Module._load = originalLoad;
    t.after(() => {
      if (original) require.cache[environmentPath] = original;
      else delete require.cache[environmentPath];
    });
  }

  const modeFor = (saved) =>
    EnvironmentManager.prototype.getActivationMode.call({ _getKey: () => saved });
  assert.equal(modeFor(""), "push", "nothing saved: Hold");
  assert.equal(modeFor("tap"), "tap");
  assert.equal(modeFor("push"), "push");
});
