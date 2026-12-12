const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");
const translations = require("../../src/locales/en/translation.json");
const click = (button) => button.dispatchEvent({ type: "click", bubbles: true, button: 0 });

async function setup(t) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t, { window: { location: { search: "", pathname: "/" } } });
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-toast-",
  });
  const [{ default: i18n }, { initReactI18next }] = await Promise.all([
    vite.ssrLoadModule("i18next"),
    vite.ssrLoadModule("react-i18next"),
  ]);
  await i18n.use(initReactI18next).init({
    lng: "en",
    resources: { en: { translation: translations } },
    interpolation: { escapeValue: false },
  });
  root = createRoot(container);
  return {
    container,
    vite,
    render: async (element) => React.act(async () => root.render(element)),
    unmount: async () => {
      await React.act(async () => root.unmount());
      root = null;
    },
  };
}

test("the dictation widget logs errors without showing a toast", async (t) => {
  const h = await setup(t);
  const { ToastProvider } = await h.vite.ssrLoadModule("/components/ui/Toast.tsx");
  const { useToast } = await h.vite.ssrLoadModule("/components/ui/useToast.ts");
  let context;
  function Probe() {
    context = useToast();
    return null;
  }
  await h.render(React.createElement(ToastProvider, null, React.createElement(Probe)));
  await React.act(async () => {
    context.toast({ title: "Transcription not pasted", variant: "destructive" });
  });
  assert.equal(context.toastCount, 0);
});

test("a standard toast with structured actions shows its description as text and the actions under it", async (t) => {
  const h = await setup(t);
  const { ToastProvider } = await h.vite.ssrLoadModule("/components/ui/Toast.tsx");
  const { useToast } = await h.vite.ssrLoadModule("/components/ui/useToast.ts");
  let context;
  function Probe() {
    context = useToast();
    return null;
  }
  await h.render(React.createElement(ToastProvider, null, React.createElement(Probe)));
  const clicks = [];
  // Re-transcribe runs in the control panel; the dictation widget shows no error toasts.
  globalThis.window.location.search = "?panel=true";
  await React.act(async () =>
    context.toast({
      title: "Failed to re-transcribe",
      description: "Groq rejected your API key.",
      variant: "destructive",
      duration: 0,
      actions: [
        { label: "Open Settings", onClick: () => clicks.push("settings") },
        {
          label: "Copy details",
          icon: "copy",
          iconOnly: true,
          dismissOnClick: false,
          feedback: { successLabel: "Copied", failureLabel: "Copy failed" },
          onClick: async () => {
            clicks.push("copy");
            return true;
          },
        },
      ],
    })
  );
  assert.ok(
    findElement(h.container, (e) => e.textContent === "Groq rejected your API key."),
    "description rendered"
  );
  assert.ok(
    !findElement(h.container, (e) => e.getAttribute("aria-label") === "Copy error"),
    "no raw-error copy box"
  );
  const buttons = (root) => {
    const found = [];
    (function walk(node) {
      if (node.tagName === "BUTTON") found.push(node);
      node.childNodes?.forEach(walk);
    })(root);
    return found;
  };
  const settings = buttons(h.container).find((b) => b.textContent.trim() === "Open Settings");
  const row = settings.parentNode;
  assert.deepEqual(
    buttons(row).map((b) => b.getAttribute("title") || b.textContent.trim()),
    ["Open Settings", "Copy details"]
  );
  const copyButton = buttons(row)[1];
  await React.act(async () => click(copyButton));
  assert.equal(copyButton.getAttribute("title"), "Copied");
  assert.equal(context.toastCount, 1, "Copy details keeps the toast open");
  await React.act(async () => click(settings));
  assert.deepEqual(clicks, ["copy", "settings"]);
  await React.act(() => new Promise((resolve) => setTimeout(resolve, 250)));
  assert.equal(context.toastCount, 0, "Open Settings dismisses the toast");
});
