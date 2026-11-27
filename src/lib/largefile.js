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
