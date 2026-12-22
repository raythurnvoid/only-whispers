const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

test("changed plugin files show a normal message in the pill window", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const steps = [];
  let filesChanged = null;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onPluginFilesChanged: (callback) => {
          filesChanged = callback;
          return () => (filesChanged = null);
        },
        showDictationPanel: async () => steps.push("show window"),
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "only-whispers-plugin-toast-" });
  const { useMainProcessNotifications } = await vite.ssrLoadModule(
    "/hooks/useMainProcessNotifications.tsx"
  );
  const toast = (props) => steps.push(props);
  const translate = (key, values) => `${key} ${values?.name}`;
  function Harness() {
    useMainProcessNotifications({ toast, dismiss() {}, t: translate });
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  await React.act(async () => filesChanged("T3 Code"));
  // No "destructive" variant: a red message from the pill window goes only to Logs.
  assert.deepEqual(steps, [
    "show window",
    { title: "plugins.filesChanged T3 Code", duration: 10000 },
  ]);
});
