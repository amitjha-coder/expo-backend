import { prisma } from "../utils/prisma.js";

const DASHBOARD_FETCH_TIMEOUT_MS = 4000;
const STORES_CACHE_TTL_MS = 60 * 1000;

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

const PUBLIC_STORE_FIELDS = `
  id, code, name, handle, type, status, city, state, pincode, address, latitude, longitude,
  phone, whatsapp, email, map_link, appointment_link, hours, pickup_enabled, pickup_ready_text,
  service_radius_km, facilities, services, banner_desktop, banner_mobile, logo, gallery,
  rating, sort_order, display_name, shopify_location_id, legacy_store_id`;

let storeInventorySchemaAvailable = null;
let cachedDashboardStores = null;
let cachedDashboardStoresAt = 0;

const isBlank = (v) => v == null || (typeof v === "string" && v.trim() === "");
const pickFirst = (...vals) => vals.find((v) => !isBlank(v)) ?? "";

function telLink(phone) {
  if (isBlank(phone)) return "";
  return `tel:${String(phone).replace(/\s+/g, "")}`;
}

function waLink(num) {
  const digits = String(num || "").replace(/\D/g, "");
  return digits ? `https://wa.me/${digits.length === 10 ? `91${digits}` : digits}` : "";
}

function normalizeLocationId(rawId, fallbackId) {
  if (!isBlank(rawId)) {
    const s = String(rawId).trim();
    return s.startsWith("gid://") ? s : `gid://shopify/Location/${s}`;
  }
  return String(fallbackId || "");
}

function optimizeStoreImage(url) {
  if (isBlank(url)) return "";
  const str = String(url).trim();
  if (str.includes("cdn.shopify.com") && !/[?&]width=/.test(str)) {
    return `${str}${str.includes("?") ? "&" : "?"}width=900`;
  }
  return str;
}

// Mirrors lucira-website's mapDashboardStore: every value comes from the dashboard DB,
// and a field left empty there stays empty.
function mapDashboardStoreForApp(s) {
  const gallery = Array.isArray(s.gallery) ? s.gallery.filter(Boolean).map(optimizeStoreImage) : [];
  const image = optimizeStoreImage(pickFirst(s.banner_desktop, gallery[0], s.banner_mobile));
  const displayName = pickFirst(s.display_name, s.name);
  const status =
    s.status === "opening_soon" || s.status === "temporarily_closed"
      ? s.status
      : "open";
  const hours =
    s.hours && typeof s.hours === "object" && s.hours.weekday && s.hours.weekend
      ? s.hours
      : null;
  const lat = s.latitude != null && Number.isFinite(Number(s.latitude)) ? Number(s.latitude) : null;
  const lng = s.longitude != null && Number.isFinite(Number(s.longitude)) ? Number(s.longitude) : null;

  return {
    id: normalizeLocationId(s.shopify_location_id || s.legacy_store_id, s.code || s.id),
    dashboardId: s.id ?? null,
    code: s.code || "",
    handle: s.handle || "",
    type: s.type || "store",
    status,
    openingSoon: status === "opening_soon",
    name: displayName,
    displayName,
    fullName: s.name || displayName,
    address: String(s.address || "").trim(),
    city: String(s.city || "").trim(),
    state: String(s.state || "").trim(),
    pincode: s.pincode ? String(s.pincode).trim() : "",
    phone: s.phone ? String(s.phone).trim() : "",
    whatsapp: s.whatsapp ? String(s.whatsapp).trim() : "",
    email: pickFirst(s.email, s.code),
    latitude: lat,
    longitude: lng,
    isActive: true,
    productCount: s.in_stock_skus != null ? Number(s.in_stock_skus) : null,
    rating: !isBlank(s.rating) ? String(s.rating) : null,
    image,
    bannerDesktop: s.banner_desktop || "",
    bannerMobile: s.banner_mobile || "",
    gallery,
    storeHours: hours,
    mapLink: s.map_link || "",
    callLink: telLink(s.phone),
    designLink: s.handle ? `/category/${s.handle}` : "",
    appointmentLink: pickFirst(s.appointment_link, waLink(s.whatsapp)),
    facilities: Array.isArray(s.facilities) ? s.facilities : [],
    services: Array.isArray(s.services) ? s.services : [],
    pickupEnabled: Boolean(s.pickup_enabled),
    pickupReadyText: s.pickup_ready_text || null,
    sortOrder: Number(s.sort_order ?? 0),
    fromDashboard: true,
  };
}

async function fetchStoresFromPostgres() {
  if (storeInventorySchemaAvailable === false) return null;
  try {
    const rows = await prisma.$queryRawUnsafe(`
      SELECT ${PUBLIC_STORE_FIELDS},
        (SELECT COUNT(DISTINCT s.sku) FROM store_inventory.location_stock s
          WHERE s.available - s.reserved > 0
            AND s.location_id IN (
              SELECT c.id FROM store_inventory.locations c
              WHERE c.id = l.id OR (c.parent_location_id = l.id AND c.is_active)
            )
        )::int AS in_stock_skus
      FROM store_inventory.locations l
      WHERE ${ON_WEBSITE_SQL}
      ORDER BY l.sort_order, l.name
    `);
    storeInventorySchemaAvailable = true;
    return Array.isArray(rows) ? rows : null;
  } catch (err) {
    const msg = String(err?.message || "");
    if (msg.includes("42P01") || msg.includes("3F000") || msg.includes("does not exist")) {
      storeInventorySchemaAvailable = false;
    }
    return null;
  }
}

async function fetchStoresFromDashboardApi() {
  const baseUrl = String(process.env.DASHBOARD_API_URL || "")
    .trim()
    .replace(/\/+$/, "");
  if (!baseUrl) return null;

  try {
    const res = await fetch(`${baseUrl}/api/public/stores`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(DASHBOARD_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data?.stores) ? data.stores : null;
  } catch (err) {
    console.warn("[stores] Dashboard stores API failed:", err?.message || err);
    return null;
  }
}

async function loadDashboardStores() {
  if (cachedDashboardStores && Date.now() - cachedDashboardStoresAt < STORES_CACHE_TTL_MS) {
    return cachedDashboardStores;
  }

  let raw = await fetchStoresFromPostgres();
  if (!raw) {
    raw = await fetchStoresFromDashboardApi();
  }

  if (Array.isArray(raw) && raw.length > 0) {
    cachedDashboardStores = raw;
    cachedDashboardStoresAt = Date.now();
    return raw;
  }

  return cachedDashboardStores;
}

export default async function (fastify, opts) {
  fastify.get("/", async (request, reply) => {
    try {
      const includeHeadOffice =
        request.query?.includeHeadOffice === "1" || request.query?.includeHeadOffice === "true";

      const dashboardStores = await loadDashboardStores();
      if (Array.isArray(dashboardStores) && dashboardStores.length > 0) {
        const filtered = includeHeadOffice
          ? dashboardStores
          : dashboardStores.filter((s) => s.type !== "head_office");
        const stores = filtered.map(mapDashboardStoreForApp);
        return reply.send({ success: true, source: "dashboard", stores });
      }

      const legacyStores = await prisma.store.findMany({ where: { isActive: true } });
      return reply.send({ success: true, source: "legacy", stores: legacyStores });
    } catch (err) {
      fastify.log.error(err);
      return reply.code(500).send({ success: false, error: err.message });
    }
  });
}
