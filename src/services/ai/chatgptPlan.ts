import type { ProviderCallParams } from "./inferenceProviders/types";
import { API_ENDPOINTS, buildApiUrl } from "../../config/constants";
import { wrapCleanupTranscript } from "../../config/prompts";
import logger from "../../utils/logger";
import { droppedMostWords, trimCopiedTail } from "../../utils/localCleanupGuard";
import { chosenReasoningEffort } from "../../models/reasoningEffort";
import { abortOnCancel, isRequestCancelled, requestCancelledError } from "./requestCancellation";
import {
  getLlmRequestTimeoutSeconds,
  llmRequestTimeoutError,
} from "../../helpers/llmRequestTimeout.js";
import { redactProviderBody } from "../../helpers/providerHttpErrors.js";
import { logProgress } from "../../helpers/dictationTiming.js";

const SOCKET_TIMEOUT_MS = 15000;
const CLEANUP_IDLE_MS = 6000;

export function cleanupPlanPrompt(model: string, instructions: string, reasoningEffort?: string) {
  // Auto defaults to medium on the server. Keep cleanup fast unless a level was chosen.
  const effort = chosenReasoningEffort(model, { reasoningEffort }) ?? "none";
  return { model, instructions, reasoning: { effort }, service_tier: "priority" };
}

/**
 * OpenAI cleanup on the user's ChatGPT plan ("Sign in with ChatGPT"). The plan
 * route takes the Responses API (WebSocket mode first, then HTTP with
 * `stream: true`) with `store: false`, the
 * system prompt as `instructions`, `service_tier: "priority"` (not "fast", which it
 * rejects), and no `temperature` or `max_output_tokens`:
 * https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
 * The caller can try the local model if Luna fails.
 */
export async function callChatGPTPlan(params: ProviderCallParams): Promise<string> {
  const startTime = Date.now();
  try {
    const text = await streamPlanResponse(params);
    logger.logReasoning("CHATGPT_PLAN_SUCCESS", {
      model: params.model,
      processingTimeMs: Date.now() - startTime,
    });
    const field = params.config.fieldContext;
    return field && !params.config.systemPrompt
      ? trimCopiedTail(params.text, text, field.after)
      : text;
  } catch (error) {
    if (!isRequestCancelled(params.config.requestId)) {
      logger.logReasoning("CHATGPT_PLAN_FAILED", {
        model: params.model,
        error: (error as Error).message,
      });
    }
    throw error;
  }
}

