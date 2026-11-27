export const DEFAULT_MTO_LEAD_DAYS = 12;
export const MTO_BUFFER_DAYS = 3;
const IST_CUTOFF_SECONDS = 12 * 3600;

export function parseLeadTimeDays(leadTime) {
  const parsed = parseInt(leadTime, 10);
  return !Number.isNaN(parsed) && parsed > 0 ? parsed : DEFAULT_MTO_LEAD_DAYS;
}

function getISTParts(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(now);
    const bag = {};
    for (const { type, value } of parts) bag[type] = value;
    return {
      year: Number(bag.year),
      month: Number(bag.month) - 1,
      day: Number(bag.day),
      hour: Number(bag.hour) % 24,
      minute: Number(bag.minute),
      second: Number(bag.second),
    };
  } catch {
    return {
      year: now.getFullYear(),
      month: now.getMonth(),
      day: now.getDate(),
      hour: now.getHours(),
      minute: now.getMinutes(),
      second: now.getSeconds(),
    };
  }
}

function addDaysUTC(parts, days) {
  const d = new Date(Date.UTC(parts.year, parts.month, parts.day));
  if (d.getUTCDay() === 0) {
    d.setUTCDate(d.getUTCDate() + 1);
  }
  d.setUTCDate(d.getUTCDate() + Math.max(0, Math.trunc(days) || 0));
  if (d.getUTCDay() === 0) {
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return d;
}

/**
 * Computes Shopify `_Shipping Date` (`DD/MM/YYYY`) matching the app/website dispatch UI:
 * - RTS (`inStock: true`): 0 days before 12:00 PM IST, 1 day at/after 12:00 PM IST (Sundays bumped to Monday).
 * - MTO (`inStock: false`): (`leadTime` metafield or 12) + 3 buffer days in IST (e.g. 35+3=38, 12+3=15; Sundays bumped to Monday).
 */
export function getShippingDateValue({ inStock = false, leadTime = null, now = new Date() } = {}) {
  const parts = getISTParts(now);
  let days;
  if (inStock) {
    const nowSeconds = parts.hour * 3600 + parts.minute * 60 + parts.second;
    days = nowSeconds >= IST_CUTOFF_SECONDS ? 1 : 0;
  } else {
    days = parseLeadTimeDays(leadTime) + MTO_BUFFER_DAYS;
  }

  const dispatchDate = addDaysUTC(parts, days);
  const d = String(dispatchDate.getUTCDate()).padStart(2, "0");
  const m = String(dispatchDate.getUTCMonth() + 1).padStart(2, "0");
  const y = dispatchDate.getUTCFullYear();
  return `${d}/${m}/${y}`;
}
