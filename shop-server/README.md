# Domo Cafe shop server

Small Node service that the static site cannot run on GitHub Pages. It creates Stripe Checkout Sessions, holds inventory so two buyers cannot take the last set, and listens for Stripe webhooks.

Run **one** copy. Inventory is a JSON file. Two replicas will oversell.

Do not put this on the GitHub Pages site. `main` publishes www.domokuncafe.com from Pages, which only serves files. Host this process on Railway as its **own service**, separate from `domokuncafe-staging` and `domokuncafe-dev` (those deploy the marketing site from the repo root).

## What it sells

Domo Cafe Keycap Keychains, $12.00 each. Prices are set in `catalog.js`, not by the browser.

| Variant id | Set | Stock |
| --- | --- | --- |
| `pink-classic` | 4 classic Domo keycaps on a white strip, pink caps | 50 ship (`home`) and 50 cafe pickup (`cafe`) |
| `white-chef` | 3 chef-hat Domo keycaps + 1 Domo Cafe logo keycap | 50 ship and 50 cafe pickup |

Shipping is USPS Ground Advantage, United States only:

- $4.95 when the order has 1 set
- free on 2 to 5 sets
- up to 5 sets per shipped order
- free cafe pickup at 8340 La Palma Ave, Unit R, Buena Park, CA 90620

Ship orders decrement `home`. Pickup orders decrement `cafe`. Checkout collects a US address, email, and phone. Card wallets (Apple Pay, Google Pay, Link) show up when they are enabled on the Stripe account. Guest checkout only. There are no shop accounts.

Stock is reserved when the Checkout Session is created, confirmed on `checkout.session.completed`, released on expiry or a failed async payment, and restored on `charge.refunded`.

## Env vars

Secrets come only from the environment. Copy `.env.example` to `.env` for local runs. `.env` is gitignored. Never commit keys.

