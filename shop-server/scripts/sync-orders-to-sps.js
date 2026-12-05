#!/usr/bin/env node
/**
 * Copy merch orders from the shop's admin export into sps-api for the Domo dashboard.
 *
 *   SHOP_API_BASE   shop server origin (default: staging)
 *   ADMIN_TOKEN     shop admin bearer token (required)
 *   SPS_API_URL     sps-api base (default http://127.0.0.1:4000)
 *   SPS_API_TOKEN   optional bearer token for sps-api
 *
 *   node scripts/sync-orders-to-sps.js                 # dry run: fetch + print, POST nothing
 *   node scripts/sync-orders-to-sps.js --since 2026-12-01
 *   node scripts/sync-orders-to-sps.js --send          # POST to $SPS_API_URL/api/domo/merch-orders
 *
 * The sps-api endpoint is being built separately. This posts the export
 * envelope unchanged: { source, generatedAt, currency, amountsIn: "cents",
 * livemode, royaltyDefaultRate, royaltyRates, orders: [...] }. Orders carry a
 * stable `id` (res_...), so the receiver should upsert by (source, id).
 * Test-mode orders have livemode=false; the receiver should keep them apart
 * from real sales.
 */

const args = process.argv.slice(2);
const send = args.includes('--send');
const sinceIdx = args.indexOf('--since');
const since = sinceIdx >= 0 ? args[sinceIdx + 1] : '';

const shopBase = String(process.env.SHOP_API_BASE || 'https://domo-merch-shop-test-staging.up.railway.app').replace(/\/$/, '');
const spsBase = String(process.env.SPS_API_URL || 'http://127.0.0.1:4000').replace(/\/$/, '');
const adminToken = process.env.ADMIN_TOKEN || '';

async function main() {
  if (!adminToken) throw new Error('Set ADMIN_TOKEN (the shop admin token).');
  const exportUrl = shopBase + '/api/admin/export/orders' + (since ? '?since=' + encodeURIComponent(since) : '');
  const res = await fetch(exportUrl, { headers: { Authorization: 'Bearer ' + adminToken } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('Shop export failed: ' + res.status + ' ' + (body.error || ''));
  const orders = body.orders || [];
  console.log('Fetched ' + orders.length + ' order(s) from ' + shopBase + (body.livemode ? ' [LIVE]' : ' [test mode]'));
  for (const o of orders) {
    console.log('  ' + o.id + ' ' + o.date.slice(0, 10) + ' gross=' + o.gross + ' tax=' + o.tax + ' fee=' + o.stripeFee + ' net=' + o.net + ' royalty=' + o.royaltyTotal + ' ' + o.fulfillmentStatus);
  }
  if (!send) {
    console.log('Dry run. Nothing posted. Add --send to POST to ' + spsBase + '/api/domo/merch-orders');
    return;
  }
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.SPS_API_TOKEN) headers.Authorization = 'Bearer ' + process.env.SPS_API_TOKEN;
  const post = await fetch(spsBase + '/api/domo/merch-orders', { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await post.text();
  if (!post.ok) throw new Error('sps-api rejected the sync: ' + post.status + ' ' + text.slice(0, 300));
  console.log('Posted ' + orders.length + ' order(s) to sps-api: ' + post.status + ' ' + text.slice(0, 200));
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
