# City of Hilliard Public Records Portal

Residents and requesters build their own reports, download them as Excel, CSV or PDF, and
get them by email once, weekly or monthly. No staff time per request.

- **Page:** `index.html` on GitHub Pages, https://hilliardohio.github.io/records/
- **Data service:** `worker.js`, a Cloudflare Worker (https://hilliard-records.ralley.workers.dev)
- **Admin:** https://hilliard-records.ralley.workers.dev/admin (ADMIN_PASSWORD)

## Reports

| Report | Source | Notes |
|---|---|---|
| Permit applications not yet issued | OpenGov PLCE API v2 | Residential and commercial building permits, P&Z applications, Zoning Certificates. ACTIVE records whose issue step is not complete. |
| Pending zoning and BZA cases | OpenGov PLCE API v2 | P&Z (6481) and BZA (6469), ACTIVE. |
| Building permits issued | OpenGov PLCE API v2 | By the date the issue step was completed. Includes the Dodge/Census category summary sheet. |
| Meetings, agendas and minutes | CivicWeb MeetingsService | Agenda, packet and minutes links per meeting. |
| Adopted legislation | CivicWeb Document Center | Ordinance (folder 3770) and Resolution (3775) libraries, by month folder. Links to Municode; does not copy it. |
| Bid tabulations, summaries and notices | hilliardohio.gov media library + staff uploads | Searches the WordPress media library; staff upload new bid summaries on /admin. |

## Rules built into the Worker

- Only record types OpenGov does not mark private, and only form fields not marked internal, are reported. Everything else is treated as public.
- Read-only: nothing writes to OpenGov.
- Every email address confirms by link before it receives anything. Every scheduled email has an unsubscribe link.
- Public traffic reads a KV snapshot; only the scheduled refresh calls OpenGov.
- Built for the Cloudflare Workers **Free** plan: each run makes at most 45 outbound requests (`SUBREQ_BUDGET`), KV is written only when data changes, and the Worker uses 2 of the account's 5 cron triggers (Ask Clark uses 2): every 5 minutes to refresh (calls are spaced `OG_GAP_MS`, default 1500 ms, and a run stops at the first 429 and resumes next run), and every 10 minutes from 12:00 to 13:50 UTC to send due subscriptions.

## Setup (one time)

1. **Repo:** this repo, public, with GitHub Pages on (Settings, Pages, Deploy from branch `main`, folder `/ (root)`).
2. **KV:** Cloudflare dashboard, Workers & Pages, KV, Create namespace `RECORDS_KV`. Paste its id into `wrangler.jsonc`.
3. **Worker:** Workers & Pages, Create, Import a repository, pick this repo. Name it `hilliard-records` (must match `wrangler.jsonc`).
4. **Secrets** (Worker, Settings, Variables and Secrets, type Secret):
   - `OPENGOV_API_KEY`: the same key Ask Clark uses.
   - `ADMIN_PASSWORD`: any strong password.
   - `BREVO_API_KEY`: see email below.
   - Optional `CRON_TOKEN`: a long random string. Lets you (or an outside scheduler) run a job with `POST /cron?job=refresh` or `job=send` and the header `Authorization: Bearer <token>`.
   - Optional `TURNSTILE_SECRET` plus var `TURNSTILE_SITE_KEY` to add a "verify you are human" check to the email form.
5. **Email (free, for testing):**
   1. Create a free mailbox for the sender, for example a new Gmail address used only for this.
   2. Create a free Brevo account at brevo.com (300 emails a day).
   3. In Brevo, Senders, Domains & Dedicated IPs, Senders: add the mailbox and click the link Brevo sends to it.
   4. In Brevo, SMTP & API, API Keys: create a key, save it as the `BREVO_API_KEY` secret.
   5. Put the mailbox in `MAIL_FROM` in `wrangler.jsonc`.
   Brevo rewrites a Gmail sender to one of its own addresses, and some messages may land in spam. That is fine for testing. For production, have IT authenticate a hilliardohio.gov sender in Brevo (or use Microsoft 365) and change `MAIL_FROM`.
6. **First run:** open /admin, sign in, click **Refresh now**. Then click **Read next records** a few times, or let the schedule finish it (about 10 records per call, up to 6 calls every 30 minutes).
   GitHub pauses scheduled workflows in a public repo after 60 days without a commit and emails a warning; re-enable it on the Actions tab.
7. **Check the API shape once:** on /admin, enter one real record id in **Probe API for one record**. Confirm `workflow-steps` (or another path) returns 200. Check that the issue step's name contains "issu". The issued and not-yet-issued reports depend on it.

## Things to check after the first refresh

- `forms_api` in Status: if false, valuation, area, units and contractor are blank. That's OpenGov's Forms API, which has to be on for Hilliard.
- `types` in Status: Zoning Certificate should be found by name. If not, use **List types**, then save the ids in **Type groups**.
- Each type's `attrKeys`: if OpenGov uses a privacy attribute name not in `markedPrivate()` in `worker.js`, add it there.

## Bid tabulations from Bid Express

`public/bidtabs/` holds the published Bid Express bid tabulations (2020 on) as PDF and Excel, served by the Worker as static assets at `/bidtabs/<Bid Express ID>.pdf|.xlsx`. `bidtabs.json` is their index (bid opening date, bids received, low bidder, base totals); the Bids report includes every tab whose bid opening falls in the requested dates. To add new tabs, drop the files in `public/bidtabs/` and add a row to `bidtabs.json`; staff can also upload one-off files on `/admin`.