async function streamPlanResponse({
  text,
  model,
  agentName,
  validateCleanup,
  config,
  ctx,
}: ProviderCallParams): Promise<string> {
  const userText = config.systemPrompt ? text : wrapCleanupTranscript(text, config.fieldContext);
  const body = {
    ...cleanupPlanPrompt(
      model,
      config.systemPrompt ||
        ctx.getSystemPrompt(agentName, config.toneStyle, !!config.fieldContext),
      config.reasoningEffort
    ),
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: userText },
          ...(config.screenContext
            ? [
                {
                  type: "input_image",
                  image_url: `data:${config.screenContext.mediaType};base64,${config.screenContext.data}`,
                },
              ]
            : []),
        ],
      },
    ],
    store: false,
  };

  const timeoutSeconds = getLlmRequestTimeoutSeconds();

  // The WebSocket was opened while the user spoke, so it skips the connect.
  // A long cleanup can still be writing after 15 s. Retry on silence instead.
  // Reasoning and custom prompts can take longer before the first text.
  const idleMs = validateCleanup && body.reasoning.effort === "none" ? CLEANUP_IDLE_MS : undefined;
  const socketStart = Date.now();
  const timing = config.cleanupTiming;
  if (!config.background) logProgress(timing?.recordingId, "luna-request");
  const viaSocket = config.background
    ? undefined
    : await window.electronAPI.chatgptSocketResponse?.(
        body,
        idleMs ? timeoutSeconds * 1000 : Math.min(timeoutSeconds * 1000, SOCKET_TIMEOUT_MS),
        idleMs,
        timing?.recordingId
      );
  const socketMs = Date.now() - socketStart;
  if (viaSocket) logProgress(timing?.recordingId, "luna-returned");
  if (timing && viaSocket) {
    if (viaSocket.success) timing.early = viaSocket.early;
    if (viaSocket.prefilled != null) timing.prefilled = viaSocket.prefilled;
    if (viaSocket.sentAt != null) timing.lunaSentEpochMs = viaSocket.sentAt;
    if (viaSocket.requestMs != null) timing.lunaRequestMs = viaSocket.requestMs;
    if (viaSocket.firstEventMs != null) timing.lunaFirstEventMs = viaSocket.firstEventMs;
    if (viaSocket.firstTokenMs != null) timing.lunaFirstTokenMs = viaSocket.firstTokenMs;
    if (viaSocket.success === false && viaSocket.lastTokenMs != null)
      timing.lunaLastTokenMs = viaSocket.lastTokenMs;
  }
  if (viaSocket?.success === false && viaSocket.error === "Luna cleanup disabled") {
    throw new Error(viaSocket.error);
  }
  if (isRequestCancelled(config.requestId)) throw requestCancelledError();
  // HTTP can use a refreshed login, but it shares the same usage limit.
  if (
    viaSocket?.success === false &&
    /^ChatGPT socket error: subscription_sharing_usage_limit_exceeded\b/.test(viaSocket.error)
  ) {
    logger.warn("ChatGPT socket failed", { model, error: viaSocket.error, socketMs }, "reasoning");
    throw new Error(viaSocket.error);
  }
  // A continuation can return only the words after the prefill. HTTP sends
  // the whole transcript in one message, with no previous response id.
  const dropped = validateCleanup && viaSocket?.success && droppedMostWords(text, viaSocket.text);
  if (viaSocket?.success && viaSocket.text.trim() && !dropped) {
    logger.logReasoning("CHATGPT_PLAN_SOCKET", {
      model,
      warm: viaSocket.warm,
      prefilled: viaSocket.prefilled,
      early: viaSocket.early,
      guesses: viaSocket.guesses,
      firstTokenMs: viaSocket.firstTokenMs,
      prefillWaitMs: viaSocket.prefillWaitMs,
      prefillMs: viaSocket.prefillMs,
      restChars: viaSocket.restChars,
      socketMs,
    });
    if (config.readAhead) {
      const { releasedAt, ...counts } = config.readAhead;
      // One line per dictation cleanup, with no text: kept at the default log level.
      logger.info(
        "Luna cleanup timing",
        {
          recordingId: config.cleanupTiming?.recordingId,
          ...counts,
          ...(releasedAt && {
            skip: viaSocket.skip ?? counts.draftSkip,
            guessLeadMs: viaSocket.guessedAt ? releasedAt - viaSocket.guessedAt : undefined,
          }),
          prefillSends: viaSocket.prefillSends,
          prefilled: viaSocket.prefilled,
          early: viaSocket.early,
          prefillWaitMs: viaSocket.prefillWaitMs,
          firstTokenMs: viaSocket.firstTokenMs,
          cleanupMs: socketMs,
        },
        "reasoning"
      );
    }
    return viaSocket.text.trim();
  }
  if (viaSocket) {
    // A warning, so it is kept in errors.log at any log level: it tells how
    // often the socket fails and how long the user waited before HTTP.
    logger.warn(
      "ChatGPT socket failed, using HTTP",
      {
        recordingId: config.cleanupTiming?.recordingId,
        model,
        error: "error" in viaSocket ? viaSocket.error : dropped ? "dropped_text" : "no text",
        ...(dropped && {
          prefilled: viaSocket.prefilled,
          early: viaSocket.early,
          inputChars: text.length,
          outputChars: viaSocket.text.length,
        }),
        socketMs,
      },
      "reasoning"
    );
  }

  // The user may have signed out or refreshed the token while the socket waited.
  const httpStart = Date.now();
  if (timing) timing.httpFallback = true;
  logProgress(timing?.recordingId, "http-token");
  const token = await window.electronAPI.getChatGPTAccessToken();
  if (!token) throw new Error("Not signed in with ChatGPT");
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
  const unlinkCancel = abortOnCancel(config.requestId, controller);
  try {
    logProgress(timing?.recordingId, "http-start");
    const res = await fetch(buildApiUrl(API_ENDPOINTS.OPENAI_BASE, "/responses"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...body, stream: true }),
      signal: controller.signal,
    });
    if (timing) timing.httpHeadersMs = Date.now() - httpStart;
    if (!res.ok || !res.body) {
      const errorText = await res.text();
      throw new Error(`ChatGPT plan error ${res.status}: ${redactProviderBody(errorText)}`);
    }

    // Server-sent events: collect the text deltas until the response completes.
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    let output = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error("ChatGPT plan returned an incomplete response");
      buffer += value;
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() ?? "";
      for (const event of events) {
        const data = event
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("");
        if (!data || data === "[DONE]") continue;
        const parsed = JSON.parse(data);
        if (parsed.type === "response.output_text.delta" && parsed.delta) {
          if (timing) timing.httpFirstTokenMs ??= Date.now() - httpStart;
          output += parsed.delta;
        }
        if (parsed.type === "response.completed") {
          void reader.cancel().catch(() => {});
          if (!output.trim()) throw new Error("ChatGPT plan returned no text");
          return output.trim();
        }
        if (parsed.type === "response.incomplete") {
          throw new Error("ChatGPT plan returned an incomplete response");
        }
        if (parsed.type === "response.failed" || parsed.type === "error") {
          const error = parsed.response?.error ?? parsed.error ?? parsed;
          throw new Error(`ChatGPT plan error: ${error.code ?? ""} ${error.message ?? ""}`.trim());
        }
      }
    }
  } catch (error) {
    if ((error as Error).name === "AbortError") {
      if (isRequestCancelled(config.requestId)) throw requestCancelledError();
      throw llmRequestTimeoutError(timeoutSeconds);
    }
    throw error;
  } finally {
    if (timing) timing.httpMs = Date.now() - httpStart;
    clearTimeout(timeoutId);
    unlinkCancel();
  }
}
