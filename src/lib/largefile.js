// Stream-to-disk receiving for large files, using the File System Access API.
// When a big file comes in, we write each chunk straight to a file the user
// picks on their disk — so memory usage stays flat no matter how large the file
// is (a 500 GB video never has to fit in RAM). Older/mobile browsers that lack
// the API fall back to buffering in memory (see mesh.js), which is fine for
// moderate sizes but is why the main PC receivers want a Chromium browser.

// True when this browser can stream a download straight to disk.
export function canStreamToDisk() {
  return typeof window !== "undefined" && typeof window.showSaveFilePicker === "function";
}

// Ask the user where to save, then open a writable stream to that file. MUST be
// called from inside a user gesture (a click) — the save picker requires one.
// Returns { handle, writable }, or throws if the user cancels the picker.
export async function openSaveStream(suggestedName) {
  const handle = await window.showSaveFilePicker({
    suggestedName: suggestedName || "download",
  });
  const writable = await handle.createWritable();
  return { handle, writable };
}

// Re-open a file handle that was saved from a previous session (after a reload
// or restart) so a transfer can carry on. Permission is NOT remembered across a
// restart, so this re-requests it — which requires a user gesture, so it must
// be called from a click. Returns { writable, size }, where size is how many
// bytes are already on disk — exactly the byte to resume from. keepExistingData
// means the bytes already written are preserved, not truncated.
export async function reopenForResume(handle) {
  const opts = { mode: "readwrite" };
  let perm = await handle.queryPermission(opts);
  if (perm !== "granted") perm = await handle.requestPermission(opts);
  if (perm !== "granted") throw new Error("permission denied");
  const file = await handle.getFile();
  const size = file.size;
  const writable = await handle.createWritable({ keepExistingData: true });
  return { writable, size };
}

// Delete the partial file a discarded transfer left on disk, so the user is
// never left with a half-written file sitting under its real name looking
// complete. Prefers a real delete; if the browser can't, empties the file to 0
// bytes so it can't masquerade as a finished download. Best-effort either way.
export async function removeFile(handle) {
  if (!handle) return;
  try {
    if (typeof handle.remove === "function") {
      await handle.remove();
      return;
    }
  } catch {
    /* fall through to truncate */
  }
  try {
    const writable = await handle.createWritable();
    await writable.truncate(0);
    await writable.close();
  } catch {
    /* ignore — nothing more we can do */
  }
}
