const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { deferred } = require("../helpers/harness/deferred");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");

const H = "controlPanel.history.";
const reviewWords = `${H}reviewWords${H}developerOnly`;
const editReview = `${H}editReview${H}developerOnly`;
const MOCKS = {
  "react-i18next": `
    const t = (key) => key;
    export function useTranslation() { return { t, i18n: { language: "en" } }; }
    export const initReactI18next = { type: "3rdParty", init() {} };
  `,
  // This fake page has no real focus or layers. "dismiss" stands for Esc, the X
  // and a click outside.
  "@radix-ui/react-dialog": `
    import React from "react";
    const Box = ({ children, onOpenAutoFocus, onCloseAutoFocus, onInteractOutside, ...props }) =>
      React.createElement("div", props, children);
    const Close = React.createContext(() => {});
    export const Root = ({ open, onOpenChange, children }) =>
      open && React.createElement(Close.Provider, { value: () => onOpenChange(false) },
        React.createElement("section", null, children));
    export const Portal = ({ children }) => children;
    export const Overlay = Box;
    export const Title = Box;
    export const Description = Box;
    export const Content = Box;
    export const Trigger = Box;
    const CloseButton = () => {
      const close = React.useContext(Close);
      return React.createElement("button", { onClick: close }, "dismiss");
    };
    export { CloseButton as Close };
  `,
  "/usePalazzoTheme": "export function usePalazzoTheme() {}",
  "/services/ReasoningService":
    "export default { processText: (text, model) => window.cleanUp(text, model) };",
  "/dropdown-menu": `
    import React from "react";
    const Box = ({ children }) => children;
    export const DropdownMenu = Box;
    export const DropdownMenuTrigger = Box;
    export const DropdownMenuContent = Box;
    export const DropdownMenuItem = ({ children, onSelect, disabled }) =>
      React.createElement("button", { role: "menuitem", onClick: onSelect, disabled }, children);
  `,
};

const row = (overrides = {}) => ({
  id: 5,
  desktop_rev: 1,
  timestamp: "2026-12-23T09:00:00.000Z",
  status: "completed",
  text: "Clean words.",
  raw_text: "um clean words",
  stt_raw_text: "um clean words",
  reference_text: null,
  has_audio: 1,
  error_message: null,
  error_code: null,
  ...overrides,
});

async function setup(t, electronAPI = {}) {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount()));
  const api = new Proxy(electronAPI, {
    get: (known, name) =>
      known[name] ?? (/^on[A-Z]/.test(name) ? () => () => {} : async () => undefined),
  });
  installBrowserGlobals(t, {
    window: { electronAPI: api, location: { search: "?panel=true" } },
  });
  const load = async () =>
    createRendererServer(t, {
      cachePrefix: "only-whispers-history-dialogs-",
      noExternal: ["react-i18next", "@radix-ui/react-dialog"],
      mockModules: MOCKS,
    });
  const container = installInteractiveDom(t);
  // React looks for input events in the document when it loads.
  const { createRoot } = require("react-dom/client");
  const { createElement } = globalThis.document;
  globalThis.document.createElement = (tagName) => {
    const element = createElement(tagName);
    return tagName === "textarea"
      ? Object.assign(element, { value: "", setSelectionRange() {} })
      : element;
  };
  const mount = (vite, element) =>
    vite.ssrLoadModule("/components/ui/Toast.tsx").then(async ({ ToastProvider }) => {
      if (root) await React.act(async () => root.unmount());
      root = createRoot(container);
      return React.act(async () => root.render(React.createElement(ToastProvider, null, element)));
    });
  const button = (label) =>
    findElement(
      container,
      (el) =>
        el.tagName === "BUTTON" &&
        (el.getAttribute("aria-label") ?? el.textContent.trim()) === label
    );
  const click = async (element) => {
    assert.ok(element, "the button is there");
    await React.act(async () =>
      element.dispatchEvent({ type: "click", bubbles: true, button: 0, preventDefault() {} })
    );
  };
  // The last open dialog is the one on top.
  const dismiss = () =>
    click(container.querySelectorAll("button").findLast((el) => el.textContent === "dismiss"));
  const type = (text) =>
    React.act(async () => {
      const field = container.querySelector("textarea");
      field.value = text;
      field.dispatchEvent({ type: "input", bubbles: true });
    });
  return { container, load, mount, button, click, dismiss, type };
}

