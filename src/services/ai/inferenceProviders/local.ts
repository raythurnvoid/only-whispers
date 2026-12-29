import type { InferenceProvider } from "./types";
import {
  cleanupTranscriptStart,
  getCleanupInstructions,
  wrapCleanupTranscript,
} from "../../../config/prompts";
import { fitLocalCase } from "../../../helpers/fieldContext";
import { applySpokenFormatting } from "../../../utils/spokenFormatting";
import {
  localCleanupRejection,
  trimCopiedHead,
  trimCopiedTail,
} from "../../../utils/localCleanupGuard";
import logger from "../../../utils/logger";
import { requestStart, JSON_ASK } from "../../../helpers/localCleanupPrompt.js";

const failure = (message: string, code: string) =>
  Object.assign(new Error(message), {
    code,
    messageKey: "hooks.audioRecording.errorDescriptions.localCleanupFailed",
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
    const input = applySpokenFormatting(text);
    // Without this note the model joins the lines of a dictated "new line".
    const note = /[^\n]\n[^\n]/.test(input)
      ? "\n\nThe speaker dictated the line breaks in the transcript. Keep every line break."
      : "";
    // Qwen missed more saved instructions with only the system prompt (FINDINGS, 2026-12-27).
    const instructions = getCleanupInstructions();
    const reminder = instructions
      ? `\n\nSaved instructions from the user. Go through them one by one, apply each one that fits this transcript, and keep all of its words:\n${instructions}`
      : "";
    const field = config.fieldContext;
    const userText =
      (field ? cleanupTranscriptStart(input, field) + JSON_ASK : wrapCleanupTranscript(input)) +
      note +
      reminder;
    const { systemPrompt, examples } = requestStart(
      ctx.getSystemPrompt(agentName, config.toneStyle),
      !!field
    );
    const result = await window.electronAPI?.localCleanupRequest?.(
      systemPrompt,
      userText,
      // The answer's length limit counts the transcript, not the field text.
      {
        budgetText: wrapCleanupTranscript(input) + note,
        recordingId: config.cleanupTiming?.recordingId,
        json: !!field,
        startedAt: config.cleanupStartedAt,
        phoneTextId: config.background ? config.requestId : undefined,
        examples,
      }
    );
    if (config.cleanupTiming && result?.ready != null) {
      config.cleanupTiming.qwenState = result.ready ? "warm" : "unavailable";
      config.cleanupTiming.qwenFieldSent = result.ready && userText.startsWith("<field_context>");
    }
    let answer = result?.success ? result.text : "";
    let copied = false;
    if (field && answer) {
      try {
        const parsed = JSON.parse(answer);
        const position = parsed.position;
        if (config.cleanupTiming && (position === "mid_sentence" || position === "new_sentence")) {
          config.cleanupTiming.qwenPosition = position;
        }
        const own = trimCopiedHead(input, String(parsed.text ?? "").trim(), field.before);
        copied = own === null;
        answer = fitLocalCase(trimCopiedTail(text, own ?? "", field.after), field.before, position);
      } catch {
        answer = "";
      }
    }
    if (copied) {
      logger.logReasoning("CLEANUP_OUTPUT_REJECTED", { reason: "copied_field", provider: "local" });
      throw Object.assign(
        failure("Local cleanup output rejected: copied_field", "LOCAL_CLEANUP_REJECTED"),
        { fieldContextRejection: "copied_field" }
      );
    }
    if (!answer) {
      throw failure(
        result?.error ||
          (result?.success ? "Local cleanup returned no text." : "Local cleanup is not available."),
        result?.timedOut ? "LOCAL_CLEANUP_TIMEOUT" : "LOCAL_CLEANUP_FAILED"
      );
    }
    // The model sometimes ends a line with spaces (a Markdown line break).
    const output = answer.replace(/[ \t]+\n/g, "\n");
    // A small model can answer the dictation or change its meaning. Saved instructions
    // can ask for changes that this check refuses, such as another way to write times.
    // A dictation of only "new line" has no words, so any answer to it is refused.
    const reason = instructions && input.trim() ? null : localCleanupRejection(input, output);
    if (reason) {
      logger.logReasoning("CLEANUP_OUTPUT_REJECTED", { reason, provider: "local" });
      throw failure(`Local cleanup output rejected: ${reason}`, "LOCAL_CLEANUP_REJECTED");
    }
    return output;
  },
};
