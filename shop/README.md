# Domo Cafe merch shop

Online-only guest checkout for merch. Food ordering stays on Toast, DoorDash, and Grubhub. The red **Order Now** button is food. The gold **Shop** link is merch.

Pages:

- `/shop/` catalog
- `/shop/keycap-keychains/` product
- `/shop/cart/` cart (stored in this browser)
- `/shop/success/` and `/shop/cancel/` Stripe return pages
- `/shop/shipping/`, `/shop/returns/` (draft), `/shop/privacy/`

Checkout itself runs on the shop server in `shop-server/`. GitHub Pages cannot create Stripe sessions. See [shop-server/README.md](../shop-server/README.md) for env vars, Railway, and the webhook.

On `shop.domokuncafe.com` the same process serves these pages. `/` redirects to `/shop/`, and the cafe links in the nav and footer go to `https://domokuncafe.com`. Other hosts keep the relative links. `shop/config.js` stays empty on that service so checkout, the webhook, and staff admin are same-origin.

## Product photos

Hailey’s photos of both keychains together (edited by Liz) are cropped to a centered square. Colors are unchanged. Each view has a 1600px JPEG and WebP for the product gallery, and an 800px pair for cards and thumbnails.

| Files | Photo |
| --- | --- |
| `keycap-keychains-side-by-side.jpg` / `.webp` and `-card` | Main image. White chef and pink classic standing side by side (DSC01716). |
| `keycap-keychains-diagonal.jpg` / `.webp` and `-card` | Both keychains laid diagonally (DSC01694). |
| `keycap-keychains-stacked.jpg` / `.webp` and `-card` | Pink classic above the white chef (DSC01710). |

The shop listing shows the side-by-side and diagonal shots. The product page gallery includes all three. Every photo shows both sets, so Pink classic and White Chef share the same cart thumbnail.

`shop/config.js` is the public API origin. Leave it empty for same-origin local runs. On GitHub Pages, set it to the Railway shop origin. It is not a secret. Stripe keys never go in this file.
