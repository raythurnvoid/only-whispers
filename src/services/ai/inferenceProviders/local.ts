import type { InferenceProvider } from "./types";
import { cleanupTranscriptStart, wrapCleanupTranscript } from "../../../config/prompts";
import { fitLocalCase } from "../../../helpers/fieldContext";
import { applySpokenFormatting } from "../../../utils/spokenFormatting";
import { localCleanupRejection } from "../../../utils/localCleanupGuard";
import logger from "../../../utils/logger";

const failure = (message: string, code: string) =>
  Object.assign(new Error(message), {
    code,
    messageKey: "hooks.audioRecording.errorDescriptions.localCleanupFailed",
  });

// With a field context, Qwen 3.5 4B answers in JSON and states the cursor
// position before the text: lowercase starts after a mid-sentence cursor went
// from 7 of 30 to 18 of 30 (FINDINGS, 2026-12-17).
const JSON_RULES =
  'Answer with a JSON object: {"position": ..., "text": ...}. First set "position" to "mid_sentence" if the text continues a sentence or "new_sentence" if it starts one. Then put only the cleaned transcript in "text". Follow the cursor rules for its case and punctuation.';
const JSON_ASK = "\n</transcript>\n\nAnswer with the JSON object only.";
// Qwen kept an "uh" or "um" in 13 of 105 held-out short dictations with a
// field context and 7 without; with this line and the fillers in the
// examples, 3 and 3 (FINDINGS, 2026-12-17). Keep it after JSON_RULES: placed
// before them, it cost mid-sentence lowercase starts.
const LOCAL_RULES =
  "Remove uh, um, er, erm and hmm when used as fillers, even at the start. Keep them when they carry meaning.\n\n" +
  "Start by copying the transcript word for word. Then remove fillers and stutters, apply spoken punctuation and formatting, and replace clear self-corrections with the final version. Keep every other word, including short replies and uncertainty.";

// Example turns before the request, so the model sees the rules applied.
const fieldExamples = [
  {
    before: "I checked the numbers this week and ",
    after: " before the meeting.",
    transcript: "Um we should wait for the final report.",
    answer: "we should wait for the final report",
    position: "mid_sentence",
  },
  {
    before: "Can you look at the budget and ",
    after: "",
    transcript: "Tell me if like the numbers look right.",
    answer: "tell me if the numbers look right.",
    position: "mid_sentence",
  },
  {
    before: "Thanks for the update. ",
    after: "",
    transcript: "i like this plan uh i will send the notes tomorrow",
    answer: "I like this plan. I will send the notes tomorrow.",
    position: "new_sentence",
  },
  {
    before: "The tests passed on Linux, but ",
    after: " on Windows.",
    transcript: "I still see uh two failures",
    answer: "I still see 2 failures",
    position: "mid_sentence",
  },
  {
    before: "We met the design team yesterday and ",
    after: "",
    transcript: "Sarah liked the new layout a lot.",
    answer: "Sarah liked the new layout a lot.",
    position: "mid_sentence",
  },
  {
    before: "Is that ",
    selected: "the",
    after: "",
    transcript: "The draft that we sent on Monday?",
    answer: "the draft that we sent on Monday?",
    position: "mid_sentence",
  },
  {
    before: "",
    after: "",
    transcript: "uh please move the call to three pm",
    answer: "Please move the call to 3 PM.",
    position: "new_sentence",
  },
  {
    before: "Hi Tom,\n",
    after: "",
    transcript: "so um the release is ready you know we can ship it tomorrow",
    answer: "So the release is ready. We can ship it tomorrow.",
    position: "new_sentence",
  },
];

// Cleanup on the local runner (Settings → AI Models → Local cleanup).
export const localProvider: InferenceProvider = {
  id: "local",
  async call({ text, agentName, config, ctx }) {
    const input = applySpokenFormatting(text);
    // Without this note the model joins the lines of a dictated "new line".
    const note = /[^\n]\n[^\n]/.test(input)
      ? "\n\nThe speaker dictated the line breaks in the transcript. Keep every line break."
      : "";
    const field = config.fieldContext;
    const systemPrompt = ctx.getSystemPrompt(agentName, config.toneStyle, !!field);
    const userText = field
      ? cleanupTranscriptStart(input, field) + JSON_ASK + note
      : wrapCleanupTranscript(input) + note;
    const result = await window.electronAPI?.localCleanupRequest?.(
      field
        ? `${systemPrompt}\n\n${JSON_RULES}\n\n${LOCAL_RULES}`
        : `${systemPrompt}\n\n${LOCAL_RULES}`,
      userText,
      // The answer's length limit counts the transcript, not the field text.
      {
        budgetText: wrapCleanupTranscript(input) + note,
        recordingId: config.cleanupTiming?.recordingId,
        json: !!field,
        examples: field
          ? fieldExamples.flatMap(
              ({ before, selected = "", after, transcript, answer, position }) => [
                {
                  role: "user" as const,
                  content:
                    cleanupTranscriptStart(transcript, {
                      before,
                      selected,
                      after,
                      atStart: true,
                      atEnd: true,
                    }) + JSON_ASK,
                },
                { role: "assistant" as const, content: JSON.stringify({ position, text: answer }) },
              ]
            )
          : [
              {
                role: "user",
                content: wrapCleanupTranscript(
                  "um i need three boxes and seven meters of tape by friday"
                ),
              },
              { role: "assistant", content: "I need 3 boxes and 7 meters of tape by Friday." },
              {
                role: "user",
                content: wrapCleanupTranscript("please send one of them over in ten minutes"),
              },
              { role: "assistant", content: "Please send one of them over in 10 minutes." },
            ],
      }
    );
    if (config.cleanupTiming && result?.ready != null) {
      config.cleanupTiming.qwenState = result.ready ? "warm" : "unavailable";
      config.cleanupTiming.qwenFieldSent = result.ready && userText.startsWith("<field_context>");
    }
    let answer = result?.success ? result.text : "";
    if (field && answer) {
      try {
        const parsed = JSON.parse(answer);
        const position = parsed.position;
        if (config.cleanupTiming && (position === "mid_sentence" || position === "new_sentence")) {
          config.cleanupTiming.qwenPosition = position;
        }
        answer = fitLocalCase(String(parsed.text ?? "").trim(), field.before, position);
      } catch {
        answer = "";
      }
    }
    if (!answer) {
      throw failure(
        result?.error ||
          (result?.success ? "Local cleanup returned no text." : "Local cleanup is not available."),
        "LOCAL_CLEANUP_FAILED"
      );
    }
    // The model sometimes ends a line with spaces (a Markdown line break).
    const output = answer.replace(/[ \t]+\n/g, "\n");
    // A small model can answer the dictation or change its meaning.
    const reason = localCleanupRejection(input, output);
    if (reason) {
      logger.logReasoning("CLEANUP_OUTPUT_REJECTED", { reason, provider: "local" });
      throw failure(`Local cleanup output rejected: ${reason}`, "LOCAL_CLEANUP_REJECTED");
    }
    return output;
  },
};
