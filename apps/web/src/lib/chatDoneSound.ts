import {
  CHAT_DONE_SOUND_MAX_BYTES,
  CHAT_DONE_SOUND_MAX_SECONDS,
  isChatDoneSoundType,
  t,
  type ChatDoneSound,
  type ChatDoneSoundPreset,
  type PublicUser,
} from "@nootion/shared";

type ToneNote = { freq: number; start: number; dur: number; amp: number; wave: "sine" | "triangle" };

const PRESET_NOTES: Record<ChatDoneSoundPreset, ToneNote[]> = {
  chime: [
    { freq: 880, start: 0, dur: 0.22, amp: 0.42, wave: "sine" },
    { freq: 1320, start: 0.07, dur: 0.24, amp: 0.32, wave: "sine" },
  ],
  drop: [
    { freq: 620, start: 0, dur: 0.16, amp: 0.45, wave: "triangle" },
    { freq: 930, start: 0.04, dur: 0.12, amp: 0.25, wave: "sine" },
  ],
  bell: [
    { freq: 784, start: 0, dur: 0.32, amp: 0.42, wave: "sine" },
    { freq: 1175, start: 0.06, dur: 0.32, amp: 0.3, wave: "sine" },
  ],
  ping: [{ freq: 1320, start: 0, dur: 0.14, amp: 0.45, wave: "sine" }],
};

const SAMPLE_RATE = 22050;
const presetUrls = new Map<ChatDoneSoundPreset, string>();
/** Tiny 20ms silent 16-bit mono WAV used to unlock a shared Audio element on user gesture (required by iOS WebKit). */
const SILENT_WAV_URL = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=";
let sharedPlayer: HTMLAudioElement | null = null;

function getPlayer(): HTMLAudioElement {
  if (!sharedPlayer || !(sharedPlayer instanceof Audio)) sharedPlayer = new Audio();
  return sharedPlayer;
}

/**
 * Unlocks the shared audio element inside a user gesture (e.g. clicking Send)
 * so subsequent async playback when an agent finishes replying is allowed on iOS.
 */
export function unlockChatDoneSound(): void {
  try {
    if (typeof Audio === "undefined") return;
    const audio = getPlayer();
    if (audio.dataset?.unlocked === "1") return;
    audio.muted = true;
    audio.src = SILENT_WAV_URL;
    const p = audio.play();
    if (p && typeof p.then === "function") {
      void p
        .then(() => {
          audio.pause();
          audio.currentTime = 0;
          audio.muted = false;
          if (audio.dataset) audio.dataset.unlocked = "1";
        })
        .catch(() => {
          audio.muted = false;
        });
    } else {
      audio.muted = false;
    }
  } catch {
    /* Ignore environments without full HTMLAudioElement support. */
  }
}

async function playUrl(url: string): Promise<void> {
  const audio = getPlayer();
  audio.muted = false;
  audio.volume = 1;
  audio.src = url;
  try {
    audio.currentTime = 0;
  } catch {
    /* Ignore when media has not loaded yet. */
  }
  await audio.play();
}

/** Synthesizes a short 16-bit mono PCM WAV data URL so playback uses the media channel (works even under iOS silent switch). */
function presetWavUrl(preset: ChatDoneSoundPreset): string {
  const cached = presetUrls.get(preset);
  if (cached) return cached;
  const notes = PRESET_NOTES[preset];
  const totalSec = Math.max(...notes.map((n) => n.start + n.dur)) + 0.02;
  const samples = Math.ceil(totalSec * SAMPLE_RATE);
  const dataBytes = samples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const str = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  str(8, "WAVE");
  str(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  str(36, "data");
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < samples; i++) {
    const time = i / SAMPLE_RATE;
    let sum = 0;
    for (const note of notes) {
      const dt = time - note.start;
      if (dt < 0 || dt > note.dur) continue;
      const attack = Math.min(1, dt / 0.008);
      const decay = Math.exp((-4.5 * dt) / note.dur);
      const phase = 2 * Math.PI * note.freq * dt;
      const raw = note.wave === "triangle" ? (2 / Math.PI) * Math.asin(Math.sin(phase)) : Math.sin(phase);
      sum += raw * note.amp * attack * decay;
    }
    const clamped = Math.max(-1, Math.min(1, sum));
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
  }

  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  const url = `data:audio/wav;base64,${btoa(bin)}`;
  presetUrls.set(preset, url);
  return url;
}

/** Plays a built-in tone via HTMLAudioElement (media channel, reliable on iOS & desktop). Autoplay refusal is swallowed. */
export async function playChatDonePreset(preset: ChatDoneSoundPreset): Promise<void> {
  try {
    await playUrl(presetWavUrl(preset));
  } catch (err) {
    if (!isAutoplayBlock(err)) throw err;
  }
}

/** Plays the uploaded custom clip from the signed-in user's URL. */
export async function playChatDoneCustom(url: string): Promise<void> {
  try {
    await playUrl(url);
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
