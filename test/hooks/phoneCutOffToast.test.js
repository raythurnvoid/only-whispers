const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

test("a phone that Windows keeps out shows a notice that stays until it can connect again", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const steps = [];
  let cutOff = null;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onPhoneCutOff: (callback) => {
          cutOff = callback;
          return () => (cutOff = null);
        },
        showDictationPanel: async () => steps.push("show window"),
        openSettingsSection: async (section) => steps.push(`open ${section}`),
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "only-whispers-phone-toast-" });
  const { useMainProcessNotifications } = await vite.ssrLoadModule(
    "/hooks/useMainProcessNotifications.tsx"
  );
  const toast = (props) => {
    steps.push(props);
    return "notice-1";
  };
  const dismiss = (id) => steps.push(`dismiss ${id}`);
  function Harness({ language }) {
    useMainProcessNotifications({ toast, dismiss, t: (key) => `${language} ${key}` });
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness, { language: "en" })));
  await React.act(async () => cutOff(true));
  const [first, { actions, ...notice }] = steps.splice(0);
  assert.equal(first, "show window");
  // No "destructive" variant: a red message from the pill window goes only to Logs.
  assert.deepEqual(notice, {
    title: "en phone.cutOff.title",
    description: "en phone.cutOff.text",
    duration: 0,
  });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].label, "en providerErrors.openSettings");
  await actions[0].onClick();
  assert.deepEqual(steps.splice(0), ["open phone"]);

  // Also after another language in between.
  await React.act(async () => root.render(React.createElement(Harness, { language: "it" })));
  await React.act(async () => cutOff(false));
  assert.deepEqual(steps, ["dismiss notice-1"]);
});
