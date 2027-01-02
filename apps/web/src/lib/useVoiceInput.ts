import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import rnnoiseWorkletUrl from "@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url";
import rnnoiseWasmUrl from "@sapphi-red/web-noise-suppressor/rnnoise.wasm?url";
import rnnoiseSimdWasmUrl from "@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url";
import { t, type AsrServerMessage, type AsrStatus } from "@nootion/shared";
import { api } from "./api";

const RNNOISE_SAMPLE_RATE = 48000;
let rnnoiseBinaryPromise: Promise<ArrayBuffer> | null = null;

/**
 * Connects a 120Hz high-pass filter + local RNNoise neural denoiser (48kHz AudioWorklet)
 * with graceful fallback to high-pass only if WASM/Worklet is unavailable.
 */
async function attachLocalDenoiser(
  ctx: AudioContext,
  source: MediaStreamAudioSourceNode,
): Promise<{ output: AudioNode; destroy: () => void }> {
  const highpass = ctx.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.value = 120;
  highpass.Q.value = 0.707;
  source.connect(highpass);

  let rnnoiseNode: (AudioWorkletNode & { destroy?: () => void }) | null = null;
  if (typeof AudioWorkletNode !== "undefined" && ctx.audioWorklet && Math.abs(ctx.sampleRate - RNNOISE_SAMPLE_RATE) < 100) {
    try {
      const { loadRnnoise, RnnoiseWorkletNode } = await import("@sapphi-red/web-noise-suppressor");
      if (!rnnoiseBinaryPromise) {
        rnnoiseBinaryPromise = loadRnnoise({ url: rnnoiseWasmUrl, simdUrl: rnnoiseSimdWasmUrl }).catch((err) => {
          rnnoiseBinaryPromise = null;
          throw err;
        });
      }
      const wasmBinary = await rnnoiseBinaryPromise;
      await ctx.audioWorklet.addModule(rnnoiseWorkletUrl);
      rnnoiseNode = new RnnoiseWorkletNode(ctx, { maxChannels: 1, wasmBinary });
      highpass.connect(rnnoiseNode);
    } catch {
      rnnoiseNode = null;
    }
  }

  return {
    output: rnnoiseNode ?? highpass,
    destroy: () => {
      try {
        rnnoiseNode?.disconnect();
        rnnoiseNode?.destroy?.();
      } catch {
        // Ignore.
      }
      try {
        highpass.disconnect();
      } catch {
        // Ignore.
      }
    },
  };
}

export const ASR_STATUS_KEY = ["asr", "status"] as const;
const TARGET_SAMPLE_RATE = 16000;
/** 40 ms of 16 kHz mono PCM16 (640 samples = 1280 bytes): snappy latency without excessive WS frame overhead. */
export const PCM_CHUNK_SAMPLES = 640;
/** Keep recording briefly after user taps Stop so trailing words in the audio pipeline are not clipped. */
const STOP_TAIL_MS = 250;
const STOP_TIMEOUT_MS = 3000;

export interface VoiceMergeAnchor {
  start: number;
  len: number;
  lastRaw: string;
  detached: boolean;
}

/**
 * Merges an incoming streaming ASR partial/final sentence into an editable text input.
 * If the user manually edited or deleted text inside the active partial, switches to
 * delta-only append mode so deleted words are never written back.
 */
