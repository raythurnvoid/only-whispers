const test = require("node:test");
const assert = require("node:assert/strict");
const { createSocket } = require("node:dgram");
const { randomBytes } = require("node:crypto");
const {
  Endpoint,
  EndpointAddr,
  EndpointId,
  EndpointTicket,
  SecretKey,
  presetMinimal,
} = require("@number0/iroh");
const { ALPN, PAIR_ALPN, cleanName, startReceiver } = require("../../src/helpers/phoneReceiver");

// Each test has its own ports: iroh frees a port only when JavaScript drops its objects.
let port = 42300;
const HEADER = { v: 1, audio: "pcm_s16le", rate: 16000, channels: 1, language: "auto" };
const SECOND = 32000;

const idOf = (key) => key.public().toString();
const waitFor = async (check) => {
  while (!check()) await new Promise((resolve) => setTimeout(resolve, 10));
};

// The laptop of a test, with one paired phone.
async function startLaptop(t, options = {}) {
  const phone = SecretKey.generate();
  const paired = new Map([[idOf(phone), "Pixel"]]);
  const findPort = port++;
  const log = [];
  const dictations = [];
  const laptop = await startReceiver({
    secretKey: randomBytes(32),
    name: "My laptop",
    phones: [idOf(phone)],
    addPhone: async (id, name) => {
      paired.set(id, name);
      laptop.setPhones([...paired.keys()]);
    },
    startDictation: () => {
      const dictation = { bytes: 0, state: "open" };
      dictations.push(dictation);
      return {
        write: (part) => (dictation.bytes += part.length),
        finish: async () => {
          dictation.state = "finished";
          return options.answer
            ? options.answer(dictation)
            : { text: "hello test", language: "en" };
        },
        end: (isCancelled) => (dictation.state = isCancelled ? "thrown away" : "kept"),
      };
    },
    log: (entry) => log.push(entry),
    ports: [port++],
    findPort,
    ...options,
  });
  t.after(() => laptop.close());
  return { laptop, phone, paired, log, dictations, findPort };
}

async function connect(t, laptop, key, alpn = ALPN) {
  const builder = Endpoint.builder();
  presetMinimal(builder);
  builder.secretKey(key.toBytes());
  const endpoint = await builder.bind();
  t.after(() => endpoint.close());
  const address = [`127.0.0.1:${laptop.port}`];
  return endpoint.connect(new EndpointAddr(EndpointId.fromString(laptop.id), null, address), alpn);
}

function message(content) {
  const body = Buffer.from(typeof content === "string" ? content : JSON.stringify(content));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([size, body]);
}

// Sends a dictation and gives the answer, or fails with the reason of the closed connection.
async function dictate(connection, header = HEADER, seconds = 1) {
  try {
    const { send, recv } = await connection.openBi();
    const sending = (async () => {
      await send.writeAll(message(header));
      for (let i = 0; i < seconds; i++) await send.writeAll(Buffer.alloc(SECOND, 1));
      await send.finish();
    })();
    // The laptop can answer before it has all the sound.
    sending.catch(() => {});
    return JSON.parse(Buffer.from(await recv.readToEnd(4096)).toString("utf8"));
  } catch (error) {
    throw new Error(connection.closeReason() ?? error.message);
  }
}

const EMPTY = Buffer.alloc(0);

async function pair(t, laptop, content, key = SecretKey.generate()) {
  const connection = await connect(t, laptop, key, PAIR_ALPN);
  try {
    const { send, recv } = await connection.openBi();
    await send.writeAll(message(content));
    await send.finish();
    return JSON.parse(Buffer.from(await recv.readToEnd(4096)).toString("utf8"));
  } catch (error) {
    throw new Error(connection.closeReason() ?? error.message);
  }
}
const newCode = (laptop) => laptop.pairingLink().link.split(".").at(-1);
const REFUSED = /code not valid/;

function find(id, port) {
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    const done = (answer) => {
      clearTimeout(timer);
      socket.close();
      resolve(answer);
    };
    const timer = setTimeout(done, 500, null);
    socket.on("message", (answer) => done(answer.toString()));
    socket.send(`only-whispers/find/1 ${id}`, port, "127.0.0.1");
  });
}

async function takePort(t, port) {
  const socket = createSocket("udp4");
  await new Promise((resolve) => socket.bind(port, "0.0.0.0", resolve));
  t.after(() => socket.close());
}

test("a paired phone gets the text, one dictation for each connection", async (t) => {
  const { laptop, phone, dictations, log } = await startLaptop(t);
  let connection;
  for (const seconds of [1, 3]) {
    connection = await connect(t, laptop, phone);
    assert.deepEqual(await dictate(connection, HEADER, seconds), {
      text: "hello test",
      language: "en",
    });
    assert.equal(dictations.at(-1).bytes, seconds * SECOND);
  }
  dictate(connection).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(dictations.length, 2);
  assert.deepEqual(
    log.map((entry) => entry.event),
    ["ready", "connected", "answered", "connected", "answered"]
  );
});

