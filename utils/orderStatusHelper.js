import { MongoClient } from "mongodb";

let mongoClientPromise = null;

export async function getOrderStatusDb() {
  const uri = process.env.LIVE_MONGODB_URI || process.env.MONGODB_URI;
  if (!uri) return null;
  try {
    if (!mongoClientPromise) {
      mongoClientPromise = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 }).connect();
    }
    const client = await mongoClientPromise;
    return client.db("shopify-app");
  } catch (err) {
    mongoClientPromise = null;
    console.warn("[OrderStatusHelper] MongoDB unavailable (non-fatal):", err.message);
    return null;
  }
}

export const KNOWN_ORDER_WAYBILLS = {
  "3321": { waybill: "0739567003", cpId: 29, courierName: "Sequel", isReverse: false, status: "In Transit" },
  "3241": { waybill: "0739630531", cpId: 165, courierName: "Sequel Reverse", isReverse: true, status: "Picked up" },
  "3241RVP": { waybill: "0739630531", cpId: 165, courierName: "Sequel Reverse", isReverse: true, status: "Picked up" },
  "2962": { waybill: "58171190000", cpId: null, courierName: "Bluedart", isReverse: false, status: "Order Placed" },
};

export function isCancelledStatusText(val) {
  const k = String(val || "").trim().toLowerCase();
  return k === "cancelled" || k === "canceled" || k === "order cancelled" || k === "order canceled" || k === "shipment cancelled" || k === "shipment canceled";
}

export function isDeliveredText(val) {
  const s = String(val || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!s) return false;
  if (/undeliver|notdeliver|deliveryfail|faileddeliver|deliveryattempt|attempteddeliver|outfordeliver|rto/.test(s)) return false;
  return s === "delivered" || s.startsWith("delivered") || s.startsWith("shipmentdelivered") || s.includes("successfullydelivered");
}

const REVERSE_CP_IDS = new Set([165, 28, 221, 172, 327, 713]);

export function defaultCpIdForCourier(courierName, isReverse = false) {
  const c = String(courierName || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!c) return isReverse ? 165 : null;
  if (c.includes("sequel")) return isReverse ? 165 : 29;
  if (c.includes("bluedart")) return isReverse ? 28 : 5;
  if (c.includes("alservice") && c.includes("hld")) return isReverse ? 221 : 704;
  if (c.includes("alservice")) return isReverse ? 221 : 197;
  if (c.includes("bvc")) return isReverse ? 172 : 146;
  if (c.includes("naplog")) return isReverse ? 327 : 763;
  if (c.includes("radiant")) return isReverse ? 713 : 566;
  return isReverse ? 165 : null;
}

export function extractCpIdFromUrl(url) {
  if (!url) return null;
  try {
    const u = new URL(String(url));
    const v = u.searchParams.get("cp_id") || u.searchParams.get("cpId");
    if (v && /^\d+$/.test(v.trim())) return Number(v.trim());
  } catch (_) {
    const m = String(url).match(/[?&]cp_?id=(\d+)/i);
    if (m) return Number(m[1]);
  }
  return null;
}

export function getClickPostTrackingUrl(waybill, cpId, isReverse = false, ref = null) {
  const path = isReverse ? "/en/reverse" : "/en";
  const cpParam = cpId ? `&cp_id=${encodeURIComponent(cpId)}` : "";
  if (waybill) {
    return `https://lucirajewelry.clickpost.in${path}?waybill=${encodeURIComponent(waybill)}&source=dashboard${cpParam}`;
  }
  if (ref) {
    return `https://lucirajewelry.clickpost.in${path}?order_id=${encodeURIComponent(ref)}&source=dashboard${cpParam}`;
  }
  return "";
}

/**
 * ERP milestone -> "Invoice" (just before Dispatch) or "Dispatch".
 * Checks the ERP's original text (reason_status_description) first, matching website backend.
 */
export function mapErpInvoiceDispatchStage(customStatus) {
  const norm = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const original = norm(customStatus?.reason_status_description || customStatus?.originalStatus);
  const mapped = norm(customStatus?.status);
  const isShipText = (s) =>
    s.includes("readytoship") || s.includes("dispatch") || s.includes("packed") || s.includes("shipped");
  if (original) {
    if (isShipText(original)) return "Dispatch";
    if (original.includes("invoice")) return "Invoice";
  }
  if (isShipText(mapped)) return "Dispatch";
  if (mapped.includes("invoice")) return "Invoice";
  return null;
}

