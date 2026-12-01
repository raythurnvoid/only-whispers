const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");

const modulePath = require.resolve("../../src/helpers/chatgptResponsesSocket");
const originalLoad = Module._load;
test.afterEach(() => {
  Module._load = originalLoad;
});

// A socket that answers every response.create with a completed response "resp_<n>".
// Its answer names the socket, so a test can tell which socket answered.
class FakeSocket extends EventEmitter {
  static OPEN = 1;
  static instances = [];
  static count = 0;
  constructor() {
    super();
    this.readyState = FakeSocket.OPEN;
    this.index = FakeSocket.instances.push(this) - 1;
    this.sent = [];
    setImmediate(() => this.emit("open"));
  }
  send(json) {
    const body = JSON.parse(json);
    body.id = `resp_${++FakeSocket.count}`;
    this.sent.push(body);
    setImmediate(() => {
      if (body.generate !== false) {
        const delta = `Hi from socket ${this.index}.`;
        this.emit("message", JSON.stringify({ type: "response.output_text.delta", delta }));
      }
      this.emit(
        "message",
        JSON.stringify({ type: "response.completed", response: { id: body.id } })
      );
    });
  }
  close() {}
}

// Loads a fresh socket module with ws, the auth and the logger stubbed.
function loadSocket() {
  delete require.cache[modulePath];
  FakeSocket.instances = [];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (parent?.filename !== modulePath) return originalLoad.call(this, request, parent, isMain);
    if (request === "ws") return FakeSocket;
    if (request === "./chatgptAuth") return { getAccessToken: async () => "token" };
    if (request === "./debugLogger") return { debug() {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  return require(modulePath);
}

const cleanupBody = (text) => ({
  model: "gpt-6-luna",
  instructions: "Clean up the transcript.",
  store: false,
  service_tier: "priority",
  reasoning: { effort: "none" },
  input: [{ role: "user", content: [{ type: "input_text", text }] }],
});
const inputText = (body) => body.input.map((item) => item.content[0].text);

// One cleanup gives the next dictation a prompt for prefills and early cleanup.
async function afterFirstCleanup() {
  const socket = loadSocket();
  await socket.createResponse(cleanupBody("<transcript>\nfirst one</transcript>"), 1000);
  await socket.warmup();
  const [main, spare, spare2, spare3] = FakeSocket.instances;
  return { socket, main, spare, spare2, spare3 };
}

test("the cleanup after a prefill sends only the rest of the transcript", async () => {
  const { socket, main } = await afterFirstCleanup();

  await socket.prefillTranscript("<transcript>\nhello there ");
  const result = await socket.createResponse(
    cleanupBody("<transcript>\nhello there world</transcript>"),
    1000
  );

  const [prefill, cleanup] = main.sent.slice(-2);
  assert.equal(prefill.generate, false);
  assert.deepEqual(inputText(prefill), ["<transcript>\nhello there "]);
  assert.equal(cleanup.previous_response_id, prefill.id);
  assert.deepEqual(inputText(cleanup), ["world</transcript>"]);
  assert.equal(cleanup.instructions, "Clean up the transcript.");
  assert.equal(result.prefilled, true);
  // Logged, to see how much an earlier prefill could save.
  assert.equal(result.restChars, "world</transcript>".length);
  assert.equal(typeof result.prefillMs, "number");
  assert.equal(typeof result.prefillWaitMs, "number");
  assert.equal(typeof result.firstTokenMs, "number");
});

test("starting the next recording opens sockets without sending a model request", async () => {
  const { main, spare, spare2, spare3 } = await afterFirstCleanup();
  assert.equal(main.sent.length, 1); // Only the previous recording's cleanup.
  assert.deepEqual(
    [spare, spare2, spare3].map((socket) => socket.sent.length),
    [0, 0, 0]
  );
});

test("a final transcript that does not start with the prefill is sent whole", async () => {
  const { socket, main } = await afterFirstCleanup();

  await socket.prefillTranscript("<transcript>\nhello there ");
  const result = await socket.createResponse(
    cleanupBody("<transcript>\nhello, there world</transcript>"),
    1000
  );

  const cleanup = main.sent.at(-1);
  assert.equal(cleanup.previous_response_id, undefined);
  assert.deepEqual(inputText(cleanup), ["<transcript>\nhello, there world</transcript>"]);
  assert.equal(result.prefilled, false);
});

test("no prefill is sent before the first cleanup of the app session", async () => {
  const socket = loadSocket();
  await socket.warmup();

  const result = await socket.prefillTranscript("<transcript>\nhello ");

  assert.equal(result.success, false);
  assert.equal(FakeSocket.instances.flatMap((ws) => ws.sent).length, 0);
});

test("an early cleanup of the same transcript is used, on the spare socket", async () => {
  const { socket, main, spare } = await afterFirstCleanup();
  const text = "<transcript>\nhello there world</transcript>";
  const mainSent = main.sent.length;

  socket.sendEarly(text);
  const result = await socket.createResponse(cleanupBody(text), 1000);

  assert.equal(result.early, "hit");
  assert.equal(result.text, "Hi from socket 1.");
  const early = spare.sent.at(-1);
  assert.deepEqual(inputText(early), [text]);
  assert.equal(early.previous_response_id, undefined);
  assert.equal(main.sent.length, mainSent);
});

test("a spelling hint reaches only the final request it was chosen for", async () => {
  const { socket, main, spare } = await afterFirstCleanup();
  const text = "<transcript>switch the provider in tree code</transcript>";
  const body = cleanupBody(text);
  await socket.sendEarly(text);
  const hinted = await socket.createResponse(body, 1000, "\n\nPossible name: T3 Code.");
  assert.equal(hinted.early, "miss");
  assert.match(main.sent.at(-1).instructions, /Possible name: T3 Code/);
  const following = "<transcript>check the tree code in the catalog</transcript>";
  await socket.sendEarly(following);
  assert.equal(spare.sent.at(-1).instructions, body.instructions);
  const result = await socket.createResponse(cleanupBody(following), 1000);
  assert.equal(result.early, "hit");
});

test("an early cleanup of another transcript is not used", async () => {
  const { socket, main } = await afterFirstCleanup();

  socket.sendEarly("<transcript>\nhello there</transcript>");
  const result = await socket.createResponse(
    cleanupBody("<transcript>\nhello there world</transcript>"),
    1000
  );

  assert.equal(result.early, "miss");
  assert.equal(result.text, "Hi from socket 0.");
  assert.deepEqual(inputText(main.sent.at(-1)), ["<transcript>\nhello there world</transcript>"]);
});

test("a guess continues its spare socket's prefill, so it sends only the rest", async () => {
  const { socket, spare } = await afterFirstCleanup();
  const text = "<transcript>\nhello there world</transcript>";

  await socket.prefillTranscript("<transcript>\nhello there ");
  socket.sendEarly(text);
  const result = await socket.createResponse(cleanupBody(text), 1000);

  const [prefill, guess] = spare.sent.slice(-2);
  assert.equal(prefill.generate, false);
  assert.equal(guess.previous_response_id, prefill.id);
  assert.deepEqual(inputText(guess), ["world</transcript>"]);
  assert.equal(result.early, "hit");
  assert.equal(result.prefilled, true);
});

test("a rolling prefill skips the main socket", async () => {
  const { socket, main, spare, spare2, spare3 } = await afterFirstCleanup();
  const mainSent = main.sent.length;

  await socket.prefillTranscript("<transcript>\nhello there ", { rolling: true });

  assert.equal(main.sent.length, mainSent);
  for (const lane of [spare, spare2, spare3]) {
    assert.deepEqual(inputText(lane.sent.at(-1)), ["<transcript>\nhello there "]);
  }
});

test("each guess takes a free spare socket, and the one with the final text is used", async () => {
  const { socket } = await afterFirstCleanup();
  const final = "<transcript>\nhello there world</transcript>";

  socket.sendEarly("<transcript>\nhello there</transcript>");
  socket.sendEarly(final);
  socket.sendEarly("<transcript>\nhello there world again</transcript>");
  // Every spare socket is busy.
  const fourth = await socket.sendEarly("<transcript>\nmore</transcript>");
  const result = await socket.createResponse(cleanupBody(final), 1000);

  assert.equal(fourth.success, false);
  assert.equal(result.early, "hit");
  assert.equal(result.guesses, 3);
  assert.equal(result.text, "Hi from socket 2.");
});
