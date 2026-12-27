// Both sides of the child process boundary check exactly the same request.
const { UPLOAD_AUDIO_EXTENSIONS } = require("../constants/uploadAudioFormats.json");

const MAX_FRAME = 256 * 1024;
const MAX_BLOCK = 64 * 1024;
const ERRORS = new Set([
  "invalid",
  "too_large",
  "unsupported",
  "denied",
  "busy",
  "stale",
  "gone",
  "duplicate",
  "audio_gone",
  "history_off",
  "not_ready",
  "no_speech",
  "model_setup",
  "failed",
  "declined",
  "no_space",
  "bad_media",
  "cancelled",
  "partial",
]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// JSON.parse keeps just the last value of a repeated key. Walk the tokens too, including
// escaped spellings of the same key. No recursive walk of untrusted data.
function parseMessage(bytes) {
  const text = decoder.decode(bytes);
  const result = JSON.parse(text);
  const stack = [];
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}[\]]|-?\d[\d.eE+-]*/g)) {
    const token = match[0];
    if (token === "{" || token === "[") {
      if (stack.length === 4) throw new Error("invalid");
      stack.push(new Set());
    } else if (token === "}" || token === "]") {
      stack.pop();
    } else if (token.startsWith('"')) {
      const value = JSON.parse(match[1] ? token.slice(0, -match[1].length) : token);
      if (!value.isWellFormed()) throw new Error("invalid");
      if (match[1]) {
        const keys = stack.at(-1);
        if (keys.has(value)) throw new Error("invalid");
        keys.add(value);
      }
    } else if (!/^\d+$/.test(token)) {
      throw new Error("invalid");
    }
  }
  return result;
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const string = (value) => typeof value === "string" && value.isWellFormed();
const boolean = (value) => typeof value === "boolean";
const handle = (value) => string(value) && /^[a-zA-Z0-9._-]{1,256}$/.test(value);
const token = (value) => string(value) && /^[0-9a-f]{32}$/.test(value);
const decimal = (value) =>
  string(value) && /^(0|[1-9]\d{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n;
const block = (value) => decimal(value) && Number(value) > 0 && Number(value) <= MAX_BLOCK;
const word = (value) =>
  string(value) && !!value.trim() && !/[,\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value);
const optional = (check) => (value) => value === undefined || check(value);
const discarded = optional(boolean);
const page = { cursor: optional(handle), anchor: optional(handle) };
const target = { operation: token, row: handle, rev: decimal, discarded };
const writes = {
  "history.create": { operation: token, text: string },
  "history.edit": { ...target, text: string, section: optional(handle) },
  "history.delete": target,
  "history.retry": { ...target, recover: optional(boolean) },
  "words.add": {
    operation: token,
    d: decimal,
    words: (v) => Array.isArray(v) && v.length > 0 && v.every(word),
  },
  "words.rename": { operation: token, d: decimal, wordHandle: handle, word },
  "words.remove": { operation: token, d: decimal, wordHandle: handle },
  "import.begin": {
    operation: token,
    formatHint: (v) => v === "unknown" || UPLOAD_AUDIO_EXTENSIONS.includes(v),
    byteLength: optional(decimal),
  },
};
const operation = {
  operation: token,
  action: (v) => string(v) && Object.hasOwn(writes, v),
  discarded,
};
const textFields = {
  "history.create": "text",
  "history.edit": "text",
  "words.rename": "word",
  "words.add": "words",
  "words.list": "query",
};
const fields = {
  ...writes,
  hello: { session: optional(handle) },
  "history.list": { ...page, discarded },
  "history.get": {
    row: handle,
    field: (v) => ["text", "raw", "review"].includes(v),
    copy: optional(boolean),
    rev: optional(decimal),
    part: optional(handle),
    discarded,
  },
  "history.fromTake": { id: token },
  changes: {
    wordHandle: optional(handle),
    h: optional(decimal),
    d: optional(decimal),
    row: optional(handle),
    rev: optional(decimal),
    discarded,
  },
  "words.list": { ...page, query: optional(string) },
  "words.get": { wordHandle: handle, d: decimal, part: handle },
  "audio.open": { row: handle, rev: decimal, discarded },
  "audio.read": { offset: decimal, count: block },
  "operation.status": operation,
  "operation.cancel": operation,
  "import.part": { operation: token, offset: decimal, length: block },
  "import.finish": { operation: token, total: decimal },
  "text.begin": {
    action: (v) => string(v) && Object.hasOwn(textFields, v),
    field: string,
    byteLength: (v) => decimal(v) && v !== "0",
    base: isObject,
  },
  "text.part": { transfer: handle, offset: decimal, length: block },
  "text.finish": { transfer: handle, total: decimal },
};

function matches(body, schema) {
  if (body.cursor !== undefined && body.anchor !== undefined) return false;
  return (
    Object.keys(body).every((key) => Object.hasOwn(schema, key)) &&
    Object.entries(schema).every(([key, check]) => check(body[key]))
  );
}

function validHeader(request, size) {
  if (!isObject(request)) return false;
  const { v, n, op, ...body } = request;
  if (v !== 1 || !Number.isSafeInteger(n) || n < 1 || !string(op) || !Object.hasOwn(fields, op)) {
    return false;
  }
  if (!matches(body, fields[op])) return false;
  if (
    op === "changes" &&
    ((body.row === undefined) !== (body.rev === undefined) ||
      (body.row !== undefined && body.wordHandle !== undefined))
  )
    return false;
  if (op === "text.begin") {
    if (textFields[body.action] !== body.field) return false;
    const base = { ...fields[body.action] };
    delete base[body.field];
    if (!matches(body.base, base)) return false;
  }
  const max = Object.hasOwn(textFields, op) ? MAX_FRAME : 4096;
  return (size ?? Buffer.byteLength(JSON.stringify(request))) <= max;
}

function validRequest(request, bytes) {
  if (!validHeader(request)) return false;
  if (request.op === "import.part" || request.op === "text.part") {
    return Buffer.isBuffer(bytes) && bytes.length === Number(request.length);
  }
  return bytes === undefined;
}

// Keep error details on the computer. Only a checked audio.read may carry extra bytes.
function replyFor({ n, op, count }, result) {
  const failed = { v: 1, n, ok: false, error: "failed" };
  if (!isObject(result)) return failed;
  if (Object.hasOwn(result, "error")) {
    if (!ERRORS.has(result.error)) return failed;
    const answer = { ...failed, error: result.error };
    const wait = result.retryAfterMs;
    if (Number.isInteger(wait) && wait > 0 && wait <= 60_000) answer.retryAfterMs = wait;
    if (answer.error === "unsupported") answer.versions = [1];
    return answer;
  }
  const { bytes, ...rest } = result;
  if (op === "audio.read") {
    if (
      !Buffer.isBuffer(bytes) ||
      bytes.length > Number(count) ||
      String(bytes.length) !== rest.length
    ) {
      return failed;
    }
  } else if (bytes !== undefined) return failed;
  const answer = { ...rest, v: 1, n, ok: true };
  if (Buffer.byteLength(JSON.stringify(answer)) > MAX_FRAME)
    return { ...failed, error: "too_large" };
  return bytes ? { ...answer, bytes } : answer;
}

function dictationReply(reply) {
  // Avoid making a second copy of an already oversized transcript.
  if (
    (reply.text?.length ?? 0) <= 1_000_000 &&
    Buffer.byteLength(JSON.stringify(reply)) <= 1_000_000
  )
    return reply;
  const { id, stored, saveReason } = reply;
  return id
    ? { error: "too_large", id, stored, ...(saveReason && { saveReason }) }
    : { error: "failed" };
}

// JSON needs at most six bytes per UTF-16 unit. Leave space for the final metadata.
function* dictationParts({ id, text, stored, language, saveReason }) {
  if (!text.isWellFormed()) throw new Error("invalid");
  let start = 0;
  for (let n = 0; start < text.length; n++) {
    let end = Math.min(start + 40 * 1024, text.length);
    if (text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end--;
    const part = { id, n, text: text.slice(start, end), last: end === text.length };
    if (part.last) {
      yield { ...part, stored, language, ...(!stored && { saveReason }) };
    } else yield part;
    start = end;
  }
}

module.exports = {
  MAX_FRAME,
  parseMessage,
  validHeader,
  validRequest,
  replyFor,
  writes,
  dictationReply,
  dictationParts,
};
