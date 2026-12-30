const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { startProgressLog, progress } = require("../../src/helpers/dictationProgress");

const modulePath = require.resolve("../../src/helpers/chatgptResponsesSocket");
const originalLoad = Module._load;
let token;
let statusChanged;
test.afterEach(() => {
  Module._load = originalLoad;
});

// A socket that answers every response.create with a completed response "resp_<n>".
// Its answer names the socket, so a test can tell which socket answered.
class FakeSocket extends EventEmitter {
  static OPEN = 1;
  static instances = [];
  static count = 0;
  constructor(_url, { headers }) {
    super();
    this.authorization = headers.Authorization;
    this.readyState = FakeSocket.OPEN;
    this.index = FakeSocket.instances.push(this) - 1;
    this.sent = [];
    setImmediate(() => this.emit("open"));
  }
  send(json) {
    const body = JSON.parse(json);
    body.id = `resp_${++FakeSocket.count}`;
    this.sent.push(body);
    const reply = () => {
      if (this.fail) {
        this.emit("message", JSON.stringify({ type: "error", error: { code: "fake" } }));
        return;
      }
      if (body.generate !== false) {
        const delta = `Hi from socket ${this.index}.`;
        this.emit("message", JSON.stringify({ type: "response.output_text.delta", delta }));
      }
      this.emit(
        "message",
        JSON.stringify({ type: "response.completed", response: { id: body.id } })
      );
    };
    if (this.hold) this.release = reply;
    else setImmediate(reply);
  }
  close() {
    this.readyState = 3;
    this.emit("close");
  }
}

// Loads a fresh socket module with ws, the auth and the logger stubbed.
function loadSocket(getAccessToken = async () => token) {
  token = "token";
  delete require.cache[modulePath];
  FakeSocket.instances = [];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (parent?.filename !== modulePath) return originalLoad.call(this, request, parent, isMain);
    if (request === "ws") return FakeSocket;
    if (request === "./chatgptAuth") {
      return {
        getAccessToken,
        onStatusChange: (listener) => {
          statusChanged = listener;
        },
      };
    }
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

const local = { parakeet: true };
const rolling = { ...local, rolling: true };

test("a cold cleanup gets a fresh token before opening the first socket", async () => {
  const socket = loadSocket(async () => {
    assert.equal(FakeSocket.instances.length, 0);
    return "new-access";
  });
  const result = await socket.createResponse(cleanupBody("one two three four five"), 1000);
  assert.equal(FakeSocket.instances[0].authorization, "Bearer new-access");
  assert.equal(result.text, "Hi from socket 0.");
});

test("unfinished Luna cleanup leaves only progress metadata on disk", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dictation-progress-"));
  const worker = startProgressLog(dir);
  t.after(async () => {
    await worker.terminate();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, "logs", "dictation-progress.jsonl");
  const read = () => fs.readFile(file, "utf8");
  const socket = loadSocket();
  await socket.warmup(prompt);
  const [main] = FakeSocket.instances;
  main.hold = true;
  const id = crypto.randomUUID();
  progress("private message", id);
  progress("save", "private text");
  progress("paste", id, "private time");
  const pending = socket.createResponse(cleanupBody("private speech"), 30000, false, 6000, id);
  await new Promise(setImmediate);
  for (let i = 0; i < 2; i++) {
    main.emit("message", JSON.stringify({ type: "response.created", data: "private event" }));
  }
  await t.waitFor(async () => assert.match(await read(), /luna-first-event/));
  const rows = (await read()).trim().split("\n").map(JSON.parse);
  assert.deepEqual(rows.map((row) => row.stage), [
    "monitor-started",
    "luna-main",
    "luna-sent",
    "luna-first-event",
  ]);
  for (const { stage, atEpochMs, ...rest } of rows) {
    assert.ok(Number.isSafeInteger(atEpochMs));
    assert.deepEqual(rest, stage === "monitor-started" ? {} : { recordingId: id });
  }
  main.release();
  await pending;
});

async function heldCleanup(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const socket = loadSocket();
  await socket.warmup(prompt);
  const [main] = FakeSocket.instances;
  main.hold = true;
  const result = socket.createResponse(cleanupBody("one two"), 30000, false, 6000).catch((e) => e);
  await new Promise(setImmediate);
  const delta = () =>
    main.emit("message", JSON.stringify({ type: "response.output_text.delta", delta: "one " }));
  return { main, result, delta };
}

test("no text for six seconds drops the socket even after a status event", async (t) => {
  const { main, result } = await heldCleanup(t);
  t.mock.timers.tick(1000);
  main.emit("message", JSON.stringify({ type: "response.created" }));
  t.mock.timers.tick(4999);
  assert.equal(main.readyState, FakeSocket.OPEN);
  t.mock.timers.tick(1);
  assert.equal(main.readyState, 3, "silent cleanup drops the socket at six seconds");
  const error = await result;
  assert.match(error.message, /response timeout/);
  assert.equal(error.socketTiming.firstEventMs, 1000);
  assert.equal(error.socketTiming.firstTokenMs, undefined);
  assert.equal(main.listenerCount("message"), 0);
});

test("a stalled partial reply is discarded six seconds after the last text", async (t) => {
  const { main, result, delta } = await heldCleanup(t);
  t.mock.timers.tick(1100);
  delta();
  t.mock.timers.tick(2000);
  delta();
  t.mock.timers.tick(5999);
  assert.equal(main.readyState, FakeSocket.OPEN, "new text extends the idle deadline");
  t.mock.timers.tick(1);
  assert.equal(main.readyState, 3, "partial reply cannot hang until the overall deadline");
  const error = await result;
  assert.equal(error.socketTiming.firstTokenMs, 1100);
  assert.equal(error.socketTiming.lastTokenMs, 3100);
  assert.equal(error.socketTiming.requestMs, 9100);
  assert.ok(!JSON.stringify(error).includes("one"));
});

test("an active cleanup can finish after fifteen seconds without retrying", async (t) => {
  const { main, result, delta } = await heldCleanup(t);
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(4000);
    delta();
  }
  t.mock.timers.tick(2547);
  main.release();
  assert.equal((await result).text, "one one one one Hi from socket 0.");
  t.mock.timers.tick(30000);
  assert.equal(main.readyState, FakeSocket.OPEN, "completion clears both deadlines");
});

