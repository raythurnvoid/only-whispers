const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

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
  const container = installHookDom(t);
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
  // The notices on the screen, and all that were ever there.
  const shown = new Map();
  const all = [];
  const toast = (props) => {
    const id = `notice-${all.push(props)}`;
    shown.set(id, props);
    return id;
  };
  const dismissToast = (id) => {
    assert.ok(id, "without an id, dismiss takes away the newest notice of anyone");
    shown.delete(id);
  };
  function Harness() {
    useAudioRecording(toast, { dismissToast });
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  const manager = globalThis.__micProblemManager;
  return {
    manager,
    events,
    opened,
    all,
    titles: () => [...shown.values()].map(({ title }) => title),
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
  const { all, opened, titles, report } = await mount(t);
  await report(null);
  assert.deepEqual(all, []);
  await report("muted");
  const { actions, ...notice } = all[0];
  // No "destructive" variant: a red message from the pill window goes only to Logs.
  assert.deepEqual(notice, {
    ...muted,
    duration: 10000,
  });
  assert.deepEqual(
    actions.map(({ label }) => label),
    [openSettings]
  );
  await actions[0].onClick();
  assert.deepEqual(opened, ["sound"]);

  await report("silent");
  assert.deepEqual(titles(), [silent.title], "two notices never stack");
  await report(null);
  assert.deepEqual(titles(), []);
});

test("Linux has no link to the sound settings, so the notice has no button", async (t) => {
  const { all, report } = await mount(t, "linux");
  await report("muted");
  assert.equal(all[0].title, muted.title);
  assert.equal("actions" in all[0], false);
});

test("a recording without words asks whether the mic gave any sound", async (t) => {
  const { manager, titles } = await mount(t);
  manager.reportSilentMic = () => manager.onMicProblem("silent");
  await React.act(async () => manager.onTranscriptionComplete({ success: true, text: "" }));
  assert.deepEqual(titles().slice(-1), [silent.title]);
  await React.act(async () => manager.onMicProblem(null));
  await React.act(async () => manager.onNoAudio());
  assert.deepEqual(titles().slice(-1), [silent.title]);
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
