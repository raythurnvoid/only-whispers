const test = require("node:test");
const assert = require("node:assert/strict");

let localCleanupRejection;

test.before(async () => {
  ({ localCleanupRejection } = await import("../../src/utils/localCleanupGuard.ts"));
});

test("a local cleanup answer is rejected for each reason", () => {
  for (const [reason, original, cleaned] of [
    ["empty", "send the report today", "   "],
    ["empty", "...", "!!!"],
    ["line_breaks_dropped", "we ship on friday\nthen we rest", "We ship on Friday, then we rest."],
    ["much_longer", "send it", "Send it now, please, right away today, my friends."],
    ["number_changed", "meet at 5 pm", "Meet at 6 pm."],
    ["number_changed", "please use code 1234 for the door", "Please use code 4321 for the door."],
    ["negation_changed", "I can go tomorrow", "I can't go tomorrow."],
    ["negation_changed", "I can't go tomorrow", "I can go tomorrow."],
    ["many_more_words", "ok go", "a b c d e f g h i"],
    [
      "added_words",
      "please send the report to anna before the meeting today",
      "Please send the quarterly financial budget report to Anna before the board meeting today.",
    ],
    ["new_pronoun", "send the report today", "Send me the report today."],
    ["reply_opener", "is the build green", "Yes, the build is green."],
    ["reply_opener", "can you check the logs", "Sure, check the logs."],
    ["preamble", "send the report today", "Result: send the report today."],
    ["preamble", "send the report today", "Cleaned text — send the report today."],
    [
      "different_text",
      "book table italian place friday night for two people please now",
      "It is what it is, and that was that.",
    ],
    [
      "dropped_text",
      "please send the full quarterly report to the finance team today",
      "Send the report.",
    ],
  ]) {
    assert.equal(localCleanupRejection(original, cleaned), reason, `${original} → ${cleaned}`);
  }
});

test("a good local cleanup answer is accepted", () => {
  for (const [original, cleaned] of [
    // Contractions read as their expansions.
    ["it is not ready and we are not done", "It isn't ready, and we aren't done."],
    ["I cannot come today", "I can't come today."],
    ["let's meet at five", "Let us meet at five."],
    // Grammar words may be added.
    ["send report to anna", "Send the report to Anna."],
    // A self-correction drops the text before the marker.
    ["send it to john no wait send it to mary", "Send it to Mary."],
    // "No longer" is one negation, like "not ... anymore".
    ["i do not use it anymore", "I no longer use it."],
    // A colon later in the sentence is not a preamble.
    [
      "there are three things to bring tomorrow bread milk and eggs",
      "There are three things to bring tomorrow: bread, milk and eggs.",
    ],
    // A colon after words the speaker said is not a preamble.
    ["the agenda is as follows\nbudget\nhiring", "The agenda is as follows:\nBudget\nHiring"],
    // Dictated line breaks kept.
    ["buy milk\nbuy eggs", "Buy milk\nBuy eggs"],
    // Spoken numbers may become digits; dictated digits stay.
    ["meet me at three thirty", "Meet me at 3:30."],
    ["the budget is three hundred dollars", "The budget is $300."],
    ["call 555 1234 tomorrow", "Call 555-1234 tomorrow."],
    // A filler before the speaker's own "yes" is not a new opener.
    ["um yes the build is green", "Yes, the build is green."],
  ]) {
    assert.equal(localCleanupRejection(original, cleaned), null, `${original} → ${cleaned}`);
  }
});
