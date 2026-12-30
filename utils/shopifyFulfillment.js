/**
 * Shopify fulfilment sync for ClickPost "Delivered" (ESM port for expo-backend).
 *
 * When ClickPost reports a forward shipment as Delivered:
 *   1. Every open fulfillment order of the Shopify order is fulfilled
 *      (with the ClickPost waybill as tracking, customer NOT notified), so the
 *      order shows "Fulfilled" in Shopify;
 *   2. A DELIVERED fulfillment event is added to the matching / created
 *      fulfilment(s), so the fulfilment shows "Delivered".
 *
 * Safe to call repeatedly: already-fulfilled orders only get the DELIVERED event,
 * and fulfilments that are already Delivered are left alone.
 *
 * Turn off with SHOPIFY_SYNC_DELIVERED=false.
 */

import { shopifyAdminFetch } from "./shopify.js";

const FULFILLABLE_STATUSES = new Set(["OPEN", "IN_PROGRESS"]);
const inFlight = new Set();

export function isSyncEnabled() {
  return String(process.env.SHOPIFY_SYNC_DELIVERED ?? "true").trim().toLowerCase() !== "false";
}

/** "#3321" / "3321" -> "3321"; anything that isn't a plain Shopify order number -> null. */
export function toShopifyOrderNumber(value) {
  const s = String(value || "").replace(/^[#\s]+/, "").trim();
  return /^\d+$/.test(s) ? s : null;
}

function userErrorText(errors) {
  return (errors || []).map((e) => e?.message).filter(Boolean).join("; ");
}

async function findOrder(orderNumber) {
  const data = await shopifyAdminFetch(
    `query DeliveredSyncFindOrder($q: String!) {
      orders(first: 5, query: $q) {
        nodes {
          id
          name
          cancelledAt
          displayFulfillmentStatus
          fulfillments(first: 20) {
            id
            status
            displayStatus
            trackingInfo(first: 5) { number }
          }
          fulfillmentOrders(first: 20) {
            nodes {
              id
              status
              supportedActions { action }
            }
          }
        }
      }
    }`,
    { q: `name:${orderNumber}` }
  );
  const nodes = data?.orders?.nodes || [];
  return nodes.find((o) => String(o.name || "").replace(/^#/, "") === orderNumber) || null;
}

async function createFulfillment(fulfillmentOrderIds, tracking) {
  const fulfillment = {
    lineItemsByFulfillmentOrder: fulfillmentOrderIds.map((id) => ({ fulfillmentOrderId: id })),
    notifyCustomer: false,
  };
  if (tracking.number) {
    fulfillment.trackingInfo = {
      number: tracking.number,
      ...(tracking.company ? { company: tracking.company } : {}),
      ...(tracking.url ? { url: tracking.url } : {}),
    };
  }

  try {
    const data = await shopifyAdminFetch(
      `mutation DeliveredSyncFulfillmentCreate($fulfillment: FulfillmentInput!) {
        fulfillmentCreate(fulfillment: $fulfillment) {
          fulfillment { id status }
          userErrors { field message }
        }
      }`,
      { fulfillment }
    );
    const res = data?.fulfillmentCreate;
    if (res?.userErrors?.length) throw new Error(userErrorText(res.userErrors));
    return res?.fulfillment || null;
  } catch (err) {
    const msg = String(err?.message || "");
    const missingMutation =
      /fulfillmentCreate|FulfillmentInput|doesn't exist|undefinedField|Field .* doesn't exist/i.test(msg) &&
      !/fulfillment order|line item|quantity|access denied/i.test(msg);
    if (!missingMutation) throw err;
  }

  const data = await shopifyAdminFetch(
    `mutation DeliveredSyncFulfillmentCreateV2($fulfillment: FulfillmentV2Input!) {
      fulfillmentCreateV2(fulfillment: $fulfillment) {
        fulfillment { id status }
        userErrors { field message }
      }
    }`,
    { fulfillment }
  );
  const res = data?.fulfillmentCreateV2;
  if (res?.userErrors?.length) throw new Error(userErrorText(res.userErrors));
  return res?.fulfillment || null;
}

async function addDeliveredEvent(fulfillmentId, happenedAt) {
  const data = await shopifyAdminFetch(
    `mutation DeliveredSyncEvent($fulfillmentEvent: FulfillmentEventInput!) {
      fulfillmentEventCreate(fulfillmentEvent: $fulfillmentEvent) {
        fulfillmentEvent { id status }
        userErrors { field message }
      }
    }`,
    {
      fulfillmentEvent: {
        fulfillmentId,
        status: "DELIVERED",
        ...(happenedAt ? { happenedAt } : {}),
      },
    }
  );
  const res = data?.fulfillmentEventCreate;
  if (res?.userErrors?.length) throw new Error(userErrorText(res.userErrors));
  return res?.fulfillmentEvent || null;
}

/**
 * Marks the Shopify order fulfilled + delivered.
 * @returns {Promise<{ok: boolean, skipped?: string, orderId?: string, created?: string|null, delivered?: string[]}>}
 */
export async function markShopifyOrderDelivered({ orderNumber, waybill, courierName, trackingUrl, deliveredAt } = {}) {
  if (!isSyncEnabled()) return { ok: false, skipped: "disabled (SHOPIFY_SYNC_DELIVERED=false)" };

  const number = toShopifyOrderNumber(orderNumber);
  if (!number) return { ok: false, skipped: `not a Shopify order number: ${orderNumber}` };
  if (inFlight.has(number)) return { ok: false, skipped: "already syncing" };
  inFlight.add(number);

  try {
    const order = await findOrder(number);
    if (!order) return { ok: false, skipped: `order #${number} not found in Shopify` };
    if (order.cancelledAt) return { ok: false, skipped: `order #${number} is cancelled in Shopify`, orderId: order.id };

    const happenedAt =
      deliveredAt && !Number.isNaN(new Date(deliveredAt).getTime())
        ? new Date(deliveredAt).toISOString()
        : new Date().toISOString();

    // 1. Fulfil whatever is still open (including unfulfilled items like Insurance).
    const openFulfillmentOrderIds = (order.fulfillmentOrders?.nodes || [])
      .filter((fo) => FULFILLABLE_STATUSES.has(fo.status))
      .filter((fo) => (fo.supportedActions || []).some((a) => a.action === "CREATE_FULFILLMENT"))
      .map((fo) => fo.id);

    let created = null;
    if (openFulfillmentOrderIds.length) {
      created = await createFulfillment(openFulfillmentOrderIds, {
        number: waybill ? String(waybill) : "",
        company: courierName || "",
        url: trackingUrl || "",
      });
    }

    // 2. Mark fulfilments delivered: include any existing successful fulfilment(s)
    //    (matching this waybill, or all successful ones) AND any fulfilment just created.
    const existing = (order.fulfillments || []).filter((f) => f.status === "SUCCESS");
    const byWaybill = waybill
      ? existing.filter((f) => (f.trackingInfo || []).some((t) => String(t.number || "") === String(waybill)))
      : [];
    const existingTargets = byWaybill.length ? byWaybill : existing;

    const targetMap = new Map();
    for (const f of existingTargets) {
      targetMap.set(f.id, f);
    }
    if (created?.id && !targetMap.has(created.id)) {
      targetMap.set(created.id, { id: created.id, displayStatus: null });
    }
    const targets = Array.from(targetMap.values());

    const delivered = [];
    for (const f of targets) {
      if (f.displayStatus === "DELIVERED") continue;
      await addDeliveredEvent(f.id, happenedAt);
      delivered.push(f.id);
    }

    if (!created && !targets.length) {
      return {
        ok: false,
        skipped: `order #${number} has nothing to fulfil and no fulfilment to mark delivered`,
        orderId: order.id,
      };
    }
    return { ok: true, orderId: order.id, created: created?.id || null, delivered };
  } finally {
    inFlight.delete(number);
  }
}
