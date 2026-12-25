const test = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const cues = require("../../src/config/dictationCues.json");
const { removeRecordedDictationCues } = require("../../src/helpers/recordedDictationCue");

function addTone(samples, start, frequency, duration = cues.noteDurationSeconds) {
  const offset = Math.round(start * 16000);
  for (let i = 0; i < Math.round(duration * 16000); i++) {
    samples[offset + i] += 0.05 * Math.sin((2 * Math.PI * frequency * i) / 16000);
  }
}

for (const [name, notes] of [
  ["start", cues.startNotes],
  ["stop", cues.stopNotes],
]) {
  test(`removes the recorded ${name} cue and preserves quiet audio beside it`, () => {
    const samples = new Float32Array(16000).fill(0.0001);
    addTone(samples, 0.2, notes[0]);
    addTone(samples, 0.2 + cues.noteDurationSeconds + cues.noteGapSeconds, notes[1]);
    addTone(samples, 0.47, 180);
    const before = samples.slice();
    removeRecordedDictationCues(samples, name === "start", name === "stop");
    assert.ok(
      samples.subarray(3500, 4300).every((x) => x === 0),
      "first cue note"
    );
    assert.ok(
      samples.subarray(5300, 6200).every((x) => x === 0),
      "second cue note"
    );
    assert.ok(isDeepStrictEqual(samples.subarray(7000), before.subarray(7000)), "quiet audio");
  });
}

test("removes a start cue from slow speakers and preserves the words around it", () => {
  for (const at of [0.34, 5.4]) {
    const samples = new Float32Array(7 * 16000);
    for (const word of [0.1, at + 0.27]) addTone(samples, word, 180, 0.2);
    const words = samples.slice();
    addTone(samples, at, cues.startNotes[0]);
    addTone(samples, at + cues.noteDurationSeconds + cues.noteGapSeconds, cues.startNotes[1]);
    removeRecordedDictationCues(samples, true, false);
    assert.ok(isDeepStrictEqual(samples, words), `cue at ${at} s`);
  }
});

test("a mic opening between start notes catches only the fading second note", () => {
  const samples = new Float32Array(16000);
  addTone(samples, 0, cues.startNotes[1]);
  // Match the 15 ms attack and exponential fade in dictationCues.js.
  for (let i = 0; i < cues.noteDurationSeconds * 16000; i++) {
    const t = i / 16000;
    samples[i] *=
      t < 0.015 ? t / 0.015 : (0.0001 / 0.2) ** ((t - 0.015) / (cues.noteDurationSeconds - 0.015));
  }
  addTone(samples, 0.1, 180);
  for (const offset of [-0.025, 0, 0.02]) {
    const clip = new Float32Array(16000);
    clip.set(samples.subarray(Math.max(0, offset * 16000), 8000), Math.max(0, -offset * 16000));
    const before = clip.slice();
    removeRecordedDictationCues(clip, true, false);
    assert.ok(
      clip.subarray(640, 800).every((x) => x === 0),
      "remove the clipped start cue"
    );
    const speech = (0.1 - offset) * 16000;
    assert.ok(isDeepStrictEqual(clip.subarray(speech), before.subarray(speech)), "speech");
  }
});

test("a single note, a pair with the wrong timing, and a cue inside a long recording are kept", () => {
  const samples = new Float32Array(16000);
  addTone(samples, 0, cues.startNotes[1]);
  addTone(samples, 0.2, cues.startNotes[0]);
  addTone(samples, 0.65, cues.startNotes[1]);
  const before = samples.slice();
  removeRecordedDictationCues(samples, true, true);
  assert.ok(isDeepStrictEqual(samples, before), "a single note and the wrong timing");

  addTone(samples, 0.315, cues.startNotes[1]);
  const middle = samples.slice();
  removeRecordedDictationCues(samples, false, false);
  assert.ok(isDeepStrictEqual(samples, middle), "a cue inside a long recording");
});