test("an unknown phone is refused before anything is read", async (t) => {
  const { laptop, dictations, log } = await startLaptop(t);
  const connection = await connect(t, laptop, SecretKey.generate());
  await assert.rejects(dictate(connection), /unknown device/);
  assert.equal(dictations.length, 0);
  assert.equal(log.at(-1).event, "refused");
});

test("a removed phone loses its open connection at once", async (t) => {
  const { laptop, phone, dictations } = await startLaptop(t);
  const connection = await connect(t, laptop, phone);
  const { send } = await connection.openBi();
  await send.writeAll(Buffer.concat([message(HEADER), Buffer.alloc(SECOND)]));
  await waitFor(() => dictations[0]?.bytes === SECOND);

  laptop.setPhones([]);
  assert.match(await connection.closed(), /unknown device/);
  await waitFor(() => dictations[0].state === "thrown away");
});

test("removing one phone keeps the other one connected", async (t) => {
  const { laptop, phone } = await startLaptop(t);
  const other = SecretKey.generate();
  laptop.setPhones([idOf(phone), idOf(other)]);
  const [connection, removed] = await Promise.all(
    [phone, other].map((key) => connect(t, laptop, key))
  );
  laptop.setPhones([idOf(phone)]);
  assert.match(await removed.closed(), /unknown device/);
  assert.equal((await dictate(connection)).text, "hello test");
});

test("a message that the laptop cannot use gets an answer", async (t) => {
  const { laptop, phone, dictations } = await startLaptop(t);
  const bad = [
    "x".repeat(5000),
    "no json",
    "null",
    "{}",
    { ...HEADER, v: 2 },
    { ...HEADER, audio: "mp3" },
    { ...HEADER, rate: 44100 },
    { ...HEADER, channels: 2 },
  ];
  for (const header of bad) {
    assert.deepEqual(await dictate(await connect(t, laptop, phone), header), { error: "failed" });
  }
  // The end comes in the middle of the header.
  const { send, recv } = await (await connect(t, laptop, phone)).openBi();
  await send.writeAll(message(HEADER).subarray(0, 20));
  await send.finish();
  assert.deepEqual(JSON.parse(Buffer.from(await recv.readToEnd(4096)).toString()), {
    error: "failed",
  });
  assert.equal(dictations.length, 0);
});

test("more than 10 minutes of sound is too long", async (t) => {
  const { laptop, phone, dictations } = await startLaptop(t);
  const longest = await connect(t, laptop, phone);
  assert.equal((await dictate(longest, HEADER, 600)).text, "hello test");
  const longer = await connect(t, laptop, phone);
  assert.deepEqual(await dictate(longer, HEADER, 601), { error: "too_long" });
  assert.equal(dictations[1].state, "thrown away");
});

test("an error while the text is written gives an answer", async (t) => {
  const { laptop, phone } = await startLaptop(t, {
    answer: async () => {
      throw new Error("no model");
    },
  });
  const connection = await connect(t, laptop, phone);
  assert.deepEqual(await dictate(connection), { error: "failed" });
});

test("before Stop, a Cancel and a lost connection throw the dictation away", async (t) => {
  const { laptop, phone, dictations, log } = await startLaptop(t);
  const stops = [
    (connection, send) => send.reset(0n),
    (connection) => connection.close(1n, Buffer.from("cancelled")),
    (connection) => connection.close(0n, EMPTY),
  ];
  for (const [i, stop] of stops.entries()) {
    const connection = await connect(t, laptop, phone);
    const { send } = await connection.openBi();
    await send.writeAll(Buffer.concat([message(HEADER), Buffer.alloc(SECOND)]));
    await waitFor(() => dictations[i]?.bytes === SECOND);
    await stop(connection, send);
    await waitFor(() => dictations[i].state === "thrown away");
    assert.equal(log.at(-1).event, "cancelled");
  }
});

test("after Stop, only a Cancel throws the dictation away", async (t) => {
  let write;
  const { laptop, phone, dictations, log } = await startLaptop(t, {
    answer: () => new Promise((resolve) => (write = resolve)),
  });
  const ends = [
    [1n, "cancelled", "thrown away", "cancelled"],
    [0n, "", "kept", "kept"],
    [1n, "", "kept", "kept"],
    [2n, "cancelled", "kept", "kept"],
  ];
  for (const [i, [code, reason, state, event]] of ends.entries()) {
    const connection = await connect(t, laptop, phone);
    dictate(connection).catch(() => {});
    await waitFor(() => dictations[i]?.state === "finished");
    connection.close(code, Buffer.from(reason));
    await waitFor(() => dictations[i].state !== "finished");
    assert.equal(dictations[i].state, state);
    write({ text: "hello test", language: "en" });
    await waitFor(() => log.at(-1).event !== "connected");
    assert.equal(log.at(-1).event, event);
  }
});

test("a Cancel right after the answer still throws the dictation away", async (t) => {
  const { laptop, phone, dictations } = await startLaptop(t);
  const connection = await connect(t, laptop, phone);
  await dictate(connection);
  connection.close(1n, Buffer.from("cancelled"));
  await waitFor(() => dictations[0].state === "thrown away");
});

