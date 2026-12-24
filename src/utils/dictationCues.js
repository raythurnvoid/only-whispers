import logger from "./logger";
import { getSettings } from "../stores/settingsStore";
import cues from "../config/dictationCues.json";
const NOTE_ATTACK_SECONDS = 0.015;
const MAX_GAIN = 0.2;
const MIN_GAIN = 0.0001;
// Chromium closes the speakers after 30 s of silence.
const SPEAKERS_OPEN_MS = 30000;

let audioContext = null;
let speakersOpenUntil = 0;
let startNotes = [];
// On the clock of the audio context. Only for a start cue that had to open the speakers.
let startCueEndsAt = 0;

export const areSpeakersOpen = () => Date.now() < speakersOpenUntil;

const getAudioContext = () => {
  if (typeof window === "undefined") {
    return null;
  }

  const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextCtor) {
    return null;
  }

  if (!audioContext || audioContext.state === "closed") {
    audioContext = new AudioContextCtor();
  }

  return audioContext;
};

const resumeContextIfNeeded = async () => {
  try {
    const context = getAudioContext();
    if (!context) {
      return null;
    }

    if (context.state === "suspended") {
      await context.resume();
    }

    return context.state === "running" ? context : null;
  } catch (error) {
    logger.debug(
      "Failed to initialize dictation cue audio context",
      { error: error instanceof Error ? error.message : String(error) },
      "audio"
    );
    return null;
  }
};

// Chromium makes sound ahead until closed speakers start to open, and plays that part even after a
// cancel. So near silence opens them for a start cue, and the notes follow when nothing is made
// ahead any more.
const openSpeakers = (context) =>
  new Promise((resolve) => {
    const oscillator = context.createOscillator();
    const gainNode = context.createGain();
    gainNode.gain.value = MIN_GAIN;
    oscillator.connect(gainNode);
    gainNode.connect(context.destination);
    oscillator.onended = () => setTimeout(resolve, 10);
    oscillator.start();
    oscillator.stop(context.currentTime + 0.008);
  });

const scheduleTone = (context, frequency, startTime) => {
  const oscillator = context.createOscillator();
  const gainNode = context.createGain();
  const stopTime = startTime + cues.noteDurationSeconds;

  oscillator.type = "sine";
  oscillator.frequency.setValueAtTime(frequency, startTime);

  gainNode.gain.setValueAtTime(MIN_GAIN, startTime);
  gainNode.gain.linearRampToValueAtTime(MAX_GAIN, startTime + NOTE_ATTACK_SECONDS);
  gainNode.gain.exponentialRampToValueAtTime(MIN_GAIN, stopTime);

  oscillator.connect(gainNode);
  gainNode.connect(context.destination);

  oscillator.start(startTime);
  oscillator.stop(stopTime + 0.01);
  return oscillator;
};

const isEnabled = () => getSettings().audioCuesEnabled;

// timing (optional) gets when the cue was asked for, how long the output took
// to resume and when the notes were scheduled, for the start timing log.
const playCue = async (notes, timing = {}, wasCancelled) => {
  try {
    if (!isEnabled()) return;

    timing.cueCalledAt = performance.now();
    timing.cueStateBefore =
      !audioContext || audioContext.state === "closed" ? "new" : audioContext.state;
    const context = await resumeContextIfNeeded();
    const resumedAt = performance.now();
    timing.cueResumeMs = Math.round(resumedAt - timing.cueCalledAt);
    if (!context || wasCancelled?.()) {
      return;
    }
    timing.cueRunningAt = resumedAt;
    timing.cueOutputLatencyMs = Math.round(
      ((context.baseLatency ?? 0) + (context.outputLatency ?? 0)) * 1000
    );
    if (wasCancelled && !areSpeakersOpen()) await openSpeakers(context);
    if (wasCancelled?.()) return;
    timing.cueScheduledAt = performance.now();
    speakersOpenUntil = Date.now() + SPEAKERS_OPEN_MS;
    const baseTime = context.currentTime + 0.005;
    return notes.map((frequency, index) => {
      const noteStart = baseTime + index * (cues.noteDurationSeconds + cues.noteGapSeconds);
      return scheduleTone(context, frequency, noteStart);
    });
  } catch (error) {
    logger.debug(
      "Failed to play dictation cue",
      { error: error instanceof Error ? error.message : String(error) },
      "audio"
    );
  }
};

export const playStartCue = async (timing, wasCancelled) => {
  const wereClosed = !areSpeakersOpen();
  const notes = await playCue(cues.startNotes, timing, wasCancelled);
  if (!notes) return;
  startNotes = notes;
  if (wereClosed) startCueEndsAt = audioContext.currentTime + 0.3;
};

// Closed speakers play the notes only once they are open, which can be after a cancel.
export const stopStartCue = (isCancel) => {
  startNotes.splice(0).forEach((note) => note.stop());
  // The last 0.1 s is already on its way to the speakers. Only a pause drops that, and it closes
  // the speakers.
  if (isCancel && audioContext?.currentTime < startCueEndsAt) {
    speakersOpenUntil = 0;
    void audioContext.suspend();
  }
};

export const playStopCue = () => playCue(cues.stopNotes);

// Plays a constant level that nobody can hear, since Chromium closes silent speakers after 30 s.
// Returns a function that lets them close again.
export const keepSpeakersOpen = () => {
  const source = audioContext.createConstantSource();
  source.offset.value = 0.000001;
  source.connect(audioContext.destination);
  source.start();
  return () => source.stop();
};
