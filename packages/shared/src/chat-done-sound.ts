/** Chat-done notification sound: built-in keys, custom upload limits, and duration from file bytes. */

export const CHAT_DONE_SOUNDS = ["none", "chime", "drop", "bell", "ping", "custom"] as const;
export type ChatDoneSound = (typeof CHAT_DONE_SOUNDS)[number];
export const CHAT_DONE_SOUND_PRESETS = ["chime", "drop", "bell", "ping"] as const;
export type ChatDoneSoundPreset = (typeof CHAT_DONE_SOUND_PRESETS)[number];

/** Custom clip: at most 512 KB and 5 seconds. */
export const CHAT_DONE_SOUND_MAX_BYTES = 512 * 1024;
export const CHAT_DONE_SOUND_MAX_SECONDS = 5;

export const CHAT_DONE_SOUND_EXTS = [".mp3", ".wav", ".ogg", ".m4a", ".webm"] as const;
export type ChatDoneSoundExt = (typeof CHAT_DONE_SOUND_EXTS)[number];

export const CHAT_DONE_SOUND_MIME: Record<ChatDoneSoundExt, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".webm": "audio/webm",
};

const MIME_EXT: Record<string, ChatDoneSoundExt> = {
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/wave": ".wav",
  "audio/vnd.wave": ".wav",
  "audio/ogg": ".ogg",
  "application/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/m4a": ".m4a",
  "audio/webm": ".webm",
};

const FILE_EXT = /\.(mp3|wav|ogg|m4a|webm)$/i;

/** Whether the name or MIME is one of the allowed custom-sound types. */
export function isChatDoneSoundType(mimeType: string | null | undefined, name?: string | null): boolean {
  const type = (mimeType ?? "").toLowerCase().split(";")[0]!.trim();
  if (type && MIME_EXT[type]) return true;
  return FILE_EXT.test(name ?? "");
}

/** File extension from magic bytes, or null when the content is not an allowed sound. */
export function chatDoneSoundExt(data: Uint8Array): ChatDoneSoundExt | null {
  if (data.length >= 12 && ascii(data, 0, 4) === "RIFF" && ascii(data, 8, 12) === "WAVE") return ".wav";
  if (data.length >= 4 && ascii(data, 0, 4) === "OggS") return ".ogg";
  if (data.length >= 4 && data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) return ".webm";
  if (data.length >= 8 && ascii(data, 4, 8) === "ftyp") return ".m4a";
  if (data.length >= 3 && ascii(data, 0, 3) === "ID3") return ".mp3";
  if (data.length >= 2 && data[0] === 0xff && (data[1]! & 0xe0) === 0xe0) return ".mp3";
  return null;
}

/**
 * Duration in seconds from the file bytes, or null when it cannot be read.
 * Used on the server so a renamed or truncated file cannot skip the 5-second limit.
 */
export function chatDoneSoundSeconds(data: Uint8Array): number | null {
  const ext = chatDoneSoundExt(data);
  if (ext === ".wav") return wavSeconds(data);
  if (ext === ".mp3") return mp3Seconds(data);
  if (ext === ".ogg") return oggSeconds(data);
  if (ext === ".m4a") return mp4Seconds(data);
  if (ext === ".webm") return webmSeconds(data);
  return null;
}

export function isChatDoneSound(value: unknown): value is ChatDoneSound {
  return typeof value === "string" && (CHAT_DONE_SOUNDS as readonly string[]).includes(value);
}

function ascii(data: Uint8Array, from: number, to: number): string {
  return String.fromCharCode(...data.subarray(from, to));
}

function u16le(data: Uint8Array, i: number): number {
  return data[i]! | (data[i + 1]! << 8);
}
function u32le(data: Uint8Array, i: number): number {
  return (data[i]! | (data[i + 1]! << 8) | (data[i + 2]! << 16) | (data[i + 3]! << 24)) >>> 0;
}
function u32be(data: Uint8Array, i: number): number {
  return ((data[i]! << 24) | (data[i + 1]! << 16) | (data[i + 2]! << 8) | data[i + 3]!) >>> 0;
}
function u64be(data: Uint8Array, i: number): number {
  return u32be(data, i) * 2 ** 32 + u32be(data, i + 4);
}