// The control panel's Home page with these history items.
async function showHome(t, { items = [row()], ...electronAPI } = {}) {
  const page = await setup(t, {
    getTranscriptionSnapshot: async () => ({ transcriptions: items.slice(0, 50), revision: "1" }),
    getTranscription: async (id) => items.find((item) => item.id === id) ?? null,
    ...electronAPI,
  });
  const vite = await page.load();
  const { default: ControlPanel } = await vite.ssrLoadModule("/components/ControlPanel.tsx");
  const { SettingsProvider } = await vite.ssrLoadModule("/hooks/useSettings.ts");
  const open = () =>
    page.mount(
      vite,
      React.createElement(
        SettingsProvider,
        null,
        React.createElement(ControlPanel, { setupNeeds: { speech: false, cleanup: false } })
      )
    );
  await open();
  return { ...page, reopen: open, vite };
}

test("play and copy path send only the history id, and need a recording", async (t) => {
  const calls = [];
  const page = await showHome(t, {
    openTranscriptionAudio: async (...args) => calls.push(["play", ...args]),
    copyTranscriptionAudioPath: async (...args) => calls.push(["copy", ...args]),
  });
  await page.click(page.button(`${H}playAudio`));
  await page.click(page.button(`${H}copyPath`));
  assert.deepEqual(calls, [
    ["play", 5],
    ["copy", 5],
  ]);
});

test("an item without a recording has no play and no copy path", async (t) => {
  const page = await showHome(t, { items: [row({ has_audio: 0 })] });
  assert.ok(!page.button(`${H}playAudio`));
  assert.ok(!page.button(`${H}copyPath`));
  assert.ok(page.button(`${H}viewRawTranscript`));
});

test("the raw transcript opens in a dialog that names it and copies it", async (t) => {
  const copied = [];
  const page = await showHome(t);
  globalThis.navigator.clipboard = { writeText: async (text) => copied.push(text) };
  assert.doesNotMatch(page.container.textContent, /um clean words/);
  await page.click(page.button(`${H}viewRawTranscript`));
  const dialog = page.container.querySelector("section");
  assert.match(
    dialog.textContent,
    /history\.rawTranscript.*rawTranscriptDescription.*um clean words/
  );
  await page.click(page.button(`${H}copyRawTranscript`));
  assert.deepEqual(copied, ["um clean words"]);
  await page.dismiss();
  assert.ok(!page.container.querySelector("section"));
});

test("an edit is saved from the dialog", async (t) => {
  const saved = [];
  const page = await showHome(t, {
    updateTranscriptionText: async (...args) => {
      saved.push(args);
      return { success: true, transcription: row({ text: args[1] }) };
    },
  });
  await page.click(page.button(`${H}editItem`));
  assert.match(page.container.querySelector("section").textContent, /history\.editTitle/);
  await page.type("Better words.");
  await page.click(page.button("common.save"));
  assert.deepEqual(saved, [[5, "Better words.", 1]]);
  assert.ok(!page.container.querySelector("section"), "the dialog closes after a save");
  assert.match(page.container.textContent, /Better words\./, "the row shows the new text");
});

