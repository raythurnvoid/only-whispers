const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

const FAKE_AUDIO_MANAGER_SOURCE = `
export default class FakeAudioManager {
  constructor() {
    globalThis.__micProblemManager = this;
  }
  getState() {
    return {};
  }
  setCallbacks(callbacks) {
    Object.assign(this, callbacks);
  }
  shouldUseStreaming() {
    return false;
  }
  cleanup() {}
}
`;

async function mount(t, platform = "win32") {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__micProblemManager;
  });
  const events = {};
  const opened = [];
  installBrowserGlobals(t, {
    window: {
      location: { search: "" },
      electronAPI: {
        getPlatform: () => platform,
        onToggleDictation: () => () => {},
        onPrepareDictation: (handler) => {
          events.prepare = handler;
          return () => {};
        },
        openSoundInputSettings: async () => opened.push("sound"),
      },
    },
  });
  const container = installInteractiveDom(t);
  let cues = 0;
  // As in the app, the check comes a moment after the call.
  globalThis.window.playStartCue = async (_timing, wasCancelled) => {
    await null;
    if (!wasCancelled()) cues += 1;
  };
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-mic-problem-hook-",
    mockModules: {
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
      "/utils/dictationCues": `
        export const areSpeakersOpen = () => window.speakersOpen;
        export const { playStartCue } = window;
        export const playStopCue = () => {};
        export const stopStartCue = () => {};
      `,
    },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");
  const { useToast } = await vite.ssrLoadModule("/components/ui/useToast.ts");
  let context;
  const toast = t.mock.fn((props) => context.toast(props));
  function Harness() {
    context = useToast();
    useAudioRecording(toast, { dismissToast: context.dismiss });
    return null;
  }
  root = createRoot(container);
  await React.act(async () =>
    root.render(React.createElement(ToastProvider, null, React.createElement(Harness)))
  );
  const manager = globalThis.__micProblemManager;
  return {
    manager,
    events,
    opened,
    container,
    toast,
    hasMicWarning: () => context.hasMicWarning,
    // Count fading cards too. They have lost their input region but are still visible.
    titles: () =>
      container
        .querySelectorAll("div")
        .map((el) => el.textContent)
        .filter((text) => text === muted.title || text === silent.title),
    report: (problem) =>
      React.act(async () => {
        manager.micProblem = problem;
        manager.onMicProblem(problem);
      }),
    cueCount: () => cues,
  };
}

const { muted, silent, openSettings } = require("../../src/locales/en/translation.json").hooks
  .audioRecording.micProblem;

test("a mic without sound shows one neutral notice with a way to the sound settings", async (t) => {
  const { container, opened, toast, titles, report } = await mount(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await report(null);
  assert.deepEqual(titles(), []);
  await report("muted");
  assert.deepEqual(titles(), [muted.title]);
  assert.ok(container.textContent.includes(muted.description));
  assert.equal(container.querySelector("button").textContent, openSettings);
  await report("silent");
  assert.deepEqual(titles(), [silent.title], "two notices never stack");
  assert.deepEqual(
    toast.mock.calls.map((call) => call.arguments[0].variant ?? "default"),
    ["default", "default"],
    "both mic warnings are neutral"
  );
  const buttons = container.querySelectorAll("button");
  assert.deepEqual(
    buttons.map((button) => button.textContent),
    [openSettings, "Close"]
  );
  await React.act(async () => buttons[0].dispatchEvent({ type: "click", bubbles: true }));
  assert.deepEqual(opened, ["sound"]);
  await React.act(async () => t.mock.timers.tick(200));
  assert.deepEqual(titles(), []);
});

test("a new mic notice replaces even a fading one and gets its own ten seconds", async (t) => {
  const { container, toast, titles, report, hasMicWarning } = await mount(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const tick = (ms) => React.act(async () => t.mock.timers.tick(ms));

  await report("muted");
  assert.equal(hasMicWarning(), true, "the muted warning replaces the idle mic");
  await tick(9800);
  await React.act(async () => toast({ title: "Other notice", duration: 0 }));
  for (const [problem, title] of [
    ["muted", muted.title],
    ["silent", silent.title],
  ]) {
    await React.act(async () => toast({ title: "Short notice", duration: 50 }));
    await report(null);
    await tick(100);
    assert.deepEqual(titles(), [muted.title], "the old notice is still fading");
    await report(problem);
    assert.deepEqual(titles(), [title], "only one mic notice during the fade");
    assert.ok(container.textContent.includes("Short notice"), "another notice can finish fading");
    await tick(200);
    assert.deepEqual(titles(), [title], "the old removal leaves the new notice alone");
    assert.ok(!container.textContent.includes("Short notice"));
  }

  await tick(9999 - 200);
  assert.equal(container.querySelectorAll("[data-toast-input-region]").length, 2);
  await tick(1);
  assert.equal(container.querySelectorAll("[data-toast-input-region]").length, 1);
  assert.deepEqual(titles(), [silent.title], "the notice fades at ten seconds");
  assert.equal(hasMicWarning(), true, "keep the idle mic hidden while the silent warning fades");
  await tick(200);
  assert.deepEqual(titles(), []);
  assert.equal(hasMicWarning(), false, "an unrelated notice does not hide the pill");

  await report("muted");
  await report(null);
  await tick(199);
  assert.deepEqual(titles(), [muted.title]);
  await tick(1);
  assert.deepEqual(titles(), [], "sound returning clears the warning without a replacement");
  assert.ok(container.textContent.includes("Other notice"));
});

test("Linux has no link to the sound settings, so the notice has no button", async (t) => {
  const { container, titles, report } = await mount(t, "linux");
  await report("muted");
  assert.deepEqual(titles(), [muted.title]);
  assert.equal(container.querySelectorAll("button").length, 1, "only Close");
});

test("a recording without words asks whether the mic gave any sound", async (t) => {
  const { manager, titles } = await mount(t);
  manager.reportSilentMic = () => manager.onMicProblem("silent");
  await React.act(async () => manager.onTranscriptionComplete({ success: true, text: "" }));
  assert.deepEqual(titles(), [silent.title]);
  await React.act(async () => manager.onMicProblem(null));
  await React.act(async () => manager.onNoAudio());
  assert.deepEqual(titles(), [silent.title]);
});

test("a muted mic gets no start cue, and a mic that works does", async (t) => {
  const { manager, events, report, cueCount } = await mount(t);
  const press = async (prepared) => {
    manager.prepareMicCapture = async () => prepared;
    await React.act(async () => events.prepare({}));
  };
  await report("muted");
  await press(null);
  assert.equal(cueCount(), 0);
  await report(null);
  await press({ timing: {} });
  assert.equal(cueCount(), 1);
});

test("with open speakers only the first press with a muted mic can beep", async (t) => {
  const { manager, events, cueCount } = await mount(t);
  globalThis.window.speakersOpen = true;
  manager.prepareMicCapture = async () => {
    manager.micProblem = null;
    await new Promise((resolve) => setTimeout(resolve, 20));
    manager.micProblem = "muted";
    return null;
  };
  const press = () =>
    React.act(async () => {
      events.prepare({});
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  await press();
  assert.equal(cueCount(), 1, "nobody knows about the mute yet");
  await press();
  assert.equal(cueCount(), 1);
});
