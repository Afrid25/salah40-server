# Hosting review: salah40-server

> **Superseded.** The owner chose Vercel, and the problems listed here have been fixed. To deploy, follow [DEPLOY.md](DEPLOY.md). Kept as a record.

Reviewed 2026-12-11. Read-only: nothing deployed. **[V]** verified in code or installed packages. **[D]** provider documentation, via web search. **[A]** assumption; test before relying on it.

**Verdict: Render, paid instance, one always-on copy, API private behind the Next client.** Vercel fits the client but not this API as written.

## 1. Time-based work

| Work | How it runs today | Serverless | Always-on |
|---|---|---|---|
| Next cycle starts | At boot, then `setInterval` every 5 min (`src/server.js:13`). Nothing on request calls `rollCycles` [V] | **Breaks**: needs a cron endpoint | Works |
| Finalization | Manual: Admin POST only. Earliest is **day 42**, as `today` must be after day 41 (`services/results.js:14`) [V] | Works | Works |
| Qaza deadline | Calculated on read (`domain/streak.js`); no job [V] | Works | Works |
| Milestones | Saved when the participant opens them [V] | Works | Works |
| Expired sessions and codes | MongoDB TTL indexes; queries also check expiry [V] | Works | Works |
| `DeletionRequest` | Expiry checked on use; rows never removed [V] | Harmless | Harmless |
| Reset and security email | Sent **after** the response (`routes/auth.js:72`, `notice`) [V] | **May be lost** when the function freezes | Works |

Rolling is safe to repeat and with several copies: unique index on series + number. After downtime it catches up [V]. A sleeping free instance delays it until the next visit [A].

## 2. Rate limits and lockout

| Control | Stored in | Several copies / serverless |
|---|---|---|
| 600/min per IP; 30 per 15 min on auth routes | Memory | Limit multiplies by copies; resets on restart [V] |
| BetterAuth limits (production only) | Memory (its default) | Same [V] |
| Password/TOTP lockout, code attempts | MongoDB | Correct everywhere [V] |

- **`trust proxy` is `'loopback'` (`src/app.js:17`).** Behind a hosted proxy the peer is not loopback, so `req.ip` is the proxy's address. Everyone shares one bucket: **30 auth attempts per 15 min per route group for the whole campaign**. express-rate-limit does not warn, as the setting is not `false` [V: code; A: hosts' proxy addresses].
- Do not "fix" it with `true`: that lets callers forge their IP. Trust the exact hop count, measured after deploy.
- BetterAuth ignores `trust proxy`. With more than one address in `x-forwarded-for` and no `trustedProxies`, all users share one bucket per path [V].
- BetterAuth's username sign-in has **no account lockout**; only the legacy sign-in does [V].

## 3. Cookies and origin

- **Use the same-origin proxy; separate domains will not work.** There is no CORS, `s40_session` is `SameSite=Strict`, and the client calls relative `/api` paths [V]. The client already has the Next rewrite [V].
- `API_URL` is read when the client is **built**; if unset it silently proxies to `localhost:4000` [V].
- BetterAuth `baseURL` is `APP_ORIGIN`: set it to the **client's** public https origin. That is also the only trusted origin, unless `BETTER_AUTH_TRUSTED_ORIGINS` is set [V]. Preview URLs therefore cannot sign in through BetterAuth.
- `s40_session` is `Secure` only when `NODE_ENV=production`; BetterAuth's is when `APP_ORIGIN` is https [V].
- **BetterAuth sessions do not sign anyone in to the app**: `loadSession` reads only `s40_session` [V]. Google sign-in is not usable until the migration is finished.

## 4. MongoDB