test("continuous text still stops at the overall deadline", async (t) => {
  const { main, result, delta } = await heldCleanup(t);
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(5000);
    delta();
  }
  t.mock.timers.tick(5000);
  assert.equal(main.readyState, 3, "progress cannot extend the overall deadline");
  assert.equal((await result).socketTiming.requestMs, 30000);
});

test("release preserves the only matching read until its replacement finishes", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  const [main, ...lanes] = FakeSocket.instances;
  for (const text of ["one ", "bad start ", "another bad start "]) {
    await socket.prefillTranscript(text, rolling);
  }
  for (const lane of lanes) lane.hold = true;
  const pending = socket.prefillTranscript("one two three four ", local);
  await new Promise(setImmediate);
  for (const lane of lanes) lane.hold = false;
  const final = await socket.createResponse(cleanupBody("one two three four five"), 1000);
  for (const lane of lanes) lane.release?.();
  await pending;
  assert.equal(final.prefilled, true, "preserve the only ready match");
  assert.equal(main.sent.length, 0);
});

test("warmup with a new token cannot close an active final", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  const [, lane] = FakeSocket.instances;
  await socket.prefillTranscript("one ", rolling);
  lane.hold = true;
  const final = socket.createResponse(cleanupBody("one two"), 1000).catch(() => null);
  await new Promise(setImmediate);
  token = "rotated";
  await socket.warmup(prompt);
  lane.release();
  assert.ok((await final)?.text, "active final survives warmup");
});

test("pending reads never delay the final and release cannot duplicate them", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  const [main, spare] = FakeSocket.instances;
  spare.hold = true;
  const pending = socket.prefillTranscript("hello ", rolling);
  await new Promise(setImmediate);
  const release = socket.prefillTranscript("hello ", local);
  await new Promise(setImmediate);
  assert.equal(FakeSocket.instances.flatMap((s) => s.sent).length, 1, "no duplicate release read");
  const final = socket.createResponse(cleanupBody("hello there"), 1000);
  await new Promise(setImmediate);
  assert.equal(main.sent.length, 1, "pending read cannot delay final");
  spare.release();
  await Promise.all([pending, release]);
  assert.equal((await final).prefilled, false);
});

test("final uses the longest ready prefix on its own socket once", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  const [main, first, second] = FakeSocket.instances;
  await socket.prefillTranscript("one ", rolling);
  await socket.prefillTranscript("one two ", rolling);
  await socket.prefillTranscript("one two ", local);
  const body = cleanupBody("one two three");
  const result = await socket.createResponse(body, 1000);
  assert.equal(result.prefillSends, 2, "one read per update");
  assert.equal(second.sent.length, 2, "longest matching spare");
  assert.equal(second.sent[1].previous_response_id, second.sent[0].id);
  assert.deepEqual(inputText(second.sent[1]), ["three"]);
  await socket.createResponse(body, 1000);
  assert.equal(second.sent.length, 2, "consume the id once");
  assert.equal(first.sent.length, 2);
  assert.equal(main.sent.length, 0);
});

