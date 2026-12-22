import { t, type MessageKey } from "@nootion/shared";
import { api } from "./api";
import { ask as askFirst, tell } from "./confirm";

/**
 * Deletes an attached file for good, after asking: the stored file, and what shows it in `pageId` (its blocks, its
 * file cells), which the server takes out. Refused while anything else shows it: the server's message says where.
 * Resolves true once deleted.
 */
export async function deleteFile(id: string, pageId: string, ask: { name?: string | null; confirm: MessageKey }): Promise<boolean> {
  const name =
    ask.name ||
    (await api<{ attachment: { filename: string } }>(`/attachments/${id}/info`).then(
      (r) => r.attachment.filename,
      () => "",
    ));
  if (!(await askFirst(t(ask.confirm, { name: name || "…" })))) return false;
  try {
    await api(`/attachments/${id}?page=${encodeURIComponent(pageId)}`, { method: "DELETE" });
    return true;
  } catch (err) {
    tell(err instanceof Error ? err.message : String(err));
    return false;
  }
}