- **The local `.env` points at Atlas** [V]. `npm run dev` there builds indexes and may start cycles. Use a separate production database and user.
- Connection: one `mongoose.connect` at boot, reused. `createApp` needs it already open, so serverless needs a cached connection and a new entry file [V]. Pools of up to 100 per copy can exhaust a small Atlas tier [A].
- Transactions are used throughout. Atlas is a replica set, so they work; a standalone MongoDB would not.
- Atlas network access: Render's outbound ranges are shared per region; dedicated IPs need a Pro workspace [D]. Railway static IPs need Pro [D]. Avoid `0.0.0.0/0`; if unavoidable, use a strong, least-privilege user.
- Indexes: all models are awaited at boot, and a conflict stops startup [V]. The database user must be able to create indexes. On serverless this repeats on each cold start.

## 5. Native module

`@node-rs/argon2` has Linux x64/arm64 builds (glibc and musl) in `package-lock.json` [V]. Run `npm ci` on the host; never copy `node_modules` from Windows. Hashing uses 19 MiB each [V], so 512 MB should be enough [A].

## 6. Time zone

Good: campaign days are text and every "today" is computed explicitly in `TIME_ZONE` (default `Asia/Dhaka`). The server's own zone does not matter [V]. Minor: cycles use the zone saved in `Series` while submissions use the env var, so do not change it mid-campaign; `services/auth.js:21` hardcodes Dhaka; a bad `TIME_ZONE` is not caught at boot [V].

## 7. Environment and Google

- **API, required:** `NODE_ENV`, `MONGODB_URI`, `APP_ORIGIN`, `ENCRYPTION_KEY`, `BETTER_AUTH_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `SMTP_URL`, `MAIL_FROM`
- **API, optional:** `PORT`, `TIME_ZONE`, `AUTH_RATE_LIMIT`, `MINOR_REGISTRATION_ENABLED`, `TRACKER_REGISTRATION_ENABLED` · **Client, build time:** `API_URL`
- `SMTP_URL` and `MAIL_FROM` are missing from the local `.env`: production refuses to start without the first and uses an example address without the second [V]. `BETTER_AUTH_URL` is unused [V].
- If `NODE_ENV` is not set it defaults to development: insecure cookies, and without SMTP, **sign-in links printed to the logs** [V].
- Back up `ENCRYPTION_KEY`: without it every staff authenticator must be set up again [V].
- Google redirect URI: `https://<client-domain>/api/auth/callback/google`. Publish the consent screen to "In production", or only listed test users can sign in; add a privacy page and a domain you own [A].

## 8. Operations

- **Good [V]:** helmet; JSON limit 50 kB; `/api/health` gives 503 when the database is down and skips rate limits; error replies carry codes only; SIGTERM closes cleanly.
- **Gaps [V]:** no request log or error alerts (only `console.error`); no body limit on `/api/auth/*` (mounted before `express.json`), and no `no-store` header set there; malformed `%` URLs return 500, not 400; mail has no timeout set, so a blocked SMTP port makes inviting a mentor hang.

## 9. Recommendation

| | Vercel (API) | **Render** | Railway |
|---|---|---|---|
| Fit | Poor: timer, post-response email, memory limits | **Best: runs unchanged as a process** | Good |
| Cron / timer | Hobby cron: once a day, up to an hour late [D] | Works | Works |
| SMTP | Use an HTTPS mail API [A] | Free: blocked. Paid: 465/587 open [D] | Needs Pro, else blocked [D] |
| Changes | Entry file without `listen`, cached connection, cron endpoint with secret, await emails, shared rate-limit store, index script | `trust proxy` + BetterAuth `trustedProxies` | Same as Render |

**Plan:** client and API on Render, same region (Singapore is nearest [A]), both paid. Make the API a private service so nobody can bypass the client or forge addresses. Run **one** API copy; before adding a second, move rate limits to a shared store. Keeping the client on Vercel also works, but the API is then public.

**Before launch:** 1) fix `trust proxy` and check `req.ip` from two networks; 2) separate database, backups on; 3) set up SMTP and send a real invitation; 4) set every variable above; 5) confirm a region suitable for children's data; 6) rehearse on staging, including a cycle rollover.
