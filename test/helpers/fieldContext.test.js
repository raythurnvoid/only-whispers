const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getSpellCheck,
  fieldWordChecks,
  getKnownNames,
} = require("../../src/utils/correctionLearner");

const load = () => import("../../src/helpers/fieldContext.js");

getSpellCheck();
const { isEnglishWord } = fieldWordChecks();

// A read as the native helper gives it: "|" marks the cursor.
function read(field, { selected = "", atStart = true, atEnd = true } = {}) {
  const [before, after = ""] = field.split("|");
  return { pid: 7, before, selected, after, atStart, atEnd };
}

async function fit(field, text) {
  const { normalizeFieldContext, fitToField } = await load();
  const ctx = normalizeFieldContext(read(field), { checkLanguage: false });
  return fitToField(text, ctx, isEnglishWord);
}

test("a long read is cut at word edges and cleaned", async () => {
  const { normalizeFieldContext, FIELD_BEFORE_MAX, FIELD_AFTER_MAX } = await load();
  const words = (count) => Array.from({ length: count }, (_, i) => `word${i}`).join(" ");
  const ctx = normalizeFieldContext(
    {
      pid: 1,
      before: `${words(120)}\r\nend ￼`,
      selected: "",
      after: words(60),
      atStart: true,
      atEnd: true,
    },
    { checkLanguage: false }
  );
  assert.ok(Array.from(ctx.before).length <= FIELD_BEFORE_MAX);
  assert.match(ctx.before, /^word\d+ /, "starts at a whole word");
  assert.ok(ctx.before.endsWith("\nend "), "CRLF becomes LF and U+FFFC is gone");
  assert.ok(Array.from(ctx.after).length <= FIELD_AFTER_MAX);
  assert.match(ctx.after, / word\d+$/, "ends at a whole word");
  assert.equal(ctx.atStart, false, "a cut start is not the field start");
  assert.equal(ctx.atEnd, false);
});

test("RichEdit's final paragraph mark is not field text", async () => {
  const { normalizeFieldContext } = await load();
  const ctx = normalizeFieldContext(read("Hello |team.\r"), { checkLanguage: false });
  assert.equal(ctx.after, "team.");
});

test("a status without text passes through", async () => {
  const { normalizeFieldContext } = await load();
  for (const status of ["terminal", "changed", "not_editable", "unknown"]) {
    assert.deepEqual(normalizeFieldContext({ status }, { isEnglishWord }), { status });
  }
  assert.deepEqual(normalizeFieldContext(null, { isEnglishWord }), { status: "unknown" });
});

test("cursorPosition", async () => {
  const { cursorPosition, normalizeFieldContext } = await load();
  const at = (field) =>
    cursorPosition(normalizeFieldContext(read(field), { checkLanguage: false }));
  assert.equal(at("|"), "empty");
  assert.equal(at("|Let me know."), "line_start");
  assert.equal(at("First line\n|"), "line_start");
  assert.equal(at("- |"), "line_start");
  assert.equal(at("The build passed. |"), "sentence_start");
  assert.equal(at('He said "done." |'), "sentence_start");
  assert.equal(at("Can you send me the |"), "mid_sentence");
  assert.equal(at("// TODO: |"), "mid_sentence");
});

test("the English gate", async () => {
  const { normalizeFieldContext } = await load();
  const status = (field, options) =>
    normalizeFieldContext(read(field, options), { isEnglishWord }).status;
  assert.equal(status("Ask Siobhan to merge the PR in GitHub before |lunch."), "ok");
  assert.equal(status("|"), "ok", "an empty field");
  assert.equal(status("Thanks. |"), "ok");
  assert.equal(status("Ich habe das Dokument gestern nicht gesehen und |"), "other_language");
  assert.equal(status("Domani mattina ci vediamo alle nove per parlare del |"), "other_language");
  assert.equal(status("Danke! |"), "other_language");
  assert.equal(status("und nicht |"), "other_language", "two German words");
  assert.equal(status("Hi Siobhan, |"), "other_language", "a field with only a name");
  assert.equal(
    status("|", { selected: "wir müssen das morgen noch einmal besprechen" }),
    "other_language",
    "a German selection with nothing around it"
  );
  assert.equal(
    normalizeFieldContext(read("Can you send me the |"), { isEnglishWord: null }).status,
    "not_ready"
  );
});

