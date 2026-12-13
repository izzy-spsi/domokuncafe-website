# Domo Cafe shop server

Small Node service that the static site cannot run on GitHub Pages. It creates Stripe Checkout Sessions, holds inventory so two buyers cannot take the last set, and listens for Stripe webhooks.

Run **one** copy. Inventory is a JSON file. Two replicas will oversell.

Do not put this on the GitHub Pages site. `main` publishes www.domokuncafe.com from Pages, which only serves files. Host this process on Railway as its **own service**, separate from `domokuncafe-staging` and `domokuncafe-dev` (those deploy the marketing site from the repo root).

## What it sells

Domo Cafe Keycap Keychains, $12.99 each. Prices are set in `catalog.js`, not by the browser.

| Variant id | Set | Stock |
| --- | --- | --- |
| `pink-classic` | 4 classic Domo keycaps on a white strip, pink caps | 50 ship (`home`) and 50 cafe pickup (`cafe`) |
| `white-chef` | 3 chef-hat Domo keycaps + 1 Domo Cafe logo keycap | 50 ship and 50 cafe pickup |

Shipping is USPS Ground Advantage, United States only:

- $4.95 when the order has 1 item
- free when the order has 2 or more items
- free cafe pickup at 8340 La Palma Ave Ste R, Buena Park, CA 90620

Ship orders decrement `home`. Pickup orders decrement `cafe`. Checkout collects a US address, email, and phone. Card wallets (Apple Pay, Google Pay, Link) show up when they are enabled on the Stripe account. Guest checkout only. There are no shop accounts.

Stock is reserved when the Checkout Session is created, confirmed on `checkout.session.completed`, released on expiry or a failed async payment, and restored on `charge.refunded`.

## Env vars

Secrets come only from the environment. Copy `.env.example` to `.env` for local runs. `.env` is gitignored. Never commit keys.

| Variable | Required | Purpose |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | yes, to take payment | Stripe secret key. Use `sk_test_...`. A live key refuses to boot unless `STRIPE_ALLOW_LIVE=true`. |
| `STRIPE_WEBHOOK_SECRET` | yes, to trust webhooks | Signing secret from the Stripe webhook (`whsec_...`). |
| `PUBLIC_SITE_URL` | yes | Origin of the shop pages, no path and no trailing slash. Success, cancel, and Checkout product-image URLs are built from this. Local: `http://127.0.0.1:3710`. On the shop subdomain: `https://shop.domokuncafe.com`. |
| `STRIPE_AUTOMATIC_TAX` | no | Default on. Set `false` if Stripe Tax is not ready yet. |
| `INVENTORY_PATH` | on Railway | File for stock and reservations. Local default: `shop-server/data/inventory.json`. On Railway: `/data/inventory.json`. |
| `NOTIFY_PATH` | on Railway | Sold-out emails. Local default: `shop-server/data/notify.json`. On Railway: `/data/notify.json`. |
| `STAFF_PATH` | no | Staff users and sessions. Default: `staff.json` in the same directory as `INVENTORY_PATH` (on Railway, `/data/staff.json` on the existing volume). |
| `PORT` | no | Default `3710`. Railway sets this. |
| `SHOP_HOST` | no | Hostname that should open the shop at `/`. Default `shop.domokuncafe.com`. Other hosts (staging, localhost) keep the current site. |
| `CAFE_SITE_URL` | no | Main-site origin for cafe nav and footer links on `SHOP_HOST`. Default `https://domokuncafe.com`. No path and no trailing slash. |
| `SERVE_STATIC` | shop subdomain | `true` serves the repo from this process. Required on the `shop.domokuncafe.com` service. Leave unset on the API-only Railway service. Local preview uses it too. |
| `ALLOW_CHECKOUT_PREVIEW` | no | `true` enables `/shop/success/?session_id=cs_test_preview` as a sample paid order. Keep `false` in production. |
| `CORS_ORIGINS` | no | Extra browser origins, comma-separated. `https://domokuncafe.com`, `https://www.domokuncafe.com`, and `https://shop.domokuncafe.com` (or `https://` plus `SHOP_HOST`) are already allowed. |
| `STRIPE_ALLOW_LIVE` | no | Set `true` only when you mean to charge real cards. |
| `ADMIN_TOKEN` | for staff admin | Break-glass bearer for `/api/admin/*`. 24+ random characters. Use it to create the first admin. Email sign-in keeps working after that, including if you later remove the token and at least one user exists. With no token and no users, admin answers 503. |
| `ROYALTY_DEFAULT_RATE` | no | Royalty on product revenue in the export. Default `0.08` (NHK DTC rate from the merch PRD). |
| `ROYALTY_RATES` | no | JSON per variant, e.g. `{"pink-classic":0.08,"white-chef":0}`. Overrides the default. |

