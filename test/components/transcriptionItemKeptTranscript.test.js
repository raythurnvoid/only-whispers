const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");

// A failed history row keeps the transcript when only a step after
// transcription failed (#2676): it shows and copies the text, and its header
// names the failed edit rather than transcription.
const TRANSCRIPT = "Nova, this is a long note about the quarterly plan.";

const row = (overrides = {}) => ({
  id: 1,
  timestamp: "2026-10-19T09:00:00.000Z",
  created_at: "2026-10-19T09:00:00.000Z",
  has_audio: 1,
  audio_duration_ms: 5000,
  provider: null,
  model: null,
  route_kind: null,
  client_transcription_id: "client-1",
  cloud_id: null,
  sync_status: "pending",
  deleted_at: null,
  status: "failed",
  text: "",
  raw_text: null,
  error_message: "Selection edit could not safely verify the selected text",
  error_code: "SELECTION_EDIT_CAPTURE_FAILED",
  ...overrides,
});

async function loadTranscriptionItem(t) {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-transcription-item-test-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key) => key;
        export function useTranslation() { return { t, i18n: { language: "en" } }; }
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
    },
  });
  const { default: TranscriptionItem } = await vite.ssrLoadModule(
    "/components/ui/TranscriptionItem.tsx"
  );
  return TranscriptionItem;
}

const render = (TranscriptionItem, item) =>
  renderToStaticMarkup(
    React.createElement(TranscriptionItem, { item, onCopy() {}, onDelete() {} })
  );

test("history rows have no standalone review button and keep normal transcript editing", async (t) => {
  const TranscriptionItem = await loadTranscriptionItem(t);
  const completed = row({ status: "completed", text: TRANSCRIPT, raw_text: TRANSCRIPT });
  for (const item of [
    { ...completed, reference_text: null },
    { ...completed, text: "Revised text.", reference_text: "Saved words" },
    { ...completed, reference_text: "" },
    { ...completed, has_audio: 0 },
    row({ stt_raw_text: "" }),
    row(),
  ]) {
    const html = render(TranscriptionItem, item);
    assert.doesNotMatch(html, /controlPanel\.history\.(reviewWords|editReview)/);
    assert.equal(html.includes("controlPanel.history.editItem"), item.status === "completed");
    assert.equal(html.includes("controlPanel.history.playAudio"), !!item.has_audio);
    assert.ok(html.includes(item.text));
  }
});

test("a failed row renders its kept transcript and names the failed edit", async (t) => {
  const TranscriptionItem = await loadTranscriptionItem(t);

  const kept = render(TranscriptionItem, row({ text: TRANSCRIPT, raw_text: TRANSCRIPT }));
  assert.match(kept, new RegExp(`<p dir="auto"[^>]*>${TRANSCRIPT}</p>`));
  assert.match(kept, /controlPanel\.history\.editFailedTranscriptKept/);
  assert.doesNotMatch(kept, /controlPanel\.history\.transcriptionFailed/);
  assert.match(kept, /aria-label="controlPanel\.history\.copyText"/);

  for (const text of ["", "  \n "]) {
    const empty = render(TranscriptionItem, row({ text }));
    assert.match(empty, /controlPanel\.history\.transcriptionFailed/);
    assert.doesNotMatch(empty, /dir="auto"/);
    assert.doesNotMatch(empty, /controlPanel\.history\.copyText/);
  }
});

test("a key error points at the AI Models settings, and asks for a retry only with audio", async (t) => {
  const TranscriptionItem = await loadTranscriptionItem(t);

  const kept = render(
    TranscriptionItem,
    row({ text: TRANSCRIPT, raw_text: TRANSCRIPT, error_code: "PROVIDER_AUTH_FAILED" })
  );
  assert.match(kept, /controlPanel\.history\.failedCtaSettings/);
  assert.match(kept, /controlPanel\.history\.failedCtaAndRetry/);
  // The hints stay above the transcript, which can run to thousands of words.
  assert.ok(kept.indexOf("failedCtaSettings") < kept.indexOf(TRANSCRIPT));

  const noAudio = render(TranscriptionItem, row({ has_audio: 0, error_code: "API_KEY_MISSING" }));
  assert.match(noAudio, /controlPanel\.history\.failedCtaSettings/);
  assert.doesNotMatch(noAudio, /failedCtaAndRetry/);
});

test("copy and the settings hint act on the kept transcript row", async (t) => {
  const TranscriptionItem = await loadTranscriptionItem(t);
  const container = installInteractiveDom(t);
  const root = createRoot(container);
  const copied = [];
  const opened = [];

  await React.act(async () =>
    root.render(
      React.createElement(TranscriptionItem, {
        item: row({ text: TRANSCRIPT, raw_text: TRANSCRIPT, error_code: "PROVIDER_AUTH_FAILED" }),
        onCopy: (text) => copied.push(text),
        onDelete() {},
        onOpenSettings: (section) => opened.push(section),
      })
    )
  );

  const click = (element) =>
    React.act(async () =>
      element.dispatchEvent({ type: "click", bubbles: true, button: 0, preventDefault() {} })
    );
  const button = (predicate) =>
    findElement(container, (element) => element.tagName === "BUTTON" && predicate(element));

  await click(button((el) => el.getAttribute("aria-label") === "controlPanel.history.copyText"));
  assert.deepEqual(copied, [TRANSCRIPT]);

  await click(button((el) => el.textContent === "controlPanel.history.failedCtaSettings"));
  assert.deepEqual(opened, ["llms"]);

  await React.act(async () => root.unmount());
});

test("the copy button shows a check for two seconds, only when the copy worked", async (t) => {
  const TranscriptionItem = await loadTranscriptionItem(t);
  const container = installInteractiveDom(t);
  const root = createRoot(container);
  let copyWorks = false;
  const renderRow = () =>
    React.act(async () =>
      root.render(
        React.createElement(TranscriptionItem, {
          item: row({ status: "completed", text: TRANSCRIPT, raw_text: TRANSCRIPT }),
          onCopy: async () => copyWorks,
          onDelete() {},
        })
      )
    );
  await renderRow();

  const copyButton = () =>
    findElement(
      container,
      (el) =>
        el.tagName === "BUTTON" && el.getAttribute("aria-label") === "controlPanel.history.copyText"
    );
  const icon = () =>
    findElement(copyButton(), (el) => el.getAttribute?.("data-icon"))?.getAttribute("data-icon");
  const click = () =>
    React.act(async () =>
      copyButton().dispatchEvent({ type: "click", bubbles: true, button: 0, preventDefault() {} })
    );

  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.equal(icon(), "copy");
  await click();
  assert.equal(icon(), "copy", "a failed copy shows no check");

  copyWorks = true;
  await click();
  assert.equal(icon(), "check", "a copy that worked shows a check");
  await React.act(async () => t.mock.timers.tick(1999));
  assert.equal(icon(), "check");
  await React.act(async () => t.mock.timers.tick(1));
  assert.equal(icon(), "copy", "the copy icon comes back after two seconds");

  await React.act(async () => root.unmount());
});