test("a guess leaves the closed read intact even when the tentative read fails", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  const [main, first, second] = FakeSocket.instances;
  await socket.prefillTranscript("One.", { ...rolling, closed: true });
  await socket.prefillTranscript("One. two ", rolling);
  second.fail = true;
  const guess = await socket.sendEarly("One. two three", local);
  assert.equal(first.sent.length, 1, "preserve the closed read");
  assert.equal(guess.success, false);
  const result = await socket.createResponse(cleanupBody("One. two three"), 1000);
  assert.equal(result.early, "failed");
  assert.deepEqual(inputText(first.sent.at(-1)), [" two three"]);
  assert.equal(main.sent.length, 0);
});

test("full local guess wins and changed punctuation or instructions sends the full final", async () => {
  for (const change of ["", "punctuation", "instructions"]) {
    const socket = loadSocket();
    await socket.warmup(prompt);
    const [main] = FakeSocket.instances;
    await socket.prefillTranscript("One.", { ...rolling, closed: true });
    await socket.sendEarly("One. two", local);
    const text = change === "punctuation" ? "One, two" : "One. two";
    const body = cleanupBody(text);
    if (change === "instructions") body.instructions += " Tone and dictionary.";
    const result = await socket.createResponse(body, 1000);
    if (!change) {
      assert.equal(result.early, "hit", "exact guess wins");
      assert.equal(main.sent.length, 0);
      assert.equal(typeof result.guessedAt, "number");
      assert.equal(result.sentAt, result.guessedAt);
      assert.ok(Number.isFinite(result.requestMs));
    } else {
      assert.equal(result.prefilled, false, "mismatch sends full input");
      assert.deepEqual(inputText(main.sent[0]), [text]);
    }
  }
});

test("old recordings cannot send a queued guess or read after cancellation", async () => {
  for (const next of [false, true]) {
    const socket = loadSocket();
    await socket.warmup(prompt);
    const auth = Promise.withResolvers();
    token = auth.promise;
    const guess = socket.sendEarly("one two", local);
    const read = socket.prefillTranscript("one ", rolling);
    await new Promise(setImmediate);
    if (next) void socket.warmup(prompt);
    else socket.cancelReads();
    auth.resolve("token");
    await Promise.all([guess, read]);
    assert.equal(
      FakeSocket.instances.flatMap((s) => s.sent).length,
      0,
      "old recording sends nothing"
    );
  }
});

test("all three pending spares skip a guess and the final goes straight to main", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  const [main, ...spares] = FakeSocket.instances;
  for (const s of spares) s.hold = true;
  const reads = ["one ", "one two ", "one two three "].map((t) =>
    socket.prefillTranscript(t, rolling)
  );
  await new Promise(setImmediate);
  const guess = socket.sendEarly("one two three four", local);
  const end = socket.createResponse(cleanupBody("one two three four"), 1000);
  await new Promise(setImmediate);
  assert.equal(main.sent.length, 1, "all busy sends on main");
  for (const s of spares) s.release();
  await Promise.all(reads);
  assert.equal((await guess).success, false, "no guess behind a read");
  assert.equal((await end).skip, "busy");
});

test("a reconnect also drops a local spare id", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  await socket.prefillTranscript("one ", rolling);
  token = "new";
  const result = await socket.createResponse(cleanupBody("one two"), 1000);
  assert.equal(result.prefilled, false);
  assert.deepEqual(inputText(FakeSocket.instances.at(-1).sent[0]), ["one two"]);
});

const prompt = {
  model: "gpt-6-luna",
  instructions: "Clean up the transcript.",
  reasoning: { effort: "none" },
  service_tier: "priority",
};

test("the first recording can prefill without a previous cleanup", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  assert.equal(FakeSocket.instances.flatMap((ws) => ws.sent).length, 0, "warmup sends nothing");
  await socket.prefillTranscript("hello ");
  const result = await socket.createResponse(cleanupBody("hello there"), 1000);
  assert.equal(result.prefilled, true, "first cleanup reused the prompt");
  assert.equal(result.prefillSends, 4, "count each actual prefill send");
  await socket.warmup(prompt);
  await socket.prefillTranscript("");
  assert.equal((await socket.createResponse(cleanupBody("again"), 1000)).prefillSends, 0);
});

