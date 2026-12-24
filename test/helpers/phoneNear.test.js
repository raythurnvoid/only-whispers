const test = require("node:test");
const assert = require("node:assert/strict");
const { createSocket } = require("node:dgram");
const { createHash, randomBytes } = require("node:crypto");
const {
  Connection,
  Endpoint,
  EndpointAddr,
  EndpointId,
  EndpointTicket,
  SecretKey,
  presetMinimal,
} = require("@number0/iroh");
const {
  startReceiver,
  digitsOf,
  PAIR_ALPN,
  NEAR_ALPN,
} = require("../../src/helpers/phoneReceiver");

// Pairing nearby, "pair-near" in CONTRACT.md of the phone repo. Never the real ports.
let port = 22600;
const REFUSED = "closed by peer: not paired (code 403)";
const EMPTY = Buffer.alloc(0);
const newRandom = () => randomBytes(16).toString("hex");
const commitOf = (random) => createHash("sha256").update(random).digest("hex");
// Also with stopped clocks.
const waitFor = async (check) => {
  while (!check()) await new Promise(setImmediate);
};

function frame(message) {
  const body = Buffer.from(typeof message === "string" ? message : JSON.stringify(message));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([size, body]);
}

async function read(recv) {
  const size = Buffer.from(await recv.readExact(4)).readUInt32BE();
  return JSON.parse(Buffer.from(await recv.readExact(size)).toString("utf8"));
}

// A laptop with "Pair a phone" open. shown: what its page got. phones: its list.
async function startLaptop(t, { phones = [], isOpen = true, ...options } = {}) {
  const laptop = {
    phones,
    shown: [],
    log: [],
    now: Date.now(),
    findPort: port++,
    get digits() {
      return this.shown.at(-1)?.digits;
    },
  };
  Object.assign(
    laptop,
    await startReceiver({
      secretKey: randomBytes(32),
      name: "My laptop",
      phones: phones.map((phone) => phone.id),
      addPhone: async (id, name) => {
        const old = laptop.phones.find((phone) => phone.id === id);
        laptop.phones = [...laptop.phones.filter((phone) => phone.id !== id), { id, name }];
        return { id, old };
      },
      takeBackPhone: async ({ id, old }) => {
        laptop.phones = laptop.phones.flatMap((phone) => (phone.id !== id ? phone : (old ?? [])));
      },
      showNear: (state) => laptop.shown.push(state),
      startDictation: () => assert.fail("no dictation"),
      log: (entry) => laptop.log.push(entry),
      ports: [port++],
      findPort: laptop.findPort,
      now: () => laptop.now,
      ...options,
    })
  );
  // The test can have closed it already.
  t.after(() => laptop.close().catch(() => {}));
  if (isOpen) laptop.code = laptop.pairingLink().link.split(".").at(-1);
  return laptop;
}

// Like the app, a phone needs a new endpoint for each connection. An old one also tries the other
// addresses of the laptop, and nobody answers at the one of a VPN.
function newPhone(t) {
  const key = SecretKey.generate();
  const bind = async () => {
    const builder = Endpoint.builder();
    presetMinimal(builder);
    builder.secretKey(key.toBytes());
    builder.alpns([NEAR_ALPN]);
    builder.bindAddr("127.0.0.1:0");
    const endpoint = await builder.bind();
    t.after(() => endpoint.close());
    return endpoint;
  };
  return { id: key.public().toString(), bind };
}

// Like the app, it tries again: one address has 3 places, and a slow laptop needs a moment to see
// the end of the last connection.
async function connect(phone, laptop, alpn = NEAR_ALPN) {
  const endpoint = await phone.bind();
  const addresses = [`127.0.0.1:${laptop.port}`];
  const address = new EndpointAddr(EndpointId.fromString(laptop.id), null, addresses);
  for (;;) {
    try {
      return await endpoint.connect(address, alpn);
    } catch (error) {
      if (!error.message.includes("refused to accept a new connection")) throw error;
    }
  }
}

