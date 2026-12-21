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
| `SHIPPO_LABEL_FILE_TYPE` | no | Default `PDF_4x6` so purchased labels are native 4×6 inch thermal PDFs. An explicit value still wins (`PDF`, `PDF_4x6`, and the other Shippo label types). |
| `SHIPPO_RATE_TTL_MINUTES` | no | Local quote lifetime. Default `60`. Expired rates must be re-quoted; they are not purchased. |
| `SHIPPO_TIMEOUT_MS` | no | HTTP timeout for Shippo calls. Default `20000`. A timeout on `POST /transactions` marks the shipment `uncertain`. |
| `SHIPPING_PROVIDER` | no | Default `shippo`. The back-office workflow talks to a provider adapter so EasyPost can be swapped in later. |

Shippo requests use `https://api.goshippo.com`, `Authorization: ShippoToken …`, and `Shippo-API-Version: 2018-02-08`.

## Staff workflow

On `/shop/admin/`, work the daily queues, then open **Work order**:

1. Start picking and verify every SKU and the exact ordered quantity.
2. Save a package preset and the scale weight (oz, lb+oz, or grams).
3. Print a packing slip. That never buys postage and never shows label cost.
4. Open **Postage**: validate the address, get live rates, pick one USPS rate, and buy the label. UPS rates are listed for comparison, but UPS buying is disabled for now. There is no silent auto-buy.
5. Print the 4×6 label. Staff admin rasterizes the stored PDF (or PNG) to a sharp image and opens the system print dialog. If the signed `label_url` `Expires` time is past, reprint refreshes it with `GET /transactions/{id}` and does **not** buy another label.
6. Mark label created, record handoff and the acceptance scan note, then move the order to in transit and delivered.
7. If a purchase times out, use **Reconcile purchase** before retrying.

Buying a label does not mark the order shipped. Voiding or refunding a label is admin-only.

Legacy stored statuses (`paid`, `packed`, `shipped`, `picked_up`) still load. The admin view maps them to `unfulfilled`, `packed`, `in_transit`, and `delivered` without rewriting the inventory file. Cafe pickup still ends at picked up.

## Permission matrix

| Action | Staff | Admin |
| --- | --- | --- |
| Daily queues, open an order, refresh Stripe details | yes | yes |
| Verify SKUs and quantities | yes | yes |
| Package presets on the order, scale weight | yes | yes |
| Edit the saved preset catalog | no | yes |
| Packing slip, Avery 5163 mailing label | yes | yes |
| Validate address, fetch rates, buy label | yes | yes |
| Reprint a purchased 4×6 label | yes | yes |
| Record handoff and acceptance scan notes | yes | yes |
| Normal fulfillment transitions, flag exception | yes | yes |
| Void / refund a label | no | yes |
| Override verification or rewind a restricted transition | no | yes |
| Resolve an exception | no | yes |
| User management, stock adjustments | no | yes |
| Export orders or the full audit log | no | yes |

Staff writes that need admin answer 403.

## Rollo Wireless 4×6 AirPrint

The Rollo Wireless is an AirPrint-compatible Wi-Fi label printer. Load 4×6 thermal labels.

**iPhone / iPad**

1. Join the same Wi-Fi as the Rollo. Install the Rollo app if the printer is not already on the network.
2. In staff admin, open the purchased label and tap **Print 4×6 label**. The preview stays armed for AirPrint.
3. Tap **Open print dialog**. The system print / AirPrint sheet opens in that same tap. Choose the Rollo printer.
4. Set paper size to **4×6**. Turn scaling off if the sheet offers it (100%).
5. Confirm Print. iOS always asks for that confirmation.
6. **Open raw PDF** is a manual fallback if the image preview cannot be used.

**Mac**

1. Add the Rollo as an AirPrint or Wi-Fi printer in System Settings.
2. Open the 4×6 label and choose Print.
3. Select the Rollo, paper size 4×6, and scale 100%.
4. Confirm the print dialog.

The shop never promises silent or one-click background printing. The browser or AirPrint dialog always asks the person at the counter to confirm the printer and 4×6 paper. Reprint uses the stored Shippo `transaction_id` and can refresh an expired signed URL; it does not purchase a second label.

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
| `POST` | `/api/admin/orders/:id/shipping/reprint` | Reprint the stored label. Refreshes an expired URL. Never calls `POST /transactions`. |
| `GET` | `/api/admin/orders/:id/shipping/label-file` | Streams the purchased PDF (or PNG) for the 4×6 print view. Staff admin draws that file as a 300 DPI image before AirPrint. |
| `POST` | `/api/admin/orders/:id/shipping/refund` | Admin only. `POST /refunds` for the current transaction. Duplicate refunds reuse the stored refund. |
| `POST` | `/api/admin/orders/:id/shipping/refund/refresh` | Admin only. `GET /refunds/{id}` (`QUEUED` / `SUCCESS` / `ERROR`). |
| `GET` | `/api/admin/queues` | Daily fulfillment queues and counts. Optional `queue` and `date`. |
| `GET` | `/api/admin/orders/:id/packing-slip` | Packing slip data. No postage, no label cost. |
| `POST` | `/api/admin/orders/:id/fulfillment/verify` | Confirm a SKU and exact quantity. |
| `POST` | `/api/admin/orders/:id/fulfillment/package` | Save preset and scale weight for rating. |
| `POST` | `/api/admin/orders/:id/fulfillment/transition` | Move the canonical fulfillment state. |
| `POST` | `/api/admin/orders/:id/fulfillment/handoff` | Record carrier handoff and acceptance note. |
| `POST` | `/api/admin/handoff/batch` | Hand off today’s `label_created` orders. |
| `GET` | `/api/admin/export/audit` | Admin only. Full per-order fulfillment audit log. |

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