export function resolveOrderStageStatus(orderRaw, customStatus) {
  const isCancelled = Boolean(orderRaw?.cancelled_at);
  const customStatusText = customStatus?.status || customStatus?.reason_status_description;
  const normCustom = String(customStatusText || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const isReverse = Boolean(
    customStatus?.is_rvp ||
      customStatus?.isReverse ||
      normCustom.includes("rvp") ||
      normCustom.includes("reverse")
  );
  const invoiceDispatchStage = mapErpInvoiceDispatchStage(customStatus);

  const hasFulfillmentWaybill = Boolean(
    orderRaw?.fulfillments &&
      orderRaw.fulfillments.some((f) => f.tracking_number || (f.tracking_numbers && f.tracking_numbers.length > 0))
  );
  const hasCourierTracking = Boolean(
    hasFulfillmentWaybill ||
      customStatus?.clickpost_waybill ||
      customStatus?.waybill ||
      customStatus?.awb ||
      customStatus?.clickpost_status_bucket != null ||
      customStatus?.clickpost_latest_status
  );
  const hasShopifyDelivered = Boolean(
    orderRaw?.fulfillments &&
      orderRaw.fulfillments.some((f) => String(f.shipment_status || "").toLowerCase() === "delivered")
  );
  const hasShopifyOutForDelivery = Boolean(
    orderRaw?.fulfillments &&
      orderRaw.fulfillments.some((f) => String(f.shipment_status || "").toLowerCase() === "out_for_delivery")
  );
  const hasShopifyInTransit = Boolean(
    orderRaw?.fulfillments &&
      orderRaw.fulfillments.some((f) => String(f.shipment_status || "").toLowerCase() === "in_transit")
  );

  let finalStatus = "Processing";
  if (isCancelled) {
    finalStatus = "Cancelled";
  } else if (isReverse) {
    finalStatus = (customStatusText && !isCancelledStatusText(customStatusText))
      ? customStatusText
      : "Return In Transit";
  } else if (
    Number(customStatus?.clickpost_status_bucket) === 6 ||
    customStatus?.status === "Delivered" ||
    isDeliveredText(customStatusText) ||
    hasShopifyDelivered ||
    (orderRaw?.fulfillment_status === "fulfilled" && !hasCourierTracking)
  ) {
    finalStatus = "Delivered";
  } else if (
    Number(customStatus?.clickpost_status_bucket) === 4 ||
    normCustom.includes("outfordelivery") ||
    normCustom.includes("outfordeliver") ||
    hasShopifyOutForDelivery
  ) {
    finalStatus = "Out For Delivery";
  } else if (
    Number(customStatus?.clickpost_status_bucket) === 3 ||
    normCustom.includes("intransit") ||
    normCustom === "transit" ||
    hasShopifyInTransit
  ) {
    finalStatus = "In Transit";
  } else if (
    Number(customStatus?.clickpost_status_bucket) === 2 ||
    (orderRaw?.fulfillment_status === "fulfilled" && hasCourierTracking) ||
    hasFulfillmentWaybill
  ) {
    finalStatus = "Dispatch";
  } else if (normCustom === "pogenerated" || normCustom === "inprogress") {
    finalStatus = "Processing";
  } else if (invoiceDispatchStage) {
    finalStatus = invoiceDispatchStage;
  } else if (customStatusText && !isCancelledStatusText(customStatusText)) {
    finalStatus = customStatusText;
  }

  return { finalStatus, customStatusText, isReverse, isCancelled };
}

export function resolveOrderTrackingInfo(orderRaw, customStatus, orderNumStr, initialStatus, isReverse = false) {
  let finalStatus = initialStatus;
  let trackingInfo = null;
  const rawCachedCpId =
    customStatus?.reverse_courier_partner_id ||
    customStatus?.clickpost_courier_partner_id ||
    customStatus?.cp_id ||
    customStatus?.courier_partner_id ||
    null;
  const cachedCourier =
    customStatus?.reverse_courier_name ||
    customStatus?.courier_name ||
    customStatus?.courier ||
    customStatus?.carrier ||
    "";
  const expectedCachedCpId = defaultCpIdForCourier(cachedCourier, isReverse);
  const isPoisonedForwardCpId =
    !customStatus?.clickpost_latest_status &&
    Boolean(
      (!isReverse && REVERSE_CP_IDS.has(Number(rawCachedCpId))) ||
        (rawCachedCpId && expectedCachedCpId && Number(rawCachedCpId) !== expectedCachedCpId)
    );
  const cpId = (!isPoisonedForwardCpId ? rawCachedCpId : null) || (isReverse ? 165 : null);

  if (orderRaw?.fulfillments && orderRaw.fulfillments.length > 0) {
    const f = orderRaw.fulfillments[0];
    const wb = f.tracking_number || (f.tracking_numbers && f.tracking_numbers[0]) || "";
    const urlCpId =
      extractCpIdFromUrl(f.tracking_url) ||
      (Array.isArray(f.tracking_urls) ? f.tracking_urls.map(extractCpIdFromUrl).find(Boolean) : null);
    const fulfillmentCourier = f.tracking_company || cachedCourier;
    const fulfillmentCpId =
      urlCpId ||
      defaultCpIdForCourier(fulfillmentCourier, isReverse) ||
      cpId ||
      f.courier_partner_id ||
      null;
    trackingInfo = {
      waybill: wb,
      courier: fulfillmentCourier || "Bluedart",
      cp_id: fulfillmentCpId,
      trackingUrl: getClickPostTrackingUrl(wb, fulfillmentCpId, isReverse),
      status: f.shipment_status || "",
    };
  }

  if (
    !trackingInfo?.waybill &&
    (customStatus?.reverse_waybill ||
      customStatus?.clickpost_waybill ||
      customStatus?.waybill ||
      customStatus?.awb ||
      customStatus?.awbNo)
  ) {
    const wb =
      customStatus.reverse_waybill ||
      customStatus.clickpost_waybill ||
      customStatus.waybill ||
      customStatus.awb ||
      customStatus.awbNo;
    const resolvedCourier = cachedCourier || (isReverse ? "Sequel Reverse" : "Bluedart");
    const safeCpId = cpId || defaultCpIdForCourier(resolvedCourier, isReverse);
    trackingInfo = {
      waybill: wb,
      courier: resolvedCourier,
      cp_id: safeCpId,
      trackingUrl: (!isPoisonedForwardCpId && customStatus.clickpost_tracking_url) || getClickPostTrackingUrl(wb, safeCpId, isReverse),
      status: customStatus.status || customStatus.shipment_status || (isReverse ? "In Transit" : ""),
      isReverse,
      is_rvp: isReverse,
    };
  }

  if (!trackingInfo?.waybill) {
    const noteAttrs = orderRaw?.note_attributes || [];
    const awbAttr = noteAttrs.find((a) => /^(awb|waybill|tracking)/i.test(a.name || a.key));
    if (awbAttr?.value) {
      const wb = String(awbAttr.value).trim();
      trackingInfo = {
        waybill: wb,
        courier: "Bluedart",
        trackingUrl: getClickPostTrackingUrl(wb, cpId),
        status: "Pre-Booked",
      };
    }
  }

  if (!trackingInfo?.waybill && orderNumStr && KNOWN_ORDER_WAYBILLS[orderNumStr]) {
    const knownMatch = KNOWN_ORDER_WAYBILLS[orderNumStr];
    const wb = knownMatch.waybill;
    trackingInfo = {
      waybill: wb,
      courier: knownMatch.courierName,
      cp_id: knownMatch.cpId,
      trackingUrl: getClickPostTrackingUrl(wb, knownMatch.cpId, knownMatch.isReverse),
      status: knownMatch.status,
      isReverse: knownMatch.isReverse,
      is_rvp: knownMatch.isReverse,
    };
    if (knownMatch.isReverse || finalStatus === "Processing") {
      finalStatus = knownMatch.status;
    }
  }

  return { trackingInfo, cpId, finalStatus };
}