for (const guess of [false, true]) {
  test(`reconnect before a ${guess ? "guess" : "final"} sends the full message`, async () => {
    const socket = loadSocket();
    await socket.warmup(prompt);
    await socket.prefillTranscript("hello ");
    token = "new";
    if (guess) await socket.sendEarly("hello there");
    const result = await socket.createResponse(cleanupBody("hello there"), 1000);
    const request = FakeSocket.instances[4].sent[0];
    assert.equal(request.previous_response_id, undefined, "no old id after reconnect");
    assert.deepEqual(inputText(request), ["hello there"]);
    assert.equal(result.prefilled, false);
    assert.equal(result.early, guess ? "hit" : "none");
  });
}

test("changed instructions prevent reuse", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  await socket.prefillTranscript("hello ");
  const body = cleanupBody("hello there");
  body.instructions += " Tone and dictionary.";
  const result = await socket.createResponse(body, 1000);
  assert.equal(result.prefilled, false, "changed prompt sends whole input");
  assert.deepEqual(inputText(FakeSocket.instances[0].sent.at(-1)), ["hello there"]);
});

test("a history final before the first live read leaves the recording open", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  await socket.createResponse(cleanupBody("history"), 1000, true);
  const read = await socket.prefillTranscript("hello ", rolling);
  assert.equal(read.success, true, "history must leave live reads open");
  assert.equal((await socket.createResponse(cleanupBody("hello there"), 1000)).prefilled, true);
});

test("history sends its full input and invalidates a spent main socket prefix", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  await socket.prefillTranscript("hello ");
  const body = cleanupBody("hello there");
  assert.equal((await socket.createResponse(body, 1000, true)).prefilled, false);
  assert.equal((await socket.createResponse(body, 1000)).prefilled, false);
});

test("a matching history final leaves the live guess for release", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  await socket.sendEarly("hello there", local);
  const body = cleanupBody("hello there");
  const history = await socket.createResponse(body, 1000, true);
  assert.equal(history.early, "none", "history cannot take a live guess");
  assert.equal((await socket.createResponse(body, 1000)).early, "hit");
});

test("signing out blocks a queued history final even after signing back in", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  const [main] = FakeSocket.instances;
  main.hold = true;
  const first = socket.createResponse(cleanupBody("first"), 1000, true);
  await new Promise(setImmediate);
  const queued = socket.createResponse(cleanupBody("second"), 1000, true);
  await new Promise(setImmediate);
  statusChanged({ signedIn: false });
  statusChanged({ signedIn: true });
  main.release();
  await first;
  await assert.rejects(queued, /disabled/);
  assert.equal(main.sent.length, 1);
});

test("a stale window cannot send reads, guesses or cleanup while signed out", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  token = "";
  statusChanged({ signedIn: false });
  await socket.warmup(prompt);
  await socket.prefillTranscript("hello ");
  await socket.sendEarly("hello there");
  await assert.rejects(socket.createResponse(cleanupBody("hello there"), 1000), /Not signed in/);
  assert.equal(FakeSocket.instances.flatMap((ws) => ws.sent).length, 0);
  token = "new-token";
  statusChanged({ signedIn: true });
  await socket.warmup(prompt);
  assert.ok((await socket.createResponse(cleanupBody("hello"), 1000)).text);
});

test("a slow spare cannot send after the final count", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  const slow = Promise.withResolvers();
  let calls = 0;
  token = { then: (resolve) => (++calls === 4 ? slow.promise.then(resolve) : resolve("token")) };
  const reads = socket.prefillTranscript("hello ");
  const result = await socket.createResponse(cleanupBody("hello there"), 1000);
  slow.resolve("token");
  await reads;
  const sent = FakeSocket.instances.flatMap((ws) => ws.sent).filter((r) => r.generate === false);
  assert.equal(sent.length, result.prefillSends, "count includes all sends");
  assert.equal(sent.length, 3);
});

test("signing out stops a socket that is still opening", async () => {
  const socket = loadSocket();
  const final = socket.createResponse(cleanupBody("hello there"), 1000, true);
  await new Promise(setImmediate);
  const [main] = FakeSocket.instances;
  assert.equal(main.listenerCount("open"), 1);
  statusChanged({ signedIn: false });
  await assert.rejects(final, /disabled/);
  assert.equal(main.sent.length, 0);
});

