const WebSocket = require("ws");
const debugLogger = require("./debugLogger");
const chatgptAuth = require("./chatgptAuth");
const { progress } = require("./dictationProgress");

// Cleanup on the ChatGPT plan over the Responses API WebSocket mode. The socket
// is opened while the user speaks, so cleanup skips the ~1 s connect.
// Wait for enough words before sending any model request.
// The renderer cannot set the Authorization header on a WebSocket, so this
// runs in the main process. Any failure makes the renderer use HTTP instead.
const RESPONSES_URL = "wss://api.openai.com/v1/responses";
const OPEN_TIMEOUT_MS = 5000;
// The cleanup request waits for the prefill, which took 240-640 ms in tests.
const PREFILL_TIMEOUT_MS = 2000;
const EARLY_TIMEOUT_MS = 10000;
const IDLE_CLOSE_MS = 5 * 60 * 1000;

// A socket runs one request at a time. Cleanup guesses (sendEarly) run on spare
// sockets, so a wrong guess never blocks the real request: response.cancel does
// nothing here. Each spare runs one guess at a time, so up to SPARE_LANES at once.
const SPARE_LANES = 3;
const newLane = () => ({
  socket: null, // { ws, token, opened: Promise<void> }
  queue: Promise.resolve(),
  warming: null,
  prefill: null, // { key, id, text, ms } from the generate:false prefill
  prefilling: null,
  pendingText: null,
  guessing: false, // a cleanup guess runs on it (spare lanes only)
  idleTimer: null,
});
const main = newLane();
const spares = Array.from({ length: SPARE_LANES }, newLane);

let lastPrompt = null;
// Each recording owns its guesses and its live reads.
const newDictation = () => ({ prefillSends: 0, guesses: [] });
let dictation = newDictation();
let privacyVersion = 0;

// Drop live reads and block queued requests, even if the user signs back in.
chatgptAuth.onStatusChange(({ signedIn }) => {
  if (!signedIn) {
    privacyVersion++;
    cancelReads();
    dictation.signedOut = true;
  }
});

const promptKey = (prompt) => JSON.stringify(prompt);
const userMessage = (text) => ({ role: "user", content: [{ type: "input_text", text }] });

function openSocket(lane, token) {
  if (lane.socket?.token === token && lane.socket.ws.readyState <= WebSocket.OPEN) {
    return lane.socket;
  }
  closeSocket(lane);
  const ws = new WebSocket(RESPONSES_URL, { headers: { Authorization: `Bearer ${token}` } });
  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("ChatGPT socket open timeout")),
      OPEN_TIMEOUT_MS
    );
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      reject(new Error(`ChatGPT socket refused (HTTP ${res.statusCode})`));
    });
    ws.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  opened.catch(() => {
    if (lane.socket?.ws === ws) closeSocket(lane);
  });
  ws.on("error", () => {});
  ws.on("close", () => {
    if (lane.socket?.ws === ws) {
      lane.socket = null;
      lane.prefill = null;
    }
  });
  lane.socket = { ws, token, opened };
  return lane.socket;
}

function closeSocket(lane) {
  if (!lane.socket) return;
  try {
    lane.socket.ws.close();
  } catch {}
  lane.socket = null;
  lane.prefill = null;
}

function touchIdleTimer(lane) {
  clearTimeout(lane.idleTimer);
  lane.idleTimer = setTimeout(() => closeSocket(lane), IDLE_CLOSE_MS);
}