| Variable | Required | Purpose |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | yes, to take payment | Stripe secret key. Use `sk_test_...`. A live key refuses to boot unless `STRIPE_ALLOW_LIVE=true`. |
| `STRIPE_WEBHOOK_SECRET` | yes, to trust webhooks | Signing secret from the Stripe webhook (`whsec_...`). |
| `PUBLIC_SITE_URL` | yes | Origin of the shop pages, no path and no trailing slash. Success and cancel URLs are built from this. Local: `http://127.0.0.1:3710`. After the shop is on the cafe domain: `https://domokuncafe.com`. |
| `STRIPE_AUTOMATIC_TAX` | no | Default on. Set `false` if Stripe Tax is not ready yet. |
| `INVENTORY_PATH` | on Railway | File for stock and reservations. Local default: `shop-server/data/inventory.json`. On Railway: `/data/inventory.json`. |
| `CATALOG_PATH` | on Railway | Per-SKU catalog. Defaults to `catalog.json` beside the inventory file. First read seeds only `pink-classic` and `white-chef`. New items stay internal until published. |
| `NOTIFY_PATH` | on Railway | Sold-out emails. Local default: `shop-server/data/notify.json`. On Railway: `/data/notify.json`. |
| `USERS_PATH` | on Railway | Admin and staff accounts, session hashes, and the audit log. Local default: `users.json` beside the inventory file. On Railway: `/data/users.json`. Passwords and passcodes are scrypt hashes. |
| `ADMIN_TOKEN` | yes, for admin | 24+ characters. Break-glass bearer token. It still opens the admin API, and it is the only way to create or reset the first admin account (`POST /api/admin/users/bootstrap`). Without it every `/api/admin` route answers 503. |
| `SHOP_READONLY_API_KEY` | yes, for agents | Bearer token for the read-only REST API (`/api/ro/*`) and MCP (`/mcp`). Unset or empty: those routes answer 503. See `README-readonly-mcp.md`. |
| `RESEND_API_KEY` | for order email | Resend API key. Paid, shipped, and picked-up emails are skipped when it is unset. A missing key or a Resend error is logged and does not undo the order or the fulfillment status. |
| `ORDER_EMAIL_FROM` | no | From address on those emails. Default `Domo Cafe <onboarding@resend.dev>` until a Domo Cafe domain is verified in Resend. |
| `ORDER_ALERT_TO` | no | Shop inbox for the new-order, shipped, and picked-up alerts. Default `managers@domokuncafe.com`. |
| `PORT` | no | Default `3710`. Railway sets this. |
| `SERVE_STATIC` | local only | `true` serves the repo (the cafe site plus `/shop`) from this process. Leave unset on the API-only Railway service. |
| `ALLOW_CHECKOUT_PREVIEW` | no | `true` enables `/shop/success/?session_id=cs_test_preview` as a sample paid order. Keep `false` in production. |
| `CORS_ORIGINS` | no | Extra browser origins, comma-separated. `https://domokuncafe.com` and `https://www.domokuncafe.com` are already allowed. |
| `STRIPE_ALLOW_LIVE` | no | Set `true` only when you mean to charge real cards. |
| `INVENTORY_REQUIRE_CONFIRMED` | no | `true` turns on the inventory guard: a missing inventory file is never seeded with the 50/50 defaults, and `/api/stock`, `/api/notify`, and `/api/checkout` return 503 until every variant has its cafe and home count set in admin while the guard is on. A corrupt file also returns 503. `/api/health` then reports `inventory` as `ok`, `uninitialized`, `unconfirmed`, or `error`, plus `inventoryGuard` and `sellable`. Leave unset to keep the seed. A live key still boots when `STRIPE_ALLOW_LIVE=true`; this guard stays off unless the value is exactly `true`. |
| `SHOP_SALES_PAUSED` | restore / incident | `true` pauses sales on the server: `/api/stock`, `/api/checkout`, and `/api/notify` return 503 and nothing can be reserved, whatever the inventory file says. It is a service variable, so a volume restore cannot clear it. Stripe webhooks, the sweep, checkout abandon, the success page, refunds, and staff admin (including stock counts) keep working, so payments in flight are still recorded. `/api/health` adds `salesPaused: true` and reports `sellable: false`. Keep the Stripe key and webhook secret in place while paused. Leave unset on staging. |
| `INVENTORY_CONFIRMED_AFTER` | restore (guard on) | An ISO time such as `2026-12-16T06:00:00Z`. Counts confirmed before it no longer count, so a restored file reads `unconfirmed` until all four counts are saved again after that time. An unparseable value fails closed. Health shows it as `confirmedAfter`. With the guard on, a paid Checkout Session whose reservation is missing from an existing inventory file is recorded as a paid order flagged `recovered` (no stock change, no order email) instead of failing its webhook forever. |

The browser learns the API origin from `shop/config.js` (`window.DOMO_SHOP_API_BASE`). That value is public. Leave it empty when this server also serves the pages. On GitHub Pages, set it to this service’s Railway origin.

## Run locally

From `shop-server/`, with Node 20+:

```bash
npm install
cp .env.example .env
# edit .env and put your Stripe test secret in STRIPE_SECRET_KEY
SERVE_STATIC=true ALLOW_CHECKOUT_PREVIEW=true npm start
```

Open http://127.0.0.1:3710/shop/

`npm test` covers inventory, shipping amounts, the US-only Checkout payload, oversell refusal, webhook signature checks, refunds, and the notify-me list. Tests do not call Stripe’s network.

Forward webhooks to your machine with the Stripe CLI (the CLI prints a `whsec_` value; put that in `STRIPE_WEBHOOK_SECRET`):

```bash
stripe listen --forward-to localhost:3710/api/webhook
```

Test card: `4242 4242 4242 4242`, any future expiry, any CVC, any US address.

## Railway

