const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { deferred } = require("./harness/deferred");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();
const probes = [];
let mistralKey = "";
let dictating = false;
let probeAnswer = async () => ({ success: true });
const userData = fs.mkdtempSync(path.join(os.tmpdir(), "provider-connection-ipc-"));

const electronStub = {
  app: {
    getPath: () => userData,
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, handler) => handlers.set(channel, handler),
    on: () => {},
    removeHandler: () => {},
  },
  net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }

    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

function anything() {
  return new Proxy(function () {}, {
    get: (_target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath) {
    if (request === "./connectionCheckCache" || request === "./paidKeyCheck") {
      return originalLoad.call(this, request, parent, isMain);
    }
    if (request === "./providerConnectionTest") {
      return {
        testProviderConnection: (config, _fetch, runPaidCheck) => {
          probes.push(config);
          return probeAnswer(config, runPaidCheck);
        },
      };
    }
    if (request.startsWith("./") || request.startsWith("../")) return anything();
  }
  return originalLoad.call(this, request, parent, isMain);
};

test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  const managers = {
    environmentManager: { getMistralKey: () => mistralKey },
    windowManager: { isDictationActive: () => dictating },
  };
  Ctor.prototype.setupHandlers.call(
    new Proxy(managers, {
      get: (value, property) => (property in value ? value[property] : anything()),
    })
  );
  assert.ok(handlers.get("test-provider-connection"));
});

test.after(() => {
  Module._load = originalLoad;
  fs.rmSync(userData, { recursive: true, force: true });
});

const check = (config) => handlers.get("test-provider-connection")({}, config);

test("panels asking the same check share one request, and Connected is reused", async () => {
  const answer = deferred();
  probeAnswer = () => answer.promise;
  const config = { scope: "reasoning", provider: "openai", apiKey: "sk-shared", model: "m" };
  const before = probes.length;
  const pending = [check(config), check({ ...config })];
  answer.resolve({ success: true });
  assert.deepEqual(await Promise.all(pending), [{ success: true }, { success: true }]);
  assert.deepEqual(await check(config), { success: true });
  assert.equal(probes.length - before, 1);
});

test("a failure from the handler is never remembered", async () => {
  probeAnswer = async () => ({ success: false, errorCode: "credentialsRejected", status: 401 });
  const config = { scope: "reasoning", provider: "openai", apiKey: "sk-rejected" };
  const before = probes.length;
  await check(config);
  await check(config);
  assert.equal(probes.length - before, 2);
});

test("Tinfoil's paid key check runs once per key, across checks the cache keeps apart", async () => {
  let paid = 0;
  probeAnswer = (_config, runPaidCheck) =>
    runPaidCheck("tf-key", async () => {
      paid += 1;
      return { success: true };
    });
  for (const model of ["llama3-3-70b", "gpt-oss-120b"]) {
    const config = { scope: "reasoning", provider: "tinfoil", apiKey: "tf-key", model };
    assert.deepEqual(await check(config), { success: true });
  }
  assert.equal(paid, 1);
  const stored = fs.readFileSync(path.join(userData, "paid-key-checks.json"), "utf8");
  assert.doesNotMatch(stored, /tf-key/);
});

test("the setup window learns what Mistral said about the saved key, and only about that key", async () => {
  const checkKey = async (key, answer) => {
    probeAnswer = async () => answer;
    await check({ scope: "transcription", provider: "mistral", apiKey: key, model: "m" });
  };
  const state = async () => (await handlers.get("get-setup-state")({})).mistralKey;
  assert.equal(await state(), "none");
  mistralKey = "key-1";
  assert.equal(await state(), "unchecked", "a saved key is not a rejected key");
  await checkKey("key-1", { success: false, errorCode: "credentialsRejected" });
  assert.equal(await state(), "rejected");
  await checkKey("key-1", { success: false, errorCode: "network", unverified: true });
  assert.equal(await state(), "rejected", "no internet is not an answer");
  mistralKey = "key-2";
  assert.equal(await state(), "unchecked", "a new key starts over");
  await checkKey("key-2", { success: true });
  assert.equal(await state(), "accepted");
  await checkKey("key-2", { success: false, errorCode: "providerStatus", unverified: true });
  assert.equal(await state(), "accepted");
  await checkKey("key-1", { success: false, errorCode: "credentialsRejected" });
  assert.equal(await state(), "accepted", "a late answer for the old key changes nothing");
  dictating = true;
  assert.equal((await handlers.get("get-setup-state")({})).dictating, true);
});