// The phone up to the 6 digits.
async function compare(phone, laptop, { random = newRandom(), commit = commitOf(random) } = {}) {
  const connection = await connect(phone, laptop);
  const { send, recv } = await connection.openBi();
  await send.writeAll(frame({ commit }));
  const answer = await read(recv);
  await send.writeAll(frame({ random }));
  const digits = digitsOf(phone.id, connection.remoteId().toString(), random, answer.random);
  return { connection, send, recv, digits, random: answer.random };
}

// The end of the connection, as the phone sees it.
const endOf = async (work) => {
  const { connection } = await work;
  await connection.closed();
  return connection.closeReason();
};

const confirm = ({ send }, name = "Pixel 8") => send.writeAll(frame({ name }));

// The laptop's end of each connection. Only the laptop accepts streams, the phones open them.
function laptopEnds(t) {
  const { mock } = t.mock.method(Connection.prototype, "acceptBi");
  return () => [...new Set(mock.calls.map((call) => call.this))];
}

// Asks again until there is an answer. A slow PC can need long for it. isSilent: there is none.
function search(text, findPort, { isSilent = false } = {}) {
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    const done = (answer) => {
      clearInterval(timer);
      socket.close();
      resolve(answer);
    };
    const ask = () => socket.send(text, findPort, "127.0.0.1");
    const timer = setInterval(() => (isSilent ? done(null) : ask()), 300);
    socket.once("message", (answer) => done(answer.toString()));
    ask();
  });
}
const findNew = (laptop, options) => search("only-whispers/find-new/1", laptop.findPort, options);
const SILENT = { isSilent: true };

test("the digits of the example in the contract", () => {
  const random = "a481bfbf4b0640f280161404f64f4a03";
  assert.equal(
    commitOf(random),
    "303768504126eb3d1c6d3c6b9ccd07395ed5ebd69115a4528f887afee42551a8"
  );
  const ids = ["1f".repeat(32), "2e".repeat(32)];
  assert.equal(digitsOf(...ids, random, "00112233445566778899aabbccddeeff"), "066487");
});

test("a phone pairs after a click on both sides, in any order", async (t) => {
  for (const isLaptopFirst of [true, false]) {
    const laptop = await startLaptop(t);
    const phone = newPhone(t);
    const pairing = await compare(phone, laptop);
    await waitFor(() => laptop.digits);
    assert.equal(laptop.digits, pairing.digits);
    if (isLaptopFirst) laptop.answerDigits(laptop.digits, true);
    else await confirm(pairing);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(laptop.phones, [], "one click is not enough");
    if (isLaptopFirst) await confirm(pairing);
    else laptop.answerDigits(laptop.digits, true);

    const { name, ticket } = await read(pairing.recv);
    assert.equal(name, "My laptop");
    const id = EndpointTicket.fromString(ticket).endpointAddr().id().toString();
    assert.equal(id, pairing.connection.remoteId().toString());
    // Before the phone says "paired", it is on the list. And the code is used up.
    assert.deepEqual(laptop.phones, [{ id: phone.id, name: "Pixel 8" }]);
    assert.equal(await findNew(laptop, SILENT), null);
    pairing.connection.close(0n, Buffer.from("paired"));
    await waitFor(() => laptop.log.some((entry) => entry.event === "paired"));
    assert.equal(laptop.shown.at(-1), null);
  }
});

test("the laptop shows its random number only after the commit, and digits only for the right number", async (t) => {
  const laptop = await startLaptop(t);
  const phone = newPhone(t);
  const early = await connect(phone, laptop);
  const { send, recv } = await early.openBi();
  let hasRandom = false;
  read(recv).then(
    () => (hasRandom = true),
    () => {}
  );
  await send.writeAll(frame({ commit: "" }).subarray(0, 3));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(hasRandom, false);
  early.close(0n, EMPTY);

  // The phone changes its number after it saw the one of the laptop.
  const changed = compare(phone, laptop, { commit: commitOf(newRandom()) });
  assert.equal(await endOf(changed), REFUSED);
  // Two numbers of the laptop are never the same.
  const [one, two] = [await compare(phone, laptop), await compare(phone, laptop)];
  assert.match(one.random, /^[0-9a-f]{32}$/);
  assert.notEqual(one.random, two.random);
  assert.deepEqual(laptop.phones, []);
});