export function mergeVoiceText(
  prev: string,
  anchor: VoiceMergeAnchor | null,
  incoming: string,
  isFinal: boolean,
  selection: { start: number; end: number },
): { next: string; caret: number; anchor: VoiceMergeAnchor } {
  const safeSelStart = Math.max(0, Math.min(selection.start, prev.length));
  const safeSelEnd = Math.max(safeSelStart, Math.min(selection.end, prev.length));

  if (!anchor) {
    const next = `${prev.slice(0, safeSelStart)}${incoming}${prev.slice(safeSelEnd)}`;
    const caret = safeSelStart + incoming.length;
    return {
      next,
      caret,
      anchor: isFinal
        ? { start: caret, len: 0, lastRaw: "", detached: false }
        : { start: safeSelStart, len: incoming.length, lastRaw: incoming, detached: false },
    };
  }

  const currentSlice = prev.slice(anchor.start, anchor.start + anchor.len);
  const userEdited = anchor.detached || (anchor.lastRaw.length > 0 && currentSlice !== anchor.lastRaw);

  if (!userEdited) {
    const start = Math.max(0, Math.min(anchor.start, prev.length));
    const end = Math.max(start, Math.min(anchor.start + anchor.len, prev.length));
    const next = `${prev.slice(0, start)}${incoming}${prev.slice(end)}`;
    const caret = start + incoming.length;
    return {
      next,
      caret,
      anchor: isFinal
        ? { start: caret, len: 0, lastRaw: "", detached: false }
        : { start, len: incoming.length, lastRaw: incoming, detached: false },
    };
  }

  let lcp = 0;
  const maxLcp = Math.min(anchor.lastRaw.length, incoming.length);
  while (lcp < maxLcp && anchor.lastRaw[lcp] === incoming[lcp]) lcp++;
  const delta = incoming.slice(lcp);

  const next = delta.length > 0 ? `${prev.slice(0, safeSelStart)}${delta}${prev.slice(safeSelEnd)}` : prev;
  const caret = delta.length > 0 ? safeSelStart + delta.length : safeSelStart;
  return {
    next,
    caret,
    anchor: isFinal
      ? { start: caret, len: 0, lastRaw: "", detached: false }
      : { start: caret, len: 0, lastRaw: incoming, detached: true },
  };
}

/** Reads whether server-side speech recognition is enabled for signed-in users. */
export function useAsrStatus() {
  const query = useQuery({
    queryKey: ASR_STATUS_KEY,
    queryFn: async () => (await api<{ status: AsrStatus }>("/asr/status")).status,
    staleTime: 60_000,
    retry: false,
  });
  return {
    enabled: query.data?.enabled === true,
    status: query.data ?? null,
    isLoading: query.isLoading,
  };
}

/** Downsamples mono Float32 [-1, 1] audio to 16 kHz signed 16-bit little-endian PCM. */
export function downsampleToPcm16(samples: Float32Array, inputRate: number, targetRate = TARGET_SAMPLE_RATE): ArrayBuffer {
  if (samples.length === 0) return new ArrayBuffer(0);
  const ratio = inputRate / targetRate;
  const outLength = ratio <= 1 ? samples.length : Math.floor(samples.length / ratio);
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    let sample: number;
    if (ratio <= 1) {
      sample = samples[i]!;
    } else {
      const srcIndex = i * ratio;
      const idx0 = Math.floor(srcIndex);
      const idx1 = Math.min(idx0 + 1, samples.length - 1);
      const frac = srcIndex - idx0;
      sample = samples[idx0]! * (1 - frac) + samples[idx1]! * frac;
    }
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }
  return out.buffer;
}

const WORKLET_CODE = `
class PcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) {
      this.port.postMessage(channel.slice(0));
    }
    return true;
  }
}
registerProcessor("nootion-pcm-capture", PcmCaptureProcessor);
`;

export type VoiceInputState = "idle" | "connecting" | "recording" | "stopping";

export interface UseVoiceInputOptions {
  onStart?: () => void;
  onPartial?: (text: string) => void;
  onFinal: (text: string) => void;
  onEnd?: () => void;
  onError?: (message: string) => void;
}