for (const [field, open, save, write] of [
  ["text", H + "editItem", "common.save", "updateTranscriptionText"],
  ["reference_text", reviewWords, H + "confirmWords", "setTranscriptionReference"],
]) {
  test(`concurrent changes to ${field} need a choice before saving the draft`, async (t) => {
    let update;
    let current = row();
    const writes = [];
    const page = await showHome(t, {
      canReviewTranscriptions: async () => field === "reference_text",
      getTranscriptionSnapshot: async () => ({
        transcriptions: [current],
        revision: String(current.desktop_rev),
      }),
      onTranscriptionUpdated: (callback) => (update = callback),
      [write]: async (...args) => {
        writes.push(args);
        return { success: true, transcription: { ...current, [field]: args[1], desktop_rev: 4 } };
      },
    });
    const draft = () => page.container.querySelector("textarea");
    const change = async (value) => {
      current = { ...current, [field]: value, desktop_rev: current.desktop_rev + 1 };
      await React.act(async () => update({ ...current, revision: String(current.desktop_rev) }));
    };
    await page.click(page.button(open));
    await page.type("My draft");
    await change("Phone edit");
    assert.equal(draft().value, "My draft");
    assert.match(
      page.container.querySelector("section").textContent,
      /Phone edit/,
      "compare in the editor"
    );
    assert.ok(page.button(save).getAttribute("disabled") != null);
    await React.act(async () =>
      draft().dispatchEvent({ type: "keydown", key: "Enter", ctrlKey: true, bubbles: true })
    );
    assert.equal(writes.length, 0, "the shortcut cannot overwrite a change");
    await page.click(page.button(H + "useLatest"));
    assert.equal(draft().value, "Phone edit", "reload only by choice");
    await page.type("Second draft");
    await change("Another edit");
    await page.click(page.button(H + "keepDraft"));
    assert.equal(draft().value, "Second draft");
    assert.equal(writes.length, 0, "keeping the draft does not save it");
    await page.click(page.button(save));
    assert.deepEqual(writes, [[5, "Second draft", 3]], "fresh Save uses the compared revision");
  });

  test(`phone deletion closes the ${field} editor`, async (t) => {
    let remove;
    const items = [row()];
    const page = await showHome(t, {
      items,
      canReviewTranscriptions: async () => field === "reference_text",
      onTranscriptionDeleted: (callback) => (remove = callback),
    });
    await page.click(page.button(open));
    await page.type("Local draft");
    items.pop();
    await React.act(async () => remove({ id: 5, revision: "2" }));
    assert.equal(page.container.querySelectorAll("textarea").length, 0, "deleted draft is gone");
  });
}

test("a stale Review save shows confirmed silence and later removal as different changes", async (t) => {
  let update;
  const items = [row()];
  const writes = [];
  const page = await showHome(t, {
    items,
    canReviewTranscriptions: async () => true,
    setTranscriptionReference: async (...args) => {
      writes.push(args);
      return { success: false };
    },
    onTranscriptionUpdated: (callback) => (update = callback),
  });
  await page.click(page.button(reviewWords));
  await page.type("Review draft");
  items[0] = row({ reference_text: "", desktop_rev: 2 });
  await page.click(page.button(H + "confirmWords"));
  assert.deepEqual(writes, [[5, "Review draft", 1]], "Save uses the opening revision");
  assert.match(page.container.querySelector("section").textContent, /history\.noSpeech/);
  assert.ok(page.button(H + "removeReview").getAttribute("disabled") != null);
  items[0] = row({ desktop_rev: 3 });
  await React.act(async () => update({ ...items[0], revision: "3" }));
  assert.match(page.container.querySelector("section").textContent, /history\.noReview/);
  assert.ok(!page.button(H + "removeReview"));
  await page.click(page.button(H + "useLatest"));
  assert.equal(page.container.querySelector("textarea").value, items[0].stt_raw_text);
});

test("phone edits off the first page still reach the draft, and Clear closes it", async (t) => {
  const items = [row()];
  let added, updated, cleared;
  const late = deferred();
  const reads = [];
  let current = late.promise;
  const page = await showHome(t, {
    items,
    getTranscription: async (id) => {
      reads.push(id);
      return current;
    },
    onTranscriptionAdded: (callback) => (added = callback),
    onTranscriptionUpdated: (callback) => (updated = callback),
    onTranscriptionsCleared: (callback) => (cleared = callback),
  });
  await page.click(page.button(H + "editItem"));
  await page.type("My draft");
  items.unshift(...Array.from({ length: 50 }, (_, i) => row({ id: 55 - i })));
  await React.act(async () => added({ ...items[0], revision: "51" }));
  current = row({ text: "Edited off page", desktop_rev: 2 });
  await React.act(async () => updated({ ...current, revision: "52" }));
  await React.act(async () => late.resolve(null));
  assert.deepEqual(reads, [5, 5], "only the open row needs a lookup");
  assert.equal(page.container.querySelector("textarea")?.value, "My draft");
  assert.match(page.container.querySelector("section").textContent, /Edited off page/);
  current = null;
  items.length = 0;
  await React.act(async () => cleared({ revision: "53" }));
  assert.equal(page.container.querySelectorAll("textarea").length, 0, "Clear closes the editor");
});

