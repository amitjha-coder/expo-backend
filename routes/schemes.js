import crypto from "crypto";
import { prisma } from "../utils/prisma.js";

const ORN_TOKEN_URL = process.env.ORN_TOKEN_URL || "https://lucira.live.ornaverse.in/connect/token";
const ORN_BASE_URL = ORN_TOKEN_URL.replace(/\/connect\/token\/?$/, "");

let cachedToken = null;
let tokenExpiry = 0;

function cleanPhone(raw) {
  if (!raw) return "";
  const digits = String(raw).replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) return digits.slice(1);
  if (digits.length === 10) return digits;
  if (digits.length > 10) return digits.slice(-10);
  return digits;
}

async function getToken() {
  if (cachedToken && Date.now() < tokenExpiry) return cachedToken;

  const body = new URLSearchParams({
    'grant_type': 'client_credentials',
    'client_id': process.env.ORN_CLIENT_ID,
    'scope': 'openid',
    'client_secret': process.env.ORN_SECRET,
    username: process.env.ORN_USERNAME,
    password: process.env.ORN_PASSWORD,
  });

  const res = await fetch(ORN_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`ORN token error (${res.status}): ${txt}`);
  }

  const data = await res.json();
  cachedToken = data.access_token;
  tokenExpiry = Date.now() + (data.expires_in - 60) * 1000;
  return cachedToken;
}

async function ornaverseFetch(endpoint, method = "POST", body = null) {
  const token = await getToken();
  const url = `${ORN_BASE_URL}${endpoint}`;

  const options = {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    }
  };

  if (body) {
    options.body = JSON.stringify(body);
  }

  const res = await fetch(url, options);

  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Ornaverse error on ${endpoint} (${res.status}): ${txt}`);
  }

  return await res.json();
}

function toSubunits(amount) {
  const numericAmount = Number(amount || 0);
  return Math.round(numericAmount * 100);
}

function buildFormBody(fields) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === "") continue;
    params.append(key, String(value));
  }
  return params;
}

async function parseRazorpayResponse(response) {
  const raw = await response.text();
  if (!raw) return { raw: "", data: {} };
  try {
    return { raw, data: JSON.parse(raw) };
  } catch (error) {
    return { raw, data: { raw } };
  }
}

async function razorpayRequest(method, path, body) {
  const auth = Buffer.from(`${process.env.RAZORPAY_KEY_ID || ''}:${process.env.RAZORPAY_KEY_SECRET || ''}`).toString('base64');
  const response = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: { Authorization: `Basic ${auth}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
  });
  const { data } = await parseRazorpayResponse(response);
  return { ok: response.ok, data };
}

