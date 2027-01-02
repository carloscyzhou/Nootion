import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { t, type AsrServerMessage, type AsrStatus } from "@nootion/shared";
import { api } from "./api";

export const ASR_STATUS_KEY = ["asr", "status"] as const;
const TARGET_SAMPLE_RATE = 16000;
/** 100 ms of 16 kHz mono PCM16 (1600 samples = 3200 bytes), matching DashScope's recommended frame size. */
export const PCM_CHUNK_SAMPLES = 1600;
/** RMS threshold (~ -36 dBFS) below which background noise is muted to digital silence. */
export const NOISE_GATE_RMS_THRESHOLD = 0.015;
/** Keep gate open for 3 chunks (300 ms) after speech drops below threshold to preserve trailing syllables. */
export const NOISE_GATE_HANGOVER_CHUNKS = 3;
const STOP_TIMEOUT_MS = 3000;

export interface NoiseGateState {
  hangover: number;
}

/**
 * Applies an RMS energy noise gate with hangover to a 16-bit PCM chunk.
 * Returns a zeroed silence buffer when the chunk is below threshold and hangover has expired,
 * preventing ambient noise from being hallucinated as speech while preserving stream timing.
 */
export function applyNoiseGate(
  pcm: Int16Array,
  state: NoiseGateState,
  threshold = NOISE_GATE_RMS_THRESHOLD,
  hangoverChunks = NOISE_GATE_HANGOVER_CHUNKS,
): Int16Array {
  if (pcm.length === 0) return pcm;
  let sumSq = 0;
  for (let i = 0; i < pcm.length; i++) {
    const norm = pcm[i]! / 32768;
    sumSq += norm * norm;
  }
  const rms = Math.sqrt(sumSq / pcm.length);
  if (rms >= threshold) {
    state.hangover = hangoverChunks;
    return pcm;
  }
  if (state.hangover > 0) {
    state.hangover -= 1;
    return pcm;
  }
  return new Int16Array(pcm.length);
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
  const pcmQueueRef = useRef<Int16Array[]>([]);
  const pcmQueuedSamplesRef = useRef(0);
  const gateStateRef = useRef<NoiseGateState>({ hangover: 0 });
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
      const gated = applyNoiseGate(slice, gateStateRef.current);
      ws.send(new Int16Array(gated).buffer);
      pos += PCM_CHUNK_SAMPLES;
    }
    if (pos < merged.length) {
      const tail = merged.slice(pos);
      if (force) {
        const gated = applyNoiseGate(tail, gateStateRef.current);
        ws.send(new Int16Array(gated).buffer);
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
          autoGainControl: false,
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
    gateStateRef.current = { hangover: 0 };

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
    flushPcmBuffer(true);
    stopAudio();
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      cleanup(true);
      return;
    }
    setState("stopping");
    try {
      ws.send(JSON.stringify({ type: "stop" }));
    } catch {
      cleanup(true);
      return;
    }
    stopTimerRef.current = window.setTimeout(() => cleanup(true), STOP_TIMEOUT_MS);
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
