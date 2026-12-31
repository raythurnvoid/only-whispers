// A dictation that goes on with the sentence before the cursor starts small:
// "I sent the mail, " + "But the report is late." → "but the report is late."
// Only a word that needs its capital keeps it.

const { cursorPosition, PASTE_FIELD_CONTEXT } = require("./fieldContext");
// Made by scripts/build-capital-words.js from open texts.
const lists = require("./capitalWords.json");

const CAPITAL = new Set(lists.capital.split(" "));
const BEFORE_NAME = new Set(lists.beforeName.split(" "));
const SMALL = new Set(lists.small.split(" "));

// Words inside a sentence, where a capital means a name.
const INSIDE = /(?<=[\p{L}\p{N},;)] )\p{L}[\p{L}\p{N}]*/gu;

// "Great job! 🎉" and "Thanks. :)" end like "Great job!" and "Thanks."
const SMILEYS =
  /(?:\s*(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u200d|\ufe0f|[:;]-?[()DP]))+\s*$/u;

function goesOn(before) {
  const line = before.slice(before.lastIndexOf("\n") + 1).replace(/[^\S\n]+$/, "");
  // A line that has only a marker: "## ", "> ", "✅ ", "// ", "a) ", "(1) ", "- [x] ".
  if (
    !/[\p{L}\p{N}]/u.test(line) ||
    /^[\s>]*(?:[-*•]|\(?(?:\d+|[a-z])[.)])?\s*(?:\[[ x]\])?$/i.test(line)
  )
    return false;
  // The start of a quote.
  if (/(?:^|[\s([{])["']$|[“‘«„]$/.test(line)) return false;
  if (/\b(?:e\.g|i\.e|vs|approx)\.$/i.test(line)) return true;
  // "He left. (" and "**He left.** " end a sentence, "we can (" does not.
  before = before
    .replace(/(?<![:;]-?)[([{]\s*$/, "")
    .replace(SMILEYS, "")
    .replace(/[*_~]+\s*$/, "");
  return cursorPosition({ before, after: "" }) === "mid_sentence";
}

// A double click can include the space after the word. Reject partial or capped selections.
function replacesLowercaseWord(text, { before, selected, after }) {
  return (
    selected.length < PASTE_FIELD_CONTEXT.before &&
    /^\p{Ll}+[ \u00a0]*$/u.test(selected) &&
    /\s$/.test(before) &&
    (/\s$/.test(selected) || !after || /^[\s.,;:!?…)\]}”’»]/.test(after)) &&
    /^\p{Lu}\p{Ll}+[.,;:!?]?$/u.test(text)
  );
}

function needsCapital(text, field, isEnglishWord, dictionary, matchSelection) {
  const word = /^\p{L}[\p{L}\p{N}]*/u.exec(text)[0];
  const rest = text.slice(word.length);
  // "A test", "E-mail".
  if (/^(?:A(?=\s|$)|E(?=-\p{Ll}))/u.test(text)) return false;
  // "I", "X-ray", "NASA", "GitHub", "Main.py".
  if (word.length === 1 || /[\p{Lu}\p{N}]/u.test(word.slice(1)) || /^(?:[.@\\(]\w|_)/.test(rest))
    return true;
  // Hunspell does not know the "ain" of "ain't".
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

  // Outside English, trust a selected lowercase word over English name guesses.
  if (matchSelection) return false;
  if (CAPITAL.has(small)) return true;
  // "New York", but not "New API keys".
  if (BEFORE_NAME.has(small) && /^ \p{Lu}\p{Ll}+(?![\p{L}\p{N}])/u.test(rest)) return true;
  // Hunspell knows "Monday" and "Anna" only with a capital. A word it does not know at all
  // is more often a name ("Vercel") than a new word.
  return !isEnglishWord(small) && !SMALL.has(small);
}

function fitFirstLetter(text, field, isEnglishWord, dictionary = [], options = {}) {
  const { decision = {}, matchSelection } = options;
  decision.firstLetter = "kept";
  if (!/^\p{Lu}/u.test(text)) decision.letterReason = "no_capital";
  else if (!goesOn(field.before)) decision.letterReason = "not_continuation";
  else if (needsCapital(text, field, isEnglishWord, dictionary, matchSelection))
    decision.letterReason = "needs_capital";
  else {
    decision.firstLetter = "lowered";
    decision.letterReason = matchSelection ? "lowercase_selection" : "continuation";
    return text[0].toLowerCase() + text.slice(1);
  }
  return text;
}

module.exports = { fitFirstLetter, replacesLowercaseWord };
