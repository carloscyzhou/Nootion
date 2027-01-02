import { Component, type ErrorInfo, type ReactNode } from "react";
import { CircleAlert, RotateCw } from "lucide-react";
import { t } from "@nootion/shared";

const CHUNK_ERROR_RE = /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i;

export function isChunkLoadError(error: unknown): boolean {
  const msg = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "");
  return CHUNK_ERROR_RE.test(msg);
}

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Changing this key (e.g. current pathname + search) automatically clears a caught error. */
  resetKey?: string;
  /** "app" fills the viewport; "route" fills the current tab/pane so the sidebar stays usable. */
  scope?: "app" | "route";
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error ?? "Unknown error")) };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[ErrorBoundary]", error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private retry = () => {
    this.setState({ error: null });
  };

  private reload = () => {
    window.location.reload();
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const chunkError = isChunkLoadError(error);
    const scope = this.props.scope ?? "route";
    const wrapperClass =
      scope === "app"
        ? "flex min-h-screen w-full items-center justify-center bg-canvas p-6 text-ink"
        : "flex h-full min-h-64 w-full items-center justify-center bg-canvas p-6 text-ink";

    return (
      <div className={wrapperClass} role="alert" data-error-boundary={scope}>
        <div className="w-full max-w-md rounded-xl border border-line bg-card p-6">
          <div className="flex items-start gap-3">
            <CircleAlert size={18} className="mt-0.5 shrink-0 text-bad" aria-hidden />
            <div className="min-w-0 flex-1 space-y-1.5">
              <h2 className="text-base font-semibold text-ink">
                {chunkError ? t("errorBoundary.chunkTitle") : t("errorBoundary.title")}
              </h2>
              <p className="text-sm text-dim [overflow-wrap:anywhere]">
                {chunkError ? t("errorBoundary.chunkHint") : error.message || t("errorBoundary.unknown")}
              </p>
            </div>
          </div>
          <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
            {!chunkError && (
              <button
                type="button"
                onClick={this.retry}
                className="inline-flex h-9 items-center justify-center rounded-lg border border-line bg-card px-3 text-sm font-medium text-ink transition-colors hover:bg-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                data-error-retry
              >
                {t("errorBoundary.retry")}
              </button>
            )}
            <button
              type="button"
              onClick={this.reload}
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg bg-accent px-3 text-sm font-medium text-accent-fg transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              data-error-reload
            >
              <RotateCw size={15} className="shrink-0" />
              {t("errorBoundary.reload")}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
