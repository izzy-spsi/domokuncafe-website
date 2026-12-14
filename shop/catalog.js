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
    image: '/shop/img/keycap-keychains-diagonal.jpg',
  },
  photos: [
    {
      id: 'diagonal',
      full: '/shop/img/keycap-keychains-diagonal.jpg',
      fullWebp: '/shop/img/keycap-keychains-diagonal.webp',
      card: '/shop/img/keycap-keychains-diagonal-card.jpg',
      cardWebp: '/shop/img/keycap-keychains-diagonal-card.webp',
      alt: 'Two separate Domo Cafe keycap keychains on a white background: the white chef set and the pink classic set, laid diagonally, each with its own silver lobster clasp.',
    },
    {
      id: 'stacked',
      full: '/shop/img/keycap-keychains-stacked.jpg',
      fullWebp: '/shop/img/keycap-keychains-stacked.webp',
      card: '/shop/img/keycap-keychains-stacked-card.jpg',
      cardWebp: '/shop/img/keycap-keychains-stacked-card.webp',
      alt: 'Two separate Domo Cafe keycap keychains on a white background: the pink classic above the white chef, each with its own silver lobster clasp.',
    },
  ],
  variants: {
    'pink-classic': {
      id: 'pink-classic',
      name: 'Pink classic',
      image: '/shop/img/keycap-keychains-diagonal-card.jpg',
      alt: 'Two separate Domo Cafe keycap keychains on a white background: the white chef set and the pink classic set, laid diagonally, each with its own silver lobster clasp.',
      summary: '4 classic Domo keycaps on a white strip, pink caps.',
      detail: 'Four classic Domo keycaps on a white strip, with pink caps. The set comes in a clear bag with a red and white “Domo Cafe Keycap Keychains” header card.',
    },
    'white-chef': {
      id: 'white-chef',
      name: 'White Chef',
      image: '/shop/img/keycap-keychains-diagonal-card.jpg',
      alt: 'Two separate Domo Cafe keycap keychains on a white background: the white chef set and the pink classic set, laid diagonally, each with its own silver lobster clasp.',
      summary: '3 chef-hat Domo keycaps and 1 Domo Cafe logo keycap.',
      detail: 'Three chef-hat Domo keycaps plus one Domo Cafe logo keycap. The set comes in a clear bag with a red and white “Domo Cafe Keycap Keychains” header card.',
    },
  },
};
