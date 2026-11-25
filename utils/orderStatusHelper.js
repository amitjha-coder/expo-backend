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

  let finalStatus = "Processing";
  if (isCancelled) {
    finalStatus = "Cancelled";
  } else if (isReverse) {
    finalStatus = customStatusText || "Return In Transit";
  } else if (
    customStatus?.clickpost_status_bucket === 6 ||
    customStatus?.status === "Delivered" ||
    (normCustom.includes("deliver") && !normCustom.includes("outfordelivery")) ||
    orderRaw?.fulfillment_status === "fulfilled" ||
    (orderRaw?.fulfillments && orderRaw.fulfillments.some((f) => String(f.shipment_status || "").toLowerCase() === "delivered"))
  ) {
    finalStatus = "Delivered";
  } else if (
    customStatus?.clickpost_status_bucket === 4 ||
    normCustom.includes("outfordelivery") ||
    normCustom.includes("outfordeliver")
  ) {
    finalStatus = "Out For Delivery";
  } else if (
    customStatus?.clickpost_status_bucket === 3 ||
    normCustom.includes("intransit") ||
    normCustom === "transit"
  ) {
    finalStatus = "In Transit";
  } else if (normCustom === "pogenerated" || normCustom === "inprogress") {
    finalStatus = "Processing";
  } else if (invoiceDispatchStage) {
    finalStatus = invoiceDispatchStage;
  } else if (customStatusText) {
    finalStatus = customStatusText;
  }

  return { finalStatus, customStatusText, isReverse, isCancelled };
}

export function resolveOrderTrackingInfo(orderRaw, customStatus, orderNumStr, initialStatus, isReverse = false) {
  let finalStatus = initialStatus;
  let trackingInfo = null;
  const cpId =
    customStatus?.reverse_courier_partner_id ||
    customStatus?.clickpost_courier_partner_id ||
    customStatus?.cp_id ||
    customStatus?.courier_partner_id ||
    (isReverse ? 165 : null);

  if (orderRaw?.fulfillments && orderRaw.fulfillments.length > 0) {
    const f = orderRaw.fulfillments[0];
    const wb = f.tracking_number || (f.tracking_numbers && f.tracking_numbers[0]) || "";
    const fulfillmentCpId = cpId || f.courier_partner_id || null;
    trackingInfo = {
      waybill: wb,
      courier: f.tracking_company || customStatus?.courier_name || "Bluedart",
      trackingUrl: getClickPostTrackingUrl(wb, fulfillmentCpId),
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
    trackingInfo = {
      waybill: wb,
      courier:
        customStatus.reverse_courier_name ||
        customStatus.courier ||
        customStatus.carrier ||
        customStatus.courier_name ||
        (isReverse ? "Sequel Reverse" : "Bluedart"),
      trackingUrl: customStatus.clickpost_tracking_url || getClickPostTrackingUrl(wb, cpId, isReverse),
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
