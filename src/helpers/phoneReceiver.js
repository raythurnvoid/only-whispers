// Pairs phones and takes their dictations over iroh. The rules are in CONTRACT.md of the
// only-whispers-mobile repo: what the phone sends, who may connect, and what a log may hold.
// It runs in its own process (phoneReceiverProcess.js).
const { createHash, randomBytes } = require("node:crypto");
const { createSocket } = require("node:dgram");
const { once } = require("node:events");
const os = require("node:os");
const { BlockList, isIPv4 } = require("node:net");
const { setImmediate: nextTurn, setTimeout: delay } = require("node:timers/promises");
const {
  nearAddresses,
  nearNetworks,
  sharedAddress,
  tailscaleAddress,
  phoneRoute,
} = require("./phoneNetworks");
const { MAX_FRAME, parseMessage, dictationReply } = require("./phoneLibraryWire");
const { createLibrary, inTime } = require("./phoneLibraryWireStream");

const ALPN = Buffer.from("only-whispers/dictation/1");
const PAIR_ALPN = Buffer.from("only-whispers/pair/1");
const NEAR_ALPN = Buffer.from("only-whispers/pair-near/1");
const LIBRARY_ALPN = Buffer.from("only-whispers/library/1");
const FIND_PORT = 42159;
// The first free one. The firewall rule names all of them.
const PORTS = [42158, 42160, 42161, 42162, 42163, 42164, 42165, 42166, 42167];
const CODE_MS = 5 * 60_000;
const CONNECT_MS = 5000;
const MESSAGE_MS = 10_000;
const CLOSE_MS = 5000;
// Pairing nearby: 5 tries for each QR code, so a stranger can guess the 6 digits only 5 times.
const MAX_TRIES = 5;
const COMPARE_MS = 120_000;
// So long iroh can need to see that a connection is lost.
const LOST_MS = 35_000;
const MAX_NAME = 60;
const MAX_HEADER = 4096;
// 10 minutes of 16 kHz, 16-bit, mono sound.
const MAX_AUDIO = 10 * 60 * 32000;
// 0.1 s of sound. Each part is work for the app, and a phone can send single bytes.
const PART_BYTES = 3200;
// Strangers can connect too, until the app knows their ID.
const MAX_UNKNOWN = 20;
const MAX_FROM_ONE_ADDRESS = 3;
// For each phone. The last one can still get its text when the user starts a new one.
const MAX_DICTATIONS = 2;
// Its dictations, and lost connections that iroh has not seen yet.
const MAX_CONNECTIONS = 10;
const STRANGER_LOG_MS = 60_000;
const NETWORKS_MS = 1000;
// The check if iroh still listens. A very busy PC can miss one answer, but not three.
const PORT_CHECK = { everyMs: 15_000, answerMs: 2000 };
const PORT_TRIES = 3;
// A QUIC packet with an unknown version. iroh answers it at once, and no connection sees it.
const QUESTION = Buffer.concat([
  Buffer.from([0xc0, 0x0a, 0x0a, 0x0a, 0x0a, 8]),
  Buffer.alloc(8, 1),
  Buffer.from([8]),
  Buffer.alloc(8, 2),
  Buffer.alloc(7),
]);

