# Scope

**What it is:** ZenithTransfer is a website that moves text, links, screenshots,
images, and files directly between a person's own devices (phone ↔ computer, and
between several paired devices) over a peer-to-peer connection. No data backend.

**What it lets people do:**
- Paste or drop text, links, images, screenshots, or files and have them arrive
  on another paired device immediately.
- Permanently pair many devices (phones ↔ a PC and vice versa), revocable.
- Send to all connected devices or to one specific device.
- Define manual forwarding "chains" (device A → device B → device C), toggleable
  from any device.
- Link two devices transitively through a shared one, on request (no QR).
- Transfer files of any size, including very large ones, resumably. (This phase.)
- Keep a private per-device history (on-device only).

**What it does not do:**
- No server ever stores the transferred data — the signaling server only
  introduces two devices.
- No store-and-forward / offline mailbox: both devices must be online together.
- No accounts, logins, or cloud sync of content.
- Not a public file-sharing or publishing service — it's for a person's own
  devices and the people they pair with.

## Ruled out
_(dated; nothing here is proposed, designed, or built again)_

- 2026-11-27 — Store-and-forward / offline delivery. Conflicts with the core
  no-backend, both-online design the user chose twice.
