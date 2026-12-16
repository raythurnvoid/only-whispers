import type { InferenceProvider } from "./types";
import { wrapCleanupTranscript } from "../../../config/prompts";
import { applySpokenFormatting } from "../../../utils/spokenFormatting";
import { localCleanupRejection } from "../../../utils/localCleanupGuard";
import logger from "../../../utils/logger";

const failure = (message: string, code: string) =>
  Object.assign(new Error(message), {
    code,
    messageKey: "hooks.audioRecording.errorDescriptions.localCleanupFailed",
  });

// Cleanup on the local runner (Settings → AI Models → Local cleanup).
export const localProvider: InferenceProvider = {
  id: "local",
  async call({ text, agentName, config, ctx }) {
    const input = applySpokenFormatting(text);
    // Without this note the model joins the lines of a dictated "new line".
    const note = /[^\n]\n[^\n]/.test(input)
      ? "\n\nThe speaker dictated the line breaks in the transcript. Keep every line break."
      : "";
    const result = await window.electronAPI?.localCleanupRequest?.(
      ctx.getSystemPrompt(agentName, config.toneStyle, !!config.fieldContext),
      wrapCleanupTranscript(input, config.fieldContext) + note,
      // The answer's length limit counts the transcript, not the field text.
      { budgetText: wrapCleanupTranscript(input) + note }
    );
    if (!result?.success || !result.text) {
      throw failure(result?.error || "Local cleanup is not available.", "LOCAL_CLEANUP_FAILED");
    }
    // The model sometimes ends a line with spaces (a Markdown line break).
    const output = result.text.replace(/[ \t]+\n/g, "\n");
    // A small model can answer the dictation or change its meaning.
    const reason = localCleanupRejection(input, output);
    if (reason) {
      logger.logReasoning("CLEANUP_OUTPUT_REJECTED", { reason, provider: "local" });
      throw failure(`Local cleanup output rejected: ${reason}`, "LOCAL_CLEANUP_REJECTED");
    }
    return output;
  },
};
