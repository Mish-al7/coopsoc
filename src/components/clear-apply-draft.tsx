"use client";

import { useEffect } from "react";
import { clearDraft } from "@/lib/form-draft";
import { FILE_SLOTS } from "@/lib/validation";

/** Rendered after a successful submit: the in-tab draft of the form is no longer needed. */
export function ClearApplyDraft({ draftKey }: { draftKey: string }) {
  useEffect(() => {
    clearDraft(draftKey, [...FILE_SLOTS, "payment"]);
  }, [draftKey]);
  return null;
}