test("bad messages are refused, and show no digits", async (t) => {
  const phone = newPhone(t);
  const good = commitOf("a");
  for (const first of [
    "no JSON",
    {},
    { commit: good.toUpperCase() },
    { commit: good.slice(1) },
    { commit: `${good}\n` },
    { commit: [good] },
    "x".repeat(5000),
  ]) {
    const laptop = await startLaptop(t);
    const connection = await connect(phone, laptop);
    const { send } = await connection.openBi();
    await send.writeAll(frame(first)).catch(() => {});
    assert.equal(await endOf({ connection }), REFUSED, JSON.stringify(first).slice(0, 80));
    assert.deepEqual(laptop.shown, []);
    await laptop.close();
  }
  const laptop = await startLaptop(t);
  for (const random of ["ab", newRandom().toUpperCase(), `${newRandom()} `]) {
    assert.equal(await endOf(compare(phone, laptop, { random })), REFUSED, random);
  }
  assert.deepEqual(laptop.shown, []);
});

// They answer the search with their own ID, and use the real laptop at the same time.
test("somebody in the middle gets other digits on the two screens, and nothing is saved", async (t) => {
  const laptop = await startLaptop(t);
  const phone = newPhone(t);
  const middle = newPhone(t);
  const endpoint = await middle.bind();
  const port = endpoint.boundSockets()[0].split(":").at(-1);
  // They pass on each message unchanged.
  const between = (async () => {
    const fromPhone = await (await (await endpoint.acceptNext()).accept()).connect();
    const left = await fromPhone.acceptBi();
    const right = await (await connect(middle, laptop)).openBi();
    await right.send.writeAll(frame(await read(left.recv)));
    await left.send.writeAll(frame(await read(right.recv)));
    await right.send.writeAll(frame(await read(left.recv)));
    await right.send.writeAll(frame({ name: "Pixel 8" }));
    return right.recv;
  })();
  const pairing = await compare(phone, { id: middle.id, port });
  const answer = await between;
  await waitFor(() => laptop.digits);
  assert.notEqual(pairing.digits, laptop.digits);
  // The name of a stranger must not help them.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(laptop.shown, [{ digits: laptop.digits }]);

  laptop.answerDigits(laptop.digits, false);
  await assert.rejects(read(answer));
  await waitFor(() => !laptop.digits);
  assert.deepEqual(laptop.phones, []);
  assert.deepEqual(laptop.shown.at(-1), { result: "mismatch" });
});

test("a click counts only for the digits that were on the screen", async (t) => {
  const laptop = await startLaptop(t);
  const [phone, stranger] = [newPhone(t), newPhone(t)];
  const first = await compare(phone, laptop);
  await waitFor(() => laptop.digits);
  const seen = laptop.digits;
  first.connection.close(1n, Buffer.from("cancelled"));
  await waitFor(() => laptop.shown.at(-1).result);
  const second = await compare(stranger, laptop);
  await confirm(second);
  await waitFor(() => laptop.digits);
  laptop.answerDigits(seen, true);
  laptop.answerDigits(seen, false);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(laptop.phones, []);
  assert.equal(second.connection.closeReason(), null);
});

test("one phone at a time, but the same phone takes the place of its lost connection", async (t) => {
  const laptop = await startLaptop(t);
  const [phone, other] = [newPhone(t), newPhone(t)];
  const lost = await compare(phone, laptop);
  await waitFor(() => laptop.digits);
  const { digits } = laptop;
  assert.equal(await endOf({ connection: await connect(other, laptop) }), REFUSED);
  assert.equal(laptop.digits, digits);

  const again = await compare(phone, laptop);
  assert.equal(await endOf(lost), REFUSED);
  await waitFor(() => laptop.digits && laptop.digits !== digits);
  assert.equal(laptop.digits, again.digits);
  laptop.answerDigits(again.digits, true);
  await confirm(again);
  await read(again.recv);
  assert.equal(laptop.phones.length, 1);
});

