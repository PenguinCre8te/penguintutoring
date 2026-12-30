# Penguin Tutoring

A self-hosted one-to-one teaching workspace. Boards live independently from lessons; share the student room link, not the teacher URL.

## Development

Requires Node 22+ and pnpm 11. Run `pnpm install` then `pnpm dev`. Open http://localhost:5173. The API runs on port 3000. `pnpm build`, `pnpm typecheck`, and `pnpm test` check the project.

## Docker

Copy `.env.example` to `.env` and optionally configure TURN and a long random `AUTH_SECRET`. Run `docker compose up --build -d` and open http://localhost:3000. SQLite, assets and the automatically generated signing secret persist in `./data`. Back up that directory. HTTPS is required for camera/microphone on non-localhost deployments; use a TLS reverse proxy. Configure TURN for restrictive networks.

## Cloudflare Workers

Run `pnpm install`, authenticate with `pnpm exec wrangler login`, then run `pnpm deploy`. The command builds and typechecks the app and deploys the `penguintutoring` Worker and static frontend. It does not upload or reset local Docker data. Repeat the command to deploy updates; the Cloudflare data remains in its Durable Object. Run `pnpm test:cloudflare` for an isolated local Worker integration test.

The Cloudflare adapter stores boards, room state, signing key, and content-addressed image chunks in a SQLite-backed Durable Object; it does not require R2. It uses a single object for the whole installation, appropriate for a small deployment but not high-scale multi-region traffic. Cloudflare storage, request, and Durable Object quotas and charges apply. Assets are limited to 15 MB each and are not automatically garbage-collected. Back up boards using JSON export. Deleting the Durable Object or its storage permanently deletes its data and teacher identities.

For restrictive networks, configure a TURN server using `pnpm exec wrangler secret put TURN_URL`, `TURN_USERNAME`, and `TURN_CREDENTIAL`. The ICE configuration is sent to participants, so TURN credentials are visible to room clients; use appropriately scoped/short-lived credentials where possible. `STUN_URL` can also be set as a Worker secret. Without TURN the app uses public STUN and falls back to WebSockets for ephemeral ink.

The teacher identity is a signed token stored in the browser. Keep this token and the `data/` directory backed up: clearing browser storage loses access to that identity. Existing signed teacher tokens remain valid, but email/password sign-in is no longer available. Existing account records in SQLite are left untouched.

Schedule a lesson in the library by choosing a board and local date/time. Copy the student link and use the teacher's Join button yourself. Scheduled rooms are available before their start time; there are no automatic reminders or calendar invitations. A student who arrives before the teacher sees only a waiting room and can test devices locally. The server admits them when the teacher connects and returns them to waiting if the teacher leaves. Preserve teacher URL fragments and never send them to students. Export JSON bundles include image bytes for portable backup. Assets are not automatically garbage collected because boards and exports can share them.

See [ADAPTERS.md](ADAPTERS.md) for portability notes.
