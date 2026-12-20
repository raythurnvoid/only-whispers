// Text around the cursor in the focused field, for the cleanup prompt and the
// paste fit. ESM like providerHttpErrors.js: imported by the renderer and
// loaded by the main process through require(esm). Pure on purpose.

export const FIELD_BEFORE_MAX = 500; // characters
export const FIELD_AFTER_MAX = 200;
export const FIELD_SELECTED_MAX = 200;

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}　-〿＀-･︐-︟︰-﹏]/u;

// Keeps the last `max` characters, starting at a whole word.
function keepEnd(text, max) {
  const chars = Array.from(text);
  if (chars.length <= max) return { text, cut: false };
  return {
    text: chars
      .slice(-max)
      .join("")
      .replace(/^\S*\s?/, ""),
    cut: true,
  };
}

// Keeps the first `max` characters, ending at a whole word.
function keepStart(text, max) {
  const chars = Array.from(text);
  if (chars.length <= max) return { text, cut: false };
  return {
    text: chars
      .slice(0, max)
      .join("")
      .replace(/\s?\S*$/, ""),
    cut: true,
  };
}

const clean = (text) => text.replace(/\r\n?/g, "\n").replace(/￼/g, "");

// "english", "other_language", or "not_ready" before the spell check loads.
// Counts the all-lowercase words of 3+ letters (names and German nouns are
// capitalized, so they never count). A field with none is checked with all its
// 3+ letter words. An empty field passes: there is nothing to translate toward.
function fieldLanguage(ctx, isEnglishWord) {
  const all = `${ctx.before} ${ctx.selected} ${ctx.after}`.match(/\p{L}{3,}/gu) || [];
  if (all.length === 0) return "english";
  if (!isEnglishWord) return "not_ready";
  const lower = all.filter((word) => word === word.toLowerCase());
  const words = lower.length > 0 ? lower : all;
  const english = words.filter((word) => isEnglishWord(word)).length;
  if (english / words.length < 0.6 || (words.length < 3 && english < words.length)) {
    return "other_language";
  }
  return "english";
}

// Cuts a raw native read to the caps at word edges, strips the object
// replacement character and turns \r\n and \r into \n. Returns a status
// without text for not editable, terminal, changed, unknown, not_ready and
// other_language. With isEnglishWord = null the language is not checked.
export function normalizeFieldContext(raw, { isEnglishWord, checkLanguage = true }) {
  if (!raw || !("before" in raw)) return { status: raw?.status || "unknown" };
  // RichEdit ends its document with a paragraph mark that is not in the text.
  const after = raw.atEnd ? raw.after.replace(/\r$/, "") : raw.after;
  const before = keepEnd(clean(raw.before), FIELD_BEFORE_MAX);
  const end = keepStart(clean(after), FIELD_AFTER_MAX);
  const ctx = {
    status: "ok",
    before: before.text,
    selected: keepStart(clean(raw.selected || ""), FIELD_SELECTED_MAX).text,
    after: end.text,
    atStart: raw.atStart && !before.cut,
    atEnd: raw.atEnd && !end.cut,
  };
  if (!checkLanguage) return ctx;
  const language = fieldLanguage(ctx, isEnglishWord);
  return language === "english" ? ctx : { status: language };
}

