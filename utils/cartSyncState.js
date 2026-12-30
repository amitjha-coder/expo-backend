import { prisma } from "./prisma.js";
import { normalizeUserId } from "./cartIdentity.js";
import { getFreeGiftOfferSettings } from "../routes/settings.js";
import { getWebsiteCartSnapshot, numericCustomerId, variantKey } from "./websiteCartMirror.js";

export const INSURANCE_VARIANT_ID = "47709366026458";
export const FREE_GOLD_COIN_VARIANT_ID = "47661824082138";
const REMOVAL_LEDGER_PREFIX = "cart_removals:";
const MAX_REMOVAL_ENTRIES = 100;
const WEBSITE_CONTEXTS = new Set(["storefront", "localhost", null, ""]);

export function normalizeVariantId(id) {
  return variantKey(id);
}

export function isLineInStock(value) {
  return value !== false && value !== "false";
}

export function isFreeGiftItemCheck(item) {
  if (!item) return false;
  if (item.isFreeGift === true) return true;
  if (item.properties?._is_free_gift === "true" || item.properties?.is_free_gift === "true") return true;
  if (
    Array.isArray(item.customAttributes) &&
    item.customAttributes.some(
      (a) => (a.key === "_is_free_gift" || a.key === "is_free_gift") && String(a.value).toLowerCase() === "true"
    )
  ) {
    return true;
  }

  const cleanVid = normalizeVariantId(item.variantId);
  if (cleanVid === FREE_GOLD_COIN_VARIANT_ID) {
    return true;
  }

  const title = String(item.title || "").toLowerCase();
  const variantTitle = String(item.variantTitle || "").toLowerCase();
  if (
    title.includes("free gift") ||
    title.includes("free gold coin") ||
    title.includes("free silver bracelet") ||
    title.startsWith("free ") ||
    variantTitle.includes("free gift") ||
    variantTitle.includes("free gold coin") ||
    variantTitle.includes("free silver bracelet") ||
    variantTitle.startsWith("free ")
  ) {
    return true;
  }

  if (cleanVid !== INSURANCE_VARIANT_ID && Number(item.price ?? item.finalPrice ?? -1) === 0) {
    return true;
  }
  return false;
}

export function syncInsuranceQuantity(cart) {
  if (!cart || !Array.isArray(cart.items)) return;

  const physicalQty = cart.items.reduce((sum, item) => {
    if (normalizeVariantId(item.variantId) === INSURANCE_VARIANT_ID || isFreeGiftItemCheck(item)) {
      return sum;
    }
    return sum + (Number(item.quantity) || 1);
  }, 0);

  if (physicalQty === 0) {
    cart.items = cart.items.filter((i) => normalizeVariantId(i.variantId) !== INSURANCE_VARIANT_ID);
  } else {
    const insItem = cart.items.find((i) => normalizeVariantId(i.variantId) === INSURANCE_VARIANT_ID);
    if (insItem) {
      insItem.quantity = physicalQty;
    }
  }
}

export function calculateDiamondSpend(items = []) {
  const STONE_KEYWORDS = /(diamond|solitaire|gemstone)/i;

  return (items || []).reduce((sum, item) => {
    const vid = normalizeVariantId(item.variantId);
    if (vid === INSURANCE_VARIANT_ID) return sum;
    if (isFreeGiftItemCheck(item)) return sum;

    const diamondCharges = Number(item.diamondCharges || 0);
    const diamondTotalPcs = Number(item.diamondTotalPcs || 0);
    const title = String(item.title || item.productTitle || "").toLowerCase();
    const type = String(item.type || item.productType || item.category || "").toLowerCase();
    const handle = String(item.handle || "").toLowerCase();

    const isDiamond =
      diamondCharges > 0 ||
      diamondTotalPcs > 0 ||
      STONE_KEYWORDS.test(title) ||
      STONE_KEYWORDS.test(type) ||
      STONE_KEYWORDS.test(handle);

    if (isDiamond) {
      const price = Number(item.finalPrice || item.price || 0);
      const qty = Number(item.quantity || 1);
      return sum + price * qty;
    }
    return sum;
  }, 0);
}

