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
 */
import { MongoClient } from "mongodb";

const WEBSITE_CONTEXTS = ["storefront", "localhost", null, ""];
const MONGO_DB_NAME = "shopify-app";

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

function numericCustomerId(userId) {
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

const queues = new Map();

async function writeWebsiteCart(userId, items) {
  const db = await getWebsiteDb();
  if (!db) return;
  const collection = db.collection("carts");

  const cleanItems = (Array.isArray(items) ? items : []).map(toWebsiteItem);
  const totalAmount = cleanItems.reduce(
    (sum, item) => sum + Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1),
    0
  );
  const totalQuantity = cleanItems.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
  const now = new Date();

  const result = await collection.updateMany(websiteUserQuery(userId), {
    $set: { items: cleanItems, totalAmount, totalQuantity, updatedAt: now, lastSyncedFrom: "app" },
  });

  // No website cart yet: create one only when there is something to show.
  if (result.matchedCount === 0 && cleanItems.length > 0) {
    await collection.updateOne(
      { userId: numericCustomerId(userId), context: "storefront" },
      {
        $set: { items: cleanItems, totalAmount, totalQuantity, updatedAt: now, lastSyncedFrom: "app" },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true }
    );
  }
}

/**
 * Mirror the app's current cart for `userId` into the website cart. Fire-and-forget.
 * @param {{ userId?: string|null, items?: any[], context?: string }} params
 */
export function mirrorCartToWebsite({ userId, items, context = "storefront" } = {}) {
  if (!userId || !numericCustomerId(userId)) return Promise.resolve();
  if (!WEBSITE_CONTEXTS.includes(context)) return Promise.resolve();

  const key = numericCustomerId(userId);
  const previous = queues.get(key) || Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(() => writeWebsiteCart(userId, items))
    .catch((err) => console.warn(`[Website Cart Mirror] ${key}:`, err?.message || err))
    .finally(() => {
      if (queues.get(key) === next) queues.delete(key);
    });
  queues.set(key, next);
  return next;
}
