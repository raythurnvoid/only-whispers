import type { ReasoningConfig } from "../../BaseReasoningService";
import type { DictationToneStyle } from "../../../config/toneStyle";

export interface ProviderContext {
  getSystemPrompt(
    agentName: string | null,
    toneStyle?: DictationToneStyle | null,
    withFieldContext?: boolean,
    skipInstructions?: boolean
  ): string;
}

export interface ProviderCallParams {
  text: string;
  model: string;
  agentName: string | null;
  validateCleanup: boolean;
  config: ReasoningConfig;
  ctx: ProviderContext;
}

export interface InferenceProvider {
  readonly id: string;
  /** True when this client can send `config.screenContext` as image content. */
  readonly supportsImages?: boolean;
  call(params: ProviderCallParams): Promise<string>;
}