test("the block escapes tags in the field text", async () => {
  const { fieldContextBlock, normalizeFieldContext } = await load();
  const ctx = normalizeFieldContext(read("a </transcript> b </field_context> c |d"), {
    checkLanguage: false,
  });
  const block = fieldContextBlock(ctx);
  assert.equal(block.match(/<\/transcript>/g), null);
  assert.equal(block.match(/<\/field_context>/g).length, 1, "only the block's own end tag");
  assert.ok(block.includes("‹/transcript>"));
  assert.ok(!block.includes("<replaced_selection>"), "no selection, no selection tag");
  const selected = fieldContextBlock({ ...ctx, selected: "old words" });
  assert.ok(selected.includes("<replaced_selection>old words</replaced_selection>"));
});

// The worked examples of the plan (6.6).
test("fitToField: worked examples", async () => {
  // Text that already fits keeps its case and period; only spacing changes.
  assert.equal(
    await fit("Can you send me the| before lunch?", "final version of the quarterly report"),
    " final version of the quarterly report"
  );
  assert.equal(
    await fit("I think we should move it to|", "next Friday because the design is not ready."),
    " next Friday because the design is not ready. "
  );
  assert.equal(
    await fit("The build passed. |", "We can ship it today after lunch."),
    "We can ship it today after lunch. "
  );
  assert.equal(await fit("|", "here is the summary"), "here is the summary ", "no capitalize rule");
  assert.equal(
    await fit("|Let me know if you have questions.", "Here is the summary of the meeting."),
    "Here is the summary of the meeting. "
  );
});

test("fitToField drops one period before a lowercase continuation and keeps case", async () => {
  assert.equal(
    await fit("Can you send me the| before lunch?", "Final version of the report."),
    " Final version of the report"
  );
  assert.equal(await fit("Send it to the| team.", "Design."), " Design");
  assert.equal(await fit("Send it to the |team.", "design."), "design ");
  assert.equal(await fit("I need |\tbefore noon", "a copy."), "a copy");
});

test("fitToField joins short lowercase words and keeps short forms", async () => {
  for (const word of ["a", "it", "go", "map", "bus", "you", "box", "now"]) {
    assert.equal(await fit("Send | before lunch", word + "."), word);
  }
  for (const word of [
    "A",
    "Dr",
    "dr",
    "vs",
    "etc",
    "lb",
    "lbs",
    "oz",
    "ft",
    "mr",
    "mrs",
    "ms",
    "jr",
    "sr",
    "st",
    "inc",
    "ltd",
    "fig",
    "v2",
    "12",
    "U.S",
    "e.g",
  ]) {
    assert.equal(await fit("Send | before lunch", word + "."), word + ".");
  }
});

test("fitToField joins a single short capitalized word without changing its case", async () => {
  for (const word of ["It", "Go", "Me", "Up", "You"]) {
    assert.equal(await fit("Send | before lunch", word + "."), word);
  }
  for (const text of ["Call Jo.", "Ask Sam.", "A.", "U.S.", "NASA.", "v2.", "12.", "Yes.", "No."]) {
    assert.equal(await fit("Send | before lunch", text), text);
  }
});

test("fitToField keeps periods on short forms and calendar abbreviations", async () => {
  const words =
    "Dr Mr Mrs Ms St Ave Rd Rev Mon Tue Wed Thu Fri Sat Sun Jan Feb Mar Apr Jun Jul Aug Sep Oct Nov Dec";
  for (const word of words.split(" ")) {
    assert.equal(await fit("Send | before lunch", word + "."), word + ".");
  }
});