export async function syncFreeGiftQuantity(cart, passedOffer = null) {
  if (!cart || !Array.isArray(cart.items) || cart.items.length === 0) return;

  const normalizeVidLower = (id) => normalizeVariantId(id).toLowerCase();
  const giftIndex = cart.items.findIndex((item) => isFreeGiftItemCheck(item));
  if (giftIndex === -1) return;

  const offer = passedOffer || (await getFreeGiftOfferSettings().catch(() => null));
  const isOfferActive = offer && offer.enabled !== false && offer.enabledInApp !== false;
  const tiers = Array.isArray(offer?.tiers) ? offer.tiers : [];

  const giftItem = cart.items[giftIndex];
  const giftVid = normalizeVidLower(giftItem.variantId);

  if (!isOfferActive) {
    cart.items.splice(giftIndex, 1);
    return;
  }

  let matchedTier = tiers.find((t) => normalizeVidLower(t.giftVariantId) === giftVid);
  if (!matchedTier && tiers.length > 0) {
    const itemTitle = String(giftItem.title || "").toLowerCase();
    matchedTier =
      tiers.find(
        (t) =>
          t.enabled !== false &&
          t.enabledInApp !== false &&
          String(t.title || t.giftTitle || "").toLowerCase() === itemTitle
      ) || tiers.find((t) => t.enabled !== false && t.enabledInApp !== false);
  }

  if (!matchedTier || matchedTier.enabled === false || matchedTier.enabledInApp === false) {
    cart.items.splice(giftIndex, 1);
    return;
  }

  const minSpend = Number(matchedTier.min || matchedTier.threshold || 0);
  const diamondSpend = calculateDiamondSpend(cart.items);

  if (diamondSpend < minSpend || minSpend <= 0) {
    cart.items.splice(giftIndex, 1);
    return;
  }

  let targetQty = 1;
  if (matchedTier.scaleQuantityWithSpend === true && minSpend > 0) {
    const rawMultiple = Math.floor(diamondSpend / minSpend);
    const limit = matchedTier.allocationLimit ? Number(matchedTier.allocationLimit) : null;
    targetQty = limit ? Math.min(limit, rawMultiple) : rawMultiple;
    targetQty = Math.max(1, targetQty);
  }

  cart.items[giftIndex].quantity = targetQty;
  cart.items[giftIndex].price = "0";
  cart.items[giftIndex].finalPrice = "0";
  cart.items[giftIndex].isFreeGift = true;
  cart.items[giftIndex].properties = {
    ...(cart.items[giftIndex].properties || {}),
    _is_free_gift: "true",
  };
}

