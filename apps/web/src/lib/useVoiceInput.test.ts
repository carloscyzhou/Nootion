import { describe, expect, it } from "vitest";
import { downsampleToPcm16, PCM_CHUNK_SAMPLES } from "./useVoiceInput";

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

  it("uses 40ms (640 samples) PCM chunk size at 16kHz", () => {
    expect(PCM_CHUNK_SAMPLES).toBe(640);
  });
});
