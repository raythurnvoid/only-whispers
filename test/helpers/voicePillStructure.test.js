const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { renderStatic } = require("./harness/reactSsr");

const sourceRoot = path.resolve(__dirname, "../..");
// The dictation-window feature styles are split out of index.css; selectors
// under test may live in either file.
const readDictationStyles = () =>
  fs.readFileSync(path.join(sourceRoot, "src/index.css"), "utf8") +
  fs.readFileSync(path.join(sourceRoot, "src/styles/dictation-panel.css"), "utf8");

// The pill renders the resting silhouette and the live waveform as two
// stacked bar sets, both sized from the shared bar count.
const totalWaveBars = async () => {
  const { WAVEFORM_BAR_COUNT } = await import("../../src/components/dictation/waveformMath.ts");
  return WAVEFORM_BAR_COUNT * 2;
};

// The pill's rendered footprints are a native-window contract (see
// VOICE_PILL_FOOTPRINT); every footprint assertion derives from the exported
// constants so the literals live in exactly one place.
const pillFootprints = async () => {
  const { VOICE_PILL_FOOTPRINT } = await import("../../src/helpers/voicePillPresentation.js");
  const asStyle = ({ width, height }) => new RegExp(`style="width:${width}px;height:${height}px`);
  return {
    idle: asStyle(VOICE_PILL_FOOTPRINT.idle),
    recording: asStyle(VOICE_PILL_FOOTPRINT.recording),
  };
};

const renderPill = async (state, expanded, horizontalDirection = "right", overrides = {}) => {
  const { VoicePill } = await import("../../src/components/dictation/VoicePill.tsx");
  return renderStatic(VoicePill, {
    variant: "floating",
    state,
    expanded,
    horizontalDirection,
    getAudioLevel: () => 0,
    ...overrides,
  });
};

test("thinking and recording keep the same persistent glow and pill roots", async () => {
  const thinking = await renderPill("thinking", false);
  const recording = await renderPill("recording", true);

  for (const markup of [thinking, recording]) {
    assert.match(markup, /^<span class="voice-pill-glow-anchor"/);
    assert.match(markup, /class="processing-signal-glow"/);
    assert.match(markup, /voice-pill-control/);
  }
  assert.match(thinking, /class="processing-signal-glow" data-active="true"/);
  assert.doesNotMatch(recording, /data-active/);
  const expectedBars = await totalWaveBars();
  assert.equal((thinking.match(/rounded-full bg-current/g) || []).length, expectedBars);
  assert.equal((recording.match(/rounded-full bg-current/g) || []).length, expectedBars);
});

