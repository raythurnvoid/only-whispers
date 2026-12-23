const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");

const H = "controlPanel.history.";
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
  "/dropdown-menu": `
    import React from "react";
    const Box = ({ children }) => children;
    export const DropdownMenu = Box;
    export const DropdownMenuTrigger = Box;
    export const DropdownMenuContent = Box;
    export const DropdownMenuItem = ({ children, onSelect }) =>
      React.createElement("button", { onClick: onSelect }, children);
  `,
};

const row = (overrides = {}) => ({
  id: 5,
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
  const load = async (mocks = {}) =>
    createRendererServer(t, {
      cachePrefix: "only-whispers-history-dialogs-",
      noExternal: ["react-i18next", "@radix-ui/react-dialog"],
      mockModules: { ...MOCKS, ...mocks },
    });
  const container = installInteractiveDom(t);
  // React looks for input events in the document when it loads.
  const { createRoot } = require("react-dom/client");
  const { createElement } = document;
  document.createElement = (tagName) => {
    const element = createElement(tagName);
    return tagName === "textarea"
      ? Object.assign(element, { value: "", setSelectionRange() {} })
      : element;
  };
  const mount = (vite, element) =>
    vite.ssrLoadModule("/components/ui/Toast.tsx").then(({ ToastProvider }) => {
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

async function showRow(t, { item = row(), electronAPI, ...props } = {}) {
  const page = await setup(t, electronAPI);
  const vite = await page.load();
  const { default: TranscriptionItem } = await vite.ssrLoadModule(
    "/components/ui/TranscriptionItem.tsx"
  );
  await page.mount(
    vite,
    React.createElement(TranscriptionItem, {
      item,
      onCopy: async () => true,
      onDelete() {},
      ...props,
    })
  );
  return page;
}

test("play and copy path send only the history id, and need a recording", async (t) => {
  const calls = [];
  const props = {
    onPlayAudio: (...args) => calls.push(["play", ...args]),
    onCopyAudioPath: (...args) => calls.push(["copy", ...args]),
  };
  const page = await showRow(t, props);
  await page.click(page.button(`${H}playAudio`));
  await page.click(page.button(`${H}copyPath`));
  assert.deepEqual(calls, [
    ["play", 5],
    ["copy", 5],
  ]);
});

test("an item without a recording has no play and no copy path", async (t) => {
  const page = await showRow(t, { item: row({ has_audio: 0 }) });
  assert.equal(page.button(`${H}playAudio`), null);
  assert.equal(page.button(`${H}copyPath`), null);
  assert.ok(page.button(`${H}viewRawTranscript`));
});

test("the raw transcript opens in a dialog that names it and copies it", async (t) => {
  const copied = [];
  const page = await showRow(t, { onCopy: async (text) => copied.push(text) });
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
  assert.equal(page.container.querySelector("section"), null);
});

test("an edit is saved from the dialog", async (t) => {
  const saved = [];
  const page = await showRow(t, {
    electronAPI: {
      updateTranscriptionText: async (...args) => {
        saved.push(args);
        return { success: true, transcription: row({ text: args[1] }) };
      },
    },
  });
  await page.click(page.button(`${H}editItem`));
  assert.match(page.container.querySelector("section").textContent, /history\.editTitle/);
  await page.type("Better words.");
  await page.click(page.button("common.save"));
  assert.deepEqual(saved, [[5, "Better words.", "um clean words"]]);
  assert.equal(page.container.querySelector("section"), null, "the dialog closes after a save");
});

for (const [name, open, title] of [
  ["edit", `${H}editItem`, `${H}editTitle`],
  ["review", `${H}reviewWords`, `${H}reviewHint`],
]) {
  test(`closing a changed ${name} by accident asks first`, async (t) => {
    const page = await showRow(t);
    const field = () => page.container.querySelector("textarea");

    await page.click(page.button(open));
    assert.ok(page.container.querySelector("section").textContent.includes(title));
    await page.dismiss();
    assert.equal(field(), null, "unchanged text closes at once");

    await page.click(page.button(open));
    await page.type("Typed for a long time");
    await page.dismiss();
    assert.equal(field()?.value, "Typed for a long time", "the text is still there");
    await page.click(page.button(`${H}keepEditing`));
    assert.equal(page.button(`${H}discard`), null);
    assert.equal(field().value, "Typed for a long time");

    await page.dismiss();
    await page.click(page.button(`${H}discard`));
    assert.equal(field(), null, "Discard closes the editor");

    await page.click(page.button(open));
    await page.type("Not wanted");
    await page.click(page.button("common.cancel"));
    assert.equal(field(), null, "Cancel does not ask");
  });
}

test("the review dialog can play the recording", async (t) => {
  const played = [];
  const page = await showRow(t, { onPlayAudio: (id) => played.push(id) });
  await page.click(page.button(`${H}reviewWords`));
  const dialog = page.container.querySelector("section");
  await page.click(
    dialog.querySelectorAll("button").find((el) => el.textContent.trim() === `${H}playAudio`)
  );
  assert.deepEqual(played, [5]);
});

test("the control panel says why a recording did not open or its path was not copied", async (t) => {
  let answer = { success: true };
  const page = await setup(t, {
    openTranscriptionAudio: async () => answer,
    copyTranscriptionAudioPath: async () => answer,
  });
  const vite = await page.load({
    "/usePalazzoTheme": "export function usePalazzoTheme() {}",
    "/HistoryView": `
      import React from "react";
      export default ({ onPlayAudio, onCopyAudioPath }) => React.createElement("div", null,
        React.createElement("button", { onClick: () => onPlayAudio(5) }, "play"),
        React.createElement("button", { onClick: () => onCopyAudioPath(5) }, "copy"));
    `,
  });
  const { default: ControlPanel } = await vite.ssrLoadModule("/components/ControlPanel.tsx");
  const { SettingsProvider } = await vite.ssrLoadModule("/hooks/useSettings.ts");
  await page.mount(
    vite,
    React.createElement(
      SettingsProvider,
      null,
      React.createElement(ControlPanel, { setupNeeds: { speech: false, cleanup: false } })
    )
  );
  const text = () => page.container.textContent;
  const toasts = /couldNotOpenAudioTitle|audioNotFound|pathCopiedDescription/g;
  const shown = () => text().match(toasts) ?? [];

  await page.click(page.button("play"));
  assert.deepEqual(shown(), [], "an opened recording needs no message");
  answer = { success: false, openFailed: true };
  await page.click(page.button("play"));
  assert.deepEqual(shown(), ["couldNotOpenAudioTitle"]);
  answer = { success: true };
  await page.click(page.button("copy"));
  assert.deepEqual(shown(), ["couldNotOpenAudioTitle", "pathCopiedDescription"]);
  answer = { success: false };
  await page.click(page.button("play"));
  await page.click(page.button("copy"));
  assert.deepEqual(shown().slice(2), ["audioNotFound", "audioNotFound"]);
});