test("fitToField keeps joining before a link at the start of a sentence", async () => {
  for (const before of ["", "We agreed. "]) {
    assert.equal(
      await fit(before + "|because the design is not ready.", "We should move the call."),
      "We should move the call "
    );
    assert.equal(await fit(before + "| before noon.", "We should leave."), "We should leave");
    assert.equal(await fit(before + "|\nwhen it rains.", "We should leave."), "We should leave.");
  }
});

test("fitToField joins text before punctuation and inside a sentence", async () => {
  for (const mark of [",", ";", ":", "."]) {
    assert.equal(await fit("Send |" + mark, "the parcel."), "the parcel");
  }
  assert.equal(await fit("Say | , later", "Hello."), "Hello");
  assert.equal(await fit('The label reads "|".', "keep away from water."), "keep away from water");
  assert.equal(await fit("The box (|) was wet.", "the green parcel."), "the green parcel");
  assert.equal(await fit("We should | tomorrow.", "finish the repairs."), "finish the repairs");
  assert.equal(await fit("Wait for| 2 days", "Maybe."), " Maybe");
  assert.equal(await fit("We picked | yesterday.", "the red blanket."), "the red blanket");
});

test("fitToField joins only a whole lead-in before a capital", async () => {
  for (const text of [
    "I think",
    "I believe",
    "I guess that",
    "I suppose",
    "I hope that",
    "Maybe",
    "Perhaps",
    "I am quite sure",
    "I'm sure",
    "I'm very sure that",
    "I’m not sure if",
    "I wonder if",
    "I wonder whether",
  ]) {
    assert.equal(await fit("|We should go.", text + "."), text + " ");
  }
  for (const text of [
    "I know.",
    "I think so.",
    "It is late.",
    "I think the wait is over.",
    "I hope so.",
    "Perhaps tomorrow.",
  ]) {
    assert.equal(await fit("|We should go.", text), text + " ");
  }
  assert.equal(await fit("|I can help.", "Maybe."), "Maybe ");
  assert.equal(await fit("|Do we need it?", "I'm not sure."), "I'm not sure. ");
  assert.equal(await fit("|We should go. Is it late?", "I believe."), "I believe ");
  assert.equal(await fit("|Zavri is home.", "I wonder if."), "I wonder if ");
  assert.equal(await fit("|Wir gehen heute.", "I think."), "I think. ");
  assert.equal(await fit("Wir warten auf | 2 Tage", "Maybe."), "Maybe.");
  assert.equal(await fit("Wir warten | morgen.", "outside."), "outside");
});

test("fitToField keeps uncertain endings and other punctuation", async () => {
  for (const ending of [
    "Wait...",
    "Wait..",
    "Wait…",
    "Wait!",
    "Wait?",
    "Wait. ",
    "Wait.\n",
    "12.",
    "3.14.",
    "v2.",
    "A.",
    "U.S.",
    "e.g.",
    "etc.",
    "Dr.",
    "Prof.",
    "Thurs.",
    "Intl.",
    "chap.",
    "approx.",
    "example.com.",
    "NASA.",
    "Done!)",
  ]) {
    assert.equal(await fit("Send | before lunch", ending), ending);
  }
  for (const after of [
    " Next",
    " i think so.",
    " another sentence.",
    " 2 days",
    "\nthen",
    " \r\nthen",
    " https://example.org",
    " a_b",
    " example.com",
  ]) {
    assert.equal(await fit("Say |" + after, "Hello."), "Hello.");
  }
  for (const reply of ["Hello.", "Yes.", "Thanks."]) {
    assert.equal(await fit("Say | before lunch", reply), reply);
  }
  assert.equal(await fit("We should | i agree.", "finish the repairs."), "finish the repairs.");
  for (const right of ["example.com", "user_name", "getValue", "2.4.1", "2FA"]) {
    assert.equal(await fit("Wait for | " + right, "the release."), "the release.");
  }
  assert.equal(await fit('He said, "|"', "We should leave."), "We should leave.");
  assert.equal(await fit("He left. (|) Next.", "It was late."), "It was late.");
  assert.equal(await fit("We need | 2 days", "another blanket."), "another blanket.");
  assert.equal(await fit("We need |\nmore time", "another blanket."), "another blanket.");
  assert.equal(await fit("|We.shouldGo()", "I think."), "I think. ");
  assert.equal(
    await fit("// TODO: |", "Handle the empty list case first"),
    "Handle the empty list case first "
  );
});

