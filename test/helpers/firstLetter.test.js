const test = require("node:test");
const assert = require("node:assert/strict");

const { getSpellCheck, fieldWordChecks } = require("../../src/utils/correctionLearner");
const { fitFirstLetter } = require("../../src/helpers/firstLetter");

getSpellCheck();
const { isEnglishWord } = fieldWordChecks();

// "|" marks the cursor.
const fit = (field, text, dictionary) => {
  const [before, after = ""] = field.split("|");
  return fitFirstLetter(text, { before, after }, isEnglishWord, dictionary);
};
const small = (text) => text[0].toLowerCase() + text.slice(1);

test("a dictation that goes on with the sentence starts small", () => {
  const text = "But the report is late.";
  for (const before of [
    "I sent the mail, ",
    "I sent the mail,",
    "I sent the mail ",
    "I sent the mail",
    "I sent the mail,\u00a0",
    "I sent the mail; ",
    "I sent the mail \u2014 ",
    "Three things: ",
    "I sent the mail (",
    "First line.\nI sent the mail, ",
    "- I sent the mail ",
    "1. I sent the mail ",
    "# The mail ",
    "Hi Anna ",
    "I sent the mail 😀 ",
    "Bring some fruit, e.g. ",
  ]) {
    assert.equal(fit(`${before}|`, text), small(text), before);
  }
  for (const text of [
    "Yes.",
    "Maybe",
    "A test.",
    "It's late.",
    "Don't wait.",
    "We'll see.",
    "What Anna said is right.",
    "Refactoring takes time.",
    "Colour is optional.",
    "Webhook calls fail.",
    "Ain't it late.",
    "E-mail me.",
    "And/or we go.",
    "Maybe...we should.",
    "My GitHub token expired.",
    "New API keys are needed.",
    "Your English is good.",
    "Open Figma first.",
    "Docs are ready.",
    "Well-known names.",
  ]) {
    assert.equal(fit("I think, |", text), small(text), text);
  }
});

test("a new sentence, line or quote keeps the capital", () => {
  const text = "But the report is late.";
  for (const before of [
    "",
    "  ",
    "I sent the mail. ",
    "I sent the mail.\u00a0",
    "Did you see it? ",
    "Wow! ",
    "Wait\u2026 ",
    'She said "done." ',
    "(I sent it.) ",
    "He said «done.» ",
    "I said 好。 ",
    "**I sent it.** ",
    "I sent the mail.\n",
    "I sent the mail,\n",
    "Hi Anna,\n\n",
    "- ",
    "Tasks:\n* ",
    "2. ",
    "- [ ] ",
    "## ",
    "> ",
    'He said, "',
    "He said, \u201c",
    "He left. (",
    "Great job! 🎉 ",
    "Thanks. :) ",
    "I can't come. :( ",
    "I can't come. ;-( ",
    "Great job! 🇮🇹 ",
    "Done.\n✅ ",
    "- [x] ",
    "1. [ ] ",
    "1. [x] ",
    "a) ",
    "(1) ",
    "> 1) ",
    "// ",
  ]) {
    assert.equal(fit(`${before}|`, text), text, JSON.stringify(before));
  }
  for (const text of ["\nBut now.", "\n\nBut now.", '"But now."', "- But now.", "but now."]) {
    assert.equal(fit("I think, |", text), text);
  }
});

test("a word that needs its capital keeps it", () => {
  for (const text of [
    "I agree.",
    "I'm here.",
    "I\u2019ll go.",
    "NASA flies.",
    "OK, go.",
    "GitHub is up.",
    "iPhone works.",
    "X-rays help.",
    "Main.py fails.",
    "Anna will call.",
    "Anna's car is here.",
    "Siobhan will call.",
    "Mark will call.",
    "Berlin is cold.",
    "Monday works.",
    "August works.",
    "German is hard.",
    "Google is down.",
    "Windows is slow.",
    "New York is far.",
    "United Airlines called.",
  ]) {
    assert.equal(fit("I think, |", text), text, text);
  }
});

test("a word that can be a name follows the more common use", () => {
  for (const text of ["Will it work?", "May I go?", "So it is.", "New ideas help.", "Target it."]) {
    assert.equal(fit("I think, |", text), small(text), text);
  }
});

test("the dictation, the field and the Dictionary show how a word is written", () => {
  const text = "Slack is down.";
  assert.equal(fit("I think, |", text), small(text));
  assert.equal(
    fit("I think, |", "Slack is down, so open Slack again."),
    "Slack is down, so open Slack again."
  );
  assert.equal(fit("I opened Slack, but |", text), text);
  assert.equal(fit("I think, | so close Slack.", text), text);
  assert.equal(fit("I think, |", text, ["Slack"]), text);
  assert.equal(
    fit("I think, |", "Slack Connect is down.", ["Slack Connect"]),
    "Slack Connect is down."
  );
  assert.equal(fit("I think, |", "Slacking is bad.", ["Slack"]), "slacking is bad.");
  assert.equal(fit("The figma file and |", "Figma links."), "figma links.");
});

test("the small letter does not change what happens to the final period", async () => {
  const { fitToField } = await import("../../src/helpers/fieldContext.js");
  for (const [field, text, pasted] of [
    ["Send | before lunch", "It.", "it"],
    ["Send | before lunch", "Good.", "good"],
    ["Send | before lunch", "Yes.", "yes."],
    ["Say | …", "Yes.", "yes."],
    ["Say | , later", "Hello.", "hello"],
    ["Hi Anna, |", "Thanks.", "thanks. "],
    ["Run `git add .` | but check the files", "Then commit.", "then commit"],
  ]) {
    const [before, after] = field.split("|");
    const paste = (words) => fitToField(words, { before, after }, isEnglishWord);
    assert.equal(paste(fit(field, text)), pasted, field);
    assert.equal(small(paste(text)), pasted, field);
  }
});
