// The native model stays warm between recordings. A native failure in this
// process cannot take down the app or lose a recording from history.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { removeRecordedDictationCues } = require("./recordedDictationCue");

const isWorker = require.main === module;
const directory = process.argv[2];
// 4: float samples. 2: 16-bit ones, for Kiita in modelkettle (serviceSpeech.js). One worker makes
// only one kind, so the sound of its waiting FFmpeg always fits.
const sampleBytes = isWorker && process.argv[5] === "2" ? 2 : 4;
let recognizer;

// A start of FFmpeg can take seconds: on a busy PC, or after an app update, when Windows checks
// the new file. So one is started in advance and waits for the sound of the next recording.
let waiting = null;
let nextStart;
let isStopping = false;
const NEXT_FFMPEG_MS = 2000;

function startFfmpeg(ffmpeg, input = "pipe:0") {
  const child = spawn(
    ffmpeg,
    [
      "-nostdin",
      "-loglevel",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-i",
      input,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-f",
      // Without the limit, 16-bit sound from two channels is quieter than float sound.
      ...(sampleBytes === 2 ? ["s16le", "-rematrix_maxval", "2"] : ["f32le"]),
      "pipe:1",
    ],
    { windowsHide: true, stdio: [input === "pipe:0" ? "pipe" : "ignore", "pipe", "ignore"] }
  );
  // FFmpeg may end before the next input write finishes. `closed` reports the failure.
  child.stdin?.on("error", () => {});
  child.closed = new Promise((resolve) => {
    child.once("error", (error) => resolve(error.message));
    child.once("close", (code) => {
      child.closedEpochMs = Date.now();
      resolve(code === 0 ? null : "FFmpeg could not read this recording.");
    });
  });
  return child;
}

function keepFfmpegWaiting(ffmpeg) {
  if (waiting) return;
  try {
    const child = (waiting = startFfmpeg(ffmpeg));
    const drop = () => {
      if (waiting === child) waiting = null;
    };
    child.once("exit", drop);
    child.once("error", drop);
    // It works only for some milliseconds, but the user waits for them.
    if (process.platform === "win32") {
      os.setPriority(child.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
    }
  } catch {
    // The next recording starts its own FFmpeg, and reports the problem if that fails too.
  }
}

if (isWorker && process.argv[4]) keepFfmpegWaiting(process.argv[4]);

function cpuConfig() {
  return {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: path.join(directory, "encoder.int8.onnx"),
        decoder: path.join(directory, "decoder.int8.onnx"),
        joiner: path.join(directory, "joiner.int8.onnx"),
      },
      tokens: path.join(directory, "tokens.txt"),
      modelType: "nemo_transducer",
      provider: "cpu",
      // 8 threads decoded 24% faster than 4 on a 32-thread CPU, with the same text.
      // Half the logical cores keeps 4 on smaller machines.
      numThreads: Math.min(8, Math.max(4, Math.floor(os.availableParallelism() / 2))),
    },
    decodingMethod: "greedy_search",
  };
}

function cpuModel() {
  recognizer ??= new (require("sherpa-onnx-node").OfflineRecognizer)(cpuConfig());
}

// Native loading runs off the event loop. Only a CPU retry waits for it.
async function preloadCpu() {
  const start = performance.now();
  try {
    if (process.platform === "win32") os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
    recognizer = await require("sherpa-onnx-node").OfflineRecognizer.createAsync(cpuConfig());
  } finally {
    if (process.platform === "win32") os.setPriority(os.constants.priority.PRIORITY_NORMAL);
  }
  return { cpuLoadMs: Math.round(performance.now() - start), cpuLoadEndEpochMs: Date.now() };
}

let preload;
let initialLoad;
if (isWorker && process.argv[3] === "--gpu") {
  // If preload fails, keep GPU speech and try loading on demand as before.
  preload = preloadCpu().catch(() => {});
} else if (isWorker && process.argv[3] !== "--gpu-only") {
  const start = performance.now();
  cpuModel();
  initialLoad = { cpuLoadMs: Math.round(performance.now() - start), cpuLoadEndEpochMs: Date.now() };
}

const BYTES_PER_SECOND = 16000 * 4;
// Multilingual v3 sometimes writes English speech in Cyrillic or Greek letters.
// When a language picker comes back, skip this for languages that use these letters.
const OTHER_SCRIPT = /[\p{Script=Cyrillic}\p{Script=Greek}]/u;
const wordSegmenter = new Intl.Segmenter("und", { granularity: "word" });
const SECOND_TRY_BYTES = 10 * BYTES_PER_SECOND;

