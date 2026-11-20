// Trims the "analytical-section" CMS payload (Most Viewed / Trending / Added to Cart /
// Purchases rows) down to what the app's product cards actually read.
//
// Why: the stored products carry every variant with full metafields, per-store inventory
// and price breakups — up to ~240 KB for a single product, 2.6 MB for the whole response.
// The app downloads it on Home and in the search sheet, and on low-memory Android
// devices reading that body is a likely source of OutOfMemoryError crashes.
//
// Kept: everything app-frontend/components/ProductCard.js reads (see field lists below).
// Every variant is kept (the card builds its colour image carousel from variant images),
// only the heavy fields inside each variant are slimmed. Quick-add refetches the full
// product by handle, so it doesn't depend on this payload.

const VARIANT_FIELDS = [
  "id", "sku", "title", "color", "image",
  "price", "comparePrice", "compare_price",
  "inStock", "available", "availableForSale",
  "inventory", "inventory_quantity", "inventoryQuantity",
  "makingDiscount", "diamondDiscount", "price_breakup",
];

// Variant metafields the card reads.
const VARIANT_METAFIELDS = ["metal_weight", "in_store_available"];

function pick(obj, keys) {
  const out = {};
  for (const k of keys) {
    if (obj[k] !== undefined) out[k] = obj[k];
  }
  return out;
}

function slimVariant(v) {
  if (!v || typeof v !== "object") return v;
  const out = pick(v, VARIANT_FIELDS);
  if (v.metafields && typeof v.metafields === "object") {
    const mf = pick(v.metafields, VARIANT_METAFIELDS);
    if (Object.keys(mf).length) out.metafields = mf;
  }
  // The card only lists stores that have stock: keep those rows, name + count only.
  if (Array.isArray(v.inventoryLevels)) {
    const levels = v.inventoryLevels
      .filter((l) => l && l.available > 0 && l.locationName)
      .map((l) => ({ available: l.available, locationName: l.locationName }));
    if (levels.length) out.inventoryLevels = levels;
  }
  return out;
}

export function slimProduct(p) {
  if (!p || typeof p !== "object") return p;
  const { variants, ...rest } = p;
  return Array.isArray(variants) ? { ...rest, variants: variants.map(slimVariant) } : rest;
}

/** data = { viewed, trending, addedToCart, purchases, ... } → same shape, slimmer products. */
export function slimAnalyticalSection(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const out = {};
  for (const [key, section] of Object.entries(data)) {
    out[key] =
      section && typeof section === "object" && Array.isArray(section.products)
        ? { ...section, products: section.products.map(slimProduct) }
        : section;
  }
  return out;
}
