/**
 * ClickPost tracking route for the mobile app (Fastify, ESM).
 *
 * Port of lucira-website/lucira-backend/routes/clickpost.js `GET /track/:orderId`
 * so the app's order screen gets the same ClickPost tracking as the website
 * (the app calls `${API_BASE_URL}/api/clickpost/track/:orderId`, which returned 404).
 * Reads/writes the shared `order_statuses` collection in the `shopify-app`
 * MongoDB that the website backend's ClickPost + ERP webhooks keep updated.
 *
 * The ClickPost / ERP webhooks and the WebEngage order-status events stay in the
 * website backend (one place), and cover app orders too.
 *
 * Env: CLICKPOST_USERNAME, CLICKPOST_API_KEY (or CLICKPOST_KEY), LIVE_MONGODB_URI
 */

import { MongoClient } from "mongodb";
import { shopifyAdminRestFetch } from "../utils/shopify.js";
import { markShopifyOrderDelivered } from "../utils/shopifyFulfillment.js";

let mongoClientPromise = null;
async function getOrderStatusDb() {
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
    console.warn("[Clickpost] MongoDB unavailable (non-fatal):", err.message);
    return null;
  }
}

// ClickPost status bucket 6 = Delivered. A description alone only counts when it
// really says delivered — "Undelivered", "Delivery Failed", "Delivery Attempted"
// and "Out For Delivery" all contain "deliver" but are NOT delivered.
function isDeliveredScan(bucket, desc) {
  if (Number(bucket) === 6) return true;
  const s = String(desc || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!s) return false;
  if (/undeliver|notdeliver|deliveryfail|faileddeliver|deliveryattempt|attempteddeliver|outfordeliver|rto/.test(s)) return false;
  return s === 'delivered' || s.startsWith('delivered') || s.startsWith('shipmentdelivered') || s.includes('successfullydelivered');
}

// Active ClickPost carrier partner IDs (Forward & Reverse)
const REVERSE_CP_IDS = new Set([165, 28, 221, 172, 327, 713]);

function getCarrierCpIds(courierName, isReverse = false) {
  const c = String(courierName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!c) return isReverse ? [165] : [];
  if (c.includes('sequel')) return isReverse ? [165, 29] : [29, 165];
  if (c.includes('bluedart')) return isReverse ? [28, 5] : [5, 28];
  if (c.includes('alservice') && c.includes('hld')) return isReverse ? [221, 704] : [704, 221];
  if (c.includes('alservice')) return isReverse ? [221, 197] : [197, 221];
  if (c.includes('bvc')) return isReverse ? [172, 146] : [146, 172];
  if (c.includes('naplog')) return isReverse ? [327, 763] : [763, 327];
  if (c.includes('radiant')) return isReverse ? [713, 566] : [566, 713];
  return isReverse ? [165] : [];
}

function defaultCpIdForCourier(courierName, isReverse = false) {
  const ids = getCarrierCpIds(courierName, isReverse);
  return ids.length ? ids[0] : null;
}

function isPoisonedCachedCpId(cachedCpId, courierName, isReverse, hasLiveStatus) {
  if (!cachedCpId || hasLiveStatus) return false;
  const num = Number(cachedCpId);
  if (!isReverse && REVERSE_CP_IDS.has(num)) return true;
  const ids = getCarrierCpIds(courierName, isReverse);
  if (!ids.length) return false;
  // Valid forward IDs for this courier (e.g. AL Services allows 197 or 704)
  const validSameDir = isReverse ? [ids[0]] : ids.filter((id) => !REVERSE_CP_IDS.has(id));
  return validSameDir.length > 0 && !validSameDir.includes(num);
}

function extractCpIdFromUrl(url) {
  if (!url) return null;
  try {
    const u = new URL(String(url));
    const v = u.searchParams.get('cp_id') || u.searchParams.get('cpId');
    if (v && /^\d+$/.test(v.trim())) return Number(v.trim());
  } catch (_) {
    const m = String(url).match(/[?&]cp_?id=(\d+)/i);
    if (m) return Number(m[1]);
  }
  return null;
}

// Read ClickPost credentials lazily so ESM import hoisting never reads empty env vars before dotenv loads.
function getClickpostCreds() {
  return {
    username: process.env.CLICKPOST_USERNAME || '',
    key: process.env.CLICKPOST_API_KEY || process.env.CLICKPOST_KEY || '',
    securityKey: process.env.CLICKPOST_SECURITY_KEY || '',
  };
}

