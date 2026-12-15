/* Shared Run / IDE attachment ingestion. These are upload limits, independent
 * of the provider's vision budget. Thumbnail layout never changes the bytes. */
(() => {
  "use strict";
  const maxCount = 12, maxBytes = 4 * 1024 * 1024, maxTotal = 12 * 1024 * 1024;
  const queues = new WeakMap();
  const valid = /^image\/(?:png|jpe?g|gif|webp)$/i;

  function pastedImages(event) {
    if (event.defaultPrevented) return [];
    const clipboard = event.clipboardData;
    // The same paste commonly appears in both files and items. Pick one
    // representation, so distinct equal-size screenshots still survive.
    let files = Array.from(clipboard?.files || []).filter(file => valid.test(file.type));
    if (!files.length) {
      files = Array.from(clipboard?.items || [])
        .filter(item => item.kind === "file" && valid.test(item.type))
        .map(item => item.getAsFile()).filter(Boolean);
    }
    if (files.length) {
      event.preventDefault();
      event.stopPropagation();
    }
    return files;
  }

  function encode(canvas, mime, quality) {
    return new Promise((resolve, reject) => canvas.toBlob(
      blob => blob ? resolve(blob) : reject(new Error("Cannot encode this image. Try a smaller crop.")),
      mime, quality,
    ));
  }

  async function fitUpload(bitmap, mime) {
    // Limit canvas memory even with very large panoramas. Always resample
    // the source rather than recompressing an already lossy intermediate.
    const { width, height } = bitmap;
    let scale = Math.min(1, Math.sqrt(4_000_000 / (width * height)), 8192 / Math.max(width, height));
    const canvas = document.createElement("canvas");
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Cannot resize this image. Try a smaller crop.");
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        // Prefer lossless screenshots. If PNG still exceeds the cap, WebP
        // keeps the alpha channel instead of flattening on white or black.
        const type = mime === "image/jpeg" ? "image/jpeg" : "image/webp";
        let blob = mime === "image/png" ? await encode(canvas, "image/png") : null;
        if (!blob || blob.size > maxBytes) blob = await encode(canvas, type, 0.92);
        if (blob.size > maxBytes) blob = await encode(canvas, type, 0.82);
        if (blob.size <= maxBytes) return { blob, width: canvas.width, height: canvas.height };
        scale *= Math.min(0.90, Math.sqrt(maxBytes / blob.size) * 0.97);
      }
      throw new Error("Image still exceeds 4 MiB. Try a smaller crop.");
    } finally {
      canvas.width = canvas.height = 0;
    }
  }

  async function prepare(file) {
    if (!valid.test(file?.type)) throw new Error("Choose a PNG, JPEG, WebP or GIF.");
    if (!file.size) throw new Error("The image is empty.");
    const originalMime = file.type.toLowerCase().replace(/^image\/jpg$/, "image/jpeg");
    const bitmap = await createImageBitmap(file);
    const original = `${bitmap.width} × ${bitmap.height}`;
    let blob = file, mime = originalMime, name = file.name || "paste." + mime.slice(6);
    let note = `${original} · original bytes`;
    const downsized = file.size > maxBytes;
    try {
      if (downsized) {
        const scaled = await fitUpload(bitmap, mime);
        blob = scaled.blob;
        mime = blob.type;
        const suffix = mime === "image/jpeg" ? "jpg" : mime.slice(6);
        name = name.replace(/\.(?:png|jpe?g|gif|webp)$/i, "") + "." + suffix;
        note = `${original} → ${scaled.width} × ${scaled.height} ${suffix.toUpperCase()} to fit 4 MiB`;
        if (originalMime !== "image/jpeg") note += " · still frame with transparency preserved";
      }
    } finally {
      bitmap.close();
    }
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("Could not read " + name));
      reader.readAsDataURL(blob);
    });
    const data = dataUrl.slice(dataUrl.indexOf(",") + 1);
    return { name, mime, data, previewUrl: mime === file.type || downsized ? dataUrl : `data:${mime};base64,${data}`,
      originalBytes: file.size, bytes: blob.size, note, downsized, spent: false };
  }

  function limitError(images) {
    if (images.length > maxCount) return "Attach up to 12 images per run.";
    const bytes = images.reduce((sum, image) => sum + (image.bytes ??
      Math.floor(image.data.length * 3 / 4) - (image.data.endsWith("==") ? 2 : image.data.endsWith("=") ? 1 : 0)), 0);
    return bytes > maxTotal ? "Selected images exceed 12 MiB. Remove an image or use a smaller crop." : "";
  }

  // Serialize batches per composer. FileList must be copied synchronously
  // before the file input is cleared or the paste/drop event returns.
  function add(files, images, render, warn, notice) {
    const list = Array.from(files || []).filter(f => /^image\//i.test(f.type));
    if (!list.length) return Promise.resolve();
    const previous = queues.get(images) || Promise.resolve();
    const batch = previous.then(async () => {
      for (const file of list) {
        if (images.length >= maxCount) {
          warn("Up to 12 images can be attached. Remove a thumbnail to add another.");
          break;
        }
        try {
          const image = await prepare(file);
          const error = limitError([...images.filter(a => !a.spent), image]);
          if (error) { warn(error); continue; }
          images.push(image);
          if (image.downsized) notice(image.note);
        } catch (error) {
          warn(error.message || String(error));
        }
      }
      render();
    }).finally(() => {
      if (queues.get(images) === batch) queues.delete(images);
    });
    queues.set(images, batch);
    return batch;
  }

  window.ClaspAttachments = Object.freeze({ maxCount, pastedImages, prepare, limitError, add,
    busy: images => queues.has(images) });
})();