test("signing out stops sends waiting for a token", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  const auth = Promise.withResolvers();
  token = auth.promise;
  const read = socket.prefillTranscript("hello ");
  const final = socket.createResponse(cleanupBody("hello there"), 1000);
  await new Promise(setImmediate);
  statusChanged({ signedIn: false });
  auth.resolve("token");
  await read;
  await assert.rejects(final, /disabled/);
  assert.equal(FakeSocket.instances.flatMap((ws) => ws.sent).length, 0, "no queued sends");
});

async function afterFirstCleanup() {
  const socket = loadSocket();
  await socket.createResponse(cleanupBody("<transcript>\nfirst one</transcript>"), 1000);
  await socket.warmup(prompt);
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

test("a split cleanup asks for both parts in the final request and in a guess", async () => {
  const first = "<transcript>\nPlease send the report to the team.";
  const last = " Then call me.\n</transcript>\n\n";
  const full = first + last + "Output only the cleaned transcript.";
  for (const guess of [false, true]) {
    const socket = loadSocket();
    await socket.warmup(prompt);
    const [main, spare] = FakeSocket.instances;
    await socket.prefillTranscript(first, { ...rolling, closed: !guess });
    if (guess) await socket.sendEarly(full, local);
    const result = await socket.createResponse(cleanupBody(full), 1000);
    const [read, continuation] = spare.sent;
    assert.equal(result.early, guess ? "hit" : "none");
    assert.deepEqual(inputText(read), [first]);
    assert.equal(continuation.previous_response_id, read.id);
    assert.deepEqual(
      inputText(continuation),
      [
        last +
          "This is the end of the same transcript that began in the previous message. Output only the full cleaned transcript, including both parts from the first word to the last.",
      ],
      "ask for the full transcript across both messages"
    );
    await socket.createResponse(cleanupBody(full), 1000, true);
    assert.deepEqual(inputText(main.sent.at(-1)), [full], "standalone cleanup stays unchanged");
  }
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

test("no prefill is sent without a prompt", async () => {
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

// The field context goes before the transcript, so the prefill reads it too.
const block = (before) =>
  `<field_context>\n<before_cursor>${before}</before_cursor>\n<after_cursor></after_cursor>\n</field_context>\n`;

test("a prefill with a field context is continued only for the same context", async () => {
  for (const [final, expected] of [
    [block("Dear team, "), true],
    [block("Hi all, "), false],
  ]) {
    const socket = loadSocket();
    await socket.warmup(prompt);
    await socket.prefillTranscript(`${block("Dear team, ")}<transcript>\nhello `, rolling);
    const result = await socket.createResponse(
      cleanupBody(`${final}<transcript>\nhello there`),
      1000
    );
    assert.equal(result.prefilled, expected, final);
  }
});

test("setPrompt changes the next reads' prompt and keeps the warm sockets", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  const sockets = FakeSocket.instances.length;
  const withRules = { ...prompt, instructions: "Clean up the transcript.\n\nCURSOR CONTEXT: …" };
  socket.setPrompt(withRules);
  assert.equal(FakeSocket.instances.length, sockets, "no socket was closed or opened");
  await socket.prefillTranscript("hello ", rolling);
  const sent = FakeSocket.instances.flatMap((ws) => ws.sent);
  assert.equal(sent.at(-1).instructions, withRules.instructions);
  const result = await socket.createResponse(
    { ...cleanupBody("hello there"), instructions: withRules.instructions },
    1000
  );
  assert.equal(result.prefilled, true, "the read with the new prompt is continued");
});

test("signing back in cannot start delayed reads for the previous account", async () => {
  const socket = loadSocket();
  socket.cancelReads(); // Recording starts with Gemma.
  statusChanged({ signedIn: false });
  token = "new-token";
  statusChanged({ signedIn: true });
  await socket.warmup(prompt); // The draft reached 76 words.
  await socket.prefillTranscript("previous account ", rolling);
  assert.equal(FakeSocket.instances.length, 0);

  socket.cancelReads(); // Next recording.
  await socket.warmup(prompt);
  assert.equal((await socket.prefillTranscript("new recording ", rolling)).success, true);
});

test("setPrompt after a sign-out cannot turn the reads back on", async () => {
  const socket = loadSocket();
  await socket.warmup(prompt);
  statusChanged({ signedIn: false });
  socket.setPrompt(prompt);
  assert.equal((await socket.prefillTranscript("hello ", rolling)).success, false);
  assert.equal(FakeSocket.instances.flatMap((ws) => ws.sent).length, 0);
});
