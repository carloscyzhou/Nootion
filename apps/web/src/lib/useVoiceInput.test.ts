import { describe, expect, it } from "vitest";
import { downsampleToPcm16, mergeVoiceText, PCM_CHUNK_SAMPLES } from "./useVoiceInput";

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

describe("mergeVoiceText", () => {
  it("replaces active partial normally when user has not edited", () => {
    const r1 = mergeVoiceText("", null, "今天天气", false, { start: 0, end: 0 });
    expect(r1.next).toBe("今天天气");
    const r2 = mergeVoiceText(r1.next, r1.anchor, "今天天气不错", true, { start: 4, end: 4 });
    expect(r2.next).toBe("今天天气不错");
  });

  it("does not restore deleted text when user edits while dictating", () => {
    const r1 = mergeVoiceText("", null, "今天天气不错", false, { start: 0, end: 0 });
    // User deletes "今天", leaving "天气不错" with caret at end (4)
    const afterUserDelete = "天气不错";
    const r2 = mergeVoiceText(afterUserDelete, r1.anchor, "今天天气不错我们去吃饭", false, { start: 4, end: 4 });
    expect(r2.next).toBe("天气不错我们去吃饭");
    // Final arrives with punctuation
    const r3 = mergeVoiceText(r2.next, r2.anchor, "今天天气不错我们去吃饭。", true, { start: r2.caret, end: r2.caret });
    expect(r3.next).toBe("天气不错我们去吃饭。");
  });

  it("does not bring back text if user deletes everything before final arrives", () => {
    const r1 = mergeVoiceText("", null, "测试一下", false, { start: 0, end: 0 });
    const r2 = mergeVoiceText("", r1.anchor, "测试一下", true, { start: 0, end: 0 });
    expect(r2.next).toBe("");
  });
});