// phones: paired peers and generations. addPhone saves a new one and calls setPhones.
// takeBackPhone() gets what addPhone() gave and undoes it.
// showNear() is for pairing nearby: { digits } to compare, { result } when it did not work, or null.
// { isOff: true } comes when all tries of a code are used up. It leaves the digits and the result.
// startDictation() gives { write(sound), finish(), end(isCancelled) }. finish() gives the answer for
// the phone. end() comes when the connection is gone.
// onDeaf() comes when iroh has lost its port. Only a new process helps.
async function startReceiver({
  secretKey,
  name,
  relay,
  phones,
  addPhone,
  takeBackPhone,
  confirmPhone,
  showNear,
  startDictation,
  library,
  libraryClose,
  log,
  onDeaf,
  ports = PORTS,
  findPort = FIND_PORT,
  portCheck = PORT_CHECK,
  now = Date.now,
  networkInterfaces,
  platform = process.platform,
  tailscaleOnly = null,
}) {
  const iroh = loadIroh();

  function bind(port) {
    const builder = iroh.Endpoint.builder();
    // No servers of the iroh company.
    iroh.presetMinimal(builder);
    if (relay && !tailscaleOnly) {
      const relays = iroh.RelayMap.empty();
      relays.insert({ url: relay });
      builder.relayMode(iroh.RelayMode.custom(relays));
    }
    builder.secretKey(secretKey);
    builder.alpns(
      tailscaleOnly ? [ALPN, LIBRARY_ALPN] : [ALPN, PAIR_ALPN, NEAR_ALPN, LIBRARY_ALPN]
    );
    builder.bindAddr(`${tailscaleOnly ?? "0.0.0.0"}:${port}`);
    // Without this, iroh also opens a port on every IPv6 address, and no phone uses it. A PC without
    // IPv6 does not have this address.
    const own = Object.values(os.networkInterfaces()).flat();
    if (own.some((item) => item.address === "::1")) builder.bindAddr("[::1]:0");
    return builder.bind();
  }

  let endpoint, port;
  for (port of ports) {
    endpoint = await bind(port).catch(() => null);
    if (endpoint) break;
  }
  if (!endpoint)
    throw Object.assign(new Error("All phone ports are busy."), { code: "PORTS_BUSY" });
  const id = endpoint.id().toString();

  // The code in the QR code on the screen. It is only in memory.
  let code = null;
  const isValid = () => code !== null && now() < code.until;
  // The way without the QR code works only while there is one.
  const isNearOn = () => isValid() && code.tries < MAX_TRIES;
  // The phone that pairs nearby now. Only one at a time.
  let near = null;
  // The one whose digits or result are on the page.
  let shown = null;

  const finder =
    !tailscaleOnly &&
    (await answerSearches(findPort, (search, address) => {
      let answer = null;
      if (search === `only-whispers/find/1 ${id}`) answer = `only-whispers/here/1 ${id} ${port}`;
      if (search === "only-whispers/find-new/1" && isNearOn()) {
        answer = `only-whispers/here-new/1 ${id} ${port} ${cleanName(name)}`;
      }
      // The text comes first: the list of the networks can need time.
      return answer && !sharedAddress(address) && isNear(address) ? answer : null;
    }).catch(() => {
      log({ event: "search_port_busy" });
      return null;
    }));
  const phoneMap = (list) =>
    new Map(
      list.map((item) => (typeof item === "string" ? [item, { peer: item }] : [item.peer, item]))
    );
  let paired = phoneMap(phones);
  // Closing control must interrupt even a blocked write on a separate take connection.
  const replies = new Map();
  // Only encrypted replies to a verified phone may carry the second route.
  function withRoute(reply) {
    const ip = tailscaleAddress(networkInterfaces, platform);
    return ip ? { ...reply, tailscale: `${ip}:${port}` } : reply;
  }
  const streams = createLibrary(
    async (context, request, bytes) => {
      const reply = await library(context, request, bytes);
      return request.op === "hello" && reply?.version === 1 ? withRoute(reply) : reply;
    },
    (context) => {
      for (const [connection, control] of replies) {
        if (control === context.connection && connection.closeReason() === null)
          connection.close(0n, Buffer.alloc(0));
      }
      libraryClose(context);
    }
  );
  // The open connections of paired phones, each with the ID of its phone.
  const open = new Map();
  // The phones of the running dictations.
  const dictating = [];
  // The dictations after Stop whose phone does not have the answer yet.
  let answering = 0;
  // The addresses of the connections that have no ID yet.
  const unknown = [];
  const lastLogs = {};

  // Strangers cannot push the other lines out of the log.
  function logStranger(event) {
    if (now() - lastLogs[event] < STRANGER_LOG_MS) return;
    lastLogs[event] = now();
    log({ event });
  }

  // A rule of Windows can let every address in. So only devices in the networks of this PC get an
  // answer.
  let networks, networksAt;
  function isNear(address) {
    // Windows needs about 10 ms for the list, and a stranger can send many packets.
    if (!networks || performance.now() - networksAt > NETWORKS_MS) {
      networksAt = performance.now();
      networks = new BlockList();
      for (const { address: own, cidr } of nearNetworks(networkInterfaces)) {
        networks.addSubnet(own, Number(cidr.split("/")[1]));
      }
    }
    return isIPv4(address) && networks.check(address);
  }
  // With the addresses in all networks of now, so the phone needs no search in any of them.
  const ticket = () => {
    const addresses = nearAddresses(networkInterfaces).map((address) => `${address}:${port}`);
    const own = new iroh.EndpointAddr(endpoint.id(), relay || null, addresses);
    return iroh.EndpointTicket.fromAddr(own).toString();
  };

  // The connection, when its phone may dictate.
  async function admit(incoming, route) {
    const connecting = incoming.accept().then((accepting) => accepting.connect());
    const connection = await inTime(connecting, CONNECT_MS).catch((error) => {
      connecting.then((late) => late.close(1n, Buffer.from("late"))).catch(() => {});
      throw error;
    });
    // iroh has proved that the phone holds the secret key of this ID.
    const phone = connection.remoteId().toString();
    const alpn = connection.alpn();
    if (route === "local" && PAIR_ALPN.equals(alpn)) await pair(connection, phone);
    else if (route === "local" && NEAR_ALPN.equals(alpn)) await pairNear(connection, phone);
    else if (!paired.has(phone) || !(ALPN.equals(alpn) || LIBRARY_ALPN.equals(alpn)))
      refuse(connection);
    else if (count([...open.values()], phone) >= MAX_CONNECTIONS) {
      connection.close(1n, Buffer.from("too many"));
    } else {
      const identity = paired.get(phone);
      const item = LIBRARY_ALPN.equals(alpn) && streams.admit(connection, identity);
      if (item === null) {
        connection.close(1n, Buffer.from("too many"));
        return null;
      }
      open.set(connection, phone);
      connection.closed().finally(() => open.delete(connection));
      return { connection, identity, item };
    }
    return null;
  }

  async function serve(incoming) {
    const { kind, addr, endpointId } = await incoming.remoteAddr();
    const address = kind === "ip" ? hostOf(addr) : endpointId;
    let route;
    if (kind === "ip") {
      const local = await incoming.localAddr();
      const own = sharedAddress(address) ? tailscaleAddress(networkInterfaces, platform) : null;
      if (local.kind === "ip") route = phoneRoute(address, local.addr, own, tailscaleOnly, isNear);
    } else if (kind === "relay" && relay && !tailscaleOnly) route = "relay";
    if (!route) return incoming.ignore();
    // The address can be false until its device has answered once, and false ones would take every
    // place. Not for each phone: with two networks at once this question can end its connection.
    const isCrowded = unknown.includes(address) || unknown.length >= MAX_UNKNOWN / 2;
    if (isCrowded && !(await incoming.remoteAddrValidated())) return incoming.retry();
    if (unknown.length >= MAX_UNKNOWN || count(unknown, address) >= MAX_FROM_ONE_ADDRESS) {
      return incoming.refuse();
    }
    unknown.push(address);
    const admitted = await admit(incoming, route).finally(() => remove(unknown, address));
    if (!admitted) return;
    const { connection, identity, item } = admitted;
    const phone = identity.peer;
    log({ event: "connected", path: pathOf(connection) });
    // Nobody would read a second stream, and it would fill the memory.
    const closeIt = () => connection.close(1n, Buffer.from("one stream"));
    connection.acceptUni().then(closeIt, () => {});
    const stream = await inTime(connection.acceptBi(), CONNECT_MS).catch(() => null);
    if (!stream) return connection.close(1n, Buffer.from("late"));
    connection.acceptBi().then(closeIt, () => {});
    // The user can remove the phone while its connection is open.
    if (!paired.has(phone) || paired.get(phone).pairing !== identity.pairing)
      return refuse(connection);
    if (item) return streams.serve(item, stream);
    dictating.push(phone);
    const isBusy = count(dictating, phone) > MAX_DICTATIONS;
    await takeDictation(connection, stream, isBusy, identity, route).finally(() =>
      remove(dictating, phone)
    );
  }

  function refuse(connection) {
    logStranger("refused");
    connection.close(403n, Buffer.from("unknown device"));
  }

  // Every device can call this. So it reads nothing when no QR code is on the screen.
  async function pair(connection, phone) {
    const { send, message } =
      (isValid() && (await inTime(readPairing(connection), MESSAGE_MS).catch(() => null))) || {};
    if (!isValid() || message?.code !== code.text) {
      logStranger("pairing_refused");
      return connection.close(403n, Buffer.from("code not valid"));
    }
    // It works only once.
    code = null;
    near?.end(null);
    try {
      await addPhone(phone, cleanName(message.name));
    } catch (error) {
      connection.close(1n, Buffer.from("failed"));
      throw error;
    }
    log({ event: "paired" });
    await send.writeAll(Buffer.from(JSON.stringify(withRoute({ name: cleanName(name) }))));
    await send.finish();
    // The phone closes it when it has the answer.
    await connection.closed();
  }

  // Both screens show the same 6 digits, and the user confirms on both. The digits come from the IDs
  // of both ends and from two random numbers, and nobody can choose their number after they saw the
  // other one. So with somebody in the middle the two screens show different digits.
  async function pairNear(connection, phone) {
    // The same phone comes back before iroh sees that its last connection is lost.
    if (near?.phone === phone) near.end(null);
    if (near || !isNearOn()) return refuseNear(connection);
    const { promise: confirmed, resolve: confirm } = Promise.withResolvers();
    const { promise: ended, reject } = Promise.withResolvers();
    ended.catch(() => {});
    const current = {
      phone,
      digits: null,
      confirm,
      end(result) {
        if (near === current) near = null;
        reject(Object.assign(new Error("ended"), { result }));
      },
      // This counts until the last word of the phone: somebody in the middle confirms at once, and
      // can hold the connection open after it.
      mismatch() {
        current.isMismatch = true;
        current.end();
        // A close here could take the place of the last word.
        if (connection.closeReason() === null) refuseNear(connection);
      },
      // The end can come late, when the page already shows the next one.
      show: (state) => shown === current && showNear(state),
    };
    near = current;
    connection.closed().then(() => reject(new Error("closed")));
    const step = (work, ms) => inTime(Promise.race([work, ended]), ms);
    try {
      const { send, recv, message } = await step(readPairing(connection), MESSAGE_MS);
      if (!isNearOn() || !isHex(message.commit, 64)) throw new Error("bad message");
      // Here and not at the end: a stranger could stop each try before the end.
      code.tries++;
      const own = randomBytes(16).toString("hex");
      await step(send.writeAll(frame({ random: own })), MESSAGE_MS);
      const { random } = await step(readMessage(recv), MESSAGE_MS);
      if (!isHex(random, 32) || sha256(random).toString("hex") !== message.commit) {
        throw new Error("bad message");
      }
      current.digits = digitsOf(phone, id, random, own);
      shown = current;
      showNear({ digits: current.digits });
      const last = Promise.all([readMessage(recv), confirmed]);
      const [{ name: phoneName }] = await step(last, COMPARE_MS);
      // It works only once. From here on only the phone and "They don't match" stop it.
      code = null;
      const added = await addPhone(phone, cleanName(phoneName), true);
      if (connection.closeReason() !== null) {
        // Without the last message the phone has not saved this PC.
        await takeBackPhone(added);
        throw new Error("closed");
      }
      await finishNear(connection, send, current, added);
    } catch (error) {
      // Nobody here knows why the phone cancelled.
      const isLost = connection.closeReason() !== null && !isCancelled(connection);
      const { result = current.isMismatch ? "mismatch" : isLost ? "lost" : "failed" } = error;
      refuseNear(connection);
      current.show(result && { result });
    } finally {
      if (near === current) near = null;
      // The user would wait for nothing. A stranger can use up the tries.
      if (!near && isValid() && !isNearOn()) showNear({ isOff: true });
    }
  }

  // The phone is saved here. It saves this PC when it has the last message, and then says "paired".
  async function finishNear(connection, send, current, added) {
    const last = send.writeAll(frame(withRoute({ name: cleanName(name), ticket: ticket() })));
    await last.then(() => send.finish()).catch(() => {});
    await inTime(connection.closed(), LOST_MS).catch(() => connection.close(0n, Buffer.alloc(0)));
    if (connection.closeReason() === "closed by peer: paired (code 0)") {
      await confirmPhone?.(added);
      log({ event: "paired" });
      current.show(null);
    } else if (current.isMismatch || isCancelled(connection)) {
      logStranger("pairing_refused");
      await takeBackPhone(added);
      current.show({ result: current.isMismatch ? "mismatch" : "failed" });
    } else {
      // Nobody knows if the phone has the last message, and the user has confirmed it on both sides.
      await confirmPhone?.(added);
      log({ event: "pairing_unsure" });
      current.show({ result: "unsure" });
    }
  }

  function refuseNear(connection) {
    logStranger("pairing_refused");
    connection.close(403n, Buffer.from("not paired"));
  }

  async function takeDictation(connection, { send, recv }, isBusy, identity, route) {
    const started = performance.now();
    let audioBytes = 0;
    const details = () => ({
      path: pathOf(connection),
      audioBytes,
      ms: Math.round(performance.now() - started),
    });
    let dictation, reply, header, control;
    let sound = Buffer.alloc(0);
    try {
      header = await inTime(readHeader(recv), MESSAGE_MS);
      if (header?.origin === "app") control = streams.control(identity.peer);
      if (isBusy) reply = { error: "busy" };
      else if (!header) reply = { error: "failed" };
      else if (header.op === "libraryInfo") reply = { library: [1] };
      else if (header.op === "routeInfo") reply = withRoute({ library: [1], route });
      else if (header.origin === "app" && !control) reply = { error: "failed" };
      else {
        dictation = await startDictation({
          ...identity,
          ...header,
          ...(header.replyParts && { control: control.context.connection }),
        });
        if (!dictation) reply = { error: "failed" };
      }
      for (;;) {
        const part = Buffer.from(await recv.read(65_536));
        if (!part.length) break;
        audioBytes += part.length;
        // After an error it reads on and keeps nothing. The phone reads the answer only after Stop,
        // and it hangs when nobody takes its sound.
        if (reply) {
          if (reply.library) reply = { error: "failed" };
          continue;
        }
        if (audioBytes <= MAX_AUDIO) {
          sound = Buffer.concat([sound, part]);
          if (sound.length < PART_BYTES) continue;
          await dictation.write(sound);
          sound = Buffer.alloc(0);
        } else {
          reply = { error: "too_long" };
          dictation.end(true);
          dictation = null;
        }
      }
    } catch {
      // Before Stop, a lost connection is a Cancel too.
      dictation?.end(true);
      log({ event: "cancelled", ...details() });
      // It can also be half a message, and then the phone waits for an answer.
      return deliver(send, { error: "failed" });
    }
    const stopped = performance.now();
    answering++;
    if (!reply) {
      if (sound.length) await dictation.write(sound);
      // The user tapped Stop, so from here on the text must not get lost with the connection.
      // finish() saves it in the history. Only a Cancel deletes it again.
      const closed = connection.closed().then(() => dictation.end(isCancelled(connection)));
      reply = await dictation.finish().catch(() => ({ error: "failed" }));
      if (connection.closeReason() !== null) await closed;
    }
    if (header?.origin === "app" && !reply.parts && reply.stored === undefined) {
      reply = { ...reply, id: header.id, stored: false, saveReason: "failed" };
    }
    const live = () =>
      !isClosed &&
      connection.closeReason() === null &&
      control.socket.closeReason() === null &&
      streams.control(identity.peer) === control &&
      paired.get(identity.peer)?.generation === identity.generation &&
      paired.get(identity.peer)?.pairing === identity.pairing;
    const bound = header?.replyParts === 1 && control;
    if (bound) replies.set(connection, control.context.connection);
    if (header?.origin === "keyboard" && !reply.error) {
      const offered = withRoute(reply);
      if (dictationReply(offered) === offered) reply = offered;
    }
    const isDelivered = bound
      ? await deliverAppReply(send, reply, dictation, header.id, control, live)
      : !reply.parts && (await deliver(send, reply));
    replies.delete(connection);
    if (bound && !isDelivered && connection.closeReason() === null)
      connection.close(0n, Buffer.alloc(0));
    answering--;
    const entry = { ...details(), answerMs: Math.round(performance.now() - stopped) };
    // The phone closes right after the answer. Only then it is clear if the user tapped Cancel.
    await inTime(connection.closed(), isDelivered ? CLOSE_MS : LOST_MS).catch(() =>
      connection.close(0n, Buffer.alloc(0))
    );
    if (isCancelled(connection)) entry.event = "cancelled";
    else if (reply.error) entry.event = reply.error === "no_speech" ? "no_speech" : "failed";
    else entry.event = isDelivered ? "answered" : "kept";
    log(entry);
  }

  async function deliverAppReply(send, reply, dictation, id, control, live) {
    try {
      for (let n = 0; live(); n++) {
        let data;
        let last = true;
        if (reply.parts) {
          const part = await inTime(dictation.replyPart(), MESSAGE_MS);
          if (!live() || part.id !== id || part.n !== n || !part.text) return false;
          data = frame(part);
          if (data.length > 4 + MAX_FRAME) return false;
          last = part.last;
        } else data = replyBytes(reply);
        // A single JSON reply can also need several writes. Give the acknowledgement its own time.
        await streams.writeReplyPart(control, send, data, live);
        if (!live()) return false;
        if (last) {
          await inTime(send.finish(), MESSAGE_MS);
          if (!live()) return false;
          return (await inTime(send.stopped(), MESSAGE_MS)) === null;
        }
      }
    } catch {
      // Never append a normal error reply to an incomplete transcript.
    }
    return false;
  }

  // "refused" means that this PC is not on the list of the relay.
  async function logRelay() {
    let state = relay && !tailscaleOnly ? "no_connection" : "off";
    for (let tries = 0; state === "no_connection" && tries < 20; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const [status] = endpoint.homeRelayStatus();
      if (status?.isConnected) state = "connected";
      else if (status?.authDeniedReason) state = "refused";
    }
    log({ event: "ready", relay: state });
  }

  const accepting = (async () => {
    for (;;) {
      const incoming = await endpoint.acceptNext();
      if (!incoming) return;
      // No reason in the log: an error message can hold parts of the data.
      serve(incoming).catch(() => logStranger("failed"));
    }
  })();

  void logRelay().catch(() => {});

  // After a larger network change iroh closes its port and opens it again. When that fails, for
  // example because Windows still holds the port, iroh tries again only after the next larger change
  // (n0-computer/net-tools issue 200).
  let isClosed = false;
  async function watchPort() {
    let hasAnswered = false;
    while (!isClosed) {
      let misses = 0;
      while (misses < PORT_TRIES && !(await isListening(port, portCheck.answerMs))) misses++;
      // open: dictations. unknown: connections that still start or pair.
      const isUsed = open.size || unknown.length || isValid();
      if (misses < PORT_TRIES) hasAnswered = true;
      // Without any answer since the start, the check itself does not work on this PC.
      else if (hasAnswered && !isUsed && !isClosed) {
        log({ event: "deaf" });
        return onDeaf();
      }
      await delay(portCheck.everyMs, undefined, { ref: false });
    }
  }
  if (!tailscaleOnly) void watchPort();

  return {
    id,
    port,
    // The text for a new QR code. The last one stops working.
    pairingLink() {
      near?.end(null);
      code = { text: randomBytes(16).toString("hex"), until: now() + CODE_MS, tries: 0 };
      return { link: `onlywhispers://pair#${ticket()}.${code.text}`, until: code.until };
    },
    stopPairing() {
      code = null;
      near?.end(null);
    },
    // A click counts only for the digits that were on the screen. Others can come at the same moment.
    answerDigits(digits, isEqual) {
      if (shown?.digits !== digits) return;
      if (isEqual) shown.confirm();
      else shown.mismatch();
    },
    // A phone that is not on the new list loses its connections at once.
    setPhones(list) {
      const before = paired;
      paired = phoneMap(list);
      for (const [connection, phone] of open) {
        if (!paired.has(phone) || paired.get(phone).pairing !== before.get(phone)?.pairing) {
          refuse(connection);
        }
      }
      streams.revoke(paired);
    },
    closeLibrary: streams.close,
    async close() {
      isClosed = true;
      for (const connection of replies.keys()) connection.close(0n, Buffer.alloc(0));
      if (finder) finder.close();
      // When the app closes, the last answers still go out.
      for (let tries = 0; answering && tries < 50; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await endpoint.close();
      await accepting;
    },
  };
}

function loadIroh() {
  try {
    return require("@number0/iroh");
  } catch (error) {
    throw Object.assign(error, { code: "NO_NETWORK_LIBRARY" });
  }
}

function replyBytes(reply) {
  return Buffer.from(JSON.stringify(dictationReply(reply)));
}

// True when the phone has the whole answer.
async function deliver(send, reply) {
  try {
    const sent = send
      .writeAll(replyBytes(reply))
      .then(() => send.finish())
      .then(() => send.stopped());
    return (await inTime(sent, MESSAGE_MS)) === null;
  } catch {
    return false;
  }
}

// Cancel after Stop: the phone closes with this word and code 1. A lost connection has another reason.
const isCancelled = (connection) =>
  connection.closeReason() === "closed by peer: cancelled (code 1)";

async function readMessage(recv) {
  const size = Buffer.from(await recv.readExact(4)).readUInt32BE();
  if (size > MAX_HEADER) return null;
  const bytes = Buffer.from(await recv.readExact(size));
  try {
    return parseMessage(bytes);
  } catch {
    return null;
  }
}

async function readPairing(connection) {
  // The phone opens only one stream. More of them would fill the memory, since nobody reads them.
  const refuse = () => connection.close(1n, Buffer.from("one stream"));
  connection.acceptUni().then(refuse, () => {});
  const { send, recv } = await connection.acceptBi();
  connection.acceptBi().then(refuse, () => {});
  return { send, recv, message: await readMessage(recv) };
}

function frame(message) {
  const body = Buffer.from(JSON.stringify(message));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([size, body]);
}

const sha256 = (text) => createHash("sha256").update(text).digest();
const isHex = (text, length) =>
  typeof text === "string" && text.length === length && /^[0-9a-f]+$/.test(text);

function digitsOf(phone, laptop, phoneRandom, laptopRandom) {
  const parts = ["only-whispers/pair-near/1", phone, laptop, phoneRandom, laptopRandom];
  return String(sha256(parts.join(" ")).readUInt32BE() % 1_000_000).padStart(6, "0");
}

async function readHeader(recv) {
  const header = (await readMessage(recv)) ?? {};
  const { v, audio, rate, channels, op, origin, id, test } = header;
  if (v !== 1) return null;
  if (op === "libraryInfo" || op === "routeInfo")
    return Object.keys(header).length === 2 ? { op } : null;
  if (audio !== "pcm_s16le" || rate !== 16000 || channels !== 1) return null;
  if (origin === "app") {
    if (!isHex(id, 32) || test !== undefined) return null;
    return { origin, id, ...(header.replyParts === 1 && { replyParts: 1 }) };
  }
  return { origin: "keyboard", test: test === true };
}

// "192.168.1.5:42158" without the port.
const hostOf = (address) => address.slice(0, address.lastIndexOf(":"));
const count = (list, value) => list.filter((item) => item === value).length;
const remove = (list, value) => list.splice(list.indexOf(value), 1);

// The name comes from another device.
function cleanName(name) {
  const text = String(name ?? "")
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")
    .trim();
  return [...text].slice(0, MAX_NAME).join("") || "No name";
}

// The phone asks the whole network for the laptop with this ID, or for each one that pairs now. The
// phone does not trust the answer: iroh checks the key of the laptop after it.
async function answerSearches(findPort, answerTo) {
  const socket = createSocket("udp4");
  socket.on("message", (message, phone) => {
    const answer = answerTo(message.toString(), phone.address);
    // Port 0 is not a real sender, and an answer to it throws.
    if (answer && phone.port) socket.send(answer, phone.port, phone.address, () => {});
  });
  await new Promise((resolve, reject) => {
    socket.once("error", reject).bind(findPort, "0.0.0.0", resolve);
  });
  // A network that goes away must not stop the app.
  socket.on("error", () => {});
  return socket;
}

async function isListening(port, answerMs) {
  const socket = createSocket("udp4");
  const answer = once(socket, "message").then(() => true);
  // On a busy PC the time can be over before Node reads an answer that is there already. The
  // setImmediate lets Node read it first.
  const noAnswer = delay(answerMs, false, { ref: false }).then((value) => nextTurn(value));
  // Only on this PC, so Windows Firewall does not ask about it.
  socket.bind(0, "127.0.0.1");
  socket.send(QUESTION, port, "127.0.0.1", () => {});
  // An error says nothing about iroh, for example when this PC has no free UDP port for the question.
  const result = await Promise.race([answer, noAnswer]).catch(() => true);
  socket.close();
  return result;
}

// "direct" or "relay" with the round trip time. No address, because the log must not hold one.
function pathOf(connection) {
  const path = connection.paths().find((item) => item.isSelected);
  return path ? `${path.isRelay ? "relay" : "direct"} ${Math.round(path.rttMs)}ms` : "none";
}

// The messages of phoneReceiverProcess.js: { name, args }, with an id when an answer must come back.
function runAsProcess() {
  let receiver;
  let lastId = 0;
  const waiting = new Map();
  const tell = (name, ...args) => process.send({ name, args });
  const ask = (name, ...args) =>
    new Promise((resolve, reject) => {
      waiting.set(++lastId, {
        resolve,
        reject,
        connection: name === "library" && args[0].connection,
      });
      process.send({ id: lastId, name, args });
    });
  const actions = {
    async start(options) {
      receiver = await startReceiver({
        ...options,
        log: (entry) => tell("log", entry),
        addPhone: (id, name, pending) => ask("addPhone", id, name, pending),
        takeBackPhone: (added) => ask("takeBackPhone", added),
        confirmPhone: (added) => ask("confirmPhone", added),
        showNear: (state) => tell("showNear", state),
        onDeaf: () => tell("onDeaf"),
        library: (context, request, bytes) => ask("library", context, request, bytes),
        libraryClose: (context) => {
          for (const [id, pending] of waiting) {
            if (pending.connection !== context.connection) continue;
            waiting.delete(id);
            pending.reject(new Error("closed"));
          }
          tell("libraryClose", context);
        },
        startDictation: async (context) => {
          const dictation = ++lastId;
          if (!(await ask("startDictation", dictation, context))) return null;
          return {
            write: (part) => ask("write", dictation, part),
            finish: () => ask("finish", dictation),
            replyPart: () => ask("replyPart", dictation),
            end: (isCancelled) => tell("end", dictation, isCancelled),
          };
        },
      });
      return { id: receiver.id, port: receiver.port };
    },
    pairingLink: () => receiver.pairingLink(),
    stopPairing: () => receiver.stopPairing(),
    answerDigits: (digits, isEqual) => receiver.answerDigits(digits, isEqual),
    setPhones: (ids) => receiver.setPhones(ids),
    closeLibrary: (connection) => receiver.closeLibrary(connection),
    // The end of the process frees the ports. iroh itself does that only when JavaScript
    // drops its objects, and nobody knows when.
    async close() {
      await receiver?.close();
      process.exit();
    },
  };
  process.on("disconnect", () => process.exit());
  process.on("message", async ({ id, name, args, answer, value, isError }) => {
    if (answer) {
      if (!waiting.has(answer)) return;
      const { resolve, reject } = waiting.get(answer);
      waiting.delete(answer);
      if (isError) reject(new Error("The app could not do it."));
      else resolve(value);
      return;
    }
    try {
      if (!Object.hasOwn(actions, name)) return;
      const result = await actions[name](...args);
      if (id) process.send({ answer: id, value: result });
    } catch (error) {
      if (id) process.send({ answer: id, isError: true, code: error.code });
    }
  });
}

module.exports = { startReceiver, cleanName, digitsOf, ALPN, PAIR_ALPN, NEAR_ALPN, LIBRARY_ALPN };

if (require.main === module) runAsProcess();
