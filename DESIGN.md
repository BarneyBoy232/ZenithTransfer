# ZenithTransfer — Design Intention

Reconstructed from the existing design (commits "Redesign: app-shell + hierarchy",
"Redesign drawer", the `:root` tokens, and the intent comments in `index.css`).
This records decisions that were already made; it does not change them.

## What it is / who it's for
A no-backend, peer-to-peer file + text transfer site (WebRTC/PeerJS). You open it on
two of your own devices and move things between them directly — nothing is stored on a
server. It reads like a focused, single-purpose utility, closest in genre to AirDrop /
a chat composer than to a dashboard.

**Three seconds in, it should feel:** private, direct, quiet. Not a marketing site.

## Core principles
1. **One hero, flat everything else.** The composer is the single real card (`--card` +
   border). Received/active/offer rows are light list items; drawer sections are flat and
   separated by hairlines, not stacked cards. Resist turning supporting UI into cards.
2. **Single accent, dark canvas.** One blue (`--accent #6ea8fe`) carries all meaning —
   action, progress, success, connected status. No second hue. Add state with the
   existing `--muted` / `--bad`, not new colours.
3. **Rank by what the user must do now.** A pending incoming offer outranks an in-flight
   transfer, which outranks a finished item. Prominence = accent border/fill for "act",
   plain card for "in flight", quiet row for "done".
4. **Plain words over machine words.** This is used by a person, not a protocol. The UI
   should not expose transport internals (relay/memory/disk buffering) unless it changes
   what the user should expect or do.
5. **Single focused column.** Content lives in one ~720px column; settings live in a
   right-side drawer. The app is reach-for-it-and-go, not a workspace to fill a monitor.

## Density stance
Stays sparse. Growth goes into the drawer (devices, chains, diagnostics, history) behind
hairline sections, never into more cards on the main feed. The main surface is only
composer + activity feed.

## Feature tiers
- **Tier 1:** Compose/send (the composer hero); accepting an incoming large-file offer
  (the accent offer row) — the whole point, zero clicks away.
- **Tier 2:** Download/copy a received item; connection status pill — visible, quieter.
- **Tier 3:** Devices, linking, chains, history, diagnostics — all in the settings drawer.

## What would violate this
- A second accent colour, or a gradient hero.
- Main-feed supporting controls promoted into bordered cards.
- Transport jargon shown as the primary label (e.g. "in memory", "relayed").
- A marketing-style headline/tagline on what is a tool.
- Equal visual weight on offer / in-flight / done rows.
