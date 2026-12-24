import { getCleanupSystemPrompt } from "../config/prompts";
import { getSettings } from "../stores/settingsStore";
import { resolveCleanupLanguage } from "../utils/chineseScript";
import { getDictionaryHintWords } from "../utils/snippets";
import type { InferenceScope } from "../config/inferenceScopes";
import type { DictationToneStyle } from "../config/toneStyle";
import type { FieldContext, ScreenContextImage } from "../types/electron";

export interface ReasoningConfig {
  maxTokens?: number;
  temperature?: number;
  systemPrompt?: string;
  provider?: string;
  disableThinking?: boolean;
  reasoningEffort?: string;
  /** Screenshot attached to voice-agent requests when screen context is on. */
  screenContext?: ScreenContextImage;
  /** Dictation cleanup only: the Tone & Style tone for the app being dictated into. */
  toneStyle?: DictationToneStyle | null;
  /** Dictation cleanup only: the text around the cursor, frozen per dictation. */
  fieldContext?: FieldContext | null;
  /** Local cleanup only: false cleans the text, true applies the saved instructions to it. */
  applyInstructions?: boolean;
  /** Local cleanup only: do not wait long for a slow answer, since Luna can take over. */
  giveUpEarly?: boolean;
  cleanupStartedAt?: number;
  wasCancelled?: () => boolean;
  // Filled by the provider for this request only. Never sent to a model.
  cleanupTiming?: {
    recordingId?: string;
    qwenState?: "warm" | "unavailable" | "unknown";
    qwenPosition?: "mid_sentence" | "new_sentence";
    qwenFieldSent?: boolean;
    early?: "none" | "hit" | "miss" | "failed";
    prefilled?: boolean;
    lunaSentEpochMs?: number;
    lunaRequestMs?: number;
    lunaFirstEventMs?: number;
    lunaFirstTokenMs?: number;
    lunaLastTokenMs?: number;
    httpFallback?: boolean;
    httpHeadersMs?: number;
    httpFirstTokenMs?: number;
    httpMs?: number;
  };
  /** Dictation cleanup only: what Luna read ahead (counts, no text), for the timing log. */
  readAhead?: {
    liveDecodes: number;
    rollingPrefills: number;
    releasePrefillWords: number;
    drafts?: number;
    firstDraftMs?: number;
    draftAgeMs?: number;
    releasedAt?: number;
    draftSkip?: string;
    /** "ok", "late", "not_editable", "terminal", "other_language", … ("off": not read). */
    fieldContext?: string;
  } | null;
  /** Suffix-free prompt used when a screenshot-carrying request is retried text-only. */
  textOnlySystemPrompt?: string;
  language?: string;
  requireCompleteOutput?: boolean;
  /** Tags the request so `cancelRequest` (ai/requestCancellation) can abort it. */
  requestId?: string;
  /** A phone dictation. It can run next to a normal one, so it never uses the sockets of that one. */
  background?: boolean;
  requiresAgent?: boolean;
  inferenceScope?: InferenceScope;
}

export abstract class BaseReasoningService {
  protected isProcessing = false;

  protected getCustomDictionary(): string[] {
    return getDictionaryHintWords(getSettings());
  }

  // Auto must remain auto here: zh-CN/zh-TW instructions make cleanup write its
  // entire response in Chinese before the transcription language is known. The
  // final deterministic script pass handles likely-Chinese output instead. See #975.
  protected getPreferredLanguage(): string {
    return resolveCleanupLanguage(getSettings().preferredLanguage);
  }

  protected getSystemPrompt(
    agentName: string | null,
    toneStyle?: DictationToneStyle | null,
    withFieldContext = false,
    skipInstructions = false
  ): string {
    // Always the English prompt: dictation is English only, and the UI
    // language can follow the OS language, which would pick a translated prompt.
    return getCleanupSystemPrompt(
      agentName,
      this.getCustomDictionary(),
      this.getPreferredLanguage(),
      "en",
      toneStyle,
      withFieldContext,
      skipInstructions
    );
  }

  abstract isAvailable(): Promise<boolean>;

  abstract processText(
    text: string,
    modelId: string,
    agentName?: string | null,
    config?: ReasoningConfig
  ): Promise<string>;
}