The browser learns the API origin from `shop/config.js` (`window.DOMO_SHOP_API_BASE`). That value is public. Leave it empty when this server also serves the pages (localhost and `shop.domokuncafe.com`). On GitHub Pages, set it to this service’s Railway origin.

## Shop subdomain

`domokuncafe.com` stays on GitHub Pages from `main`. The merch shop is a separate Railway service on this branch, at `shop.domokuncafe.com`. Do not point that domain at the marketing service (`node server.js` at the repo root). That process falls unknown paths back to the cafe homepage and does not run checkout.

When the request `Host` is `SHOP_HOST` (default `shop.domokuncafe.com`) and `SERVE_STATIC=true`:

- `GET /` and `GET /index.html` redirect to `/shop/`.
- Shop HTML is served from this host. Cafe links in the nav and footer (home, menu, events, community, reservations, and any other root path that is not `/shop` or a static asset) are rewritten to `CAFE_SITE_URL` (default `https://domokuncafe.com`). Shop links, stylesheets, scripts, and images stay here.
- Canonical and Open Graph URLs that were `https://domokuncafe.com/shop...` follow `PUBLIC_SITE_URL`.
- A path with no file, and cafe HTML such as `/events/`, returns 404. It does not serve the cafe homepage.
- Any other `Host` (localhost, staging) is unchanged: `/` is the cafe homepage and shop links stay relative.

Stripe return URLs are `{PUBLIC_SITE_URL}/shop/success/` and `{PUBLIC_SITE_URL}/shop/cancel/`. Product images use the same origin when it is `https`. The webhook stays `POST /api/webhook` on this service (`https://shop.domokuncafe.com/api/webhook` once the domain is attached). Staff admin is `https://shop.domokuncafe.com/shop/admin/`. It sends `Authorization: Bearer` from `sessionStorage`. Leave `DOMO_SHOP_API_BASE` empty so the browser calls this same origin. No cookie `Domain` is set, so the token is not shared with `domokuncafe.com`.

Railway settings for this service (set them in the dashboard; do not add a repo-root `railway.toml`, or a later merge could change the marketing services):

| Setting | Value |
| --- | --- |
| Branch | `jarvis/merch-shop-tax-admin` (this branch, not `main`) |
| Root directory | repository root (not `shop-server`) |
| Build command | `npm install --prefix shop-server` |
| Start command | `node shop-server/server.js` |
| Custom domain | `shop.domokuncafe.com` |
| Health check | `/api/health` |
| Replicas | 1 |
| Volume | mount at `/data` |