function parseTimestampMs(value) {
  if (!value) return 0;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function ledgerKeyForUser(userId) {
  const normalized = normalizeUserId(userId);
  if (!normalized) return null;
  const numeric = numericCustomerId(normalized);
  return numeric ? `${REMOVAL_LEDGER_PREFIX}${numeric}` : null;
}

function normalizeLedgerValue(raw = {}) {
  const removed = {};
  if (raw?.removed && typeof raw.removed === "object" && !Array.isArray(raw.removed)) {
    for (const [vid, ts] of Object.entries(raw.removed)) {
      const key = normalizeVariantId(vid);
      const ms = parseTimestampMs(ts);
      if (key && ms > 0) {
        removed[key] = new Date(ms).toISOString();
      }
    }
  }
  const clearedMs = parseTimestampMs(raw?.clearedAt);
  return {
    removed,
    clearedAt: clearedMs > 0 ? new Date(clearedMs).toISOString() : null,
  };
}

function trimRemovedMap(removed) {
  const entries = Object.entries(removed);
  if (entries.length <= MAX_REMOVAL_ENTRIES) return removed;
  entries.sort((a, b) => parseTimestampMs(a[1]) - parseTimestampMs(b[1]));
  return Object.fromEntries(entries.slice(-MAX_REMOVAL_ENTRIES));
}

const ledgerQueues = new Map();

function runQueuedLedgerUpdate(key, updater) {
  const prev = ledgerQueues.get(key) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(updater)
    .finally(() => {
      if (ledgerQueues.get(key) === next) ledgerQueues.delete(key);
    });
  ledgerQueues.set(key, next);
  return next;
}

export async function getAppRemovalState(userId) {
  const key = ledgerKeyForUser(userId);
  if (!key) return { removed: {}, clearedAt: null };
  await (ledgerQueues.get(key) || Promise.resolve()).catch(() => {});
  const row = await prisma.setting.findUnique({ where: { key } }).catch(() => null);
  return normalizeLedgerValue(row?.value);
}

/**
 * Record variant IDs removed in the mobile app so un-updated website syncs
 * cannot resurrect them from the browser's Shopify Storefront cart.
 */
export async function recordRemovedVariants({ userId, removedItems = [], removedVariantIds = [] } = {}) {
  const key = ledgerKeyForUser(userId);
  if (!key) return;

  return runQueuedLedgerUpdate(key, async () => {
    const existing = await prisma.setting.findUnique({ where: { key } }).catch(() => null);
    const state = normalizeLedgerValue(existing?.value);
    const nowMs = Date.now();

    for (const item of removedItems || []) {
      const vid = normalizeVariantId(item?.variantId);
      if (!vid) continue;
      // Clamp to the item's own website timestamp to stay immune to server clock skew.
      const effectiveMs = Math.max(nowMs, parseTimestampMs(item?.addedAt), parseTimestampMs(item?.updatedAt));
      const prevMs = parseTimestampMs(state.removed[vid]);
      state.removed[vid] = new Date(Math.max(prevMs, effectiveMs)).toISOString();
    }

    for (const rawId of removedVariantIds || []) {
      const vid = normalizeVariantId(rawId);
      if (!vid) continue;
      const prevMs = parseTimestampMs(state.removed[vid]);
      state.removed[vid] = new Date(Math.max(prevMs, nowMs)).toISOString();
    }

    state.removed = trimRemovedMap(state.removed);
    await prisma.setting.upsert({
      where: { key },
      update: { value: state },
      create: { key, value: state },
    });
  });
}

/**
 * Remove variants from the app-removal ledger when the shopper explicitly adds them again.
 */
export async function clearRemovedVariants({ userId, variantIds = [] } = {}) {
  const key = ledgerKeyForUser(userId);
  const targets = new Set((variantIds || []).map(normalizeVariantId).filter(Boolean));
  if (!key || targets.size === 0) return;

  return runQueuedLedgerUpdate(key, async () => {
    const existing = await prisma.setting.findUnique({ where: { key } }).catch(() => null);
    if (!existing) return;
    const state = normalizeLedgerValue(existing.value);
    let changed = false;
    for (const vid of targets) {
      if (state.removed[vid]) {
        delete state.removed[vid];
        changed = true;
      }
    }
    if (!changed) return;
    await prisma.setting.upsert({
      where: { key },
      update: { value: state },
      create: { key, value: state },
    });
  });
}

/**
 * Record that the app cleared the entire cart (explicit /clear or completed checkout).
 */
export async function recordCartCleared({ userId, items = [] } = {}) {
  const key = ledgerKeyForUser(userId);
  if (!key) return;

  return runQueuedLedgerUpdate(key, async () => {
    const existing = await prisma.setting.findUnique({ where: { key } }).catch(() => null);
    const state = normalizeLedgerValue(existing?.value);
    let maxItemMs = Date.now();
    for (const item of items || []) {
      maxItemMs = Math.max(maxItemMs, parseTimestampMs(item?.addedAt), parseTimestampMs(item?.updatedAt));
    }
    const prevClearedMs = parseTimestampMs(state.clearedAt);
    state.clearedAt = new Date(Math.max(prevClearedMs, maxItemMs)).toISOString();
    await prisma.setting.upsert({
      where: { key },
      update: { value: state },
      create: { key, value: state },
    });
  });
}

/**
 * Reconcile an incoming website `/api/internal/sync/cart` snapshot against:
 * 1. The Postgres app-removal ledger (blocking un-updated website auto-heals and stale reads
 *    unless the item carries an `addedAt`/`updatedAt` strictly newer than the removal/clear).
 * 2. Live MongoDB `carts` (preserving recent app-added lines against stale in-flight website
 *    `/get` pushes that didn't send `cartUpdatedAt`).
 * 3. Insurance & free-gift rules so stripped physical lines don't leave orphan add-ons.
 */
export async function reconcileWebsiteSyncItems({
  userId,
  incomingItems = [],
  existingItems = [],
  context = "storefront",
} = {}) {
  const rawIncoming = Array.isArray(incomingItems) ? incomingItems : [];
  const rawExisting = Array.isArray(existingItems) ? existingItems : [];
  const normalizedUid = normalizeUserId(userId);

  if (!normalizedUid || !WEBSITE_CONTEXTS.has(context)) {
    const working = { items: [...rawIncoming] };
    syncInsuranceQuantity(working);
    await syncFreeGiftQuantity(working);
    return {
      items: working.items,
      totalAmount: computeCartTotal(working.items),
      totalQuantity: computeCartQty(working.items),
      droppedAppRemoved: false,
      unblockedVariantIds: [],
    };
  }

  const [ledgerState, mongoSnapshot] = await Promise.all([
    getAppRemovalState(normalizedUid),
    getWebsiteCartSnapshot(normalizedUid),
  ]);

  const clearedAtMs = parseTimestampMs(ledgerState.clearedAt);
  const unblockedVariantIds = [];
  let droppedAppRemoved = false;

  const filteredIncoming = [];
  for (const item of rawIncoming) {
    const vid = normalizeVariantId(item?.variantId);
    const removedAtMs = vid ? parseTimestampMs(ledgerState.removed?.[vid]) : 0;
    const blockSinceMs = Math.max(removedAtMs, clearedAtMs);

    if (vid && blockSinceMs > 0) {
      const itemTouchMs = Math.max(parseTimestampMs(item?.addedAt), parseTimestampMs(item?.updatedAt));
      if (itemTouchMs > blockSinceMs) {
        if (removedAtMs > 0) unblockedVariantIds.push(vid);
        filteredIncoming.push(item);
      } else {
        droppedAppRemoved = true;
      }
    } else {
      filteredIncoming.push(item);
    }
  }

  // If an in-flight GET /api/cart/get push arrived without `cartUpdatedAt` right after an
  // app /add, MongoDB already holds the app-added line while the incoming snapshot lacks it.
  // Genuine website /remove updates MongoDB *before* pushing, so MongoDB will lack the line too.
  const mongoItemsByVid = new Map();
  if (mongoSnapshot && Array.isArray(mongoSnapshot.items)) {
    for (const mItem of mongoSnapshot.items) {
      const vid = normalizeVariantId(mItem?.variantId);
      if (vid) mongoItemsByVid.set(vid, mItem);
    }
  }

  const incomingVids = new Set(filteredIncoming.map((i) => normalizeVariantId(i?.variantId)).filter(Boolean));
  const preservedFromApp = [];
  if (mongoSnapshot?.lastSyncedFrom === "app" && rawExisting.length > 0) {
    for (const exItem of rawExisting) {
      const vid = normalizeVariantId(exItem?.variantId);
      if (!vid || incomingVids.has(vid)) continue;
      const removedAtMs = parseTimestampMs(ledgerState.removed?.[vid]);
      const blockSinceMs = Math.max(removedAtMs, clearedAtMs);
      const exTouchMs = Math.max(parseTimestampMs(exItem?.addedAt), parseTimestampMs(exItem?.updatedAt));
      if (blockSinceMs > 0 && exTouchMs <= blockSinceMs) continue;
      if (mongoItemsByVid.has(vid)) {
        preservedFromApp.push(exItem);
        incomingVids.add(vid);
      }
    }
  }

  const working = { items: [...filteredIncoming, ...preservedFromApp] };
  syncInsuranceQuantity(working);
  await syncFreeGiftQuantity(working);

  return {
    items: working.items,
    totalAmount: computeCartTotal(working.items),
    totalQuantity: computeCartQty(working.items),
    droppedAppRemoved,
    unblockedVariantIds,
  };
}

export function computeCartTotal(items = []) {
  return (items || []).reduce(
    (sum, item) => sum + Number(item?.finalPrice ?? item?.price ?? 0) * Number(item?.quantity || 1),
    0
  );
}

export function computeCartQty(items = []) {
  return (items || []).reduce((sum, item) => sum + (Number(item?.quantity) || 0), 0);
}
