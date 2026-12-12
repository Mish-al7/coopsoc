"use client";

import { useEffect } from "react";
import { reportClientError } from "@/lib/report-error";

/**
 * Reports errors that don't reach an error page — e.g. thrown inside a click handler or a
 * photo being processed — so they show up in the "clienterrors" collection too.
 */
export function ErrorReporter() {
  useEffect(() => {
    const onError = (e: ErrorEvent) => reportClientError("window", e.error ?? e.message, { src: e.filename ?? "", line: e.lineno ?? 0 });
    const onRejection = (e: PromiseRejectionEvent) => reportClientError("promise", e.reason);
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);
  return null;
}
