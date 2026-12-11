const test = require("node:test");
const assert = require("node:assert/strict");

let applySpokenFormatting;

test.before(async () => {
  ({ applySpokenFormatting } = await import("../../src/utils/spokenFormatting.ts"));
});

const check = (cases) => {
  for (const [input, expected] of cases) {
    assert.equal(applySpokenFormatting(input), expected, JSON.stringify(input));
  }
};

test("break commands become new lines", () => {
  check([
    ["hello new line world", "hello\nworld"],
    ["first paragraph new paragraph second paragraph", "first paragraph\n\nsecond paragraph"],
    ["one line break two", "one\ntwo"],
    // Punctuation the speech model put around the command goes away.
    ["hello, new line, world.", "hello\nworld."],
  ]);
});

test("a break command after 'a', 'the' or 'my' names a thing and stays", () => {
  check([
    ["I need a new line of credit", "I need a new line of credit"],
    ["the new paragraph is better", "the new paragraph is better"],
    ["add my new line here", "add my new line here"],
    ["press the button called new line to save", "press the button called new line to save"],
    ["we launched a whole new line of products", "we launched a whole new line of products"],
    ["can you add a question mark", "can you add a question mark"],
    ["thanks new line the plan", "thanks\nthe plan"],
  ]);
});

test("quote commands wrap the quoted words", () => {
  check([
    ["he said open quote hello there close quote and left", 'he said "hello there" and left'],
    ["she said quote I am fine unquote and smiled", 'she said "I am fine" and smiled'],
    ["she said quote I am fine end quote and smiled", 'she said "I am fine" and smiled'],
  ]);
});

test("Spanish commands work, with or without accents", () => {
  check([
    ["hola nueva línea mundo", "hola\nmundo"],
    ["hola nueva linea mundo", "hola\nmundo"],
    ["primero nuevo párrafo segundo", "primero\n\nsegundo"],
    ["uno salto de línea dos", "uno\ndos"],
    ["dijo abre comillas hola cierra comillas", 'dijo "hola"'],
  ]);
});

test("words that only name a quote are left alone", () => {
  check([
    ["the so called quote unquote experts", "the so called quote unquote experts"],
    ["quote of the day", "quote of the day"],
    ["a famous quote from him", "a famous quote from him"],
    ["he said the end quote was fine", "he said the end quote was fine"],
  ]);
});

test("punctuation words become marks only where a mark belongs", () => {
  check([
    // "period" at the very end is left to the cleanup model.
    ["first item comma second item period", "first item, second item period"],
    ["Put a comma here", "Put a comma here"],
    ["use comma separated values", "use comma separated values"],
    ["Is it done question mark", "Is it done?"],
    ["wow exclamation mark new line next", "wow!\nnext"],
    ["I paid in that period", "I paid in that period"],
    ["done period new line next", "done.\nnext"],
    ["stop full stop new line go", "stop.\ngo"],
  ]);
});