test("5 tries for each QR code, also when they stop early, and the last one may finish", async (t) => {
  const laptop = await startLaptop(t);
  const [phone, stranger] = [newPhone(t), newPhone(t)];
  for (let i = 0; i < 4; i++) {
    const connection = await connect(stranger, laptop);
    const { send, recv } = await connection.openBi();
    await send.writeAll(frame({ commit: commitOf("a") }));
    await read(recv);
    // Before the digits.
    connection.close(1n, Buffer.from("cancelled"));
  }
  assert.match(await findNew(laptop), /^only-whispers\/here-new\/1 /);
  // The laptop refuses the phone until it has seen the end of the last try. That is not a try.
  let last = null;
  while (!last) last = await compare(phone, laptop).catch(() => null);
  assert.equal(await findNew(laptop, SILENT), null, "off, also for the search");
  assert.equal(await endOf({ connection: await connect(stranger, laptop) }), REFUSED);
  await waitFor(() => laptop.digits);
  laptop.answerDigits(last.digits, true);
  await confirm(last);
  await read(last.recv);
  assert.equal(laptop.phones.length, 1);

  // A new QR code gives new tries.
  laptop.pairingLink();
  assert.ok(await findNew(laptop));
  assert.ok((await compare(stranger, laptop)).digits);
});

test("the page says when all tries of a code are used up, and not before", async (t) => {
  const laptop = await startLaptop(t);
  const stranger = newPhone(t);
  let connection;
  for (let i = 0; i < 5; i++) {
    // The same phone takes the place of its last try.
    connection?.close(1n, Buffer.from("cancelled"));
    connection = await connect(stranger, laptop);
    const { send, recv } = await connection.openBi();
    await send.writeAll(frame({ commit: commitOf("a") }));
    await read(recv);
  }
  assert.deepEqual(laptop.shown, [], "the last one can still finish");
  connection.close(1n, Buffer.from("cancelled"));
  await waitFor(() => laptop.shown.length);
  assert.deepEqual(laptop.shown, [{ isOff: true }]);

  // With a new code it starts again. The result of the last try comes before it.
  laptop.pairingLink();
  laptop.shown = [];
  for (let i = 0; i < 5; i++) {
    assert.ok(!laptop.shown.some((state) => state.isOff));
    const pairing = await compare(stranger, laptop);
    await waitFor(() => laptop.digits);
    laptop.answerDigits(pairing.digits, false);
    assert.equal(await endOf(pairing), REFUSED);
    await waitFor(() => !laptop.digits);
  }
  await waitFor(() => laptop.shown.at(-1).isOff);
  assert.deepEqual(laptop.shown.slice(-2), [{ result: "mismatch" }, { isOff: true }]);
});

test("Cancel on the phone after the last message puts the list back", async (t) => {
  const phone = newPhone(t);
  for (const phones of [[], [{ id: phone.id, name: "Old name" }]]) {
    const laptop = await startLaptop(t, { phones });
    const pairing = await compare(phone, laptop);
    await waitFor(() => laptop.digits);
    laptop.answerDigits(pairing.digits, true);
    await confirm(pairing);
    await read(pairing.recv);
    assert.equal(laptop.phones[0].name, "Pixel 8");
    pairing.connection.close(1n, Buffer.from("cancelled"));
    await waitFor(() => laptop.shown.at(-1)?.result);
    assert.deepEqual(laptop.phones, phones);
    assert.deepEqual(laptop.shown.at(-1), { result: "failed" });
    assert.ok(laptop.log.every((entry) => entry.event !== "paired"));
  }
});

