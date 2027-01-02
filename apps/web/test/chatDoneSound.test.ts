import { describe, expect, it, vi } from "vitest";
import { isAutoplayBlock, playChatDoneSound } from "../src/lib/chatDoneSound";

describe("chat done sound playback", () => {
  it("treats autoplay refusal as silent", () => {
    expect(isAutoplayBlock(new DOMException("blocked", "NotAllowedError"))).toBe(true);
    expect(isAutoplayBlock(new Error("nope"))).toBe(false);
  });

  it("does not throw when custom playback is refused", async () => {
    const play = vi.fn().mockRejectedValue(new DOMException("blocked", "NotAllowedError"));
    vi.stubGlobal(
      "Audio",
      class {
        play = play;
      },
    );
    await expect(playChatDoneSound({ chatDoneSound: "custom", chatDoneSoundUrl: "/api/auth/me/chat-done-sound" })).resolves.toBeUndefined();
    expect(play).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("plays built-in presets via HTMLAudioElement WAV data URL", async () => {
    let playedSrc = "";
    const play = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      "Audio",
      class {
        muted = false;
        volume = 1;
        currentTime = 0;
        set src(v: string) {
          playedSrc = v;
        }
        play = play;
      },
    );
    await expect(playChatDoneSound({ chatDoneSound: "chime", chatDoneSoundUrl: null })).resolves.toBeUndefined();
    expect(play).toHaveBeenCalled();
    expect(playedSrc.startsWith("data:audio/wav;base64,")).toBe(true);
    vi.unstubAllGlobals();
  });

  it("does nothing when the sound is off", async () => {
    await expect(playChatDoneSound({ chatDoneSound: "none", chatDoneSoundUrl: null })).resolves.toBeUndefined();
  });
});
