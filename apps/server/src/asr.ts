import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import WebSocket from "ws";
import {
  asrModelSchema,
  asrProviderSchema,
  asrSettingsInput,
  DEFAULT_ASR_MODEL,
  DEFAULT_ASR_PROVIDER,
  t,
  type AsrModel,
  type AsrProvider,
  type AsrSettings,
  type AsrSettingsInput,
  type AsrStatus,
  type AsrTestInput,
  type AsrTestResult,
} from "@nootion/shared";
import type { Db } from "./db/index.js";
import { instanceSettings } from "./db/schema.js";
import { HttpError } from "./http.js";
import { decryptSecret, encryptSecret, secretKey } from "./secrets.js";

const ROW = "asr";
export const DASHSCOPE_ASR_ENDPOINT = "wss://dashscope.aliyuncs.com/api-ws/v1/inference/";

const CONNECT_TIMEOUT_MS = 10_000;
const TEST_TIMEOUT_MS = 8_000;
const IDLE_TIMEOUT_MS = 60_000;
const NO_SPEECH_TIMEOUT_MS = 30_000;
const FINISH_TIMEOUT_MS = 5_000;
const MAX_SESSION_MS = 2 * 60_000;
const MAX_BUFFERED_CHUNKS = 64;
const MAX_BUFFERED_BYTES = 512 * 1024;

interface StoredAsrConfig {
  enabled: boolean;
  provider: AsrProvider;
  model: AsrModel;
  encryptedKey: string | null;
}

export interface AsrSessionCallbacks {
  onReady: () => void;
  onPartial: (text: string) => void;
  onFinal: (text: string) => void;
  onFinished: () => void;
  onError: (code: string, message: string) => void;
}

export interface AsrSession {
  sendAudio: (chunk: Buffer) => void;
  stop: () => void;
  close: () => void;
}

function buildRunTask(taskId: string, model: AsrModel) {
  return JSON.stringify({
    header: {
      action: "run-task",
      task_id: taskId,
      streaming: "duplex",
    },
    payload: {
      task_group: "audio",
      task: "asr",
      function: "recognition",
      model,
      parameters: {
        format: "pcm",
        sample_rate: 16000,
      },
      input: {},
    },
  });
}

function buildFinishTask(taskId: string) {
  return JSON.stringify({
    header: {
      action: "finish-task",
      task_id: taskId,
      streaming: "duplex",
    },
    payload: {
      input: {},
    },
  });
}

interface DashScopeMessage {
  header?: {
    event?: string;
    error_code?: string;
    error_message?: string;
  };
  payload?: {
    output?: {
      sentence?: {
        sentence_id?: number;
        begin_time?: number;
        text?: string;
        sentence_end?: boolean;
      };
    };
  };
}

function parseDashScopeMessage(raw: WebSocket.RawData): DashScopeMessage | null {
  try {
    return JSON.parse(raw.toString()) as DashScopeMessage;
  } catch {
    return null;
  }
}

