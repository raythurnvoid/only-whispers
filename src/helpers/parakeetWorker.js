// The native model stays warm between recordings. A native failure in this
// process cannot take down the app or lose a recording from history.
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { removeRecordedDictationCues } = require("./recordedDictationCue");

const isWorker = require.main === module;
const directory = process.argv[2];
let recognizer;
// The CPU model. A GPU worker loads it only when a clip needs a second try (see transcribe).
function cpuModel() {
  recognizer ??= new (require("sherpa-onnx-node").OfflineRecognizer)({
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
  });
  return recognizer;
}
if (isWorker && process.argv[3] !== "--gpu") cpuModel();

const BYTES_PER_SECOND = 16000 * 4;
// Dictation is English only, but the GPU model sometimes writes a short clip in
// Cyrillic letters. The CPU model did not on the same clips (FINDINGS, 2026-12-12).
// When a language picker comes back, skip this for languages that use these letters.
const OTHER_SCRIPT = /[\p{Script=Cyrillic}\p{Script=Greek}]/u;
const SECOND_TRY_BYTES = 10 * BYTES_PER_SECOND;

// Find the quietest 100 ms near the end, so a long recording usually
// splits between words. Keep all samples on both sides of the cut.
function pauseCut(pcm) {
  const frame = BYTES_PER_SECOND / 10;
  let quietest = Infinity;
  let cut = pcm.length;
  for (let start = pcm.length - 4 * BYTES_PER_SECOND; start < pcm.length; start += frame) {
    let energy = 0;
    for (let i = start; i < start + frame; i += 4) {
      energy += pcm.readFloatLE(i) ** 2;
    }
    if (energy < quietest) {
      quietest = energy;
      cut = start + frame / 2;
    }
  }
  return cut;
}

async function decodeWithGpu(samples, gpu, signal = AbortSignal.timeout(30000)) {
  const wav = Buffer.alloc(44 + samples.length * 2);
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
  wav.writeUInt32LE(wav.length - 44, 40);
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

function decode(pcm, isStart, isEnd, gpu) {
  if (!pcm.length) return "";
  const samples = new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 4));
  removeRecordedDictationCues(samples, isStart, isEnd);
  if (gpu) return decodeWithGpu(samples, gpu);
  const stream = cpuModel().createStream();
  stream.acceptWaveform({ samples, sampleRate: 16000 });
  recognizer.decode(stream);
  return recognizer.getResult(stream).text.trim();
}

let liveInput;
let draft;

async function transcribe(input, ffmpeg, live, gpu) {
  const child = spawn(
    ffmpeg,
    [
      "-nostdin",
      "-loglevel",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-i",
      live ? "pipe:0" : input,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-f",
      "f32le",
      "pipe:1",
    ],
    { windowsHide: true, stdio: [live ? "pipe" : "ignore", "pipe", "ignore"] }
  );
  if (live) {
    liveInput = child.stdin;
    // FFmpeg may reject the container before the next input write finishes.
    // Its exit status below reports the failure to the recording.
    liveInput.on("error", () => {});
  }
  const closed = new Promise((resolve) => {
    child.once("error", (error) => resolve(error.message));
    child.once("close", (code) =>
      resolve(code === 0 ? null : "FFmpeg could not read this recording.")
    );
  });
  const pcm = Buffer.alloc(30 * BYTES_PER_SECOND);
  let used = 0;
  const words = [];
  let base = 0;
  let cutting = false;
  let drafting = false;
  if (live && gpu) {
    draft = async () => {
      if (drafting || cutting || !used || liveInput.writableEnded) return null;
      drafting = true;
      const start = base;
      const input = liveInput;
      const copy = Buffer.from(pcm.subarray(0, used));
      const samples = (start + copy.length) / 4;
      try {
        const tail = await decode(copy, !start, true, gpu);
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
    for await (const chunk of child.stdout) {
      let offset = 0;
      while (offset < chunk.length) {
        const count = chunk.copy(pcm, used, offset);
        used += count;
        offset += count;
        if (used === pcm.length) {
          const cut = pauseCut(pcm);
          cutting = true;
          words.push(await decode(pcm.subarray(0, cut), words.length === 0, false, gpu));
          base += cut;
          cutting = false;
          used = pcm.copy(pcm, 0, cut);
        }
      }
    }
    const error = await closed;
    if (error) throw new Error(error);
    if (live && !liveInput.writableEnded) throw new Error("The live audio stream ended early.");
    let text = await decode(pcm.subarray(0, used), words.length === 0, true, gpu);
    let cpuRetry = false;
    if (gpu && !words.length && used <= SECOND_TRY_BYTES && OTHER_SCRIPT.test(text)) {
      // Main keeps this text if the CPU model takes the worker down.
      if (isWorker) process.send({ gpuText: text });
      try {
        // The cues are already gone from these samples.
        let second = decode(pcm.subarray(0, used), false, false);
        // The CPU model can miss a short clip that ends right after the last word.
        // One second of silence after it helped there (FINDINGS, 2026-12-14).
        if (!second || OTHER_SCRIPT.test(second)) {
          second = decode(
            Buffer.concat([pcm.subarray(0, used), Buffer.alloc(BYTES_PER_SECOND)]),
            false,
            false
          );
        }
        if (second && !OTHER_SCRIPT.test(second)) {
          text = second;
          cpuRetry = true;
        }
      } catch {
        // The GPU text stays.
      }
    }
    words.push(text);
    return { text: words.filter(Boolean).join(" "), cpuRetry };
  } finally {
    draft = null;
    liveInput = null;
    child.kill();
  }
}

module.exports = { transcribe, decodeWithGpu };

if (isWorker) {
  process.on("disconnect", () => process.exit());
  process.on("message", async ({ input, ffmpeg, live, chunk, finish, gpu, draftId }) => {
    if (draftId) {
      process.send({ draftId, draft: (await draft?.()) ?? null });
      return;
    }
    if (chunk) {
      liveInput?.write(chunk, (error) => {
        if (!error) process.send({ written: true });
      });
      return;
    }
    if (finish) {
      liveInput?.end();
      return;
    }
    try {
      process.send(await transcribe(input, ffmpeg, live, gpu));
    } catch (error) {
      process.send({ error: error.message, gpuFailure: error.gpuFailure });
    }
  });
}