export default async function schemesRoute(fastify) {
  // List all enrolled schemes (online + in-store) for a mobile number, matching website routes/schemes.js
  fastify.post("/", async (request, reply) => {
    try {
      const { mobile } = request.body || {};
      const cleanedMobile = cleanPhone(mobile);
      if (!cleanedMobile || cleanedMobile.length < 10) {
        return reply.status(400).send({ error: "Invalid mobile number" });
      }

      const data = await ornaverseFetch('/Services/POS/SchemeEnrollment/List', 'POST', { mobile: cleanedMobile });
      let entities = data?.Entities || [];

      // Fallback: if 0 entities found by mobile, retry with raw/+91 mobile, then lookup party_id via GetCustomer
      if (entities.length === 0) {
        const candidates = [
          mobile && String(mobile).trim() !== cleanedMobile ? String(mobile).trim() : null,
          `+91${cleanedMobile}`,
        ].filter(Boolean);

        for (const candidate of candidates) {
          try {
            const fallbackData = await ornaverseFetch('/Services/POS/SchemeEnrollment/List', 'POST', { mobile: candidate });
            if (Array.isArray(fallbackData?.Entities) && fallbackData.Entities.length > 0) {
              entities = fallbackData.Entities;
              break;
            }
          } catch (_e) {}
        }
      }

      // Final fallback: resolve party_id from Ornaverse Customer and list enrollments by party_id
      if (entities.length === 0) {
        try {
          const custRes = await ornaverseFetch('/Services/POS/Customer/GetCustomer', 'POST', { mobile: cleanedMobile });
          const cust = custRes?.Entity || (Array.isArray(custRes?.Entities) ? custRes.Entities[0] : null);
          const partyId = Number(cust?.party_id || cust?.Id || 0);
          if (partyId > 0) {
            const byParty = await ornaverseFetch('/Services/POS/SchemeEnrollment/List', 'POST', {
              Take: 0,
              party_id: partyId,
            });
            if (Array.isArray(byParty?.Entities) && byParty.Entities.length > 0) {
              entities = byParty.Entities;
            }
          }
        } catch (_e) {}
      }

      return reply.send({ schemes: entities });
    } catch (err) {
      fastify.log.error("Schemes API error:", err);
      return reply.status(500).send({ error: err.message });
    }
  });

  // POST /api/schemes/customer/get
  fastify.post('/customer/get', async (request, reply) => {
    try {
      const { mobile } = request.body || {};
      if (!mobile) return reply.code(400).send({ error: "Mobile number is required" });
      const cleanedMobile = cleanPhone(mobile);
      const data = await ornaverseFetch('/Services/POS/Customer/GetCustomer', 'POST', { mobile: cleanedMobile });
      return data;
    } catch (error) {
      return reply.code(error.status || 500).send({ error: error.message, details: error.details });
    }
  });

  // POST /api/schemes/customer/update
  fastify.post('/customer/update', async (request, reply) => {
    try {
      const payload = request.body || {};
      const mobile = cleanPhone(payload.phone || payload.mobile);

      let existing = {};
      if (mobile) {
        const getResponse = await ornaverseFetch('/Services/POS/Customer/GetCustomer', 'POST', { mobile }).catch(() => ({}));
        existing = getResponse.Entity || (getResponse.Entities && getResponse.Entities[0]) || getResponse || {};
      }

      const partyId = parseInt(payload.party_id || payload.id || existing.party_id || existing.Id || 0, 10);

      // If customer does not exist in Ornaverse yet, create them via Create endpoint (matching website)
      if (!partyId) {
        const partyName = `${payload.first_name || ''} ${payload.last_name || ''}`.trim() || payload.party_name || "Customer";
        const pinCode = payload.zip ? parseInt(payload.zip, 10) : (payload.pin_code ? parseInt(payload.pin_code, 10) : 400095);
        const newEntity = {
          party_name: partyName,
          party_type: 9,
          party_sub_type: 6,
          phone: mobile,
          mobile: mobile,
          country_id: 101,
          currency_id: 103,
          email: payload.email || `${mobile}@lucira.internal`,
          address: payload.address || "",
          pin_code: pinCode,
          company_id: 1,
          tax_reg_type: 4,
          is_disabled: false,
        };
        const created = await ornaverseFetch('/Services/POS/Customer/Create', 'POST', { Entity: newEntity });
        const createdPartyId = created?.EntityId;
        return {
          ...created,
          party_id: createdPartyId,
          EntityId: createdPartyId,
        };
      }
      const partyName = `${payload.first_name || ''} ${payload.last_name || ''}`.trim() || existing.party_name || existing.PartyName || "Customer";

      const entity = {
        party_name: partyName,
        phone_code: existing.phone_code || "91",
        mobile: mobile || cleanPhone(existing.mobile || existing.Mobile) || "",
        phone: mobile || cleanPhone(existing.phone || existing.Phone) || "",
        prefix: existing.prefix || "",
        email: payload.email || existing.email || existing.Email || "",
        address: payload.address || existing.address || existing.Address || "",
        address_1: payload.address1 || existing.address_1 || existing.Address1 || "",
        state_id: existing.state_id,
        city_id: existing.city_id,
        pin_code: payload.zip ? parseInt(payload.zip, 10) : (parseInt(existing.pin_code || existing.PinCode, 10) || 400095),
        gender: existing.gender || "",
        marital_status: existing.marital_status || "",
        birth_date: existing.birth_date || null,
        anniversary: existing.anniversary || null,
        religion_id: existing.religion_id || "",
        nationality_id: existing.nationality_id || "",
        passport_number: existing.passport_number || "",
        aadhaar_number: existing.aadhaar_number || "",
        dl_number: existing.dl_number || "",
        pan_no: existing.pan_no || "",
        tax_no: existing.tax_no || "",
        image: existing.image || null,
        pan_document: existing.pan_document || null,
        other_document: existing.other_document || null,
        is_disabled: existing.is_disabled || false,
        allow_credit: existing.allow_credit || false,
        credit_limit: existing.credit_limit || null,
        business_associate_id: existing.business_associate_id || "",
        coef: existing.coef || 0,
        party_contacts: existing.party_contacts || [],
        price_list_id: existing.price_list_id || "",
        stone_markup: existing.stone_markup || 0,
        labour_markup: existing.labour_markup || 0,
        external_customer_id: String(partyId),
        party_id: partyId
      };

      const requestBody = {
        Entity: entity,
        EntityId: partyId
      };

      fastify.log.info("Sending to POS Update: " + JSON.stringify(requestBody));

      const data = await ornaverseFetch('/Services/POS/Customer/Update', 'POST', requestBody);
      return {
        ...data,
        party_id: partyId,
        EntityId: partyId,
      };
    } catch (error) {
      return reply.code(error.status || 500).send({ error: error.message, details: error.details });
    }
  });

  // POST /api/schemes/customer/create (aligned with website backend/routes/schemes-payment.js)
  fastify.post('/customer/create', async (request, reply) => {
    try {
      const payload = request.body || {};
      const rawMobile = payload.phone || payload.mobile;
      if (!rawMobile) return reply.code(400).send({ error: "Mobile number is required" });
      const mobile = cleanPhone(rawMobile);

      // First check if customer already exists in Ornaverse
      const getResponse = await ornaverseFetch('/Services/POS/Customer/GetCustomer', 'POST', { mobile }).catch(() => ({}));
      const existing = getResponse?.Entity || (Array.isArray(getResponse?.Entities) ? getResponse.Entities[0] : null);

      if (existing && (existing.party_id || existing.Id)) {
        const existingPartyId = existing.party_id || existing.Id;
        return {
          EntityId: existingPartyId,
          party_id: existingPartyId,
          ...existing,
        };
      }

      const partyName = `${payload.first_name || ''} ${payload.last_name || ''}`.trim() || payload.party_name || "Customer";
      const pinCode = payload.zip ? parseInt(payload.zip, 10) : (payload.pin_code ? parseInt(payload.pin_code, 10) : 400095);

      const entity = {
        party_name: partyName,
        party_type: 9,
        party_sub_type: 6,
        phone: mobile,
        mobile: mobile,
        country_id: 101,
        currency_id: 103,
        email: payload.email || `${mobile}@lucira.internal`,
        address: payload.address || "",
        pin_code: pinCode,
        company_id: 1,
        tax_reg_type: 4,
        is_disabled: false,
      };

      const data = await ornaverseFetch('/Services/POS/Customer/Create', 'POST', { Entity: entity });
      const partyId = data?.EntityId;

      return {
        ...data,
        party_id: partyId,
        EntityId: partyId,
      };
    } catch (error) {
      return reply.code(error.status || 500).send({ error: error.message, details: error.details });
    }
  });

  // POST /api/schemes/enrollments/create
  fastify.post('/enrollments/create', async (request, reply) => {
    try {
      const body = request.body || {};
      const entity = body.Entity ? { ...body.Entity } : { ...body };
      if (entity.mobile) entity.mobile = cleanPhone(entity.mobile);
      if (entity.phone) entity.phone = cleanPhone(entity.phone);
      const data = await ornaverseFetch('/Services/POS/SchemeEnrollment/Create', 'POST', { Entity: entity });
      return data;
    } catch (error) {
      return reply.code(error.status || 500).send({ error: error.message, details: error.details });
    }
  });

  // GET /api/schemes/enrollments
  fastify.get('/enrollments', async (request, reply) => {
    try {
      const { party_id } = request.query;
      if (!party_id) return reply.code(400).send({ error: "party_id is required" });

      const data = await ornaverseFetch('/Services/POS/SchemeEnrollment/List', 'POST', {
        Take: 0,
        party_id: Number(party_id)
      });
      return data;
    } catch (error) {
      return reply.code(error.status || 500).send({ error: error.message, details: error.details });
    }
  });

  // POST /api/schemes/receipt/create
  fastify.post('/receipt/create', async (request, reply) => {
    try {
      const body = request.body || {};
      const payload = { ...body };
      if (payload.Entity) {
        payload.Entity = { ...payload.Entity };
        if (payload.Entity.mobile) payload.Entity.mobile = cleanPhone(payload.Entity.mobile);
        if (payload.Entity.phone) payload.Entity.phone = cleanPhone(payload.Entity.phone);
      } else {
        if (payload.mobile) payload.mobile = cleanPhone(payload.mobile);
        if (payload.phone) payload.phone = cleanPhone(payload.phone);
      }
      const data = await ornaverseFetch('/Services/POS/SchemeReceipt/Create', 'POST', payload);
      return data;
    } catch (error) {
      return reply.code(error.status || 500).send({ error: error.message, details: error.details });
    }
  });

  // POST /api/schemes/receipt/retrieve
  fastify.post('/receipt/retrieve', async (request, reply) => {
    try {
      const body = request.body || {};
      const data = await ornaverseFetch('/Services/POS/SchemeReceipt/Retrieve', 'POST', body);
      return data;
    } catch (error) {
      return reply.code(error.status || 500).send({ error: error.message, details: error.details });
    }
  });

  // POST /api/schemes/razorpay/plan
  fastify.post('/razorpay/plan', async (request, reply) => {
    try {
      const { amount, tenure } = request.body || {};

      const requestedAmount = Number(amount || 0);
      const validatedAmount = Math.max(2000, Math.min(19000, requestedAmount));

      const keyId = process.env.RAZORPAY_KEY_ID || '';
      const keySecret = process.env.RAZORPAY_KEY_SECRET || '';

      const amountInSubunits = toSubunits(validatedAmount);

      const planResponse = await fetch('https://api.razorpay.com/v1/plans', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: buildFormBody({
          period: 'monthly',
          interval: 1,
          'item[name]': `SECURED Vault Of Dreams ₹${validatedAmount}`,
          'item[amount]': amountInSubunits,
          'item[currency]': 'INR',
          'notes[tenure]': tenure,
        }),
      });

      const { data: planData } = await parseRazorpayResponse(planResponse);

      if (!planResponse.ok) {
        return reply.code(planResponse.status).send({ error: "Failed to create plan", details: planData });
      }

      return planData;
    } catch (error) {
      return reply.code(500).send({ error: error.message });
    }
  });

  // POST /api/schemes/payment-records
  fastify.post('/payment-records', async (request, reply) => {
    try {
      const body = request.body || {};
      const orConditions = [];
      const receiptId = body.receipt_entity_id || body.receiptEntityId || body.receipt_create_result?.EntityId;
      if (body.subscription?.id) orConditions.push({ subscriptionId: String(body.subscription.id) });
      if (body.razorpay_payment?.razorpay_payment_id) orConditions.push({ razorpayPaymentId: String(body.razorpay_payment.razorpay_payment_id) });
      if (receiptId) orConditions.push({ receiptEntityId: String(receiptId) });
      if (body.enrollment_result?.EntityId) orConditions.push({ enrollmentEntityId: String(body.enrollment_result.EntityId) });
      if (orConditions.length === 0 && body.customer?.mobile) {
        orConditions.push({ mobile: String(body.customer.mobile) });
      }
      if (orConditions.length === 0) {
        return reply.code(400).send({ error: "Unable to identify payment record" });
      }

      const data = {
        mobile: body.customer?.mobile ? String(body.customer.mobile) : (body.customer?.phone ? String(body.customer.phone) : null),
        partyId: body.customer?.party_id ? String(body.customer.party_id) : null,
        subscriptionId: body.subscription?.id ? String(body.subscription.id) : null,
        razorpayPaymentId: body.razorpay_payment?.razorpay_payment_id ? String(body.razorpay_payment.razorpay_payment_id) : null,
        enrollmentEntityId: body.enrollment_result?.EntityId ? String(body.enrollment_result.EntityId) : null,
        receiptEntityId: receiptId ? String(receiptId) : null,
        customer: body.customer || null,
        enrollmentDraft: body.enrollment_draft || null,
        paymentContext: body.payment_context || null,
        paymentStatus: body.payment_status || "initiated",
        paymentVerified: Boolean(body.payment_verified),
        paymentFailureReason: body.payment_failure_reason || null,
        subscription: body.subscription || null,
        razorpayPayment: body.razorpay_payment || null,
        razorpayFailure: body.razorpay_failure || null,
        enrollmentPayload: body.enrollment_payload || null,
        enrollmentResult: body.enrollment_result || null,
        enrolledScheme: body.enrolled_scheme || null,
        receiptCreatePayload: body.receipt_create_payload || null,
        receiptCreateResult: body.receipt_create_result || null,
        receiptCreateError: body.receipt_create_error || null,
      };

      const existingRecord = await prisma.schemePaymentRecord.findFirst({
        where: { OR: orConditions },
        orderBy: { createdAt: 'desc' },
      });
      let result;

      if (existingRecord) {
        result = await prisma.schemePaymentRecord.update({
          where: { id: existingRecord.id },
          data
        });
      } else {
        result = await prisma.schemePaymentRecord.create({
          data
        });
      }

      return { success: true, record: result };
    } catch (error) {
      console.error('Payment record save error:', error);
      return reply.code(500).send({ error: 'Failed to save payment record', message: error.message });
    }
  });

  // POST /api/schemes/razorpay/enrollment-order
  // First installment of a new scheme as a one-time payment. No autopay: the customer pays each
  // later month from My Schemes. The payment record is created on verify.
  fastify.post('/razorpay/enrollment-order', async (request, reply) => {
    try {
      const amount = Number(request.body?.amount);
      const mobile = cleanPhone(request.body?.customer_mobile);
      if (!(amount >= 2000 && amount <= 19000) || amount % 500 !== 0) {
        return reply.code(400).send({ error: 'Monthly amount must be ₹2,000 to ₹19,000, in steps of ₹500' });
      }
      if (mobile.length !== 10) return reply.code(400).send({ error: 'Customer mobile is required' });

      const res = await razorpayRequest('POST', '/orders', {
        amount: toSubunits(amount),
        currency: 'INR',
        receipt: `vod_app_${mobile.slice(-4)}_${Date.now().toString(36)}`,
        notes: { type: 'scheme_enrollment', scheme_type: 'vault_of_dreams', customer_mobile: mobile },
      });
      if (!res.ok || !res.data.id) {
        request.log.error({ razorpayError: res.data }, 'Scheme enrollment order failed');
        return reply.code(502).send({ error: res.data?.error?.description || 'Failed to create payment order' });
      }
      return { success: true, key_id: process.env.RAZORPAY_KEY_ID, order_id: res.data.id, amount: toSubunits(amount), currency: 'INR' };
    } catch (error) {
      request.log.error({ err: error }, 'Scheme enrollment order failed');
      return reply.code(503).send({ error: 'We could not reach the payment service. Please try again in a moment.' });
    }
  });

  // One-time first installment: checks the signature, order and payment with Razorpay.
  async function verifyEnrollmentOrder(request, reply) {
    const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = request.body;
    if (!paymentId || !signature) return reply.code(400).send({ error: 'Payment details are incomplete' });

    const expected = Buffer.from(
      crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET || '').update(`${orderId}|${paymentId}`).digest('hex')
    );
    const given = Buffer.from(String(signature));
    if (!process.env.RAZORPAY_KEY_SECRET || expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
      return reply.code(400).send({ error: 'Invalid payment signature' });
    }

    const existing = await prisma.schemePaymentRecord.findFirst({ where: { razorpayPaymentId: String(paymentId), status: 'verified' } });
    if (existing) return { success: true, message: 'Payment already verified', enrollment: existing.enrollmentResult };

    const paymentPath = `/payments/${encodeURIComponent(paymentId)}`;
    const [order, first] = await Promise.all([
      razorpayRequest('GET', `/orders/${encodeURIComponent(orderId)}`),
      razorpayRequest('GET', paymentPath),
    ]);
    let payment = first;
    if (!order.ok || order.data.notes?.type !== 'scheme_enrollment' || !payment.ok ||
        payment.data.order_id !== orderId || payment.data.amount !== order.data.amount) {
      return reply.code(400).send({ error: 'Payment verification failed' });
    }
    // A payment the bank only authorised is refunded unless it is captured.
    if (payment.data.status === 'authorized') {
      const captured = await razorpayRequest('POST', `${paymentPath}/capture`, { amount: payment.data.amount, currency: 'INR' });
      payment = captured.ok ? captured : await razorpayRequest('GET', paymentPath);
    }
    if (payment.data?.status !== 'captured') {
      return reply.code(409).send({ error: 'Your payment is still being confirmed. Please do not pay again and contact us.' });
    }

    const amount = payment.data.amount / 100;
    await prisma.schemePaymentRecord.create({
      data: {
        mobile: order.data.notes.customer_mobile || null,
        razorpayPaymentId: String(paymentId),
        expectedAmount: amount,
        actualPaid: amount,
        tenure: 9,
        status: 'verified',
      },
    });
    return { success: true, message: 'Payment verified', enrollment: null };
  }

  // POST /api/schemes/razorpay/subscription
  // (autopay; only for app versions released before enrollment-order existed)
  fastify.post('/razorpay/subscription', async (request, reply) => {
    try {
      const body = request.body || {};
      const customer = body.customer || {};
      const tenure = Number(body.tenure || 9);
      const amount = body.amount;

      const requestedAmount = Number(amount || 0);
      let validatedAmount = Math.max(2000, Math.min(19000, requestedAmount));
      validatedAmount = Math.round(validatedAmount / 500) * 500; // Enforce step of 500 to prevent arbitrary amounts

      const customer_mobile = body.customer_mobile || customer.mobile || customer.phone || "";
      const customer_name = body.customer_name || customer.name || "";
      const customer_email = body.customer_email || customer.email || body.email || "";

      if (!customer_mobile) {
        return reply.code(400).send({ error: 'Customer mobile is required' });
      }

      const keyId = process.env.RAZORPAY_KEY_ID || '';
      const keySecret = process.env.RAZORPAY_KEY_SECRET || '';

      if (!keyId || !keySecret) {
        return reply.code(500).send({ error: 'Razorpay credentials not configured' });
      }

      const amountInSubunits = toSubunits(validatedAmount);

      const planResponse = await fetch('https://api.razorpay.com/v1/plans', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: buildFormBody({
          period: 'monthly',
          interval: 1,
          'item[name]': `SECURED Vault of Dreams Scheme - ${customer_name || 'Customer'} (${tenure} months)`,
          'item[amount]': amountInSubunits,
          'item[currency]': 'INR',
          'item[description]': `SECURED Vault of Dreams Scheme - ${customer_name || 'Customer'} (${tenure} months)`,
          'notes[tenure]': tenure,
        }),
      });

      const { data: planData } = await parseRazorpayResponse(planResponse);

      if (!planResponse.ok || !planData.id) {
        return reply.code(500).send({ error: 'Failed to create payment plan', details: planData });
      }

      const subscriptionResponse = await fetch('https://api.razorpay.com/v1/subscriptions', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: buildFormBody({
          plan_id: planData.id,
          customer_notify: 1,
          total_count: tenure,
          customer_email,
          customer_contact: customer_mobile,
          'notes[customer_mobile]': customer_mobile,
          'notes[customer_name]': customer_name || 'N/A',
          'notes[scheme_type]': 'vault_of_dreams',
        }),
      });

      const { data: subscriptionData } = await parseRazorpayResponse(subscriptionResponse);

      if (!subscriptionResponse.ok || !subscriptionData.id) {
        return reply.code(500).send({ error: 'Failed to create subscription', details: subscriptionData });
      }

      await prisma.schemePaymentRecord.create({
        data: {
          subscriptionId: subscriptionData.id,
          mobile: customer_mobile,
          customerName: customer_name,
          expectedAmount: validatedAmount,
          tenure: tenure,
          status: 'initiated',
        }
      });

      return reply.send({
        success: true,
        subscription_id: subscriptionData.id,
        plan_id: planData.id,
        short_url: subscriptionData.short_url,
        amount: validatedAmount,
        tenure: tenure,
        key_id: keyId,
      });
    } catch (error) {
      console.error('Subscription creation error:', error);
      return reply.code(500).send({ error: 'Failed to initiate subscription', message: error.message });
    }
  });

  // POST /api/schemes/razorpay/verify
  fastify.post('/razorpay/verify', async (request, reply) => {
    try {
      if (request.body?.razorpay_order_id) return await verifyEnrollmentOrder(request, reply);

      const body = request.body || {};
      const {
        razorpay_payment_id,
        razorpay_subscription_id,
        razorpay_signature,
        enrollment_payload
      } = body;

      if (!razorpay_payment_id || !razorpay_subscription_id || !razorpay_signature) {
        return reply.code(400).send({ error: 'Payment details are incomplete' });
      }

      const keyId = process.env.RAZORPAY_KEY_ID || '';
      const secret = process.env.RAZORPAY_KEY_SECRET || '';

      const body_str = `${razorpay_payment_id}|${razorpay_subscription_id}`;
      const expectedSignature = crypto.createHmac('sha256', secret).update(body_str).digest('hex');

      if (expectedSignature !== razorpay_signature) {
        return reply.code(400).send({ error: 'Invalid payment signature' });
      }

      // Replay protection: if this subscription or payment ID was already verified, return idempotently
      const existingPaid = await prisma.schemePaymentRecord.findFirst({
        where: {
          OR: [
            { razorpayPaymentId: String(razorpay_payment_id), status: 'verified' },
            { subscriptionId: String(razorpay_subscription_id), status: 'verified' },
          ],
        },
      });
      if (existingPaid) {
        return reply.send({
          success: true,
          message: 'Payment already verified',
          enrollment: existingPaid.enrollmentResult,
        });
      }

      const paymentResponse = await fetch(`https://api.razorpay.com/v1/payments/${razorpay_payment_id}`, {
        headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${secret}`).toString('base64')}` }
      });
      const { data: paymentData } = await parseRazorpayResponse(paymentResponse);

      if (!paymentResponse.ok || (paymentData.status !== 'captured' && paymentData.status !== 'authorized')) {
        return reply.code(400).send({ error: 'Payment not captured on Razorpay', status: paymentData.status });
      }

      const record = await prisma.schemePaymentRecord.findFirst({
        where: { subscriptionId: String(razorpay_subscription_id) },
      });

      const paidAmount = paymentData.amount / 100;

      if (!record || paidAmount < (record.expectedAmount || 0)) {
        return reply.code(400).send({ error: 'Payment verification failed: Amount mismatch' });
      }

      let enrollmentResult = null;
      if (enrollment_payload) {
        try {
          const securedPayload = {
            ...enrollment_payload,
            Amount: paidAmount
          };
          if (securedPayload.mobile) securedPayload.mobile = cleanPhone(securedPayload.mobile);
          if (securedPayload.phone) securedPayload.phone = cleanPhone(securedPayload.phone);
          enrollmentResult = await ornaverseFetch('/Services/POS/SchemeEnrollment/Create', 'POST', { Entity: securedPayload });
        } catch (err) {
          console.error('Ornaverse Enrollment Error:', err);
        }
      }

      await prisma.schemePaymentRecord.update({
        where: { id: record.id },
        data: {
          status: 'verified',
          razorpayPaymentId: razorpay_payment_id,
          actualPaid: paidAmount,
          enrollmentResult: enrollmentResult
        }
      });

      return reply.send({
        success: true,
        message: 'Payment verified and enrollment processed',
        enrollment: enrollmentResult
      });

    } catch (error) {
      console.error('Signature verification error:', error);
      return reply.code(500).send({ error: 'Verification failed', message: error.message });
    }
  });
}