// Find the quietest 100 ms near the end, so a long recording usually
// splits between words. Keep all samples on both sides of the cut.
// sampleBytes: 4 for float samples, 2 for 16-bit ones.
function pauseCut(pcm, sampleBytes = 4) {
  const read = sampleBytes === 4 ? pcm.readFloatLE : pcm.readInt16LE;
  const frame = 1600 * sampleBytes;
  let quietest = Infinity;
  let cut = pcm.length;
  for (let start = pcm.length - 40 * frame; start < pcm.length; start += frame) {
    let energy = 0;
    for (let i = start; i < start + frame; i += sampleBytes) {
      energy += read.call(pcm, i) ** 2;
    }
    if (energy < quietest) {
      quietest = energy;
      cut = start + frame / 2;
    }
  }
  return cut;
}

// A WAV file with room for this many bytes of 16 kHz, 16-bit, mono sound.
function newWav(bytes) {
  const wav = Buffer.alloc(44 + bytes);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(bytes, 40);
  return wav;
}

// 16-bit samples as float ones.
function toFloat(pcm) {
  const samples = new Float32Array(pcm.length >> 1);
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(2 * i) / 32768;
  return Buffer.from(samples.buffer);
}

// The sound of a file with a header from newWav(). null for another file.
function readOwnWav(file) {
  if (!file.endsWith(".wav") || fs.statSync(file).size > 8 * 1024 * 1024) return null;
  const wav = fs.readFileSync(file);
  if (!wav.subarray(8, 40).equals(newWav(0).subarray(8, 40))) return null;
  const pcm = wav.subarray(44);
  return sampleBytes === 2 ? pcm : toFloat(pcm);
}

// A WebM file that the app made: a whole recording, a saved one or an upload. FFmpeg can read it
// from the pipe. null for another file, which may need jumps.
function readRecording(file) {
  if (!file.endsWith(".audio") || fs.statSync(file).size > 8 * 1024 * 1024) return null;
  const sound = fs.readFileSync(file);
  return sound.subarray(0, 4).toString("hex") === "1a45dfa3" ? sound : null;
}

async function decodeWithGpu(samples, gpu, signal = AbortSignal.timeout(30000)) {
  const wav = newWav(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    wav.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), 44 + 2 * i);
  }
  try {
    const form = new FormData();
    form.set("file", new Blob([wav], { type: "audio/wav" }), "dictation.wav");
    form.set("response_format", "json");
    const response = await fetch(gpu.url + "/v1/audio/transcriptions", {
      method: "POST",
      body: form,
      headers: { Authorization: "Bearer " + gpu.key },
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("GPU speech request failed.");
    }
    return (await response.json()).text.trim();
  } catch {
    throw Object.assign(new Error("GPU speech could not finish this recording."), {
      gpuFailure: true,
    });
  }
}

// Main sends the audio to Kiita. A final window stops a running draft (null).
let cudaId = 0;
function decodeCuda(pcm, isDraft, ffmpegClosedEpochMs) {
  const id = ++cudaId;
  return new Promise((resolve) => {
    const receive = (reply) => {
      if (reply.cudaResult !== id) return;
      process.off("message", receive);
      resolve(reply.text);
    };
    process.on("message", receive);
    process.send({ cudaPcm: Buffer.from(pcm), cudaId: id, isDraft, ffmpegClosedEpochMs });
  });
}

function decode(pcm, isStart, isEnd, gpu, timing, isDraft = false) {
  if (!pcm.length) return "";
  const Samples = sampleBytes === 2 ? Int16Array : Float32Array;
  const samples = new Samples(
    pcm.buffer,
    pcm.byteOffset,
    Math.floor(pcm.length / Samples.BYTES_PER_ELEMENT)
  );
  if (gpu?.cuda && samples.length < 320) throw new Error("Recording too short for GPU speech.");
  removeRecordedDictationCues(samples, isStart, isEnd);
  if (gpu) {
    const start = performance.now();
    if (!isDraft) {
      timing.lastGpuStartEpochMs = Date.now();
      timing.gpuStartEpochMs ??= timing.lastGpuStartEpochMs;
    }
    const result = gpu.cuda
      ? decodeCuda(pcm, isDraft, timing.ffmpegClosedEpochMs)
      : decodeWithGpu(samples, gpu);
    return result.finally(() => {
      const ms = Math.round(performance.now() - start);
      if (isDraft) {
        timing.draftMs = (timing.draftMs ?? 0) + ms;
        timing.draftCalls = (timing.draftCalls ?? 0) + 1;
      } else {
        timing.gpuMs = (timing.gpuMs ?? 0) + ms;
        timing.lastGpuMs = ms;
        timing.gpuCalls = (timing.gpuCalls ?? 0) + 1;
      }
    });
  }
  if (initialLoad) {
    Object.assign(timing, initialLoad);
    timing.cpuState = initialLoad.cpuLoadEndEpochMs >= timing.queuedEpochMs ? "cold" : "warm";
    initialLoad = null;
  }
  timing.cpuState ??= recognizer ? "warm" : "cold";
  if (!recognizer) {
    const start = performance.now();
    try {
      cpuModel();
    } finally {
      timing.cpuLoadMs = Math.round(performance.now() - start);
      timing.cpuLoadEndEpochMs = Date.now();
    }
  }
  timing.cpuStartEpochMs ??= Date.now();
  const start = performance.now();
  try {
    const stream = recognizer.createStream();
    stream.acceptWaveform({ samples, sampleRate: 16000 });
    recognizer.decode(stream);
    return recognizer.getResult(stream).text.trim();
  } finally {
    timing.cpuMs = (timing.cpuMs ?? 0) + Math.round(performance.now() - start);
    timing.cpuCalls = (timing.cpuCalls ?? 0) + 1;
  }
}