1. In the existing Domo Cafe Railway project, create a **new service**. Set the repo root directory to `shop-server` (not the repo root). One replica.
2. Generate a public domain. That hostname is the API origin.
3. Add a volume mounted at `/data`. Without it, a redeploy resets stock to 50/50 and deletes notify-me emails.
4. Set `INVENTORY_PATH=/data/inventory.json` and `NOTIFY_PATH=/data/notify.json`.
5. Set `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `PUBLIC_SITE_URL`.
6. Do not set `SERVE_STATIC` on this service. The cafe site stays on GitHub Pages (and the existing Railway marketing services).
7. Health check: `GET /api/health`.

`railway.toml` in this folder sets the start command and health check. This service is not wired into `.github/workflows/deploy.yml` on purpose. That workflow deploys the marketing site. Deploy this service from the Railway dashboard (or `railway up` with the service root set to `shop-server`) so a docs change on `main` cannot silently republish checkout.

## Register the Stripe webhook

Stripe Dashboard → Developers → Webhooks → Add endpoint. Use **test mode** until you are ready to charge real cards.

Endpoint:

```text
https://YOUR-RAILWAY-DOMAIN/api/webhook
```

Events:

- `checkout.session.completed`
- `checkout.session.expired`
- `checkout.session.async_payment_succeeded`
- `checkout.session.async_payment_failed`
- `charge.refunded`

Copy the signing secret into `STRIPE_WEBHOOK_SECRET` and redeploy. The route checks the signature and rejects anything else.

Stripe Tax (so `automatic_tax` works): in test mode, turn on Stripe Tax and set the head-office origin address. If session creation fails with an origin-address error, fix that in the Dashboard or set `STRIPE_AUTOMATIC_TAX=false`.

Wallets: enable Apple Pay, Google Pay, and Link in the Stripe Dashboard (test mode). Checkout does not pin `payment_method_types` to card, so those wallets can appear. Add the shop domain where Apple Pay asks for a domain association file.

## Routes

| Method | Path | Role |
| --- | --- | --- |
| `GET` | `/api/health` | Process is up. Reports whether a Stripe key is set. Does not reveal the key. |
| `GET` | `/api/stock` | Counts left per variant, split into `home` (ship) and `cafe` (pickup). |
| `GET` | `/api/catalog` | Published catalog items only (`visible: true` and not archived), with live stock. |
| `GET` | `/api/catalog/images/:filename` | Uploaded catalog photos from `/data/catalog-images/`. |
| `POST` | `/api/checkout` | Checks stock, reserves it, opens a Checkout Session. |
| `POST` | `/api/checkout/abandon` | Expires an open session and puts the hold back. The cancel page calls this. |
| `GET` | `/api/checkout/session?session_id=` | Receipt details for the success page. |
| `POST` | `/api/notify` | Saves an email when that variant’s total is 0. |
| `POST` | `/api/webhook` | Stripe events. Raw body, signed. |
| `GET` | `/api/ro/*` | Read-only shop data for agents. Requires `Authorization: Bearer <SHOP_READONLY_API_KEY>`. |
| `POST` | `/mcp` | Streamable HTTP MCP for the same read-only shop data. Same bearer token. |

Notify-me addresses are only in the notify file. Nothing sends mail yet. Read the file on the volume when you are ready to write those people.

## What Izzy configures

1. Create the Railway service described above. Do not merge this branch to `main` until the API is up and `shop/config.js` points at it. Merging `main` publishes www.
2. Stripe test secret → `STRIPE_SECRET_KEY`. Webhook signing secret → `STRIPE_WEBHOOK_SECRET`. Shop origin → `PUBLIC_SITE_URL`.
3. Volume at `/data`, plus `INVENTORY_PATH`, `NOTIFY_PATH`, and `USERS_PATH=/data/users.json`. Set `ADMIN_TOKEN` to a random string of at least 24 characters. Keep that token out of chat and out of the repo.
4. Register the webhook events listed above, on the Railway URL.
5. Turn on Stripe Tax (or set `STRIPE_AUTOMATIC_TAX=false`).
6. Turn on the wallets you want, and Apple Pay’s domain file if you use it.
7. Set `window.DOMO_SHOP_API_BASE` in `shop/config.js` to the Railway origin before the shop is served from GitHub Pages.
8. Replace `/shop/img/keychain-pink.jpg` and `/shop/img/keychain-white-chef.jpg` (see `shop/README.md`) and remove the placeholder labels.
9. Read the draft returns page (`/shop/returns/`) and the privacy page before calling them final. The returns page is marked draft in the UI.
10. Customer checkout still charges $4.95 shipping (or free on 2 to 5 sets). Carrier labels can be bought from staff admin through Shippo as native `PDF_4x6` files for the Rollo Wireless. See `README-shipping.md`. The checkout line stays the customer-facing promise and is stored separately from the actual label cost.
11. Keep a single replica. Hand-editing `inventory.json` while an order is in flight can race the next write. The first run starts at 50 cafe and 50 home per variant the first time the file is missing. Deleting the file resets stock.
12. Stay on test keys until a real card should be charged. Live mode needs `STRIPE_ALLOW_LIVE=true`, a live secret key, and a live webhook secret.
13. Bootstrap the first admin, then add staff. See below.

## Admin and staff accounts

Two roles sign in at `/shop/admin/`.

- **Admin** uses a `domokuncafe.com` email and a password of at least 12 characters. An admin can do every existing admin action (orders, fulfillment, Stripe refresh, mailing labels, inventory, export) and can add or reset accounts.
- **Staff** uses a username (first initial + last name, such as `jsmith`, case-insensitive) and a numeric passcode of 4 to 6 digits (the Toast PIN). Staff can work daily queues, verify SKUs, enter scale weight, print packing slips, buy or reprint 4×6 labels, record handoff notes, and move orders through the fulfillment states. Staff cannot cancel, refund an order, edit order details, void a carrier label, override verification, change inventory, export, or manage users. Those routes answer 403. The full matrix is in `README-shipping.md`.

Marking an order shipped or picked up emails the buyer from `ORDER_EMAIL_FROM` and alerts `ORDER_ALERT_TO`. That includes the legacy shipped and picked-up statuses, plus handoff or in transit for a ship order and delivered for a cafe pickup. Mail is sent once when the order enters that shipped or picked-up step. Saving again, moving from handoff to in transit, stepping back, or Refresh from Stripe does not send that mail again. Stepping back and then shipping or picking up again is a new transition, so it sends again. If Resend is unset or returns an error, the new status still saves.

Sessions last 8 hours for an admin and 12 hours for staff. The browser keeps a bearer token for the tab. The server also sets an HttpOnly, SameSite=Strict cookie (`Secure` on HTTPS). Five failed sign-in attempts on one account, or from one IP, lock that account or IP for 15 minutes.

`ADMIN_TOKEN` stays the break-glass path. It is not a person’s password. Use it once to create the admin, and again only if that password has to be reset.

### Bootstrap the first admin

From a machine that can reach the shop server, with your own email and a password you choose (do not send the password in chat):

```bash
curl -sS -X POST "$SHOP_ORIGIN/api/admin/users/bootstrap" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"email":"you@domokuncafe.com","password":"choose-a-password-12-or-more","name":"Your Name"}'
```

Then open `/shop/admin/`, choose Admin, and sign in with that email and password. To reset the same admin later, repeat the command with the same email and a new password. If a different admin already exists, bootstrap will not create a second one; sign in and use Users, or reset the existing admin by email.

### Add staff

Signed in as an admin, open Users. Enter the person’s name, username (`jsmith`), and 4–6 digit passcode. Reset passcode, disable, and remove are on that same list. A disabled person cannot sign in. The admin changes their own password on that page (12+ characters); that signs them out.

Each fulfillment, inventory, and user change is stored with the user id, role, and time. The orders table shows who last moved the order.
