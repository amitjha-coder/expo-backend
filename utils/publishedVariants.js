import { shopifyStorefrontFetch } from "./shopify.js";

const CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes
const MAX_CACHE_ENTRIES = 1000;

// handle -> { expiresAt: number, ids: Set<string> | null }
const publishedVariantCache = new Map();

const PUBLISHED_VARIANTS_QUERY = `
  query getPublishedProductVariants($handle: String!) {
    product(handle: $handle) {
      id
      variants(first: 250) {
        nodes {
          id
        }
      }
    }
  }
`;

function numericId(id = "") {
  return String(id || "").match(/\d+$/)?.[0] || "";
}

function pruneCacheIfNeeded() {
  if (publishedVariantCache.size <= MAX_CACHE_ENTRIES) return;
  const now = Date.now();
  for (const [key, entry] of publishedVariantCache.entries()) {
    if (entry.expiresAt <= now) publishedVariantCache.delete(key);
  }
  while (publishedVariantCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = publishedVariantCache.keys().next().value;
    if (!oldestKey) break;
    publishedVariantCache.delete(oldestKey);
  }
}

export function invalidatePublishedVariantsCache(handle) {
  if (!handle) return;
  publishedVariantCache.delete(String(handle).trim().toLowerCase());
}

/**
 * Fetch the Set of numeric variant IDs currently published on the Online Store
 * sales channel via Shopify Storefront API (exact same channel the website PDP reads).
 *
 * Returns:
 * - Set<string> of published numeric variant IDs (empty Set if product is unpublished)
 * - null if Storefront API is unconfigured or errored (callers should fail open)
 */
export async function getPublishedVariantIds(handle) {
  const key = String(handle || "").trim().toLowerCase();
  if (!key) return null;

  const cached = publishedVariantCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.ids;
  }

  try {
    const data = await shopifyStorefrontFetch(PUBLISHED_VARIANTS_QUERY, { handle: key });
    const nodes = data?.product?.variants?.nodes;
    const ids = new Set(
      Array.isArray(nodes) ? nodes.map((n) => numericId(n?.id)).filter(Boolean) : []
    );
    pruneCacheIfNeeded();
    publishedVariantCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, ids });
    return ids;
  } catch (err) {
    console.warn(`[PublishedVariants] Storefront lookup failed for "${key}":`, err?.message || err);
    return null;
  }
}

/**
 * Filter a DB variant list down to variants currently published on the Online Store channel.
 * Fails open to DB variants (still respecting any synced `published_on_storefront === false` flag)
 * if the Storefront API is unavailable.
 */
export async function filterPublishedVariants(variants = [], handle = "") {
  const list = Array.isArray(variants) ? variants : [];
  if (list.length === 0) return list;

  const publishedIds = await getPublishedVariantIds(handle);
  if (publishedIds instanceof Set) {
    // Only filter out unpublished variants when Storefront returned at least one published variant,
    // or when the product itself is unpublished (publishedIds.size === 0 -> returns []).
    return list.filter((v) => publishedIds.has(numericId(v?.id)));
  }

  return list.filter((v) => v?.metafields?.published_on_storefront !== false);
}
