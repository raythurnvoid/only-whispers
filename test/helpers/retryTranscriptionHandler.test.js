const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;

// Captures every ipcMain.handle registration and every net.fetch request so the
// registered handler closures can be invoked directly against a fake `this`.
const handlers = new Map();
const fetches = [];
let fetchResponse = () => ({
  ok: true,
  status: 200,
  json: async () => ({ text: "transcribed" }),
  text: async () => JSON.stringify({ text: "transcribed" }),
});

const electronStub = {
  app: {
    getPath: () => audioDir,
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: () => {},
    removeHandler: () => {},
  },
  net: {
    fetch: async (url, init) => {
      fetches.push({ url: String(url), init });
      return fetchResponse(String(url), init);
    },
  },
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
  session: {
    fromPartition: () => ({
      webRequest: { onBeforeSendHeaders: () => {} },
      fetch: (url, init) => electronStub.net.fetch(url, init),
      closeAllConnections: async () => {},
    }),
  },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

let dictionary = [];
const textUpdates = [];
const statusUpdates = [];
const audioDir = fs.mkdtempSync(path.join(os.tmpdir(), "saved-retry-"));
const stored = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.from("webm")]);
fs.writeFileSync(path.join(audioDir, "7.webm"), stored);

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath) {
    if (request === "./windowBroadcast") {
      return { broadcastToWindows: () => {} };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

// A permissive `this` for setupHandlers: registration only stores closures, so
// any manager not exercised by the retry handler can be an inert stub.
function anything() {
  return new Proxy(function () {}, {
    get: (t, prop) => {
      if (prop === Symbol.toPrimitive || prop === "toString") return () => "";
      if (prop === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

function buildFakeThis() {
  const dbRows = new Map([[7, { id: 7, audio_duration_ms: 1200 }]]);
  const target = {
    sessionId: "test-session",
    _getDictionarySafe: () => dictionary,
    _retries: new Map(),
    _cleanPhoneText: async (text) => ({ text, failed: false }),
    audioStorageManager: {
      // 7 is a stored WebM recording.
      audioDir,
      saveAudio: (id) => (id === 7 ? { success: true, path: "/audio/7.webm" } : { success: false }),
      compressAudio: () => new Promise(() => {}),
    },
    databaseManager: {
      library: {
        desktopRevision: () => "4",
        desktopEntry(id, rev) {
          assert.equal(rev, 3);
          return dbRows.get(id);
        },
        desktopWrite({ id, rev }, { retry }) {
          assert.equal(rev, 3);
          textUpdates.push({ id, text: retry.text });
          statusUpdates.push({ id, status: "completed" });
          return { transcription: { ...dbRows.get(id), ...retry }, revision: "4" };
        },
      },
      updateTranscriptionAudio: () => {},
      getTranscriptionById: (id) => dbRows.get(id),
    },
    environmentManager: {
      getMistralKey: () => "mk-mistral",
    },
  };
  return new Proxy(target, {
    get: (t, prop) => (prop in t ? t[prop] : anything()),
  });
}

let retryHandler;
let fakeThis;
test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  fakeThis = buildFakeThis();
  fakeThis._retrySaved = Ctor.prototype._retrySaved;
  fakeThis._desktopWrite = Ctor.prototype._desktopWrite;
  Ctor.prototype.setupHandlers.call(fakeThis);
  retryHandler = handlers.get("retry-transcription");
  assert.ok(retryHandler, "retry-transcription must be registered");
});

test.after(() => {
  Module._load = originalLoad;
  fs.rmSync(audioDir, { recursive: true, force: true });
});

const invoke = (settings, id = 7) => retryHandler({ sender: {} }, id, { rev: 3, ...settings });

test("retry: sends the stored audio to Mistral with x-api-key and saves the text", async () => {
  fetches.length = 0;
  textUpdates.length = 0;
  statusUpdates.length = 0;
  const result = await invoke({
    cloudTranscriptionModel: "voxtral-small-latest",
    preferredLanguage: "de-DE",
  });
  assert.equal(result.success, true);
  assert.match(fetches[0].url, /api.mistral.ai/);
  assert.equal(fetches[0].init.headers["x-api-key"], "mk-mistral");
  const body = fetches[0].init.body;
  assert.equal(body.get("model"), "voxtral-small-latest");
  assert.equal(body.get("language"), "en", "English whatever the saved language");
  assert.equal(body.get("file").name, "audio.webm");
  assert.deepEqual(textUpdates, [{ id: 7, text: "transcribed" }]);
  assert.deepEqual(statusUpdates, [{ id: 7, status: "completed" }]);
});

test("retry: a stale non-Voxtral model and auto language fall back to Voxtral and English", async () => {
  fetches.length = 0;
  const result = await invoke({ cloudTranscriptionModel: "whisper-1", preferredLanguage: "auto" });
  assert.equal(result.success, true);
  const body = fetches[0].init.body;
  assert.equal(body.get("model"), "voxtral-mini-transcribe-3-0");
  assert.equal(body.get("language"), "en");
});

test("retry: an empty answer from Mistral is no speech", async (t) => {
  const originalFetchResponse = fetchResponse;
  t.after(() => {
    fetchResponse = originalFetchResponse;
  });
  fetchResponse = () => ({ ok: true, status: 200, json: async () => ({ text: "" }) });
  textUpdates.length = 0;
  const result = await invoke({});
  assert.equal(result.success, false);
  assert.equal(result.code, "NO_SPEECH_DETECTED");
  assert.equal(result.messageKey, "notes.upload.noSpeechDetected");
  assert.equal(textUpdates.length, 0);
});

test("retry without a key runs locally without sending audio to Mistral", async (t) => {
  fetches.length = 0;
  t.mock.method(fakeThis.environmentManager, "getMistralKey", () => "");
  const local = require("../../src/helpers/localModel");
  t.mock.method(local, "transcribeLocalAudio", async (audio) => {
    assert.deepEqual(fs.readFileSync(audio), stored);
    return { text: "local words", model: "parakeet-test" };
  });
  const result = await invoke({});
  assert.equal(result.success, true);
  assert.deepEqual(textUpdates.at(-1), { id: 7, text: "local words" });
  assert.equal(fetches.length, 0);
});

test("retry saves the actual CUDA model and revision", async (t) => {
  t.mock.method(fakeThis.environmentManager, "getMistralKey", () => "");
  const saved = t.mock.method(fakeThis.databaseManager.library, "desktopWrite");
  const local = require("../../src/helpers/localModel");
  t.mock.method(local, "transcribeLocalAudio", async () => ({
    text: "test",
    source: "kiita",
    model: "kiita-test",
    modelRevision: "r2",
  }));
  assert.equal((await invoke({})).success, true);
  const [, { retry: row }] = saved.mock.calls[0].arguments;
  assert.equal(row.provider, "kiita");
  assert.equal(row.model, "kiita-test@r2");
});

test("a rate-limited dictation transcribes the same audio locally", async (t) => {
  const original = fetchResponse;
  t.after(() => {
    fetchResponse = original;
  });
  fetchResponse = () => ({ ok: false, status: 429, text: async () => "rate limit" });
  const local = require("../../src/helpers/localModel");
  t.mock.method(local, "canTranscribeLocalAudio", async () => true);
  t.mock.method(local, "transcribeLocalAudio", async (audio) => {
    assert.deepEqual(audio, Buffer.from([7, 1]));
    return { text: "saved dictation", model: "parakeet-test" };
  });
  const updates = [];
  const sender = { isDestroyed: () => false, send: (...event) => updates.push(event) };
  const result = await handlers.get("proxy-mistral-transcription")(
    { sender },
    { requestId: "dictation", audioBuffer: Uint8Array.of(7, 1) }
  );
  assert.deepEqual(updates, [
    ["batch-dictation-provider", "dictation", "mistral"],
    ["batch-dictation-provider", "dictation", "parakeet"],
  ]);
  assert.deepEqual(result, { text: "saved dictation", source: "parakeet", model: "parakeet-test" });
});

test("cancelling a dictation stops its local worker request", async (t) => {
  t.mock.method(fakeThis.environmentManager, "getMistralKey", () => "");
  const started = Promise.withResolvers();
  const done = Promise.withResolvers();
  t.mock.method(
    require("../../src/helpers/localModel"),
    "transcribeLocalAudio",
    (audio, { signal }) => {
      started.resolve(signal);
      return done.promise;
    }
  );
  const event = { sender: { isDestroyed: () => false, send() {} } };
  const result = handlers.get("proxy-mistral-transcription")(event, {
    requestId: "test",
    audioBuffer: Uint8Array.of(7),
  });
  const signal = await started.promise;
  const cancel = handlers.get("cancel-batch-dictation");
  await cancel({ sender: {} }, "test");
  assert.equal(signal.aborted, false);
  await cancel(event, "test");
  assert.equal(signal.aborted, true);
  done.reject(signal.reason);
  assert.ok((await result).error);
});

test("proxy-mistral-transcription resolves to a structured error when the local model is missing", async (t) => {
  const original = fetchResponse;
  t.after(() => {
    fetchResponse = original;
  });
  let keyWorks = true;
  t.mock.method(globalThis, "fetch", async () =>
    keyWorks ? Response.json({ data: [] }) : new Response("", { status: 401 })
  );
  const config = { scope: "transcription", provider: "mistral", apiKey: "mk-mistral" };
  const checkKey = () => handlers.get("test-provider-connection")({}, config);
  assert.equal((await checkKey()).success, true);
  keyWorks = false;
  fetchResponse = () => ({ ok: false, status: 401, text: async () => "unauthorized" });
  const fn = handlers.get("proxy-mistral-transcription");
  const result = await fn({}, { audioBuffer: new ArrayBuffer(4) });
  assert.equal(result.code, "PROVIDER_AUTH_FAILED");

  const keyState = async () => (await handlers.get("get-setup-state")({})).mistralKey;
  assert.equal(await keyState(), "rejected", "the setup window opens");
  await checkKey();
  assert.equal(await keyState(), "rejected", "not the older Connected from the cache");
  fetchResponse = () => ({ ok: false, status: 429, headers: new Headers(), text: async () => "" });
  await fn({}, { audioBuffer: new ArrayBuffer(4) });
  assert.equal(await keyState(), "rejected", "a rate limit is not an answer about the key");
  fetchResponse = original;
  await fn({}, { audioBuffer: new ArrayBuffer(4) });
  assert.equal(await keyState(), "accepted");
});

const uploadTempFile = path.join(os.tmpdir(), "only-whispers-upload-handler-test.webm");

const invokeUpload = (payload) => {
  const uploadHandler = handlers.get("transcribe-audio-file-byok");
  assert.ok(uploadHandler, "transcribe-audio-file-byok must be registered");
  fs.writeFileSync(uploadTempFile, Buffer.from([1, 2, 3, 4]));
  return uploadHandler({ sender: {} }, { filePath: uploadTempFile, ...payload });
};

// Uploads are English only, like dictation.
test("upload: mistral sends x-api-key with a Voxtral model and English", async () => {
  fetches.length = 0;
  const result = await invokeUpload({ model: "gpt-4o-mini-transcribe" });
  assert.equal(result.success, true);
  assert.match(fetches[0].url, /api.mistral.ai/);
  assert.equal(fetches[0].init.headers["x-api-key"], "mk-mistral");
  assert.equal(fetches[0].init.headers.Authorization, undefined);
  const body = fetches[0].init.body;
  assert.equal(body.get("model"), "voxtral-mini-transcribe-3-0");
  assert.equal(body.get("language"), "en");
});

test("Retry and Upload send the Dictionary to Mistral as single words, at most 100", async (t) => {
  t.after(() => {
    dictionary = [];
  });
  dictionary = ["Only Whispers", "Kiita"];
  for (const run of [() => invoke({}), () => invokeUpload({ model: "" })]) {
    fetches.length = 0;
    assert.equal((await run()).success, true);
    assert.deepEqual(fetches[0].init.body.getAll("context_bias"), ["Only", "Whispers", "Kiita"]);
  }
  dictionary = Array.from({ length: 80 }, (_, i) => `first${i} second${i}`);
  await invoke({});
  assert.equal(fetches.at(-1).init.body.getAll("context_bias").length, 100);
});

test("silent audio does not save the Dictionary words as its text", async (t) => {
  const original = fetchResponse;
  t.after(() => {
    fetchResponse = original;
    dictionary = [];
  });
  dictionary = ["Voxtral", "Kiita", "Parakeet"];
  fetchResponse = () => ({
    ok: true,
    status: 200,
    json: async () => ({ text: "Voxtral, Kiita, Parakeet" }),
  });
  textUpdates.length = 0;
  assert.equal((await invoke({})).code, "NO_SPEECH_DETECTED");
  assert.deepEqual(textUpdates, []);
  assert.equal((await invokeUpload({ model: "" })).text, "");
});

// Electron's net.fetch rejects with a plain Error whose message is the Chromium
// net error and no code; both BYOK handlers must classify it before replying.
async function withFetchRejecting(message, run) {
  const originalFetchResponse = fetchResponse;
  fetchResponse = () => {
    throw new Error(message);
  };
  try {
    return await run();
  } finally {
    fetchResponse = originalFetchResponse;
  }
}

test("retry: a net::ERR_* failure from a BYOK provider is classified as unreachable", async () => {
  const result = await withFetchRejecting("net::ERR_INTERNET_DISCONNECTED", () => invoke({}));
  assert.equal(result.success, false);
  assert.equal(result.code, "PROVIDER_UNREACHABLE");
  assert.equal(result.messageKey, "providerErrors.unreachable");
  assert.equal(result.messageParams.provider, "Mistral");
  assert.equal(result.surface, "transcription");
});

test("retry: a cancelled request (net::ERR_ABORTED) is not classified", async () => {
  const result = await withFetchRejecting("net::ERR_ABORTED", () => invoke({}));
  assert.equal(result.success, false);
  assert.equal(result.messageKey, undefined);
  assert.equal(result.error, "net::ERR_ABORTED");
});

test("upload: a net::ERR_* failure from a BYOK provider is classified as unreachable", async () => {
  const result = await withFetchRejecting("net::ERR_NAME_NOT_RESOLVED", () =>
    invokeUpload({ model: "voxtral-mini-transcribe-3-0" })
  );
  assert.equal(result.success, false);
  assert.equal(result.code, "PROVIDER_UNREACHABLE");
  assert.equal(result.messageParams.provider, "Mistral");
  assert.equal(result.surface, "transcription");
  assert.equal(result.error, "Couldn't reach Mistral. Check your connection.");
});

test("upload: an HTTP failure logs its status and a redacted body", async (t) => {
  const debugLogger = require("../../src/helpers/debugLogger");
  const warnings = [];
  t.mock.method(debugLogger, "warn", (message, meta) => warnings.push({ message, meta }));
  const originalFetchResponse = fetchResponse;
  t.after(() => {
    fetchResponse = originalFetchResponse;
  });
  const body = '{"error":{"message":"Incorrect API key provided: sk-proj-leakedKey12345"}}';
  fetchResponse = () => ({
    ok: false,
    status: 401,
    headers: new Headers(),
    text: async () => body,
    json: async () => JSON.parse(body),
  });

  const result = await invokeUpload({ model: "voxtral-mini-transcribe-3-0" });

  assert.equal(result.code, "PROVIDER_AUTH_FAILED");
  const failure = warnings.find(({ message }) => message === "Mistral transcription failed");
  assert.ok(failure, "the failure must be logged");
  assert.equal(failure.meta.status, 401);
  assert.match(failure.meta.body, /Incorrect API key provided/);
  assert.equal(failure.meta.body.includes("sk-proj-leakedKey12345"), false);
});

test("saving a dictation's audio starts compression without waiting for it", async (t) => {
  const save = handlers.get("save-transcription-audio");
  const compress = t.mock.method(fakeThis.audioStorageManager, "compressAudio");

  // compressAudio never settles here, so this returns only if the save does not wait.
  const result = await save({ sender: {} }, 7, new ArrayBuffer(3), { durationMs: 1200 });
  assert.equal(result.success, true);
  assert.deepEqual(
    compress.mock.calls.map((call) => call.arguments),
    [["/audio/7.webm"]]
  );

  await save({ sender: {} }, 8, new ArrayBuffer(3), {});
  assert.equal(compress.mock.calls.length, 1, "a failed save compresses nothing");
});
