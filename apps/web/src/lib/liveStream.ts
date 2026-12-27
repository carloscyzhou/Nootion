/** The server says it is there every 25 s: past this, the connection is dead even if the browser hasn't noticed. */
const SILENT_MS = 70_000;
const CHECK_MS = 15_000;
/** Out of sight for less than this, nothing worth asking for again was missed. */
const AWAY_MS = 30_000;
const RETRY_MS = [2_000, 5_000, 10_000, 30_000];

interface Handlers {
  onEvent: (data: string) => void;
  /** What was missed while the stream was lost has to be asked for. */
  onCatchUp: () => void;
  /** Whether the server answers (asked before catching up without a stream). */
  reachable: () => Promise<boolean>;
}

/**
 * The server's event stream, kept alive. A browser's EventSource gives up for good on an answer that isn't a stream
 * (the proxy's 502 while the server restarts), and doesn't see a connection lost during sleep or a change of network:
 * it is opened again in both cases. Where a proxy holds the stream back, the changes are asked for every so often.
 */
export function keepLive(url: string, { onEvent, onCatchUp, reachable }: Handlers): () => void {
  let source: EventSource;
  let heard = Date.now();
  let hiddenAt: number | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let first = true;
  let stopped = false;

  function connect() {
    clearTimeout(retry);
    source?.close();
    const s = new EventSource(url);
    source = s;
    heard = Date.now();
    const alive = () => {
      heard = Date.now();
      failures = 0;
    };
    s.onopen = () => {
      alive();
      if (!first) onCatchUp();
      first = false;
    };
    s.onmessage = (e) => {
      alive();
      onEvent(e.data as string);
    };
    s.addEventListener("ping", alive);
    s.onerror = () => {
      first = false;
      // Otherwise the browser is trying again by itself.
      if (s !== source || s.readyState !== EventSource.CLOSED) return;
      clearTimeout(retry);
      retry = setTimeout(connect, RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]);
    };
  }

  const check = () => {
    if (document.visibilityState === "hidden" || Date.now() - heard < SILENT_MS) return;
    first = false;
    connect();
    void reachable().then((ok) => ok && !stopped && onCatchUp());
  };
  const onVisible = () => {
    if (document.visibilityState === "hidden") {
      hiddenAt = Date.now();
      return;
    }
    const away = hiddenAt === null ? 0 : Date.now() - hiddenAt;
    hiddenAt = null;
    if (Date.now() - heard >= SILENT_MS) check();
    else if (away >= AWAY_MS) void reachable().then((ok) => ok && !stopped && onCatchUp());
  };
  const onOnline = () => {
    first = false;
    connect();
  };

  connect();
  const timer = setInterval(check, CHECK_MS);
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("online", onOnline);
  return () => {
    stopped = true;
    clearInterval(timer);
    clearTimeout(retry);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("online", onOnline);
    source.close();
  };
}
