/**
 * Browser catalog for the merch shop. Prices must match shop-server/catalog.js.
 * The server re-prices every checkout. This file is for display only.
 */
window.DOMO_CATALOG = {
  priceCents: 1200,
  shipFlatCents: 495,
  shipFreeMinQty: 2,
  shipMaxQty: 5,
  lowStockThreshold: 20,
  product: {
    id: 'keycap-keychains',
    name: 'Domo Cafe Keycap Keychains',
    priceLabel: '$12.00',
    href: '/shop/',
  },
  photos: {
    together: {
      full: '/shop/img/keycap-keychains-diagonal.jpg',
      fullWebp: '/shop/img/keycap-keychains-diagonal.webp',
      card: '/shop/img/keycap-keychains-diagonal-card.jpg',
      cardWebp: '/shop/img/keycap-keychains-diagonal-card.webp',
      alt: 'Pink Classic and White Chef Domo Cafe keycap keychains, sold separately, laid diagonally on a white background. Each has its own silver lobster clasp.',
    },
  },
  variants: {
    'pink-classic': {
      id: 'pink-classic',
      name: 'Pink Classic',
      href: '/shop/pink-classic/',
      image: '/shop/img/keycap-keychain-pink-classic-card.jpg',
      full: '/shop/img/keycap-keychain-pink-classic.jpg',
      fullWebp: '/shop/img/keycap-keychain-pink-classic.webp',
      cardWebp: '/shop/img/keycap-keychain-pink-classic-card.webp',
      alt: 'Pink Classic Domo Cafe keycap keychain: four classic Domo keycaps with pink caps on a white strip, and a silver lobster clasp.',
      summary: '4 classic Domo keycaps on a white strip, pink caps.',
      detail: 'Four classic Domo keycaps on a white strip, with pink caps. The set comes in a clear bag with a red and white “Domo Cafe Keycap Keychains” header card.',
    },
    'white-chef': {
      id: 'white-chef',
      name: 'White Chef',
      href: '/shop/white-chef/',
      image: '/shop/img/keycap-keychain-white-chef-card.jpg',
      full: '/shop/img/keycap-keychain-white-chef.jpg',
      fullWebp: '/shop/img/keycap-keychain-white-chef.webp',
      cardWebp: '/shop/img/keycap-keychain-white-chef-card.webp',
      alt: 'White Chef Domo Cafe keycap keychain: three chef-hat Domo keycaps, one Domo Cafe logo keycap, and a silver lobster clasp.',
      summary: '3 chef-hat Domo keycaps and 1 Domo Cafe logo keycap.',
      detail: 'Three chef-hat Domo keycaps plus one Domo Cafe logo keycap. The set comes in a clear bag with a red and white “Domo Cafe Keycap Keychains” header card.',
    },
  },
};
