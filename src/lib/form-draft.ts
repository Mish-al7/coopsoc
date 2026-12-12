// Keeps an unsent application form in the browser tab, so nothing is lost when a phone
// closes and reloads the page (common after opening the camera on low-memory phones).
//
// sessionStorage on purpose: it survives a reload of the same tab but is wiped when the
// tab is closed, so Aadhaar / bank details don't stay behind on a shared phone.
// Every access is wrapped: private mode or a full quota just means no draft.

const PREFIX = "coopsoc:draft:";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type DraftText = { values: Record<string, string>; sameAddress: boolean; savedAt: number };
export type Draft = { text: DraftText | null; files: Record<string, File>; extras: File[] };

const k = (key: string, part: string) => `${PREFIX}${key}:${part}`;

function get(name: string): string | null {
  try {
    return sessionStorage.getItem(name);
  } catch {
    return null;
  }
}
function set(name: string, value: string): boolean {
  try {
    sessionStorage.setItem(name, value);
    return true;
  } catch {
    return false; // quota full / storage blocked
  }
}
function remove(name: string) {
  try {
    sessionStorage.removeItem(name);
  } catch {
    /* ignore */
  }
}

function toDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

async function fromDataUrl(dataUrl: string, name: string): Promise<File | null> {
  try {
    const blob = await (await fetch(dataUrl)).blob();
    return new File([blob], name, { type: blob.type || "image/jpeg" });
  } catch {
    return null;
  }
}

export function saveDraftText(key: string, values: Record<string, string>, sameAddress: boolean) {
  set(k(key, "text"), JSON.stringify({ values, sameAddress, savedAt: Date.now() } satisfies DraftText));
}

/** Store (or forget, with null) one picked photo. Photos are already compressed (~150–300 KB). */
export async function saveDraftPhoto(key: string, slot: string, file: File | null) {
  if (!file) return remove(k(key, `photo:${slot}`));
  try {
    if (!set(k(key, `photo:${slot}`), await toDataUrl(file))) remove(k(key, `photo:${slot}`));
  } catch {
    /* unreadable file: skip */
  }
}

export async function saveDraftExtras(key: string, files: File[]) {
  try {
    const urls = await Promise.all(files.map(toDataUrl));
    if (!set(k(key, "extra"), JSON.stringify(urls))) remove(k(key, "extra"));
  } catch {
    /* skip */
  }
}

export async function loadDraft(key: string, slots: readonly string[]): Promise<Draft> {
  const empty: Draft = { text: null, files: {}, extras: [] };
  const raw = get(k(key, "text"));
  let text: DraftText | null = null;
  try {
    text = raw ? (JSON.parse(raw) as DraftText) : null;
  } catch {
    text = null;
  }
  if (text && Date.now() - text.savedAt > MAX_AGE_MS) {
    clearDraft(key, slots);
    return empty;
  }

  const files: Record<string, File> = {};
  for (const slot of slots) {
    const url = get(k(key, `photo:${slot}`));
    const f = url && (await fromDataUrl(url, `${slot}.jpg`));
    if (f) files[slot] = f;
  }
  let extras: File[] = [];
  try {
    const urls = JSON.parse(get(k(key, "extra")) || "[]") as string[];
    extras = (await Promise.all(urls.map((u, i) => fromDataUrl(u, `extra-${i}.jpg`)))).filter((f): f is File => !!f);
  } catch {
    extras = [];
  }
  return { text, files, extras };
}

export function clearDraft(key: string, slots: readonly string[]) {
  remove(k(key, "text"));
  remove(k(key, "extra"));
  for (const slot of slots) remove(k(key, `photo:${slot}`));
}

export function hasDraft(key: string): boolean {
  return !!get(k(key, "text"));
}
