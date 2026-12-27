// Runs phoneReceiver.js in its own process, only while the feature is on. So "off" really closes
// the ports, the network code has no API keys, and a crash in it cannot stop the app.
const { fork } = require("node:child_process");
const path = require("node:path");
const { pluginEnv } = require("./pluginHost");

const FILE = path
  .join(__dirname, "phoneReceiver.js")
  .replace(/app\.asar([/\\])/, "app.asar.unpacked$1");
// A busy PC can need long for the start.
const START_MS = 60_000;
const CLOSE_MS = 3000;

// The same options as startReceiver() in phoneReceiver.js. onCrash: the process ended by itself, or
// iroh in it has lost its port.
async function startReceiverProcess({
  addPhone,
  takeBackPhone,
  confirmPhone,
  showNear,
  startDictation,
  library,
  libraryClose,
  log,
  onCrash,
  ...options
}) {
  const child = fork(FILE, [], {
    env: pluginEnv(),
    execArgv: [],
    serialization: "advanced",
    windowsHide: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const dictations = new Map();
  const streams = new Map();
  const waiting = new Map();
  let lastId = 0;
  let isClosing = false;

  const ask = (name, ...args) =>
    new Promise((resolve, reject) => {
      waiting.set(++lastId, { resolve, reject });
      child.send({ id: lastId, name, args }, (error) => error && reject(error));
    });
  const tell = (name, ...args) => child.connected && child.send({ name, args }, () => {});

  const actions = {
    log,
    addPhone,
    takeBackPhone,
    confirmPhone,
    showNear,
    onDeaf: () => child.kill("SIGKILL"),
    library: (context, request, bytes) => {
      streams.set(context.connection, context);
      return library(context, request, bytes);
    },
    libraryClose: (context) => {
      streams.delete(context.connection);
      libraryClose(context);
    },
    startDictation: (id, context) => {
      const dictation = startDictation(context);
      if (!dictation) return false;
      dictations.set(id, dictation);
      return true;
    },
    write: (id, part) => dictations.get(id).write(part),
    finish: (id) => dictations.get(id).finish(),
    replyPart: (id) => dictations.get(id).replyPart(),
    end: (id, isCancelled) => {
      dictations.get(id)?.end(isCancelled);
      dictations.delete(id);
    },
  };
  child.on("message", async ({ id, name, args, answer, value, isError, code }) => {
    if (answer) {
      const { resolve, reject } = waiting.get(answer);
      waiting.delete(answer);
      if (isError) reject(Object.assign(new Error("The phone part failed."), { code }));
      else resolve(value);
      return;
    }
    let reply;
    try {
      if (!Object.hasOwn(actions, name)) return;
      reply = { answer: id, value: await actions[name](...args) };
    } catch {
      reply = { answer: id, isError: true };
    }
    if (id && child.connected) child.send(reply, () => {});
  });

  const ended = new Promise((resolve) => {
    const end = () => {
      // We cannot know whether the phone sent Cancel just before the process died.
      for (const dictation of dictations.values()) dictation.end("unknown");
      dictations.clear();
      for (const context of streams.values()) libraryClose(context);
      streams.clear();
      for (const { reject } of waiting.values()) reject(new Error("The phone part ended."));
      resolve();
    };
    child.once("exit", end);
    child.once("error", end);
  });

  // The kill ends the wait: "exit" rejects every open question.
  const startTimer = setTimeout(() => child.kill("SIGKILL"), START_MS);
  const { id, port } = await ask("start", options)
    .catch((error) => {
      child.kill();
      throw error;
    })
    .finally(() => clearTimeout(startTimer));
  ended.then(() => {
    if (!isClosing) onCrash();
  });

  return {
    id,
    port,
    child,
    ended,
    pairingLink: () => ask("pairingLink"),
    stopPairing: () => tell("stopPairing"),
    answerDigits: (digits, isEqual) => tell("answerDigits", digits, isEqual),
    setPhones: (ids) => tell("setPhones", ids),
    closeLibrary: (connection) => tell("closeLibrary", connection),
    // The phones learn it at once, then the process ends.
    async close() {
      isClosing = true;
      tell("close");
      const timer = setTimeout(() => child.kill(), CLOSE_MS);
      await ended;
      clearTimeout(timer);
    },
  };
}

module.exports = { startReceiverProcess };
