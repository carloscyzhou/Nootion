import { z } from "zod";
import { passwordSchema } from "./auth.js";

/** How the server sends e-mail, set by administrators. */
export const MAIL_PROVIDERS = ["smtp", "resend"] as const;
export type MailProvider = (typeof MAIL_PROVIDERS)[number];

export const mailSettingsInput = z.object({
  provider: z.enum(MAIL_PROVIDERS),
  /**
   * The sender: a name ("Nootion"), sent from the SMTP username's address, or a name and an address
   * ("Nootion <nootion@example.com>"). See `senderOf`.
   */
  from: z.string().trim().min(1).max(200),
  smtp: z
    .object({
      host: z.string().trim().min(1).max(200),
      port: z.number().int().min(1).max(65535).default(587),
      /** "tls": encrypted from the start (port 465). "starttls": upgraded (587). "none": plain (tests, local relays). */
      security: z.enum(["tls", "starttls", "none"]).default("starttls"),
      user: z.string().max(200).default(""),
      /** Left out: the saved one is kept. */
      password: z.string().max(500).optional(),
    })
    .optional(),
  /** Resend's API key; left out: the saved one is kept. */
  resendKey: z.string().max(500).optional(),
});
export type MailSettingsInput = z.infer<typeof mailSettingsInput>;

/**
 * The "From" of the e-mails: `from` as given when it holds an address, else that name with the SMTP username's
 * address (most services only send from the account signed in). Null when there is no address to use.
 */
export function senderOf(from: string, smtpUser?: string | null): string | null {
  const f = from.trim();
  if (f.includes("@")) return f;
  const user = (smtpUser ?? "").trim();
  if (!user.includes("@")) return null;
  return f ? `"${f.replace(/["\\]/g, "")}" <${user}>` : user;
}

/** The settings as shown to administrators: secrets are never sent back. */
export interface MailSettings {
  provider: MailProvider;
  from: string;
  smtp: { host: string; port: number; security: "tls" | "starttls" | "none"; user: string } | null;
  hasSecret: boolean;
}

/** Kinds of e-mail each user can turn off. */
export const EMAIL_KINDS = ["reminders", "mentions", "replies", "shares", "comments"] as const;
export type EmailKind = (typeof EMAIL_KINDS)[number];
export type EmailPrefs = Record<EmailKind, boolean>;
export const emailPrefsInput = z.object(Object.fromEntries(EMAIL_KINDS.map((k) => [k, z.boolean()])) as Record<EmailKind, z.ZodBoolean>).partial();

/** The daily digest e-mail (upcoming events, dated to-dos, the day's changes): its hour in the person's time zone. */
export interface DigestSetting {
  hour: number;
  /** 0 when left out (digests set before minutes could be chosen). */
  minute?: number;
  tz: string;
  /** On Mondays, a look back at last week too. */
  weekly?: boolean;
}
const timeZone = z
  .string()
  .max(100)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  });
export const digestInput = z.object({
  digest: z
    .object({ hour: z.number().int().min(0).max(23), minute: z.number().int().min(0).max(59).optional(), tz: timeZone, weekly: z.boolean().optional() })
    .nullable(),
});
export const digestTestInput = z.object({ tz: timeZone });

export const forgotPasswordInput = z.object({ email: z.string().trim().email().max(320) });
export const resetPasswordInput = z.object({ token: z.string().min(10).max(200), password: passwordSchema });
