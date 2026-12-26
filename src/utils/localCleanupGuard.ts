// Checks a local cleanup answer before it replaces the transcript. A small local
// model can answer a question instead of cleaning it, or drop or invent words.
//
// Adapted from Hex, src/dictation/apple_cleanup.rs (`rejection`):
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
// Changes, tuned on the phase-1 local outputs that blind judges rated good
// (the cleanup prompt here fixes grammar, which Hex's cleanup does not):
// - spoken numbers may become digits while written numbers stay in order.
// - contractions are read as their expansions ("is not" → "isn't" changes nothing);
// - the total count of negations must match; "no" is left out, since cleanup
//   drops it as a filler or a self-correction ("no, wait");
// - only content words count as added ("a", "it" or "then" fix grammar);
// - a pronoun counts as new only when the speaker never used it.

import { levenshteinDistance } from "../config/agentDetection";
import type { FieldContext } from "../types/electron";

// "not" covers every n't contraction once contractions are expanded.
const NEGATIONS = new Set(
  "not never none nothing nobody nowhere neither nor cannot cant dont doesnt didnt wont wouldnt shouldnt couldnt isnt arent wasnt werent hasnt havent hadnt mustnt neednt aint".split(
    " "
  )
);
const IRREGULAR_NOT: Record<string, string> = {
  "can't": "can",
  "won't": "will",
  "ain't": "am",
  "shan't": "shall",
};
const SUFFIXES: Record<string, string> = {
  "'m": "am",
  "'re": "are",
  "'ve": "have",
  "'ll": "will",
  "'d": "would",
  "'s": "is",
};
// Words a grammar fix may add.
const FUNCTION_WORDS = new Set(
  (
    "a an the it its is are was were be been am to of in on at for with and or but so then " +
    "that this there here as by from do does did have has had will would can could should " +
    "just also too very still now up out if when which who what"
  ).split(" ")
);
const PEOPLE = new Set("i me my mine myself you your yours yourself we us our ours".split(" "));
const SELF_CORRECTIONS = [
  ["no", "wait"],
  ["wait"],
  ["i", "mean"],
  ["actually"],
  ["scratch", "that"],
  ["sorry"],
  ["rather"],
];
const OPENERS = new Set(
  "yes yeah yep no nope sure okay ok certainly absolutely here here's sorry".split(" ")
);
const FILLERS = new Set(["um", "uh", "er", "ah", "so", "well", "like"]);
const PREAMBLES = ["here's the", "here is the", "cleaned transcript", "cleaned text"];