test("They don't match also counts after the save, until the phone says its last word", async (t) => {
  const phone = newPhone(t);
  for (const phones of [[], [{ id: phone.id, name: "Old name" }]]) {
    const laptop = await startLaptop(t, { phones });
    const pairing = await compare(phone, laptop);
    await waitFor(() => laptop.digits);
    laptop.answerDigits(pairing.digits, true);
    await confirm(pairing);
    await read(pairing.recv);
    assert.equal(laptop.phones[0].name, "Pixel 8");
    // The page does it when the new phone is on the list. It ends nothing.
    laptop.stopPairing();
    // The phone says nothing more, like somebody in the middle.
    laptop.answerDigits(pairing.digits, false);
    const late = new Promise((resolve) => setTimeout(resolve, 5000, "still open"));
    assert.equal(await Promise.race([endOf(pairing), late]), REFUSED);
    await waitFor(() => laptop.shown.at(-1)?.result);
    assert.deepEqual(laptop.phones, phones);
    assert.deepEqual(laptop.shown.at(-1), { result: "mismatch" });
    assert.ok(
      laptop.log.every((entry) => entry.event === "ready" || entry.event === "pairing_refused")
    );
  }
});

test("They don't match during the save takes the phone back too", async (t) => {
  const { promise: saved, resolve: save } = Promise.withResolvers();
  const laptop = await startLaptop(t, {
    addPhone: async (id, name) => {
      laptop.phones = [{ id, name }];
      await saved;
      return { id };
    },
  });
  const pairing = await compare(newPhone(t), laptop);
  await waitFor(() => laptop.digits);
  laptop.answerDigits(pairing.digits, true);
  await confirm(pairing);
  await waitFor(() => laptop.phones.length);
  laptop.answerDigits(pairing.digits, false);
  save();
  await assert.rejects(read(pairing.recv));
  await waitFor(() => laptop.shown.at(-1)?.result);
  assert.deepEqual(laptop.shown.at(-1), { result: "mismatch" });
  assert.deepEqual(laptop.phones, []);
});

test("They don't match after the last word of the phone changes nothing", async (t) => {
  // The laptop learns late that the connection is closed, so the click surely comes before it.
  const { promise: gate, resolve: goOn } = Promise.withResolvers();
  const { closed } = Connection.prototype;
  t.mock.method(Connection.prototype, "closed", function () {
    return closed.call(this).then(() => gate);
  });
  const ends = laptopEnds(t);
  const laptop = await startLaptop(t);
  const pairing = await compare(newPhone(t), laptop);
  await waitFor(() => laptop.digits);
  laptop.answerDigits(pairing.digits, true);
  await confirm(pairing);
  await read(pairing.recv);
  pairing.connection.close(0n, Buffer.from("paired"));
  await waitFor(() => ends()[0].closeReason() !== null);
  laptop.answerDigits(pairing.digits, false);
  goOn();
  await waitFor(() => !laptop.digits);
  assert.equal(laptop.shown.at(-1), null);
  assert.equal(laptop.phones.length, 1);
});

test("a connection that is lost at the last step keeps the phone, and says it", async (t) => {
  const laptop = await startLaptop(t);
  const pairing = await compare(newPhone(t), laptop);
  await waitFor(() => laptop.digits);
  laptop.answerDigits(pairing.digits, true);
  await confirm(pairing);
  await read(pairing.recv);
  pairing.connection.close(7n, EMPTY);
  await waitFor(() => laptop.shown.at(-1)?.result);
  assert.deepEqual(laptop.shown.at(-1), { result: "unsure" });
  assert.equal(laptop.phones.length, 1);
  assert.ok(laptop.log.some((entry) => entry.event === "pairing_unsure"));
});

