const test = require("node:test");
const assert = require("node:assert/strict");

let writeSpokenEmails;
let losesAddress;

test.before(async () => {
  ({ writeSpokenEmails, losesAddress } = await import("../../src/utils/addresses.ts"));
});

test("a spoken email becomes a real address", () => {
  for (const [spoken, written] of [
    ["anna dot b dot miller at example dot com", "anna.b.miller@example.com"],
    // Kiita writes the dots itself.
    [
      "My email is anna.b.miller at example.com, thanks.",
      "My email is anna.b.miller@example.com, thanks.",
    ],
    ["Write to Anna.B.Miller at Example.com.", "Write to anna.b.miller@example.com."],
    ["Write to Anna.b.Miller at example.com.", "Write to anna.b.miller@example.com."],
    ["Write to anna dot miller at example.com.", "Write to anna.miller@example.com."],
    [
      "Ask tom underscore baker at mail dot example dot co dot uk?",
      "Ask tom_baker@mail.example.co.uk?",
    ],
    ["Ask a dot miller at example dot com", "Ask a.miller@example.com"],
    ["It came from no.reply at example.com", "It came from no.reply@example.com"],
    ["Ask anna dot c at example dot com", "Ask anna.c@example.com"],
    ["Ask sarah.h at example.com", "Ask sarah.h@example.com"],
    ["Ask anna-maria.miller at example.com", "Ask anna-maria.miller@example.com"],
    ["Ask anna.miller at example.com.au", "Ask anna.miller@example.com.au"],
    ["Ask anna dot miller@example dot com", "Ask anna.miller@example.com"],
    ["Ask tom_baker at example.org", "Ask tom_baker@example.org"],
    ["Ask john42 at example dot net", "Ask john42@example.net"],
    [
      "Add anna dot miller at example dot com and paul.jones at example.it to it.",
      "Add anna.miller@example.com and paul.jones@example.it to it.",
    ],
    [
      "It is anna dot miller at example dot com, no, sorry, anna dot mills at example dot com.",
      "It is anna.miller@example.com, no, sorry, anna.mills@example.com.",
    ],
  ]) {
    assert.equal(writeSpokenEmails(spoken), written);
    assert.equal(writeSpokenEmails(written), written, "written addresses stay");
  }
});

test("a dictation that is only an email has no final period", () => {
  for (const spoken of [
    "Anna dot b dot miller at example dot com.",
    "anna.b.miller at example.com.",
    "anna.b.miller@example.com.",
  ]) {
    assert.equal(writeSpokenEmails(spoken), "anna.b.miller@example.com");
  }
  assert.equal(writeSpokenEmails("Example.com."), "Example.com.");
});

test("other text with at and dot stays as it is", () => {
  for (const text of [
    "Look at example.com for it.",
    "Meet kate at example dot com.",
    "Meet Kate at example.com.",
    "We looked at the dot at noon.",
    "Put the dot there at example dot com.",
    "Version 2.5 at example.com is old.",
    "The v2.5 at example.com is old.",
    "The v2 at example.com is old, and the 3pm at example.com too.",
    "Open index.html at example.com.",
    "Open index.php at example.com.",
    "Open config.toml at example.com.",
    "Open favicon.ico at example.com.",
    "Get archive.tar.gz at example.com.",
    "Version two dot five at example dot com",
    "Get python3.12 at example.org.",
    "The well-known at example.com",
    "Write to Anna.Miller@Example.com.",
    "Compare docs.example.com at example.org.",
    "Node.js at example.com",
    "Send anna.miller at noon.",
    "I was at work.Then at example.com.",
    "anna dash b dot miller at example dot com",
    "anna dot b, no, sorry, dot c dot miller at example dot com",
    "anna dot miller at example dot com dot zz",
    "So my email is anna b miller at gmail dot com, but check it.",
    "So my email is annabmiller at gmail.com.",
  ]) {
    assert.equal(writeSpokenEmails(text), text);
  }
});

const MAIL = "anna.b.miller@example.com";

