# Read-only shop API and MCP

This is a **read-only** window onto Domo Cafe shop data for Izzy's other agents (Domo CFO, Buzz, Omod, Jarvis, and similar). It lives on the same `domo-shop-api` process as checkout. It cannot create checkouts, change stock, fulfill orders, refund, or open admin sessions.

Checkout, Stripe webhooks, and admin write routes are unchanged. Agents do **not** get `ADMIN_TOKEN`, staff passwords, Railway SSH, or Stripe keys.

## What it exposes

Authenticated REST (`Authorization: Bearer <SHOP_READONLY_API_KEY>`):

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/ro/health` | Read-only API is enabled and inventory data is readable. Returns a timestamp. |
| `GET` | `/api/ro/summary` | Paid order count, revenue breakdown, units sold by SKU, fulfillment counts, live stock, unpaid/expired checkouts, last order time. |
| `GET` | `/api/ro/orders` | Orders newest-first. Paid only unless `includeUnpaid=true`. Filters: `status`, `fulfillmentStatus`, `since`, `until`, `limit`, `offset`. |
| `GET` | `/api/ro/orders/:id` | One order by reservation/order ID. |
| `GET` | `/api/ro/inventory` | Stock on hand, active holds, available units, SKU metadata, adjustment history. |
| `GET` | `/api/ro/catalog` | Products, SKUs, prices, descriptions, shipping rules. |

Streamable HTTP MCP at `/mcp` (same bearer token):

- `get_shop_summary`
- `list_orders`
- `get_order`
- `get_inventory`
- `get_catalog`

Every tool is annotated `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`.

Order payloads include line items, totals, fulfillment/tracking, Stripe Checkout Session and PaymentIntent IDs, customer name and email, and ship-to **city and state**. They never include card data, phone numbers, street addresses, cart tokens, or checkout URLs.

This API never reads `users.json`, password hashes, admin sessions, lockouts, Stripe secrets, or raw environment variables.

## Security behavior

- Dedicated env var: `SHOP_READONLY_API_KEY`. Do not reuse `ADMIN_TOKEN`.
- Auth is `Authorization: Bearer <token>`, compared with `crypto.timingSafeEqual`.
- **Fail closed:** if the env var is unset or empty, `/api/ro/*` and `/mcp` return `503 Service Unavailable`. Data is never served unauthenticated.
- Missing or wrong token: `401`.
- `/api/ro/*` accepts GET only. POST/PUT/PATCH/DELETE return `405`.
- `/api/ro/*` and `/mcp` share a rate limit of 180 requests per minute per IP.
- Every response sets `Cache-Control: no-store`.

## Generate and set the key on Railway

Do this on the existing shop API service. Do not put the key in git, chat, or the marketing site.

1. Generate a token:

```bash
openssl rand -hex 32
```

2. Open Railway → project **domokuncafe-website** → service **domo-shop-api**.
3. Open **Variables**.
4. Add `SHOP_READONLY_API_KEY` with the generated value.
5. Redeploy the service if Railway does not restart it automatically.
6. Confirm:

```bash
curl -sS -D- "$SHOP_API/api/ro/health" \
  -H "Authorization: Bearer $SHOP_READONLY_API_KEY"
```

`$SHOP_API` is the `domo-shop-api` public origin, for example `https://<api-domain>`.

To turn the read-only API off, delete `SHOP_READONLY_API_KEY` or set it empty. The routes then answer 503. Checkout and admin keep running.

Keep one replica. This process still owns `inventory.json`.

## Example curl calls

```bash
export SHOP_API="https://<api-domain>"
export SHOP_READONLY_API_KEY="paste-the-railway-value"

curl -sS "$SHOP_API/api/ro/health" \
  -H "Authorization: Bearer $SHOP_READONLY_API_KEY"

curl -sS "$SHOP_API/api/ro/summary" \
  -H "Authorization: Bearer $SHOP_READONLY_API_KEY"

curl -sS "$SHOP_API/api/ro/orders?limit=20" \
  -H "Authorization: Bearer $SHOP_READONLY_API_KEY"

curl -sS "$SHOP_API/api/ro/orders?includeUnpaid=true&status=held" \
  -H "Authorization: Bearer $SHOP_READONLY_API_KEY"

curl -sS "$SHOP_API/api/ro/orders/res_replace_me" \
  -H "Authorization: Bearer $SHOP_READONLY_API_KEY"

curl -sS "$SHOP_API/api/ro/inventory" \
  -H "Authorization: Bearer $SHOP_READONLY_API_KEY"

curl -sS "$SHOP_API/api/ro/catalog" \
  -H "Authorization: Bearer $SHOP_READONLY_API_KEY"
```

MCP initialize:

```bash
curl -sS -D- "$SHOP_API/mcp" \
  -H "Authorization: Bearer $SHOP_READONLY_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'
```

Copy the `Mcp-Session-Id` response header into later MCP calls:

```bash
curl -sS "$SHOP_API/mcp" \
  -H "Authorization: Bearer $SHOP_READONLY_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Mcp-Session-Id: $MCP_SESSION" \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

curl -sS "$SHOP_API/mcp" \
  -H "Authorization: Bearer $SHOP_READONLY_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Mcp-Session-Id: $MCP_SESSION" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

curl -sS "$SHOP_API/mcp" \
  -H "Authorization: Bearer $SHOP_READONLY_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Mcp-Session-Id: $MCP_SESSION" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_shop_summary","arguments":{}}}'
```

## Add the MCP server to Grok Bot / MCP clients

Use Streamable HTTP, not stdio.

- URL: `https://<api-domain>/mcp`
- Header: `Authorization: Bearer <SHOP_READONLY_API_KEY>`

Grok Bot / Cursor-style MCP config:

```json
{
  "mcpServers": {
    "domo-shop-readonly": {
      "url": "https://<api-domain>/mcp",
      "headers": {
        "Authorization": "Bearer <SHOP_READONLY_API_KEY>"
      }
    }
  }
}
```

Replace `<api-domain>` with the `domo-shop-api` Railway hostname. Store the bearer token in the client's secret store. Do not commit it.

After connecting, the client should list the five read-only tools above. If `/mcp` returns 503, `SHOP_READONLY_API_KEY` is not set on `domo-shop-api`. If it returns 401, the header is missing or the token does not match.

## Local run

From `shop-server/`:

```bash
SHOP_READONLY_API_KEY="$(openssl rand -hex 32)" npm start
```

Then call `http://127.0.0.1:3710/api/ro/health` with the same bearer token. `npm test` covers fail-closed 503, 401, the REST routes, MCP initialize/tools, and secret-leak checks.