test("a connection that is lost before the last message saves nothing", async (t) => {
  const phone = newPhone(t);
  const phones = [{ id: phone.id, name: "Old name" }];
  const { promise: saved, resolve: save } = Promise.withResolvers();
  const ends = laptopEnds(t);
  const laptop = await startLaptop(t, {
    phones,
    addPhone: async (id, name) => {
      laptop.phones = [{ id, name }];
      await saved;
      return { id, old: phones[0] };
    },
  });
  const pairing = await compare(phone, laptop);
  await waitFor(() => laptop.digits);
  laptop.answerDigits(pairing.digits, true);
  await confirm(pairing);
  await waitFor(() => laptop.phones[0].name === "Pixel 8");
  pairing.connection.close(7n, EMPTY);
  await ends()[0].closed();
  save();
  await waitFor(() => laptop.shown.at(-1)?.result);
  assert.deepEqual(laptop.shown.at(-1), { result: "lost" });
  assert.deepEqual(laptop.phones, phones);
});

test("a late end of an old pairing leaves the new digits on the page", async (t) => {
  const laptop = await startLaptop(t);
  const old = await compare(newPhone(t), laptop);
  await waitFor(() => laptop.digits);
  laptop.answerDigits(old.digits, true);
  await confirm(old);
  await read(old.recv);
  laptop.pairingLink();
  const pairing = await compare(newPhone(t), laptop);
  await waitFor(() => laptop.digits === pairing.digits);
  old.connection.close(7n, EMPTY);
  await waitFor(() => laptop.log.some((entry) => entry.event === "pairing_unsure"));
  assert.equal(laptop.digits, pairing.digits);
});

test("a second stream closes the connection, because nobody would read it", async (t) => {
  for (const alpn of [NEAR_ALPN, PAIR_ALPN]) {
    for (const open of ["openBi", "openUni"]) {
      const laptop = await startLaptop(t);
      const connection = await connect(newPhone(t), laptop, alpn);
      const { send } = await connection.openBi();
      await send.writeAll(frame({ commit: commitOf(newRandom()) }).subarray(0, 10));
      const more = await connection[open]();
      await (more.send ?? more).writeAll(Buffer.alloc(1));
      await connection.closed();
      assert.equal(connection.closeReason(), "closed by peer: one stream (code 1)", open);
      await laptop.close();
    }
  }
});

test("before the last step nothing is saved, and the page says why", async (t) => {
  for (const [name, stop, result] of [
    [
      "they don't match, on the phone",
      (p) => p.connection.close(1n, Buffer.from("cancelled")),
      "failed",
    ],
    [
      "they don't match, on the laptop",
      (p, laptop) => laptop.answerDigits(p.digits, false),
      "mismatch",
    ],
    ["the connection is lost", (p) => p.connection.close(7n, EMPTY), "lost"],
    [
      "the last message is wrong",
      async (p, laptop) => {
        laptop.answerDigits(p.digits, true);
        await p.send.writeAll(frame("no JSON"));
      },
      "failed",
    ],
    [
      "Cancel after the tap on the phone",
      async (p) => {
        await confirm(p);
        await new Promise((resolve) => setTimeout(resolve, 200));
        p.connection.close(1n, Buffer.from("cancelled"));
      },
      "failed",
    ],
    ["the page is closed", (_p, laptop) => laptop.stopPairing(), null],
    ["a new QR code", (_p, laptop) => laptop.pairingLink(), null],
  ]) {
    const laptop = await startLaptop(t);
    const pairing = await compare(newPhone(t), laptop);
    await waitFor(() => laptop.digits);
    await stop(pairing, laptop);
    await pairing.connection.closed();
    await waitFor(() => !laptop.digits);
    assert.deepEqual(laptop.shown.at(-1), result && { result }, name);
    // A late click does nothing.
    laptop.answerDigits(pairing.digits, true);
    assert.deepEqual(laptop.phones, [], name);
    await laptop.close();
  }
});

test("a phone that cannot be saved is refused, and gets no name", async (t) => {
  const laptop = await startLaptop(t, {
    addPhone: async () => {
      throw new Error("disk full");
    },
  });
  const pairing = await compare(newPhone(t), laptop);
  await waitFor(() => laptop.digits);
  laptop.answerDigits(pairing.digits, true);
  await confirm(pairing);
  await assert.rejects(read(pairing.recv));
  assert.equal(await endOf(pairing), REFUSED);
  assert.deepEqual(laptop.shown.at(-1), { result: "failed" });
});