test("strangers cannot hold many connections, and a paired phone gets in after them", async (t) => {
  const { laptop, phone } = await startLaptop(t);
  // A valid code, so each of them may send a message, but none comes.
  laptop.pairingLink();
  const strangers = await Promise.allSettled(
    Array.from({ length: 30 }, () => connect(t, laptop, SecretKey.generate(), PAIR_ALPN))
  );
  assert.equal(strangers.filter((item) => item.status === "fulfilled").length, 20);
  for (const { value } of strangers) value?.close(0n, EMPTY);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await dictate(await connect(t, laptop, phone))).text, "hello test");
});

test("a new phone pairs with the QR code and can then dictate", async (t) => {
  const { laptop, paired } = await startLaptop(t);
  const key = SecretKey.generate();
  const { link } = laptop.pairingLink();
  const [, ticket, code] = link.match(/^onlywhispers:\/\/pair#([a-z0-9]+)\.([0-9a-f]{32})$/);
  assert.equal(EndpointTicket.fromString(ticket).endpointAddr().id().toString(), laptop.id);
  assert.deepEqual(await pair(t, laptop, { code, name: "Pixel <b>8</b>\n" }, key), {
    name: "My laptop",
  });
  assert.equal(paired.get(idOf(key)), "Pixel <b>8</b>");
  assert.equal((await dictate(await connect(t, laptop, key))).text, "hello test");
});

test("a used, old, replaced or closed code is refused", async (t) => {
  let clock = 0;
  const { laptop, paired } = await startLaptop(t, { now: () => clock });
  const used = { code: newCode(laptop), name: "Pixel" };
  await pair(t, laptop, used);
  assert.equal(paired.size, 2);
  await assert.rejects(pair(t, laptop, used), REFUSED);

  const old = { code: newCode(laptop), name: "Pixel" };
  clock += 5 * 60_000;
  await assert.rejects(pair(t, laptop, old), REFUSED);

  const replaced = { code: newCode(laptop), name: "Pixel" };
  const last = { code: newCode(laptop), name: "Pixel" };
  await assert.rejects(pair(t, laptop, replaced), REFUSED);
  laptop.stopPairing();
  await assert.rejects(pair(t, laptop, last), REFUSED);
  assert.equal(paired.size, 2);
});

test("a wrong code saves no phone and does not use up the right one", async (t) => {
  const { laptop, paired } = await startLaptop(t);
  const code = newCode(laptop);
  for (const wrong of [{ code: "0".repeat(32) }, "{}", "null", "no json", "x".repeat(5000)]) {
    await assert.rejects(pair(t, laptop, wrong), REFUSED);
  }
  assert.equal(paired.size, 1);
  await pair(t, laptop, { code, name: "Pixel" });
  assert.equal(paired.size, 2);
});

test("of three phones with the same code, only one is paired", async (t) => {
  const { laptop, paired } = await startLaptop(t);
  const content = { code: newCode(laptop), name: "Pixel" };
  const results = await Promise.allSettled([1, 2, 3].map(() => pair(t, laptop, content)));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(paired.size, 2);
});

test("a name from another device is cut and cleaned", () => {
  assert.equal(cleanName("a\u0000\u202eb".padEnd(100, "c")).length, 60);
  assert.equal(cleanName("a\u0000\u202eb"), "ab");
  assert.equal(cleanName(undefined), "No name");
});

test("only a search for its own ID gets an answer, with the real port", async (t) => {
  const [busy, free] = [port++, port++];
  await takePort(t, busy);
  const { laptop, findPort } = await startLaptop(t, { ports: [busy, free] });
  assert.equal(await find(laptop.id, findPort), `only-whispers/here/1 ${laptop.id} ${free}`);
  assert.equal(await find(idOf(SecretKey.generate()), findPort), null);
});

test("it works without the search port, and says when all other ports are busy", async (t) => {
  const busy = port++;
  await takePort(t, busy);
  const { laptop, phone, log } = await startLaptop(t, { findPort: busy });
  assert.ok(log.some((entry) => entry.event === "search_port_busy"));
  assert.equal((await dictate(await connect(t, laptop, phone))).text, "hello test");
  await assert.rejects(startLaptop(t, { ports: [busy, laptop.port] }), { code: "PORTS_BUSY" });
});

test("the log has no text, name, key, ID or address, also not of the relay", async (t) => {
  // Nothing answers there.
  const relay = "https://127.0.0.1:9";
  const { laptop, phone, log } = await startLaptop(t, { relay });
  await dictate(await connect(t, laptop, phone));
  await pair(t, laptop, { code: newCode(laptop), name: "Pixel" });
  await assert.rejects(dictate(await connect(t, laptop, SecretKey.generate())));
  await assert.rejects(pair(t, laptop, { code: "wrong" }), REFUSED);
  const text = JSON.stringify(log);
  for (const event of ["answered", "paired", "refused", "pairing_refused"]) {
    assert.match(text, new RegExp(`"${event}"`));
  }
  assert.doesNotMatch(text, /hello|Pixel|My laptop|127\.0\.0\.1|https|[0-9a-f]{16}/);
});