Env for that service: `SERVE_STATIC=true`, `PUBLIC_SITE_URL=https://shop.domokuncafe.com`, `INVENTORY_PATH=/data/inventory.json`, `NOTIFY_PATH=/data/notify.json`, plus `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `ADMIN_TOKEN`. Optional: `SHOP_HOST`, `CAFE_SITE_URL`. Do not set `STRIPE_ALLOW_LIVE` until real cards should be charged.

`shop-server/railway.toml` is for an API-only service whose root directory is `shop-server`. That layout cannot see the HTML in the parent folder. The subdomain service uses the table above instead.

## Run locally

From `shop-server/`, with Node 20+:

```bash
npm install
cp .env.example .env
# edit .env and put your Stripe test secret in STRIPE_SECRET_KEY
SERVE_STATIC=true ALLOW_CHECKOUT_PREVIEW=true npm start
```

Open http://127.0.0.1:3710/shop/

`npm test` covers inventory, shipping amounts, the US-only Checkout payload, oversell refusal, webhook signature checks, refunds, the notify-me list, and the shop host. A request with `Host: shop.domokuncafe.com` gets `/` redirected to `/shop/`, cafe nav links on `https://domokuncafe.com`, and a 404 for unknown paths. Localhost and a staging host still get the cafe homepage and relative shop links. Tests do not call Stripe’s network.

Forward webhooks to your machine with the Stripe CLI (the CLI prints a `whsec_` value; put that in `STRIPE_WEBHOOK_SECRET`):

```bash
stripe listen --forward-to localhost:3710/api/webhook
```

Test card: `4242 4242 4242 4242`, any future expiry, any CVC, any US address.

## Railway (API only)

