import { z } from "zod";

export const ASR_PROVIDERS = ["dashscope"] as const;
export type AsrProvider = (typeof ASR_PROVIDERS)[number];

export const DASHSCOPE_ASR_MODELS = ["fun-asr-realtime", "paraformer-realtime-v2"] as const;
export type AsrModel = (typeof DASHSCOPE_ASR_MODELS)[number];

export const DEFAULT_ASR_PROVIDER: AsrProvider = "dashscope";
export const DEFAULT_ASR_MODEL: AsrModel = "fun-asr-realtime";

export const asrProviderSchema = z.enum(ASR_PROVIDERS);
export const asrModelSchema = z.enum(DASHSCOPE_ASR_MODELS);

/** Administrator input for speech recognition settings; omitting apiKey keeps the saved one, null removes it. */
export const asrSettingsInput = z.object({
  enabled: z.boolean().default(false),
  provider: asrProviderSchema.default(DEFAULT_ASR_PROVIDER),
  model: asrModelSchema.default(DEFAULT_ASR_MODEL),
  apiKey: z.string().trim().min(1).max(512).nullable().optional(),
});
export type AsrSettingsInput = z.infer<typeof asrSettingsInput>;

/** Connectivity check input; omitting apiKey tests the stored encrypted key. */
export const asrTestInput = z.object({
  provider: asrProviderSchema.optional(),
  model: asrModelSchema.optional(),
  apiKey: z.string().trim().min(1).max(512).optional(),
});
export type AsrTestInput = z.infer<typeof asrTestInput>;

/** Settings returned to administrators: never contains the API key. */
export interface AsrSettings {
  enabled: boolean;
  provider: AsrProvider;
  model: AsrModel;
  hasKey: boolean;
}

/** Public status returned to signed-in users: enabled is true only when turned on and a key is configured. */
export interface AsrStatus {
  enabled: boolean;
  provider: AsrProvider;
  model: AsrModel;
}

export interface AsrTestResult {
  ok: true;
  latencyMs: number;
  model: AsrModel;
}

export type AsrServerMessage =
  | { type: "ready" }
  | { type: "partial"; text: string }
  | { type: "final"; text: string }
  | { type: "finished" }
  | { type: "error"; code: string; message: string };

export type AsrClientMessage = { type: "stop" };
