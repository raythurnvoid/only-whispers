const test = require("node:test");
const assert = require("node:assert/strict");

const { getSpellCheck, fieldWordChecks } = require("../../src/utils/correctionLearner");

const load = () => import("../../src/helpers/fieldContext.js");

getSpellCheck();
const { isEnglishWord, isLowercaseWord } = fieldWordChecks();

// A read as the native helper gives it: "|" marks the cursor.
function read(field, { selected = "", atStart = true, atEnd = true } = {}) {
  const [before, after = ""] = field.split("|");
  return { pid: 7, before, selected, after, atStart, atEnd };
}

async function fit(field, text, { dictionary = [], english = true } = {}) {
  const { normalizeFieldContext, fitToField } = await load();
  const ctx = normalizeFieldContext(read(field), { checkLanguage: false });
  return fitToField(text, ctx, {
    isLowercaseWord: english ? isLowercaseWord : null,
    dictionary,
  });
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
  // Raw or cleaned text that starts a sentence in mid sentence: first-word
  // case and the period.
  assert.equal(
    await fit("Can you send me the| before lunch?", "Final version of the report."),
    " final version of the report"
  );
  assert.equal(
    await fit("I checked it and| before we decide.", "We should wait. It is not ready."),
    " we should wait. It is not ready",
    "a cleaned answer of two sentences"
  );
  assert.equal(await fit("Send it to the| team.", "Design."), " design");
  assert.equal(await fit("Ask |about it.", "John."), "John ", "a capitalized Hunspell stem");
  assert.equal(await fit("Ask |about it.", "Siobhan."), "Siobhan ", "an unknown name");
  assert.equal(
    await fit("// TODO: |", "Handle the empty list case first"),
    "handle the empty list case first "
  );
});

test("fitToField: the period rule", async () => {
  assert.equal(await fit("Send it to the| team.", "Design."), " design", "looks past the space");
  assert.equal(await fit("Call|Let me know.", "John."), " John. ", "keeps it before a capital");
  assert.equal(await fit("Call|\nnext line", "John."), " John.", "keeps it before a newline");
  assert.equal(await fit("Wait for| 2 days", "Maybe."), " maybe", "drops it before a digit");
  assert.equal(await fit("So| and more", "Well..."), " well...", "never touches an ellipsis");
  assert.equal(await fit("So| and more", "Really?"), " really?");
});

test("fitToField: the lowercase rule", async () => {
  assert.equal(await fit("send it on| today", "Slack."), " slack");
  assert.equal(
    await fit("send it on| today", "Slack.", { dictionary: ["Slack"] }),
    " Slack",
    "a dictionary word keeps its case"
  );
  assert.equal(
    await fit("Send it to the| team.", "Design.", { english: false }),
    " Design",
    "skipped outside English"
  );
  assert.equal(await fit("move it to|", "Friday."), " Friday. ");
  assert.equal(await fit("then| said", "I'm late."), " I'm late");
  assert.equal(await fit("then| said", "NASA called."), " NASA called");
  assert.equal(
    await fit("then| said", "Kubernetes crashed."),
    " Kubernetes crashed",
    "an unknown word keeps its case"
  );
  assert.equal(await fit("then| said", "May."), " May", "may has a capitalized stem");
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
