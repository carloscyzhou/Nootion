import {
  CHAT_DONE_SOUND_MAX_BYTES,
  CHAT_DONE_SOUND_MAX_SECONDS,
  isChatDoneSoundType,
  t,
  type ChatDoneSound,
  type ChatDoneSoundPreset,
  type PublicUser,
} from "@nootion/shared";

const PRESET_TONES: Record<ChatDoneSoundPreset, { freq: number; dur: number; type: OscillatorType }> = {
  chime: { freq: 880, dur: 0.18, type: "sine" },
  drop: { freq: 620, dur: 0.14, type: "triangle" },
  bell: { freq: 784, dur: 0.28, type: "sine" },
  ping: { freq: 1320, dur: 0.09, type: "sine" },
};

let ctx: AudioContext | null = null;

function audioContext(): AudioContext {
  ctx ??= new AudioContext();
  return ctx;
}

/** Plays a built-in tone. Autoplay refusal is swallowed. */
export async function playChatDonePreset(preset: ChatDoneSoundPreset): Promise<void> {
  try {
    const ac = audioContext();
    if (ac.state === "suspended") await ac.resume();
    const tone = PRESET_TONES[preset];
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = tone.type;
    osc.frequency.value = tone.freq;
    gain.gain.setValueAtTime(0.0001, ac.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.12, ac.currentTime + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + tone.dur);
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start();
    osc.stop(ac.currentTime + tone.dur + 0.02);
    if (preset === "chime" || preset === "bell") {
      const osc2 = ac.createOscillator();
      const gain2 = ac.createGain();
      osc2.type = "sine";
      osc2.frequency.value = preset === "chime" ? 1320 : 1175;
      gain2.gain.setValueAtTime(0.0001, ac.currentTime + 0.06);
      gain2.gain.exponentialRampToValueAtTime(0.08, ac.currentTime + 0.08);
      gain2.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + tone.dur + 0.08);
      osc2.connect(gain2);
      gain2.connect(ac.destination);
      osc2.start(ac.currentTime + 0.06);
      osc2.stop(ac.currentTime + tone.dur + 0.1);
    }
  } catch (err) {
    if (!isAutoplayBlock(err)) throw err;
  }
}

/** Plays the uploaded custom clip from the signed-in user's URL. */
export async function playChatDoneCustom(url: string): Promise<void> {
  try {
    const audio = new Audio(url);
    await audio.play();
  } catch (err) {
    if (!isAutoplayBlock(err)) throw err;
  }
}

/** Plays the user's chosen chat-done sound, or nothing when it is off. Playback errors stay silent. */
export async function playChatDoneSound(user: Pick<PublicUser, "chatDoneSound" | "chatDoneSoundUrl"> | null | undefined): Promise<void> {
  try {
    const choice = user?.chatDoneSound ?? "none";
    if (choice === "none") return;
    if (choice === "custom") {
      if (user?.chatDoneSoundUrl) await playChatDoneCustom(user.chatDoneSoundUrl);
      return;
    }
    await playChatDonePreset(choice);
  } catch {
    /* Autoplay policy and missing clips must not break the chat. */
  }
}

/** Browser refused playback until a gesture; never surface that as an error. */
export function isAutoplayBlock(err: unknown): boolean {
  return err instanceof DOMException && (err.name === "NotAllowedError" || err.name === "AbortError");
}

/**
 * Checks a custom clip in the browser before upload: type, size, and duration via Audio.
 * @returns An error message, or null when the file is allowed.
 */
export async function checkCustomChatDoneSound(file: File): Promise<string | null> {
  if (!isChatDoneSoundType(file.type, file.name)) return t("error.chatDoneSoundFormat");
  if (file.size > CHAT_DONE_SOUND_MAX_BYTES) return t("error.chatDoneSoundTooLarge");
  const seconds = await readAudioDuration(file);
  if (seconds == null) return t("error.chatDoneSoundFormat");
  if (seconds > CHAT_DONE_SOUND_MAX_SECONDS) return t("error.chatDoneSoundTooLong");
  return null;
}

/** Duration from the browser's Audio metadata, as the task asks. */
export function readAudioDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    const done = (value: number | null) => {
      URL.revokeObjectURL(url);
      resolve(value);
    };
    audio.preload = "metadata";
    audio.onloadedmetadata = () => {
      const seconds = audio.duration;
      done(Number.isFinite(seconds) && seconds > 0 ? seconds : null);
    };
    audio.onerror = () => done(null);
    audio.src = url;
  });
}

export function isPresetSound(value: ChatDoneSound): value is ChatDoneSoundPreset {
  return value === "chime" || value === "drop" || value === "bell" || value === "ping";
}
