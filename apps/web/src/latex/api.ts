import { useQuery } from "@tanstack/react-query";
import type {
  LatexCompile,
  LatexCompiler,
  LatexFile,
  LatexFileDiff,
  LatexPdfPlace,
  LatexProject,
  LatexProjectResponse,
  LatexVersion,
} from "@nootion/shared";
import { api, ApiError } from "../lib/api";

export const latexKeys = {
  project: (pageId: string) => ["latex", "project", pageId] as const,
  file: (pageId: string, path: string) => ["latex", "file", pageId, path] as const,
  compileLog: (pageId: string, compileId: string) => ["latex", "compile", pageId, compileId] as const,
  history: (pageId: string) => ["latex", "history", pageId] as const,
  versionDiff: (pageId: string, versionId: string, toId: string | null) =>
    ["latex", "history-diff", pageId, versionId, toId ?? "current"] as const,
};

export interface LatexFileContent extends LatexFile {
  content: string | null;
}

export function useLatexProject(pageId: string, enabled = true) {
  return useQuery({
    queryKey: latexKeys.project(pageId),
    queryFn: () => api<LatexProjectResponse>(`/latex/${pageId}`),
    enabled: enabled && !!pageId,
  });
}

export function useLatexFile(pageId: string, path: string | null, enabled = true) {
  return useQuery({
    queryKey: latexKeys.file(pageId, path ?? ""),
    queryFn: () =>
      api<{ file: LatexFileContent }>(`/latex/${pageId}/file?path=${encodeURIComponent(path!)}`).then((r) => r.file),
    enabled: enabled && !!pageId && !!path,
  });
}

export function useLatexCompileLog(pageId: string, compileId: string | null, enabled = true) {
  return useQuery({
    queryKey: latexKeys.compileLog(pageId, compileId ?? ""),
    queryFn: () => api<{ compile: LatexCompile; log: string }>(`/latex/${pageId}/compiles/${compileId}`),
    enabled: enabled && !!pageId && !!compileId,
  });
}

export function updateLatexSettings(
  pageId: string,
  patch: Partial<{ mainFile: string; compiler: LatexCompiler; autoCompile: boolean }>,
) {
  return api<{ project: LatexProject }>(`/latex/${pageId}`, { method: "PATCH", body: patch }).then((r) => r.project);
}

export function saveLatexFile(pageId: string, path: string, content: string, baseVersion?: number) {
  return api<{ file: LatexFile }>(`/latex/${pageId}/file`, {
    method: "PUT",
    body: baseVersion === undefined ? { path, content } : { path, content, baseVersion },
  }).then((r) => r.file);
}

export function createLatexFolder(pageId: string, path: string) {
  return api<{ ok: true }>(`/latex/${pageId}/folder`, { method: "POST", body: { path } });
}

export function moveLatexFile(pageId: string, from: string, to: string) {
  return api<{ project: LatexProject; files: LatexFile[] }>(`/latex/${pageId}/move`, {
    method: "POST",
    body: { from, to },
  });
}

export function deleteLatexFile(pageId: string, path: string) {
  return api<{ ok: true }>(`/latex/${pageId}/file?path=${encodeURIComponent(path)}`, { method: "DELETE" });
}

export function compileLatexProject(
  pageId: string,
  input?: Partial<{ mainFile: string; compiler: LatexCompiler }>,
) {
  return api<{ compile: LatexCompile }>(`/latex/${pageId}/compile`, {
    method: "POST",
    body: input ?? {},
    timeoutMs: 120_000,
  }).then((r) => r.compile);
}

async function uploadForm<T>(url: string, file: File): Promise<T> {
  const form = new FormData();
  form.append("file", file, file.name);
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", credentials: "same-origin", body: form });
  } catch {
    throw new ApiError(0, "offline", "Network error");
  }
  const data = res.headers.get("content-type")?.includes("application/json") ? await res.json() : null;
  if (!res.ok) {
    throw new ApiError(res.status, data?.error ?? "error", data?.message ?? `HTTP ${res.status}`);
  }
  return data as T;
}

export function uploadLatexFile(pageId: string, path: string, file: File) {
  return uploadForm<{ file: LatexFile }>(`/api/latex/${pageId}/upload?path=${encodeURIComponent(path)}`, file).then(
    (r) => r.file,
  );
}

export function importLatexZip(pageId: string, file: File, replace = false) {
  return uploadForm<{ imported: number; skipped: string[]; project: LatexProject; files: LatexFile[] }>(
    `/api/latex/${pageId}/import${replace ? "?replace=1" : ""}`,
    file,
  );
}

export function synctexForward(pageId: string, file: string, line: number) {
  return api<{ places: LatexPdfPlace[] }>(
    `/latex/${pageId}/synctex/forward?file=${encodeURIComponent(file)}&line=${line}`,
  ).then((r) => r.places);
}

export function synctexReverse(pageId: string, page: number, x: number, y: number) {
  return api<{ source: { file: string; line: number } | null }>(
    `/latex/${pageId}/synctex/reverse?page=${page}&x=${x}&y=${y}`,
  ).then((r) => r.source);
}

export function useLatexVersions(pageId: string, enabled = true) {
  return useQuery({
    queryKey: latexKeys.history(pageId),
    queryFn: () => api<{ versions: LatexVersion[] }>(`/latex/${pageId}/history`).then((r) => r.versions),
    enabled: enabled && !!pageId,
    staleTime: 0,
  });
}

export function useLatexVersionDiff(pageId: string, versionId: string | null, toId: string | null = null, enabled = true) {
  return useQuery({
    queryKey: latexKeys.versionDiff(pageId, versionId ?? "", toId),
    queryFn: () => {
      const q = toId ? `?to=${encodeURIComponent(toId)}` : "";
      return api<{ files: LatexFileDiff[] }>(`/latex/${pageId}/history/${versionId}/diff${q}`).then((r) => r.files);
    },
    enabled: enabled && !!pageId && !!versionId,
  });
}

export function createLatexSnapshot(pageId: string) {
  return api<{ version: LatexVersion; versions: LatexVersion[] }>(`/latex/${pageId}/history`, {
    method: "POST",
    body: {},
  });
}

export function restoreLatexVersionApi(pageId: string, versionId: string) {
  return api<{ project: LatexProject; files: LatexFile[] }>(`/latex/${pageId}/history/${versionId}/restore`, {
    method: "POST",
    body: {},
  });
}

export const latexRawUrl = (pageId: string, path: string) =>
  `/api/latex/${pageId}/raw?path=${encodeURIComponent(path)}`;

export const latexExportUrl = (pageId: string) => `/api/latex/${pageId}/export`;

export const latexPdfUrl = (pageId: string, compileId?: string | null) =>
  `/api/latex/${pageId}/pdf${compileId ? `?v=${encodeURIComponent(compileId)}` : ""}`;

export const latexPdfDownloadUrl = (pageId: string) => `/api/latex/${pageId}/pdf?download=1`;
