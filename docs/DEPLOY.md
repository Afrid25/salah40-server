# Putting Salah40 online

Two Vercel projects (both free): the **website** (`salah40-client`) and the **API** (`salah40-server`). People only ever open the website; it passes `/api` on to the API. Nothing here has been deployed yet, so work through it in order and tick each step off. Allow about two hours.

You need: your GitHub account, a [Vercel](https://vercel.com) account (sign in with GitHub), [MongoDB Atlas](https://cloud.mongodb.com), [Google Cloud Console](https://console.cloud.google.com) and a Gmail account to send from.

## Before you start

- [ ] Run `npm test` in `salah40-server` and commit and push it. Vercel deploys from GitHub.
- [ ] **Change your Atlas password.** The current one was printed in a work session on 2026-12-11. Atlas → Database Access → your user → Edit → Edit Password. Update `MONGODB_URI` in your local `.env`.
- [ ] **Move local work to its own database.** Your local `.env` now points at `salah40`, the name meant for production. Change the end of `MONGODB_URI` from `/salah40?…` to `/salah40_dev?…`, then run `npm run set-admin` again for that database. (`salah40_dev` already holds made-up data from testing.)

## 1. Atlas: the production database

1. **Database Access → Add New Database User.** Name: `salah40-production`. Press *Autogenerate Secure Password* and keep it somewhere safe. Under *Specific Privileges* choose `readWrite` on database `salah40`, and nothing else.
2. **Network Access → Add IP Address → Allow access from anywhere** (`0.0.0.0/0`). Vercel has no fixed address, so the password is the only lock: never reuse it.
3. **Connect → Drivers**, copy the address, and put in the new user, its password and the database name:
   `mongodb+srv://salah40-production:PASSWORD@YOUR-CLUSTER.mongodb.net/salah40?retryWrites=true&w=majority`
4. `salah40` still holds your test data. Step 5 wipes it.

The free tier has **no backups**. Before real children use it, either pay for a tier that has them or run `npm run backup` every week (with a read-only database user); restoring is `npm run restore`. Both are explained in the client's `docs/OPERATIONS.md`.

## 2. Gmail: sending email

1. Turn on 2-Step Verification for the Gmail account.
2. Open <https://myaccount.google.com/apppasswords> and create an app password called `Salah40`. It is 16 letters; remove the spaces.
3. Your `SMTP_URL` is below. Write the `@` inside your address as `%40`:
   `smtps://you%40gmail.com:APPPASSWORD@smtp.gmail.com:465`

## 3. The API on Vercel

1. Vercel → **Add New → Project** → import `salah40-server`. Name it `salah40-api`.
2. Leave the framework and build settings alone; `vercel.json` sets them.
3. Add these **Environment Variables**, for *Production* only:

| Name | Value |
|---|---|
| `NODE_ENV` | `production` |
| `NODEJS_HELPERS` | `0` |
| `MONGODB_URI` | from step 1 |
| `APP_ORIGIN` | the **website's** address, e.g. `https://salah40.vercel.app`. A guess is fine until step 4 |
| `BETTER_AUTH_SECRET` | a new secret (below) |
| `CRON_SECRET` | another new secret |
| `PROXY_SECRET` | another new secret. You need it again in step 4 |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | from Google (step 6) |
| `ADMIN_EMAILS` | your email. Several are separated by commas |
| `SMTP_URL` | from step 2 |
| `MAIL_FROM` | `Salah40 <you@gmail.com>` |
| `MINOR_REGISTRATION_ENABLED` | `true` when you are ready to register real children; until then `false`, and no child can be added |

Make each secret with this command, and never use one twice:

```
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

4. Press **Deploy**. Note the address, such as `https://salah40-api.vercel.app`. Use this short one, not the long one with random letters: Vercel keeps that one locked.
5. Check it: `https://salah40-api.vercel.app/api/health` should show `{"success":true}`. If it shows `BUSY`, the database address or Network Access is wrong. If it crashes, open *Logs*: it names any missing variable.

## 4. The website on Vercel

1. **Add New → Project** → import `salah40-client`. Name it `salah40`.
2. Environment Variables, for *Production*:

| Name | Value |
|---|---|
| `API_URL` | the API's address from step 3, with no `/` at the end |
| `PROXY_SECRET` | exactly the same as the API's |

3. **Deploy** and note the address.
4. If it is not what you guessed for `APP_ORIGIN`, correct that in the **API** project, then *Deployments → ⋯ → Redeploy*. A changed variable does nothing until you redeploy.

## 5. The first Admin

On your own computer, in `salah40-server`, make a file called `.env.production`. Git ignores it. Put in every variable from step 3 except `NODEJS_HELPERS`. Then, in **PowerShell**:

```powershell
$env:DOTENV_CONFIG_PATH = ".env.production"
npm run set-admin -- you@gmail.com "Your Name"
npm run reset-data -- --i-understand
Remove-Item Env:DOTENV_CONFIG_PATH
```

- `set-admin` also builds the database's indexes. It asks for a password without showing it. Run it again whenever you forget the password.
- `reset-data` wipes the test data and keeps only the Admin. It makes you type the database name, `salah40`. **Run it only now. Never after real children are using the app.**
- Afterwards delete `.env.production`, or keep it somewhere safe.

## 6. Google sign-in

Google Cloud Console → your Salah40 project:

1. **APIs & Services → Credentials →** your OAuth client. Add to *Authorized redirect URIs*:
   `https://YOUR-WEBSITE/api/auth/callback/google`
   Keep the `localhost` one.
2. **OAuth consent screen → Publish app**, so that its status is *In production*. Until then only listed test users can sign in. The app asks for names and emails only, so Google needs no review.

## 7. The daily job

Nothing to do: `vercel.json` already asks Vercel to run it. Check that it is listed under the API project → *Settings → Cron Jobs*. It runs between 00:05 and 01:05 in Bangladesh. If it ever fails nothing is lost, as opening the app does the same work:

- the next cycle starts on day 41;
- results become final on day 42, **by themselves**, once nothing waits for review. After that a record can no longer be corrected, so do spot checks and corrections by the end of day 41. An open flag also holds the results back.

## 8. Try it

- [ ] The website opens, in Bangla and English.
- [ ] `https://salah40-api.vercel.app/api/me` is **refused** with `DIRECT_ACCESS`. This proves nobody can go round the website.
- [ ] Sign in at `/admin/login` with your password, sign out, and again with Google.
- [ ] "পাসওয়ার্ড ভুলে গেছেন?" sends you an email (look in spam too).
- [ ] Authorize a mentor whose email you can read. The welcome email's link works.
- [ ] Start the campaign **from a future date**, and set the awards first.
- [ ] As that mentor: add a child, create a login and record a prayer. Sign in as the child on a phone, and submit one.
- [ ] Wipe it all with `reset-data` (step 5) before the real children start.

## 9. Installing it on a phone

Both need the real `https` address.

- **Android:** open it in Chrome → ⋮ → **Add to Home screen → Install**.
- **iPhone:** open it in **Safari** (no other browser will do) → Share → **Add to Home Screen**.

## Later

| To | Do |
|---|---|
| Put out a new version | Push to GitHub; Vercel does the rest |
| Undo a bad version | Vercel → Deployments → an older one → ⋯ → **Instant Rollback** |
| See what went wrong | Vercel → the API project → Logs. No names or emails are ever logged |
| Change `PROXY_SECRET` | Change it in **both** projects and redeploy both |
| Use your own domain | Add it to the website project, then change `APP_ORIGIN` and Google's redirect URI |

**Production mode needs mail.** With `NODE_ENV=production` the API refuses to start unless `SMTP_URL`, `MAIL_FROM`, `CRON_SECRET`, `PROXY_SECRET` and `ADMIN_EMAILS` are all set, so add `SMTP_URL` and `MAIL_FROM` before switching `NODE_ENV`. In `SMTP_URL` the `@` of the Gmail address is written `%40`: `smtps://you%40gmail.com:<app password>@smtp.gmail.com:465`.

**Late entries** (owner decision 2026-12-13): a prayer reported after its day still counts once verified; see the client's BUSINESS-RULES.md, BR-61.

**Preview deployments cannot sign in.** Only the address in `APP_ORIGIN` can, on purpose.

**Free-plan limits:** Vercel's is for non-commercial use, and its daily job may start up to an hour late. Gmail sends about 500 emails a day.
