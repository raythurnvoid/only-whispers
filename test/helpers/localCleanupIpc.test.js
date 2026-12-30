const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Module = require("node:module");

const handlers = new Map();
const ipcPath = require.resolve("../../src/helpers/ipcHandlers");
const model = {};
const electron = {
  app: { getPath: () => "/tmp", getVersion: () => "test", on() {} },
  ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
};
const load = Module._load;
let IPCHandlers;
test.before(() => {
  Module._load = function (name, parent, main) {
    if (name === "electron") return electron;
    if (name === "./localModel" && parent.filename === ipcPath) return model;
    return load.call(this, name, parent, main);
  };
  IPCHandlers = require(ipcPath);
});
test.after(() => {
  Module._load = load;
});

const frame = (sender, senderFrame = sender.mainFrame) => ({ sender, senderFrame });

function setup(t) {
  const pill = Object.assign(new EventEmitter(), { mainFrame: {} });
  const panel = Object.assign(new EventEmitter(), { mainFrame: {} });
  const other = Object.assign(new EventEmitter(), { mainFrame: {} });
  for (const name of ["getLocalCleanupStatus", "downloadLocalCleanup", "removeLocalCleanup"]) {
    model[name] = t.mock.fn(async () => ({ state: "ready" }));
  }
  model.isLocalCleanupReady = t.mock.fn(() => true);
  model.warmLocalCleanup = t.mock.fn();
  model.localCleanupModel = () => "qwen";
  model.localCleanupNgram = () => false;
  model.cleanLocally = t.mock.fn(async () => "Cleaned.");
  IPCHandlers.prototype.setupHandlers.call({
    windowManager: {
      mainWindow: { webContents: pill },
      controlPanelWindow: { webContents: panel },
    },
  });
  const call = (name, event, ...args) => handlers.get(name)(event, ...args);
  return { pill, panel, other, call };
}

test("only the dictation window can use live guesses for its Luna final", async (t) => {
  const { pill, panel, call } = setup(t);
  const socket = require("../../src/helpers/chatgptResponsesSocket");
  const respond = t.mock.method(socket, "createResponse", async () => ({ text: "Cleaned." }));
  for (const sender of [pill, panel]) {
    await call("chatgpt-socket-response", frame(sender), {}, 1000);
  }
  assert.deepEqual(
    respond.mock.calls.map((c) => c.arguments[2]),
    [false, true]
  );
});

test("the cleanup socket receives both limits and returns timeout timings", async (t) => {
  const { pill, call } = setup(t);
  const socket = require("../../src/helpers/chatgptResponsesSocket");
  const respond = t.mock.method(socket, "createResponse", async () => {
    throw Object.assign(new Error("timeout"), { socketTiming: { firstEventMs: 200 } });
  });
  const id = crypto.randomUUID();
  const result = await call("chatgpt-socket-response", frame(pill), {}, 30000, 6000, id);
  assert.deepEqual(respond.mock.calls[0].arguments, [{}, 30000, false, 6000, id]);
  assert.deepEqual(result, { success: false, error: "timeout", firstEventMs: 200 });
});

test("only the Settings page downloads or removes local cleanup", async (t) => {
  const { pill, panel, other, call } = setup(t);
  for (const event of [frame(pill), frame(other), frame(panel, {})]) {
    assert.equal(await call("get-local-cleanup-status", event), null);
    assert.equal(await call("download-local-cleanup", event), null);
    assert.equal(await call("remove-local-cleanup", event), null);
  }
  for (const name of ["getLocalCleanupStatus", "downloadLocalCleanup", "removeLocalCleanup"]) {
    assert.equal(model[name].mock.callCount(), 0, name);
  }

  assert.deepEqual(await call("get-local-cleanup-status", frame(panel)), { state: "ready" });
  await call("download-local-cleanup", frame(panel));
  await call("remove-local-cleanup", frame(panel));
  assert.equal(model.downloadLocalCleanup.mock.callCount(), 1);
  assert.equal(model.removeLocalCleanup.mock.callCount(), 1);
});