test("Clear after an upload uses its revision even if speech failed before the added event", async (t) => {
  let revision = "1";
  let added;
  const items = [row({ id: 4, has_audio: 0 })];
  const cleared = [];
  const page = await showHome(t, {
    getTranscriptionSnapshot: async () => ({ transcriptions: items.slice(), revision }),
    onTranscriptionAdded: (callback) => (added = callback),
    importAudioFile: async () => {
      revision = "3";
      const transcription = row({ text: "", status: "failed", desktop_rev: 2 });
      items.unshift(transcription);
      return { success: true, transcription, revision };
    },
    retryTranscription: async () => ({ success: false }),
    clearTranscriptions: async (rev) => {
      cleared.push(rev);
      return { success: false };
    },
  });
  await page.click(page.button(H + "uploadAudio"));
  const canRetry = !!page.button(H + "retryTranscription");
  await page.click(page.button(H + "clearAll"));
  await React.act(async () => added({ ...items[0], revision: "3" }));
  revision = "4";
  items.unshift(row({ id: 6 }));
  await React.act(async () => added({ ...items[0], revision }));
  await page.click(page.button("Confirm"));
  assert.deepEqual(cleared, ["3"], "Clear uses the upload revision from when it opened");
  assert.ok(canRetry, "the upload stays for Retry");
});

test("audio expiry removes Play and Review and updates Clear without a focus change", async (t) => {
  let update;
  let current = row();
  const cleared = [];
  const page = await showHome(t, {
    canReviewTranscriptions: async () => true,
    getTranscriptionSnapshot: async () => ({
      transcriptions: [current],
      revision: String(current.desktop_rev),
    }),
    onTranscriptionUpdated: (callback) => (update = callback),
    clearTranscriptions: async (rev) => {
      cleared.push(rev);
      return { success: true };
    },
  });
  await page.click(page.button(reviewWords));
  await page.type("Review draft");
  current = row({ has_audio: 0, desktop_rev: 2 });
  await React.act(async () => update({ revision: "2" }));
  assert.equal(page.container.querySelectorAll("textarea").length, 0, "expired Review closes");
  assert.ok(!page.button(H + "playAudio"));
  assert.ok(!page.button(reviewWords));
  await page.click(page.button(H + "clearAll"));
  await page.click(page.button("Confirm"));
  assert.deepEqual(cleared, ["2"]);
});

test("typed text stays when its row leaves the list, the page changes or the save fails", async (t) => {
  let addRow, showWord;
  let word = null;
  const items = Array.from({ length: 50 }, (_, i) => row({ id: 100 - i, text: `Item ${100 - i}` }));
  const page = await showHome(t, {
    items,
    onTranscriptionAdded: (callback) => (addRow = callback),
    onShowDictionaryWord: (callback) => (showWord = callback),
    getPendingDictionaryWord: async () => word,
    // The row was deleted in the meantime.
    updateTranscriptionText: async () => ({ success: true, transcription: null }),
  });
  const edits = page.container
    .querySelectorAll("button")
    .filter((el) => el.getAttribute("aria-label") === `${H}editItem`);
  await page.click(edits.at(-1));
  await page.type("Typed for a long time");
  const kept = (when) =>
    assert.equal(page.container.querySelector("textarea")?.value, "Typed for a long time", when);

  items.unshift(row({ id: 101, text: "New dictation" }));
  await React.act(async () => addRow({ ...items[0], revision: "2" }));
  assert.doesNotMatch(page.container.textContent, /Item 51/, "the edited row is gone");
  kept("a new dictation pushed the row out");
  await page.click(page.button("common.save"));
  assert.match(page.container.textContent, /saveFailed/);
  kept("the save failed");
  word = "Kiita";
  await React.act(async () => showWord());
  assert.doesNotMatch(page.container.textContent, /New dictation/, "Home is closed");
  kept("the Dictionary page opened");
});