The steps below are the API-only service (root directory `shop-server`, pages stay elsewhere). For `shop.domokuncafe.com`, use [Shop subdomain](#shop-subdomain) instead. Run one copy of this process. Two services writing the same inventory file will oversell.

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

Stripe Tax (so `automatic_tax` works): set the head-office address (the cafe) and add a California registration. Without a registration Stripe Tax computes $0. If session creation fails with an origin-address error, fix that in the Dashboard or set `STRIPE_AUTOMATIC_TAX=false`.

Tax behavior: prices and the shipping rate are tax-exclusive. Products use `txcd_99999999` (general tangible goods); shipping uses `txcd_92010001`. Shipped orders are taxed by the delivery address (Checkout shows tax after the address is entered). Pickup orders create a Stripe Customer whose shipping address is the cafe (8340 La Palma Ave Ste R, Buena Park, CA 90620), so Stripe Tax uses the cafe as the tax location and Checkout skips the shipping-address form (billing address is still collected).

Wallets: enable Apple Pay, Google Pay, and Link in the Stripe Dashboard (test mode). Checkout does not pin `payment_method_types` to card, so those wallets can appear. Add the shop domain where Apple Pay asks for a domain association file.

## Routes

| Method | Path | Role |
| --- | --- | --- |
| `GET` | `/api/health` | Process is up. Reports whether a Stripe key is set. Does not reveal the key. |
| `GET` | `/api/stock` | Counts left per variant, split into `home` (ship) and `cafe` (pickup). |
| `POST` | `/api/checkout` | Checks stock, reserves it, opens a Checkout Session. |
| `POST` | `/api/checkout/abandon` | Expires an open session and puts the hold back. The cancel page calls this. |
| `GET` | `/api/checkout/session?session_id=` | Receipt details for the success page. |
| `POST` | `/api/notify` | Saves an email when that variant’s total is 0. |
| `POST` | `/api/webhook` | Stripe events. Raw body, signed. |
| `GET` | `/api/admin/orders` | Staff. Paid orders with customer, address, totals, fulfillment status. |
| `GET` | `/api/admin/orders/:id` | Staff. One order (`?refresh=1` re-reads fee/net from Stripe). |
| `POST` | `/api/admin/orders/:id/status` | Staff. `{status}`: paid → packed → shipped (`trackingNumber` required) or picked_up (pickup orders). One step back allowed. |
| `GET` | `/api/admin/inventory` | Staff. Cafe vs home stock, units held in open checkouts, count log. |
| `POST` | `/api/admin/inventory` | Staff. `{variantId, location: cafe|home, count, reason}` sets a counted level. |
| `GET` | `/api/admin/export/orders?since=` | Staff. Dashboard export (cents): gross, productRevenue, shipping, tax, stripeFee, net (balance transaction), refunded, per-line royalty, fulfillment status. |
| `POST` | `/api/admin/login` | Public (admin must be configured). `{email, password}` → session token (12 hours) and an HttpOnly `domo_shop_session` cookie. Wrong email and wrong password share one error. |
| `POST` | `/api/admin/logout` | Signed in. Revokes that session. The admin token itself is not revoked. |
| `GET` | `/api/admin/me` | Signed in. Name, email, role. `bootstrap: true` when the caller used `ADMIN_TOKEN`. |
| `POST` | `/api/admin/me/password` | A user account. `{currentPassword, newPassword}`. |
| `GET` | `/api/admin/users` | Admin. List without password hashes. |
| `POST` | `/api/admin/users` | Admin. `{name, email, role: admin\|staff, password, active?}`. |
| `PATCH` | `/api/admin/users/:id` | Admin. Name, email, role, active, and optional `password` (sets a new one). |
| `DELETE` | `/api/admin/users/:id` | Admin. Signs that person out. |

Staff routes take `Authorization: Bearer` (a session token or `ADMIN_TOKEN`) or the session cookie. The staff page is `/shop/admin/` (noindex, disallowed in robots.txt). It keeps the bearer in `sessionStorage` for that tab. The cookie is for same-origin calls (this process serving the pages). The staging web app and API are different hosts, so the page uses the bearer. Passwords are scrypt hashes. Only the hash of a session token is stored. The last active admin cannot be deleted, demoted, or turned off.

Nothing in the shop sends mail (notify-me only writes a file), so there is no emailed reset link. An admin sets a new password on the Users tab and tells the person. A signed-in user changes their own on the Account tab. Every password field has a Show/Hide control.

`scripts/sync-orders-to-sps.js` reads the export and, only with `--send`, POSTs it to `$SPS_API_URL/api/domo/merch-orders` (default `http://127.0.0.1:4000`). Without `--send` it is a dry run. It still authenticates with `ADMIN_TOKEN`.

Notify-me addresses are only in the notify file. Nothing sends mail yet. Read the file on the volume when you are ready to write those people.

## What Izzy configures

1. Create the Railway service described above. Do not merge this branch to `main` until the API is up and `shop/config.js` points at it. Merging `main` publishes www.
2. Stripe test secret → `STRIPE_SECRET_KEY`. Webhook signing secret → `STRIPE_WEBHOOK_SECRET`. Shop origin → `PUBLIC_SITE_URL`.
3. Volume at `/data`, plus `INVENTORY_PATH` and `NOTIFY_PATH`. Staff accounts are written to `staff.json` in that same directory. Set `STAFF_PATH` only if you want a different file. No second volume.
4. Create the first admin: open `/shop/admin/`, choose “Sign in with the admin token”, paste `ADMIN_TOKEN`, open Users, and add an admin (name, email, password). Sign out, then sign in with that email. Do not delete or demote the last admin.
5. Register the webhook events listed above, on the Railway URL.
6. Turn on Stripe Tax (or set `STRIPE_AUTOMATIC_TAX=false`).
7. Turn on the wallets you want, and Apple Pay’s domain file if you use it.
8. Set `window.DOMO_SHOP_API_BASE` in `shop/config.js` to the Railway origin before the shop is served from GitHub Pages.
9. Replace `/shop/img/keychain-pink.jpg` and `/shop/img/keychain-white-chef.jpg` (see `shop/README.md`) and remove the placeholder labels.
10. Read the draft returns page (`/shop/returns/`) and the privacy page before calling them final. The returns page is marked draft in the UI.
11. USPS labels are not bought by this server. The checkout line is the customer-facing promise. Buy postage when you pack.
12. Keep a single replica. Hand-editing `inventory.json` while an order is in flight can race the next write. The first run starts at 50 cafe and 50 home per variant the first time the file is missing. Deleting the file resets stock.
13. Stay on test keys until a real card should be charged. Live mode needs `STRIPE_ALLOW_LIVE=true`, a live secret key, and a live webhook secret.
