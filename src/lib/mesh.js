import Peer from "peerjs";
import {
  getSelf,
  getDevices,
  upsertDevice,
  removeDevice,
  getRules,
  getActiveRules,
  mergeRules,
  upsertRule,
  getPairingSecret,
  newPairingSecret,
} from "./identity.js";
import { canStreamToDisk, openSaveStream, reopenForResume, removeFile } from "./largefile.js";
import { saveTransfer, listTransfers, deleteTransfer } from "./resume-store.js";

// The mesh keeps a live connection to every paired device that's currently
// online, re-connecting automatically. It also relays items along the chains
// (forwarding rules) you've defined. No server holds any data — the PeerJS
// public broker is used only to introduce two devices.

const ICE_CONFIG = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    // Free public TURN relay (best-effort). When two devices can't reach each
    // other directly — strict Wi-Fi, mobile data, symmetric NAT — the data is
    // relayed through TURN instead of failing. For guaranteed reliability,
    // swap these for your own credentials (Metered.ca free tier or Cloudflare).
    { urls: "turn:openrelay.metered.ca:80", username: "openrelayproject", credential: "openrelayproject" },
    { urls: "turn:openrelay.metered.ca:443", username: "openrelayproject", credential: "openrelayproject" },
    { urls: "turn:openrelay.metered.ca:443?transport=tcp", username: "openrelayproject", credential: "openrelayproject" },
  ],
};

const CHUNK_SIZE = 64 * 1024;
const HIGH_WATER = 8 * 1024 * 1024;
const LOW_WATER = 1 * 1024 * 1024;
const RECONNECT_MS = 4000;
// Files larger than this use the resumable, stream-to-disk "large transfer"
// path (handshake + offsets + disk writes). Smaller ones use the simple instant
// in-memory path so text, screenshots and small files still arrive with no
// prompt and keep an inline preview.
const LARGE_THRESHOLD = 50 * 1024 * 1024; // 50 MB
// How often a receiving file is flushed to the real file on disk. The File
// System Access API buffers writes in a swap file and only commits them on
// close(), so we close-and-reopen every so often — otherwise a crash would
// leave the on-disk file empty and "resume" would restart from zero. This also
// bounds how much progress a crash can cost to one interval.
const COMMIT_INTERVAL = 128 * 1024 * 1024; // 128 MB

// Options for `new Peer(...)`. If VITE_PEER_HOST is set we use our own signaling
// server (reliable); otherwise we fall back to the public PeerJS cloud.
function peerOptions() {
  const host = import.meta.env.VITE_PEER_HOST;
  if (host) {
    return {
      host,
      port: Number(import.meta.env.VITE_PEER_PORT) || 443,
      path: import.meta.env.VITE_PEER_PATH || "/rtc",
      secure: import.meta.env.VITE_PEER_SECURE !== "false",
      config: ICE_CONFIG,
    };
  }
  return { config: ICE_CONFIG };
}

function uuid() {
  return crypto.randomUUID();
}