let liveInput;
let draft;

async function transcribe(input, ffmpeg, live, gpu, timing = {}, fromFile = false) {
  const wav = live ? null : readOwnWav(input);
  const recording = live || wav || fromFile ? null : readRecording(input);
  let child = null;
  if (live || recording) {
    timing.ffmpegWaited = !!waiting;
    child = waiting ?? startFfmpeg(ffmpeg);
    waiting = null;
  } else if (!wav) {
    child = startFfmpeg(ffmpeg, input);
  }
  if (live) liveInput = child.stdin;
  if (recording) child.stdin.end(recording);
  const pcm = Buffer.alloc(30 * 16000 * sampleBytes);
  let used = 0;
  const words = [];
  let v2Retry = false;
  let v2Failed = false;
  let base = 0;
  function retryWindow(model, bytes) {
    const window = {
      index: words.length,
      startMs: Math.round((base * 1000) / BYTES_PER_SECOND),
      endMs: Math.round(((base + bytes) * 1000) / BYTES_PER_SECOND),
      model,
      result: "failed",
    };
    (timing.retryWindows ??= []).push(window);
    return window;
  }
  async function finalWindow(audio, isEnd) {
    const text = await decode(audio, words.length === 0, isEnd, gpu, timing);
    if (!gpu?.english || v2Failed || !text) return text;
    if (OTHER_SCRIPT.test(text)) {
      timing.retryReason = /\p{Script=Cyrillic}/u.test(text) ? "cyrillic" : "greek";
    } else {
      // One or two words can sound like another language even in Latin letters.
      if (!isEnd || words.length) return text;
      const count = [...wordSegmenter.segment(text)].filter((part) => part.isWordLike).length;
      if (!count || count > 2) return text;
      timing.retryReason = "short";
    }
    timing.retryCount = (timing.retryCount ?? 0) + 1;
    const retry = retryWindow("v2", audio.length);
    const start = performance.now();
    try {
      // v3 already removed the cues. Retry just this window with the same samples.
      const samples = new Float32Array(audio.buffer, audio.byteOffset, audio.length / 4);
      const second = await decodeWithGpu(samples, gpu.english);
      if (second !== text && /[\p{L}\p{N}]/u.test(second) && !OTHER_SCRIPT.test(second)) {
        v2Retry = true;
        timing.retryResult = "accepted";
        return second;
      }
      timing.retryResult = "rejected";
    } catch {
      v2Failed = true;
      timing.retryResult = "failed";
    } finally {
      retry.result = timing.retryResult;
      timing.v2Ms = (timing.v2Ms ?? 0) + Math.round(performance.now() - start);
    }
    return text;
  }
  let cutting = false;
  let drafting = false;
  if (live && gpu) {
    draft = async () => {
      if (drafting || cutting || !used || liveInput.writableEnded) return null;
      drafting = true;
      const start = base;
      const input = liveInput;
      const copy = Buffer.from(pcm.subarray(0, used));
      const samples = (start + copy.length) / sampleBytes;
      try {
        const tail = await decode(copy, !start, true, gpu, timing, true);
        if (tail === null) return null;
        if (input !== liveInput || input.writableEnded || cutting || start !== base) return null;
        const finished = words.filter(Boolean).join(" ");
        return {
          text: [finished, tail].filter(Boolean).join(" "),
          finished: finished.length,
          samples,
        };
      } catch {
        return null;
      } finally {
        drafting = false;
      }
    };
  }
  try {
    for await (const chunk of wav ? [wav] : child.stdout) {
      let offset = 0;
      while (offset < chunk.length) {
        const count = chunk.copy(pcm, used, offset);
        used += count;
        offset += count;
        if (used === pcm.length) {
          const cut = pauseCut(pcm, sampleBytes);
          cutting = true;
          words.push(await finalWindow(pcm.subarray(0, cut), false));
          // A cancelled live job may never send its final reply.
          if (live && timing.queuedEpochMs != null) process.send({ progress: true, timing });
          if (!live && isWorker) process.send({ progress: true });
          base += cut;
          cutting = false;
          used = pcm.copy(pcm, 0, cut);
        }
      }
    }
    const error = await child?.closed;
    if (live && gpu?.cuda) timing.ffmpegClosedEpochMs = child.closedEpochMs;
    // Once more with a new FFmpeg, from the start and without the pipe.
    if (error && recording) return await transcribe(input, ffmpeg, live, gpu, timing, true);
    if (error) throw new Error(error);
    if (live && !liveInput.writableEnded) throw new Error("The live audio stream ended early.");
    let text = await finalWindow(pcm.subarray(0, used), true);
    let cpuRetry = false;
    if (gpu && !gpu.cuda && !words.length && used <= SECOND_TRY_BYTES && OTHER_SCRIPT.test(text)) {
      // Main keeps this text if the CPU model takes the worker down.
      timing.retryReason = /\p{Script=Cyrillic}/u.test(text) ? "cyrillic" : "greek";
      timing.retryCount = (timing.retryCount ?? 0) + 1;
      timing.cpuState = recognizer ? "warm" : "cold";
      timing.retryResult = "failed";
      let retry = retryWindow("cpu", used);
      if (isWorker) process.send({ gpuText: text, timing });
      try {
        if (!recognizer && preload) Object.assign(timing, await preload);
        // The cues are already gone from these samples.
        let second = decode(pcm.subarray(0, used), false, false, null, timing);
        // The CPU model can miss a short clip that ends right after the last word.
        // One second of silence after it helped there (FINDINGS, 2026-12-14).
        if (!second || OTHER_SCRIPT.test(second)) {
          retry.result = "rejected";
          retry = retryWindow("cpu", used);
          timing.retryCount++;
          if (timing.queuedEpochMs != null) process.send({ progress: true, timing });
          second = decode(
            Buffer.concat([pcm.subarray(0, used), Buffer.alloc(BYTES_PER_SECOND)]),
            false,
            false,
            null,
            timing
          );
        }
        if (second && !OTHER_SCRIPT.test(second)) {
          text = second;
          cpuRetry = true;
        }
        timing.retryResult = cpuRetry ? "accepted" : "rejected";
        retry.result = timing.retryResult;
      } catch {
        // The GPU text stays.
      }
    }
    words.push(text);
    return {
      text: words.filter(Boolean).join(" "),
      cpuRetry,
      ...(v2Retry && { v2Retry }),
      ...(v2Failed && { v2Failed }),
    };
  } finally {
    draft = null;
    liveInput = null;
    child?.kill();
  }
}

