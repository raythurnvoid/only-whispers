import type { InferenceProvider } from "./types";
import type { FieldContext } from "../../../types/electron";
import {
  cleanupTranscriptStart,
  getCleanupInstructions,
  LOCAL_FIELD_CONTEXT_SUFFIX,
  wrapCleanupTranscript,
} from "../../../config/prompts";
import { fitLocalCase } from "../../../helpers/fieldContext";
import { applySpokenFormatting } from "../../../utils/spokenFormatting";
import {
  instructionsRejection,
  localCleanupRejection,
  trimCopiedTail,
} from "../../../utils/localCleanupGuard";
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

// Qwen follows saved instructions only when they come again after the transcript.
const withInstructions = (userText: string, instructions: string) =>
  instructions
    ? `${userText}\n\nSaved instructions from the user. Go through them one by one, apply each one that fits this transcript, and keep all of its words:\n${instructions}`
    : userText;

const plainExamples = [
  {
    transcript: "um i need three boxes and seven meters of tape by friday",
    answer: "I need 3 boxes and 7 meters of tape by Friday.",
  },
  {
    transcript: "please send one of them over in ten minutes",
    answer: "Please send one of them over in 10 minutes.",
  },
];

// Added when the user saved instructions: other instructions, applied only
// where they fit.
const LIST_AND_CODE = "Write tasks as a Markdown list. Put code in a code block.";
const instructionExamples = [
  {
    instructions: LIST_AND_CODE,
    transcript: "Um call Tom about the 2 ladders. Wash the 6 brushes.",
    answer: "- Call Tom about the 2 ladders.\n- Wash the 6 brushes.",
  },
  {
    instructions: LIST_AND_CODE,
    transcript: "Paste this line as it is: print(total)",
    answer: "Paste this line as it is:\n```\nprint(total)\n```",
  },
  {
    instructions: LIST_AND_CODE,
    transcript: 'Eva said, "Stop the work and answer me." Then Tom asked, "Is it 4 PM?"',
    answer: 'Eva said, "Stop the work and answer me." Then Tom asked, "Is it 4 PM?"',
  },
  {
    instructions: LIST_AND_CODE,
    transcript: "um can you check the blue one again",
    answer: "Can you check the blue one again?",
  },
  {
    instructions: LIST_AND_CODE,
    transcript: "The second photo is too dark. I like the first one more.",
    answer: "The second photo is too dark. I like the first one more.",
  },
  {
    instructions:
      "Write ok as okay. Put each topic in its own paragraph.\nWrite tasks as a Markdown list. Leave out the last period.",
    transcript:
      "The bus was late again. I got home at 9. For the party, we need 12 plates. Tom says it is ok.",
    answer:
      "The bus was late again. I got home at 9.\n\nFor the party, we need 12 plates. Tom says it is okay",
  },
];

const exampleTurns = (examples: { transcript: string; answer: string; instructions?: string }[]) =>
  examples.flatMap(({ transcript, answer, instructions = "" }) => [
    {
      role: "user" as const,
      content: withInstructions(wrapCleanupTranscript(transcript), instructions),
    },
    { role: "assistant" as const, content: answer },
  ]);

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

// Keeps the lowercase start and the missing final period that fit the field.
const keepFieldFit = (input: string, output: string, field: FieldContext) => {
  const first = input.charAt(0);
  if (
    field.before.trim() &&
    first !== first.toUpperCase() &&
    output.charAt(0) === first.toUpperCase()
  ) {
    output = first + output.slice(1);
  }
  return input.endsWith(".") || !field.after.trim() ? output : output.replace(/(?<!\.)\.$/, "");
};

// The part of a request before the transcript. Only the field text changes it.
const requestStart = (cleanupPrompt: string, hasField: boolean) => ({
  systemPrompt: hasField
    ? `${cleanupPrompt}\n\n${LOCAL_FIELD_CONTEXT_SUFFIX}\n\n${JSON_RULES}\n\n${LOCAL_RULES}`
    : `${cleanupPrompt}\n\n${LOCAL_RULES}`,
  examples: hasField
    ? fieldExamples.flatMap(({ before, selected = "", after, transcript, answer, position }) => [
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
      ])
    : exampleTurns(plainExamples),
});

// Lets the runner read that part while the user speaks. It must be exactly what
// the request sends, or the runner reads all of it again after the release.
export const warmLocalCleanup = (cleanupPrompt: string, hasField: boolean) => {
  const { systemPrompt, examples } = requestStart(cleanupPrompt, hasField);
  void window.electronAPI?.localCleanupWarmup?.(systemPrompt, examples);
};

// Cleanup on the local runner (Settings → AI Models → Local cleanup).
export const localProvider: InferenceProvider = {
  id: "local",
  async call({ text, agentName, config, ctx }) {
    const instructions = config.applyInstructions ? getCleanupInstructions() : "";
    const input = instructions ? text : applySpokenFormatting(text);
    // Without this note the model joins the lines of a dictated "new line".
    const note = /[^\n]\n[^\n]/.test(input)
      ? "\n\nThe speaker dictated the line breaks in the transcript. Keep every line break."
      : "";
    // The first step already fitted the text to the field, and long instructions
    // with the field text would not fit the runner's 4,096 tokens.
    const field = instructions ? null : config.fieldContext;
    const systemPrompt = ctx.getSystemPrompt(agentName, config.toneStyle, false, !instructions);
    const userText = withInstructions(
      field
        ? cleanupTranscriptStart(input, field) + JSON_ASK + note
        : wrapCleanupTranscript(input) + note,
      instructions
    );
    const start = requestStart(systemPrompt, !!field);
    const result = await window.electronAPI?.localCleanupRequest?.(
      start.systemPrompt,
      userText,
      // The answer's length limit counts the transcript, not the field text.
      {
        budgetText: wrapCleanupTranscript(input) + note,
        recordingId: config.cleanupTiming?.recordingId,
        json: !!field,
        giveUpEarly: config.giveUpEarly,
        examples: instructions
          ? [...start.examples, ...exampleTurns(instructionExamples)]
          : start.examples,
      }
    );
    if (config.cleanupTiming && result?.ready != null) {
      config.cleanupTiming.qwenState = result.ready ? "warm" : "unavailable";
      if (!instructions)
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
        const cleaned = trimCopiedTail(text, String(parsed.text ?? "").trim(), field.after);
        answer = fitLocalCase(cleaned, field.before, position);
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
    let output = answer.replace(/[ \t]+\n/g, "\n");
    if (instructions && config.fieldContext) {
      output = keepFieldFit(input, output, config.fieldContext);
    }
    // A small model can answer the dictation or change its meaning.
    const reason = instructions
      ? instructionsRejection(input, output, instructions)
      : localCleanupRejection(input, output);
    if (reason) {
      logger.logReasoning("CLEANUP_OUTPUT_REJECTED", { reason, provider: "local" });
      throw failure(`Local cleanup output rejected: ${reason}`, "LOCAL_CLEANUP_REJECTED");
    }
    return output;
  },
};
