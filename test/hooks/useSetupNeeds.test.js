const test = require("node:test");
const assert = require("node:assert/strict");

let setupNeeds;
test.before(async () => {
  ({ setupNeeds } = await import("../../src/hooks/useSetupNeeds.ts"));
});

const CLOSED = { speech: false, cleanup: false };
const SPEECH = { speech: true, cleanup: false };
const CLEANUP = { speech: false, cleanup: true };
const BOTH = { speech: true, cleanup: true };

// Everything works: no Mistral key, Kiita and Qwen run, nobody is signed in.
const speech = (status) => ({ usable: false, provider: "kiita", ...status });
const qwen = (status) => ({ retrying: false, removed: false, ...status });
const HEALTHY = {
  setup: { mistralKey: "none", dictating: false },
  speech: speech({ state: "ready" }),
  cleanup: qwen({ state: "ready" }),
  chatgpt: { signedIn: false },
};
const key = (mistralKey) => ({ setup: { mistralKey, dictating: false } });

// Each case: a name, what differs from the healthy app, and what the window
// asks for when it was closed before and when it was open for both before.
const cases = [
  [
    "1 Speech downloads, no key",
    { speech: speech({ state: "downloading", percent: 4 }) },
    SPEECH,
    SPEECH,
  ],
  ["1 Speech files are gone, no key", { speech: speech({ state: "missing" }) }, SPEECH, SPEECH],
  [
    "2 the Speech download stopped, no key",
    { speech: speech({ state: "error", problem: "download" }) },
    SPEECH,
    SPEECH,
  ],
  [
    "3 Speech starts: an open window waits",
    { speech: speech({ state: "starting" }) },
    CLOSED,
    SPEECH,
  ],
  [
    "4 Speech did not start",
    { speech: speech({ state: "error", problem: "runtime" }) },
    CLOSED,
    CLOSED,
  ],
  [
    "4 Speech has too little graphics memory",
    { speech: speech({ state: "error", problem: "memory" }) },
    CLOSED,
    CLOSED,
  ],
  [
    "5 the old model works while the new one downloads",
    { speech: speech({ state: "downloading", usable: true, provider: "parakeet" }) },
    CLOSED,
    CLOSED,
  ],
  [
    "5 the old model works and the update stopped",
    { speech: speech({ state: "error", problem: "download", usable: true }) },
    CLOSED,
    CLOSED,
  ],
  ["6 Mistral rejects the key, local model installed", key("rejected"), CLOSED, CLOSED],
  [
    "7 Mistral rejects the key, no local model",
    { ...key("rejected"), speech: speech({ state: "downloading" }) },
    SPEECH,
    SPEECH,
  ],
  [
    "8 a saved key without an answer (no internet, rate limit), no local model",
    { ...key("unchecked"), speech: speech({ state: "downloading" }) },
    CLOSED,
    SPEECH, // A new key: the window waits for Mistral.
  ],
  [
    "8 Mistral accepted the key, no local model",
    { ...key("accepted"), speech: speech({ state: "error", problem: "download" }) },
    CLOSED,
    CLOSED,
  ],
  [
    "9 the graphics card is gone, Parakeet downloads",
    {
      speech: speech({ state: "downloading", provider: "parakeet" }),
      cleanup: qwen({ state: "missing", unsupported: "gpu" }),
    },
    SPEECH,
    SPEECH,
  ],
  [
    "10 signed out, Qwen was never downloaded",
    { cleanup: qwen({ state: "missing" }) },
    CLEANUP,
    CLEANUP,
  ],
  [
    "10 signed out, the user removed Qwen",
    { cleanup: qwen({ state: "missing", removed: true }) },
    CLOSED,
    CLOSED,
  ],
  [
    "10 the user signed out, no Qwen",
    { cleanup: qwen({ state: "missing" }), chatgpt: { signedIn: false, signedOut: true } },
    CLOSED,
    CLOSED,
  ],
  [
    "10 before the download at launch goes on",
    { cleanup: qwen({ state: "missing", retrying: true }) },
    CLOSED,
    CLOSED,
  ],
  ["11 Qwen downloads", { cleanup: qwen({ state: "downloading" }) }, CLOSED, CLOSED],
  [
    "11 the Qwen download tries again by itself",
    { cleanup: qwen({ state: "error", retrying: true }) },
    CLOSED,
    CLOSED,
  ],
  [
    "12 the Qwen download stopped for good",
    { cleanup: qwen({ state: "error" }) },
    CLEANUP,
    CLEANUP,
  ],
  [
    "12 the same, after the user signed out",
    { cleanup: qwen({ state: "error" }), chatgpt: { signedIn: false, signedOut: true } },
    CLEANUP,
    CLEANUP,
  ],
  [
    "13 Qwen starts again or has too little memory",
    { cleanup: qwen({ state: "ready", runtimeError: true, retrying: true, problem: "memory" }) },
    CLOSED,
    CLOSED,
  ],
  [
    "14 the sign-in ended, Qwen installed",
    { chatgpt: { signedIn: false, expired: true } },
    CLOSED,
    CLOSED,
  ],
  [
    "15 OpenAI ended the sign-in, Qwen was removed before",
    {
      chatgpt: { signedIn: false, expired: true },
      cleanup: qwen({ state: "missing", removed: true }),
    },
    CLEANUP,
    CLEANUP,
  ],
  [
    "15 OpenAI ended the sign-in, Qwen was never downloaded",
    { chatgpt: { signedIn: false, expired: true }, cleanup: qwen({ state: "missing" }) },
    CLEANUP,
    CLEANUP,
  ],
  ["16 Mac or Linux, signed out", { cleanup: null }, CLOSED, CLOSED],
  [
    "16 no graphics card for Qwen, signed out",
    { cleanup: qwen({ state: "missing", removed: true, unsupported: "gpu" }) },
    CLOSED,
    CLOSED,
  ],
  [
    "17 old driver, signed out",
    { cleanup: qwen({ state: "error", unsupported: "driver" }) },
    CLOSED,
    CLOSED,
  ],
  [
    "18 both missing",
    { speech: speech({ state: "downloading" }), cleanup: qwen({ state: "missing" }) },
    BOTH,
    BOTH,
  ],
  [
    "18 signed in, only Speech missing",
    {
      speech: speech({ state: "downloading" }),
      cleanup: qwen({ state: "missing", removed: true }),
      chatgpt: { signedIn: true },
    },
    SPEECH,
    SPEECH,
  ],
  [
    "20 the login file can't be read, no Qwen",
    {
      chatgpt: { signedIn: false, unknown: true },
      cleanup: qwen({ state: "missing", removed: true }),
    },
    CLOSED,
    CLEANUP,
  ],
  [
    "20 no status can be read",
    { setup: undefined, speech: undefined, cleanup: undefined, chatgpt: undefined },
    CLOSED,
    BOTH,
  ],
];

for (const [name, facts, fromClosed, fromOpen] of cases) {
  test("setup window, state " + name, () => {
    assert.deepEqual(setupNeeds({ ...HEALTHY, ...facts }, CLOSED), fromClosed, "was closed");
    assert.deepEqual(setupNeeds({ ...HEALTHY, ...facts }, BOTH), fromOpen, "was open");
  });
}

test("the setup window stays closed while everything works", () => {
  assert.equal(setupNeeds(HEALTHY, CLOSED), CLOSED, "the same object, so nothing renders again");
});

test("the setup window waits for the end of a dictation, since it turns the hotkeys off", () => {
  const facts = {
    ...HEALTHY,
    setup: { mistralKey: "rejected", dictating: true },
    speech: speech({ state: "downloading" }),
  };
  assert.deepEqual(setupNeeds(facts, CLOSED), CLOSED);
  facts.setup.dictating = false;
  assert.deepEqual(setupNeeds(facts, CLOSED), SPEECH);
});