export function words(text: string): string[] {
  const result: string[] = [];
  let current = "";
  const push = () => {
    if (current) result.push(current.replace(/'+$/u, ""));
    current = "";
  };
  for (const character of text.toLowerCase()) {
    if (/[\p{L}\p{N}]/u.test(character)) current += character;
    else if (character === "'" || character === "’") {
      if (current) current += "'";
    } else push();
  }
  push();
  return result;
}

const numbers = (text: string): string[] =>
  (text.match(/\p{N}+(?:,\p{N}{3}(?!\p{N}))*(?:\.\p{N}+)?|\.\p{N}+/gu) ?? []).map((n) =>
    n.replaceAll(",", "").replace(/^\./, "0.")
  );

// Match simple spoken numbers, decimals and version strings.
const SMALL = (
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen " +
  "fifteen sixteen seventeen eighteen nineteen"
).split(" ");
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const NUMBER_WORDS = new Set([...SMALL, ...TENS, "hundred", "thousand", "million", "billion"]);
const COMPOUND = new RegExp(`\\b(${TENS.join("|")})[ -](${SMALL.slice(1, 10).join("|")})\\b`, "g");

const DIGITS = /[-−+]?[$€£]?(?:\d+(?:\.\d+)*|\.\d+)%?/g;
const NUMBER_FILLERS = /\b(?:uh|um|er|erm|hmm)\b[ \t]*/gi;
const BETWEEN_DIGITS = new RegExp(`(?<=\\d) (?:${NUMBER_FILLERS.source})+(?=\\d)`, "g");

const normalizeDigits = (text: string) =>
  text.replace(/(?<=\d),(?=\d{3}(?!\d))/g, "").replace(/(?<!\d)\.(?=\d)/g, "0.");

export function spokenDigits(text: string) {
  return normalizeDigits(text)
    .toLowerCase()
    .replace(COMPOUND, (_, tens, units) =>
      String((TENS.indexOf(tens) + 2) * 10 + SMALL.indexOf(units))
    )
    .replace(/\b[a-z]+\b/g, (word) => {
      const small = SMALL.indexOf(word);
      if (small >= 0) return String(small);
      const tens = TENS.indexOf(word);
      return tens < 0 ? word : String((tens + 2) * 10);
    })
    .replace(/\ba (?=hundred\b|thousand\b|million\b|billion\b)/g, "1 ")
    .replace(
      /\b([1-9]) hundred(?: (?:and )?(\d{1,2}))?\b/g,
      (_, hundreds, rest = "") => hundreds + rest.padStart(2, "0")
    )
    .replace(
      /\b(\d{1,3}) thousand(?: (?:and )?(\d{1,3}))?\b/g,
      (_, thousands, rest = "") => thousands + rest.padStart(3, "0")
    )
    .replace(/(?<=\d) point (\d(?: \d\b)*)/g, (_, fraction) => "." + fraction.replaceAll(" ", ""))
    .replace(/\b(\d+(?:\.\d+)?) (million|billion)\b/g, (_, n, scale) =>
      String(Number(n) * (scale === "million" ? 1e6 : 1e9))
    )
    .replace(/(?<=\d) x\b/g, "x")
    .replace(/(\d+(?:\.\d+)?) dollars?\b/g, (_, amount) => "$" + amount)
    .replace(/(\d) percent\b/g, "$1%");
}

function containsNumbersInOrder(text: string, required: string[]) {
  const available = numbers(text);
  let next = 0;
  for (const number of required) {
    next = available.indexOf(number, next) + 1;
    if (next === 0) return false;
  }
  return true;
}

function onlySpokenNumberChanged(original: string[], cleaned: string[]) {
  const at = cleaned.findIndex((word) => /^\d+$/.test(word));
  if (at < 0 || original.length <= cleaned.length) return false;
  const end = at + 1 + original.length - cleaned.length;
  return (
    original.slice(at, end).every((word) => NUMBER_WORDS.has(word)) &&
    original.slice(0, at).every((word, i) => cleaned[i] === word) &&
    original.slice(end).every((word, i) => cleaned[at + 1 + i] === word)
  );
}

// Luna can return just the last part of a dictation. Allow short corrections,
// stutters, filler removal and spoken numbers written as digits.
export function droppedMostWords(original: string, cleaned: string): boolean {
  const input = expanded(words(original)).filter(
    (word, i, all) => !FILLERS.has(word) && word !== all[i - 1]
  );
  if (input.length < 20) return false;
  const output = expanded(words(cleaned));
  return output.length * 2 < input.length && !onlySpokenNumberChanged(input, output);
}

function countBy(list: string[], keep: (word: string) => boolean) {
  const counts = new Map<string, number>();
  for (const word of list) if (keep(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
  return counts;
}

// Negations, with a stutter ("not not") read once. "No longer" is one.
const negationCount = (list: string[]) =>
  list.filter(
    (word, index) =>
      (NEGATIONS.has(word) && word !== list[index - 1]) ||
      (word === "no" && list[index + 1] === "longer")
  ).length;

function expandWord(word: string): string[] {
  if (word === "let's") return ["let", "us"];
  if (IRREGULAR_NOT[word]) return [IRREGULAR_NOT[word], "not"];
  if (word.endsWith("n't")) return [word.slice(0, -3), "not"];
  for (const [suffix, full] of Object.entries(SUFFIXES)) {
    if (word.endsWith(suffix) && word.length > suffix.length) {
      return [word.slice(0, -suffix.length), full];
    }
  }
  return [word];
}

const expanded = (list: string[]) => list.flatMap(expandWord);

function sharedWords(original: string[], cleaned: string[]) {
  const remaining = new Map<string, number>();
  for (const word of original) remaining.set(word, (remaining.get(word) ?? 0) + 1);
  let shared = 0;
  for (const word of cleaned) {
    const count = remaining.get(word) ?? 0;
    if (count > 0) {
      remaining.set(word, count - 1);
      shared++;
    }
  }
  return shared;
}

function opener(list: string[]) {
  if (list[0] === "of" && list[1] === "course") return "of course";
  if (!list[0] || !OPENERS.has(list[0])) return null;
  return list[0] === "ok" ? "okay" : list[0];
}

function keepsSelfCorrectionTail(original: string[], cleaned: string[]) {
  let last: [number, number] | null = null;
  for (let start = 0; start < original.length; start++) {
    for (const marker of SELF_CORRECTIONS) {
      if (!marker.every((word, offset) => original[start + offset] === word)) continue;
      const end = start + marker.length;
      if (!last || end > last[0]) last = [end, start];
      else if (end === last[0]) last = [end, Math.min(last[1], start)];
    }
  }
  if (!last) return false;
  const [end, markerStart] = last;
  const tail = original.slice(end);
  if (!tail.length) return false;
  for (let kept = 0; kept <= markerStart; kept++) {
    if (
      markerStart - kept <= tail.length + 2 &&
      cleaned.length === kept + tail.length &&
      original.slice(0, kept).every((word, index) => cleaned[index] === word) &&
      tail.every((word, index) => cleaned[kept + index] === word)
    ) {
      return true;
    }
  }
  return false;
}

// A colon the speaker never said, outside a time like 5:30.
const hasRealColon = (text: string) => /(?<!\p{N})[:：]|[:：](?!\p{N})/u.test(text);
// A preamble's colon comes within its first few words ("Here's the text:").
const firstClause = (text: string) =>
  text
    .split(/[.!?;\n。！？；]/u)[0]
    .split(/\s+/u)
    .slice(0, 5)
    .join(" ");

/** Why a local cleanup answer may not replace the transcript, or null when it may. */
export function localCleanupRejection(original: string, cleaned: string): string | null {
  original = original.trim();
  cleaned = cleaned.trim();
  if (!original || !cleaned) return "empty";
  // Line breaks the speaker dictated ("new line") stay.
  if (cleaned.split("\n").length < original.split("\n").length) return "line_breaks_dropped";
  if ([...cleaned].length > ([...original].length * 3) / 2 + 16) return "much_longer";
  if (/\d/.test(cleaned)) {
    // Drop fillers before reading "one point uh twenty-five" as 1.25.
    const withoutFillers = original.replace(NUMBER_FILLERS, "");
    const spoken = spokenDigits(withoutFillers);
    // Change notation only when the rest of the words still match.
    const shape = (text: string) => words(text.replace(DIGITS, "0")).join(" ");
    // Never let spelling out an existing digit pass as a new spoken number.
    const formatted = /\d/.test(original) ? normalizeDigits(cleaned) : spokenDigits(cleaned);
    const output = shape(formatted);
    if (spoken !== original.toLowerCase() && shape(spoken) === output) {
      if (spoken.match(DIGITS)?.join(" ") !== formatted.match(DIGITS)?.join(" "))
        return "number_changed";
      original = spoken;
      cleaned = formatted;
    } else if (withoutFillers !== original) {
      // Check for a merge across a filler ("two uh three" to 23).
      const separate = spokenDigits(original);
      const joined = separate.replace(BETWEEN_DIGITS, "");
      if (joined !== separate && shape(joined.replace(NUMBER_FILLERS, "")) === output)
        return "number_changed";
    }
  }
  // Keep written numbers. Also check the reverse, so an extra number cannot
  // slip through when the model edits other words in the same sentence.
  if (!containsNumbersInOrder(cleaned, numbers(original))) return "number_changed";
  const outputDigits = spokenDigits(cleaned);
  const outputNumbers = numbers(outputDigits);
  if (outputNumbers.length) {
    const source = spokenDigits(original.replace(NUMBER_FILLERS, ""));
    const multipliers = (text: string) => text.match(/\d\s*(?:times\b|x\b|×)/g)?.length ?? 0;
    if (multipliers(outputDigits) > multipliers(source)) return "number_changed";
    if (!containsNumbersInOrder(source, outputNumbers)) {
      // A code read one digit at a time can be written as a single number.
      const combined = spokenDigits(original).replace(/\b\d(?: \d\b){2,}/g, (digits) =>
        digits.replaceAll(" ", "")
      );
      if (!containsNumbersInOrder(combined, outputNumbers)) return "number_changed";
    }
  }
  const originalWords = expanded(words(original));
  const cleanedWords = expanded(words(cleaned));
  if (!originalWords.length || !cleanedWords.length) return "empty";
  // An added negation flips the meaning as surely as a dropped one.
  if (negationCount(originalWords) !== negationCount(cleanedWords)) return "negation_changed";
  if (cleanedWords.length > originalWords.length * 2 + 4) return "many_more_words";
  // A cleanup may fix a misheard word, but it may not add more than a quarter
  // of the transcript (or three words, for a short one) of its own content.
  const originalSet = new Set(originalWords);
  const added = cleanedWords.filter(
    (word) => !originalSet.has(word) && !FUNCTION_WORDS.has(word) && !/^\p{N}+$/u.test(word)
  ).length;
  if (added > Math.max(3, Math.floor(originalWords.length / 4))) return "added_words";
  // An answer brings its own speaker ("I can help with that").
  const originalPeople = countBy(originalWords, (w) => PEOPLE.has(w));
  for (const word of cleanedWords) {
    if (PEOPLE.has(word) && !originalPeople.has(word)) return "new_pronoun";
  }
  // "Yes, ..." or "Sure, ..." the speaker did not say is a reply.
  const hearFix =
    originalWords[0] === "hear" &&
    originalWords.length === cleanedWords.length &&
    originalWords.slice(1).every((word, index) => cleanedWords[index + 1] === word);
  const cleanedOpener = opener(cleanedWords);
  if (cleanedOpener) {
    const firstSpoken = originalWords.findIndex((word) => !FILLERS.has(word));
    const originalOpener = opener(firstSpoken === -1 ? [] : originalWords.slice(firstSpoken));
    if (originalOpener !== cleanedOpener && !(cleanedOpener === "here" && hearFix)) {
      return "reply_opener";
    }
  }
  // "Here's the cleaned text: ..." is a preamble: a colon after words the
  // speaker did not say ("The agenda is as follows:" was said).
  const lead = firstClause(cleaned);
  if (
    !hasRealColon(original) &&
    hasRealColon(lead) &&
    !expanded(words(lead.split(/[:：]/u)[0])).every((word) => originalSet.has(word))
  ) {
    return "preamble";
  }
  const lowerOriginal = original.toLowerCase().replace(/’/gu, "'");
  const lowerCleaned = cleaned.toLowerCase().replace(/’/gu, "'");
  if (
    PREAMBLES.some(
      (phrase) =>
        lowerCleaned.includes(phrase) &&
        !lowerOriginal.includes(phrase) &&
        !(hearFix && phrase === "here is the")
    )
  ) {
    return "preamble";
  }
  const shared = sharedWords(originalWords, cleanedWords);
  if (shared / cleanedWords.length < 0.5) return "different_text";
  // A transcript may lose at most half its words, unless it kept the tail
  // after the speaker's last self-correction marker.
  if (
    shared / originalWords.length < 0.5 &&
    !onlySpokenNumberChanged(originalWords, cleanedWords) &&
    !(added === 0 && keepsSelfCorrectionTail(originalWords, cleanedWords))
  ) {
    return "dropped_text";
  }
  return null;
}

// British and American spellings of one word read the same.
const SPELLINGS: [RegExp, string][] = [
  [/^ok$/, "okay"],
  [/^grey/, "gray"],
  [/(?<=\w{2})our(?=$|s$|e|i|l|a|f)/, "or"],
  [/is(?=e$|es$|ed$|er$|ers$|ing$|ation$|ations$)/, "iz"],
  [/ys(?=e$|es$|ed$|ing$)/, "yz"],
  [/(?<=[bt])re(?=$|s$)/, "er"],
  [/ogue(?=$|s$)/, "og"],
  [/ence(?=$|s$)/, "ense"],
  [/(?<=\w{3})ll(?=ed$|er$|ing$)/, "l"],
];
const oneSpelling = (word: string) =>
  SPELLINGS.reduce((result, [british, american]) => result.replace(british, american), word);

// Names that sound alike have the same consonants ("quora ops", "QuorraOps").
const consonants = (word: string) => word.replace(/(?<!^)[aeiouy]/g, "").replace(/(.)\1+/g, "$1");

const FILLER_SOUND = /^(?:u+h+|u+m+|e+r+m*|h+m+)$/;
// Signs that carry meaning in numbers, money and code.
const SIGNS = /!=|[=<>%$€£+&|\\/@^]|(?<=\w)_(?=\w)|(?<![\w-])-(?=\d)/g;
const LIST_MARKERS = /^[ \t]*(?:[>*_]+[ \t]*)*\d+[.)][*_]*(?=[ \t])|^[ \t]*>+/gm;

/**
 * Why text with the saved instructions applied may not replace the cleaned text,
 * or null when it may. Nothing is left to clean here, so every word must stay,
 * except the words the instructions name.
 */
export function instructionsRejection(
  cleaned: string,
  output: string,
  instructions: string
): string | null {
  const named = words(instructions).filter((word) => !/\d/.test(word));
  const mayChange = new Set(
    expanded(named).filter(
      (word) =>
        !FUNCTION_WORDS.has(word) &&
        !NEGATIONS.has(word) &&
        !PEOPLE.has(word) &&
        !NUMBER_WORDS.has(word) &&
        !["no", "only", "not"].includes(word)
    )
  );
  // Capitals inside a sentence of the instructions mark names.
  const names = words(
    (instructions.match(/(?<=[\p{L},:] ["“']?)\p{Lu}[\p{L}\p{N}]{4,}/gu) ?? []).join(" ")
  );
  // Lists, quotes and number words are formatting.
  const [before, after] = [cleaned, output].map((text) => {
    const plain = spokenDigits(text.replace(LIST_MARKERS, ""));
    const list = expanded(words(plain)).flatMap((word) =>
      word === "cannot" ? ["can", "not"] : [word]
    );
    // A name in the instructions may be split or misheard in the text.
    for (let i = 0; i < list.length; i++) {
      for (const count of [3, 2, 1]) {
        const heard = list.slice(i, i + count).join("");
        const name =
          named.find((word) => word === heard) ??
          names.find((word) => consonants(word) === consonants(heard));
        if (name) {
          list.splice(i, count, name);
          break;
        }
      }
    }
    return {
      words: list.map(oneSpelling),
      signs: (plain.match(SIGNS) ?? []).filter((sign) => !instructions.includes(sign)).join(" "),
    };
  });
  if (!after.words.length) return "empty";
  if (before.signs !== after.signs) return "signs_changed";
  // Names in code, such as readCache, keep their capitals.
  const codeNames = cleaned.match(/\b[a-z]\w*[A-Z]\w*/g) ?? [];
  if (codeNames.some((name) => !output.includes(name) && !instructions.includes(name))) {
    return "name_changed";
  }
  return changedWords(before.words, after.words).every(
    (word) => mayChange.has(word) || FILLER_SOUND.test(word)
  )
    ? null
    : "words_changed";
}

// Longest common word sequence, from the end.
function commonLengths(before: string[], after: string[]): number[][] {
  const length = Array.from({ length: before.length + 1 }, () =>
    new Array<number>(after.length + 1).fill(0)
  );
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      length[i][j] =
        before[i] === after[j]
          ? length[i + 1][j + 1] + 1
          : Math.max(length[i + 1][j], length[i][j + 1]);
    }
  }
  return length;
}

// Every word that was dropped, added, replaced or moved.
function changedWords(before: string[], after: string[]): string[] {
  const length = commonLengths(before, after);
  const changed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      i++;
      j++;
    } else if (length[i][j + 1] >= length[i + 1][j]) changed.push(after[j++]);
    else changed.push(before[i++]);
  }
  return [...changed, ...before.slice(i), ...after.slice(j)];
}

// Only cut words added after an exact copy of every spoken word. A spelling
// change, a removed filler or a correction makes the boundary uncertain.
export function trimCopiedTail(transcript: string, output: string, after: string): string {
  if (!after.trim()) return output;
  const word = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
  const spoken = transcript.toLowerCase().match(word);
  const answer = [...output.matchAll(word)];
  if (!spoken || answer.length < spoken.length + 2) return output;
  if (spoken.some((w, i) => w !== answer[i][0].toLowerCase())) return output;

  const tail = answer.slice(spoken.length);
  const field = after.split("\n", 1)[0].toLowerCase().match(word);
  if (!field || tail.some((w, i) => w[0].toLowerCase() !== field[i])) return output;
  const cut = tail[0].index;
  const last = answer[spoken.length - 1];
  // Do not split a technical term or cross a line break.
  if (!/^[.,:!?]?[ \t]+$/.test(output.slice(last.index + last[0].length, cut))) return output;
  if (!/^[\p{L}\p{N}'’ ,\t]+\.?$/u.test(output.slice(cut))) return output;
  const kept = output.slice(0, cut).trimEnd();
  // A full sentence can precede a copy. Leave its period to the ending rules.
  return /^[ \t]*[,:]/.test(after) ? kept.replace(/[,:]$/, "") : kept;
}

// How many of the last spoken words are the written ones in another spelling, at most
// one letter apart: 1 for "jon" and "John", 2 for "type script" and "TypeScript".
function respelledWords(spoken: string[], written: string): number {
  if (written.length < 4) return 0;
  const start = spoken.findIndex((_, i) => {
    const heard = spoken.slice(i).join("");
    return (
      !/\d/.test(heard + written) &&
      heard[0] === written[0] &&
      Math.abs(heard.length - written.length) <= 1 &&
      levenshteinDistance(heard, written) <= 1
    );
  });
  return start < 0 ? 0 : spoken.length - start;
}

// Whether these dropped words are only fillers, or words that were just said.
function mayDrop(spoken: string[], from: number, to: number): boolean {
  const dropped = spoken
    .slice(from, to)
    .filter((word, i) => !FILLERS.has(word) && word !== spoken[from + i - 1]);
  return dropped.join(" ") === spoken.slice(Math.max(0, from - dropped.length), from).join(" ");
}

// Gives each answer word the number of its stretch. The words of one stretch were
// said in this order, and cleanup dropped nothing between them that it must keep.
// A word that was not said is a stretch of its own.
function spokenStretches(spoken: string[], answer: string[]): number[] {
  const length = commonLengths(spoken, answer);
  const stretches: number[] = [];
  let stretch = 0;
  let i = 0;
  let j = 0;
  for (;;) {
    const from = i;
    while (i < spoken.length && j < answer.length && spoken[i] !== answer[j]) {
      if (length[i][j + 1] >= length[i + 1][j]) j++;
      else i++;
    }
    const isEnd = i === spoken.length || j === answer.length;
    if (isEnd) {
      i = spoken.length;
      j = answer.length;
    }
    const added = answer.slice(stretches.length, j);
    const respelled = respelledWords(spoken.slice(from, i), added.join(""));
    if (!mayDrop(spoken, from, i - respelled)) stretch++;
    for (const _ of added) stretches.push(respelled ? stretch : ++stretch);
    if (added.length && !respelled) stretch++;
    if (isEnd) return stretches;
    stretches.push(stretch);
    i++;
    j++;
  }
}

// A run of this many answer words found in the field was copied from the field,
// unless the user said it too.
const COPIED_RUN = 6;

/**
 * Why a cleanup answer written with the field context may not replace the
 * transcript, or null when it may: it copied field text, or it is mostly other
 * words than the transcript (a translation, or the field rewritten).
 */
export function fieldContextRejection(
  transcript: string,
  output: string,
  context: FieldContext
): string | null {
  const withDigits = (text: string) =>
    expanded(words(spokenDigits(text.replace(NUMBER_FILLERS, ""))));
  const spoken = withDigits(transcript);
  const answer = withDigits(output);
  const original = ` ${spoken.join(" ")} `;
  const field = ` ${withDigits(`${context.before}\n${context.selected}\n${context.after}`).join(" ")} `;
  let stretches: number[] | null = null;
  // At a new line, cleanup can prepend the whole previous line as a sentence.
  // Check shorter matches only at this boundary, and keep a spoken repeat.
  if (context.before.endsWith("\n")) {
    const line = withDigits(context.before.trimEnd().split("\n").pop());
    if (
      line.length >= 2 &&
      line.length < COPIED_RUN &&
      answer.length > line.length &&
      line.every((word, i) => answer[i] === word) &&
      !original.includes(` ${line.join(" ")} `)
    ) {
      stretches = spokenStretches(spoken, answer);
      if (stretches[0] !== stretches[line.length - 1]) return "copied_field";
    }
  }
  for (let i = 0; i + COPIED_RUN <= answer.length; i++) {
    const run = ` ${answer.slice(i, i + COPIED_RUN).join(" ")} `;
    if (!field.includes(run) || original.includes(run)) continue;
    stretches ??= spokenStretches(spoken, answer);
    if (stretches[i] !== stretches[i + COPIED_RUN - 1]) return "copied_field";
  }
  const originalWords = expanded(words(transcript));
  const outputWords = expanded(words(output));
  // words() splits "123,000" in two, so a number written as digits is left out.
  const counted = outputWords.filter((word) => !/^\p{N}+$/u.test(word));
  if (counted.length && sharedWords(originalWords, counted) / counted.length < 0.5) {
    return "different_text";
  }
  return null;
}