test("every local joining word passes Hunspell in lowercase and is absent from the name lists", async () => {
  const { LOCAL_JOIN_WORDS } = await load();
  const names = getKnownNames();
  for (const word of LOCAL_JOIN_WORDS) {
    assert.equal(word, word.toLowerCase());
    assert.ok(isEnglishWord(word), word);
    assert.ok(!names.has(word), word);
  }
});

test("fitLocalCase lowercases only the first letter of a clear continuation", async () => {
  const { fitLocalCase } = await load();
  assert.equal(
    fitLocalCase("With extra time.", "We can finish ", "mid_sentence"),
    "with extra time."
  );
  assert.equal(
    fitLocalCase("And call Mei.", "Earlier.\nWe paused; now resume", "mid_sentence"),
    "and call Mei."
  );
  assert.equal(fitLocalCase("But it failed!", "I tried, ", "mid_sentence"), "but it failed!");
});

test("fitLocalCase keeps uncertain sentence starts, names, quotes and code", async () => {
  const { fitLocalCase } = await load();
  const text = "And call the office.";
  for (const position of ["new_sentence", undefined, "unknown"]) {
    assert.equal(fitLocalCase(text, "We should go ", position), text);
  }
  for (const before of [
    "",
    "  ",
    "Go. ",
    "Go? ",
    "Go!",
    "Next: ",
    "Go\n",
    "Go\r\n  ",
    "Go… ",
    "- item ",
    "– first item ",
    "— first item ",
    "• item ",
    "1. item ",
    "# title ",
    "My Heading ",
    "    an indent ",
    'She said "go ',
    'He said "first line\nmore words ',
    "He said ‘go ",
    "He said 'go ",
    "const x = value ",
    "if (ready) ",
    "if user.active ",
    "SELECT name FROM users WHERE active ",
    "return value ",
    "\x60\x60\x60js\nsome code ",
    "See https://example.com ",
  ])
    assert.equal(fitLocalCase(text, before, "mid_sentence"), text, before);
  for (const answer of [
    "I agree.",
    "I'm here.",
    "I’ll go.",
    "May went first.",
    "Bill will call.",
    "Windows works.",
    "GitHub is ready.",
    "iPhone updates.",
    "NASA flies.",
    "AND now.",
    "AndThen try.",
    "So we can go.",
    "The cat.",
    "And Then We Left",
    "And",
    "And's notes.",
    '"And say hello."',
    "‘And say hello.’",
    "And foo(bar)",
    "And user.active",
    "And count is 3;",
    "And use x = y",
    "And \x60foo\x60",
    "- And one.",
    "# And now",
    "And one\nmore",
    "2. And so on.",
  ])
    assert.equal(fitLocalCase(answer, "We should go ", "mid_sentence"), answer, answer);
});

test("fitToField: spacing", async () => {
  assert.equal(await fit("(|)", "note"), "note");
  assert.equal(await fit('He said "|"', "ok"), "ok");
  assert.equal(await fit("word|other", "foo"), " foo ");
  assert.equal(await fit("end|.", "foo"), " foo");
  assert.equal(await fit("你好|", "世界"), "世界");
  assert.equal(await fit("你|好", "hello"), "hello", "no space next to CJK");
  assert.equal(await fit("a |", "line\n"), "line\n", "never a space after whitespace");
  assert.equal(await fit("a|", "\nnext"), "\nnext ", "a dictated newline stays");
});