// Sends one response.create and collects its text deltas. Requests run one at
// a time, so every event on the socket belongs to the current request.
function send(
  lane,
  body,
  timeoutMs,
  { key, userText, speculative, current: recording, version, idleMs, recordingId }
) {
  const run = async () => {
    const check = () => {
      if (version !== privacyVersion) throw new Error("Luna cleanup disabled");
      if (speculative && (recording !== dictation || recording.finished)) {
        throw new Error("Cleanup cancelled");
      }
    };
    check();
    const token = await chatgptAuth.getAccessToken();
    if (!token) throw new Error("Not signed in with ChatGPT");
    const current = openSocket(lane, token);
    await current.opened;
    check();
    if (lane.socket !== current || current.ws.readyState !== WebSocket.OPEN) {
      throw new Error("ChatGPT socket closed");
    }
    touchIdleTimer(lane);
    const ws = current.ws;
    const { request, prefilled, prefillMs } = continueLane(
      lane,
      body,
      key,
      userText,
      ws,
      recording
    );
    return new Promise((resolve, reject) => {
      let text = "";
      let firstEventMs;
      let firstTokenMs;
      let lastTokenMs;
      let idleTimer;
      const finish = (error, result) => {
        clearTimeout(timer);
        clearTimeout(idleTimer);
        ws.off("message", onMessage);
        ws.off("close", onClose);
        if (error) reject(error);
        else resolve(result);
      };
      const onTimeout = () => {
        const error = new Error("ChatGPT socket response timeout");
        error.socketTiming = {
          sentAt,
          requestMs: Date.now() - sentAt,
          prefilled,
          firstEventMs,
          firstTokenMs,
          lastTokenMs,
        };
        finish(error);
        // A late reply would mix into the next request, so drop the socket.
        if (lane.socket?.ws === ws) closeSocket(lane);
      };
      const timer = setTimeout(onTimeout, timeoutMs);
      if (idleMs) idleTimer = setTimeout(onTimeout, idleMs);
      const onClose = () => finish(new Error("ChatGPT socket closed"));
      const onMessage = (data) => {
        let event;
        try {
          event = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (firstEventMs == null) {
          firstEventMs = Date.now() - sentAt;
          progress("luna-first-event", recordingId);
        }
        if (event.type === "response.output_text.delta" && event.delta) {
          lastTokenMs = Date.now() - sentAt;
          firstTokenMs ??= lastTokenMs;
          text += event.delta;
          // Only new text counts as progress. Keep the overall deadline too.
          if (idleMs) {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(onTimeout, idleMs);
          }
        }
        // With store:false the completed event has no text, so the deltas are the reply.
        if (event.type === "response.completed") {
          finish(null, {
            id: event.response?.id,
            sentAt,
            requestMs: Math.round(performance.now() - started),
            text,
            firstEventMs,
            firstTokenMs,
            ws,
            prefilled,
            prefillMs,
            restChars: prefilled ? request.input[0].content[0].text.length : undefined,
          });
        }
        if (["response.failed", "response.incomplete", "error"].includes(event.type)) {
          const error = event.response?.error ?? event.error ?? {};
          finish(
            new Error(
              `ChatGPT socket error: ${error.code ?? event.type} ${error.message ?? ""}`.trim()
            )
          );
        }
      };
      ws.on("message", onMessage);
      ws.on("close", onClose);
      const sentAt = Date.now();
      const started = performance.now();
      ws.send(JSON.stringify({ type: "response.create", ...request }));
      progress("luna-sent", recordingId);
      if (speculative && request.generate !== false) recording.guessedAt = sentAt;
      if (request.generate === false) dictation.prefillSends++;
    });
  };
  const result = lane.queue.then(run, run).finally(() => {
    if (lane.sending === result) lane.sending = null;
  });
  lane.sending = result;
  lane.queue = result.catch(() => {});
  return result;
}

function cancelReads() {
  dictation = newDictation();
  lastPrompt = null;
  for (const lane of [main, ...spares]) {
    lane.prefill = null;
    lane.pendingText = null;
  }
}

// Changes the prompt of the next reads without closing the warm sockets: a
// dictation with a field context sends it once, before its first prefill.
// Only after a warm-up, so it never undoes cancelReads (a sign-out).
function setPrompt(prompt) {
  if (lastPrompt) lastPrompt = prompt;
}

function warmup(prompt) {
  // A delayed warm-up belongs to the account that started the recording.
  // beginCleanupMode resets the reads for the next recording.
  if (dictation.signedOut) return Promise.resolve({ success: false });
  cancelReads();
  lastPrompt = prompt;
  for (const lane of [main, ...spares]) {
    lane.warming = runWarmup(lane);
  }
  return main.warming;
}

async function runWarmup(lane) {
  const current = dictation;
  try {
    const token = await chatgptAuth.getAccessToken();
    if (!token || current !== dictation || lane.sending) return { success: false };
    await openSocket(lane, token).opened;
    touchIdleTimer(lane);
    return { success: true };
  } catch (error) {
    debugLogger.debug("ChatGPT socket warmup failed", { error: error.message });
    return { success: false, error: error.message };
  }
}

// Called with the start of the user message (the words Mistral has so far): at
// key release, and while the user speaks (`rolling`). Luna reads it with
// generate:false, so a cleanup or a guess then sends only the rest. Rolling prefills
// skip the main socket: its prefill at release already ends before Mistral does.
function prefillTranscript(text, { rolling = false, parakeet = false, closed = false } = {}) {
  let lanes = spares.filter((lane) => !lane.guessing);
  if (parakeet) {
    dictation.local = true;
    const existing = lanes.find((lane) =>
      lane.prefilling ? lane.pendingText === text : lane.prefill?.text === text
    );
    if (existing) {
      if (closed) existing.closed = true;
      return existing.prefilling ?? Promise.resolve({ success: true });
    }
    if (
      !rolling &&
      lanes.some((lane) => {
        const read = lane.pendingText || lane.prefill?.text;
        return read && read.trim().split(/\s+/).length >= text.trim().split(/\s+/).length;
      })
    )
      return Promise.resolve({ success: false });
    const free = lanes.filter((lane) => !lane.prefilling);
    // Replace the shortest tentative read only if another ready read survives.
    const ready = free.filter((lane) => lane.prefill);
    const keep = matchingSpare(promptKey(lastPrompt), text, dictation, false);
    const lane =
      free.find((lane) => !lane.prefill) ??
      (ready.length > 1 &&
        ready
          .filter((lane) => !lane.closed && lane !== keep)
          .sort((a, b) => a.prefill.text.length - b.prefill.text.length)[0]);
    if (!lane) {
      dictation.skip = "busy";
      return Promise.resolve({ success: false });
    }
    lanes = [lane];
  } else if (!rolling) lanes.unshift(main);
  return Promise.all(
    lanes.map((lane) => {
      lane.closed = closed;
      lane.pendingText = text;
      const request = runPrefill(lane, text).finally(() => {
        if (lane.prefilling === request) {
          lane.prefilling = null;
          lane.pendingText = null;
        }
      });
      lane.prefilling = request;
      return request;
    })
  ).then((results) => results[0] ?? { success: false });
}

async function runPrefill(lane, text) {
  const current = dictation;
  const startedAt = Date.now();
  await lane.warming;
  if (current !== dictation || !lastPrompt || !text) return { success: false };
  const prompt = lastPrompt;
  try {
    const result = await send(
      lane,
      { ...prompt, store: false, input: [userMessage(text)], generate: false },
      PREFILL_TIMEOUT_MS,
      { current, speculative: true, version: privacyVersion }
    );
    if (current === dictation && result.id && result.ws === lane.socket?.ws) {
      lane.prefill = {
        key: promptKey(prompt),
        id: result.id,
        text,
        ms: Date.now() - startedAt,
        ws: result.ws,
        current,
      };
      if (lane.closed) {
        for (const other of spares) {
          if (other !== lane && other.prefill?.text.length < text.length) other.closed = false;
        }
      }
    }
    return { success: lane.prefill?.id === result.id && !!result.id };
  } catch (error) {
    debugLogger.debug("ChatGPT socket prefill failed", { error: error.message });
    return { success: false, error: error.message };
  }
}

// Continues the lane's prefill when the user message starts with its text, so
// only the rest is sent. A prefill is used once.
// Instructions are not carried over by previous_response_id, so they are sent again.
function continueLane(lane, body, key, userText, ws, recording) {
  const { prefill } = lane;
  lane.prefill = null;
  if (
    prefill &&
    prefill.ws === ws &&
    prefill.current === recording &&
    prefill.key === key &&
    userText.startsWith(prefill.text)
  ) {
    // Luna can clean only the last message unless we ask for both parts.
    const rest = userText
      .slice(prefill.text.length)
      .replace(
        /\n\nOutput only the cleaned transcript\.$/u,
        "\n\nThis is the end of the same transcript that began in the previous message. Output only the full cleaned transcript, including both parts from the first word to the last."
      );
    return {
      request: { ...body, previous_response_id: prefill.id, input: [userMessage(rest)] },
      prefilled: true,
      prefillMs: prefill.ms,
    };
  }
  return { request: body, prefilled: false };
}

// A cleanup guess: called when the live text may be complete (the lag rule in
// audioManager.js), before or after key release, and again when the text changes.
// Luna cleans it on a free spare socket while Mistral finishes. The cleanup uses
// a guess only if its user message is exactly the same.
function matchingSpare(key, userText, current, guess) {
  return spares
    .filter((lane) => {
      const read = lane.prefill;
      return (
        !lane.guessing &&
        !lane.prefilling &&
        (!guess || !lane.closed) &&
        read?.current === current &&
        read.ws === lane.socket?.ws &&
        read.ws.readyState === WebSocket.OPEN &&
        read.key === key &&
        userText.startsWith(read.text)
      );
    })
    .sort((a, b) => b.prefill.text.length - a.prefill.text.length)[0];
}

function sendEarly(userText, { parakeet = false } = {}) {
  if (!lastPrompt || !userText) return Promise.resolve({ success: false });
  const prompt = lastPrompt;
  const key = promptKey(prompt);
  const current = dictation;
  if (parakeet) current.local = true;
  const lane = parakeet
    ? (matchingSpare(key, userText, current, true) ??
      spares.find((spare) => !spare.guessing && !spare.prefilling && !spare.prefill))
    : spares.find((spare) => !spare.guessing);
  if (!lane) {
    current.skip = "busy";
    debugLogger.debug("ChatGPT socket early cleanup skipped: every spare socket is busy");
    return Promise.resolve({ success: false, error: "No free socket" });
  }
  lane.guessing = true;
  const version = privacyVersion;
  const result = (async () => {
    await lane.warming;
    if (!parakeet) await lane.prefilling;
    const body = { ...prompt, store: false, input: [userMessage(userText)] };
    return send(lane, body, EARLY_TIMEOUT_MS, {
      current,
      version,
      speculative: true,
      key,
      userText,
    });
  })().finally(() => {
    lane.guessing = false;
  });
  current.guesses.push({ key, userText, result });
  return result.then(
    () => ({ success: true }),
    (error) => {
      debugLogger.debug("ChatGPT socket early cleanup failed", { error: error.message });
      return { success: false, error: error.message };
    }
  );
}

// body is the HTTP request body without `stream`.
async function createResponse(body, timeoutMs, standalone = false, idleMs, recordingId) {
  progress("luna-main", recordingId);
  const current = standalone ? newDictation() : dictation;
  const version = privacyVersion;
  const timing = () => ({
    prefillSends: current.prefillSends,
    skip: current.skip,
    guessedAt: current.guessedAt,
  });
  const prompt = {
    model: body.model,
    instructions: body.instructions,
    reasoning: body.reasoning,
    service_tier: body.service_tier,
  };
  const key = promptKey(prompt);
  const content = body.input?.length === 1 ? body.input[0].content : null;
  const userText = content?.length === 1 && content[0].type === "input_text" ? content[0].text : "";

  // "hit": a guess had this exact transcript (the first such guess is the furthest
  // along), "miss": none did.
  const sent = current.guesses;
  current.guesses = [];
  const guess = sent.find((item) => item.key === key && item.userText === userText);
  let earlyResult = sent.length ? "miss" : "none";
  if (guess) {
    try {
      progress("luna-early-wait", recordingId);
      const result = await guess.result;
      if (result.text.trim()) {
        current.finished = true;
        return {
          text: result.text,
          warm: result.prefilled,
          ...timing(),
          prefilled: result.prefilled,
          early: "hit",
          sentAt: result.sentAt,
          requestMs: result.requestMs,
          guesses: sent.length,
          firstEventMs: result.firstEventMs,
          firstTokenMs: result.firstTokenMs,
        };
      }
    } catch {}
    earlyResult = "failed";
  }

  // A prefill still in flight would leave an id that is no longer the latest response.
  // The wait is logged: it is what a prefill sent earlier could save.
  const waitStart = Date.now();
  let lane = main;
  if (current.local) {
    lane = matchingSpare(key, userText, current, false) ?? main;
    if (lane !== main) lane.guessing = true;
    else current.skip ??= spares.some((s) => s.prefilling) ? "pending" : "no-match";
  } else {
    await main.warming;
    await main.prefilling;
  }
  const prefillWaitMs = Date.now() - waitStart;
  current.finished = true;
  // The prefilled response is reused only when the prompt is the same.
  const result = await send(lane, body, timeoutMs, {
    recordingId,
    idleMs,
    current,
    version,
    key,
    userText,
  }).finally(() => {
    if (lane !== main) lane.guessing = false;
  });
  return {
    text: result.text,
    warm: result.prefilled,
    prefilled: result.prefilled,
    ...timing(),
    early: earlyResult,
    sentAt: result.sentAt,
    requestMs: result.requestMs,
    guesses: sent.length,
    prefillWaitMs,
    prefillMs: result.prefillMs,
    // How much of the transcript Luna still had to read.
    restChars: result.restChars,
    firstEventMs: result.firstEventMs,
    firstTokenMs: result.firstTokenMs,
  };
}

module.exports = { warmup, setPrompt, cancelReads, prefillTranscript, sendEarly, createResponse };
