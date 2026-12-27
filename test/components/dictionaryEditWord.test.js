const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

async function renderDictionary(t, initialEditWord) {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount()));
  const electronAPI = new Proxy(
    {
      async applyDictionaryChanges({ add = [], remove = [], d }) {
        const { customDictionary } = useSettingsStore.getState();
        const words = customDictionary.filter((word) => !remove.includes(word)).concat(add);
        return { success: true, words, d: String(Number(d) + 1) };
      },
    },
    {
      get: (api, name) =>
        api[name] ?? (/^on[A-Z]/.test(name) ? () => () => {} : async () => undefined),
    }
  );
  installBrowserGlobals(t, { window: { electronAPI, location: { search: "?panel=true" } } });
  const container = installInteractiveDom(t);
  const { createRoot } = require("react-dom/client");
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-dictionary-edit-word-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key) => key;
        export function useTranslation() { return { t, i18n: { language: "en" } }; }
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
    },
  });
  const { default: DictionaryView } = await vite.ssrLoadModule("/components/DictionaryView.tsx");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { SettingsProvider } = await vite.ssrLoadModule("/hooks/useSettings.ts");
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");
  useSettingsStore.setState({ customDictionary: ["Hartmann", "qwen"], dictionaryRevision: "1" });

  // Clears the word once opened, like ControlPanel.
  let opened = 0;
  function Page() {
    const [editWord, setEditWord] = React.useState(initialEditWord);
    return React.createElement(DictionaryView, {
      editWord,
      onEditWordOpened: () => {
        opened++;
        setEditWord(null);
      },
    });
  }
  root = createRoot(container);
  await React.act(async () =>
    root.render(
      React.createElement(
        SettingsProvider,
        null,
        React.createElement(ToastProvider, null, React.createElement(Page))
      )
    )
  );

  return { container, opened, useSettingsStore };
}

// Edit on the "Added to your dictionary" toast opens the word ready to edit.
test("the Dictionary page opens the toast's word in a focused edit field", async (t) => {
  const { container, opened } = await renderDictionary(t, "qwen");
  const focused = container.ownerDocument.activeElement;
  assert.equal(focused?.nodeName, "INPUT", "the edit field has focus");
  assert.equal(focused.value, "qwen");
  assert.equal(opened, 1);
});

test("a word matching the hidden assistant name can be removed", async (t) => {
  const { container, useSettingsStore } = await renderDictionary(t);
  localStorage.setItem("agentName", "HiddenName");
  await React.act(async () => {
    useSettingsStore.setState({ customDictionary: ["Keep", "hiddenname"] });
  });
  const row = container.querySelectorAll("li").find((item) => item.textContent === "hiddenname");
  assert.ok(row, "the matching word is visible");
  const remove = row
    .querySelectorAll("button")
    .find((button) => button.getAttribute("aria-label") === "dictionary.removeWord");
  await React.act(async () => remove.dispatchEvent({ type: "click", bubbles: true }));
  assert.deepEqual(useSettingsStore.getState().customDictionary, ["Keep"]);
});

test("Shift+Enter keeps the draft and Enter adds each new dictionary word once", async (t) => {
  const { container, useSettingsStore } = await renderDictionary(t);
  const field = container.querySelector("textarea");
  assert.ok(field, "the main dictionary field accepts multiple lines");
  const initialWords = useSettingsStore.getState().customDictionary;
  const enter = (shiftKey) => ({
    type: "keydown",
    key: "Enter",
    shiftKey,
    bubbles: true,
    preventDefault() {
      this.defaultPrevented = true;
    },
  });

  await React.act(async () => {
    field.value = "Only Whispers, qwen\n  \nSupabase, only whispers";
    field.dispatchEvent({ type: "input", bubbles: true });
  });
  assert.equal(container.querySelectorAll("li").length, 2, "a paste keeps the list visible");
  await React.act(async () =>
    assert.ok(field.dispatchEvent(enter(true)), "Shift+Enter allows a newline")
  );
  assert.deepEqual(useSettingsStore.getState().customDictionary, initialWords);

  await React.act(async () => assert.equal(field.dispatchEvent(enter(false)), false));
  assert.deepEqual(useSettingsStore.getState().customDictionary, [
    ...initialWords,
    "Only Whispers",
    "Supabase",
  ]);
  assert.equal(field.value, "");
});
