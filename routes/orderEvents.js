/**
 * Order event routes for the mobile app (Fastify, ESM).
 *
 * POST /api/order-events/payment-failure
 *   Called by the app checkout when a Partial COD advance payment fails in
 *   Razorpay. Sends the WebEngage event "Payment Failure for COD order" exactly
 *   like the website backend (lucira-website/lucira-backend/lib/orderStatusEvents.js):
 *   same event name, same GCP relay, same `order_status_webengage_events`
 *   dedupe collection, and the payment is re-read from Razorpay first so only
 *   genuinely failed payments fire. The phone (WebEngage cuid) comes from Razorpay.
 *   Body: { paymentId: "pay_...", paymentMethod: "partial_cod", orderTotal?, source? }
 *
 * Env: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, LIVE_MONGODB_URI,
 *      GCP_ORDER_EVENTS_WEBENGAGE_WEBHOOK_URL (or GCP_OCCASION_WEBENGAGE_WEBHOOK_URL),
 *      GCP_OCCASION_WEBHOOK_SECRET, ORDER_STATUS_WEBENGAGE_EVENTS=off (kill switch)
 */

import { MongoClient } from "mongodb";
import { fetchWithRetry } from "../utils/helpers.js";

const COLLECTION = "order_status_webengage_events";
const EVENT_NAME = "Payment Failure for COD order";
// Same relay the website backend uses for WebEngage events.
const DEFAULT_GCP_WEBHOOK_URL = "https://birthday-anniversary-events-385594025448.asia-south1.run.app";

let mongoClientPromise = null;
async function getDb() {
  const uri = process.env.LIVE_MONGODB_URI || process.env.MONGODB_URI;
  if (!uri) return null;
  try {
    if (!mongoClientPromise) {
      mongoClientPromise = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 }).connect();
    }
    return (await mongoClientPromise).db("shopify-app");
  } catch (err) {
    mongoClientPromise = null;
    return null;
  }
}

/** Same E.164 normalisation as the website (WebEngage cuid). */
function toE164(phone) {
  if (!phone) return "";
  const str = String(phone).trim();
  if (!str) return "";
  if (str.startsWith("+") && !str.startsWith("+91") && !str.startsWith("+0")) {
    const clean = str.replace(/[^\d]/g, "");
    if (clean.length >= 8 && clean.length <= 15) return `+${clean}`;
  }
  let digits = str.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  while (digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length > 10 && digits.startsWith("91")) {
    digits = digits.slice(2);
    while (digits.startsWith("0")) digits = digits.slice(1);
  }
  return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : "";
}

/** WebEngage REST time format in IST: yyyy-MM-ddTHH:mm:ss+0530. */
function formatWebEngageTime(date = new Date()) {
  const ist = new Date(date.getTime() + 330 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}` +
    `T${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}:${pad(ist.getUTCSeconds())}+0530`;
}

async function fetchRazorpayPayment(paymentId) {
  const keyId = process.env.RAZORPAY_KEY_ID || "";
  const secret = process.env.RAZORPAY_KEY_SECRET || "";
  if (!keyId || !secret) throw new Error("Razorpay keys not configured");
  const res = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}`, {
    headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${secret}`).toString("base64")}` },
  });
  if (!res.ok) throw new Error(`Razorpay HTTP ${res.status}`);
  return res.json();
}

async function sendEvent(db, event) {
  if (String(process.env.ORDER_STATUS_WEBENGAGE_EVENTS || "").toLowerCase() === "off") return "disabled";
  const col = db.collection(COLLECTION);
  await col.createIndex({ dedupKey: 1 }, { unique: true, name: "dedupKey_unique" }).catch(() => {});
  const existing = await col.findOne({ dedupKey: event.dedupKey }, { projection: { status: 1 } });
  if (existing?.status === "sent") return "already_sent";

  const url = String(
    process.env.GCP_ORDER_EVENTS_WEBENGAGE_WEBHOOK_URL ||
    process.env.GCP_OCCASION_WEBENGAGE_WEBHOOK_URL ||
    DEFAULT_GCP_WEBHOOK_URL
  ).trim();
  const headers = { "Content-Type": "application/json" };
  const secret = String(process.env.GCP_OCCASION_WEBHOOK_SECRET || "").trim();
  if (secret) headers["x-webhook-secret"] = secret;

  let ok = false;
  let error = null;
  try {
    const res = await fetchWithRetry(url, { method: "POST", headers, body: JSON.stringify({ events: [event] }) }, 2, 1000);
    const text = await res.text().catch(() => "");
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch (_) {}
    const failed = (parsed?.failed || []).find((f) => f.dedupKey === event.dedupKey);
    if (!res.ok) error = `GCP HTTP ${res.status}: ${text.slice(0, 200)}`;
    else if (failed) error = failed.error || "WebEngage error";
    else ok = true;
  } catch (err) {
    error = err.message;
  }

  const now = new Date();
  await col.updateOne(
    { dedupKey: event.dedupKey },
    {
      $set: {
        dedupKey: event.dedupKey, eventName: event.eventName, userId: event.userId, eventData: event.eventData,
        status: ok ? "sent" : "failed",
        ...(ok ? { sentAt: now, lastError: null } : { lastError: String(error).slice(0, 500) }),
        updatedAt: now,
      },
      $inc: { attempts: 1 },
      $setOnInsert: { createdAt: now },
    },
    { upsert: true }
  ).catch(() => {});
  return ok ? "sent" : "failed";
}

export default async function orderEventsRoutes(fastify) {
  fastify.post("/payment-failure", async (request, reply) => {
    const { paymentId, paymentMethod, orderTotal, source } = request.body || {};
    if (!/^pay_[A-Za-z0-9]+$/.test(String(paymentId || ""))) {
      return { success: true, status: "invalid_payment_id" };
    }
    if (String(paymentMethod || "").toLowerCase().replace(/[^a-z]/g, "") !== "partialcod") {
      return { success: true, status: "not_cod" };
    }

    try {
      const db = await getDb();
      if (!db) return reply.code(503).send({ success: false, error: "Database unavailable" });

      const payment = await fetchRazorpayPayment(paymentId);
      if (payment?.status !== "failed") return { success: true, status: "not_failed" };

      const userId = toE164(payment.contact);
      if (!userId) return { success: true, status: "skipped_no_phone" };

      const status = await sendEvent(db, {
        dedupKey: `${EVENT_NAME}:${paymentId}`,
        userId,
        eventName: EVENT_NAME,
        eventTime: formatWebEngageTime(payment.created_at ? new Date(payment.created_at * 1000) : new Date()),
        eventData: {
          payment_id: paymentId,
          razorpay_order_id: payment.order_id || "",
          payment_type: "Partial COD",
          advance_amount: Number(payment.amount || 0) / 100,
          order_total: Number(orderTotal) || 0,
          currency: payment.currency || "INR",
          failure_reason: payment.error_description || payment.error_reason || "",
          error_code: payment.error_code || "",
          email: payment.email || "",
          phone: userId,
          platform: source || "",
          source: "lucira-app-backend-checkout",
        },
      });
      return { success: true, status };
    } catch (err) {
      fastify.log.warn(`[OrderEvents] payment-failure: ${err.message}`);
      return { success: false, error: "Could not record payment failure" };
    }
  });
}