test("Remove after OpenAI ended the login counts as a sign-out", async (t) => {
  const { panel, call } = setup(t);
  const auth = require("../../src/helpers/chatgptAuth");
  let expired = false;
  t.mock.method(auth, "status", async () => ({ signedIn: false, expired }));
  const signOut = t.mock.method(auth, "signOut", async () => {});
  await call("remove-local-cleanup", frame(panel));
  assert.equal(signOut.mock.callCount(), 0);
  expired = true;
  await call("remove-local-cleanup", frame(panel));
  assert.equal(signOut.mock.callCount(), 1, "the setup window must not ask for a new sign-in");
  assert.equal(model.removeLocalCleanup.mock.callCount(), 2);
});

test("only the pill and the control panel main frames clean up locally", async (t) => {
  const { pill, panel, other, call } = setup(t);
  for (const event of [frame(other), frame(pill, {}), frame(panel, {})]) {
    assert.equal(await call("local-cleanup-ready", event), false);
    await call("local-cleanup-warmup", event, "prompt");
    assert.deepEqual(await call("local-cleanup-request", event, "prompt", "text"), {
      success: false,
      error: "Local cleanup request refused.",
    });
  }
  assert.equal(model.isLocalCleanupReady.mock.callCount(), 0);
  assert.equal(model.warmLocalCleanup.mock.callCount(), 0);
  assert.equal(model.cleanLocally.mock.callCount(), 0);

  for (const event of [frame(pill), frame(panel)]) {
    assert.equal(await call("local-cleanup-ready", event), true);
    assert.deepEqual(await call("local-cleanup-request", event, "prompt", "text"), {
      success: true,
      ready: true,
      model: "qwen",
      ngram: false,
      text: "Cleaned.",
    });
  }
  const examples = [{ role: "user", content: "an example" }];
  await call("local-cleanup-warmup", frame(pill), "prompt", examples);
  await call("local-cleanup-warmup", frame(pill), "x".repeat(65537), []);
  await call("local-cleanup-warmup", frame(pill), 42, []);
  await call("local-cleanup-warmup", frame(pill), "prompt", [{ role: "system", content: "x" }]);
  assert.deepEqual(
    model.warmLocalCleanup.mock.calls.map((c) => c.arguments),
    [["prompt", examples], [null], [null], [null]],
    "a bad prompt only starts the runner"
  );
});

test("the X on the pill ends only the request of its own dictation", async (t) => {
  const { pill, panel, call } = setup(t);
  const text = Promise.withResolvers();
  model.cleanLocally = t.mock.fn(() => text.promise);
  const work = [frame(pill), frame(panel)].map((event) =>
    call("local-cleanup-request", event, "prompt", "text")
  );
  const [dictation, retry] = model.cleanLocally.mock.calls.map((c) => c.arguments[2].cancel);
  await call("cancel-local-cleanup", frame(panel));
  assert.equal(dictation.aborted, false, "only the pill has the X");
  await call("cancel-local-cleanup", frame(pill));
  assert.equal(dictation.aborted, true, "Qwen stops its work");
  assert.equal(retry, undefined, "a Retry goes on");
  text.resolve("Cleaned.");
  await Promise.all(work);
});

test("a bad or failed local request returns an error, never throws", async (t) => {
  const { pill, call } = setup(t);
  for (const args of [
    [42, "text"],
    ["prompt", null],
    ["x".repeat(65536), "y"],
  ]) {
    assert.equal((await call("local-cleanup-request", frame(pill), ...args)).success, false);
  }
  assert.equal(model.cleanLocally.mock.callCount(), 0);
  for (const [error, timedOut] of [
    [new Error("Local cleanup is not ready."), false],
    [new DOMException("The operation was aborted due to timeout", "TimeoutError"), true],
  ]) {
    model.cleanLocally = t.mock.fn(async () => {
      throw error;
    });
    assert.deepEqual(await call("local-cleanup-request", frame(pill), "prompt", "text"), {
      success: false,
      ready: true,
      model: "qwen",
      ngram: false,
      timedOut,
      error: error.message,
    });
  }
});
