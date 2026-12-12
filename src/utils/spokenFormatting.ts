// Turns spoken formatting commands into text before local cleanup: "new line",
// "new paragraph", "line break", "open quote" … "close quote", "quote" …
// "unquote", and the punctuation words "comma", "period", "full stop",
// "question mark" and "exclamation mark". A small local model misses these
// (phase-1 rule checks), so they are applied before it runs.
//
// Adapted from Hex, src/dictation/spoken_formatting.rs:
// https://github.com/anomalyco/hex
// MIT License, Copyright (c) 2026 Christopher Langton.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
//
// Changes: written in TypeScript; the punctuation words are new. A break or a
// punctuation word is kept as words after "a", "the", "called" and similar ("a
// new line of credit", "add a question mark"), a break before "of" ("a whole new
// line of products"), and a "comma" before "separated"; the
// sentence marks apply only at the end of the text or before a break ("period"
// only before a break).

type Command =
  | { kind: "break"; text: string }
  | { kind: "open" }
  | { kind: "close" }
  | { kind: "mark"; text: string };

const COMMANDS: [string[], Command][] = [
  [["new", "paragraph"], { kind: "break", text: "\n\n" }],
  [["new", "line"], { kind: "break", text: "\n" }],
  [["line", "break"], { kind: "break", text: "\n" }],
  [["open", "quote"], { kind: "open" }],
  [["close", "quote"], { kind: "close" }],
  [["nuevo", "parrafo"], { kind: "break", text: "\n\n" }],
  [["nueva", "linea"], { kind: "break", text: "\n" }],
  [["salto", "de", "linea"], { kind: "break", text: "\n" }],
  [["abrir", "comillas"], { kind: "open" }],
  [["abre", "comillas"], { kind: "open" }],
  [["cerrar", "comillas"], { kind: "close" }],
  [["cierra", "comillas"], { kind: "close" }],
];
const MARKS: [string[], string][] = [
  [["question", "mark"], "?"],
  [["exclamation", "mark"], "!"],
  [["exclamation", "point"], "!"],
  [["full", "stop"], "."],
  [["period"], "."],
];
// After these words a command names a thing: "a comma", "a new line of credit",
// "the new paragraph is better". "comma separated" names the mark too.
const NAMED_AFTER = new Set(
  (
    "a an the this that no each every any another my your our their his her its " +
    "called named labeled labelled titled"
  ).split(" ")
);
const COMMA_NAMED_BEFORE = new Set("separated delimited key splice".split(" "));

const ACCENTS: Record<string, string> = { á: "a", é: "e", í: "i", ó: "o", ú: "u", ü: "u" };
const fold = (c: string) => {
  const lower = c.toLowerCase();
  return lower.length === 1 ? (ACCENTS[lower] ?? lower) : c;
};
const isWordChar = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);
const isSpace = (c: string | undefined) => !!c && /\s/u.test(c) && c !== "\n" && c !== "\r";

/** Where the whole word `word` starting at `start` ends, if it is there. */
function wordAt(chars: string[], start: number, word: string): number | null {
  let position = start;
  for (const expected of word) {
    if (chars[position] === undefined || fold(chars[position]) !== expected) return null;
    position++;
  }
  return isWordChar(chars[position]) ? null : position;
}

/** Where the words `list`, separated by spaces, starting at `start` end. */
function wordsAt(chars: string[], start: number, list: string[]): number | null {
  let position = start;
  for (let number = 0; number < list.length; number++) {
    if (number > 0) {
      const from = position;
      while (/\s/u.test(chars[position] ?? "")) position++;
      if (position === from) return null;
    }
    const end = wordAt(chars, position, list[number]);
    if (end === null) return null;
    position = end;
  }
  return position;
}

function skip(chars: string[], index: number, also: string[]) {
  while (isSpace(chars[index]) || also.includes(chars[index])) index++;
  return index;
}

function trimEnd(out: string, also: string[]) {
  let end = out.length;
  while (end > 0 && (isSpace(out[end - 1]) || also.includes(out[end - 1]))) end--;
  return out.slice(0, end);
}

