import { t } from "@nootion/shared";
import { ApiError } from "../lib/api";

const GITHUB_ERRORS = [
  "github_bad_token",
  "github_not_found",
  "github_forbidden",
  "github_limited",
  "github_unreachable",
  "github_conflict",
  "github_read_only",
  "github_no_token",
  "github_token_no_repo",
] as const;
/** What went wrong with GitHub, in the person's language (the server's words otherwise). */
export function githubError(e: unknown): string | null {
  if (!e) return null;
  if (e instanceof ApiError && (GITHUB_ERRORS as readonly string[]).includes(e.code)) return t(`github.error.${e.code as (typeof GITHUB_ERRORS)[number]}`);
  return e instanceof Error ? e.message : String(e);
}
