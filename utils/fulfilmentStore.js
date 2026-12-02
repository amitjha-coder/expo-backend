import { prisma } from "./prisma.js";

const DASHBOARD_FETCH_TIMEOUT_MS = 4000;
const INSURANCE_VARIANT_ID = "47709366026458";

// Same visibility rule as app-dashboard/src/lib/storeInventory/storefront.js (`ON_WEBSITE_SQL`).
const ON_WEBSITE_SQL = `
  l.is_active AND l.website_enabled AND l.handle IS NOT NULL AND l.parent_location_id IS NULL
  AND (l.show_on_website OR EXISTS (
    SELECT 1 FROM store_inventory.location_stock s
    WHERE s.available - s.reserved > 0
      AND s.location_id IN (
        SELECT c.id FROM store_inventory.locations c
        WHERE c.id = l.id OR (c.parent_location_id = l.id AND c.is_active)
      )
  ))`;

let storeInventorySchemaAvailable = null;

function numericId(value = "") {
  return String(value || "").match(/\d+$/)?.[0] || "";
}

function normalizeText(value = "") {
  return String(value || "").trim().toLowerCase();
}

function isHeadOfficeStore(store) {
  return Boolean(store && store.type === "head_office");
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function resolveStoreCodeFromObject(candidate, stores = []) {
  if (!candidate || typeof candidate !== "object" || stores.length === 0) return "";

  const directCodes = [candidate.code, candidate.storeCode, candidate.email]
    .map((v) => String(v || "").trim().toUpperCase())
    .filter(Boolean);
  for (const code of directCodes) {
    const exact = stores.find((s) => String(s.code || "").toUpperCase() === code);
    if (exact) return exact.code;
  }

  const locNum = numericId(candidate.id || candidate.locationId || candidate.shopifyLocationId);
  if (locNum) {
    const byLoc = stores.find(
      (s) =>
        numericId(s.shopify_location_id) === locNum ||
        numericId(s.legacy_store_id) === locNum
    );
    if (byLoc) return byLoc.code;
  }

  const handleCandidate = normalizeText(
    candidate.handle ||
      String(candidate.designLink || "")
        .replace(/^\/?(category|collections)\//i, "")
        .split("?")[0]
  );
  if (handleCandidate) {
    const byHandle = stores.find((s) => normalizeText(s.handle) === handleCandidate);
    if (byHandle) return byHandle.code;
  }

  const nameCandidate = normalizeText(candidate.displayName || candidate.name || candidate.firstName || "");
  if (nameCandidate) {
    const byName = stores.find(
      (s) =>
        normalizeText(s.name) === nameCandidate ||
        normalizeText(s.display_name) === nameCandidate
    );
    if (byName) return byName.code;
  }

  return "";
}

function detectPickupStoreCode({ selectedStore, shippingAddress, deliveryType }, stores = []) {
  if (selectedStore) {
    const code = resolveStoreCodeFromObject(selectedStore, stores);
    if (code) return code;
  }
  if (!shippingAddress || typeof shippingAddress !== "object") return "";

  const looksLikePickup =
    deliveryType === "pickup" ||
    String(shippingAddress.id || "").includes("gid://shopify/Location/") ||
    Boolean(shippingAddress.designLink) ||
    Boolean(shippingAddress.storeHours) ||
    Boolean(shippingAddress.appointmentLink) ||
    normalizeText(shippingAddress.lastName) === "store";

  if (!looksLikePickup) return "";
  return resolveStoreCodeFromObject(shippingAddress, stores);
}

async function fetchStockFromPostgres(variantIds) {
  if (storeInventorySchemaAvailable === false || !variantIds.length) return null;
  try {
    const stores = await prisma.$queryRawUnsafe(`
      SELECT id, code, name, handle, type, status, city, state, pincode, latitude, longitude,
             display_name, shopify_location_id, legacy_store_id
      FROM store_inventory.locations l
      WHERE ${ON_WEBSITE_SQL}
      ORDER BY l.sort_order, l.name
    `);
    const storeById = new Map(stores.map((s) => [Number(s.id), s]));
    const locs = await prisma.$queryRawUnsafe(
      `SELECT id, parent_location_id, is_active FROM store_inventory.locations`
    );
    const ownerOf = new Map();
    for (const l of locs) {
      const id = Number(l.id);
      const parentId = l.parent_location_id != null ? Number(l.parent_location_id) : null;
      if (storeById.has(id)) ownerOf.set(id, id);
      else if (l.is_active && parentId && storeById.has(parentId)) ownerOf.set(id, parentId);
    }

    const rows = await prisma.$queryRawUnsafe(
      `SELECT shopify_variant_id AS vid, location_id, SUM(available - reserved)::int AS qty
       FROM store_inventory.location_stock
       WHERE shopify_variant_id = ANY($1::text[])
         AND shopify_variant_id IS NOT NULL
         AND available - reserved > 0
       GROUP BY shopify_variant_id, location_id`,
      variantIds
    );

    const variants = {};
    for (const r of rows) {
      const owner = storeById.get(ownerOf.get(Number(r.location_id)));
      if (!owner) continue;
      const qty = Number(r.qty || 0);
      if (qty <= 0) continue;
      const vid = String(r.vid);
      const entry = variants[vid] || { total: 0, byStore: {} };
      entry.total += qty;
      entry.byStore[owner.code] = (entry.byStore[owner.code] || 0) + qty;
      variants[vid] = entry;
    }

    storeInventorySchemaAvailable = true;
    return {
      stores: stores.map((s) => ({
        code: s.code,
        name: s.name,
        handle: s.handle || null,
        type: s.type || "store",
        status: s.status || "open",
        city: s.city || null,
        state: s.state || null,
        pincode: s.pincode || null,
        latitude: s.latitude != null ? Number(s.latitude) : null,
        longitude: s.longitude != null ? Number(s.longitude) : null,
        display_name: s.display_name || null,
        shopify_location_id: s.shopify_location_id || null,
        legacy_store_id: s.legacy_store_id || null,
      })),
      variants,
    };
  } catch (err) {
    const msg = String(err?.message || "");
    if (msg.includes("42P01") || msg.includes("3F000") || msg.includes("does not exist")) {
      storeInventorySchemaAvailable = false;
    }
    return null;
  }
}

async function fetchStockFromDashboardApi(variantIds) {
  if (!variantIds.length) return null;
  const baseUrl = String(process.env.DASHBOARD_API_URL || "")
    .trim()
    .replace(/\/+$/, "");
  if (!baseUrl) return null;

  try {
    const params = new URLSearchParams({ variants: variantIds.join(",") });
    const res = await fetch(`${baseUrl}/api/public/variant-stock?${params.toString()}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(DASHBOARD_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || !Array.isArray(data.stores)) return null;
    return {
      stores: data.stores,
      variants: data.variants || {},
    };
  } catch (err) {
    console.warn("[fulfilmentStore] Dashboard stock API lookup failed:", err?.message || err);
    return null;
  }
}

/**
 * Pick the fulfilment store for one RTS line item using the same priority
 * as the website (`ProductPageClient.jsx` -> `fulfilmentStore`):
 *   1. Selected pickup store (if it has stock in hand)
 *   2. Nearest retail (non-head-office) store with stock to the customer's address
 *   3. Store with the most pieces in hand (including head_office)
 */
export function pickFulfilmentStore({ byStore = {}, stores = [], pickupStoreCode = "", shippingAddress = null }) {
  if (!Array.isArray(stores) || stores.length === 0) return null;
  const storeByCode = new Map(stores.map((s) => [String(s.code || "").toUpperCase(), s]));

  const inStockEntries = Object.entries(byStore || {})
    .map(([code, qty]) => [String(code || "").toUpperCase(), Number(qty || 0)])
    .filter(([code, qty]) => qty > 0 && storeByCode.has(code));

  if (inStockEntries.length === 0) return null;

  const qtyByCode = new Map(inStockEntries);

  // 1. Explicit pickup store (analogous to website `?store=<handle>`).
  if (pickupStoreCode) {
    const normPickup = String(pickupStoreCode).toUpperCase();
    if ((qtyByCode.get(normPickup) || 0) > 0) {
      const store = storeByCode.get(normPickup);
      return { code: store.code, name: store.name };
    }
  }

  // 2. Nearest retail store (excluding head_office, matching website `availableStores`).
  const retailInStock = inStockEntries
    .map(([code, qty]) => ({ store: storeByCode.get(code), qty }))
    .filter(({ store }) => store && !isHeadOfficeStore(store));

  if (retailInStock.length > 0 && shippingAddress && typeof shippingAddress === "object") {
    const addrLat = Number(shippingAddress.latitude ?? shippingAddress.lat);
    const addrLng = Number(shippingAddress.longitude ?? shippingAddress.lng);
    const hasCoords = Number.isFinite(addrLat) && Number.isFinite(addrLng) && (addrLat !== 0 || addrLng !== 0);

    if (hasCoords) {
      const withDistance = retailInStock
        .filter(({ store }) => Number.isFinite(Number(store.latitude)) && Number.isFinite(Number(store.longitude)))
        .map(({ store, qty }) => ({
          store,
          qty,
          distance: haversineKm(addrLat, addrLng, Number(store.latitude), Number(store.longitude)),
        }))
        .sort((a, b) => a.distance - b.distance || b.qty - a.qty);

      if (withDistance.length > 0) {
        return { code: withDistance[0].store.code, name: withDistance[0].store.name };
      }
    }

    const addrPin = String(shippingAddress.zip || shippingAddress.pincode || "").replace(/\D/g, "");
    const addrCity = normalizeText(shippingAddress.city);
    if (addrCity || /^\d{6}$/.test(addrPin)) {
      const matched = retailInStock.filter(({ store }) => {
        const sCity = normalizeText(store.city);
        const sPin = String(store.pincode || "").replace(/\D/g, "");
        if (addrCity && sCity && (sCity === addrCity || sCity.includes(addrCity) || addrCity.includes(sCity))) {
          return true;
        }
        if (/^\d{6}$/.test(addrPin) && /^\d{6}$/.test(sPin) && addrPin.slice(0, 3) === sPin.slice(0, 3)) {
          return true;
        }
        return false;
      });
      if (matched.length > 0) {
        matched.sort((a, b) => {
          const pinA = String(a.store.pincode || "").replace(/\D/g, "");
          const pinB = String(b.store.pincode || "").replace(/\D/g, "");
          if (/^\d{6}$/.test(addrPin)) {
            const diffA = /^\d{6}$/.test(pinA) ? Math.abs(Number(addrPin) - Number(pinA)) : Infinity;
            const diffB = /^\d{6}$/.test(pinB) ? Math.abs(Number(addrPin) - Number(pinB)) : Infinity;
            if (diffA !== diffB) return diffA - diffB;
          }
          return b.qty - a.qty;
        });
        return { code: matched[0].store.code, name: matched[0].store.name };
      }
    }
  }

  // 3. Fallback: store with the most pieces (including head_office), exact website rule.
  const [bestCode] = [...inStockEntries].sort((a, b) => b[1] - a[1])[0];
  const bestStore = storeByCode.get(bestCode);
  return bestStore ? { code: bestStore.code, name: bestStore.name } : null;
}

function getExistingStoreProps(item) {
  const props = item?.properties && typeof item.properties === "object" ? item.properties : {};
  let code = "";
  let name = "";
  for (const [k, v] of Object.entries(props)) {
    const lk = k.trim().toLowerCase();
    const val = v !== undefined && v !== null ? String(v).trim() : "";
    if (!val) continue;
    if (lk === "_store code" || lk === "store code" || lk === "_store_code") code = val;
    if (lk === "_store name" || lk === "store name" || lk === "_store_name") name = val;
  }
  return { code, name };
}

function defaultIsRTS(item) {
  if (item?.properties?.["Order Status"] === "RTS" || item?.properties?.["_Order Status"] === "RTS") return true;
  if (item?.properties?.["Order Status"] === "MTO" || item?.properties?.["_Order Status"] === "MTO") return false;
  if (item?.properties?.["_byj_preview"]) return false;
  return item?.inStock === true || item?.inStock === "true" || item?.inStock === 1 || item?.inStock === "1";
}

function isEligibleForFulfilmentStore(item, { isFree, isInsurance }) {
  if (!item || isFree || isInsurance) return false;
  if (item.properties?.["_byj_preview"]) return false;
  return defaultIsRTS(item);
}

/**
 * Enrich eligible RTS order items with `_Store Code` and `_Store Name`
 * strictly from the dashboard DB (`store_inventory.locations` / `location_stock`)
 * or `DASHBOARD_API_URL` when configured.
 */
export async function attachFulfilmentStores(
  items = [],
  { shippingAddress = null, selectedStore = null, deliveryType = "" } = {}
) {
  if (!Array.isArray(items) || items.length === 0) return items;

  const candidateIds = new Set();
  for (const item of items) {
    const numVid = numericId(item?.variantId);
    const isInsurance = numVid === INSURANCE_VARIANT_ID;
    const isFree =
      item?.isFreeGift === true ||
      item?.properties?._is_free_gift === "true" ||
      item?.properties?.is_free_gift === "true" ||
      String(item?.title || "").toLowerCase().includes("free gold coin") ||
      String(item?.variantTitle || "").toLowerCase().includes("free gift");

    if (!numVid || !isEligibleForFulfilmentStore(item, { isFree, isInsurance })) continue;

    const existing = getExistingStoreProps(item);
    if (!existing.code || !existing.name) {
      candidateIds.add(numVid);
    }
  }

  if (candidateIds.size === 0) return items;

  const variantIdList = [...candidateIds];
  let stockData = await fetchStockFromPostgres(variantIdList);
  if (!stockData) {
    stockData = await fetchStockFromDashboardApi(variantIdList);
  }
  if (!stockData || !Array.isArray(stockData.stores) || stockData.stores.length === 0) {
    return items;
  }

  const stores = stockData.stores;
  const storeByCode = new Map(stores.map((s) => [String(s.code || "").toUpperCase(), s]));
  const pickupStoreCode = detectPickupStoreCode({ selectedStore, shippingAddress, deliveryType }, stores);

  // Per-order working copy of stock counts so multiple lines of the same variant allocate cleanly.
  const remainingByVariant = new Map();
  const getWorkingByStore = (numVid) => {
    if (!remainingByVariant.has(numVid)) {
      const apiByStore = stockData.variants?.[numVid]?.byStore;
      remainingByVariant.set(numVid, apiByStore ? { ...apiByStore } : {});
    }
    return remainingByVariant.get(numVid);
  };

  return items.map((item) => {
    const numVid = numericId(item?.variantId);
    const isInsurance = numVid === INSURANCE_VARIANT_ID;
    const isFree =
      item?.isFreeGift === true ||
      item?.properties?._is_free_gift === "true" ||
      item?.properties?.is_free_gift === "true" ||
      String(item?.title || "").toLowerCase().includes("free gold coin") ||
      String(item?.variantTitle || "").toLowerCase().includes("free gift");

    if (!numVid || !isEligibleForFulfilmentStore(item, { isFree, isInsurance })) {
      return item;
    }

    const existing = getExistingStoreProps(item);
    if (existing.code) {
      if (existing.name) return item;
      const store = storeByCode.get(existing.code.toUpperCase());
      if (!store) return item;
      return {
        ...item,
        properties: {
          ...(item.properties || {}),
          "_Store Code": existing.code,
          "_Store Name": store.name,
        },
      };
    }

    const workingByStore = getWorkingByStore(numVid);
    const chosen = pickFulfilmentStore({
      byStore: workingByStore,
      stores,
      pickupStoreCode,
      shippingAddress,
    });
    if (!chosen) return item;

    const qty = Math.max(1, Number(item.quantity || 1));
    if (workingByStore[chosen.code] !== undefined) {
      workingByStore[chosen.code] = Math.max(0, Number(workingByStore[chosen.code] || 0) - qty);
    }

    return {
      ...item,
      properties: {
        ...(item.properties || {}),
        "_Store Code": chosen.code,
        "_Store Name": chosen.name,
      },
    };
  });
}
