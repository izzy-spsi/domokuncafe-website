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
| `keycap-keychains-diagonal.jpg` / `.webp` and `-card` | Main image. Two separate keychains laid diagonally, white chef and pink classic (DSC01694). |
| `keycap-keychains-stacked.jpg` / `.webp` and `-card` | Second gallery image. Pink classic above the white chef (DSC01710). |

The vertical side-by-side photo (DSC01716) is not used. It made the two keychains look connected. The listing and the product gallery show the diagonal shot first and the stacked shot second. Pink classic and White Chef share the diagonal photo as the cart and checkout thumbnail.

`shop/config.js` is the public API origin. Leave it empty for same-origin local runs. On GitHub Pages, set it to the Railway shop origin. It is not a secret. Stripe keys never go in this file.