test("cleanup may not lose or change a full address", () => {
  for (const [spoken, cleaned] of [
    [`Send it to ${MAIL} today.`, "Send it today."],
    [`Send it to ${MAIL} today.`, "Send it to anna.miller@example.com today."],
    [`Send it to ${MAIL} today.`, "Send it to b.miller@example.com today."],
    [`Send it to ${MAIL} today.`, `Send it to x.${MAIL} today.`],
    [`Send it to ${MAIL} today.`, `Send it to ${MAIL}.br today.`],
    [`Send it to ${MAIL} today.`, "Send it to Anna B Miller today."],
    ["Open docs.example.com/setup now.", "Open docs.example.com now."],
    ["Open docs.example.com/setup now.", "Open the docs now."],
    ["Open www.example.org.", "Open www.example.com."],
    ["Open https://example.xyz/a?b=1.", "Open it."],
    // Two addresses, one of them gone.
    [`Add ${MAIL} and tom@example.org.`, `Add ${MAIL}.`],
    [`Add ${MAIL} and tom@example.org.`, "Add tom@example.org."],
    // The address is said in words, and all of it is gone.
    ["The plan is ready. My email is anna b miller at example dot com.", "The plan is ready."],
    ["The plan is on example dot com slash setup, so read it.", "The plan is ready, so read it."],
    // Other signs in the address, or words in place of it.
    [`Send it to ${MAIL}.`, "Send it to annabmiller@example.com."],
    ["It is annabmiller@example.com.", "It is anna.b.miller@example.com."],
    [`Send it to ${MAIL}.`, "Send it to Anna B Miller at example.com."],
    ["It is miller@example.com.", "It is tom.miller@example.com.br."],
    // Nobody said these parts.
    ["Look at example.com.", "Look at info@example.com."],
    ["It is anabmiller at example dot com.", "It is anna.b.miller@example.com."],
    ["Open example.com.", "Open example.com/wrong."],
    // The field text has another address, and the model took that one.
    [`Send it to ${MAIL}.`, "Send it to tom@example.org."],
  ]) {
    assert.equal(losesAddress(spoken, cleaned), true, `${spoken} -> ${cleaned}`);
  }
});

test("an address that is still there is not a loss", () => {
  for (const [spoken, cleaned] of [
    [`um send it to ${MAIL}`, `Send it to ${MAIL}.`],
    [`Send it to ${MAIL}.`, `Send it to <${MAIL.toUpperCase()}>.`],
    [`${MAIL}, again ${MAIL}`, MAIL],
    ["Open docs.example.com/setup.", "Open `https://docs.example.com/setup/`."],
    ["Open https://www.example.org.", "Open www.example.org."],
    ["Open example.com slash setup.", "Open example.com/setup."],
    [`Add ${MAIL} and tom@example.org.`, `- tom@example.org\n- ${MAIL}`],
    // Not a full address in the speech, so the models may write it.
    ["Meet kate at example.com.", "Meet kate@example.com."],
    ["It is anna b miller at gmail.com.", "It is anna.b.miller@gmail.com."],
    ["It is anna b miller at gmail dot com.", "It is anna.b.miller@gmail.com."],
    // The speaker said the rest of the address in words, before or after it.
    ["It is anna b miller@example.com.", "It is anna.b.miller@example.com."],
    ["It is anna b miller at my company.com.", "It is anna.b.miller@mycompany.com."],
    ["It is anna underscore miller@example.com.", "It is anna_miller@example.com."],
    ["It is anna dot b dot, um, miller at example.com.", "It is anna.b.miller@example.com."],
    ["It is anna plus test at example.com.", "It is anna+test@example.com."],
    ["It is anna minus miller at example.com.", "It is anna-miller@example.com."],
    ["Open example.com forward slash setup.", "Open example.com/setup."],
    ["Open docs dot example.com.", "Open docs.example.com."],
    ["Open my dash example.com.", "Open my-example.com."],
    ["Open example.co dot uk.", "Open example.co.uk."],
    // Said in words, and kept as words.
    ["Look at example dot com.", "Look at example dot com."],
    ["Look at example dot com.", "Look at example.com."],
    ["It was the dot com boom.", "It was the dot-com boom."],
    ["um we use dot net at work", "We use .NET at work."],
    ["um it was a big dot com company", "It was a big dot-com company."],
    // Nothing to protect. An address of the field is not looked for.
    ["Send it to her.", "Send it to her."],
    ["Fix it.it fails in main.py and Node.js.", "Fix it. It fails in main and Node."],
    ["Wait...com is short.", "Wait, com is short."],
  ]) {
    assert.equal(losesAddress(spoken, cleaned), false, `${spoken} -> ${cleaned}`);
  }
});

