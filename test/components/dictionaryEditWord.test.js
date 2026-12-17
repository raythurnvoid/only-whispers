const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

// Edit on the "Added to your dictionary" toast opens the word ready to edit.
test("the Dictionary page opens the toast's word in a focused edit field", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount()));
  const electronAPI = new Proxy(
    {},
    { get: (_, name) => (/^on[A-Z]/.test(name) ? () => () => {} : async () => undefined) }
  );
  installBrowserGlobals(t, { window: { electronAPI, location: { search: "?panel=true" } } });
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
  useSettingsStore.setState({ customDictionary: ["Hartmann", "qwen"] });

  // Clears the word once opened, like ControlPanel.
  let opened = 0;
  function Page() {
    const [editWord, setEditWord] = React.useState("qwen");
    return React.createElement(DictionaryView, {
      editWord,
      onEditWordOpened: () => {
        opened++;
        setEditWord(null);
      },
    });
  }
  const container = installInteractiveDom(t);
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

  const focused = container.ownerDocument.activeElement;
  assert.equal(focused?.nodeName, "INPUT", "the edit field has focus");
  assert.equal(focused.value, "qwen");
  assert.equal(opened, 1);
});