for (const [name, open, title] of [
  ["edit", `${H}editItem`, `${H}editTitle`],
  ["review", reviewWords, `${H}reviewHint`],
]) {
  test(`closing a changed ${name} by accident asks first`, async (t) => {
    const page = await showHome(t, { canReviewTranscriptions: async () => name === "review" });
    const field = () => page.container.querySelector("textarea");

    await page.click(page.button(open));
    assert.ok(page.container.querySelector("section").textContent.includes(title));
    await page.dismiss();
    assert.ok(!field(), "unchanged text closes at once");

    await page.click(page.button(open));
    await page.type("Typed for a long time");
    await page.dismiss();
    assert.equal(field()?.value, "Typed for a long time", "the text is still there");
    await page.click(page.button(`${H}keepEditing`));
    assert.ok(!page.button(`${H}discard`));
    assert.equal(field().value, "Typed for a long time");

    await page.dismiss();
    await page.click(page.button(`${H}discard`));
    assert.ok(!field(), "Discard closes the editor");

    await page.click(page.button(open));
    await page.type("Not wanted");
    await page.click(page.button("common.cancel"));
    assert.ok(!field(), "Cancel does not ask");
  });
}

test("an item can't be edited while it is transcribed again, also after a page change", async (t) => {
  let finish, showWord, showHomePage;
  let word = null;
  const items = [row()];
  const page = await showHome(t, {
    items,
    canReviewTranscriptions: async () => true,
    retryTranscription: () => new Promise((resolve) => (finish = resolve)),
    onShowDictionaryWord: (callback) => (showWord = callback),
    getPendingDictionaryWord: async () => word,
    onShowHome: (callback) => (showHomePage = callback),
    importAudioFile: async () => {
      items.unshift(row({ id: 6 }));
      return { success: true, transcription: items[0], revision: "3" };
    },
  });
  const locked = () =>
    [`${H}editItem`, reviewWords].map(
      (label) => page.button(label).getAttribute("disabled") != null
    );

  await page.click(page.button(`${H}retryTranscription`));
  assert.deepEqual(locked(), [true, true], "Retry");
  word = "Kiita";
  await React.act(async () => showWord());
  await React.act(async () => showHomePage());
  assert.deepEqual(locked(), [true, true], "after a page change");
  word = null;
  await page.reopen();
  assert.deepEqual(locked(), [true, true], "after the microphone screen replaced the page");
  await React.act(async () => finish({ success: false }));
  assert.deepEqual(locked(), [false, false], "when it ends");

  // The uploaded file is the first row.
  await page.click(page.button(`${H}uploadAudio`));
  assert.deepEqual(locked(), [true, true], "Upload");
  await React.act(async () => finish({ success: false }));
  assert.deepEqual(locked(), [false, false], "when the upload ends");
});

test("an item stays locked while Qwen takes over from Luna, and a later edit is kept", async (t) => {
  // From 101 words, Luna cleans up first.
  const raw = "word ".repeat(101).trim();
  let text = raw;
  const items = [row()];
  const page = await showHome(t, {
    items,
    chatgptStatus: async () => ({ signedIn: true }),
    localCleanupReady: async () => true,
    retryTranscription: async (id, { rev }) => {
      assert.equal(rev, 1);
      // The pill now finishes cleanup before main answers the panel.
      const { cleanSavedText } = await page.vite.ssrLoadModule("/utils/cleanSavedText.ts");
      text = await cleanSavedText(raw, () => {}, "test-retry");
      return { success: true, transcription: row({ id, text, raw_text: raw }) };
    },
    importAudioFile: async () => {
      items.unshift(row({ id: 6 }));
      return { success: true, transcription: items[0], revision: "3" };
    },
    updateTranscriptionText: async (id, newText) => {
      text = newText;
      return { success: true, transcription: row({ id, text, raw_text: raw }) };
    },
  });
  const cleanups = [];
  globalThis.window.cleanUp = (_text, model) =>
    new Promise((resolve, reject) => cleanups.push({ model, resolve, reject }));
  const waitFor = async (count) => {
    for (let i = 0; i < 500 && cleanups.length < count; i++)
      await React.act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    assert.equal(cleanups.length, count);
    return cleanups.at(-1);
  };
  const locked = () => page.button(`${H}editItem`).getAttribute("disabled") != null;

  for (const [button, qwenAnswers] of [
    ["retryTranscription", true],
    ["retryTranscription", false],
    ["uploadAudio", true],
  ]) {
    cleanups.length = 0;
    text = raw;
    await page.click(page.button(`${H}${button}`));
    const luna = await waitFor(1);
    assert.equal(luna.model, "gpt-6-luna");
    assert.ok(locked(), `${button}: Luna works`);
    await React.act(async () => luna.reject(new Error("usage limit")));
    const qwen = await waitFor(2);
    assert.equal(qwen.model, "local-cleanup");
    assert.ok(locked(), `${button}: Qwen works`);
    await React.act(async () =>
      qwenAnswers ? qwen.resolve("Clean words by Qwen.") : qwen.reject(new Error("stopped"))
    );
    assert.ok(!locked(), `${button}: it ends`);
    if (qwenAnswers) assert.equal(text, "Clean words by Qwen.");

    await page.click(page.button(`${H}editItem`));
    await page.type("My own words.");
    await page.click(page.button("common.save"));
    assert.equal(text, "My own words.", `${button}: nothing overwrites the edit`);
  }
});