test("the QR code and pairing nearby share one page and one clock", async (t) => {
  const phone = newPhone(t);
  const closed = await startLaptop(t, { isOpen: false });
  assert.equal(await findNew(closed, SILENT), null);
  assert.equal(await endOf({ connection: await connect(phone, closed) }), REFUSED);

  const laptop = await startLaptop(t);
  const running = await compare(phone, laptop);
  await waitFor(() => laptop.digits);
  laptop.now += 5 * 60_000;
  assert.equal(await findNew(laptop, SILENT), null);
  assert.equal(await endOf({ connection: await connect(newPhone(t), laptop) }), REFUSED);
  laptop.answerDigits(running.digits, true);
  await confirm(running);
  await read(running.recv);
  assert.equal(laptop.phones.length, 1, "a comparison that has started may finish");

  // A phone that pairs with the QR code ends the comparison.
  const both = await startLaptop(t);
  const open = await compare(phone, both);
  const scanner = newPhone(t);
  const connection = await connect(scanner, both, PAIR_ALPN);
  const { send, recv } = await connection.openBi();
  await send.writeAll(frame({ code: both.code, name: "Scanner" }));
  await recv.readToEnd(4096);
  assert.equal(await endOf(open), REFUSED);
  assert.equal(both.phones.length, 1);
  assert.equal(both.shown.at(-1), null);
});

test("only a search from the own networks gets the ID and the name", async (t) => {
  const lan = { family: "IPv4", address: "192.0.2.5", cidr: "192.0.2.5/24" };
  const own = { family: "IPv4", address: "127.0.0.1", cidr: "127.0.0.1/8" };
  let networks = { lan: [lan] };
  const laptop = await startLaptop(t, {
    name: "Büro\nPC <b>",
    networkInterfaces: () => networks,
  });
  assert.equal(await findNew(laptop, SILENT), null);
  networks = { own: [own] };
  // The laptop reads its networks once a second.
  assert.equal(
    await findNew(laptop),
    `only-whispers/here-new/1 ${laptop.id} ${laptop.port} BüroPC <b>`
  );
  assert.equal(await search("only-whispers/find-new/2", laptop.findPort, SILENT), null);
});

test("each step has its time", async (t) => {
  const [slow, silent] = [newPhone(t), newPhone(t)];
  const ends = laptopEnds(t);
  const laptop = await startLaptop(t);
  // iroh itself uses other clocks.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const turns = async () => {
    const end = performance.now() + 200;
    await waitFor(() => performance.now() > end);
  };
  const quiet = await connect(silent, laptop);
  // Its time starts when the laptop waits for the message.
  await waitFor(() => ends().length);
  t.mock.timers.tick(9999);
  await turns();
  assert.equal(quiet.closeReason(), null);
  t.mock.timers.tick(1);
  assert.equal(await endOf({ connection: quiet }), REFUSED);

  const pairing = await compare(slow, laptop);
  await waitFor(() => laptop.digits);
  await confirm(pairing);
  await turns();
  t.mock.timers.tick(119_999);
  await turns();
  assert.equal(pairing.connection.closeReason(), null);
  t.mock.timers.tick(1);
  assert.equal(await endOf(pairing), REFUSED);
  assert.deepEqual(laptop.shown.at(-1), { result: "failed" });
  assert.deepEqual(laptop.phones, []);
});

test("the log has no digits, names, IDs or addresses", async (t) => {
  const laptop = await startLaptop(t);
  const phone = newPhone(t);
  const pairing = await compare(phone, laptop);
  await waitFor(() => laptop.digits);
  const { digits } = pairing;
  laptop.answerDigits(digits, true);
  await confirm(pairing);
  await read(pairing.recv);
  pairing.connection.close(0n, Buffer.from("paired"));
  await waitFor(() => laptop.log.some((entry) => entry.event === "paired"));
  assert.deepEqual(
    laptop.log.filter((entry) => entry.event !== "ready"),
    [{ event: "paired" }]
  );
});