// "empty" | "line_start" | "sentence_start" | "mid_sentence".
export function cursorPosition(ctx) {
  if (!ctx.before.trim() && !ctx.after.trim()) return "empty";
  const before = ctx.before.replace(/[ \t]+$/, "");
  // A list marker alone on its line ("- ", "2. ") starts a line too.
  if (!before || /(^|\n)[ \t]*([-*•]|\d+[.)])?$/.test(before)) return "line_start";
  if (/[.!?…]["'”’)\]]*$/.test(before)) return "sentence_start";
  return "mid_sentence";
}

// Field text cannot open or close a tag of the cleanup message.
const escapeTags = (text) =>
  text.replace(
    /<(\/?)(field_context|before_cursor|after_cursor|replaced_selection|transcript)/gi,
    "‹$1$2"
  );

// The block that goes before <transcript> in the cleanup user message.
export function fieldContextBlock(ctx) {
  return (
    "<field_context>\n" +
    `<before_cursor>${escapeTags(ctx.before)}</before_cursor>\n` +
    (ctx.selected ? `<replaced_selection>${escapeTags(ctx.selected)}</replaced_selection>\n` : "") +
    `<after_cursor>${escapeTags(ctx.after)}</after_cursor>\n` +
    "</field_context>\n"
  );
}

// Tests check every word against Hunspell and the name lists. Keep those
// dictionaries out of the renderer and off the dictation path.
export const LOCAL_JOIN_WORDS = [
  "after",
  "and",
  "as",
  "at",
  "because",
  "before",
  "between",
  "but",
  "from",
  "if",
  "into",
  "of",
  "since",
  "that",
  "through",
  "until",
  "when",
  "which",
  "while",
  "with",
  "without",
];

export function fitLocalCase(text, before, position) {
  if (position !== "mid_sentence") return text;
  const word = /^([A-Z][a-z]+) [a-z]/.exec(text)?.[1];
  if (!word || !LOCAL_JOIN_WORDS.includes(word.toLowerCase())) return text;

  // Require ordinary prose on both sides. Leave lists, quotes and code alone.
  const line = before.slice(before.lastIndexOf("\n") + 1);
  const prose = line + " " + text;
  if (
    !/\b[a-z]+,? *$/.test(line) ||
    /^(?: {4}|\s*(?:[-*•–—]|\d+[.)]|[A-Za-z][.)])\s)/.test(line) ||
    /["“”‘\x60]|(?:^|\s)['’]/.test(before + " " + text) ||
    /[^a-zA-Z0-9 ,.!?:;'’–—-]/.test(prose) ||
    /\w\.\w|;$|^\s*return\b|\bselect\b.*\bfrom\b/i.test(prose)
  ) {
    return text;
  }
  return word.toLowerCase() + text.slice(word.length);
}

export function fitToField(text, ctx) {
  let out = text;
  // Only a plain word before a lowercase word on the same line. Keep short
  // endings, initials, numbers and common longer abbreviations.
  const lastWord = /(?:^|\s)([A-Za-z][a-z]{3,})\.$/.exec(text)?.[1];
  const nextWord = /^[ \t]*([a-z]+)(?=[ \t,;!?]|\.(?:\s|$)|$)/.exec(ctx.after)?.[1];
  if (
    lastWord &&
    !/^(?:approx|appt|chap|corp|dept|incl|intl|misc|prof|sept|thurs)$/i.test(lastWord) &&
    nextWord &&
    (/^(?:after|and|as|at|before|because|between|by|during|for|from|if|in|into|of|on|or|than|that|through|to|until|when|which|while|with|without)$/.test(
      nextWord
    ) ||
      /\b(?:the|an?|their|our|your|my|his|her|its)[ \t]*$/i.test(ctx.before))
  ) {
    out = text.slice(0, -1);
  }
  const prev = Array.from(ctx.before).at(-1) || "";
  const beforePrev = Array.from(ctx.before).at(-2) || "";
  const next = ctx.after.charAt(0);
  const opening =
    /[([{“‘]/.test(prev) || (/["']/.test(prev) && (!beforePrev || /\s/.test(beforePrev)));
  if (
    prev &&
    !/\s/.test(prev) &&
    !opening &&
    !CJK.test(prev) &&
    /^[\p{L}\p{N}]/u.test(out) &&
    !CJK.test(out.charAt(0))
  ) {
    out = " " + out;
  }
  if (!/\s$/.test(out) && !CJK.test(Array.from(out).at(-1) || "")) {
    if (!next || (/[\p{L}\p{N}]/u.test(next) && !CJK.test(next))) out += " ";
  }
  return out;
}
