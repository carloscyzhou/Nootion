import { describe, expect, it } from "vitest";
import { applyNoiseGate, downsampleToPcm16 } from "./useVoiceInput";

describe("downsampleToPcm16", () => {
  it("returns empty buffer for empty input", () => {
    expect(downsampleToPcm16(new Float32Array(0), 48000).byteLength).toBe(0);
  });

  it("converts 16kHz float32 samples directly to signed 16-bit PCM with clamping", () => {
    const buf = downsampleToPcm16(new Float32Array([-1.5, -1, 0, 0.5, 1, 2]), 16000, 16000);
    const pcm = new Int16Array(buf);
    expect(Array.from(pcm)).toEqual([-32768, -32768, 0, 16384, 32767, 32767]);
  });

  it("downsamples 48kHz audio to 16kHz (1/3 sample count)", () => {
    const input = new Float32Array(480);
    input.fill(0.5);
    const buf = downsampleToPcm16(input, 48000, 16000);
    const pcm = new Int16Array(buf);
    expect(pcm.length).toBe(160);
    expect(pcm[0]).toBe(16384);
    expect(pcm[159]).toBe(16384);
  });
});

describe("applyNoiseGate", () => {
  it("mutes low-energy background noise to silence when hangover is 0", () => {
    const state = { hangover: 0 };
    const noise = new Int16Array(160).fill(100); // ~0.003 RMS
    const out = applyNoiseGate(noise, state);
    expect(out.every((v) => v === 0)).toBe(true);
    expect(state.hangover).toBe(0);
  });

  it("passes speech chunks and keeps gate open during hangover", () => {
    const state = { hangover: 0 };
    const speech = new Int16Array(160).fill(3000); // ~0.09 RMS
    const quiet = new Int16Array(160).fill(100);

    expect(applyNoiseGate(speech, state, 0.015, 2)[0]).toBe(3000);
    expect(state.hangover).toBe(2);

    // Hangover chunk 1 & 2 pass through
    expect(applyNoiseGate(quiet, state, 0.015, 2)[0]).toBe(100);
    expect(state.hangover).toBe(1);
    expect(applyNoiseGate(quiet, state, 0.015, 2)[0]).toBe(100);
    expect(state.hangover).toBe(0);

    // Hangover expired -> muted
    expect(applyNoiseGate(quiet, state, 0.015, 2)[0]).toBe(0);
  });
});