test("a misheard address may become the one in the Dictionary", () => {
  const right = "anna.thurn.mill@example.com";
  const loses = (spoken, cleaned, dictionary) =>
    losesAddress(`Send it to ${spoken} today.`, `Send it to ${cleaned} today.`, dictionary);
  for (const [spoken, cleaned, dictionary] of [
    ["ana.turn.mill@example.com", right, [right]],
    ["hannah.thorne.mill@example.com", right.toUpperCase(), ["Voxtral", right]],
    ["ana.turn.mill@example.com", right, ["Anna", "Thurn"]],
    ["ana.turn.mill@example.com", right, ["Anna Thurn"]],
    ["tom@superbase.com", "tom@supabase.com", ["Supabase"]],
    ["docs.versel.com/setup", "docs.vercel.com/setup", ["Vercel"]],
    ["anna@example.de", "anna@example.dev", ["anna@example.dev"]],
  ]) {
    assert.equal(loses(spoken, cleaned, dictionary), false, `${spoken} -> ${cleaned}`);
    assert.equal(loses(spoken, cleaned, []), true, `${spoken} -> ${cleaned}, no Dictionary`);
  }
  for (const [spoken, cleaned, dictionary] of [
    // One changed part is not in the Dictionary.
    ["ana.turn.mill@example.com", "anna.torn.mill@example.com", ["Anna", right]],
    ["ana.mill@example.com", "anna.mill@example.org", ["Anna"]],
    // Another ending or number.
    ["anna@example.de", "anna@example.dev", ["Dev"]],
    ["anna1@example.com", "anna2@example.com", ["anna2@example.com"]],
    // Another person, not a misheard name.
    ["tom.mill@example.com", "anna.mill@example.com", ["Anna", "anna.mill@example.com"]],
    ["anna.d@example.com", "anna.b@example.com", ["anna.b@example.com"]],
    // Other signs, more parts or fewer parts.
    ["anna.mill@example.com", "anna-mill@example.com", ["Anna", "Mill"]],
    ["ana.mill@example.com", "anna.mill@example.com.br", ["Anna"]],
    ["ana.turn.mill@example.com", "anna.mill@example.com", ["Anna"]],
    // One of two addresses is gone.
    ["mary@example.com and mark@example.com", "mark@example.com", ["Mark", "mark@example.com"]],
  ]) {
    assert.equal(loses(spoken, cleaned, dictionary), true, `${spoken} -> ${cleaned}`);
  }
});

test("a corrected address may go, the last one stays", () => {
  const old = "anna.miller@example.com";
  const right = "anna.mills@example.com";
  for (const words of [
    ", no, sorry, ",
    ", no ",
    ". Sorry, I mean ",
    " uh wait, no, it is ",
    ", or rather ",
    ", scratch that, ",
    ". Oops, I meant ",
    ", I'm sorry, ",
    ", make that ",
    ", hold on, ",
    ", ah no, ",
    ", not that, sorry, ",
    ", no, sorry, send it to ",
    ", no wait, let's use ",
    ", sorry, the right one is ",
    ", nope, my email is ",
    ", I meant to say ",
  ]) {
    const spoken = `Send it to ${old}${words}${right} today.`;
    assert.equal(losesAddress(spoken, `Send it to ${right} today.`), false, words);
    assert.equal(losesAddress(spoken, `Send it to ${old} today.`), true, words);
    assert.equal(losesAddress(spoken, "Send it today."), true, words);
    assert.equal(losesAddress(spoken, spoken), false, words);
  }
  // Only the domain is corrected.
  assert.equal(
    losesAddress(`Use ${old}, no, sorry, example.org.`, "Use anna.miller@example.org."),
    false
  );
  // Two corrections in a row.
  assert.equal(
    losesAddress(`Use a.b@example.com, no, ${old}, no, ${right}.`, `Use ${right}.`),
    false
  );
  // Not sure that it is a correction: both must stay.
  for (const spoken of [
    `Use ${old}. ${right}.`,
    `Use ${old}, that was wrong, ${right}.`,
    `Use ${old} and ${right}, no, wait.`,
    `Use ${old}, sorry that this took so long for all of you, and ${right}.`,
    `Use ${old}, no, sorry, the other one.`,
    `Use ${old}, not ${right}.`,
    `Use ${old}. Please send it to ${right}.`,
    `Use ${old}. Actually, also add ${right}.`,
    `Use ${old}. No rush. Use ${right} too.`,
    `Use ${old}. Sorry for the delay. Also ${right}.`,
  ]) {
    assert.equal(losesAddress(spoken, `Use ${right}.`), true, spoken);
  }
});
