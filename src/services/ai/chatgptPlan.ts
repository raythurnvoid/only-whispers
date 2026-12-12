import type { ProviderCallParams } from "./inferenceProviders/types";
import { API_ENDPOINTS, buildApiUrl } from "../../config/constants";
import { wrapCleanupTranscript } from "../../config/prompts";
import { getSettings } from "../../stores/settingsStore";
import logger from "../../utils/logger";
import { chosenReasoningEffort } from "../../models/reasoningEffort";
import { abortOnCancel, isRequestCancelled, requestCancelledError } from "./requestCancellation";
import {
  getLlmRequestTimeoutSeconds,
  llmRequestTimeoutError,
} from "../../helpers/llmRequestTimeout.js";
import { redactProviderBody } from "../../helpers/providerHttpErrors.js";

const SOCKET_TIMEOUT_MS = 15000;
const T3_CODE_HINT =
  '\n\nPossible sound-alike for a product name: "tree code" or "tea three code" or "tea tree code" may mean "T3 Code", an app with conversation threads and AI providers. Use that spelling only when the sentence is referring to that app. Keep a clear mention of VS Code and literal uses of "tree code".';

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
 * Luna is the only cleanup model: on a failure the dictation pastes the raw
 * transcript and shows the cleanup-failed toast (audioManager.js).
 */
export async function callChatGPTPlan(params: ProviderCallParams, token: string): Promise<string> {
  const startTime = Date.now();
  try {
    const text = await streamPlanResponse(params, token);
    logger.logReasoning("CHATGPT_PLAN_SUCCESS", {
      model: params.model,
      processingTimeMs: Date.now() - startTime,
    });
    return text;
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

async function streamPlanResponse(
  { text, model, agentName, config, ctx }: ProviderCallParams,
  token: string
): Promise<string> {
  const userText = config.systemPrompt ? text : wrapCleanupTranscript(text);
  const settings = getSettings();
  const spellingHint =
    model === "gpt-6-luna" &&
    config.inferenceScope === "dictationCleanup" &&
    !config.requiresAgent &&
    !config.systemPrompt &&
    !settings.customPrompts.cleanup &&
    settings.t3CodeSpellingHint &&
    /\b(?:in (?:the )?|open |use )(?:tree code|tea three code|tea tree code)\b/i.test(text) &&
    /\b(?:provider|thread|worktree|conversation|luna)\b/i.test(text)
      ? T3_CODE_HINT
      : "";
  const checkPrivacy = () => {
    if (config.inferenceScope === "dictationCleanup" && getSettings().localCleanupOnly) {
      throw new Error("Luna cleanup is disabled.");
    }
  };
  checkPrivacy();
  const body = {
    ...cleanupPlanPrompt(
      model,
      config.systemPrompt || ctx.getSystemPrompt(agentName, config.toneStyle),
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
  // HTTP below is the fallback. The socket wait is capped so a hung socket
  // does not use up the whole timeout before HTTP starts.
  const socketStart = Date.now();
  const viaSocket = await window.electronAPI.chatgptSocketResponse?.(
    body,
    Math.min(timeoutSeconds * 1000, SOCKET_TIMEOUT_MS),
    spellingHint
  );
  const socketMs = Date.now() - socketStart;
  if (viaSocket?.success === false && viaSocket.error === "Luna cleanup disabled") {
    throw new Error(viaSocket.error);
  }
  if (isRequestCancelled(config.requestId)) throw requestCancelledError();
  if (viaSocket?.success && viaSocket.text.trim()) {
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
      { model, error: "error" in viaSocket ? viaSocket.error : "no text", socketMs },
      "reasoning"
    );
  }

  checkPrivacy();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
  const unlinkCancel = abortOnCancel(config.requestId, controller);
  try {
    const res = await fetch(buildApiUrl(API_ENDPOINTS.OPENAI_BASE, "/responses"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        ...body,
        instructions: body.instructions + spellingHint,
        stream: true,
      }),
      signal: controller.signal,
    });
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
      if (done) break;
      buffer += value;
      const events = buffer.split("\n\n");
      buffer = events.pop() ?? "";
      for (const event of events) {
        const data = event
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("");
        if (!data || data === "[DONE]") continue;
        const parsed = JSON.parse(data);
        if (parsed.type === "response.output_text.delta") output += parsed.delta;
        if (parsed.type === "response.failed" || parsed.type === "error") {
          const error = parsed.response?.error ?? parsed.error ?? parsed;
          throw new Error(`ChatGPT plan error: ${error.code ?? ""} ${error.message ?? ""}`.trim());
        }
      }
    }
    if (!output.trim()) throw new Error("ChatGPT plan returned no text");
    return output.trim();
  } catch (error) {
    if ((error as Error).name === "AbortError") {
      if (isRequestCancelled(config.requestId)) throw requestCancelledError();
      throw llmRequestTimeoutError(timeoutSeconds);
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
    unlinkCancel();
  }
}
