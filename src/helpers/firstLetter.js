// A dictation that goes on with the sentence before the cursor starts small:
// "I sent the mail, " + "But the report is late." → "but the report is late."
// Only a word that needs its capital keeps it.

const { cursorPosition } = require("./fieldContext");
// Made by scripts/build-capital-words.js from open text.
const lists = require("./capitalWords.json");

const CAPITAL = new Set(lists.capital.split(" "));
const BEFORE_NAME = new Set(lists.beforeName.split(" "));
const SMALL = new Set(lists.small.split(" "));

// Words inside a sentence, where a capital means a name.
const INSIDE = /(?<=[\p{L}\p{N},;)] )\p{L}[\p{L}\p{N}]*/gu;

function goesOn(before) {
  const line = before.slice(before.lastIndexOf("\n") + 1).replace(/[^\S\n]+$/, "");
  // A heading, a quoted line or a check box starts a line too.
  if (/^\s*(?:#+|>+|[-*•]\s*\[[ x]?\])$/i.test(line)) return false;
  // The start of a quote.
  if (/(?:^|[\s([{])["']$|[“‘«„]$/.test(line)) return false;
  // "He left. (" starts a sentence, "we can (" does not.
  before = before.replace(/[([{]\s*$/, "");
  return cursorPosition({ before, after: "" }) === "mid_sentence";
}

function needsCapital(text, field, isEnglishWord, dictionary) {
  const word = /^\p{L}[\p{L}\p{N}]*/u.exec(text)[0];
  const rest = text.slice(word.length);
  if (word === "A" && /^(?:\s|$)/.test(rest)) return false;
  // "I", "X", "NASA", "GitHub", "Main.py".
  if (word.length === 1 || /[\p{Lu}\p{N}]/u.test(word.slice(1)) || /^(?:[._/@\\(]+\w|_)/.test(rest))
    return true;
  if (/^n['’]t\b/i.test(word.slice(-1) + rest)) return false;
  if (
    dictionary.some(
      (entry) => text.startsWith(entry) && !/^[\p{L}\p{N}]/u.test(text.slice(entry.length))
    )
  )
    return true;

  const small = word.toLowerCase();
  // The same word elsewhere in the dictation or the field.
  const same = `${field.before}\n${rest}\n${field.after}`
    .match(INSIDE)
    ?.filter((other) => other.toLowerCase() === small);
  if (same?.length) return !same.includes(small);

  if (CAPITAL.has(small)) return true;
  if (BEFORE_NAME.has(small) && /^ \p{Lu}[\p{L}\p{N}]/u.test(rest)) return true;
  // Hunspell knows "Monday" and "Anna" only with a capital.
  return !isEnglishWord(small) && !SMALL.has(small);
}

function fitFirstLetter(text, field, isEnglishWord, dictionary = []) {
  if (!/^\p{Lu}/u.test(text) || !goesOn(field.before)) return text;
  if (needsCapital(text, field, isEnglishWord, dictionary)) return text;
  return text[0].toLowerCase() + text.slice(1);
}

module.exports = { fitFirstLetter };
