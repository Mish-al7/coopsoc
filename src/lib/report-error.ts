// Browser-side: send a short error report to /api/client-error so problems that only happen
// on members' phones can be seen by the office. Never sends form contents — only the error
// text, where it happened and which browser.

const sent = new Set<string>();
const MAX_PER_PAGE = 5;

export type ErrorKind = "boundary" | "global-boundary" | "window" | "promise" | "page-killed" | "action";

export function reportClientError(kind: ErrorKind, error: unknown, extra?: Record<string, string | number | boolean>) {
  try {
    const e = error instanceof Error ? error : null;
    const message = (e?.message ?? String(error ?? "")).slice(0, 500);
    const key = `${kind}:${message}`;
    if (sent.has(key) || sent.size >= MAX_PER_PAGE) return;
    sent.add(key);
    const body = JSON.stringify({
      kind,
      message,
      name: e?.name,
      stack: e?.stack?.slice(0, 2000),
      digest: (error as { digest?: string } | null)?.digest,
      path: location.pathname,
      ua: navigator.userAgent,
      screen: `${screen.width}x${screen.height}`,
      mem: (navigator as { deviceMemory?: number }).deviceMemory,
      extra,
    });
    // sendBeacon survives the page being closed/reloaded right after the error.
    const ok = navigator.sendBeacon?.("/api/client-error", new Blob([body], { type: "application/json" }));
    if (!ok) void fetch("/api/client-error", { method: "POST", body, headers: { "Content-Type": "application/json" }, keepalive: true });
  } catch {
    /* reporting must never break the page */
  }
}