export function createMesh({ onItem, onProgress, onChange, onPaired, onLog, onIncoming }) {
  const self = getSelf();
  let peer = null; // (re)created by startPeer(); may be rebuilt to reclaim our id

  const conns = new Map(); // deviceId -> open DataConnection
  const assembling = new Map(); // fileId -> { meta, chunks, received } (small files)
  const incoming = new Map(); // transferId -> large-file receive state
  const outgoing = new Map(); // transferId -> large-file send state
  const seen = []; // recent msgIds (loop/dedupe guard)
  const seenSet = new Set();
  let reconnectTimer = null;
  let restartTimer = null;
  let destroyed = false;
  let brokerReady = false;
  let wakeLock = null; // screen wake lock held while a big transfer is running
  const pendingJoins = []; // pairing payloads waiting for the peer to open

  const notify = () => onChange && onChange();
  const log = (msg) => onLog && onLog(msg); // human-readable diagnostics line

  function rememberSeen(msgId) {
    if (!msgId) return;
    seenSet.add(msgId);
    seen.push(msgId);
    if (seen.length > 5000) seenSet.delete(seen.shift());
  }

  function statuses() {
    const map = {};
    for (const d of getDevices()) map[d.id] = conns.has(d.id);
    return map;
  }

  function connDeviceId(conn) {
    for (const [id, c] of conns) if (c === conn) return id;
    return null;
  }

  function openConns() {
    return [...conns.values()].filter((c) => c && c.open);
  }

  function deviceName(id) {
    const d = getDevices().find((x) => x.id === id);
    return d ? d.name : "A device";
  }

  // --- Connection lifecycle -------------------------------------------------

  function attachConn(conn, pairPayload) {
    if (pairPayload) conn._pairPayload = pairPayload;

    conn.on("open", () => {
      if (conn._pairPayload) {
        // We are joining someone: ask to pair.
        log("pairing: channel open — sending request");
        conn.send({ t: "pair", id: self.id, name: self.name, secret: conn._pairPayload.secret });
        return;
      }
      // Normal connect to a known device: say hello with our shared secret.
      const dev = getDevices().find((d) => d.id === conn.peer);
      conn.send({ t: "hello", id: self.id, name: self.name, secret: dev ? dev.secret : null });
    });

    conn.on("data", (msg) => onConnData(conn, msg));

    conn.on("close", () => {
      const id = connDeviceId(conn);
      if (id) conns.delete(id);
      notify();
    });
    conn.on("error", () => {
      const id = connDeviceId(conn);
      if (id) conns.delete(id);
      notify();
    });
  }

  function onConnData(conn, msg) {
    if (!msg || typeof msg !== "object") return;

    // A known device introduced itself: verify the shared secret, then trust it.
    if (msg.t === "hello") {
      const dev = getDevices().find((d) => d.id === msg.id);
      if (!dev) return; // unknown — ignore unless it pairs
      if (dev.secret && msg.secret !== dev.secret) {
        conn.close();
        return;
      }
      conns.set(dev.id, conn);
      if (msg.name && msg.name !== dev.name) upsertDevice({ id: dev.id, name: msg.name });
      conn.send({ t: "rules", rules: getRules() }); // share chain state
      log(`connected to ${msg.name || dev.name}`);
      resumeIncomingFrom(dev.id); // pick up any interrupted large transfer
      notify();
      return;
    }

    // Someone scanned our QR and wants to pair.
    if (msg.t === "pair") {
      const secret = getPairingSecret();
      if (!secret) {
        log("pairing: request came in but no code is active here");
        conn.close();
        return;
      }
      if (msg.secret !== secret) {
        log("pairing: request rejected — code didn't match");
        conn.close();
        return;
      }
      upsertDevice({ id: msg.id, name: msg.name || "Device", secret });
      conns.set(msg.id, conn);
      conn.send({ t: "pair-ok", id: self.id, name: self.name });
      conn.send({ t: "rules", rules: getRules() });
      log(`pairing: linked with ${msg.name || "a device"} ✓`);
      notify();
      onPaired && onPaired(msg.id);
      return;
    }

    // Our pair request was accepted.
    if (msg.t === "pair-ok" && conn._pairPayload) {
      const p = conn._pairPayload;
      upsertDevice({ id: p.id, name: msg.name || p.name || "Device", secret: p.secret });
      conns.set(p.id, conn);
      delete conn._pairPayload;
      log(`pairing: linked with ${msg.name || p.name || "a device"} ✓`);
      notify();
      onPaired && onPaired(p.id);
      return;
    }

    if (msg.t === "rules") {
      mergeRules(msg.rules);
      notify();
      return;
    }

    if (msg.t === "revoke") {
      const id = connDeviceId(conn);
      if (id) {
        removeDevice(id);
        conns.delete(id);
        notify();
      }
      return;
    }

    // A device we trust is introducing us to another device (transitive link).
    // We add that peer with the shared secret it supplies, then connect directly
    // — from here on we reach them without the introducer in the middle.
    if (msg.t === "introduce") {
      const introducerId = connDeviceId(conn);
      if (!introducerId) return; // only trust introductions from a paired device
      const p = msg.peer;
      if (p && p.id && p.id !== self.id) {
        const already = getDevices().some((d) => d.id === p.id);
        upsertDevice({ id: p.id, name: p.name || "Device", secret: p.secret });
        const introName = getDevices().find((d) => d.id === introducerId)?.name || "a device";
        log(`${already ? "re-linked" : "linked"} with ${p.name || "a device"} (introduced by ${introName})`);
        notify();
        if (peer && peer.open && !conns.has(p.id)) {
          attachConn(peer.connect(p.id, { reliable: true }), null);
        }
      }
      return;
    }

    // Anything else is a data message — only accept it from a verified device.
    const fromId = connDeviceId(conn);
    if (!fromId) return;
    handleDataMessage(fromId, msg);
  }

  // --- Receiving + relaying data -------------------------------------------

  function handleDataMessage(fromId, msg) {
    // Large-file transfers are strictly point-to-point: their control messages
    // and chunks are never deduped-dropped (each chunk is unique anyway) and
    // never relayed along chains (you don't fan a 500 GB stream out to a mesh).
    if (msg.t === "file-accept") {
      onFileAccept(fromId, msg);
      return;
    }
    if (msg.t === "file-cancel") {
      onFileCancel(fromId, msg);
      return;
    }
    if (msg.large) {
      onLargeIncoming(fromId, msg);
      return;
    }

    if (msg.msgId) {
      if (seenSet.has(msg.msgId)) return; // already handled (loop guard)
      rememberSeen(msg.msgId);
    }
    deliverLocally(fromId, msg);
    relay(fromId, msg);
  }

  function deliverLocally(fromId, msg) {
    const originName = msg.originName || "A device";
    if (msg.t === "text") {
      onItem &&
        onItem({
          id: uuid(),
          dir: "in",
          from: originName,
          kind: msg.kind || "text",
          content: msg.content,
          at: Date.now(),
        });
    } else if (msg.t === "file-meta") {
      assembling.set(msg.fileId, { meta: msg, chunks: [], received: 0, from: originName });
      onProgress && onProgress({ id: msg.fileId, name: msg.name, progress: 0, dir: "in" });
    } else if (msg.t === "file-chunk") {
      const entry = assembling.get(msg.fileId);
      if (!entry) return;
      entry.chunks.push(msg.data);
      entry.received += msg.data.byteLength;
      const progress = entry.meta.size ? entry.received / entry.meta.size : 0;
      onProgress && onProgress({ id: msg.fileId, name: entry.meta.name, progress, dir: "in" });
    } else if (msg.t === "file-end") {
      const entry = assembling.get(msg.fileId);
      if (!entry) return;
      assembling.delete(msg.fileId);
      const blob = new Blob(entry.chunks, { type: entry.meta.mime });
      onItem &&
        onItem({
          id: msg.fileId,
          dir: "in",
          from: entry.from,
          kind: entry.meta.kind,
          name: entry.meta.name,
          mime: entry.meta.mime,
          size: entry.meta.size,
          blob,
          url: URL.createObjectURL(blob),
          at: Date.now(),
        });
      onProgress && onProgress({ id: msg.fileId, done: true });
    }
  }

  function relay(fromId, msg) {
    const path = msg.path || [];
    const rules = getActiveRules().filter(
      (r) => r.enabled && r.relayId === self.id && r.fromId === fromId
    );
    for (const rule of rules) {
      const target = conns.get(rule.toId);
      if (target && target.open && !path.includes(rule.toId)) {
        target.send({ ...msg, path: [...path, self.id] });
      }
    }
  }

  // --- Large-file receiving (stream to disk, resumable) --------------------

  function incomingList() {
    return [...incoming.values()].map((e) => ({
      transferId: e.transferId,
      from: deviceName(e.fromId),
      name: e.meta.name,
      size: e.meta.size,
      received: e.received,
      status: e.status, // "pending" | "receiving" | "interrupted"
      toMemory: e.toMemory,
      relay: e.relay,
    }));
  }

  function emitIncoming() {
    onIncoming && onIncoming(incomingList());
  }

  async function onLargeIncoming(fromId, msg) {
    if (msg.t === "file-meta") {
      // A new large file is on offer. Don't touch disk yet — surface it to the
      // UI so the user can choose where to save it (that click is the gesture
      // the save-picker needs). An interrupted-then-resumed transfer re-sends
      // meta, so keep any existing progress.
      if (!incoming.has(msg.transferId)) {
        incoming.set(msg.transferId, {
          transferId: msg.transferId,
          fromId,
          meta: msg,
          received: 0,
          writable: null,
          handle: null,
          chunks: null,
          toMemory: false,
          relay: false,
          status: "pending",
        });
      }
      emitIncoming();
      notify();
      return;
    }

    const entry = incoming.get(msg.transferId);
    if (!entry) return;

    if (msg.t === "file-chunk") {
      const offset = msg.offset || 0;
      const data = msg.data;
      if (entry.writable) {
        // Serialise writes for this file (chunks can arrive faster than they're
        // written) and flush to the real file on disk every COMMIT_INTERVAL, so
        // a crash resumes from a real on-disk size rather than from zero.
        entry.writeChain = (entry.writeChain || Promise.resolve()).then(async () => {
          try {
            await entry.writable.write({ type: "write", position: offset, data });
            entry.received = Math.max(entry.received, offset + data.byteLength);
            entry.sinceCommit = (entry.sinceCommit || 0) + data.byteLength;
            if (entry.sinceCommit >= COMMIT_INTERVAL) {
              entry.sinceCommit = 0;
              await entry.writable.close(); // commit buffered bytes to disk
              entry.writable = await entry.handle.createWritable({ keepExistingData: true });
            }
          } catch {
            // A single failed chunk is survivable — positional writes are
            // idempotent, so the sender can re-send it on resume.
          }
        });
      } else if (entry.chunks) {
        entry.chunks.push(data);
        entry.received = Math.max(entry.received, offset + data.byteLength);
      } else {
        return; // not accepted yet; ignore stray chunk
      }
      const progress = entry.meta.size ? entry.received / entry.meta.size : 0;
      onProgress && onProgress({ id: entry.transferId, name: entry.meta.name, progress, dir: "in" });
      return;
    }

    if (msg.t === "file-end") {
      entry.status = "done";
      if (entry.writable) {
        try {
          await (entry.writeChain || Promise.resolve()); // let queued writes finish
          await entry.writable.close();
        } catch {
          /* ignore */
        }
      }
      let blob = null;
      let url = null;
      if (entry.chunks) {
        blob = new Blob(entry.chunks, { type: entry.meta.mime });
        url = URL.createObjectURL(blob);
      }
      onItem &&
        onItem({
          id: entry.transferId,
          dir: "in",
          from: deviceName(entry.fromId),
          kind: entry.meta.kind,
          name: entry.meta.name,
          mime: entry.meta.mime,
          size: entry.meta.size,
          blob,
          url,
          saved: !!entry.handle, // written straight to disk, no object URL needed
          at: Date.now(),
        });
      onProgress && onProgress({ id: entry.transferId, done: true });
      incoming.delete(entry.transferId);
      deleteTransfer(entry.transferId); // finished — drop its durable record
      emitIncoming();
      maybeReleaseWakeLock();
      notify();
      return;
    }
  }

  // On startup, re-surface any large transfer that was interrupted by a reload
  // or restart, so the user can carry it on. We don't touch the file yet — that
  // needs a click to re-grant permission (handled in resumeIncoming).
  async function loadPersisted() {
    const records = await listTransfers();
    let added = false;
    const STALE_MS = 7 * 24 * 60 * 60 * 1000; // forget interrupted transfers after a week
    for (const r of records) {
      if (r.role !== "in" || incoming.has(r.transferId)) continue;
      if (r.updatedAt && Date.now() - r.updatedAt > STALE_MS) {
        deleteTransfer(r.transferId); // too old to still be wanted
        continue;
      }
      incoming.set(r.transferId, {
        transferId: r.transferId,
        fromId: r.fromId,
        meta: { name: r.name, size: r.size, mime: r.mime, kind: r.kind },
        received: 0,
        writable: null,
        handle: r.handle || null,
        chunks: null,
        toMemory: false,
        relay: false,
        status: "interrupted",
      });
      added = true;
    }
    if (added) {
      emitIncoming();
      notify();
    }
  }

  // Carry on an interrupted incoming transfer. Re-opens the partial file (which
  // re-requests permission — hence the click), reads how much is already there,
  // and tells the sender to continue from that byte the moment it's reachable.
  async function resumeIncoming(transferId) {
    const entry = incoming.get(transferId);
    if (!entry || entry.status !== "interrupted") return { ok: false };
    if (!entry.handle) {
      incoming.delete(transferId);
      deleteTransfer(transferId);
      emitIncoming();
      return { ok: false, reason: "nothing left to resume" };
    }
    try {
      const { writable, size } = await reopenForResume(entry.handle);
      entry.writable = writable;
      entry.received = size;
    } catch {
      return { ok: false, reason: "couldn't re-open the file" };
    }
    entry.status = "receiving";
    await requestWakeLock();
    sendAccept(entry); // if the sender is connected right now
    checkRelay(entry.fromId).then((isRelay) => {
      entry.relay = isRelay;
      emitIncoming();
    });
    emitIncoming();
    notify();
    return { ok: true };
  }

  // Called from the UI (a user click) to accept an offered large file. Opens the
  // save location, tells the sender to start, and begins watching the path.
  async function acceptIncoming(transferId) {
    const entry = incoming.get(transferId);
    if (!entry) return { ok: false, reason: "that transfer is no longer offered" };
    if (canStreamToDisk()) {
      try {
        const { handle, writable } = await openSaveStream(entry.meta.name);
        entry.handle = handle;
        entry.writable = writable;
        // Remember this transfer on disk so it survives a reload or restart.
        saveTransfer({
          transferId: entry.transferId,
          role: "in",
          fromId: entry.fromId,
          handle,
          name: entry.meta.name,
          size: entry.meta.size,
          mime: entry.meta.mime,
          kind: entry.meta.kind,
        });
      } catch {
        return { ok: false, reason: "no save location chosen" };
      }
    } else {
      // Fallback for browsers without the File System Access API: buffer in RAM.
      // (Can't be persisted, so these transfers don't survive a restart.)
      entry.chunks = [];
      entry.toMemory = true;
    }
    entry.status = "receiving";
    await requestWakeLock();
    sendAccept(entry);
    checkRelay(entry.fromId).then((isRelay) => {
      entry.relay = isRelay;
      emitIncoming();
    });
    emitIncoming();
    notify();
    return { ok: true };
  }

  function sendAccept(entry) {
    const conn = conns.get(entry.fromId);
    if (conn && conn.open) {
      conn.send({
        t: "file-accept",
        transferId: entry.transferId,
        resumeFrom: entry.received || 0,
      });
    }
  }

  // When a sender reconnects, re-send our accept for any transfer still in
  // flight so it resumes from exactly where it stopped.
  function resumeIncomingFrom(deviceId) {
    for (const entry of incoming.values()) {
      if (entry.fromId === deviceId && entry.status === "receiving") {
        log(`resuming "${entry.meta.name}" from ${Math.round((entry.received / (entry.meta.size || 1)) * 100)}%`);
        sendAccept(entry);
      }
    }
  }

  // --- Sending --------------------------------------------------------------

  function envelope() {
    return { msgId: uuid(), originId: self.id, originName: self.name, path: [self.id] };
  }

  function waitForDrain(targets) {
    return new Promise((resolve) => {
      const check = () => {
        const busy = targets.some((c) => c.dataChannel && c.dataChannel.bufferedAmount > HIGH_WATER);
        if (!busy) return resolve();
        setTimeout(() => {
          const stillBusy = targets.some(
            (c) => c.dataChannel && c.dataChannel.bufferedAmount > LOW_WATER
          );
          stillBusy ? check() : resolve();
        }, 20);
      };
      check();
    });
  }

  // Pick who a send goes to. targetId null/undefined = every connected device
  // (default); a specific id = only that device (must be directly connected).
  function targetsFor(targetId) {
    if (targetId) {
      const c = conns.get(targetId);
      return c && c.open ? [c] : [];
    }
    return openConns();
  }

  function sendText(kind, content, targetId) {
    const targets = targetsFor(targetId);
    const msg = { ...envelope(), t: "text", kind, content };
    for (const c of targets) c.send(msg);
    onItem && onItem({ id: uuid(), dir: "out", from: self.name, kind, content, at: Date.now() });
    return targets.length;
  }

  async function sendFile(file, targetId) {
    const targets = targetsFor(targetId);
    if (!targets.length) return 0;
    const kind = (file.type || "").startsWith("image/") ? "image" : "file";

    // Big files take the resumable, stream-to-disk path.
    if (file.size > LARGE_THRESHOLD) {
      return sendLargeFile(file, kind, targets);
    }

    // Small files: the original instant in-memory path (no handshake, no prompt).
    const fileId = uuid();
    const meta = {
      t: "file-meta",
      fileId,
      name: file.name || "file",
      mime: file.type || "application/octet-stream",
      size: file.size,
      kind,
    };
    for (const c of targets) c.send({ ...envelope(), ...meta });

    onProgress && onProgress({ id: fileId, name: meta.name, progress: 0, dir: "out" });
    let offset = 0;
    while (offset < file.size) {
      const buffer = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
      await waitForDrain(targets);
      for (const c of targets) c.send({ ...envelope(), t: "file-chunk", fileId, data: buffer });
      offset += buffer.byteLength;
      onProgress && onProgress({ id: fileId, name: meta.name, progress: offset / file.size, dir: "out" });
    }
    for (const c of targets) c.send({ ...envelope(), t: "file-end", fileId });
    onProgress && onProgress({ id: fileId, done: true });

    onItem &&
      onItem({
        id: fileId,
        dir: "out",
        from: self.name,
        kind,
        name: file.name,
        mime: file.type,
        size: file.size,
        blob: file,
        url: URL.createObjectURL(file),
        at: Date.now(),
      });
    return targets.length;
  }

  // Offer a large file. We send metadata to each target and then wait: a target
  // only starts getting chunks once it has accepted (chosen a save location).
  // Each target streams independently and resumes on its own after a drop.
  function sendLargeFile(file, kind, targets) {
    const transferId = uuid();
    const out = {
      transferId,
      file,
      kind,
      conns: new Map(), // deviceId -> { offset, running }
    };
    outgoing.set(transferId, out);
    const meta = {
      t: "file-meta",
      large: true,
      transferId,
      name: file.name || "file",
      mime: file.type || "application/octet-stream",
      size: file.size,
      kind,
      originId: self.id,
      originName: self.name,
    };
    for (const c of targets) {
      const id = connDeviceId(c);
      if (!id) continue;
      out.conns.set(id, { offset: 0, running: false });
      c.send(meta);
    }
    // "Waiting for the other device to accept" shows until a receiver accepts.
    onProgress && onProgress({ id: transferId, name: meta.name, progress: 0, dir: "out", large: true, waiting: true });
    return targets.length;
  }

  // Cancel a transfer from either side. The receiver declining an offer, or
  // either side stopping one mid-flight, clears all its state, tells the other
  // side, and lets the wake lock go.
  async function cancelTransfer(transferId) {
    const inc = incoming.get(transferId);
    if (inc) {
      if (inc.writable) {
        try {
          await (inc.writeChain || Promise.resolve()); // finish any queued write first
          await inc.writable.close();
        } catch {
          /* ignore */
        }
      }
      // The user chose to discard this — remove the partial file too, rather
      // than leave a half-written file on disk looking like a complete one.
      if (inc.handle) await removeFile(inc.handle);
      const conn = conns.get(inc.fromId);
      if (conn && conn.open) conn.send({ t: "file-cancel", transferId });
      incoming.delete(transferId);
      deleteTransfer(transferId);
      onProgress && onProgress({ id: transferId, done: true });
      emitIncoming();
      maybeReleaseWakeLock();
      notify();
      return { ok: true };
    }
    const out = outgoing.get(transferId);
    if (out) {
      for (const id of out.conns.keys()) {
        const c = conns.get(id);
        if (c && c.open) c.send({ t: "file-cancel", transferId });
      }
      outgoing.delete(transferId);
      onProgress && onProgress({ id: transferId, done: true });
      maybeReleaseWakeLock();
      notify();
      return { ok: true };
    }
    return { ok: false };
  }

  // The other side cancelled/declined. Tear down our matching state.
  async function onFileCancel(fromId, msg) {
    const inc = incoming.get(msg.transferId);
    if (inc && inc.fromId === fromId) {
      if (inc.writable) {
        try {
          await (inc.writeChain || Promise.resolve());
          await inc.writable.close();
        } catch {
          /* ignore */
        }
      }
      // Sender cancelled — the receiver can't resume this, so clear the partial
      // file too rather than leave a half-written file looking complete.
      if (inc.handle) await removeFile(inc.handle);
      incoming.delete(msg.transferId);
      deleteTransfer(msg.transferId);
      onProgress && onProgress({ id: msg.transferId, done: true });
      emitIncoming();
      maybeReleaseWakeLock();
      log(`"${inc.meta.name}" was cancelled by the sender`);
      notify();
      return;
    }
    const out = outgoing.get(msg.transferId);
    if (out) {
      out.conns.delete(fromId); // this receiver declined; others may continue
      log(`a receiver declined "${out.file.name}"`);
      if (out.conns.size === 0) {
        outgoing.delete(msg.transferId);
        onProgress && onProgress({ id: msg.transferId, done: true });
        maybeReleaseWakeLock();
      }
      notify();
    }
  }

  // The receiver accepted (or reconnected and re-accepted): start/continue
  // streaming to that device from the offset it reports.
  function onFileAccept(fromId, msg) {
    const out = outgoing.get(msg.transferId);
    if (!out) return;
    driveOutgoing(out, fromId, msg.resumeFrom || 0);
  }

  async function driveOutgoing(out, connId, resumeFrom) {
    let st = out.conns.get(connId);
    if (!st) {
      st = { offset: 0, running: false };
      out.conns.set(connId, st);
    }
    st.offset = resumeFrom;
    if (st.running) return; // already streaming to this device
    st.running = true;
    await requestWakeLock();

    const file = out.file;
    try {
      while (st.offset < file.size) {
        // Stop if this transfer (or just this receiver) was cancelled/declined.
        if (!outgoing.has(out.transferId) || !out.conns.has(connId)) {
          st.running = false;
          return;
        }
        const conn = conns.get(connId);
        if (!conn || !conn.open) {
          st.running = false; // dropped — keep offset, wait for re-accept
          return;
        }
        const end = Math.min(st.offset + CHUNK_SIZE, file.size);
        const buffer = await file.slice(st.offset, end).arrayBuffer();
        await waitForDrain([conn]);
        const live = conns.get(connId);
        if (!live || !live.open) {
          st.running = false;
          return;
        }
        live.send({ t: "file-chunk", large: true, transferId: out.transferId, offset: st.offset, data: buffer });
        st.offset = end;
        onProgress && onProgress({ id: out.transferId, name: file.name, progress: st.offset / file.size, dir: "out" });
      }
      const conn = conns.get(connId);
      if (conn && conn.open) conn.send({ t: "file-end", large: true, transferId: out.transferId });
      st.running = false;
      finishOutgoingIfDone(out);
    } catch (e) {
      st.running = false;
      log(`large transfer error: ${e && e.message ? e.message : "unknown"}`);
    }
  }

  function finishOutgoingIfDone(out) {
    const everyDone = [...out.conns.values()].every((s) => s.offset >= out.file.size);
    if (!everyDone) return;
    onItem &&
      onItem({
        id: out.transferId,
        dir: "out",
        from: self.name,
        kind: out.kind,
        name: out.file.name,
        mime: out.file.type,
        size: out.file.size,
        blob: out.file,
        url: URL.createObjectURL(out.file),
        at: Date.now(),
      });
    onProgress && onProgress({ id: out.transferId, done: true });
    outgoing.delete(out.transferId);
    maybeReleaseWakeLock();
  }

  // --- Keep-alive + connection quality -------------------------------------

  function anyTransferActive() {
    if (outgoing.size > 0) return true;
    for (const e of incoming.values()) if (e.status === "receiving") return true;
    return false;
  }

  async function requestWakeLock() {
    try {
      if (!wakeLock && navigator.wakeLock) {
        wakeLock = await navigator.wakeLock.request("screen");
        wakeLock.addEventListener && wakeLock.addEventListener("release", () => {
          wakeLock = null;
        });
      }
    } catch {
      /* wake lock is best-effort; a transfer still works without it */
    }
  }

  function maybeReleaseWakeLock() {
    if (!anyTransferActive() && wakeLock) {
      try {
        wakeLock.release();
      } catch {
        /* ignore */
      }
      wakeLock = null;
    }
  }

  const onVisibility = () => {
    if (document.visibilityState === "visible" && anyTransferActive()) requestWakeLock();
  };
  document.addEventListener("visibilitychange", onVisibility);

  // Is the live connection to a device going through a TURN relay (slow, capped)
  // rather than directly? Large transfers warn when it is.
  async function checkRelay(deviceId) {
    try {
      const conn = conns.get(deviceId);
      const pc = conn && conn.peerConnection;
      if (!pc || !pc.getStats) return false;
      const stats = await pc.getStats();
      let selectedPairId = null;
      let localId = null;
      let remoteId = null;
      stats.forEach((r) => {
        if (r.type === "transport" && r.selectedCandidatePairId) selectedPairId = r.selectedCandidatePairId;
      });
      stats.forEach((r) => {
        if (r.type === "candidate-pair" && (r.id === selectedPairId || (!selectedPairId && (r.selected || r.nominated) && r.state === "succeeded"))) {
          localId = r.localCandidateId;
          remoteId = r.remoteCandidateId;
        }
      });
      let relay = false;
      stats.forEach((r) => {
        if (r.type === "local-candidate" && r.id === localId && r.candidateType === "relay") relay = true;
        if (r.type === "remote-candidate" && r.id === remoteId && r.candidateType === "relay") relay = true;
      });
      return relay;
    } catch {
      return false;
    }
  }

  // --- Pairing + device management -----------------------------------------

  function joinFromPayload(payload, attempt = 0) {
    if (!payload || !payload.id || payload.id === self.id) return;
    if (getDevices().some((d) => d.id === payload.id)) return; // already paired
    if (!peer || !peer.open) {
      pendingJoins.push(payload); // run once the broker connection is ready
      return;
    }
    log(
      attempt === 0
        ? "pairing: reaching the other device…"
        : `pairing: retry ${attempt} — reaching the other device…`
    );
    const conn = peer.connect(payload.id, { reliable: true });
    attachConn(conn, payload);
    // Pairing can fail transiently (the other device wasn't reachable yet, or a
    // relay path was still being negotiated). If the channel hasn't opened
    // shortly, close it and try again a few times before giving up.
    setTimeout(() => {
      if (destroyed) return;
      const paired = getDevices().some((d) => d.id === payload.id);
      if (!paired && !conn.open && attempt < 3) {
        try {
          conn.close();
        } catch {
          /* ignore */
        }
        joinFromPayload(payload, attempt + 1);
      }
    }, 3500);
  }

  // --- Connect with a short typeable code (desktop-friendly, no server) ------
  // The host claims a short-lived rendezvous peer named after the code. Whoever
  // connects to it is handed the host's real pairing details and then links
  // through the normal pair handshake — exactly as if they'd scanned the QR.
  // The rendezvous peer is separate from the mesh and is torn down on Done.
  const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32 (no I/L/O/U)
  function makeCode() {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    return s;
  }
  function normalizeCode(code) {
    return (code || "")
      .toUpperCase()
      .replace(/O/g, "0")
      .replace(/[IL]/g, "1")
      .replace(/U/g, "V")
      .replace(/[^0-9A-Z]/g, "");
  }

  // Host side: start showing a code. onCode(code) fires once the rendezvous is
  // live. Returns { stop } to retire it. Keeps the code live so several devices
  // can join from it, like the QR.
  function startCode(onCode) {
    const secret = newPairingSecret(); // our main peer will accept a pair with this
    let codePeer = null;
    let stopped = false;
    const claim = () => {
      if (stopped) return;
      const code = makeCode();
      codePeer = new Peer("ztc-" + code, peerOptions());
      codePeer.on("open", () => {
        if (stopped) return;
        log("code: ready — share it with the other device");
        onCode && onCode(code);
      });
      codePeer.on("connection", (conn) => {
        conn.on("open", () => conn.send({ t: "code-offer", id: self.id, name: self.name, secret }));
      });
      codePeer.on("error", (e) => {
        // That code is already taken on the matchmaker — pick another and retry.
        if (e && e.type === "unavailable-id") {
          try { codePeer.destroy(); } catch { /* ignore */ }
          claim();
        }
      });
    };
    claim();
    return {
      stop: () => {
        stopped = true;
        try { codePeer && codePeer.destroy(); } catch { /* ignore */ }
      },
    };
  }

  // Joiner side: connect to a code, receive the host's details, then pair.
  function joinByCode(code, cb) {
    const clean = normalizeCode(code);
    if (clean.length < 6) return cb && cb({ ok: false, reason: "that code looks too short — check you've typed all of it" });
    if (!peer || !peer.open) {
      return cb && cb({ ok: false, reason: "this device isn't ready yet — try again in a moment" });
    }
    log("code: reaching the other device…");
    const conn = peer.connect("ztc-" + clean, { reliable: true });
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      cb && cb(res);
    };
    conn.on("data", (msg) => {
      if (msg && msg.t === "code-offer") {
        joinFromPayload({ id: msg.id, name: msg.name, secret: msg.secret });
        try { conn.close(); } catch { /* ignore */ }
        finish({ ok: true });
      }
    });
    conn.on("error", () =>
      finish({ ok: false, reason: "couldn't reach that code — check it's right and still showing on the other device" })
    );
    setTimeout(() => {
      if (!done) {
        try { conn.close(); } catch { /* ignore */ }
        finish({ ok: false, reason: "no answer — check the code is right and still showing on the other device" });
      }
    }, 12000);
  }

  function revoke(id) {
    const conn = conns.get(id);
    if (conn && conn.open) conn.send({ t: "revoke", id: self.id });
    removeDevice(id);
    conns.delete(id);
    if (conn) {
      try {
        conn.close();
      } catch {
        /* ignore */
      }
    }
    notify();
  }

  // Introduce two of THIS device's paired devices to each other so they link
  // directly (no QR, and afterwards they connect without this device relaying).
  // Both must be connected to us right now so we can deliver the introduction.
  function introduce(aId, bId) {
    if (!aId || !bId || aId === bId) return { ok: false, reason: "pick two different devices" };
    const a = conns.get(aId);
    const b = conns.get(bId);
    if (!a || !a.open || !b || !b.open) {
      return { ok: false, reason: "both devices must be online right now" };
    }
    const da = getDevices().find((d) => d.id === aId);
    const db = getDevices().find((d) => d.id === bId);
    const secret = uuid(); // shared secret the two will use to trust each other
    a.send({ t: "introduce", peer: { id: bId, name: db ? db.name : "Device", secret } });
    b.send({ t: "introduce", peer: { id: aId, name: da ? da.name : "Device", secret } });
    log(`introduced ${da?.name || "a device"} ↔ ${db?.name || "a device"} — they can now link directly`);
    return { ok: true };
  }

  function broadcastRules() {
    const rules = getRules();
    for (const c of openConns()) c.send({ t: "rules", rules });
  }

  function setRule(rule) {
    upsertRule({ ...rule, updatedAt: Date.now() });
    broadcastRules();
    notify();
  }

  // --- Auto-reconnect loop --------------------------------------------------

  function reconnectKnown() {
    if (destroyed || !peer || !peer.open) return;
    for (const dev of getDevices()) {
      if (!conns.has(dev.id)) {
        const conn = peer.connect(dev.id, { reliable: true });
        attachConn(conn, null);
      }
    }
  }

  // Tear down the current peer and build a fresh one after `delay` ms. This is
  // how we reclaim our own id when the broker still thinks a previous session
  // holds it ("unavailable-id" / ghost) — we wait for that to time out, then
  // re-register with the same id.
  function scheduleRestart(delay) {
    if (destroyed || restartTimer) return;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (destroyed) return;
      if (reconnectTimer) {
        clearInterval(reconnectTimer);
        reconnectTimer = null;
      }
      try {
        if (peer && !peer.destroyed) peer.destroy();
      } catch {
        /* ignore */
      }
      startPeer();
    }, delay);
  }

  function startPeer() {
    if (destroyed) return;
    peer = new Peer(self.id, peerOptions());

    peer.on("open", () => {
      brokerReady = true;
      log("online — your other devices can now find this one");
      while (pendingJoins.length) joinFromPayload(pendingJoins.shift());
      reconnectKnown();
      if (!reconnectTimer) reconnectTimer = setInterval(reconnectKnown, RECONNECT_MS);
      notify();
    });

    peer.on("connection", (conn) => attachConn(conn, null));

    peer.on("disconnected", () => {
      // The broker dropped this peer (idle timeout / flaky network). Try a plain
      // reconnect first; if that can't reclaim the id, startPeer's error handler
      // will schedule a full rebuild.
      brokerReady = false;
      log("connection dropped — reconnecting…");
      notify();
      if (!destroyed && peer && !peer.destroyed) {
        try {
          peer.reconnect();
        } catch {
          scheduleRestart(3000);
        }
      }
    });

    peer.on("error", (err) => {
      const type = (err && err.type) || "error";
      if (type === "unavailable-id") {
        // Our id is still held by a very recent session of THIS device. Wait for
        // the broker to release it, then rebuild and reclaim it. Keeps retrying.
        brokerReady = false;
        log("device id still held by a previous session — reclaiming shortly…");
        notify();
        scheduleRestart(5000);
        return;
      }
      if (
        type === "network" ||
        type === "server-error" ||
        type === "socket-error" ||
        type === "socket-closed"
      ) {
        brokerReady = false;
        log(`can't get online (${type}) — retrying…`);
        notify();
        scheduleRestart(3000);
        return;
      }
      if (type === "peer-unavailable") {
        log("the other device isn't reachable right now");
        return;
      }
      log(`connection error: ${type}`);
    });
  }

  // Release our id on the broker when the tab really closes/reloads, so we don't
  // leave a ghost that blocks the next session (the cause of unavailable-id).
  const releaseOnUnload = (e) => {
    if (e && e.type === "pagehide" && e.persisted) return; // bfcache, keep peer
    // Best-effort flush of any receiving file, so a deliberate reload/close
    // commits its bytes to disk rather than losing the last unwritten slab.
    for (const entry of incoming.values()) {
      if (entry.writable) {
        try {
          entry.writable.close();
        } catch {
          /* ignore */
        }
      }
    }
    try {
      if (peer && !peer.destroyed) peer.destroy();
    } catch {
      /* ignore */
    }
  };
  window.addEventListener("pagehide", releaseOnUnload);
  window.addEventListener("beforeunload", releaseOnUnload);

  startPeer();
  loadPersisted(); // re-surface any transfer interrupted by a reload/restart

  function destroy() {
    destroyed = true;
    if (reconnectTimer) clearInterval(reconnectTimer);
    if (restartTimer) clearTimeout(restartTimer);
    window.removeEventListener("pagehide", releaseOnUnload);
    window.removeEventListener("beforeunload", releaseOnUnload);
    document.removeEventListener("visibilitychange", onVisibility);
    if (wakeLock) {
      try {
        wakeLock.release();
      } catch {
        /* ignore */
      }
      wakeLock = null;
    }
    try {
      if (peer && !peer.destroyed) peer.destroy();
    } catch {
      /* ignore */
    }
  }

  return {
    self,
    getState: () => ({
      devices: getDevices(),
      rules: getActiveRules(),
      statuses: statuses(),
      brokerReady,
      incoming: incomingList(),
    }),
    sendText,
    sendFile,
    acceptIncoming,
    resumeIncoming,
    cancelTransfer,
    joinFromPayload,
    startCode,
    joinByCode,
    revoke,
    setRule,
    introduce,
    destroy,
  };
}
