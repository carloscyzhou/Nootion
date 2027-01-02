import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { t, type AsrServerMessage, type AsrStatus } from "@nootion/shared";
import { api } from "./api";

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
  onPartial: (text: string) => void;
  onFinal: (text: string) => void;
  onEnd?: () => void;
  onError?: (message: string) => void;
}

function asrWsUrl(): string {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/asr/ws`;
}

export function useVoiceInput(opts: UseVoiceInputOptions) {
  const [state, setState] = useState<VoiceInputState>("idle");
  const [error, setError] = useState<string | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<AudioNode | null>(null);
  const stopTimerRef = useRef<number | null>(null);
  const stopTailTimerRef = useRef<number | null>(null);
  const pcmQueueRef = useRef<Int16Array[]>([]);
  const pcmQueuedSamplesRef = useRef(0);
  const stateRef = useRef<VoiceInputState>("idle");
  stateRef.current = state;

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
      const ctx = new AudioCtx({ sampleRate: TARGET_SAMPLE_RATE });
      audioCtxRef.current = ctx;
      if (ctx.state === "suspended") await ctx.resume();
      const source = ctx.createMediaStreamSource(stream);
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
          source.connect(workletNode);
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
        source.connect(scriptNode);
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
        optsRef.current.onPartial(msg.text);
      } else if (msg.type === "final") {
        optsRef.current.onFinal(msg.text);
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
    error,
    clearError: useCallback(() => setError(null), []),
    start,
    stop,
    toggle,
  };
}
