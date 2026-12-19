# Shop shipping labels (Shippo)

Staff admin can buy, reprint, and void carrier labels for paid ship orders. Checkout still charges the customer **$4.95** (or free on 2 to 5 sets). That amount stays on the Stripe order as `amountShipping` / export `shipping`. The purchased label cost is stored separately as `actual_label_cost_cents`.

All Shippo calls stay on this server, behind the existing admin session or `ADMIN_TOKEN`. The Shippo token is never sent to the browser, health payload, inventory file, or error JSON.

Avery 5163 mailing labels are still address-only. Printing those does not buy postage.

## Env vars

| Variable | Required | Purpose |
| --- | --- | --- |
| `SHIPPO_API_TOKEN` | yes, to buy labels | `shippo_test_…` or `shippo_live_…`. Unset → shipping writes answer 503. Mode (`test` / `live`) is stored on every shipment so test labels are not treated as live paid labels. |
| `SHIPPO_FROM_NAME` | no | Origin name. Default `Domo Cafe`. |
| `SHIPPO_FROM_STREET1` | no | Default `8340 La Palma Ave`. |
| `SHIPPO_FROM_STREET2` | no | Default `Unit R`. |
| `SHIPPO_FROM_CITY` | no | Default `Buena Park`. |
| `SHIPPO_FROM_STATE` | no | Default `CA`. |
| `SHIPPO_FROM_ZIP` | no | Default `90620`. |
| `SHIPPO_FROM_COUNTRY` | no | Default `US`. |
| `SHIPPO_FROM_PHONE` | no | Optional origin phone. |
| `SHIPPO_FROM_EMAIL` | no | Optional origin email. |
| `SHIPPO_LABEL_FILE_TYPE` | no | Default `PDF`. Also accepts `PDF_4x6` and the other Shippo label types. |
| `SHIPPO_RATE_TTL_MINUTES` | no | Local quote lifetime. Default `60`. Expired rates must be re-quoted; they are not purchased. |
| `SHIPPO_TIMEOUT_MS` | no | HTTP timeout for Shippo calls. Default `20000`. A timeout on `POST /transactions` marks the shipment `uncertain`. |
| `SHIPPING_PROVIDER` | no | Default `shippo`. The back-office workflow talks to a provider adapter so EasyPost can be swapped in later. |

Shippo requests use `https://api.goshippo.com`, `Authorization: ShippoToken …`, and `Shippo-API-Version: 2018-02-08`.

## Staff workflow

On `/shop/admin/`, open a ship order and choose **Postage**:

1. Validate origin and destination (`POST …/shipping/validate`).
2. Confirm or edit mailer weight and dimensions (presets for 1, 2–3, and 4–5 sets).
3. Get live rates (`POST …/shipping/rates`).
4. Pick one rate and buy the label (`POST …/shipping/purchase`). There is no silent auto-buy.
5. Print / open the label. If the signed `label_url` `Expires` time is past, refresh it (`POST …/shipping/label`).
6. Void an unused label (`POST …/shipping/refund`) and refresh refund status (`POST …/shipping/refund/refresh`).
7. If a purchase times out, use **Reconcile purchase** before retrying.

Buying a label does not mark the order shipped. After the label exists, mark shipped with the tracking number.

## Admin endpoints

All of these require the admin session or `Authorization: Bearer <ADMIN_TOKEN>`. Staff and admin can use them. `GET` reads the stored shipment only.

| Method | Path | Role |
| --- | --- | --- |
| `GET` | `/api/admin/orders/:id/shipping` | Stored quote/label, customer shipping cents, actual label cost. Does not call Shippo. |
| `POST` | `/api/admin/orders/:id/shipping/validate` | Validate origin and destination (`validate: true`). Optional destination override in the body. |
| `POST` | `/api/admin/orders/:id/shipping/rates` | Validate, create a Shippo shipment (`async: false`), persist rates. |
| `POST` | `/api/admin/orders/:id/shipping/purchase` | Buy the selected `rateId`. |
| `POST` | `/api/admin/orders/:id/shipping/reconcile` | Look up Shippo transactions for the stored rate / metadata before any retry. |
| `POST` | `/api/admin/orders/:id/shipping/label` | Refresh an expired `label_url` via `GET /transactions/{id}`. |
| `POST` | `/api/admin/orders/:id/shipping/refund` | `POST /refunds` for the current transaction. Duplicate refunds reuse the stored refund. |
| `POST` | `/api/admin/orders/:id/shipping/refund/refresh` | `GET /refunds/{id}` (`QUEUED` / `SUCCESS` / `ERROR`). |

## Idempotency, timeouts, refunds

Shippo `POST /transactions` has no native `Idempotency-Key` header. This server:

1. Writes a unique `idempotency_key` / `purchase_attempt_id` on the order **before** calling Shippo.
2. Sends that key as Shippo `metadata` (100 character limit).
3. Holds an in-process lock and a persisted `purchasing` status so double-clicks share one purchase.
4. On timeout, network error, or Shippo 5xx, stores `uncertain` (not `failed`).
5. On retry or reconcile, calls `GET /transactions/?rate=<rate_id>` (and `GET /transactions/{id}` when a transaction id is stored) and adopts an existing `SUCCESS` / `QUEUED` / `WAITING` label instead of buying another.
6. Starts a new purchase only after reconciliation finds no paid or pending transaction.

Shippo no longer auto-refunds unused USPS labels. Void with `POST /refunds`, then poll `GET /refunds/{id}`. A replacement label can be quoted only after the previous label is `refunded`.

Invalid addresses return Shippo `validation_results.messages` and block purchase. Funding / billing failures store `failed`, release the lock, and can be retried after the Shippo account is funded.

## Shippo vs EasyPost

The workflow is written against a small provider interface (`validateAddress`, `createShipment`, `purchaseLabel`, `getTransaction`, `listTransactionsByRate`, `createRefund`, `getRefund`). EasyPost could replace the Shippo adapter without rewriting staff screens.

Material Shippo limits this implementation had to absorb:

- Label purchase is not idempotent at the HTTP layer, so recovery is local plus a Shippo transaction lookup.
- Signed `label_url`s expire; list endpoints can keep returning the old URL, so reprint uses `GET /transactions/{id}`.
- Unused USPS labels need an explicit refund; status is asynchronous.

EasyPost’s buy call is typically idempotent with its own shipment/buy identifiers, and postage labels are retrieved from the EasyPost shipment object. Address verification and multi-carrier rating exist on both. If EasyPost is added later, keep the same rule: customer-paid shipping stays separate from `actual_label_cost_cents`.
