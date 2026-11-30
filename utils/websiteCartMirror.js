/**
 * App → Website cart mirror.
 *
 * The website keeps carts in MongoDB (`shopify-app.carts`) and, on every website cart
 * action, dual-writes its whole cart into this backend's Postgres (`/api/internal/sync/cart`).
 * Without the reverse direction, an item removed (or changed) in the app is still in the
 * website's Mongo cart, and the next website sync writes it back into the app cart.
 *
 * After every app cart mutation for a logged-in shopper we therefore write the app's
 * resulting cart into the website's Mongo cart document(s) for that customer, so both
 * sides always show the same cart.
 *
 * Guest carts are not mirrored: the app and the website use different guest session ids.
 * Writes are serialized per customer so an older state can never land after a newer one,
 * and failures are logged but never fail the app request.
 *
 * The website also keeps a Shopify Storefront cart whose id lives only in the shopper's
 * browser, so we cannot edit it from here. It still holds lines the app removed, and the
 * storefront copies its lines back into Mongo (when the Mongo cart is empty, and on login).
 * So every mirror write also lists the variants the app removed in `appRemovedVariantIds`:
 * the website drops those lines from its Shopify cart and refuses to copy them back until
 * the shopper adds them again.
 */
import { MongoClient } from "mongodb";

const WEBSITE_CONTEXTS = ["storefront", "localhost", null, ""];
const MONGO_DB_NAME = "shopify-app";
const MAX_APP_REMOVED = 100;

let mongoClientPromise = null;

async function getWebsiteDb() {
  const uri = process.env.LIVE_MONGODB_URI || process.env.MONGODB_URI;
  if (!uri) return null;
  try {
    if (!mongoClientPromise) {
      mongoClientPromise = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 }).connect();
    }
    return (await mongoClientPromise).db(MONGO_DB_NAME);
  } catch (err) {
    mongoClientPromise = null;
    console.warn("[Website Cart Mirror] Mongo connection failed:", err?.message || err);
    return null;
  }
}

export function numericCustomerId(userId) {
  return String(userId || "").trim().replace("gid://shopify/Customer/", "");
}

// Same identity rule as the website's buildCartQuery (raw, gid and numeric ids).
function websiteUserQuery(userId) {
  const numeric = numericCustomerId(userId);
  const ids = [...new Set([String(userId).trim(), numeric, `gid://shopify/Customer/${numeric}`])];
  return { userId: { $in: ids }, context: { $in: WEBSITE_CONTEXTS } };
}

function toWebsiteItem(item = {}) {
  // Heavy catalogue fields are never stored on cart lines (same as the app's own carts).
  const { variantOptions, variants, images, media, ...rest } = item || {};
  return rest;
}

// Numeric Shopify variant id from a gid, a numeric id, or an id with a query string.
export function variantKey(id) {
  return String(id ?? "").replace(/.*ProductVariant\//i, "").split("?")[0].trim();
}

/**
 * Variants the website must treat as removed by the app: everything the website cart(s)
 * held or already had listed, minus what the app cart holds now. A variant the app adds
 * again leaves the list. Newest entries are kept when the list is capped.
 */
export function computeAppRemovedVariantIds(existingDocs = [], nextItems = [], extraRemovedVariantIds = []) {
  const nextKeys = new Set((nextItems || []).map((item) => variantKey(item?.variantId)).filter(Boolean));
  const candidates = new Set();
  for (const doc of existingDocs || []) {
    for (const id of Array.isArray(doc?.appRemovedVariantIds) ? doc.appRemovedVariantIds : []) {
      const key = variantKey(id);
      if (key) candidates.add(key);
    }
  }
  for (const doc of existingDocs || []) {
    for (const item of Array.isArray(doc?.items) ? doc.items : []) {
      const key = variantKey(item?.variantId);
      if (key) {
        candidates.delete(key); // re-insert so it counts as the newest removal
        candidates.add(key);
      }
    }
  }
  for (const id of extraRemovedVariantIds || []) {
    const key = variantKey(id);
    if (key) {
      candidates.delete(key);
      candidates.add(key);
    }
  }
  return [...candidates].filter((key) => !nextKeys.has(key)).slice(-MAX_APP_REMOVED);
}

const queues = new Map();

async function writeWebsiteCart(userId, items, extraRemovedVariantIds = []) {
  const db = await getWebsiteDb();
  if (!db) return;
  const collection = db.collection("carts");
  const query = websiteUserQuery(userId);

  const cleanItems = (Array.isArray(items) ? items : []).map(toWebsiteItem);
  const totalAmount = cleanItems.reduce(
    (sum, item) => sum + Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1),
    0
  );
  const totalQuantity = cleanItems.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
  const now = new Date();

  const existingDocs = await collection
    .find(query, { projection: { items: 1, appRemovedVariantIds: 1 } })
    .toArray();
  const appRemovedVariantIds = computeAppRemovedVariantIds(existingDocs, cleanItems, extraRemovedVariantIds);

  const result = await collection.updateMany(query, {
    $set: {
      items: cleanItems,
      totalAmount,
      totalQuantity,
      appRemovedVariantIds,
      updatedAt: now,
      lastSyncedFrom: "app",
    },
  });

  // No website cart yet: create one only when there is something to show.
  if (result.matchedCount === 0 && cleanItems.length > 0) {
    await collection.updateOne(
      { userId: numericCustomerId(userId), context: "storefront" },
      {
        $set: { items: cleanItems, totalAmount, totalQuantity, appRemovedVariantIds, updatedAt: now, lastSyncedFrom: "app" },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true }
    );
  }
}

