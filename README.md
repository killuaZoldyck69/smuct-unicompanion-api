# SMUCT UniCompanion API

REST backend for [SMUCT UniCompanion](https://github.com/killuaZoldyck69/smuct-unicompanion-moblie). Built with Express 5, TypeScript, Prisma 7, and PostgreSQL, serving the Expo mobile/web client with Better Auth sessions, transactional emails, image uploads, scheduled reminders, and Expo push notifications.

## Stack

| Layer | Technology |
| :--- | :--- |
| **Runtime & API** | <img src="https://cdn.simpleicons.org/nodedotjs" width="16" height="16" alt="Node.js" /> Node.js (ESM), <picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/express/ffffff" /><img src="https://cdn.simpleicons.org/express/000000" width="16" height="16" alt="Express" /></picture> Express 5, <img src="https://cdn.simpleicons.org/typescript" width="16" height="16" alt="TypeScript" /> TypeScript 6 |
| **Database & ORM** | <picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/prisma/ffffff" /><img src="https://cdn.simpleicons.org/prisma/2D3748" width="16" height="16" alt="Prisma" /></picture> Prisma 7 multi-file schemas (`prisma/schema/`, generated client in `generated/prisma`), <img src="https://cdn.simpleicons.org/postgresql" width="16" height="16" alt="PostgreSQL" /> PostgreSQL via `@prisma/adapter-pg` and `pg` |
| **Auth & Validation** | <picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/betterauth/ffffff" /><img src="https://cdn.simpleicons.org/betterauth/000000" width="16" height="16" alt="Better Auth" /></picture> Better Auth (`bearer` and `emailOTP` plugins), <img src="https://cdn.simpleicons.org/zod" width="16" height="16" alt="Zod" /> Zod 4 |
| **Email & Media** | <img src="https://cdn.simpleicons.org/brevo" width="16" height="16" alt="Brevo" /> Brevo REST API (verification and password-reset emails), <img src="https://cdn.simpleicons.org/cloudinary" width="16" height="16" alt="Cloudinary" /> Cloudinary (avatars, notices, events, Campus Hub) |
| **Push & Cloud Files** | <picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/expo/ffffff" /><img src="https://cdn.simpleicons.org/expo/000020" width="16" height="16" alt="Expo" /></picture> `expo-server-sdk` (push notification delivery), <img src="https://cdn.simpleicons.org/googledrive" width="16" height="16" alt="Google Drive" /> Google Drive OAuth relay (Course Hub attachments) |
| **Tooling & Hosting** | <img src="https://cdn.simpleicons.org/pnpm" width="16" height="16" alt="pnpm" /> `pnpm` 10, `tsup` (bundling), `tsx` (dev/scripts/tests), <picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/render/ffffff" /><img src="https://cdn.simpleicons.org/render/000000" width="16" height="16" alt="Render" /></picture> Render-ready keep-alive & proxy config |

## Routes

All routes mounted in `src/app.ts`:

| Mount | Purpose |
| --- | --- |
| `GET /health` | Basic liveness check |
| `GET /health/ready` | Database readiness probe (`SELECT 1`, 3s timeout) |
| `/` | Public HTML pages (privacy policy / landing routes) |
| `/api/auth/*` | Better Auth handler (email/password, OTP verification, reset, change password, sessions) |
| `POST /api/internal/cron/reminders` | External cron trigger for academic reminders (requires `CRON_SECRET`) |
| `/api/students` | Student onboarding and profile |
| `/api/teachers` | Teacher registration (admin) and profile |
| `/api/users` | Admin user management, roles, restrictions, account deletion, maintenance cleanup |
| `/api/hubs` | Course Hubs, schedule/exam/CGPA views, members, announcements, assessments, resources, reviews, class notices |
| `/api/calendars` | Academic calendars, events, CSV validation/import/export |
| `/api/buses` | Bus schedules CRUD |
| `/api/notices` | University noticeboard |
| `/api/events` | Campus events |
| `/api/notifications` | Inbox pagination, unread count, read state, Expo push token register/revoke |
| `/api/forum` | Campus forum posts, replies, reports |
| `/api/blood` | Blood Aid requests and donor responses |
| `/api/directory` | Faculty directory |
| `/api/complaints` | Complaint tickets and admin status tracking |
| `/api/alumni` | Alumni directory and bulk creation |
| `/api/field` | Sports field bookings and settings |
| `/api/lost-found` | Lost & Found posts and claims |
| `/api/marketplace` | Campus marketplace listings and comments |
| `/api/memes` | Campus meme feed, reactions, and reports |
| `/api/upload` | Cloudinary upload routes |
| `/api/google-drive` | Google Drive OAuth connect/callback/status/disconnect |
| `/api/admin` | Dashboard stats and system diagnostics |

## Local setup

You will need Node.js 20+, `pnpm` 10, and PostgreSQL.

```bash
git clone https://github.com/killuaZoldyck69/smuct-unicompanion-api.git
cd smuct-unicompanion-api
pnpm install
cp .env.example .env
```

Fill in the required variables in `.env`, then generate the Prisma client and apply migrations:

```bash
pnpm exec prisma generate
pnpm exec prisma migrate deploy
```

For schema work in local development, use `pnpm exec prisma migrate dev` instead. Note that `prisma.config.ts` reads `DIRECT_URL` for migrations, while the running app connects via `DATABASE_URL` (for example, a Supabase transaction-mode pooler URL with `?pgbouncer=true`).

To create the first admin account, set `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` (and optionally `SEED_ADMIN_NAME`) in your shell or `.env`, then run:

```bash
pnpm seed
```

Start the dev server:

```bash
pnpm dev
```

The server binds to `0.0.0.0:${PORT}` (default `5000`).

## Environment variables

Validated at startup by `src/config/env.ts` (Zod). The process exits immediately if required keys are missing or invalid.

### Required

| Variable | Notes |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection URL used at runtime (transaction pooler supported) |
| `DIRECT_URL` | Direct/session PostgreSQL URL used by Prisma CLI migrations |
| `BETTER_AUTH_SECRET` | Random secret, minimum 32 characters (also used for HMAC/AES key derivation) |
| `BETTER_AUTH_URL` | Base URL of this API server |
| `FRONTEND_URL` | Primary frontend origin for CORS and Better Auth |
| `BREVO_API_KEY` | Brevo API key for transactional emails |
| `EMAIL_FROM` | Verified sender email address |

### Optional

| Variable | Default / Notes |
| --- | --- |
| `PORT` | `5000` |
| `NODE_ENV` | `development` (`development` / `production` / `test`) |
| `TRUSTED_ORIGINS` | Comma-separated extra allowed origins (custom scheme `smuct-unicompanion://` is always included) |
| `TRUST_PROXY_HOPS` | Overrides Express `trust proxy` hops (`0`–`5`). Defaults to `2` when `RENDER=true`, otherwise `1` |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Required for image upload and orphan-cleanup routes |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_DRIVE_REDIRECT_URI` | Required for Google Drive OAuth relay (`GOOGLE_DRIVE_REDIRECT_URI` defaults to `${BETTER_AUTH_URL}/api/google-drive/callback`) |
| `ALLOW_DEV_DRIVE_REDIRECTS` | `false` (`true` allows dev redirect URIs outside production) |
| `CRON_SECRET` | Minimum 16 chars; enables `POST /api/internal/cron/reminders` (`Authorization: Bearer ...` or `x-cron-secret`) |
| `EXPO_ACCESS_TOKEN` | Needed only if Expo Enhanced Push Security is enabled |
| `POSTGRES_MAX_STORAGE_MB`, `SERVER_MAX_RAM_MB` | Capacity thresholds shown in Admin System Monitor (template defaults: `500` MB / `512` MB) |
| `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_ADMIN_NAME` | Read only by `pnpm seed` |

## Scripts

| Command | What it does |
| --- | --- |
| `pnpm dev` | Runs `tsx watch src/server.ts` |
| `pnpm build` | Runs `prisma generate` and bundles `src/server.ts` to `dist/` with `tsup` |
| `pnpm start` | Runs the bundled `dist/server.js` |
| `pnpm test` | Runs all 35 `tsx --test` suites in `tests/` |
| `pnpm seed` | Creates the initial `ADMIN` account via `src/scripts/admin-seed.ts` |
| `pnpm cleanup:marketplace` | Removes orphaned Cloudinary images for marketplace posts |
| `pnpm cleanup:lost-found` | Removes orphaned Cloudinary images for lost & found posts |
| `pnpm cleanup:all` | Runs all orphan-image cleanup jobs |

## Project layout

```text
prisma/
├── schema/         # Multi-file schema: main, auth, academic, hub, notice, community, services, lost_found, marketplace, meme
└── migrations/     # SQL migration history
src/
├── app.ts          # Express app, Helmet, CORS, rate limiters, route mounts, error handler
├── server.ts       # DB connect, schedulers, Render timeouts, graceful shutdown
├── config/         # Zod env parsing, CORS origin helpers, trust proxy resolution
├── constants/      # Shared backend constants
├── lib/            # Prisma, Better Auth, auth hooks, cache, Cloudinary, Brevo email
├── middleware/     # Auth, role checks, body size guard, rate limits, multer upload, Zod validation, errors
├── modules/        # Feature folders (routes, controllers, services, repositories, schemas, domains)
├── scripts/        # Admin seed, academic calendar seed, orphan-image cleanup CLIs
├── services/       # Cleanup scheduler, academic reminders, Expo push sender, orphan cleanup
└── utils/          # AppError, catchAsync, shared helpers
tests/              # tsx --test unit and integration/audit suites (*.test.ts)
```

## Runtime and deployment notes

- **Campus-NAT rate limiting:** IP-based limits (`globalLimiter`, `authLimiter`, `authActionLimiter`, `otpEmailLimiter`) are sized for shared university Wi-Fi NATs, while authenticated endpoints additionally apply per-user limits (`req.user.id`) and Better Auth hooks apply per-email limits. `trust proxy` defaults to `2` hops when `RENDER=true` (Cloudflare + Render edge) so `req.ip` resolves the real client address instead of colliding on shared edge IPs.
- **Background schedulers:** On startup, `src/server.ts` starts in-process schedulers for expired session/unverified-user/90-day notification cleanup and `Asia/Dhaka` class/exam/event reminders. If the host sleeps on idle (such as Render free tier), trigger `POST /api/internal/cron/reminders` externally with `CRON_SECRET`.
- **Shutdown and proxy timeouts:** `SIGINT`/`SIGTERM` stops schedulers, closes the HTTP server, waits up to 3s for in-flight Expo push dispatches to drain, and disconnects Prisma (10s hard timeout). `keepAliveTimeout` (`120s`) and `headersTimeout` (`125s`) are set above Render's proxy idle timeout to avoid 502 keep-alive races.
- **In-memory rate limits and cache:** Rate-limit buckets and cache entries live in process memory, which is fine for a single instance. If you scale horizontally, move them to a shared store (e.g., Redis).

## License

ISC (as declared in `package.json`).
