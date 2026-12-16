# Domo Cafe merch shop

Online-only guest checkout for merch. Food ordering stays on Toast, DoorDash, and Grubhub. The red **Order Now** button is food. The gold **Shop** link is merch.

Pages:

- `/shop/` catalog
- `/shop/pink-classic/` and `/shop/white-chef/` products. `/shop/keycap-keychains/` redirects to the shop.
- `/shop/cart/` cart (stored in this browser)
- `/shop/success/` and `/shop/cancel/` Stripe return pages
- `/shop/shipping/`, `/shop/returns/` (draft), `/shop/privacy/`
- `/shop/admin/` staff orders (noindex). Prints packing slips and Avery 5163 mailing labels for the ship orders staff select. A label is the ship-to address. Printing it does not buy postage or mark the order shipped. Cafe pickup orders do not get one.

Checkout itself runs on the shop server in `shop-server/`. GitHub Pages cannot create Stripe sessions. See [shop-server/README.md](../shop-server/README.md) for env vars, Railway, and the webhook.

On `shop.domokuncafe.com` the same process serves these pages. `/` redirects to `/shop/`, and the cafe links in the nav and footer go to `https://domokuncafe.com`. Other hosts keep the relative links. `shop/config.js` stays empty on that service so checkout, the webhook, and staff admin are same-origin.

## Product photos

Hailey’s photos of both keychains together (edited by Liz) are cropped to a centered square. Colors are unchanged. Each view has a 1600px JPEG and WebP for the product gallery, and an 800px pair for cards and thumbnails.

| Files | Photo |
| --- | --- |
| `keycap-keychain-pink-classic.jpg` / `.webp` and `-card` | Pink Classic only, cropped from the diagonal shot (DSC01694). |
| `keycap-keychain-white-chef.jpg` / `.webp` and `-card` | White Chef only, cropped from the same diagonal shot. |
| `keycap-keychains-diagonal.jpg` / `.webp` and `-card` | Both keychains together. Secondary photo on each product page. |

Each card, cart line, and checkout image uses that set’s own photo. The vertical side-by-side shot (DSC01716) is not used.

`shop/config.js` is the public API origin. Leave it empty for same-origin local runs. On GitHub Pages, set it to the Railway shop origin. It is not a secret. Stripe keys never go in this file.