const previousWord = (out: string) => out.match(/([\p{L}\p{N}'’-]+)[^\p{L}\p{N}]*$/u)?.[1];
const nextWord = (chars: string[], index: number) =>
  chars
    .slice(index)
    .join("")
    .match(/^[^\p{L}\p{N}]*([\p{L}\p{N}'’-]+)/u)?.[1];

/** Whether a break command (or, with `orEnd`, the end of the text) comes at `index`. */
function breakAfter(chars: string[], index: number, orEnd: boolean) {
  const start = skip(chars, index, [",", ".", ";", ":"]);
  if (orEnd && (start >= chars.length || chars[start] === "\n" || chars[start] === "\r")) {
    return true;
  }
  return COMMANDS.some(
    ([list, command]) => command.kind === "break" && wordsAt(chars, start, list) !== null
  );
}

function commandAt(chars: string[], start: number, out: string): [Command, number] | null {
  const named = NAMED_AFTER.has((previousWord(out) ?? "").toLowerCase());
  for (const [list, command] of COMMANDS) {
    const end = wordsAt(chars, start, list);
    if (end === null) continue;
    // "a whole new line of products" names a thing.
    const of = nextWord(chars, end)?.toLowerCase() === "of";
    if (command.kind === "break" && (named || of)) continue;
    return [command, end];
  }
  for (const [list, mark] of MARKS) {
    const end = wordsAt(chars, start, list);
    // "the grace period" ends many sentences, so "period" counts only before a break.
    // "add a question mark" names the mark.
    if (end !== null && !named && out.trim() && breakAfter(chars, end, list[0] !== "period")) {
      return [{ kind: "mark", text: mark }, end];
    }
  }
  const end = wordAt(chars, start, "comma");
  if (
    end !== null &&
    out.trim() &&
    !named &&
    !COMMA_NAMED_BEFORE.has((nextWord(chars, end) ?? "").toLowerCase()) &&
    nextWord(chars, end) !== undefined
  ) {
    return [{ kind: "mark", text: "," }, end];
  }
  return null;
}

/** Where the "unquote" closing a "quote" at `from` starts and ends, when 1 to
 * 12 words come between: "quote unquote experts" is a figure of speech. */
function unquoteAfter(chars: string[], from: number): [number, number] | null {
  let count = 0;
  let index = from;
  while (index < chars.length) {
    const c = chars[index];
    if (c === "\n" || c === "\r") return null;
    if (c === "." || c === "?" || c === "!") {
      const close = skip(chars, index + 1, []);
      const end = closeAt(chars, close);
      return count > 0 && end !== null ? [close, end] : null;
    }
    if (!isWordChar(c)) {
      index++;
      continue;
    }
    // "the end quote" names a quote; it is not a spoken closing command.
    if (
      wordAt(chars, index, "end") !== null &&
      chars.slice(from, index).join("").trim().split(/\s+/u).pop()?.toLowerCase() === "the"
    ) {
      return null;
    }
    const end = closeAt(chars, index);
    if (end !== null) return count >= 1 && count <= 12 ? [index, end] : null;
    // Nested quote commands make the pairing unclear.
    if (wordAt(chars, index, "quote") !== null || count === 12) return null;
    count++;
    while (index < chars.length && (isWordChar(chars[index]) || "'’-".includes(chars[index]))) {
      index++;
    }
  }
  return null;
}

function closeAt(chars: string[], index: number): number | null {
  const unquote = wordAt(chars, index, "unquote");
  if (unquote !== null) return unquote;
  const end = wordAt(chars, index, "end");
  if (end === null) return null;
  const quote = skip(chars, end, []);
  return quote > end ? wordAt(chars, quote, "quote") : null;
}

/** Writes `command` and returns the new text and where the input continues. */
function emit(out: string, command: Command, chars: string[], end: number): [string, number] {
  if (command.kind === "break") {
    return [trimEnd(out, [",", ";"]) + command.text, skip(chars, end, [",", ".", ";", ":"])];
  }
  if (command.kind === "mark") {
    out = trimEnd(out, [",", ";", ".", "?", "!"]) + command.text;
    const next = skip(chars, end, [",", ".", ";", ":", "?", "!"]);
    return [isWordChar(chars[next]) ? out + " " : out, next];
  }
  if (command.kind === "open") {
    out = trimEnd(out, []);
    if (out && !'\n(["'.includes(out[out.length - 1])) out += " ";
    return [out + '"', skip(chars, end, [",", ".", ":"])];
  }
  out = trimEnd(out, [",", ";"]) + '"';
  const next = skip(chars, end, []);
  return [isWordChar(chars[next]) ? out + " " : out, next];
}

/** `transcript` with its spoken formatting commands applied. */
export function applySpokenFormatting(transcript: string): string {
  const chars = [...transcript];
  let out = "";
  let index = 0;
  // Where the "unquote" closing an open "quote" starts and ends.
  let pendingUnquote: [number, number] | null = null;
  while (index < chars.length) {
    const previous = chars[index - 1];
    const wordStart = index === 0 || !(isWordChar(previous) || "-'’".includes(previous));
    if (pendingUnquote && pendingUnquote[0] === index) {
      let end = pendingUnquote[1];
      pendingUnquote = null;
      // The content and its closing command may both end with the same mark.
      if (".?!".includes(chars[end] ?? "x") && /[.?!]\s*$/u.test(out)) end++;
      [out, index] = emit(out, { kind: "close" }, chars, end);
      continue;
    }
    if (wordStart) {
      const found = commandAt(chars, index, out);
      if (found) {
        [out, index] = emit(out, found[0], chars, found[1]);
        continue;
      }
      const quote = pendingUnquote ? null : wordAt(chars, index, "quote");
      const close = quote === null ? null : unquoteAfter(chars, quote);
      if (quote !== null && close) {
        pendingUnquote = close;
        [out, index] = emit(out, { kind: "open" }, chars, quote);
        continue;
      }
    }
    out += chars[index];
    index++;
  }
  return out;
}