function asrWsUrl(): string {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/asr/ws`;
}

export function useVoiceInput(opts: UseVoiceInputOptions) {
  const [state, setState] = useState<VoiceInputState>("idle");
  const [partialText, setPartialText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<AudioNode | null>(null);
  const denoiserDestroyRef = useRef<(() => void) | null>(null);
  const stopTimerRef = useRef<number | null>(null);
  const stopTailTimerRef = useRef<number | null>(null);
  const pcmQueueRef = useRef<Int16Array[]>([]);
  const pcmQueuedSamplesRef = useRef(0);
  const discardedCurrentSentenceRef = useRef(false);
  const stateRef = useRef<VoiceInputState>("idle");
  stateRef.current = state;

  const discardPartial = useCallback(() => {
    discardedCurrentSentenceRef.current = true;
    setPartialText("");
  }, []);

  const flushPcmBuffer = useCallback((force = false) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      pcmQueueRef.current = [];
      pcmQueuedSamplesRef.current = 0;
      return;
    }
    const minSamples = force ? 1 : PCM_CHUNK_SAMPLES;
    if (pcmQueuedSamplesRef.current < minSamples) return;

    const merged = new Int16Array(pcmQueuedSamplesRef.current);
    let offset = 0;
    for (const part of pcmQueueRef.current) {
      merged.set(part, offset);
      offset += part.length;
    }
    pcmQueueRef.current = [];
    pcmQueuedSamplesRef.current = 0;

    let pos = 0;
    while (pos + PCM_CHUNK_SAMPLES <= merged.length) {
      const slice = merged.subarray(pos, pos + PCM_CHUNK_SAMPLES);
      ws.send(new Int16Array(slice).buffer);
      pos += PCM_CHUNK_SAMPLES;
    }
    if (pos < merged.length) {
      const tail = merged.slice(pos);
      if (force) {
        ws.send(new Int16Array(tail).buffer);
      } else {
        pcmQueueRef.current.push(tail);
        pcmQueuedSamplesRef.current = tail.length;
      }
    }
  }, []);

  const stopAudio = useCallback(() => {
    try {
      processorRef.current?.disconnect();
    } catch {
      // Ignore.
    }
    processorRef.current = null;
    denoiserDestroyRef.current?.();
    denoiserDestroyRef.current = null;
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
  }, []);

  const cleanup = useCallback(
    (notifyEnd = true) => {
      if (stopTailTimerRef.current !== null) {
        window.clearTimeout(stopTailTimerRef.current);
        stopTailTimerRef.current = null;
      }
      if (stopTimerRef.current !== null) {
        window.clearTimeout(stopTimerRef.current);
        stopTimerRef.current = null;
      }
      stopAudio();
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        try {
          ws.close(1000);
        } catch {
          // Ignore.
        }
      }
      const wasActive = stateRef.current !== "idle";
      discardedCurrentSentenceRef.current = false;
      setPartialText("");
      setState("idle");
      if (notifyEnd && wasActive) optsRef.current.onEnd?.();
    },
    [stopAudio],
  );

  const reportError = useCallback(
    (message: string) => {
      setError(message);
      optsRef.current.onError?.(message);
      cleanup(true);
    },
    [cleanup],
  );

  const start = useCallback(async () => {
    if (stateRef.current !== "idle") return;
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      reportError(t("asr.error.micUnsupported"));
      return;
    }

    setState("connecting");
    optsRef.current.onStart?.();

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch {
      reportError(t("asr.error.micDenied"));
      return;
    }
    streamRef.current = stream;

    const ws = new WebSocket(asrWsUrl());
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    pcmQueueRef.current = [];
    pcmQueuedSamplesRef.current = 0;

    const sendFloatChunk = (samples: Float32Array, sampleRate: number) => {
      if (wsRef.current?.readyState !== WebSocket.OPEN) return;
      const pcmBuf = downsampleToPcm16(samples, sampleRate, TARGET_SAMPLE_RATE);
      if (pcmBuf.byteLength === 0) return;
      const pcm = new Int16Array(pcmBuf);
      pcmQueueRef.current.push(pcm);
      pcmQueuedSamplesRef.current += pcm.length;
      if (pcmQueuedSamplesRef.current >= PCM_CHUNK_SAMPLES) {
        flushPcmBuffer(false);
      }
    };

    const setupAudio = async () => {
      const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx({ sampleRate: RNNOISE_SAMPLE_RATE });
      audioCtxRef.current = ctx;
      if (ctx.state === "suspended") await ctx.resume();
      const source = ctx.createMediaStreamSource(stream);
      const denoiser = await attachLocalDenoiser(ctx, source);
      denoiserDestroyRef.current = denoiser.destroy;
      const silentGain = ctx.createGain();
      silentGain.gain.value = 0;
      silentGain.connect(ctx.destination);

      let workletNode: AudioWorkletNode | null = null;
      if (typeof AudioWorkletNode !== "undefined" && ctx.audioWorklet) {
        const blobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: "application/javascript" }));
        try {
          await ctx.audioWorklet.addModule(blobUrl);
          workletNode = new AudioWorkletNode(ctx, "nootion-pcm-capture");
          workletNode.port.onmessage = (ev: MessageEvent<Float32Array>) => {
            if (ev.data instanceof Float32Array) sendFloatChunk(ev.data, ctx.sampleRate);
          };
          denoiser.output.connect(workletNode);
          workletNode.connect(silentGain);
          processorRef.current = workletNode;
        } catch {
          workletNode = null;
        } finally {
          URL.revokeObjectURL(blobUrl);
        }
      }

      if (!workletNode) {
        const scriptNode = ctx.createScriptProcessor(2048, 1, 1);
        scriptNode.onaudioprocess = (ev) => {
          sendFloatChunk(ev.inputBuffer.getChannelData(0), ctx.sampleRate);
        };
        denoiser.output.connect(scriptNode);
        scriptNode.connect(silentGain);
        processorRef.current = scriptNode;
      }
    };

    ws.onopen = () => {
      void setupAudio().catch(() => {
        reportError(t("asr.error.audioInitFailed"));
      });
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      let msg: AsrServerMessage;
      try {
        msg = JSON.parse(ev.data) as AsrServerMessage;
      } catch {
        return;
      }
      if (msg.type === "ready") {
        if (stateRef.current === "connecting") setState("recording");
      } else if (msg.type === "partial") {
        if (!discardedCurrentSentenceRef.current) {
          setPartialText(msg.text);
          optsRef.current.onPartial?.(msg.text);
        }
      } else if (msg.type === "final") {
        const discarded = discardedCurrentSentenceRef.current;
        discardedCurrentSentenceRef.current = false;
        setPartialText("");
        if (!discarded) optsRef.current.onFinal(msg.text);
      } else if (msg.type === "finished") {
        cleanup(true);
      } else if (msg.type === "error") {
        reportError(msg.message || t("asr.error.upstreamFailed"));
      }
    };

    ws.onerror = () => {
      if (stateRef.current !== "idle") reportError(t("asr.error.connectionFailed"));
    };

    ws.onclose = (ev) => {
      if (stateRef.current === "idle") return;
      if (stateRef.current === "stopping" || ev.code === 1000) {
        cleanup(true);
      } else {
        reportError(ev.reason || t("asr.error.connectionFailed"));
      }
    };
  }, [cleanup, flushPcmBuffer, reportError]);

  const stop = useCallback(() => {
    if (stateRef.current === "idle" || stateRef.current === "stopping") return;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      stopAudio();
      cleanup(true);
      return;
    }
    setState("stopping");
    stopTailTimerRef.current = window.setTimeout(() => {
      stopTailTimerRef.current = null;
      flushPcmBuffer(true);
      stopAudio();
      const curWs = wsRef.current;
      if (!curWs || curWs.readyState !== WebSocket.OPEN) {
        cleanup(true);
        return;
      }
      try {
        curWs.send(JSON.stringify({ type: "stop" }));
      } catch {
        cleanup(true);
        return;
      }
      stopTimerRef.current = window.setTimeout(() => cleanup(true), STOP_TIMEOUT_MS);
    }, STOP_TAIL_MS);
  }, [cleanup, flushPcmBuffer, stopAudio]);

  const toggle = useCallback(() => {
    if (stateRef.current === "idle") void start();
    else stop();
  }, [start, stop]);

  useEffect(() => () => cleanup(false), [cleanup]);

  return {
    state,
    active: state !== "idle",
    partialText,
    discardPartial,
    error,
    clearError: useCallback(() => setError(null), []),
    start,
    stop,
    toggle,
  };
}

export interface VoiceHotkey {
  code: string;
  alt?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

const VOICE_HOTKEY_STORAGE_KEY = "nootion:voice-hotkey";
export const DEFAULT_VOICE_HOTKEY: VoiceHotkey = { code: "Space", alt: true };

const MODIFIER_CODES = new Set([
  "AltLeft",
  "AltRight",
  "ControlLeft",
  "ControlRight",
  "MetaLeft",
  "MetaRight",
  "ShiftLeft",
  "ShiftRight",
]);

export function getVoiceHotkey(): VoiceHotkey | null {
  if (typeof window === "undefined") return DEFAULT_VOICE_HOTKEY;
  try {
    const raw = window.localStorage.getItem(VOICE_HOTKEY_STORAGE_KEY);
    if (raw === null) return DEFAULT_VOICE_HOTKEY;
    if (raw === "off" || raw === "") return null;
    const parsed = JSON.parse(raw) as Partial<VoiceHotkey>;
    if (typeof parsed?.code === "string" && parsed.code.length > 0) {
      return {
        code: parsed.code,
        alt: Boolean(parsed.alt),
        ctrl: Boolean(parsed.ctrl),
        meta: Boolean(parsed.meta),
        shift: Boolean(parsed.shift),
      };
    }
  } catch {
    // Fall back to default.
  }
  return DEFAULT_VOICE_HOTKEY;
}

export function setVoiceHotkey(hotkey: VoiceHotkey | null): void {
  if (typeof window === "undefined") return;
  try {
    if (hotkey === null) window.localStorage.setItem(VOICE_HOTKEY_STORAGE_KEY, "off");
    else window.localStorage.setItem(VOICE_HOTKEY_STORAGE_KEY, JSON.stringify(hotkey));
  } catch {
    // Ignore storage errors.
  }
}

export function hotkeyFromKeyboardEvent(e: KeyboardEvent): VoiceHotkey | null {
  if (MODIFIER_CODES.has(e.code)) return null;
  // Require either a modifier or a function key (F1-F24) so normal typing is never hijacked.
  const isFnKey = /^F([1-9]|1\d|2[0-4])$/.test(e.code);
  if (!isFnKey && !e.altKey && !e.ctrlKey && !e.metaKey) return null;
  return {
    code: e.code,
    alt: e.altKey,
    ctrl: e.ctrlKey,
    meta: e.metaKey,
    shift: e.shiftKey,
  };
}

export function formatVoiceHotkey(hotkey: VoiceHotkey | null): string {
  if (!hotkey) return "—";
  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const parts: string[] = [];
  if (hotkey.ctrl) parts.push(isMac ? "⌃" : "Ctrl");
  if (hotkey.alt) parts.push(isMac ? "⌥" : "Alt");
  if (hotkey.shift) parts.push(isMac ? "⇧" : "Shift");
  if (hotkey.meta) parts.push(isMac ? "⌘" : "Win");
  const keyLabel = hotkey.code.startsWith("Key")
    ? hotkey.code.slice(3)
    : hotkey.code.startsWith("Digit")
      ? hotkey.code.slice(5)
      : hotkey.code === "Space"
        ? "Space"
        : hotkey.code;
  parts.push(keyLabel);
  return isMac ? parts.join(" ") : parts.join("+");
}

function matchesVoiceHotkey(e: KeyboardEvent, hk: VoiceHotkey): boolean {
  return (
    e.code === hk.code &&
    Boolean(e.altKey) === Boolean(hk.alt) &&
    Boolean(e.ctrlKey) === Boolean(hk.ctrl) &&
    Boolean(e.metaKey) === Boolean(hk.meta) &&
    Boolean(e.shiftKey) === Boolean(hk.shift)
  );
}

function isHotkeyRelease(e: KeyboardEvent, hk: VoiceHotkey): boolean {
  if (e.code === hk.code) return true;
  if (hk.alt && (e.key === "Alt" || e.code === "AltLeft" || e.code === "AltRight")) return true;
  if (hk.ctrl && (e.key === "Control" || e.code === "ControlLeft" || e.code === "ControlRight")) return true;
  if (hk.meta && (e.key === "Meta" || e.code === "MetaLeft" || e.code === "MetaRight")) return true;
  if (hk.shift && (e.key === "Shift" || e.code === "ShiftLeft" || e.code === "ShiftRight")) return true;
  return false;
}

export interface VoiceShortcutTarget {
  priority: number;
  isAvailable: () => boolean;
  isFocused: () => boolean;
  start: () => void;
  stop: () => void;
}

const shortcutTargets = new Map<string, VoiceShortcutTarget>();
let activeShortcutId: string | null = null;
let activeHotkey: VoiceHotkey | null = null;
let shortcutInstalled = false;

function pickShortcutTarget(): [string, VoiceShortcutTarget] | null {
  let focusedMatch: [string, VoiceShortcutTarget] | null = null;
  let fallbackMatch: [string, VoiceShortcutTarget] | null = null;
  for (const entry of shortcutTargets.entries()) {
    const [, target] = entry;
    if (!target.isAvailable()) continue;
    if (target.isFocused()) {
      if (!focusedMatch || target.priority > focusedMatch[1].priority) focusedMatch = entry;
    } else if (!fallbackMatch || target.priority > fallbackMatch[1].priority) {
      fallbackMatch = entry;
    }
  }
  return focusedMatch ?? fallbackMatch;
}

function ensureShortcutListener() {
  if (shortcutInstalled || typeof window === "undefined") return;
  shortcutInstalled = true;

  const stopActive = () => {
    if (!activeShortcutId) return;
    const target = shortcutTargets.get(activeShortcutId);
    activeShortcutId = null;
    activeHotkey = null;
    target?.stop();
  };

  window.addEventListener(
    "keydown",
    (e) => {
      if (activeShortcutId) {
        if (activeHotkey && e.code === activeHotkey.code) e.preventDefault();
        return;
      }
      if (e.repeat) return;
      const hk = getVoiceHotkey();
      if (!hk || !matchesVoiceHotkey(e, hk)) return;
      const picked = pickShortcutTarget();
      if (!picked) return;
      e.preventDefault();
      e.stopPropagation();
      activeShortcutId = picked[0];
      activeHotkey = hk;
      picked[1].start();
    },
    true,
  );

  window.addEventListener(
    "keyup",
    (e) => {
      if (!activeShortcutId || !activeHotkey) return;
      if (isHotkeyRelease(e, activeHotkey)) stopActive();
    },
    true,
  );

  window.addEventListener("blur", stopActive);
}

export function registerVoiceShortcutTarget(id: string, target: VoiceShortcutTarget): () => void {
  ensureShortcutListener();
  shortcutTargets.set(id, target);
  return () => {
    if (activeShortcutId === id) {
      activeShortcutId = null;
      target.stop();
    }
    shortcutTargets.delete(id);
  };
}

/** Registers a push-to-talk (hold Alt+Space / Option+Space) target for the current component. */
export function useVoicePushToTalk(opts: {
  id: string;
  priority: number;
  enabled: boolean;
  isFocused: () => boolean;
  start: () => void;
  stop: () => void;
}) {
  const ref = useRef(opts);
  ref.current = opts;
  useEffect(() => {
    if (!opts.enabled) return;
    return registerVoiceShortcutTarget(opts.id, {
      priority: opts.priority,
      isAvailable: () => ref.current.enabled,
      isFocused: () => ref.current.isFocused(),
      start: () => ref.current.start(),
      stop: () => ref.current.stop(),
    });
  }, [opts.id, opts.priority, opts.enabled]);
}

/** Lightweight standalone streaming voice session for host-bridged plugins (e.g. AI Assistant). */
export function createVoiceSession(opts: UseVoiceInputOptions & { onState?: (s: VoiceInputState) => void }) {
  let state: VoiceInputState = "idle";
  let ws: WebSocket | null = null;
  let stream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let processor: AudioNode | null = null;
  let denoiserDestroy: (() => void) | null = null;
  let stopTimer: number | null = null;
  let stopTailTimer: number | null = null;
  let pcmQueue: Int16Array[] = [];
  let pcmQueuedSamples = 0;

  const setState = (next: VoiceInputState) => {
    state = next;
    opts.onState?.(next);
  };

  const stopAudio = () => {
    try {
      processor?.disconnect();
    } catch {
      // Ignore.
    }
    processor = null;
    denoiserDestroy?.();
    denoiserDestroy = null;
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      stream = null;
    }
    if (audioCtx) {
      void audioCtx.close().catch(() => {});
      audioCtx = null;
    }
  };

  const flushPcm = (force = false) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      pcmQueue = [];
      pcmQueuedSamples = 0;
      return;
    }
    const minSamples = force ? 1 : PCM_CHUNK_SAMPLES;
    if (pcmQueuedSamples < minSamples) return;
    const merged = new Int16Array(pcmQueuedSamples);
    let offset = 0;
    for (const part of pcmQueue) {
      merged.set(part, offset);
      offset += part.length;
    }
    pcmQueue = [];
    pcmQueuedSamples = 0;
    let pos = 0;
    while (pos + PCM_CHUNK_SAMPLES <= merged.length) {
      ws.send(new Int16Array(merged.subarray(pos, pos + PCM_CHUNK_SAMPLES)).buffer);
      pos += PCM_CHUNK_SAMPLES;
    }
    if (pos < merged.length) {
      const tail = merged.slice(pos);
      if (force) ws.send(new Int16Array(tail).buffer);
      else {
        pcmQueue.push(tail);
        pcmQueuedSamples = tail.length;
      }
    }
  };

  const cleanup = (notifyEnd = true) => {
    if (stopTailTimer !== null) {
      window.clearTimeout(stopTailTimer);
      stopTailTimer = null;
    }
    if (stopTimer !== null) {
      window.clearTimeout(stopTimer);
      stopTimer = null;
    }
    stopAudio();
    const cur = ws;
    ws = null;
    if (cur && (cur.readyState === WebSocket.OPEN || cur.readyState === WebSocket.CONNECTING)) {
      try {
        cur.close(1000);
      } catch {
        // Ignore.
      }
    }
    const wasActive = state !== "idle";
    setState("idle");
    if (notifyEnd && wasActive) opts.onEnd?.();
  };

  const reportError = (msg: string) => {
    opts.onError?.(msg);
    cleanup(true);
  };

  const start = async () => {
    if (state !== "idle") return;
    if (!navigator.mediaDevices?.getUserMedia) {
      reportError(t("asr.error.micUnsupported"));
      return;
    }
    setState("connecting");
    opts.onStart?.();
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch {
      reportError(t("asr.error.micDenied"));
      return;
    }
    ws = new WebSocket(asrWsUrl());
    ws.binaryType = "arraybuffer";
    pcmQueue = [];
    pcmQueuedSamples = 0;

    const sendFloat = (samples: Float32Array, rate: number) => {
      if (ws?.readyState !== WebSocket.OPEN) return;
      const buf = downsampleToPcm16(samples, rate, TARGET_SAMPLE_RATE);
      if (buf.byteLength === 0) return;
      const pcm = new Int16Array(buf);
      pcmQueue.push(pcm);
      pcmQueuedSamples += pcm.length;
      if (pcmQueuedSamples >= PCM_CHUNK_SAMPLES) flushPcm(false);
    };

    const setupAudio = async () => {
      const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx({ sampleRate: RNNOISE_SAMPLE_RATE });
      audioCtx = ctx;
      if (ctx.state === "suspended") await ctx.resume();
      const source = ctx.createMediaStreamSource(stream!);
      const denoiser = await attachLocalDenoiser(ctx, source);
      denoiserDestroy = denoiser.destroy;
      const silentGain = ctx.createGain();
      silentGain.gain.value = 0;
      silentGain.connect(ctx.destination);
      let workletNode: AudioWorkletNode | null = null;
      if (typeof AudioWorkletNode !== "undefined" && ctx.audioWorklet) {
        const blobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: "application/javascript" }));
        try {
          await ctx.audioWorklet.addModule(blobUrl);
          workletNode = new AudioWorkletNode(ctx, "nootion-pcm-capture");
          workletNode.port.onmessage = (ev: MessageEvent<Float32Array>) => {
            if (ev.data instanceof Float32Array) sendFloat(ev.data, ctx.sampleRate);
          };
          denoiser.output.connect(workletNode);
          workletNode.connect(silentGain);
          processor = workletNode;
        } catch {
          workletNode = null;
        } finally {
          URL.revokeObjectURL(blobUrl);
        }
      }
      if (!workletNode) {
        const scriptNode = ctx.createScriptProcessor(2048, 1, 1);
        scriptNode.onaudioprocess = (ev) => sendFloat(ev.inputBuffer.getChannelData(0), ctx.sampleRate);
        denoiser.output.connect(scriptNode);
        scriptNode.connect(silentGain);
        processor = scriptNode;
      }
    };

    ws.onopen = () => {
      void setupAudio().catch(() => reportError(t("asr.error.audioInitFailed")));
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      let msg: AsrServerMessage;
      try {
        msg = JSON.parse(ev.data) as AsrServerMessage;
      } catch {
        return;
      }
      if (msg.type === "ready") {
        if (state === "connecting") setState("recording");
      } else if (msg.type === "partial") {
        opts.onPartial?.(msg.text);
      } else if (msg.type === "final") {
        opts.onFinal(msg.text);
      } else if (msg.type === "finished") {
        cleanup(true);
      } else if (msg.type === "error") {
        reportError(msg.message || t("asr.error.upstreamFailed"));
      }
    };
    ws.onerror = () => {
      if (state !== "idle") reportError(t("asr.error.connectionFailed"));
    };
    ws.onclose = (ev) => {
      if (state === "idle") return;
      if (state === "stopping" || ev.code === 1000) cleanup(true);
      else reportError(ev.reason || t("asr.error.connectionFailed"));
    };
  };

  const stop = () => {
    if (state === "idle" || state === "stopping") return;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      stopAudio();
      cleanup(true);
      return;
    }
    setState("stopping");
    stopTailTimer = window.setTimeout(() => {
      stopTailTimer = null;
      flushPcm(true);
      stopAudio();
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        cleanup(true);
        return;
      }
      try {
        ws.send(JSON.stringify({ type: "stop" }));
      } catch {
        cleanup(true);
        return;
      }
      stopTimer = window.setTimeout(() => cleanup(true), STOP_TIMEOUT_MS);
    }, STOP_TAIL_MS);
  };

  return {
    getState: () => state,
    start,
    stop,
    toggle: () => {
      if (state === "idle") void start();
      else stop();
    },
    destroy: () => cleanup(false),
  };
}

if (typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>).__nootionVoice = {
    createSession: createVoiceSession,
    mergeVoiceText,
    registerShortcutTarget: registerVoiceShortcutTarget,
    fetchStatus: async () => (await api<{ status: AsrStatus }>("/asr/status")).status,
  };
}
