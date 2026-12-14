/**
 * Browser catalog for the merch shop. Prices must match shop-server/catalog.js.
 * The server re-prices every checkout. This file is for display only.
 */
window.DOMO_CATALOG = {
  priceCents: 1299,
  shipFlatCents: 495,
  shipFreeMinQty: 2,
  lowStockAt: 20,
  product: {
    id: 'keycap-keychains',
    name: 'Domo Cafe Keycap Keychains',
    priceLabel: '$12.99',
    href: '/shop/keycap-keychains/',
    image: '/shop/img/keycap-keychains-side-by-side.jpg',
  },
  photos: [
    {
      id: 'side-by-side',
      full: '/shop/img/keycap-keychains-side-by-side.jpg',
      fullWebp: '/shop/img/keycap-keychains-side-by-side.webp',
      card: '/shop/img/keycap-keychains-side-by-side-card.jpg',
      cardWebp: '/shop/img/keycap-keychains-side-by-side-card.webp',
      alt: 'White chef and pink classic Domo Cafe keycap keychains standing side by side on a white background, with silver lobster clasps hanging below.',
    },
    {
      id: 'diagonal',
      full: '/shop/img/keycap-keychains-diagonal.jpg',
      fullWebp: '/shop/img/keycap-keychains-diagonal.webp',
      card: '/shop/img/keycap-keychains-diagonal-card.jpg',
      cardWebp: '/shop/img/keycap-keychains-diagonal-card.webp',
      alt: 'White chef and pink classic Domo Cafe keycap keychains laid diagonally side by side on a white background, each with a silver lobster clasp.',
    },
    {
      id: 'stacked',
      full: '/shop/img/keycap-keychains-stacked.jpg',
      fullWebp: '/shop/img/keycap-keychains-stacked.webp',
      card: '/shop/img/keycap-keychains-stacked-card.jpg',
      cardWebp: '/shop/img/keycap-keychains-stacked-card.webp',
      alt: 'Pink classic Domo Cafe keycap keychain above the white chef keycap keychain, both on a white background with silver lobster clasps.',
    },
  ],
  variants: {
    'pink-classic': {
      id: 'pink-classic',
      name: 'Pink classic',
      image: '/shop/img/keycap-keychains-side-by-side-card.jpg',
      alt: 'White chef and pink classic Domo Cafe keycap keychains standing side by side on a white background, with silver lobster clasps hanging below.',
      summary: '4 classic Domo keycaps on a white strip, pink caps.',
      detail: 'Four classic Domo keycaps on a white strip, with pink caps. The set comes in a clear bag with a red and white “Domo Cafe Keycap Keychains” header card.',
    },
    'white-chef': {
      id: 'white-chef',
      name: 'White Chef',
      image: '/shop/img/keycap-keychains-side-by-side-card.jpg',
      alt: 'White chef and pink classic Domo Cafe keycap keychains standing side by side on a white background, with silver lobster clasps hanging below.',
      summary: '3 chef-hat Domo keycaps and 1 Domo Cafe logo keycap.',
      detail: 'Three chef-hat Domo keycaps plus one Domo Cafe logo keycap. The set comes in a clear bag with a red and white “Domo Cafe Keycap Keychains” header card.',
    },
  },
};
