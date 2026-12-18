# Standing routines

Chores that must happen every chat where their trigger fired. Read this at the
start of every session. Verify — never assume.

## Where this lives
- Repo: BarneyBoy232/ZenithTransfer (https://github.com/BarneyBoy232/ZenithTransfer.git) — verified reachable, origin/main in sync.
- Host: Vercel, project "zenithtransfer" (prj_q2LdxzHFMBhh6VAXVYWGftwmNOaU, team ethans-projects-6f4d7f0b). Auto-deploys on push to main — confirmed: production deployments are READY on each recent commit (verified 2026-12-18 via the Vercel API).
- Live at: https://transfer.zenithurl.com (verified custom domain on the project). NOTE: it is transfer.zenithurl.com, NOT zenithtransfer.zenithurl.com, and the plain zenithtransfer.vercel.app alias 404s because deployments sit under the team-scoped *.vercel.app URL — use the custom domain.
- Signaling: optional self-hosted PeerJS at peer.zenithurl.com via Cloudflare Tunnel (server/). NXDOMAIN as of 2026-12-18 — not currently resolving, so the app is using the public PeerJS cloud (the fallback when VITE_PEER_* env vars are unset). Does not break default operation.
- Backend: none — fully P2P (PeerJS/WebRTC). No Firebase/Supabase.

- Push to GitHub — whenever any file changed this chat.
  Verify: `git status` clean and the new commit shows in `git log origin/main`.

- Confirm the Vercel deploy went green — after every push.
  Verify: latest deployment is Ready and zenithtransfer.vercel.app (and the
  custom domain, once set) serves the new build. Vercel auto-deploys on push to
  main, so this is a check, not a manual deploy.

- Keep the signaling server + Cloudflare Tunnel notes current — whenever
  anything under `server/` changes.
  Verify: `server/README.md` steps still match the code, and the Vercel env
  table (VITE_PEER_HOST/PORT/PATH/SECURE) is still accurate.