test("one Signal glow serves both identities: blue processing, purple agent", async () => {
  const styles = readDictationStyles();
  const agentThinking = await renderPill("thinking", false, "right", { agentMode: true });
  // Listening must not glow in either identity: a glow before any transcript
  // exists reads as work already in flight.
  const agentListening = await renderPill("recording", false, "right", { agentMode: true });

  assert.match(styles, /\.processing-signal-glow\s*\{/);
  assert.match(styles, /:root:not\(\.dark\) \.processing-signal-glow\s*\{/);
  assert.match(
    agentThinking,
    /class="processing-signal-glow" data-active="true" data-agent="true"/
  );
  assert.doesNotMatch(agentListening, /data-active/);
});

test("the pill renders exactly the footprints the native window ladder is sized around", async () => {
  const footprint = await pillFootprints();
  const idle = await renderPill("idle", false);
  const recording = await renderPill("recording", true);

  assert.match(idle, footprint.idle);
  assert.doesNotMatch(idle, footprint.recording);
  assert.match(recording, footprint.recording);
  assert.doesNotMatch(recording, footprint.idle);
});

test("the dictation status pill keeps one size from listening to processing", async () => {
  const { VOICE_PILL_FOOTPRINT } = await import("../../src/helpers/voicePillPresentation.js");
  const size = new RegExp(
    `style="width:${VOICE_PILL_FOOTPRINT.dictation.width}px;height:${VOICE_PILL_FOOTPRINT.dictation.height}px`
  );
  const listening = await renderPill("recording", true, "right", {
    cancel: { label: "Cancel recording", onCancel() {} },
    handsFree: "locked",
    dictationStatus: {
      phase: "listening",
      provider: "mistral",
      model: "Voxtral",
      activity: "is listening",
    },
  });
  const processing = await renderPill("thinking", false, "right", {
    dictationStatus: {
      phase: "processing",
      provider: "openai",
      model: "GPT-6 Luna",
      activity: "is processing",
    },
  });

  assert.match(listening, size);
  assert.match(listening, /aria-label="Cancel recording"/);
  assert.match(listening, /data-hands-free="locked"/);
  assert.match(processing, size);
  assert.match(listening, /Voxtral<\/span> <span[^>]*>is listening/);
  assert.match(processing, /GPT-6 Luna<\/span> <span[^>]*>is processing/);
  assert.match(processing, /dictation-pill-ripple-bar/);
});

test("the busy pill keeps the normal arrow and a clickable cancel button", async () => {
  for (const state of ["processing", "thinking"]) {
    const pill = await renderPill(state, false, "right", {
      dictationStatus: {
        phase: "processing",
        provider: "gemma",
        model: "Gemma 4",
        activity: "is processing",
      },
      cancel: { label: "Cancel processing", onCancel() {} },
    });
    assert.ok(pill.includes("cursor:default"), state);
    assert.match(pill, /<button [^>]*aria-label="Cancel processing"[^>]*cursor-pointer/);
  }
});

test("a long name of a plugin's target is cut by itself, in its own direction", async () => {
  const pill = await renderPill("recording", true, "right", {
    dictationStatus: {
      phase: "listening",
      provider: "dictation",
      model: "T3 Code",
      activity: "בדוק למה דף הכניסה של החנות איטי",
    },
  });
  assert.match(pill, /<span dir="auto" class="[^"]*\btruncate\b[^"]*">בדוק/);
  assert.match(pill, /\bmin-w-7\.5\b.*<div class="shrink-0 /, "the wave stays visible next to it");
  assert.match(
    pill,
    /\bjustify-end\b[^>]*><div class="[^"]*\bfirst:ms-auto last:me-auto\b/,
    "a cut wave shows the newest sound, also from right to left"
  );
});

test("local dictation shows Parakeet with the app's microphone", async () => {
  const local = await renderPill("thinking", false, "right", {
    dictationStatus: {
      phase: "processing",
      provider: "dictation",
      model: "Parakeet",
      activity: "is transcribing",
    },
  });
  assert.match(local, /Parakeet<\/span> <span[^>]*>is transcribing/);
  assert.match(local, /--mark-mic/);
  assert.doesNotMatch(local, /Voxtral|#F7D046/);
});

test("panel thinking contracts to the identity circle instead of freezing a waveform", async () => {
  const footprint = await pillFootprints();
  const panelThinking = await renderPill("thinking", false, "right", {
    variant: "panel",
    agentMode: true,
  });

  assert.match(panelThinking, footprint.idle);
  assert.match(panelThinking, /data-agent-beam-active="true"/);
  assert.doesNotMatch(panelThinking, footprint.recording);
});

test("an idle Agent panel starts with the normal pill and expands only while listening", async () => {
  const footprint = await pillFootprints();
  const idleAgent = await renderPill("idle", false, "right", {
    variant: "panel",
    agentMode: true,
    waveformOnlyWhileRecording: true,
  });
  const listeningAgent = await renderPill("recording", false, "right", {
    variant: "panel",
    agentMode: true,
    waveformOnlyWhileRecording: true,
  });

  assert.match(idleAgent, footprint.idle);
  assert.doesNotMatch(idleAgent, footprint.recording);
  assert.doesNotMatch(idleAgent, /data-active/);
  assert.match(listeningAgent, footprint.recording);
  assert.doesNotMatch(listeningAgent, /data-active/);
});

test("the waveform stays to the right of the identity across docks and voice modes", async () => {
  const right = await renderPill("recording", true, "right");
  const left = await renderPill("recording", true, "left");
  const leftAgent = await renderPill("recording", true, "left", {
    agentMode: true,
  });
  const leftLiveTranscript = await renderPill("recording", true, "left", {
    variant: "panel",
    integratedWithPanel: true,
  });

  assert.match(right, /data-horizontal-direction="right"/);
  assert.match(right, /voice-pill-control[^"\n]*pr-1/);
  assert.match(left, /data-horizontal-direction="left"/);
  assert.match(left, /voice-pill-control[^"\n]*pr-1/);

  for (const markup of [right, left, leftAgent, leftLiveTranscript]) {
    assert.doesNotMatch(markup, /flex-row-reverse/);
    assert.ok(markup.indexOf("voice-pill-identity-slot") >= 0);
    assert.ok(markup.indexOf("voice-pill-waveform") > markup.indexOf("voice-pill-identity-slot"));
  }
});

test("the idle pill keeps the logo at normal foreground strength", async () => {
  const idle = await renderPill("idle", false);

  assert.match(idle, /border-border-hover[^"\n]*dark:border-border\/50/);
  assert.match(idle, /<svg [^>]*class="transition-\[width,height\] duration-200 text-foreground"/);
});

test("the floating hover pill changes surface treatment without zooming", async () => {
  const footprint = await pillFootprints();
  const hovered = await renderPill("hover", false);

  assert.match(hovered, /border-border-hover bg-surface-3 text-foreground/);
  assert.match(hovered, /box-shadow:var\(--shadow-card-hover-subtle\)/);
  assert.doesNotMatch(hovered, /style="[^"]*transform:/);
  assert.match(hovered, footprint.idle);
  assert.match(hovered, /<svg width="22" height="22"/);
});

test("the waveform pill keeps the normal compact logo footprint", async () => {
  const idle = await renderPill("idle", false);
  const recording = await renderPill("recording", true);
  const liveTranscript = await renderPill("recording", true, "right", {
    variant: "panel",
    integratedWithPanel: true,
  });

  for (const markup of [idle, recording, liveTranscript]) {
    assert.match(markup, /<svg width="22" height="22"/);
  }
});

test("an interactive voice pill is keyboard focusable", async () => {
  const interactive = await renderPill("recording", true, "right", {
    role: "button",
    tabIndex: 0,
  });

  assert.match(interactive, /role="button"/);
  assert.match(interactive, /tabindex="0"/);
});

// On Windows the pill window can't take focus, so Windows answers a click with
// MA_NOACTIVATEANDEAT: the press is thrown away and only the release reaches
// the X, with no click event.
test("the cancel X cancels on the mouse release alone, and only once per click", async () => {
  const { VoicePill } = await import("../../src/components/dictation/VoicePill.tsx");
  let cancels = 0;
  const pill = VoicePill.render(
    {
      variant: "floating",
      state: "recording",
      expanded: true,
      getAudioLevel: () => 0,
      dictationStatus: {
        phase: "listening",
        provider: "dictation",
        model: "Parakeet",
        activity: "is listening",
      },
      cancel: { label: "Cancel recording", onCancel: () => (cancels += 1) },
    },
    null
  );
  const findButton = (node) => {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) return node.map(findButton).find(Boolean) ?? null;
    if (node.type === "button") return node;
    return findButton(node.props?.children);
  };
  const { onMouseUp, onClick } = findButton(pill).props;
  const event = (fields) => ({ preventDefault() {}, stopPropagation() {}, ...fields });

  onMouseUp(event({ button: 0 }));
  assert.equal(cancels, 1, "the release alone cancels");
  onClick(event({ detail: 1 }));
  assert.equal(cancels, 1, "the click after a release does not cancel again");
  onMouseUp(event({ button: 2 }));
  assert.equal(cancels, 1, "a right-button release does not cancel");
  onClick(event({ detail: 0 }));
  assert.equal(cancels, 2, "a keyboard click cancels");
});

test("the waveform uses the accent color, rounded caps, and a pronounced height range", async () => {
  const recording = await renderPill("recording", true);
  const { WAVEFORM_BAR_MIN_PX, WAVEFORM_BAR_MAX_PX, resolveWaveformBarHeight } =
    await import("../../src/components/dictation/waveformMath.ts");

  assert.match(recording, /relative shrink-0 overflow-hidden text-primary/);
  assert.equal(
    (recording.match(/w-0\.5 rounded-full bg-current/g) || []).length,
    await totalWaveBars()
  );
  assert.equal(WAVEFORM_BAR_MIN_PX, 4);
  assert.equal(WAVEFORM_BAR_MAX_PX, 22);
  assert.equal(resolveWaveformBarHeight(0), WAVEFORM_BAR_MIN_PX);
  assert.equal(resolveWaveformBarHeight(1), WAVEFORM_BAR_MAX_PX);
  assert.ok(resolveWaveformBarHeight(0.15) > 20);
});

test("Live Transcript hands visual border ownership to the shared panel", async () => {
  const integrated = await renderPill("recording", true, "right", {
    variant: "panel",
    integratedWithPanel: true,
  });
  const standalone = await renderPill("recording", true);

  assert.match(integrated, /voice-pill-control/);
  assert.match(integrated, /data-integrated-with-panel="true"/);
  assert.doesNotMatch(standalone, /data-integrated-with-panel/);
});

test("Agent Mode keeps the app mark and waveform, with a purple perimeter glow", async () => {
  const agentRecording = await renderPill("recording", true, "right", {
    agentMode: true,
  });
  const normalRecording = await renderPill("recording", true);
  const styles = readDictationStyles();

  assert.match(styles, /--color-agent-brand:/);
  assert.doesNotMatch(styles, /\.voice-pill-control\[data-agent-mode="true"\]\s*\{/);
  // The agent glow is the same Signal treatment re-palettes to the agent's
  // purple around the brand color.
  assert.match(styles, /\.processing-signal-glow\[data-agent="true"\]\s*\{/);
  assert.match(styles, /--signal-core: #8787ff/);
  assert.doesNotMatch(styles, /agent-waveform-background|agent-waveform-highlight/);
  // Listening stays glow-free; the purple Signal glow is reserved for the
  // post-recording thinking state so "hearing you" and "working" read apart.
  assert.match(agentRecording, /class="processing-signal-glow" data-agent="true"/);
  assert.doesNotMatch(agentRecording, /data-active/);
  assert.match(agentRecording, /data-agent-mode="true"/);
  assert.match(agentRecording, /<svg width="22" height="22" viewBox="0 0 1024 1024"/);
  assert.doesNotMatch(agentRecording, /agent-waveform-background|text-agent-brand/);
  assert.equal(
    (agentRecording.match(/w-0\.5 rounded-full bg-current/g) || []).length,
    await totalWaveBars()
  );
  assert.doesNotMatch(normalRecording, /agent-waveform-background/);
});

test("Agent thinking keeps the purple glow on the same persistent pill root", async () => {
  const agentThinking = await renderPill("thinking", false, "right", {
    agentMode: true,
  });

  assert.match(
    agentThinking,
    /class="processing-signal-glow" data-active="true" data-agent="true"/
  );
  assert.match(agentThinking, /<div [^>]*data-agent-mode="true"/);
  assert.match(agentThinking, /data-agent-beam-active="true"/);
});

test("the identity shows the app mark in both voice modes", async () => {
  const idle = await renderPill("idle", false);
  const agentThinking = await renderPill("thinking", false, "right", {
    agentMode: true,
  });

  for (const markup of [idle, agentThinking]) {
    assert.match(markup, /<svg width="22" height="22" viewBox="0 0 1024 1024"/);
  }
  assert.doesNotMatch(idle, /data-agent-mode/);
  assert.match(agentThinking, /data-agent-mode="true"/);
});
