const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/windowSizeLadder.js");

test("the recording window fits the compact listening pill footprint", async () => {
  const { WINDOW_SIZES } = require("../../src/helpers/windowConfig");
  const { VOICE_PILL_FOOTPRINT } = await import("../../src/helpers/voicePillPresentation.js");

  // The RECORDING footprint exists to host the compact recording pill; the
  // window must never shrink below what the pill renders.
  assert.ok(WINDOW_SIZES.RECORDING.width >= VOICE_PILL_FOOTPRINT.recording.width);
  assert.ok(WINDOW_SIZES.RECORDING.height >= VOICE_PILL_FOOTPRINT.recording.height);
});

test("base state with nothing active", async () => {
  const { resolveMainWindowSizeKey } = await load();
  assert.equal(
    resolveMainWindowSizeKey({
      panelOpen: false,
      toastCount: 0,
      compactPill: false,
    }),
    "BASE"
  );
});

test("compact listening pill grows the window", async () => {
  const { resolveMainWindowSizeKey } = await load();
  assert.equal(
    resolveMainWindowSizeKey({
      panelOpen: false,
      toastCount: 0,
      compactPill: true,
    }),
    "RECORDING"
  );
});

test("a toast outranks the listening pill so both fit", async () => {
  const { resolveMainWindowSizeKey } = await load();
  assert.equal(
    resolveMainWindowSizeKey({
      panelOpen: false,
      toastCount: 1,
      compactPill: true,
    }),
    "WITH_TOAST"
  );
});

test("the assistant panel wins over everything", async () => {
  const { resolveMainWindowSizeKey } = await load();
  assert.equal(
    resolveMainWindowSizeKey({
      panelOpen: true,
      toastCount: 2,
      compactPill: true,
    }),
    "ASSISTANT"
  );
  assert.equal(
    resolveMainWindowSizeKey({
      panelOpen: true,
      toastCount: 0,
      compactPill: false,
    }),
    "ASSISTANT"
  );
});

test("a toast dismissing never shrinks the window below an active state", async () => {
  const { resolveMainWindowSizeKey, SIZE_RANK } = await load();
  // Toast dismissal while recording resolves to RECORDING, not BASE.
  const during = resolveMainWindowSizeKey({
    panelOpen: false,
    toastCount: 0,
    compactPill: true,
  });
  assert.equal(during, "RECORDING");
  assert.ok(SIZE_RANK[during] > SIZE_RANK.BASE);
});

test("every ladder size key has a native footprint in WINDOW_SIZES", async () => {
  const { SIZE_RANK, resolveMainWindowSizeKey } = await load();
  const { WINDOW_SIZES } = require("../../src/helpers/windowConfig");

  // A ladder key missing from WINDOW_SIZES makes windowManager silently fall
  // back to the BASE footprint. Cover both the ranked keys and every key the
  // resolver can actually return across its whole input domain.
  const ladderKeys = new Set(Object.keys(SIZE_RANK));
  for (const panelOpen of [false, true]) {
    for (const toastCount of [0, 1]) {
      for (const compactPill of [false, true]) {
        ladderKeys.add(resolveMainWindowSizeKey({ panelOpen, toastCount, compactPill }));
      }
    }
  }

  for (const key of ladderKeys) {
    const size = WINDOW_SIZES[key];
    assert.ok(size, `WINDOW_SIZES is missing ladder key ${key}`);
    assert.equal(typeof size.width, "number");
    assert.equal(typeof size.height, "number");
  }
});

test("size ranks order every key", async () => {
  const { SIZE_RANK } = await load();
  assert.ok(
    SIZE_RANK.BASE < SIZE_RANK.RECORDING &&
      SIZE_RANK.RECORDING < SIZE_RANK.WITH_TOAST &&
      SIZE_RANK.WITH_TOAST < SIZE_RANK.ASSISTANT
  );
});
