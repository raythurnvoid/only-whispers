const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

test("an ended ChatGPT sign-in shows a card that hides by itself", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  let sendStatus = null;
  let signIns = 0;
  let shows = 0;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        showDictationPanel: async () => shows++,
        chatgptSignIn: async () =>
          ++signIns === 1 ? { error: "ChatGPT sign-in timed out." } : { signedIn: true },
        onChatGPTStatusChanged: (callback) => {
          sendStatus = callback;
          return () => {};
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "only-whispers-chatgpt-toast-" });
  const { useMainProcessNotifications } = await vite.ssrLoadModule(
    "/hooks/useMainProcessNotifications.tsx"
  );

  const toasts = [];
  const toast = (props) => {
    toasts.push(props);
    return `toast-${toasts.length}`;
  };
  function Harness() {
    useMainProcessNotifications({ toast, dismiss() {}, t: (key) => key });
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));

  // A sign-in or sign-out shows nothing.
  await React.act(async () => sendStatus({ signedIn: true, email: "me@example.com" }));
  assert.equal(toasts.length, 0);

  await React.act(async () => sendStatus({ signedIn: false, email: "", expired: true }));
  assert.equal(toasts.length, 1);
  assert.equal(shows, 1);
  assert.equal(toasts[0].title, "app.toasts.chatgptSignInExpired.title");
  assert.ok(toasts[0].duration > 0, "the card must not stay until closed");
  assert.equal(toasts[0].actions.length, 1);
  assert.equal(toasts[0].description, undefined);
  assert.equal(toasts[0].actions[0].label, "reasoning.chatgpt.signIn");
  assert.equal(toasts[0].actions[0].icon, "login");
  await toasts[0].actions[0].onClick();
  assert.equal(signIns, 1);
  assert.equal(toasts.length, 2);
  assert.equal(toasts[1].description, "ChatGPT sign-in timed out.");
  assert.equal(shows, 2, "show the hidden window again after a timeout");
  await toasts[1].actions[0].onClick();
  assert.equal(signIns, 2);
  assert.equal(toasts.length, 2);
});