export function createAsr(opts: {
  db: Db;
  appSecret: string;
  /** Override upstream WebSocket endpoint (used in tests). */
  endpoint?: string;
  log?: { warn: (o: unknown, msg: string) => void };
}) {
  const { db, log } = opts;
  const key = secretKey(opts.appSecret, "nootion-asr");
  const endpoint = opts.endpoint ?? DASHSCOPE_ASR_ENDPOINT;

  function readStored(): StoredAsrConfig {
    const row = db.select().from(instanceSettings).where(eq(instanceSettings.id, ROW)).get();
    const raw = (row?.config ?? {}) as Record<string, unknown>;
    const provider = asrProviderSchema.safeParse(raw.provider);
    const model = asrModelSchema.safeParse(raw.model);
    return {
      enabled: raw.enabled === true,
      provider: provider.success ? provider.data : DEFAULT_ASR_PROVIDER,
      model: model.success ? model.data : DEFAULT_ASR_MODEL,
      encryptedKey: typeof raw.encryptedKey === "string" && raw.encryptedKey.length > 0 ? raw.encryptedKey : null,
    };
  }

  function decryptApiKey(stored = readStored()): string | null {
    return stored.encryptedKey ? decryptSecret(key, stored.encryptedKey) : null;
  }

  function get(): AsrSettings {
    const stored = readStored();
    return {
      enabled: stored.enabled,
      provider: stored.provider,
      model: stored.model,
      hasKey: Boolean(stored.encryptedKey),
    };
  }

  function status(): AsrStatus {
    const stored = readStored();
    return {
      enabled: stored.enabled && Boolean(decryptApiKey(stored)),
      provider: stored.provider,
      model: stored.model,
    };
  }

  function save(input: AsrSettingsInput): AsrSettings {
    const parsed = asrSettingsInput.parse(input);
    const old = readStored();
    const encryptedKey =
      parsed.apiKey === undefined ? old.encryptedKey : parsed.apiKey === null ? null : encryptSecret(key, parsed.apiKey);
    const next: StoredAsrConfig = {
      enabled: parsed.enabled,
      provider: parsed.provider,
      model: parsed.model,
      encryptedKey,
    };
    db.insert(instanceSettings)
      .values({ id: ROW, config: next, updatedAt: new Date() })
      .onConflictDoUpdate({ target: instanceSettings.id, set: { config: next, updatedAt: new Date() } })
      .run();
    return get();
  }

  async function test(input: AsrTestInput = {}): Promise<AsrTestResult> {
    const stored = readStored();
    const apiKey = input.apiKey ?? decryptApiKey(stored);
    const model = input.model ?? stored.model;
    if (!apiKey) {
      throw new HttpError(400, "asr_key_missing", t("asr.error.notConfigured"));
    }

    const startedAt = Date.now();
    const taskId = randomUUID().replace(/-/g, "");

    return new Promise<AsrTestResult>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(endpoint, {
        headers: { Authorization: `Bearer ${apiKey}` },
        handshakeTimeout: TEST_TIMEOUT_MS,
      });

      const timer = setTimeout(() => {
        finish(new HttpError(502, "asr_timeout", t("asr.error.timeout")));
      }, TEST_TIMEOUT_MS);

      const finish = (err?: HttpError, result?: AsrTestResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          if (ws.readyState === WebSocket.OPEN) ws.close(1000);
          else ws.terminate();
        } catch {
          // Ignore close errors.
        }
        if (err) reject(err);
        else resolve(result!);
      };

      ws.on("open", () => {
        ws.send(buildRunTask(taskId, model));
      });

      ws.on("message", (raw) => {
        const msg = parseDashScopeMessage(raw);
        const event = msg?.header?.event;
        if (event === "task-started") {
          try {
            ws.send(buildFinishTask(taskId));
          } catch {
            // Ignore.
          }
          finish(undefined, { ok: true, latencyMs: Date.now() - startedAt, model });
        } else if (event === "task-failed") {
          const detail = msg?.header?.error_message || msg?.header?.error_code || t("asr.error.upstreamFailed");
          finish(new HttpError(502, "asr_test_failed", detail));
        }
      });

      ws.on("unexpected-response", (_req, res) => {
        const statusCode = res.statusCode ?? 502;
        const message = statusCode === 401 || statusCode === 403 ? t("asr.error.invalidKey") : t("asr.error.upstreamHttp", { status: statusCode });
        finish(new HttpError(502, "asr_test_failed", message));
      });

      ws.on("error", (err) => {
        finish(new HttpError(502, "asr_test_failed", err.message || t("asr.error.upstreamFailed")));
      });

      ws.on("close", () => {
        if (!settled) {
          finish(new HttpError(502, "asr_test_failed", t("asr.error.closedEarly")));
        }
      });
    });
  }

  function openSession(callbacks: AsrSessionCallbacks): AsrSession | null {
    const stored = readStored();
    const apiKey = decryptApiKey(stored);
    if (!stored.enabled || !apiKey) {
      callbacks.onError("asr_not_configured", t("asr.error.notConfigured"));
      return null;
    }

    const taskId = randomUUID().replace(/-/g, "");
    const ws = new WebSocket(endpoint, {
      headers: { Authorization: `Bearer ${apiKey}` },
      handshakeTimeout: CONNECT_TIMEOUT_MS,
    });

    let started = false;
    let stopping = false;
    let closed = false;
    let lastPartialText = "";
    let lastFinalKey = "";
    const pendingChunks: Buffer[] = [];
    let pendingBytes = 0;

    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let noSpeechTimer: ReturnType<typeof setTimeout> | null = null;
    let finishTimer: ReturnType<typeof setTimeout> | null = null;
    let maxTimer: ReturnType<typeof setTimeout> | null = null;

    const clearTimers = () => {
      if (connectTimer) clearTimeout(connectTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (noSpeechTimer) clearTimeout(noSpeechTimer);
      if (finishTimer) clearTimeout(finishTimer);
      if (maxTimer) clearTimeout(maxTimer);
      connectTimer = idleTimer = noSpeechTimer = finishTimer = maxTimer = null;
    };

    const resetNoSpeech = () => {
      if (noSpeechTimer) clearTimeout(noSpeechTimer);
      noSpeechTimer = setTimeout(() => {
        if (!stopping) {
          stopping = true;
          sendFinish();
        }
      }, NO_SPEECH_TIMEOUT_MS);
    };

    const fail = (code: string, message: string) => {
      if (closed) return;
      closed = true;
      clearTimers();
      try {
        ws.terminate();
      } catch {
        // Ignore.
      }
      callbacks.onError(code, message);
    };

    const complete = () => {
      if (closed) return;
      closed = true;
      clearTimers();
      try {
        if (ws.readyState === WebSocket.OPEN) ws.close(1000);
        else ws.terminate();
      } catch {
        // Ignore.
      }
      callbacks.onFinished();
    };

    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (!closed) stop();
      }, IDLE_TIMEOUT_MS);
    };

    const sendFinish = () => {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(buildFinishTask(taskId));
        } catch {
          // Ignore.
        }
      }
      if (!finishTimer) {
        finishTimer = setTimeout(() => complete(), FINISH_TIMEOUT_MS);
      }
    };

    const stop = () => {
      if (closed || stopping) return;
      stopping = true;
      if (started) sendFinish();
    };

    connectTimer = setTimeout(() => {
      fail("asr_timeout", t("asr.error.timeout"));
    }, CONNECT_TIMEOUT_MS);

    maxTimer = setTimeout(() => {
      if (!closed) stop();
    }, MAX_SESSION_MS);

    ws.on("open", () => {
      if (closed) return;
      ws.send(buildRunTask(taskId, stored.model));
    });

    ws.on("message", (raw) => {
      if (closed) return;
      const msg = parseDashScopeMessage(raw);
      const event = msg?.header?.event;
      if (event === "task-started") {
        started = true;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        resetIdle();
        resetNoSpeech();
        for (const chunk of pendingChunks) {
          if (ws.readyState === WebSocket.OPEN) ws.send(chunk);
        }
        pendingChunks.length = 0;
        pendingBytes = 0;
        callbacks.onReady();
        if (stopping) sendFinish();
      } else if (event === "result-generated") {
        const sentence = msg?.payload?.output?.sentence;
        if (typeof sentence?.text === "string" && sentence.text.length > 0) {
          resetNoSpeech();
          const sentenceKey =
            typeof sentence.sentence_id === "number"
              ? `id:${sentence.sentence_id}`
              : typeof sentence.begin_time === "number"
                ? `t:${sentence.begin_time}`
                : `txt:${sentence.text}`;
          if (sentence.sentence_end === true) {
            if (sentenceKey !== lastFinalKey) {
              lastFinalKey = sentenceKey;
              lastPartialText = "";
              callbacks.onFinal(sentence.text);
            }
          } else if (sentence.text !== lastPartialText) {
            lastPartialText = sentence.text;
            callbacks.onPartial(sentence.text);
          }
        }
      } else if (event === "task-finished") {
        complete();
      } else if (event === "task-failed") {
        const code = msg?.header?.error_code || "asr_failed";
        const message = msg?.header?.error_message || t("asr.error.upstreamFailed");
        fail(code, message);
      }
    });

    ws.on("unexpected-response", (_req, res) => {
      const statusCode = res.statusCode ?? 502;
      const message = statusCode === 401 || statusCode === 403 ? t("asr.error.invalidKey") : t("asr.error.upstreamHttp", { status: statusCode });
      fail("asr_auth_error", message);
    });

    ws.on("error", (err) => {
      log?.warn({ err }, "DashScope ASR upstream error");
      fail("asr_upstream_error", err.message || t("asr.error.upstreamFailed"));
    });

    ws.on("close", () => {
      if (closed) return;
      if (stopping) complete();
      else fail("asr_closed", t("asr.error.closedEarly"));
    });

    return {
      sendAudio(chunk: Buffer) {
        if (closed || stopping || chunk.length === 0) return;
        resetIdle();
        resetNoSpeech();
        if (started) {
          if (ws.readyState === WebSocket.OPEN) ws.send(chunk);
          return;
        }
        if (pendingChunks.length < MAX_BUFFERED_CHUNKS && pendingBytes + chunk.length <= MAX_BUFFERED_BYTES) {
          pendingChunks.push(chunk);
          pendingBytes += chunk.length;
        }
      },
      stop,
      close() {
        if (closed) return;
        closed = true;
        clearTimers();
        pendingChunks.length = 0;
        pendingBytes = 0;
        try {
          if (ws.readyState === WebSocket.OPEN) ws.close(1000);
          else ws.terminate();
        } catch {
          // Ignore.
        }
      },
    };
  }

  return { get, status, save, test, openSession };
}

export type AsrService = ReturnType<typeof createAsr>;