module.exports = { transcribe, decodeWithGpu, pauseCut, newWav, toFloat };

if (isWorker) {
  process.on("disconnect", () => {
    waiting?.kill("SIGKILL");
    process.exit();
  });
  process.on(
    "message",
    async ({ input, ffmpeg, live, chunk, finish, gpu, draftId, queuedEpochMs, ...more }) => {
      if (more.cudaResult) return;
      if (more.stopFfmpeg) {
        isStopping = true;
        clearTimeout(nextStart);
        // On macOS and Linux, FFmpeg obeys a normal kill only after its input ends.
        waiting?.kill("SIGKILL");
        await waiting?.closed;
        process.send({ progress: true, ffmpegStopped: true });
        return;
      }
      if (draftId) {
        process.send({ draftId, draft: (await draft?.()) ?? null });
        return;
      }
      if (chunk) {
        liveInput?.write(chunk, (error) => {
          if (!error) process.send({ written: true, writtenAt: Date.now() });
        });
        return;
      }
      if (finish) {
        liveInput?.end();
        return;
      }
      const timing = queuedEpochMs == null ? undefined : { queuedEpochMs };
      clearTimeout(nextStart);
      try {
        const result = await transcribe(input, ffmpeg, live, gpu, timing);
        process.send(timing ? { ...result, timing } : result);
      } catch (error) {
        process.send({ error: error.message, gpuFailure: error.gpuFailure, timing });
      }
      // A slow start holds up this process, so not during a recording, and not right at the paste.
      if (!isStopping) nextStart = setTimeout(() => keepFfmpegWaiting(ffmpeg), NEXT_FFMPEG_MS);
    }
  );
}
