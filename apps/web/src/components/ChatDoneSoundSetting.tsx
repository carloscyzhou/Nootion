import { useState } from "react";
import { Play, Trash2, Upload } from "lucide-react";
import {
  CHAT_DONE_SOUND_PRESETS,
  t,
  type ChatDoneSound,
  type PublicUser,
} from "@nootion/shared";
import { api, ApiError } from "../lib/api";
import { pickFiles } from "../editor/upload";
import { checkCustomChatDoneSound, playChatDoneCustom, playChatDonePreset } from "../lib/chatDoneSound";
import { Button } from "../ui/button";

const CHOICES: ChatDoneSound[] = ["none", ...CHAT_DONE_SOUND_PRESETS, "custom"];

/**
 * Compact account setting: off, four built-in tones, or a short custom clip, each with preview.
 */
export function ChatDoneSoundSetting({ user, onUser }: { user: PublicUser; onUser: (user: PublicUser) => void }) {
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const choice = user.chatDoneSound ?? "none";

  async function save(next: ChatDoneSound) {
    setError(null);
    if (next === "custom" && !user.chatDoneSoundUrl) {
      await upload();
      return;
    }
    try {
      onUser((await api<{ user: PublicUser }>("/auth/me", { method: "PATCH", body: { chatDoneSound: next } })).user);
    } catch (err) {
      setError(err);
    }
  }

  async function preview(next: ChatDoneSound) {
    setError(null);
    try {
      if (next === "none") return;
      if (next === "custom") {
        if (!user.chatDoneSoundUrl) return;
        await playChatDoneCustom(user.chatDoneSoundUrl);
        return;
      }
      await playChatDonePreset(next);
    } catch (err) {
      setError(err);
    }
  }

  async function upload() {
    const [file] = await pickFiles(".mp3,.wav,.ogg,.m4a,.webm,audio/mpeg,audio/wav,audio/ogg,audio/mp4,audio/webm");
    if (!file) return;
    setError(null);
    const problem = await checkCustomChatDoneSound(file);
    if (problem) {
      setError(new Error(problem));
      return;
    }
    setBusy(true);
    try {
      const form = new FormData();
      form.append("file", file, file.name);
      const res = await fetch("/api/auth/me/chat-done-sound", { method: "POST", body: form, credentials: "same-origin" });
      const data = await res.json();
      if (!res.ok) throw new ApiError(res.status, data.error, data.message);
      onUser(data.user);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setError(null);
    try {
      onUser((await api<{ user: PublicUser }>("/auth/me/chat-done-sound", { method: "DELETE" })).user);
    } catch (err) {
      setError(err);
    }
  }

  return (
    <div className="space-y-2" data-chat-done-sound>
      <div role="radiogroup" aria-label={t("account.chatDoneSound")} className="space-y-1">
        {CHOICES.map((id) => {
          const selected = choice === id;
          const canPreview = id !== "none" && (id !== "custom" || !!user.chatDoneSoundUrl);
          return (
            <div key={id} className="flex h-9 min-w-0 items-center gap-2">
              <button
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => void save(id)}
                className={`flex h-8 min-w-0 flex-1 items-center rounded-lg px-2 text-left text-sm whitespace-nowrap ${
                  selected ? "bg-fill text-ink" : "text-ink hover:bg-fill"
                }`}
                data-chat-done-sound-choice={id}
              >
                <span className="truncate">{t(`account.chatDoneSound.${id}`)}</span>
              </button>
              <Button
                type="button"
                variant="plain"
                size="sm"
                className="h-8 w-8 px-0"
                disabled={!canPreview}
                aria-label={t("account.chatDoneSound.preview")}
                title={t("account.chatDoneSound.preview")}
                onClick={() => void preview(id)}
                data-chat-done-sound-preview={id}
              >
                <Play size={16} />
              </Button>
            </div>
          );
        })}
      </div>
      <div className="flex h-9 min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm text-dim" title={user.chatDoneSoundName ?? undefined}>
          {user.chatDoneSoundName ?? t("account.chatDoneSound.custom")}
        </span>
        <Button type="button" variant="plain" size="sm" className="h-8" disabled={busy} onClick={() => void upload()} data-chat-done-sound-upload>
          <Upload size={16} />
          {user.chatDoneSoundName ? t("account.chatDoneSound.replace") : t("account.chatDoneSound.upload")}
        </Button>
        {user.chatDoneSoundUrl && (
          <Button
            type="button"
            variant="plain"
            size="sm"
            className="h-8 w-8 px-0"
            aria-label={t("account.chatDoneSound.remove")}
            title={t("account.chatDoneSound.remove")}
            onClick={() => void remove()}
            data-chat-done-sound-remove
          >
            <Trash2 size={16} />
          </Button>
        )}
      </div>
      {error != null && (
        <p role="alert" className="text-xs text-bad">
          {error instanceof Error ? error.message : String(error)}
        </p>
      )}
    </div>
  );
}
