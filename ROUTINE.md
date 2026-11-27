# Standing routines

Chores that must happen every chat where their trigger fired. Read this at the
start of every session. Verify — never assume.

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
