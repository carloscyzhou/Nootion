import { useQuery } from "@tanstack/react-query";
import type { SkillsResponse } from "@nootion/shared";
import { api } from "../lib/api";

export const SKILLS_QUERY_KEY = ["skills"] as const;

/** Installed skills of the signed-in person, for the skills dialog and `@` picker. */
export function useInstalledSkills(enabled = true) {
  return useQuery({
    queryKey: SKILLS_QUERY_KEY,
    queryFn: () => api<SkillsResponse>("/skills"),
    enabled,
    staleTime: 60_000,
  });
}