/**
 * Mirror the app's current cart for `userId` into the website cart.
 * @param {{ userId?: string|null, items?: any[], context?: string, extraRemovedVariantIds?: string[] }} params
 */
export function mirrorCartToWebsite({ userId, items, context = "storefront", extraRemovedVariantIds = [] } = {}) {
  if (!userId || !numericCustomerId(userId)) return Promise.resolve();
  if (!WEBSITE_CONTEXTS.includes(context)) return Promise.resolve();

  const key = numericCustomerId(userId);
  const previous = queues.get(key) || Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(() => writeWebsiteCart(userId, items, extraRemovedVariantIds))
    .catch((err) => console.warn(`[Website Cart Mirror] ${key}:`, err?.message || err))
    .finally(() => {
      if (queues.get(key) === next) queues.delete(key);
    });
  queues.set(key, next);
  return next;
}

/**
 * Wait briefly for an app→website mirror write so healthy MongoDB updates settle
 * before the HTTP response returns without blocking the app if MongoDB is slow.
 */
export async function waitForMirror(promise, timeoutMs = 1200) {
  if (!promise) return;
  let timer = null;
  try {
    await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Read the customer's latest website Mongo cart doc (waiting on any queued local
 * mirror write first), or null when unavailable.
 */
export async function getWebsiteCartSnapshot(userId) {
  try {
    const key = numericCustomerId(userId);
    if (!key) return null;

    await (queues.get(key) || Promise.resolve()).catch(() => {});

    const db = await getWebsiteDb();
    if (!db) return null;
    const latest = await db
      .collection("carts")
      .find(websiteUserQuery(userId), { projection: { items: 1, appRemovedVariantIds: 1, updatedAt: 1, lastSyncedFrom: 1 } })
      .sort({ updatedAt: -1 })
      .limit(1)
      .next();
    return latest || null;
  } catch (err) {
    console.warn("[Website Cart Mirror] snapshot read failed:", err?.message || err);
    return null;
  }
}

/**
 * The website pushes its whole Mongo cart to `/api/internal/sync/cart` some time after it
 * read it (the push waits on customer lookups). If the app changed the cart in between, the
 * mirror has already written a newer Mongo cart, and applying the old snapshot would put a
 * removed item back. A snapshot is stale when the customer's website cart has been written
 * after the snapshot's `updatedAt`. Any doubt (no timestamp, no Mongo) means "not stale",
 * which is the old behaviour.
 * @param {{ userId?: string|null, cartUpdatedAt?: string|Date|null }} params
 */
export async function isWebsiteCartSnapshotStale({ userId, cartUpdatedAt } = {}) {
  try {
    const key = numericCustomerId(userId);
    const snapshotTime = cartUpdatedAt ? new Date(cartUpdatedAt).getTime() : NaN;
    if (!key || !Number.isFinite(snapshotTime)) return false;

    // Let a mirror write queued in this process land first, so we compare against it.
    await (queues.get(key) || Promise.resolve()).catch(() => {});

    const db = await getWebsiteDb();
    if (!db) return false;
    const latest = await db
      .collection("carts")
      .find(websiteUserQuery(userId), { projection: { updatedAt: 1 } })
      .sort({ updatedAt: -1 })
      .limit(1)
      .next();
    const latestTime = latest?.updatedAt ? new Date(latest.updatedAt).getTime() : NaN;
    return Number.isFinite(latestTime) && latestTime > snapshotTime;
  } catch (err) {
    console.warn("[Website Cart Mirror] stale check failed:", err?.message || err);
    return false;
  }
}