function wavSeconds(data: Uint8Array): number | null {
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bits = 0;
  let dataBytes = 0;
  while (offset + 8 <= data.length) {
    const id = ascii(data, offset, offset + 4);
    const size = u32le(data, offset + 4);
    const start = offset + 8;
    if (id === "fmt " && start + 16 <= data.length) {
      channels = u16le(data, start + 2);
      sampleRate = u32le(data, start + 4);
      bits = u16le(data, start + 14);
    } else if (id === "data") {
      dataBytes = Math.min(size, data.length - start);
    }
    offset = start + size + (size & 1);
  }
  if (!sampleRate || !channels || !bits || !dataBytes) return null;
  const bytesPerSec = sampleRate * channels * (bits / 8);
  return bytesPerSec > 0 ? dataBytes / bytesPerSec : null;
}

const MP3_BITRATE: Record<string, number[]> = {
  "1-1": [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  "1-2": [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  "1-3": [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  "2-1": [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  "2-2": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  "2-3": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MP3_RATE: Record<number, number[]> = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
};

function mp3Seconds(data: Uint8Array): number | null {
  let i = 0;
  if (data.length >= 10 && ascii(data, 0, 3) === "ID3") {
    const size = ((data[6]! & 0x7f) << 21) | ((data[7]! & 0x7f) << 14) | ((data[8]! & 0x7f) << 7) | (data[9]! & 0x7f);
    i = 10 + size;
  }
  let samples = 0;
  let sampleRate = 0;
  let frames = 0;
  while (i + 4 <= data.length) {
    if (data[i] !== 0xff || (data[i + 1]! & 0xe0) !== 0xe0) {
      i++;
      continue;
    }
    const verBits = (data[i + 1]! >> 3) & 3;
    const layerBits = (data[i + 1]! >> 1) & 3;
    const brIdx = data[i + 2]! >> 4;
    const srIdx = (data[i + 2]! >> 2) & 3;
    const pad = (data[i + 2]! >> 1) & 1;
    if (verBits === 1 || layerBits === 0 || brIdx === 0 || brIdx === 15 || srIdx === 3) {
      i++;
      continue;
    }
    const version = verBits === 3 ? 1 : 2;
    const layer = 4 - layerBits;
    const bitrate = MP3_BITRATE[`${version}-${layer}`]?.[brIdx];
    const rate = MP3_RATE[verBits]?.[srIdx];
    if (!bitrate || !rate) {
      i++;
      continue;
    }
    const frameSamples = layer === 1 ? 384 : layer === 2 ? 1152 : version === 1 ? 1152 : 576;
    const frameLen =
      layer === 1 ? Math.floor((12 * bitrate * 1000) / rate + pad) * 4 : Math.floor(((layer === 3 && version !== 1 ? 72 : 144) * bitrate * 1000) / rate + pad);
    if (frameLen < 4 || i + frameLen > data.length) break;
    if (!sampleRate) {
      sampleRate = rate;
      const xing = xingFrames(data, i, frameLen, version, data[i + 3]! >> 6);
      if (xing) return xing / rate;
    }
    samples += frameSamples;
    frames++;
    i += frameLen;
  }
  return frames && sampleRate ? samples / sampleRate : null;
}

function xingFrames(data: Uint8Array, frame: number, frameLen: number, version: number, mode: number): number | null {
  const side = version === 1 ? (mode === 3 ? 17 : 32) : mode === 3 ? 9 : 17;
  const at = frame + 4 + side;
  if (at + 12 > frame + frameLen) return null;
  const tag = ascii(data, at, at + 4);
  if (tag !== "Xing" && tag !== "Info") return null;
  const flags = u32be(data, at + 4);
  if (!(flags & 1)) return null;
  const frames = u32be(data, at + 8);
  const samplesPer = version === 1 ? 1152 : 576;
  return frames > 0 ? frames * samplesPer : null;
}

function oggSeconds(data: Uint8Array): number | null {
  if (data.length < 28) return null;
  let sampleRate = 0;
  let preSkip = 0;
  let codec: "vorbis" | "opus" | null = null;
  let offset = 0;
  while (offset + 27 <= data.length && ascii(data, offset, offset + 4) === "OggS") {
    const nseg = data[offset + 26]!;
    const table = offset + 27;
    if (table + nseg > data.length) break;
    let body = 0;
    for (let s = 0; s < nseg; s++) body += data[table + s]!;
    const start = table + nseg;
    if (start + body > data.length) break;
    if (!codec && body >= 16) {
      if (ascii(data, start, start + 7) === "\x01vorbis" && start + 16 <= data.length) {
        codec = "vorbis";
        sampleRate = u32le(data, start + 12);
      } else if (ascii(data, start, start + 8) === "OpusHead" && start + 12 <= data.length) {
        codec = "opus";
        sampleRate = 48000;
        preSkip = u16le(data, start + 10);
      }
    }
    offset = start + body;
  }
  offset = 0;
  let granule = 0;
  while (offset + 27 <= data.length && ascii(data, offset, offset + 4) === "OggS") {
    granule = u32le(data, offset + 6) + u32le(data, offset + 10) * 2 ** 32;
    const nseg = data[offset + 26]!;
    const table = offset + 27;
    if (table + nseg > data.length) break;
    let body = 0;
    for (let s = 0; s < nseg; s++) body += data[table + s]!;
    offset = table + nseg + body;
  }
  if (!codec || !sampleRate || granule <= 0) return null;
  const samples = codec === "opus" ? Math.max(0, granule - preSkip) : granule;
  return samples / sampleRate;
}

function mp4Seconds(data: Uint8Array): number | null {
  const found = findBox(data, 0, data.length, "mvhd");
  if (!found || found.size < 20) return null;
  const version = data[found.start]!;
  if (version === 1) {
    if (found.start + 28 > data.length) return null;
    const timescale = u32be(data, found.start + 20);
    const duration = u64be(data, found.start + 24);
    return timescale ? duration / timescale : null;
  }
  if (found.start + 20 > data.length) return null;
  const timescale = u32be(data, found.start + 12);
  const duration = u32be(data, found.start + 16);
  return timescale ? duration / timescale : null;
}

function findBox(data: Uint8Array, from: number, to: number, type: string): { start: number; size: number } | null {
  let i = from;
  while (i + 8 <= to) {
    let size = u32be(data, i);
    const name = ascii(data, i + 4, i + 8);
    let header = 8;
    if (size === 1) {
      if (i + 16 > to) return null;
      size = u64be(data, i + 8);
      header = 16;
    } else if (size === 0) size = to - i;
    if (size < header || i + size > to) return null;
    if (name === type) return { start: i + header, size: size - header };
    if (name === "moov" || name === "trak" || name === "mdia" || name === "minf" || name === "stbl") {
      const inner = findBox(data, i + header, i + size, type);
      if (inner) return inner;
    }
    i += size;
  }
  return null;
}

function webmSeconds(data: Uint8Array): number | null {
  const duration = findEbmlFloat(data, 0x4489);
  if (duration == null) return null;
  const scale = findEbmlUint(data, 0x2ad7b1) ?? 1_000_000;
  return (duration * scale) / 1e9;
}

function findEbmlFloat(data: Uint8Array, id: number): number | null {
  const hit = findEbml(data, id);
  if (!hit) return null;
  if (hit.size === 4) {
    const view = new DataView(data.buffer, data.byteOffset + hit.start, 4);
    return view.getFloat32(0);
  }
  if (hit.size === 8) {
    const view = new DataView(data.buffer, data.byteOffset + hit.start, 8);
    return view.getFloat64(0);
  }
  return null;
}

function findEbmlUint(data: Uint8Array, id: number): number | null {
  const hit = findEbml(data, id);
  if (!hit || hit.size < 1 || hit.size > 8) return null;
  let n = 0;
  for (let i = 0; i < hit.size; i++) n = n * 256 + data[hit.start + i]!;
  return n;
}

function findEbml(data: Uint8Array, want: number): { start: number; size: number } | null {
  const limit = Math.min(data.length, 256 * 1024);
  for (let i = 0; i < limit; i++) {
    const id = readVint(data, i, true);
    if (!id) continue;
    if (id.value !== want) continue;
    const size = readVint(data, i + id.length, false);
    if (!size || size.value < 0 || i + id.length + size.length + size.value > data.length) continue;
    return { start: i + id.length + size.length, size: size.value };
  }
  return null;
}

function readVint(data: Uint8Array, i: number, keepMarker: boolean): { value: number; length: number } | null {
  if (i >= data.length) return null;
  const first = data[i]!;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && !(first & mask)) {
    mask >>= 1;
    length++;
  }
  if (length > 8 || i + length > data.length) return null;
  let value = keepMarker ? first : first & (mask - 1);
  for (let k = 1; k < length; k++) value = value * 256 + data[i + k]!;
  return { value, length };
}