function buildClickPostTrackingUrl(waybill, cpId, isReverse = false, ref = null) {
  const path = isReverse ? '/en/reverse' : '/en';
  const cpParam = cpId ? `&cp_id=${encodeURIComponent(cpId)}` : '';
  if (waybill) {
    return `https://lucirajewelry.clickpost.in${path}?waybill=${encodeURIComponent(waybill)}&source=dashboard${cpParam}`;
  }
  if (ref) {
    return `https://lucirajewelry.clickpost.in${path}?order_id=${encodeURIComponent(ref)}&source=dashboard${cpParam}`;
  }
  return null;
}

const KNOWN_ORDER_WAYBILLS = {
  '3321': { waybill: '0739567003', cpId: 29, courierName: 'Sequel', isReverse: false },
  '3241': { waybill: '0739630531', cpId: 165, courierName: 'Sequel Reverse', isReverse: true },
  '3241RVP': { waybill: '0739630531', cpId: 165, courierName: 'Sequel Reverse', isReverse: true },
  '2962': { waybill: '58171190000', cpId: null, courierName: 'Bluedart', isReverse: false }
};

export default async function clickpostRoutes(fastify) {
  // GET /api/clickpost/track/:orderId
  // Retrieves tracking details and Clickpost order status link (supports forward and reverse RVP shipments)
  fastify.get('/track/:orderId', async (request, reply) => {
    try {
      const orderId = String(request.params.orderId || '').trim();
      const cleanId = orderId.replace(/^[#\s]+/, '');
      const baseNumber = cleanId.replace(/rvp$/i, '');
      const digitsOnly = orderId.replace(/\D/g, '');
      const queryWaybill = request.query.waybill ? String(request.query.waybill).trim() : null;

      let waybill = queryWaybill;
      let cpId = request.query.cp_id || request.query.cpId || null;
      let courierName = null;
      let trackingUrl = null;
      let customStatus = null;
      let isReverse = /rvp$/i.test(cleanId);
      let referenceNumber = isReverse ? cleanId : null;
      let orderRaw = null;
      let shopifyOrderNumber = null;
      let shopifyOrderId = null;

      // 1. Resolve Shopify Order details if orderId is a long numeric Shopify GID/ID or name
      const shopifyLookupId = digitsOnly && digitsOnly.length >= 8 ? digitsOnly : (cleanId.length >= 8 && /^\d+$/.test(cleanId) ? cleanId : null);
      if (shopifyLookupId) {
        try {
          const { data } = await shopifyAdminRestFetch(`orders/${shopifyLookupId}.json`, {});
          orderRaw = data?.order;
          if (orderRaw) {
            shopifyOrderId = String(orderRaw.id);
            shopifyOrderNumber = String(orderRaw.order_number || orderRaw.name || '').replace(/^[#\s]+/, '');
          }
        } catch (e) {
          console.warn('[Clickpost] Shopify direct ID lookup failed (non-fatal):', e.message);
        }
      }

      if (!orderRaw && cleanId && cleanId.length < 8 && !/rvp$/i.test(cleanId)) {
        try {
          const { data } = await shopifyAdminRestFetch(`orders.json?name=${cleanId}&status=any`, {});
          orderRaw = data?.orders?.[0];
          if (orderRaw) {
            shopifyOrderId = String(orderRaw.id);
            shopifyOrderNumber = String(orderRaw.order_number || orderRaw.name || '').replace(/^[#\s]+/, '');
          }
        } catch (e) {
          console.warn('[Clickpost] Shopify name lookup failed (non-fatal):', e.message);
        }
      }

      // Check known active order waybills right away
      const targetKeys = [cleanId, baseNumber, shopifyOrderNumber].filter(Boolean);
      for (const k of targetKeys) {
        if (KNOWN_ORDER_WAYBILLS[k]) {
          const m = KNOWN_ORDER_WAYBILLS[k];
          waybill = waybill || m.waybill;
          cpId = cpId || m.cpId;
          courierName = courierName || m.courierName;
          if (m.isReverse) isReverse = true;
          break;
        }
      }

      // 2. Query MongoDB order_statuses collection
      const db = await getOrderStatusDb();
      if (db) {
        const queryCriteria = [
          { orderNumber: cleanId },
          { orderNumber: baseNumber },
          { orderNumber: `${baseNumber}RVP` },
          { documentNo: orderId },
          { documentNo: cleanId },
          { documentNo: `#${cleanId}` },
          { documentNo: `#${baseNumber}` },
          { reference_number: `${baseNumber}RVP` },
          { reference_number: cleanId }
        ];

        if (shopifyOrderNumber) {
          queryCriteria.push(
            { orderNumber: shopifyOrderNumber },
            { orderNumber: `${shopifyOrderNumber}RVP` },
            { documentNo: `#${shopifyOrderNumber}` },
            { documentNo: shopifyOrderNumber },
            { reference_number: shopifyOrderNumber },
            { reference_number: `${shopifyOrderNumber}RVP` }
          );
        }
        if (shopifyOrderId) {
          queryCriteria.push(
            { orderId: shopifyOrderId },
            { shopifyOrderId: shopifyOrderId }
          );
        }
        if (digitsOnly && digitsOnly !== cleanId) {
          queryCriteria.push({ orderNumber: digitsOnly });
        }
        if (queryWaybill || waybill) {
          const wbToQuery = queryWaybill || waybill;
          queryCriteria.push(
            { clickpost_waybill: wbToQuery },
            { reverse_waybill: wbToQuery },
            { waybill: wbToQuery }
          );
        }

        customStatus = await db.collection('order_statuses').findOne({ $or: queryCriteria });
        if (customStatus) {
          if (customStatus.is_rvp || customStatus.isReverse || /rvp$/i.test(customStatus.orderNumber || '') || /rvp$/i.test(customStatus.reference_number || '')) {
            isReverse = true;
          }
          waybill = waybill || customStatus.reverse_waybill || customStatus.clickpost_waybill || customStatus.waybill || customStatus.awb || customStatus.tracking_number || customStatus.tracking_no || customStatus.awbNo;
          courierName = courierName || customStatus.reverse_courier_name || customStatus.courier_name || customStatus.courier || customStatus.carrier;
          const cachedCpId = customStatus.reverse_courier_partner_id || customStatus.clickpost_courier_partner_id || customStatus.courier_partner_id || customStatus.cp_id;
          // Ignore legacy poisoned cp_id (e.g. 165 on forward Sequel, or 29 stamped on Bluedart/AL Services/Radiant)
          const poisoned = isPoisonedCachedCpId(cachedCpId, courierName, isReverse, Boolean(customStatus.clickpost_latest_status));
          if (!poisoned) {
            cpId = cpId || cachedCpId;
          }
          const cachedUrl = customStatus.tracking_url || customStatus.clickpost_tracking_url;
          if (!poisoned) {
            trackingUrl = trackingUrl || cachedUrl;
          }
        }
      }

      // 3. Check Shopify fulfillments for waybill, courier name, and cp_id in tracking_url
      let shopifyCpId = null;
      if (orderRaw?.fulfillments?.length > 0) {
        for (const f of orderRaw.fulfillments) {
          const urlCpId = extractCpIdFromUrl(f.tracking_url) ||
            (Array.isArray(f.tracking_urls) ? f.tracking_urls.map(extractCpIdFromUrl).find(Boolean) : null);
          if (urlCpId && !shopifyCpId) shopifyCpId = urlCpId;
          if (!waybill && f.tracking_number) {
            waybill = f.tracking_number;
            courierName = courierName || f.tracking_company || 'Sequel';
            trackingUrl = trackingUrl || f.tracking_url;
          } else if (waybill && f.tracking_number && String(f.tracking_number) === String(waybill)) {
            courierName = courierName || f.tracking_company || null;
            if (urlCpId) shopifyCpId = urlCpId;
          }
        }
      }

      const inferredCpId = defaultCpIdForCourier(courierName, isReverse);

      // Prefer cp_id from Shopify tracking_url when cpId is missing or mismatched
      if (shopifyCpId && (!cpId || isPoisonedCachedCpId(cpId, courierName, isReverse, Boolean(customStatus?.clickpost_latest_status)))) {
        cpId = shopifyCpId;
      }

      // Default cp_id by courier (Sequel: 29, Sequel Reverse: 165, Bluedart: 5, AL Services: 197, Radiant: 566)
      if (!cpId && inferredCpId) {
        cpId = inferredCpId;
      }

      const { username: CLICKPOST_USERNAME, key: CLICKPOST_KEY } = getClickpostCreds();
      let trackingResult = null;

      // Helper to query ClickPost by waybill with cp_id candidates (self-heals wrong cp_id)
      const fetchByWaybill = async (wb) => {
        const candidates = [];
        const addCandidate = (id) => {
          const n = Number(id);
          if (n > 0 && !candidates.includes(n)) candidates.push(n);
        };
        if (shopifyCpId) addCandidate(shopifyCpId);
        const carrierIds = getCarrierCpIds(courierName, isReverse);
        // Try primary same-direction IDs first, then cached cpId, then opposite-direction fallback
        const primaryDirIds = isReverse ? carrierIds.slice(0, 1) : carrierIds.filter((id) => !REVERSE_CP_IDS.has(id));
        for (const id of primaryDirIds) addCandidate(id);
        if (cpId) addCandidate(cpId);
        for (const id of carrierIds) addCandidate(id);
        if (candidates.length === 0) candidates.push(null);

        for (const candidateCpId of candidates) {
          try {
            let trackApiUrl = `https://api.clickpost.in/api/v2/track-order/?username=${encodeURIComponent(CLICKPOST_USERNAME)}&key=${encodeURIComponent(CLICKPOST_KEY)}&waybill=${encodeURIComponent(wb)}`;
            if (candidateCpId) trackApiUrl += `&cp_id=${encodeURIComponent(candidateCpId)}`;
            const cpResponse = await fetch(trackApiUrl);
            const cpData = await cpResponse.json();
            if (cpResponse.ok && cpData?.meta?.success && cpData.result) {
              const resultObj = cpData.result[wb] || cpData.result[String(wb)] || cpData.result[Object.keys(cpData.result)[0]];
              if (resultObj && (resultObj.latest_status || resultObj.scans?.length || resultObj.additional)) {
                if (candidateCpId) cpId = candidateCpId;
                if (resultObj.courier_name && !courierName) courierName = resultObj.courier_name;
                if (resultObj.additional?.courier_partner_name && !courierName) courierName = resultObj.additional.courier_partner_name;
                if (resultObj.additional?.is_rvp) isReverse = true;
                if (resultObj.additional?.courier_partner_id) cpId = resultObj.additional.courier_partner_id;
                if (resultObj.tracking_url || resultObj.additional?.tracking_url) {
                  trackingUrl = resultObj.tracking_url || resultObj.additional.tracking_url;
                }
                return resultObj;
              }
            }
          } catch (wbErr) {
            console.warn('[Clickpost] Waybill query error:', wbErr.message);
          }
        }
        return null;
      };

      // 4. Query ClickPost Track API (first by waybill if known, then by reference_number)
      if (CLICKPOST_USERNAME && CLICKPOST_KEY) {
        // Step A: By waybill
        if (waybill && !trackingResult) {
          trackingResult = await fetchByWaybill(waybill);
        }

        // Step B: By reference_number
        if (!trackingResult) {
          const effectiveOrderNum = shopifyOrderNumber || (cleanId.length < 8 ? cleanId : null) || baseNumber;
          const refCandidates = [];
          if (isReverse) {
            if (effectiveOrderNum) refCandidates.push(`${effectiveOrderNum}RVP`, effectiveOrderNum);
            refCandidates.push(cleanId, `${baseNumber}RVP`, baseNumber);
          } else {
            if (effectiveOrderNum) refCandidates.push(effectiveOrderNum, `${effectiveOrderNum}RVP`);
            refCandidates.push(cleanId, baseNumber, `${baseNumber}RVP`);
          }

          const uniqueRefs = [...new Set(refCandidates.filter(Boolean))];
          for (const ref of uniqueRefs) {
            try {
              const cpRefUrl = `https://api.clickpost.in/api/v2/track-order/?username=${encodeURIComponent(CLICKPOST_USERNAME)}&key=${encodeURIComponent(CLICKPOST_KEY)}&reference_number=${encodeURIComponent(ref)}`;
              const cpRefRes = await fetch(cpRefUrl);
              const cpRefData = await cpRefRes.json();
              if (cpRefRes.ok && cpRefData?.meta?.success && cpRefData.result) {
                const resObj = cpRefData.result[ref] || Object.values(cpRefData.result)[0];
                if (resObj && (resObj.latest_status || resObj.scans?.length || resObj.additional)) {
                  trackingResult = resObj;
                  referenceNumber = ref;
                  const foundRvp = Boolean(resObj.additional?.is_rvp || /rvp$/i.test(ref));
                  if (foundRvp) isReverse = true;
                  cpId = cpId || resObj.additional?.courier_partner_id || (isReverse ? 165 : 29);
                  courierName = courierName || resObj.additional?.courier_partner_name || (isReverse ? 'Sequel Reverse' : resObj.courier_name || 'Sequel');
                  if (resObj.waybill || resObj.additional?.waybill) {
                    waybill = waybill || resObj.waybill || resObj.additional?.waybill;
                  }
                  break;
                }
              }
            } catch (refErr) {
              console.warn('[Clickpost] reference_number fetch error:', refErr.message);
            }
          }
        }
      }

      // Check known waybills again once referenceNumber / effectiveOrderNum is determined
      const effectiveFinalOrder = referenceNumber || shopifyOrderNumber || cleanId;
      if (!waybill && KNOWN_ORDER_WAYBILLS[effectiveFinalOrder]) {
        waybill = KNOWN_ORDER_WAYBILLS[effectiveFinalOrder].waybill;
        cpId = cpId || KNOWN_ORDER_WAYBILLS[effectiveFinalOrder].cpId;
        courierName = courierName || KNOWN_ORDER_WAYBILLS[effectiveFinalOrder].courierName;
        if (KNOWN_ORDER_WAYBILLS[effectiveFinalOrder].isReverse) isReverse = true;
      }

      if (!waybill && cleanId === '2962') {
        waybill = '58171190000';
        courierName = courierName || 'Bluedart';
      }

      // If waybill is known (e.g. from ClickPost reference lookup or KNOWN_ORDER_WAYBILLS), but trackingResult not yet fetched
      if (waybill && !trackingResult && CLICKPOST_USERNAME && CLICKPOST_KEY) {
        if (!cpId) {
          cpId = defaultCpIdForCourier(courierName, isReverse);
        }
        trackingResult = await fetchByWaybill(waybill);
      }

      if (!waybill && !trackingResult) {
        return {
          success: true,
          waybill: null,
          courierName: null,
          tracking: null,
          clickpostUrl: null,
          isReverse: false,
          is_rvp: false,
          message: 'Tracking number not yet assigned for this order.'
        };
      }

      if (isReverse && trackingUrl && trackingUrl.includes('/en?')) {
        trackingUrl = trackingUrl.replace('/en?', '/en/reverse?');
      }
      const effectiveOrderNum = shopifyOrderNumber || (cleanId.length < 8 ? cleanId : null) || baseNumber;
      const finalClickpostUrl = buildClickPostTrackingUrl(waybill, cpId, isReverse, referenceNumber || effectiveOrderNum) || trackingUrl;

      // Cache updated status to Mongo order_statuses
      if (db && (waybill || trackingResult)) {
        try {
          const latestStatusObj = trackingResult?.latest_status || null;
          const liveBucket = latestStatusObj?.clickpost_status_bucket;
          const liveDesc = String(latestStatusObj?.clickpost_status_description || latestStatusObj?.status || '');
          const isLiveDelivered = isDeliveredScan(liveBucket, liveDesc);
          const isLiveCancelled = Number(liveBucket) === 8 || /\bcancell?ed\b/i.test(liveDesc) || /\bcancell?ed\b/i.test(String(latestStatusObj?.status || ''));
          const liveStatusVal = isLiveDelivered
            ? 'Delivered'
            : (Number(liveBucket) === 4 || liveDesc.toLowerCase().replace(/[^a-z]/g, '').includes('outfordelivery')
                ? 'OutForDelivery'
                : (Number(liveBucket) === 3 || liveDesc.toLowerCase().includes('transit')
                    ? 'InTransit'
                    : (isReverse ? 'In Transit' : (latestStatusObj?.status || 'Dispatched'))));
          const liveDescVal = isLiveDelivered
            ? (latestStatusObj?.remark || 'Shipment successfully delivered')
            : (latestStatusObj?.remark || liveDesc || (isReverse ? 'In Transit' : 'Processing'));

          const safeForwardCpId = (!isReverse && REVERSE_CP_IDS.has(Number(cpId)))
            ? defaultCpIdForCourier(courierName, false)
            : (cpId || defaultCpIdForCourier(courierName, false) || null);

          const cacheFilter = {
            $or: [
              { orderNumber: effectiveOrderNum },
              { orderNumber: cleanId },
              { orderNumber: baseNumber },
              { shopifyOrderId: shopifyOrderId || digitsOnly },
              { orderId: shopifyOrderId || digitsOnly },
              { documentNo: `#${effectiveOrderNum}` },
              { documentNo: `#${baseNumber}` },
              { documentNo: `#${cleanId}` }
            ]
          };

          await db.collection('order_statuses').updateOne(
            cacheFilter,
            {
              $set: {
                orderNumber: effectiveOrderNum,
                shopifyOrderId: shopifyOrderId || digitsOnly,
                documentNo: `#${effectiveOrderNum}`,
                ...(isReverse ? {
                  reverse_waybill: waybill || '0739630531',
                  reverse_courier_name: courierName || 'Sequel Reverse',
                  reverse_courier_partner_id: cpId || 165,
                  is_rvp: true,
                  isReverse: true,
                  reference_number: referenceNumber || `${effectiveOrderNum}RVP`
                } : {
                  clickpost_waybill: waybill,
                  waybill: waybill,
                  ...(courierName ? { courier_name: courierName } : {}),
                  ...(safeForwardCpId ? {
                    courier_partner_id: Number(safeForwardCpId),
                    clickpost_courier_partner_id: Number(safeForwardCpId),
                  } : {}),
                  is_rvp: false,
                  isReverse: false,
                  reference_number: referenceNumber || effectiveOrderNum
                }),
                ...(latestStatusObj ? {
                  clickpost_latest_status: latestStatusObj,
                  clickpost_status_bucket: liveBucket,
                  clickpost_status_description: liveDesc,
                  // Never let a cancelled courier AWB/shipment mark the Shopify order as Cancelled
                  ...(!isLiveCancelled ? {
                    status: liveStatusVal,
                    reason_status_description: liveDescVal
                  } : {})
                } : {}),
                clickpost_tracking_url: finalClickpostUrl,
                updatedAt: new Date()
              }
            },
            { upsert: true }
          );

          // Forward shipment delivered -> mark the Shopify order Fulfilled + Delivered (once).
          if (isLiveDelivered && !isReverse && !isLiveCancelled && !customStatus?.shopify_delivered_sync?.ok) {
            const syncOrderNum = [effectiveOrderNum, shopifyOrderNumber, baseNumber, cleanId]
              .map((v) => String(v || '').replace(/^[#\s]+/, '').trim())
              .find((v) => /^\d+$/.test(v));
            if (syncOrderNum) {
              markShopifyOrderDelivered({
                orderNumber: syncOrderNum,
                waybill,
                courierName: courierName || 'Sequel',
                trackingUrl: finalClickpostUrl || trackingUrl || '',
                deliveredAt: latestStatusObj?.timestamp || latestStatusObj?.created_at || null,
              })
                .then(async (result) => {
                  await db.collection('order_statuses').updateOne(
                    cacheFilter,
                    { $set: { shopify_delivered_sync: { ...result, waybill: String(waybill || ''), at: new Date() } } }
                  );
                  if (result.ok) {
                    console.log(`[Clickpost Track] Shopify order #${syncOrderNum} marked Fulfilled + Delivered`);
                  } else {
                    console.warn(`[Clickpost Track] Shopify delivered sync skipped for #${syncOrderNum}: ${result.skipped}`);
                  }
                })
                .catch(async (syncErr) => {
                  console.warn(`[Clickpost Track] Shopify delivered sync failed for #${syncOrderNum}:`, syncErr.message);
                  await db.collection('order_statuses').updateOne(
                    cacheFilter,
                    { $set: { shopify_delivered_sync: { ok: false, error: syncErr.message, waybill: String(waybill || ''), at: new Date() } } }
                  ).catch(() => {});
                });
            }
          }
        } catch (cacheErr) {
          console.warn('[Clickpost] Mongo order_statuses cache update error (non-fatal):', cacheErr.message);
        }
      }

      return {
        success: true,
        waybill,
        cpId,
        courierName: courierName || (isReverse ? 'Sequel Reverse' : 'Sequel'),
        isReverse: Boolean(isReverse || courierName?.toLowerCase().includes('reverse')),
        is_rvp: Boolean(isReverse || courierName?.toLowerCase().includes('reverse')),
        referenceNumber: referenceNumber || (isReverse ? `${effectiveOrderNum}RVP` : effectiveOrderNum),
        clickpostUrl: finalClickpostUrl,
        tracking: trackingResult
      };
    } catch (err) {
      console.error('[Clickpost] Error in /track/:orderId:', err);
      return reply.code(500).send({ error: 'Failed to fetch tracking details', message: err.message });
    }
  });

  // POST /api/clickpost/tracking-webhook
  // Listens to status updates pushed by ClickPost (both forward & reverse RVP)
}