test("regular history menus keep transcript actions but hide new and saved reviews", async (t) => {
  const page = await showHome(t, {
    items: [row(), row({ id: 6, reference_text: "Saved words" })],
    canReviewTranscriptions: async () => false,
  });
  assert.doesNotMatch(page.container.textContent, /reviewWords|editReview|developerOnly/);
  for (const key of ["editItem", "retryTranscription", "copyPath", "deleteItem"]) {
    assert.ok(page.button(H + key), key);
  }
});

test("the developer menu accepts a missed recording but requires audio and a model result", async (t) => {
  const page = await showHome(t, {
    items: [
      row({ id: 1, status: "failed", stt_raw_text: "", text: "" }),
      row({ id: 2, status: "failed", stt_raw_text: null, text: "" }),
      row({ id: 3, has_audio: 0 }),
      row({ id: 4, reference_text: "" }),
    ],
    canReviewTranscriptions: async () => true,
  });
  const actions = page.container
    .querySelectorAll("button")
    .filter((button) => button.textContent.includes("developerOnly"))
    .map((button) => button.textContent);
  assert.deepEqual(actions, [reviewWords, editReview]);
});

test("the developer menu opens the existing editor to play, save, change and clear a review", async (t) => {
  const played = [];
  const saved = [];
  const page = await showHome(t, {
    canReviewTranscriptions: async () => true,
    openTranscriptionAudio: async (id) => played.push(id),
    setTranscriptionReference: async (id, value) => {
      saved.push([id, value]);
      return { success: true, transcription: row({ reference_text: value }) };
    },
  });
  assert.equal(page.button(reviewWords).getAttribute("role"), "menuitem");
  await page.click(page.button(reviewWords));
  const dialog = page.container.querySelector("section");
  await page.click(
    dialog.querySelectorAll("button").find((el) => el.textContent.trim() === `${H}playAudio`)
  );
  assert.deepEqual(played, [5]);
  await page.type("Original words");
  await page.click(page.button(`${H}confirmWords`));
  await page.click(page.button(editReview));
  assert.ok(page.button(`${H}confirmWords`));
  await page.type(" ");
  await page.click(page.button(`${H}confirmSilence`));
  await page.click(page.button(editReview));
  await page.click(page.button(`${H}removeReview`));
  assert.deepEqual(saved, [
    [5, "Original words"],
    [5, ""],
    [5, null],
  ]);
  assert.ok(page.button(reviewWords));
  assert.match(page.container.textContent, /Clean words\./);
});

test("the control panel says why a recording did not open or its path was not copied", async (t) => {
  let answer = { success: true };
  const page = await showHome(t, {
    openTranscriptionAudio: async () => answer,
    copyTranscriptionAudioPath: async () => answer,
  });
  const text = () => page.container.textContent;
  const toasts = /couldNotOpenAudioTitle|audioNotFound|pathCopiedDescription/g;
  const shown = () => text().match(toasts) ?? [];

  await page.click(page.button(`${H}playAudio`));
  assert.deepEqual(shown(), [], "an opened recording needs no message");
  answer = { success: false, openFailed: true };
  await page.click(page.button(`${H}playAudio`));
  assert.deepEqual(shown(), ["couldNotOpenAudioTitle"]);
  answer = { success: true };
  await page.click(page.button(`${H}copyPath`));
  assert.deepEqual(shown(), ["couldNotOpenAudioTitle", "pathCopiedDescription"]);
  answer = { success: false };
  await page.click(page.button(`${H}playAudio`));
  await page.click(page.button(`${H}copyPath`));
  assert.deepEqual(shown().slice(2), ["audioNotFound", "audioNotFound"]);
});
