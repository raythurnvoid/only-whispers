const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

test("Edit on the added-to-dictionary toast opens that word in the Dictionary page", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  let sendLearned = null;
  const opened = [];
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onCorrectionsLearned: (callback) => {
          sendLearned = callback;
          return () => {};
        },
        openDictionaryWord: async (word) => {
          opened.push(word);
          return { success: true };
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "only-whispers-dict-toast-edit-" });
  const { useMainProcessNotifications } = await vite.ssrLoadModule(
    "/hooks/useMainProcessNotifications.tsx"
  );

  const toasts = [];
  const dismissed = [];
  const toast = (props) => {
    toasts.push(props);
    return `toast-${toasts.length}`;
  };
  function Harness() {
    useMainProcessNotifications({ toast, dismiss: (id) => dismissed.push(id), t: (key) => key });
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));

  await React.act(async () =>
    sendLearned({ words: ["qwen"], pasteId: "00000000-0000-0000-0000-000000000000" })
  );
  assert.equal(toasts.length, 1);

  const buttons = React.Children.toArray(toasts[0].action.props.children);
  const edit = buttons.find((button) => button.props.children === "app.toasts.edit");
  assert.ok(edit, "the toast must have an Edit button");
  edit.props.onClick();

  assert.deepEqual(opened, ["qwen"]);
  assert.deepEqual(dismissed, ["toast-1"]);
});
