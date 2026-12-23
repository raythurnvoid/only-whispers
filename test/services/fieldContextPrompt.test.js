const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const FIELD = {
  before: "Can you send me the ",
  selected: "",
  after: " before lunch?",
  atStart: true,
  atEnd: true,
};

test("the field context goes before the transcript, and only when there is one", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "only-whispers-field-prompt-" });
  const prompts = await vite.ssrLoadModule("/config/prompts.ts");
  const { FIELD_CONTEXT_SUFFIX, LOCAL_FIELD_CONTEXT_SUFFIX } = await vite.ssrLoadModule(
    "/config/prompts/index.ts"
  );
  const text = "final version of the report";

  // Without a context: exactly the strings sent before this feature.
  const today = `<transcript>\n${text}\n</transcript>\n\nOutput only the cleaned transcript.`;
  assert.equal(prompts.wrapCleanupTranscript(text), today);
  assert.equal(prompts.wrapCleanupTranscript(text, null), today);
  assert.equal(prompts.cleanupTranscriptStart(text, null), `<transcript>\n${text}`);

  // With one: the block in both strings, so the prefill can be continued.
  const start = prompts.cleanupTranscriptStart(text, FIELD);
  const full = prompts.wrapCleanupTranscript(text, FIELD);
  assert.ok(full.startsWith(start));
  for (const value of [start, full]) {
    assert.ok(
      value.startsWith(
        "<field_context>\n<before_cursor>Can you send me the </before_cursor>\n<after_cursor> before lunch?</after_cursor>\n</field_context>\n<transcript>\n"
      ),
      value
    );
  }

  // The rules are added last, only with a context.
  const base = prompts.getCleanupSystemPrompt(null, ["Zorbleck"], "en", "en", null);
  assert.equal(prompts.getCleanupSystemPrompt(null, ["Zorbleck"], "en", "en", null, false), base);
  assert.equal(
    prompts.getCleanupSystemPrompt(null, ["Zorbleck"], "en", "en", null, true),
    `${base}\n\n${FIELD_CONTEXT_SUFFIX}`
  );
  assert.match(base, /never translate/i);
  assert.doesNotMatch(FIELD_CONTEXT_SUFFIX, /translate/i);
  const ending = FIELD_CONTEXT_SUFFIX.split("\n").find((line) =>
    line.startsWith("- Last character")
  );
  assert.ok(ending.length <= 241);
  assert.match(ending, /even with a capital/);
  assert.match(ending, /only spoken words/);
  const localEnding =
    "- Last character: if the text after the cursor goes on with the same sentence (it starts with a lowercase word or a number), do not end the cleaned text with a period, even when the transcript ends with one. Otherwise end sentences as usual.";
  assert.equal(LOCAL_FIELD_CONTEXT_SUFFIX, FIELD_CONTEXT_SUFFIX.replace(ending, localEnding));
});
