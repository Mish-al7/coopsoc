// Browser-side: shrink phone photos (often 4–8 MB) to ~150–300 KB before upload.
// Kept small on purpose: Vercel caps one request at 4.5 MB and a form can carry 11 photos.
//
// Memory matters on phones: a 12 MP camera photo decoded at full size takes ~48 MB, and
// low-memory Android phones then close the browser page (the form looks like it "crashed").
// So big photos are decoded straight to the target size when the browser supports it.

const BIG_FILE = 1.5 * 1024 * 1024; // camera photos are above this; small images decode as-is

async function decode(file: File, max: number): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === "function") {
    if (file.size > BIG_FILE) {
      try {
        // Width-only resize keeps the aspect ratio; portrait photos come out a bit taller than
        // `max` and are scaled down once more on the canvas. ~9 MB instead of ~48 MB.
        return await createImageBitmap(file, { imageOrientation: "from-image", resizeWidth: max, resizeQuality: "high" });
      } catch {
        /* older browsers reject the resize options: fall through */
      }
    }
    try {
      return await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
      /* fall through to <img> */
    }
  }
  // Fallback for browsers without createImageBitmap (or that can't decode this way).
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function compressImage(file: File, max = 1280, quality = 0.8): Promise<File> {
  if (!file.type.startsWith("image/")) return file;
  try {
    const src = await decode(file, max);
    const sw = "naturalWidth" in src ? src.naturalWidth : src.width;
    const sh = "naturalHeight" in src ? src.naturalHeight : src.height;
    const scale = Math.min(1, max / Math.max(sw, sh));
    const w = Math.round(sw * scale);
    const h = Math.round(sh * scale);
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(src, 0, 0, w, h);
    if ("close" in src) src.close();
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", quality));
    // Free the canvas pixels right away instead of waiting for garbage collection.
    canvas.width = 0;
    canvas.height = 0;
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg" });
  } catch {
    return file; // the server re-encodes anyway
  }
}
