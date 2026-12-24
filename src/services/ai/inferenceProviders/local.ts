import type { InferenceProvider } from "./types";
import type { FieldContext } from "../../../types/electron";
import {
  cleanupTranscriptStart,
  getCleanupInstructions,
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
import {
  requestStart,
  withInstructions,
  exampleTurns,
  JSON_ASK,
} from "../../../helpers/localCleanupPrompt.js";

const failure = (message: string, code: string) =>
  Object.assign(new Error(message), {
    code,
    messageKey: "hooks.audioRecording.errorDescriptions.localCleanupFailed",
  });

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
        instructionsFollow: config.applyInstructions === false,
        startedAt: config.cleanupStartedAt,
        phoneTextId: config.background ? config.requestId : undefined,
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
