import { requireEnv } from '../utils/requireEnv.js';
import crypto from "crypto";
import { prisma } from "../utils/prisma.js";
import { buildCartLookup, normalizeUserId } from "../utils/cartIdentity.js";
import { shopifyAdminFetch, shopifyAdminRestFetch } from "../utils/shopify.js";
import { validateCouponCode } from "../utils/couponValidator.js";
import { validateNectorPoints } from "../utils/nectorValidator.js";
import { getFreeGiftOfferSettings } from "./settings.js";
import { createPhonePePayment, createPhonePeSdkOrder, getPhonePeOrderStatus, isPhonePeConfigured } from "../utils/phonepe.js";
import { getShippingDateValue } from "../utils/dispatch.js";
import { attachFulfilmentStores } from "../utils/fulfilmentStore.js";
import { mirrorCartToWebsite, waitForMirror } from "../utils/websiteCartMirror.js";
import { recordCartCleared } from "../utils/cartSyncState.js";
import fs from 'fs';

// TRIGGER DEPLOYMENT: Push the 20% partial COD math and Custom Line Item Variant ID omission fixes.

async function clearCartAfterOrder({ cartLookup, userId }) {
  const uid = normalizeUserId(userId);
  if (cartLookup && Object.keys(cartLookup).length > 0) {
    const carts = await prisma.cart.findMany({ where: cartLookup });
    const existingItems = [];
    for (const row of carts) {
      const parsed = typeof row.items === "string" ? JSON.parse(row.items) : row.items;
      if (Array.isArray(parsed)) existingItems.push(...parsed);
    }
    if (carts.length > 0) {
      await prisma.cart.updateMany({
        where: { id: { in: carts.map((c) => c.id) } },
        data: { items: [], totalQuantity: 0, totalAmount: 0, updatedAt: new Date() },
      });
    }
    if (uid) {
      await recordCartCleared({ userId: uid, items: existingItems });
    }
  } else if (uid) {
    await recordCartCleared({ userId: uid });
  }
  await waitForMirror(mirrorCartToWebsite({ userId: uid, items: [] }));
}

function toSubunits(amount) {
  const numericAmount = Number(amount || 0);
  return Math.round(numericAmount * 100);
}

function buildPaymentMethod(body = {}, draftTotal = 0) {
  const method = body?.paymentMethod || {};
  const type = method?.type === "partial_cod" ? "partial_cod" : method?.type === "phonepe" ? "phonepe" : "razorpay";
  const grandTotal = Number(draftTotal || 0);

  // PhonePe UPI full payment (Partial COD via PhonePe keeps type "partial_cod").
  if (type === "phonepe") {
    return {
      type: "phonepe",
      prepaidAmount: grandTotal,
      codAmount: 0,
      grandTotal,
    };
  }

  if (type !== "partial_cod") {
    return {
      type: "razorpay",
      prepaidAmount: grandTotal,
      codAmount: 0,
      grandTotal,
    };
  }

  if (grandTotal <= 0 || grandTotal > 50000) {
    return {
      type: "razorpay",
      prepaidAmount: grandTotal,
      codAmount: 0,
      grandTotal,
    };
  }

  const prepaidAmount = Math.round(grandTotal * 0.2);
  const codAmount = grandTotal - prepaidAmount;

  return {
    type: "partial_cod",
    prepaidAmount: Math.round(prepaidAmount),
    codAmount: Math.round(codAmount),
    grandTotal,
  };
}

function normalizeVariantId(variantId = "") {
  const value = String(variantId || "").trim();
  if (!value) return "";
  return value.includes("gid://shopify/ProductVariant/")
    ? value
    : `gid://shopify/ProductVariant/${value}`;
}

function getNumericShopifyId(gid = "") {
  return String(gid || "").match(/\d+$/)?.[0] || "";
}

function asMoney(value) {
  const amount = Number(value || 0);
  return Number.isFinite(amount) ? amount.toFixed(2) : "0.00";
}

function normalizePhone(value = "") {
  const digits = String(value || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("91") && digits.length === 12) return `+${digits}`;
  if (digits.length === 10) return `+91${digits}`;
  return value.startsWith("+") ? value : `+${digits}`;
}

function formatCompanyWithGstin(company = "", gstin = "") {
  const trimmedCompany = String(company || "").trim();
  const trimmedGstin = String(gstin || "").trim().toUpperCase();

  if (trimmedCompany && trimmedGstin) {
    return `${trimmedCompany} | GSTIN: ${trimmedGstin}`;
  }

  if (trimmedGstin) {
    return `GSTIN: ${trimmedGstin}`;
  }

  return trimmedCompany;
}

function buildMailingAddress(address = null, fallbackPhone = "") {
  if (!address) return null;

  return {
    firstName: address.firstName || "",
    lastName: address.lastName || "",
    company: formatCompanyWithGstin(address.company, address.gstin),
    address1: address.address1 || address.address || "",
    address2: address.address2 || "",
    city: address.city || "",
    province: address.province || address.state || "",
    zip: String(address.zip || address.pincode || ""),
    country: address.country || "India",
    phone: normalizePhone(address.phone || address.mobile || fallbackPhone || ""),
  };
}

function buildRestMailingAddress(address = null, fallbackPhone = "") {
  if (!address) return null;

  return {
    first_name: address.firstName || "",
    last_name: address.lastName || "",
    company: formatCompanyWithGstin(address.company, address.gstin),
    address1: address.address1 || address.address || "",
    address2: address.address2 || "",
    city: address.city || "",
    province: address.province || address.state || "",
    zip: String(address.zip || address.pincode || ""),
    country: address.country || "India",
    phone: normalizePhone(address.phone || address.mobile || fallbackPhone || ""),
  };
}

function resolveOrderSource(request = {}, body = {}, cart = null, item = null) {
  const candidate = String(
    item?.order_source ||
    item?.orderSource ||
    body?.order_source ||
    body?.orderSource ||
    cart?.items?.[0]?.order_source ||
    cart?.items?.[0]?.orderSource ||
    cart?.source ||
    request?.headers?.["x-order-source"] ||
    request?.headers?.["user-agent"] ||
    ""
  ).toLowerCase();

  if (candidate.includes("ios") || candidate.includes("iphone") || candidate.includes("ipad") || candidate.includes("darwin") || candidate.includes("cfnetwork")) {
    return "ios";
  }
  if (candidate.includes("android") || candidate.includes("apk") || candidate.includes("okhttp")) {
    return "android";
  }
  return "android";
}

function resolveOrderStatus(item = {}) {
  if (item.orderStatus === "RTS" || item.orderStatus === "MTO") {
    return item.orderStatus;
  }
  if (item.properties?.["Order Status"] === "RTS" || item.properties?.["Order Status"] === "MTO") {
    return item.properties["Order Status"];
  }
  if (item.properties?.["_Order Status"] === "RTS" || item.properties?.["_Order Status"] === "MTO") {
    return item.properties["_Order Status"];
  }
  if (item.properties?.["_byj_preview"]) {
    return "MTO";
  }
  const isRTS = (item.inStock === true || item.inStock === "true" || item.inStock === 1 || item.inStock === "1");
  return isRTS ? "RTS" : "MTO";
}

function buildLineItemProperties(item = {}, orderSource = "") {
  const resolvedSource = item.order_source || item.orderSource || orderSource || "android";
  const orderStatus = resolveOrderStatus(item);
  const shippingDate = getShippingDateValue({ inStock: orderStatus === "RTS", leadTime: item.leadTime });
  const isFree = item.isFreeGift === true ||
    item.properties?._is_free_gift === 'true' ||
    item.properties?.is_free_gift === 'true' ||
    String(item.title || '').toLowerCase().includes('free gold coin') ||
    String(item.variantTitle || '').toLowerCase().includes('free gift');

  const pairs = [
    ["Order Status", orderStatus],
    ["order_source", resolvedSource],
    ["_is_free_gift", isFree ? "true" : undefined],
    ["EngravingText", item.engravingText || item.engraving || ""],
    ["EngravingFont", item.engravingFont || ""],
    ["GiftText", item.giftText || ""],
    ["_Shipping Date", shippingDate],
    ["_Gold Price Per Gram", item.goldPricePerGram],
    ["_Gold Weight", item.goldWeight],
    ["_Gold Price", item.goldPrice],
    ["_Making Charges", item.makingCharges],
    ["_Diamond Charges", item.diamondCharges],
    ["_GST", item.gst],
    ["_Final Price", isFree ? 0 : (item.finalPrice || item.price)],
    ["_Diamond Total Pcs", item.diamondTotalPcs],
    ["_Diamond Total Carat", item.diamondCarat],
    ["Color", item.color || ""],
    ["Karat", item.karat || ""],
    ["Size", item.size || ""],
    ["Variant Title", item.variantTitle || (isFree ? "Free Gift" : "")],
  ];

  if (item.properties && typeof item.properties === "object") {
    for (const [k, v] of Object.entries(item.properties)) {
      if (
        k === "is_free_gift" ||
        k === "_is_free_gift" ||
        k.startsWith("_byj_preview") ||
        k.startsWith("_byj_charms_json")
      ) {
        continue;
      }
      if (v !== undefined && v !== null && String(v).trim() !== "" && !pairs.some(([existingKey]) => existingKey === k)) {
        pairs.push([k, String(v)]);
      }
    }
  }

  return pairs
    .filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== "")
    .map(([key, value]) => ({
      key,
      value: String(value),
    }));
}

function buildRestLineItemProperties(item = {}, orderSource = "") {
  return buildLineItemProperties(item, orderSource).map(({ key, value }) => ({
    name: key,
    value,
  }));
}

function buildOrderCustomAttributes({
  shippingAddress,
  billingAddress,
  razorpayOrderId,
  razorpayPaymentId,
  appliedCoupon,
  nectorPoints,
  paymentMethod,
  orderSource = "android",
  gatewayName = "Razorpay",
}) {
  // Same keys as the website: PhonePe ids also go into razorpay_* for existing reports.
  const isPhonePe = gatewayName === "PhonePe";
  const pairs = [
    ["order_source", orderSource || "android"],
    ["payment_gateway", paymentMethod?.type === "partial_cod" ? "Partial COD" : gatewayName],
    ["razorpay_order_id", razorpayOrderId],
    ["razorpay_payment_id", razorpayPaymentId],
    ...(isPhonePe
      ? [
          ["phonepe_merchant_order_id", razorpayOrderId],
          ["phonepe_transaction_id", razorpayPaymentId],
        ]
      : []),
    ["partial_cod_prepaid_amount", paymentMethod?.type === "partial_cod" ? paymentMethod.prepaidAmount : ""],
    ["partial_cod_cod_amount", paymentMethod?.type === "partial_cod" ? paymentMethod.codAmount : ""],
    ["partial_cod_grand_total", paymentMethod?.type === "partial_cod" ? paymentMethod.grandTotal : ""],
    ["shipping_address_id", shippingAddress?.id || ""],
    ["billing_address_id", billingAddress?.id || ""],
    ["shipping_gstin", shippingAddress?.gstin || ""],
    ["billing_gstin", billingAddress?.gstin || ""],
    ["NECTOR_USED_AMOUNT", nectorPoints?.coin_value ? String(nectorPoints.coin_value) : ""],
    ["nector_points_used", nectorPoints?.coin_value ? String(nectorPoints.coin_value) : ""],
    [
      "shipping_method",
      (shippingAddress?.country || "").trim().toLowerCase() === "india"
        ? "Shipping Rate - FREE"
        : "Shipping - Calculated outside Shopify checkout",
    ],
  ];

  return pairs
    .filter(([, value]) => String(value || "").trim() !== "")
    .map(([key, value]) => ({ key, value: String(value) }));
}

function buildRestNoteAttributes({
  shippingAddress,
  billingAddress,
  razorpayOrderId,
  razorpayPaymentId,
  appliedCoupon,
  nectorPoints,
  paymentMethod,
  orderSource = "android",
  gatewayName = "Razorpay",
}) {
  return buildOrderCustomAttributes({
    shippingAddress,
    billingAddress,
    razorpayOrderId,
    razorpayPaymentId,
    nectorPoints,
    paymentMethod,
    orderSource,
    gatewayName,
  }).map(({ key, value }) => ({
    name: key,
    value,
  }));
}

function buildOrderNote({ shippingAddress, billingAddress, paymentMethod, gatewayName = "Razorpay" }) {
  return [
    `Order created via custom ${gatewayName} checkout.`,
    paymentMethod?.type === "partial_cod"
      ? `Partial COD: prepaid ${asMoney(paymentMethod.prepaidAmount)}, COD ${asMoney(paymentMethod.codAmount)}.`
      : "",
    shippingAddress?.gstin ? `Shipping GSTIN: ${shippingAddress.gstin}` : "",
    billingAddress?.gstin ? `Billing GSTIN: ${billingAddress.gstin}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function buildShippingLines(address = null) {
  const isIndia = (address?.country || "").trim().toLowerCase() === "india";
  if (!isIndia) return [];

  return [
    {
      title: "Shipping Rate - FREE",
      code: "FREE",
      source: "Lucira",
      priceSet: {
        shopMoney: {
          amount: 0,
          currencyCode: "INR",
        },
      },
    },
  ];
}

function verifyRazorpaySignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature, secret }) {
  const expectedSignature = crypto
    .createHmac("sha256", secret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest("hex");

  return expectedSignature === razorpaySignature;
}

async function callNectorPerform({ userId, orderId, amount }) {
  try {
    const webhookKey = requireEnv('NECTOR_WEBHOOK_KEY');
    const numericId = String(userId || "").match(/\d+/)?.[0] || userId;
    const customerId = `shopify-${numericId}`;
    
    const numericOrderId = String(orderId || "").match(/\d+/)?.[0] || orderId;

    console.log("Calling Nector Perform Server-Side:", { customerId, orderId: numericOrderId, amount });

    const response = await fetch(`https://platform.nector.io/api/open/integrations/customcheckoutwebhook/${webhookKey}`, {
      method: "POST",
      headers: {
        "x-source": "web",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        customer_id: customerId,
        action: "perform",
        amount: Number(amount),
        reference_order_id: numericOrderId,
        wallet_type: "coins"
      }),
    });

    const data = await response.json();
    console.log("Nector Perform Response:", data);
    return data;
  } catch (error) {
    console.error("Nector Perform Server-Side Error:", error);
    return null;
  }
}

async function recordPartialCodPayment({ orderId, amount, razorpayPaymentId, gatewayName = "Razorpay" }) {
  const paymentAmount = Number(amount || 0);
  if (!orderId || !paymentAmount) return null;

  try {
    const manualPaymentData = await shopifyAdminFetch(`
      mutation orderCreateManualPayment($id: ID!, $amount: MoneyInput, $paymentMethodName: String, $processedAt: DateTime) {
        orderCreateManualPayment(
          id: $id,
          amount: $amount,
          paymentMethodName: $paymentMethodName,
          processedAt: $processedAt
        ) {
          order {
            id
            displayFinancialStatus
            totalOutstandingSet {
              shopMoney {
                amount
                currencyCode
              }
            }
            netPaymentSet {
              shopMoney {
                amount
                currencyCode
              }
            }
          }
          userErrors {
            field
            message
          }
        }
      }
    `, {
      id: orderId,
      amount: {
        amount: asMoney(paymentAmount),
        currencyCode: "INR",
      },
      paymentMethodName: razorpayPaymentId ? `${gatewayName} ${razorpayPaymentId}` : gatewayName,
      processedAt: new Date().toISOString(),
    }, "2026-01");

    const payload = manualPaymentData.orderCreateManualPayment;
    if (payload?.userErrors?.length) {
      throw new Error(payload.userErrors[0].message);
    }

    return payload?.order || null;
  } catch (error) {
    console.error("GraphQL partial payment record failed, trying REST transaction:", error.message);
  }

  const numericOrderId = getNumericShopifyId(orderId);
  if (!numericOrderId) return null;

  const { data } = await shopifyAdminRestFetch(
    `orders/${numericOrderId}/transactions.json`,
    {},
    {
      method: "POST",
      body: {
        transaction: {
          kind: "sale",
          status: "success",
          amount: asMoney(paymentAmount),
          currency: "INR",
          gateway: gatewayName,
          authorization: razorpayPaymentId || undefined,
          source_name: "external",
          message: `Partial COD prepaid amount captured via ${gatewayName}`,
        },
      },
    }
  );

  return data?.transaction || null;
}

async function createPartialCodOrder({
  cart,
  customer,
  shippingAddress,
  billingAddress,
  selectedStore = null,
  deliveryType = "",
  razorpayOrderId,
  razorpayPaymentId,
  appliedCoupon,
  nectorPoints,
  paymentMethod,
  orderSource = "android",
  gatewayName = "Razorpay",
}) {
  const rawCartItems = Array.isArray(cart?.items) ? cart.items : [];
  const INSURANCE_VID = "47709366026458";
  const isInsuranceItem = (vid) => String(vid || "").includes(INSURANCE_VID);
  let dbLeadByVariant = {};
  let dbPriceByVariant = {};
  let dbVars = [];
  if (rawCartItems.length > 0) {
    try {
      const vids = rawCartItems.map((i) => normalizeVariantId(i.variantId)).filter(Boolean);
      const numVids = vids.map((g) => getNumericShopifyId(g)).filter(Boolean);
      dbVars = await prisma.variant.findMany({
        where: { OR: [{ id: { in: vids } }, { id: { in: numVids } }] },
        include: { product: { select: { productMetafields: true } } },
      });
      for (const v of dbVars) {
        const lt = v?.product?.productMetafields?.lead_time;
        if (lt != null && String(lt).trim() !== "") dbLeadByVariant[v.id] = lt;
        if (Number(v?.price) > 0) dbPriceByVariant[v.id] = Number(v.price);
      }
    } catch (e) {}
  }

  let itemsWithStores = rawCartItems;
  try {
    itemsWithStores = await attachFulfilmentStores(rawCartItems, {
      shippingAddress,
      selectedStore,
      deliveryType,
      dbVariants: dbVars,
    });
  } catch (storeErr) {
    console.warn("[Partial COD] Failed to resolve fulfilment stores:", storeErr?.message || storeErr);
  }

  const lineItems = itemsWithStores.map((rawItem) => {
    const normVid = normalizeVariantId(rawItem.variantId);
    const numVid = getNumericShopifyId(rawItem.variantId);
    const item = {
      ...rawItem,
      leadTime:
        dbLeadByVariant[normVid] ??
        dbLeadByVariant[numVid] ??
        rawItem.leadTime,
    };
    const numericVariantId = numVid;
    const isFree = item.isFreeGift === true ||
      item.properties?._is_free_gift === 'true' ||
      item.properties?.is_free_gift === 'true' ||
      String(item.title || '').toLowerCase().includes('free gold coin') ||
      String(item.variantTitle || '').toLowerCase().includes('free gift');

    const dbExpectedPrice = dbPriceByVariant[normVid] ?? dbPriceByVariant[numVid] ?? 0;
    let price = isFree ? 0 : Number(item.price || 0);
    if (!isFree && dbExpectedPrice > 0 && (price <= 0 || price < dbExpectedPrice)) {
      price = dbExpectedPrice;
    }
    const lineItem = {
      quantity: Number(item.quantity || 1),
      price: asMoney(price),
      properties: buildRestLineItemProperties(item, orderSource),
    };

    if (numericVariantId) {
      lineItem.variant_id = Number(numericVariantId);
    } else {
      lineItem.title = item.title || (isFree ? "Free Gold Coin" : "Custom item");
    }

    return lineItem;
  });

  const subtotalBeforeDiscount = lineItems.reduce(
    (acc, item) => acc + (Number(item.price || 0) * Number(item.quantity || 1)),
    0
  );
  const couponCodeToVerify = typeof appliedCoupon === "object" ? appliedCoupon?.code : appliedCoupon;
  let couponDiscountAmount = 0;
  let verifiedCouponCode = "";
  if (couponCodeToVerify) {
    try {
      const eligibleItems = rawCartItems.filter((i) => !isInsuranceItem(i.variantId));
      const couponCheck = await validateCouponCode(couponCodeToVerify, eligibleItems);
      if (couponCheck?.valid) {
        verifiedCouponCode = couponCodeToVerify;
        const eligibleSubtotal = lineItems
          .filter((li) => String(li.variant_id || "") !== INSURANCE_VID)
          .reduce((acc, li) => acc + (Number(li.price || 0) * Number(li.quantity || 1)), 0);
        couponDiscountAmount =
          couponCheck.valueType === "PERCENTAGE"
            ? (eligibleSubtotal * Number(couponCheck.value || 0)) / 100
            : Number(couponCheck.value || 0);
      }
    } catch (_couponErr) {}
  }

  let nectorValue = 0;
  const customerUserId = customer?.id || customer?.customerId || null;
  if (nectorPoints?.coin_value && customerUserId) {
    try {
      const nectorCheck = await validateNectorPoints(
        customerUserId,
        nectorPoints.coin_value,
        nectorPoints.fiat_value,
        subtotalBeforeDiscount
      );
      if (nectorCheck?.valid) {
        nectorValue = Number(nectorCheck.fiatValue || 0);
      }
    } catch (_nectorErr) {}
  }
  const discountCodes = [
    couponDiscountAmount > 0
      ? {
          code: verifiedCouponCode || "Coupon Discount",
          amount: asMoney(couponDiscountAmount),
          type: "fixed_amount",
        }
      : null,
    nectorValue > 0
      ? {
          code: nectorPoints?.id || "Nector Discount",
          amount: asMoney(Math.min(nectorValue, subtotalBeforeDiscount)),
          type: "fixed_amount",
        }
      : null,
  ].filter(Boolean);
  const appTag = orderSource === "ios" ? "iOS App" : "Android App";
  const tags = [gatewayName, "Partial COD", appTag];
  if (gatewayName === "PhonePe") tags.push("UPI");
  if (nectorPoints?.coin_value) tags.push("nector_redeem");

  const { data } = await shopifyAdminRestFetch(
    "orders.json",
    {},
    {
      method: "POST",
      body: {
        order: {
          email: customer?.email || "",
          phone: normalizePhone(customer?.phone || ""),
          send_receipt: false,
          send_fulfillment_receipt: false,
          inventory_behaviour: "decrement_obeying_policy",
          financial_status: "partially_paid",
          currency: "INR",
          tags: tags.join(", "),
          note: buildOrderNote({ shippingAddress, billingAddress, paymentMethod, gatewayName }),
          note_attributes: buildRestNoteAttributes({
            shippingAddress,
            billingAddress,
            razorpayOrderId,
            razorpayPaymentId,
            nectorPoints,
            paymentMethod,
            orderSource,
            gatewayName,
          }),
          line_items: lineItems,
          shipping_address: buildRestMailingAddress(shippingAddress),
          billing_address: buildRestMailingAddress(billingAddress || shippingAddress),
          shipping_lines: [
            {
              title: "Shipping Rate - FREE",
              code: "FREE",
              price: "0.00",
            },
          ],
          discount_codes: discountCodes,
          transactions: [
            {
              kind: "sale",
              status: "success",
              amount: asMoney(paymentMethod.prepaidAmount),
              currency: "INR",
              gateway: gatewayName,
              authorization: razorpayPaymentId || razorpayOrderId,
            },
          ],
        },
      },
    }
  );

  return data?.order || null;
}

/**
 * Validates the cart (DB prices, gift tiers, coupon, Nector points) and creates the
 * Shopify draft order. Shared by the Razorpay and PhonePe flows; `gatewayTag` only
 * changes the draft-order tags. Returns { error: { status, body } } on a 4xx.
 */
async function prepareDraftOrder(request, body, { gatewayTag = "Razorpay" } = {}) {
  const userId = normalizeUserId(body?.userId);
  const sessionId = body?.sessionId || null;
  const customer = body?.customer;
  const shippingAddress = body?.shippingAddress;
  const billingAddress = body?.billingAddress;
  const appliedCoupon = body?.appliedCoupon;
  const nectorPoints = body?.nectorPoints;

  // Extract customer identity
  const customerEmail = customer?.email || shippingAddress?.email || billingAddress?.email || null;
  const customerPhone = customer?.phone || shippingAddress?.phone || shippingAddress?.mobile || billingAddress?.phone || billingAddress?.mobile || null;
  const customerId = customer?.id || customer?.customerId || userId;

  // SECURITY: Require customer login / contact to create order and avoid orphaned "No customer" draft orders
  if (!customerId && !customerEmail && !customerPhone) {
    return { error: { status: 401, body: { error: "Customer login is required to proceed with checkout" } } };
  }

  if (!userId && !sessionId) {
    return { error: { status: 400, body: { error: "UserId or SessionId is required" } } };
  }

  const cart = await prisma.cart.findFirst({ where: buildCartLookup({ userId, sessionId }), orderBy: { updatedAt: 'desc' } });

  if (!cart?.items?.length) {
    return { error: { status: 400, body: { error: "Your cart is empty" } } };
  }

  // SECURITY: Validate line item prices against database variants to prevent ₹0 or ₹1 price tampering
  const INSURANCE_VID = "47709366026458";
  const isInsuranceItem = (vid) => String(vid || "").includes(INSURANCE_VID);

  const freeGiftOffer = await getFreeGiftOfferSettings();
  const isOfferActiveForApp = freeGiftOffer && freeGiftOffer.enabled !== false && freeGiftOffer.enabledInApp !== false;
  const isGiftTierVariant = (vid) => {
    if (!isOfferActiveForApp) return false;
    const clean = String(vid || "").replace(/.*ProductVariant\//i, "").trim().toLowerCase();
    return (freeGiftOffer?.tiers || []).some(t => {
      if (t.enabled === false || t.enabledInApp === false) return false;
      const tv = String(t.giftVariantId || "").replace(/.*ProductVariant\//i, "").trim().toLowerCase();
      return tv && tv === clean;
    });
  };

  const variantGids = cart.items
    .map(i => normalizeVariantId(i.variantId))
    .filter(Boolean);
  const numericVariantIds = variantGids.map(gid => getNumericShopifyId(gid)).filter(Boolean);

  const dbVariants = await prisma.variant.findMany({
    where: {
      OR: [
        { id: { in: variantGids } },
        { id: { in: numericVariantIds } },
        { sku: { in: cart.items.map(i => i.sku).filter(Boolean) } }
      ]
    },
    include: {
      product: {
        include: {
          collections: true
        }
      }
    }
  });

  // Recalculate true subtotal with validated prices and enrich product metadata from DB
  let validatedItems = cart.items.map(item => {
    let price = Number(item.price || 0);
    const originalValue = Number(item.originalPrice || item.comparePrice || item.giftWorthValue || 0);

    const isFree = isOfferActiveForApp && (
      isGiftTierVariant(item.variantId) ||
      ((item.isFreeGift === true ||
        item.properties?._is_free_gift === 'true' ||
        item.properties?.is_free_gift === 'true' ||
        String(item.title || '').toLowerCase().includes('free gold coin') ||
        String(item.variantTitle || '').toLowerCase().includes('free gift')) &&
        isGiftTierVariant(item.variantId))
    );

    const dbVariant = dbVariants.find(v =>
      v.id === normalizeVariantId(item.variantId) ||
      v.id === getNumericShopifyId(item.variantId) ||
      (item.sku && v.sku === item.sku)
    );

    if (isFree) {
      price = 0;
    } else if (dbVariant && Number(dbVariant.price) > 0) {
      const expectedPrice = Number(dbVariant.price);
      // Enforce authentic DB price if client item price was tampered with or is <= 0
      if (price <= 0 || price < expectedPrice) {
        price = expectedPrice;
      }
    } else if (price <= 0 && !isInsuranceItem(item.variantId)) {
      price = Math.max(price, originalValue > 0 ? originalValue : 1);
    }

    const dbProduct = dbVariant?.product;
    const rawShopifyId = dbProduct?.shopifyId || item.shopifyId || item.productId;
    const normalizedProductGid = rawShopifyId
      ? (String(rawShopifyId).includes("gid://shopify/Product/")
          ? String(rawShopifyId).trim()
          : (/^\d+$/.test(String(rawShopifyId).trim())
              ? `gid://shopify/Product/${String(rawShopifyId).trim()}`
              : undefined))
      : undefined;

    const collectionHandles = [
      ...(dbProduct?.collectionHandles || []),
      ...(dbProduct?.collections?.map(c => c.handle) || []),
      ...(item.collectionHandles || []),
      ...(item.collections?.map(c => c.handle) || [])
    ].filter(Boolean);

    const collectionIds = [
      ...(dbProduct?.collections?.map(c => c.id) || []),
      ...(item.collectionIds || []),
      ...(item.collections?.map(c => c.id) || [])
    ].filter(Boolean);

    return {
      ...item,
      price,
      isFreeGift: isFree,
      inStock: item.inStock !== undefined ? item.inStock : dbVariant?.inStock,
      leadTime: dbProduct?.productMetafields?.lead_time ?? item.leadTime ?? null,
      originalPrice: originalValue > 0 ? originalValue : (dbVariant?.price || 1601),
      productId: normalizedProductGid || item.productId,
      shopifyId: normalizedProductGid || item.shopifyId,
      handle: dbProduct?.handle || item.handle,
      title: item.title || dbProduct?.title,
      productTitle: dbProduct?.title || item.productTitle || item.title,
      type: dbProduct?.type || item.type || item.category,
      category: dbProduct?.type || item.category || item.type,
      tags: [...(dbProduct?.tags || []), ...(item.tags || [])],
      collectionHandles: [...new Set(collectionHandles)],
      collectionIds: [...new Set(collectionIds)],
    };
  });

  // Stamp `_Store Code` and `_Store Name` on in-stock (RTS) line items to match website orders
  // and trigger store inventory reservations when Shopify completes the order.
  try {
    validatedItems = await attachFulfilmentStores(validatedItems, {
      shippingAddress,
      selectedStore: body?.selectedStore || null,
      deliveryType: body?.deliveryType || "",
      dbVariants,
    });
  } catch (storeErr) {
    console.warn("[Checkout] Failed to resolve fulfilment stores:", storeErr?.message || storeErr);
  }

  const subtotalBeforeDiscount = validatedItems
    .filter(item => !item.isFreeGift)
    .reduce((acc, item) => acc + (Number(item.price || 0) * Number(item.quantity || 1)), 0);

  // SECURITY: Re-verify Nector Points with the provider
  let nectorValue = 0;
  if (nectorPoints?.coin_value) {
    const nectorCheck = await validateNectorPoints(userId, nectorPoints.coin_value, nectorPoints.fiat_value, subtotalBeforeDiscount);
    if (!nectorCheck.valid) {
      return { error: { status: 400, body: { error: nectorCheck.error } } };
    }
    nectorValue = Number(nectorCheck.fiatValue || 0);
  }

  // SECURITY: Re-verify Coupon Code with Shopify
  let couponValue = 0;
  let verifiedCouponType = "FIXED_AMOUNT";
  let verifiedCouponCode = appliedCoupon?.code;

  if (appliedCoupon?.code) {
    // Exclude insurance items so insurance never fails product coupon collection requirements
    const itemsForCouponValidation = validatedItems.filter(item => !isInsuranceItem(item.variantId));
    const couponCheck = await validateCouponCode(appliedCoupon.code, itemsForCouponValidation);
    if (!couponCheck.valid) {
      return { error: { status: 400, body: { error: couponCheck.error } } };
    }
    couponValue = Number(couponCheck.value || 0);
    verifiedCouponType = couponCheck.valueType;
  }

  const finalTotal = Math.max(0, subtotalBeforeDiscount - nectorValue);

  const resolvedOrderSource = resolveOrderSource(request, body, cart);

  const lineItems = validatedItems.map(item => {
    const isFree = item.isFreeGift === true ||
      item.properties?._is_free_gift === 'true' ||
      item.properties?.is_free_gift === 'true' ||
      isGiftTierVariant(item.variantId) ||
      String(item.title || '').toLowerCase().includes('free gold coin') ||
      String(item.variantTitle || '').toLowerCase().includes('free gift');

    const price = isFree ? 0 : Number(item.price || 0);
    const originalValue = Number(item.originalPrice || item.comparePrice || item.giftWorthValue || 1601);
    const unitPrice = isFree ? (originalValue > 0 ? originalValue : 1601) : ((price === 0 && originalValue > 0) ? originalValue : price);

    const orderStatus = resolveOrderStatus(item);
    const shippingDate = getShippingDateValue({ inStock: orderStatus === "RTS", leadTime: item.leadTime });
    const normalizedVid = normalizeVariantId(item.variantId);
    const isGoldCoin =
      String(item.variantId || "").includes("47753346973914") ||
      String(item.variantId || "").includes("47661824082138") ||
      String(item.title || "").toLowerCase().includes("free gold coin");

    const staticAttributes = [
      { key: "Order Status", value: orderStatus },
      { key: "order_source", value: String(item.order_source || item.orderSource || resolvedOrderSource || "android") },
      ...(isFree ? [{ key: "_is_free_gift", value: "true" }] : []),
      { key: "_Gold Weight", value: String(item.goldWeight || "") },
      { key: "_Gold Price", value: String(item.goldPrice || "") },
      { key: "_Gold Price Per Gram", value: String(item.goldPricePerGram || "") },
      { key: "_Making Charges", value: String(item.makingCharges || "") },
      { key: "_Diamond Charges", value: String(item.diamondCharges || "") },
      { key: "_Diamond Total Pcs", value: String(item.diamondTotalPcs || "") },
      { key: "_Diamond Total Carat", value: String(item.diamondCarat || "") },
      { key: "_GST", value: String(item.gst || "") },
      { key: "_Final Price", value: String(isFree ? 0 : (item.finalPrice || item.price || "")) },
      { key: "_Shipping Date", value: shippingDate },
      { key: "Variant Title", value: String(item.variantTitle || (isFree ? "Free Gift" : "")) },
      { key: "Color", value: String(item.color || "") },
      { key: "Karat", value: String(item.karat || "") },
      { key: "Size", value: String(item.size || "") },
      { key: "EngravingText", value: String(item.engravingText || item.engraving || "") },
      { key: "EngravingFont", value: String(item.engravingFont || "") },
      { key: "GiftText", value: String(item.giftText || "") },
    ];

    const dynamicAttributes = [];
    if (item.properties && typeof item.properties === "object") {
      for (const [k, v] of Object.entries(item.properties)) {
        if (
          k === "is_free_gift" ||
          k === "_is_free_gift" ||
          k.startsWith("_byj_preview") ||
          k.startsWith("_byj_charms_json")
        ) {
          continue;
        }
        if (
          v !== undefined &&
          v !== null &&
          String(v).trim() !== "" &&
          !staticAttributes.some((a) => a.key === k)
        ) {
          dynamicAttributes.push({ key: k, value: String(v) });
        }
      }
    }

    const customAttributes = [...staticAttributes, ...dynamicAttributes]
      .filter(attr => attr.value !== "" && attr.value !== "0" && attr.value !== "undefined" && attr.value !== "null");

    // Link real Shopify variantId so Shopify Admin renders the product image, SKU, and inventory.
    // Only fall back to custom title for Gold Coin / items without a valid Shopify variantId.
    const lineItem = {
      quantity: Number(item.quantity || 1),
      originalUnitPrice: String(unitPrice),
      requiresShipping: true,
      taxable: true,
      customAttributes
    };

    if (!isGoldCoin && normalizedVid) {
      lineItem.variantId = normalizedVid;
    } else {
      lineItem.title = item.title
        ? (item.variantTitle && item.variantTitle !== "Default Title" ? `${item.title} - ${item.variantTitle}` : item.title)
        : (item.variantTitle || (isFree ? "Free Gift" : "Custom Jewelry"));
    }

    if (isFree) {
      lineItem.appliedDiscount = {
        title: item.title || "Free Gift",
        value: 100,
        valueType: "PERCENTAGE"
      };
    }

    return lineItem;
  });

  let totalDiscountAmount = 0;
  let discountTitleParts = [];

  if (nectorValue > 0) {
    totalDiscountAmount += nectorValue;
    discountTitleParts.push("Nector Points");
  }

  if (couponValue > 0) {
    const eligibleSubtotal = validatedItems
      .filter(i => !isInsuranceItem(i.variantId))
      .reduce((sum, i) => sum + (Number(i.price || 0) * Number(i.quantity || 1)), 0);

    let couponAmount = verifiedCouponType === "PERCENTAGE" 
        ? (eligibleSubtotal * couponValue) / 100 
        : couponValue;
    totalDiscountAmount += couponAmount;
    discountTitleParts.push(verifiedCouponCode || "Coupon");
  }

  let finalDiscount = undefined;
  if (totalDiscountAmount > 0) {
    finalDiscount = {
      title: discountTitleParts.join(" + "),
      value: totalDiscountAmount,
      valueType: "FIXED_AMOUNT"
    };
  }

  const appTag = resolvedOrderSource === "ios" ? "iOS App" : "Android App";
  const customAttributes = [
    { key: "order_source", value: resolvedOrderSource }
  ];
  const tags = gatewayTag === "PhonePe" ? ["PhonePe", "UPI", appTag] : [gatewayTag, appTag];
  const requestedPaymentMethod = body?.paymentMethod?.type === "partial_cod" ? "partial_cod" : "razorpay";
  if (requestedPaymentMethod === "partial_cod") {
    tags.push("Partial COD");
  }
  if (nectorPoints?.coin_value) {
    customAttributes.push({ key: "NECTOR_USED_AMOUNT", value: String(nectorPoints.coin_value) });
    customAttributes.push({ key: "nector_points_used", value: String(nectorPoints.coin_value) });
    tags.push("nector_redeem");
  }

  const draftOrderInput = {
    lineItems: lineItems,
    appliedDiscount: finalDiscount,
    useCustomerDefaultAddress: false,
    taxExempt: true,
    shippingLine: { title: "Shipping Rate - FREE", price: 0 },
    shippingAddress: buildMailingAddress(shippingAddress, customerPhone),
    billingAddress: buildMailingAddress(billingAddress || shippingAddress, customerPhone),
    customAttributes: customAttributes.length > 0 ? customAttributes : undefined,
    tags: tags
  };

  // Ensure customer details are attached so draft order never shows "No customer"
  const numericCustomerId = String(customerId || "").match(/\d+/)?.[0];
  if (numericCustomerId) {
    draftOrderInput.customerId = `gid://shopify/Customer/${numericCustomerId}`;
  }
  if (customerEmail) {
    draftOrderInput.email = String(customerEmail).trim();
  }
  if (customerPhone) {
    draftOrderInput.phone = normalizePhone(customerPhone);
  }

  const shopifyDraftData = await shopifyAdminFetch(`
    mutation draftOrderCreate($input: DraftOrderInput!) {
      draftOrderCreate(input: $input) {
        draftOrder {
          id
          totalPrice
        }
        userErrors {
          field
          message
        }
      }
    }
  `, { input: draftOrderInput });

  const draftOrder = shopifyDraftData.draftOrderCreate.draftOrder;
  const userErrors = shopifyDraftData.draftOrderCreate.userErrors;

  if (userErrors?.length) {
    return { error: { status: 400, body: { error: userErrors[0].message } } };
  }

  const paymentMethod = buildPaymentMethod(body, draftOrder.totalPrice);
  if (requestedPaymentMethod === "partial_cod" && paymentMethod.type !== "partial_cod") {
    return { error: { status: 400, body: { error: "Partial COD is available only below ₹50,000 with COD up to ₹30,000" } } };
  }

  return {
    draftOrder,
    paymentMethod,
    requestedPaymentMethod,
    customerPhone,
    userId,
    sessionId,
    cart,
    validatedItems,
  };
}

/**
 * After a verified payment: completes the Shopify draft order (or, for Partial COD,
 * creates a partially-paid order and records the advance), redeems Nector points,
 * saves the order rows and empties the cart. Shared by Razorpay and PhonePe;
 * `razorpayOrderId` / `razorpayPaymentId` carry the PhonePe merchant order id /
 * transaction id for PhonePe (as on the website). Returns { status, body }.
 */
async function finalizePaidOrder({
  request,
  body,
  userId,
  sessionId,
  draftId,
  paymentMethod,
  nectorPoints,
  razorpayOrderId,
  razorpayPaymentId,
  razorpaySignature = null,
  gatewayName = "Razorpay",
  cartSnapshot = null,
}) {
  const reply_ = (status, payload) => ({ status, body: payload });

  // Idempotency guard: if this payment or gateway order already created a Shopify order, reuse it.
  const existingOrderLookup = [
    ...(razorpayPaymentId ? [{ razorpayPaymentId }] : []),
    ...(razorpayOrderId ? [{ razorpayOrderId }] : []),
  ];
  if (existingOrderLookup.length > 0) {
    const existingPaymentRow = await prisma.shopifyOrderPayment.findFirst({
      where: { OR: existingOrderLookup },
    });
    if (existingPaymentRow?.shopifyOrderId) {
      return reply_(200, {
        success: true,
        shopifyOrderId: existingPaymentRow.shopifyOrderId,
        shopifyOrderName: existingPaymentRow.shopifyOrderName,
      });
    }
  }

  const cartLookup = buildCartLookup({ userId, sessionId });
  const dbCart = await prisma.cart.findFirst({ where: cartLookup, orderBy: { updatedAt: 'desc' } });
  let cart =
    dbCart && Array.isArray(dbCart.items) && dbCart.items.length > 0
      ? dbCart
      : cartSnapshot && Array.isArray(cartSnapshot.items) && cartSnapshot.items.length > 0
        ? cartSnapshot
        : dbCart;

  const resolvedOrderSource = resolveOrderSource(request, body, cart);

  if (paymentMethod.type === "partial_cod") {
    if (!cart || !Array.isArray(cart.items) || cart.items.length === 0) {
      try {
        const draftData = await shopifyAdminFetch(`
          query getDraftOrder($id: ID!) {
            draftOrder(id: $id) {
              lineItems(first: 50) {
                nodes {
                  title
                  quantity
                  originalUnitPriceSet { shopMoney { amount } }
                  variant { id }
                  customAttributes { key value }
                }
              }
            }
          }
        `, { id: draftId });
        const nodes = draftData?.draftOrder?.lineItems?.nodes || [];
        if (nodes.length > 0) {
          cart = {
            items: nodes.map((n) => ({
              title: n.title,
              quantity: n.quantity,
              price: Number(n.originalUnitPriceSet?.shopMoney?.amount || 0),
              variantId: n.variant?.id,
              properties: (n.customAttributes || []).reduce((acc, a) => {
                acc[a.key] = a.value;
                return acc;
              }, {}),
            })),
            userId,
            sessionId,
          };
        }
      } catch (reconstructErr) {
        console.warn("Could not reconstruct cart from draft order for Partial COD:", reconstructErr.message);
      }
    }

    const partialOrder = await createPartialCodOrder({
      cart,
      customer: body?.customer,
      shippingAddress: body?.shippingAddress,
      billingAddress: body?.billingAddress || body?.shippingAddress,
      selectedStore: body?.selectedStore || null,
      deliveryType: body?.deliveryType || "",
      razorpayOrderId,
      razorpayPaymentId,
      appliedCoupon: body?.appliedCoupon,
      nectorPoints,
      paymentMethod,
      orderSource: resolvedOrderSource,
      gatewayName,
    });

    if (!partialOrder?.id) {
      return reply_(500, { error: "Failed to create Partial COD order" });
    }

    try {
      await shopifyAdminFetch(`
        mutation draftOrderDelete($input: DraftOrderDeleteInput!) {
          draftOrderDelete(input: $input) {
            deletedId
            userErrors { field message }
          }
        }
      `, { input: { id: draftId } });
    } catch (deleteDraftError) {
      console.error("Unable to delete unused Partial COD draft:", deleteDraftError);
    }

    const shopifyOrderId = partialOrder.admin_graphql_api_id || `gid://shopify/Order/${partialOrder.id}`;
    if (nectorPoints?.coin_value) {
      const cartTotalAmount = cart?.items?.reduce((acc, item) =>
        acc + (Number(item.price || 0) * Number(item.quantity || 1)), 0) || 0;

      await callNectorPerform({
        userId,
        orderId: shopifyOrderId,
        amount: Math.max(cartTotalAmount, 1)
      });
    }

    const orderRecord = {
      shopifyOrderId,
      shopifyOrderName: partialOrder.name,
      razorpayOrderId,
      razorpayPaymentId,
      userId: userId || null,
      sessionId: sessionId || null,
      totalAmount: Number(partialOrder.total_price || paymentMethod.grandTotal || 0),
      customer: body?.customer,
      shippingAddress: body?.shippingAddress,
      billingAddress: body?.billingAddress,
      paymentMethod,
      partialCodPaymentRecorded: true,
      status: "PARTIAL_COD",
      createdAt: new Date(),
    };

    await prisma.order.create({ data: orderRecord });
    await prisma.shopifyOrderPayment.create({
      data: {
        ...orderRecord,
        razorpaySignature,
        updatedAt: new Date()
      }
    });

    await clearCartAfterOrder({ cartLookup, userId });

    return reply_(200, {
      success: true,
      shopifyOrderId,
      shopifyOrderName: partialOrder.name,
    });
  }

  const appTag = resolvedOrderSource === "ios" ? "iOS App" : "Android App";
  const tags = gatewayName === "PhonePe" ? ["PhonePe", "UPI", appTag] : [gatewayName, appTag];
  if (paymentMethod.type === "partial_cod") {
    tags.push("Partial COD");
  }
  if (nectorPoints?.coin_value) {
    tags.push("nector_redeem");
  }

  const verifyCustomerEmail = body?.customer?.email || body?.shippingAddress?.email || body?.billingAddress?.email || null;
  const verifyCustomerPhone = body?.customer?.phone || body?.shippingAddress?.phone || body?.shippingAddress?.mobile || body?.billingAddress?.phone || body?.billingAddress?.mobile || null;

  const draftUpdateRes = await shopifyAdminFetch(`
    mutation draftOrderUpdate($id: ID!, $input: DraftOrderInput!) {
      draftOrderUpdate(id: $id, input: $input) {
        draftOrder { id }
        userErrors { field message }
      }
    }
  `, {
    id: draftId,
    input: {
      useCustomerDefaultAddress: false,
      shippingLine: { title: "Shipping Rate - FREE", price: 0 },
      shippingAddress: buildMailingAddress(body?.shippingAddress, verifyCustomerPhone),
      billingAddress: buildMailingAddress(body?.billingAddress || body?.shippingAddress, verifyCustomerPhone),
      ...(verifyCustomerEmail ? { email: String(verifyCustomerEmail).trim() } : {}),
      ...(verifyCustomerPhone ? { phone: normalizePhone(verifyCustomerPhone) } : {}),
      note: buildOrderNote({
        shippingAddress: body?.shippingAddress,
        billingAddress: body?.billingAddress,
        paymentMethod,
        gatewayName,
      }),
      tags: tags,
      customAttributes: buildOrderCustomAttributes({
        shippingAddress: body?.shippingAddress,
        billingAddress: body?.billingAddress,
        razorpayOrderId,
        razorpayPaymentId,
        nectorPoints,
        paymentMethod,
        orderSource: resolvedOrderSource,
        gatewayName,
      })
    }
  });

  if (draftUpdateRes?.draftOrderUpdate?.userErrors?.length) {
    console.warn("DraftOrderUpdate UserErrors:", draftUpdateRes.draftOrderUpdate.userErrors);
  }

  console.log("Completing draft order:", draftId);
  const shopifyData = await shopifyAdminFetch(`
    mutation draftOrderComplete($id: ID!, $paymentPending: Boolean) {
      draftOrderComplete(id: $id, paymentPending: $paymentPending) {
        draftOrder {
          id
          order {
            id
            name
            totalPriceSet {
              shopMoney {
                amount
              }
            }
          }
        }
        userErrors {
          field
          message
        }
      }
    }
  `, { id: draftId, paymentPending: paymentMethod.type === "partial_cod" });

  const payload = shopifyData.draftOrderComplete;
  
  if (payload?.userErrors?.some(e => e.message.toLowerCase().includes("already completed") || e.message.toLowerCase().includes("not open"))) {
    console.log("Draft order already completed or not open:", draftId);
    await clearCartAfterOrder({ cartLookup, userId });
    let completedOrderId = payload?.draftOrder?.order?.id || null;
    let completedOrderName = payload?.draftOrder?.order?.name || null;
    if (!completedOrderId) {
      try {
        const completedDraft = await shopifyAdminFetch(`
          query getCompletedDraftOrder($id: ID!) {
            draftOrder(id: $id) {
              order { id name }
            }
          }
        `, { id: draftId });
        completedOrderId = completedDraft?.draftOrder?.order?.id || null;
        completedOrderName = completedDraft?.draftOrder?.order?.name || null;
      } catch (_e) {
        // best-effort lookup
      }
    }
    return reply_(200, {
      success: true,
      shopifyOrderId: completedOrderId,
      shopifyOrderName: completedOrderName,
      message: "Order already completed"
    });
  }

  if (payload?.userErrors?.length) {
    console.error("DraftOrderComplete UserErrors:", payload.userErrors);
    return reply_(400, { error: payload.userErrors[0].message });
  }

  const order = payload.draftOrder.order;
  console.log("Order completed successfully:", order.name);

  let partialCodPaymentRecorded = false;
  if (paymentMethod.type === "partial_cod") {
    try {
      const recordedPaymentOrder = await recordPartialCodPayment({
        orderId: order.id,
        amount: paymentMethod.prepaidAmount,
        razorpayPaymentId,
        gatewayName,
      });

      partialCodPaymentRecorded = Boolean(recordedPaymentOrder);
      console.log("Partial COD payment record result:", recordedPaymentOrder);
    } catch (paymentRecordError) {
      console.error("Partial COD payment could not be recorded in Shopify:", paymentRecordError);
    }
  }

  if (nectorPoints?.coin_value) {
    const cartTotalAmount = cart?.items?.reduce((acc, item) => 
      acc + (Number(item.price || 0) * Number(item.quantity || 1)), 0) || 0;

    await callNectorPerform({
      userId,
      orderId: order.id,
      amount: Math.max(cartTotalAmount, 1)
    });
  }

  const orderRecord = {
    shopifyOrderId: order.id,
    shopifyOrderName: order.name,
    razorpayOrderId,
    razorpayPaymentId,
    userId: userId || null,
    sessionId: sessionId || null,
    totalAmount: Number(order.totalPriceSet.shopMoney.amount),
    customer: body?.customer,
    shippingAddress: body?.shippingAddress,
    billingAddress: body?.billingAddress,
    paymentMethod,
    partialCodPaymentRecorded,
    status: paymentMethod.type === "partial_cod" ? "PARTIAL_COD" : "PAID",
    createdAt: new Date(),
  };

  await prisma.order.create({ data: orderRecord });
  await prisma.shopifyOrderPayment.create({
    data: {
      ...orderRecord,
      razorpaySignature,
      updatedAt: new Date()
    }
  });

  await clearCartAfterOrder({ cartLookup, userId });

  return reply_(200, {
    success: true,
    shopifyOrderId: order.id,
    shopifyOrderName: order.name,
  });
}

/* ===================== PhonePe & Razorpay Atomic Reconciliation ===================== */

// Pending payment sessions live in the key/value `settings` table (only ever read by
// exact key or prefix), so no schema change is needed:
//   PhonePe:  key = `phonepe_order:<merchantOrderId>`
//   Razorpay: key = `razorpay_order:<razorpayOrderId>`
const PHONEPE_KEY_PREFIX = "phonepe_order:";
const RAZORPAY_KEY_PREFIX = "razorpay_order:";
// Website rule: UPI full payment only up to ₹1,00,000 (the Partial COD advance is exempt).
const PHONEPE_UPI_MAX_AMOUNT = 100000;
// A PROCESSING claim older than this is treated as stale.
const PHONEPE_STALE_PROCESSING_MS = 3 * 60 * 1000;
// Unpaid sessions older than this are expired by the sweep (never ones whose payment was confirmed).
const PENDING_EXPIRY_MS = 60 * 60 * 1000;

// When the gateway confirms a payment but the Shopify draft could not be completed (Shopify
// error, server restart, network…), the record goes to "RETRY" and is retried with back-off
// instead of being left as a draft. After FINALIZE_MAX_ATTEMPTS it becomes "ERROR" for manual review.
const FINALIZE_MAX_ATTEMPTS = 25;

function finalizeRetryDelayMs(attempts) {
  return Math.min(30 * 60 * 1000, 30 * 1000 * 2 ** Math.max(0, attempts - 1));
}

function buildRetryRecord(record, error) {
  const attempts = Number(record?.finalizeAttempts || 0) + 1;
  const giveUp = attempts >= FINALIZE_MAX_ATTEMPTS;
  const message = String(error?.message || error || "Unknown error").slice(0, 500);
  return {
    ...record,
    status: giveUp ? "ERROR" : "RETRY",
    paymentConfirmed: true,
    finalizeAttempts: attempts,
    lastError: message,
    ...(giveUp ? { error: message } : {}),
    nextRetryAt: new Date(Date.now() + finalizeRetryDelayMs(attempts)).toISOString(),
  };
}

function isRetryDue(record) {
  return !record?.nextRetryAt || Date.now() >= new Date(record.nextRetryAt).getTime();
}

function phonePeReturnUrl(request, body, merchantOrderId) {
  let base = process.env.PHONEPE_APP_RETURN_BASE_URL || "";
  if (!base) {
    const candidate = String(body?.returnBaseUrl || "").trim();
    if (/^https?:\/\/[^\s/?#]+/i.test(candidate)) base = candidate;
  }
  if (!base) {
    const proto = String(request.headers["x-forwarded-proto"] || request.protocol || "https").split(",")[0].trim();
    const host = request.headers["x-forwarded-host"] || request.headers.host;
    base = `${proto}://${host}`;
  }
  return `${base.replace(/\/+$/, "")}/api/checkout/phonepe/return?merchantOrderId=${encodeURIComponent(merchantOrderId)}`;
}

async function savePhonePeRecord(key, value) {
  await prisma.setting.update({
    where: { key },
    data: { value: { ...value, updatedAt: new Date().toISOString() } },
  });
}

function phonePeRecordResponse(record) {
  if (record.status === "COMPLETED") {
    return {
      status: 200,
      body: {
        success: true,
        state: "COMPLETED",
        merchantOrderId: record.merchantOrderId,
        transactionId: record.result?.transactionId || null,
        shopifyOrderId: record.result?.shopifyOrderId || null,
        shopifyOrderName: record.result?.shopifyOrderName || null,
      },
    };
  }
  if (record.status === "FAILED") {
    return {
      status: 200,
      body: { success: false, state: "FAILED", message: "Payment failed or was cancelled" },
    };
  }
  if (record.status === "ERROR") {
    return {
      status: 200,
      body: {
        success: false,
        state: "ERROR",
        merchantOrderId: record.merchantOrderId,
        message:
          "We received your payment but could not confirm the order automatically. Our team will contact you shortly.",
      },
    };
  }
  return {
    status: 200,
    body: { success: false, state: "PENDING", processing: record.status === "PROCESSING" || record.status === "RETRY" },
  };
}

function razorpayRecordResponse(record) {
  if (record?.status === "COMPLETED") {
    return {
      status: 200,
      body: {
        success: true,
        state: "COMPLETED",
        razorpayOrderId: record.razorpayOrderId,
        paymentId: record.result?.paymentId || null,
        shopifyOrderId: record.result?.shopifyOrderId || null,
        shopifyOrderName: record.result?.shopifyOrderName || null,
      },
    };
  }
  if (record?.status === "FAILED") {
    return {
      status: 200,
      body: { success: false, state: "FAILED", message: record.failureMessage || "Payment failed or was cancelled" },
    };
  }
  return {
    status: 200,
    body: { success: false, state: "PENDING", processing: record?.status === "PROCESSING" || record?.status === "RETRY" },
  };
}

// Wait for another request/worker that is already finalizing this payment.
async function waitForPhonePeFinalization(key, timeoutMs = 12000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const row = await prisma.setting.findUnique({ where: { key } });
    if (row?.value?.status && row.value.status !== "PROCESSING") return row.value;
  }
  const row = await prisma.setting.findUnique({ where: { key } });
  return row?.value || null;
}

/**
 * Atomically checks PhonePe order status and converts the Shopify Draft Order into
 * a Shopify Order if state === "COMPLETED". Safe to call concurrently from client
 * polling, return URL redirect, webhook, and server background watcher.
 */
async function reconcilePhonePeOrder(merchantOrderId, request = null) {
  const key = PHONEPE_KEY_PREFIX + merchantOrderId;
  const row = await prisma.setting.findUnique({ where: { key } });
  if (!row?.value) {
    return { status: 404, body: { error: "Payment not found" } };
  }
  let record = row.value;

  if (record.status === "PROCESSING") {
    const age = Date.now() - new Date(record.processingAt || 0).getTime();
    if (age > PHONEPE_STALE_PROCESSING_MS) {
      // Recover if the order actually succeeded before timing out; otherwise reset to PENDING so a retry can complete it.
      const existing = await prisma.shopifyOrderPayment.findFirst({ where: { razorpayOrderId: merchantOrderId } });
      if (existing?.shopifyOrderId) {
        record = {
          ...record,
          status: "COMPLETED",
          result: {
            transactionId: existing.razorpayPaymentId || merchantOrderId,
            shopifyOrderId: existing.shopifyOrderId,
            shopifyOrderName: existing.shopifyOrderName,
          },
        };
        await savePhonePeRecord(key, record);
        return phonePeRecordResponse(record);
      }
      record = { ...record, status: "PENDING" };
      await savePhonePeRecord(key, record);
    } else {
      record = (await waitForPhonePeFinalization(key)) || record;
    }
  }

  if (record.status === "EXPIRED") {
    record = { ...record, status: "PENDING" };
    await savePhonePeRecord(key, record);
  }

  // Paid but the Shopify order could not be created yet: wait for the back-off window.
  if (record.status === "RETRY" && !isRetryDue(record)) {
    return phonePeRecordResponse(record);
  }

  if (record.status !== "PENDING" && record.status !== "RETRY") {
    return phonePeRecordResponse(record);
  }
  const claimableStatus = record.status;

  const phonePeStatus = await getPhonePeOrderStatus(merchantOrderId);
  const state = phonePeStatus?.state;

  if (state === "FAILED") {
    const failureMessage =
      phonePeStatus?.paymentDetails?.[0]?.detailedErrorCode ||
      phonePeStatus?.errorCode ||
      "Payment failed or was cancelled";
    await prisma.setting.updateMany({
      where: { key, value: { path: ["status"], equals: claimableStatus } },
      data: {
        value: { ...record, status: "FAILED", failureMessage, phonepeState: state, updatedAt: new Date().toISOString() },
      },
    });
    return { status: 200, body: { success: false, state: "FAILED", message: "Payment failed or was cancelled" } };
  }

  if (state !== "COMPLETED") {
    return { status: 200, body: { success: false, state: state || "PENDING" } };
  }

  // COMPLETED: claim atomically so concurrent polls/webhooks/watchers can never create two orders.
  const claimed = {
    ...record,
    status: "PROCESSING",
    processingAt: new Date().toISOString(),
    phonepeState: state,
  };
  const claim = await prisma.setting.updateMany({
    where: { key, value: { path: ["status"], equals: claimableStatus } },
    data: { value: claimed },
  });
  if (claim.count === 0) {
    const latest = (await waitForPhonePeFinalization(key)) || record;
    return phonePeRecordResponse(latest);
  }
  record = claimed;

  // retry=true: the payment is confirmed, so keep retrying the Shopify order (with back-off)
  // instead of leaving it as a draft. retry=false: terminal (e.g. amount mismatch).
  const markError = async (error, retry = true) => {
    record = retry
      ? buildRetryRecord(record, error)
      : { ...record, status: "ERROR", paymentConfirmed: true, error: String(error?.message || error) };
    await savePhonePeRecord(key, record);
    console.error(`[PhonePe Reconcile] ${merchantOrderId} (${record.status}, attempt ${record.finalizeAttempts || 1}):`, error);
    return phonePeRecordResponse(record);
  };

  const paymentDetails = Array.isArray(phonePeStatus.paymentDetails) ? phonePeStatus.paymentDetails : [];
  const paidAttempt = paymentDetails.find((d) => d?.state === "COMPLETED") || paymentDetails[0] || {};
  const transactionId = paidAttempt.transactionId || phonePeStatus.orderId || merchantOrderId;
  const paidPaise = Number(phonePeStatus.amount ?? paidAttempt.amount ?? 0);

  // Same payment already turned into an order → reuse it.
  let liveDraft;
  try {
    const existingPayment = await prisma.shopifyOrderPayment.findFirst({
      where: { OR: [{ razorpayPaymentId: transactionId }, { razorpayOrderId: merchantOrderId }] },
    });
    if (existingPayment) {
      record = {
        ...record,
        status: "COMPLETED",
        result: {
          transactionId,
          shopifyOrderId: existingPayment.shopifyOrderId,
          shopifyOrderName: existingPayment.shopifyOrderName,
        },
      };
      await savePhonePeRecord(key, record);
      return phonePeRecordResponse(record);
    }

    liveDraft = (await shopifyAdminFetch(`
      query getDraftOrder($id: ID!) {
        draftOrder(id: $id) {
          id
          status
          totalPrice
          order { id name }
        }
      }
    `, { id: record.draftId }))?.draftOrder;
  } catch (lookupError) {
    // Never leave the claim stuck in PROCESSING on a transient DB/Shopify error.
    return markError(lookupError, true);
  }

  if (!liveDraft) return markError("Draft order not found", true);
  if (liveDraft.status === "COMPLETED" && liveDraft.order?.id) {
    record = {
      ...record,
      status: "COMPLETED",
      result: {
        transactionId,
        shopifyOrderId: liveDraft.order.id,
        shopifyOrderName: liveDraft.order.name,
      },
    };
    await savePhonePeRecord(key, record);
    return phonePeRecordResponse(record);
  }
  if (liveDraft.status !== "OPEN") return markError(`Draft order is ${liveDraft.status}`, false);

  const expectedPaise = toSubunits(
    buildPaymentMethod({ paymentMethod: { type: record.paymentMethod?.type } }, liveDraft.totalPrice).prepaidAmount
  );
  if (paidPaise < expectedPaise) {
    return markError(`Amount mismatch: paid ${paidPaise} paise, expected ${expectedPaise} paise`, false);
  }

  let result;
  try {
    result = await finalizePaidOrder({
      request,
      body: record.body || {},
      userId: record.userId,
      sessionId: record.sessionId,
      draftId: record.draftId,
      paymentMethod: record.paymentMethod,
      nectorPoints: record.body?.nectorPoints || null,
      razorpayOrderId: merchantOrderId,
      razorpayPaymentId: transactionId,
      gatewayName: "PhonePe",
      cartSnapshot: record.cartSnapshot || null,
    });
  } catch (finalizeError) {
    return markError(finalizeError?.message || finalizeError, true);
  }

  if (result.status !== 200 || !result.body?.success) {
    // Money is already taken: Shopify userErrors are often transient, so retry with back-off.
    return markError(result.body?.error || `Finalize failed (${result.status})`, true);
  }

  record = {
    ...record,
    status: "COMPLETED",
    result: {
      transactionId,
      shopifyOrderId: result.body.shopifyOrderId || null,
      shopifyOrderName: result.body.shopifyOrderName || null,
    },
  };
  await savePhonePeRecord(key, record);
  return phonePeRecordResponse(record);
}

/**
 * Atomically verifies a Razorpay order/payment against the Razorpay API and completes
 * the Shopify Draft Order. Safe to call concurrently from `/verify-payment`,
 * `/razorpay/check-order`, `/razorpay/webhook`, and the server background watcher.
 */
async function reconcileRazorpayOrder(
  razorpayOrderId,
  {
    razorpayPaymentId = "",
    razorpaySignature = "",
    draftId: fallbackDraftId = null,
    userId: fallbackUserId = null,
    sessionId: fallbackSessionId = null,
    body: fallbackBody = null,
    request = null,
    requireSignature = false,
  } = {}
) {
  const key = RAZORPAY_KEY_PREFIX + razorpayOrderId;
  const keyId = process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || "";
  const secret = process.env.RAZORPAY_KEY_SECRET || "";

  if (!keyId || !secret) {
    return { status: 500, body: { error: "Razorpay credentials not configured" } };
  }

  if (requireSignature) {
    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      return { status: 400, body: { error: "Payment details are incomplete" } };
    }
    if (!verifyRazorpaySignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature, secret })) {
      console.error("Razorpay signature verification failed");
      return { status: 400, body: { error: "Invalid payment signature" } };
    }
  }

  const row = await prisma.setting.findUnique({ where: { key } });
  let record = row?.value || null;

  if (record?.status === "PROCESSING") {
    const age = Date.now() - new Date(record.processingAt || 0).getTime();
    if (age > PHONEPE_STALE_PROCESSING_MS) {
      record = { ...record, status: "PENDING" };
      await savePhonePeRecord(key, record);
    } else {
      record = (await waitForPhonePeFinalization(key)) || record;
    }
  }

  if (record?.status === "COMPLETED" && record.result?.shopifyOrderId) {
    return razorpayRecordResponse(record);
  }

  // Paid but the Shopify order could not be created yet: wait for the back-off window
  // (a customer-initiated /verify-payment with a signature always tries immediately).
  if (record?.status === "RETRY" && !requireSignature && !isRetryDue(record)) {
    return razorpayRecordResponse(record);
  }

  // Check if this order or payment was already finalized in shopify_order_payments.
  const existingByOrder = await prisma.shopifyOrderPayment.findFirst({
    where: { razorpayOrderId },
  });
  if (existingByOrder?.shopifyOrderId) {
    if (record && record.status !== "COMPLETED") {
      record = {
        ...record,
        status: "COMPLETED",
        result: {
          paymentId: existingByOrder.razorpayPaymentId,
          shopifyOrderId: existingByOrder.shopifyOrderId,
          shopifyOrderName: existingByOrder.shopifyOrderName,
        },
      };
      await savePhonePeRecord(key, record);
    }
    return {
      status: 200,
      body: {
        success: true,
        state: "COMPLETED",
        razorpayOrderId,
        paymentId: existingByOrder.razorpayPaymentId,
        shopifyOrderId: existingByOrder.shopifyOrderId,
        shopifyOrderName: existingByOrder.shopifyOrderName,
      },
    };
  }

  if (razorpayPaymentId) {
    const existingByPayment = await prisma.shopifyOrderPayment.findFirst({
      where: { razorpayPaymentId },
    });
    if (existingByPayment) {
      if (existingByPayment.razorpayOrderId && existingByPayment.razorpayOrderId !== razorpayOrderId) {
        console.warn("Cross-order payment replay blocked:", { razorpayPaymentId, razorpayOrderId });
        return { status: 400, body: { error: "Payment has already been processed for another order" } };
      }
      return {
        status: 200,
        body: {
          success: true,
          state: "COMPLETED",
          razorpayOrderId,
          paymentId: existingByPayment.razorpayPaymentId,
          shopifyOrderId: existingByPayment.shopifyOrderId,
          shopifyOrderName: existingByPayment.shopifyOrderName,
        },
      };
    }
  }

  const basicAuth = `Basic ${Buffer.from(`${keyId}:${secret}`).toString("base64")}`;
  let rzpPayment = null;

  if (razorpayPaymentId) {
    const rzpRes = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(razorpayPaymentId)}`, {
      headers: { Authorization: basicAuth },
    });
    if (!rzpRes.ok) {
      console.error("Failed to verify payment with Razorpay API:", razorpayPaymentId, rzpRes.status);
      return { status: 400, body: { error: "Unable to verify payment with gateway" } };
    }
    rzpPayment = await rzpRes.json();
  } else {
    // Background / order-id check: fetch payments for this Razorpay order directly from Razorpay.
    const rzpOrderPaymentsRes = await fetch(
      `https://api.razorpay.com/v1/orders/${encodeURIComponent(razorpayOrderId)}/payments`,
      { headers: { Authorization: basicAuth } }
    );
    if (!rzpOrderPaymentsRes.ok) {
      return { status: 200, body: { success: false, state: "PENDING" } };
    }
    const rzpOrderPaymentsData = await rzpOrderPaymentsRes.json().catch(() => ({}));
    const items = Array.isArray(rzpOrderPaymentsData?.items) ? rzpOrderPaymentsData.items : [];
    rzpPayment =
      items.find((p) => p?.order_id === razorpayOrderId && p?.status === "captured") ||
      items.find((p) => p?.order_id === razorpayOrderId && p?.status === "authorized") ||
      null;

    if (!rzpPayment) {
      return { status: 200, body: { success: false, state: "PENDING" } };
    }
    razorpayPaymentId = String(rzpPayment.id || "").trim();
  }

  if (rzpPayment.status !== "captured" && rzpPayment.status !== "authorized") {
    if (requireSignature) {
      return { status: 400, body: { error: `Payment is not successful (status: ${rzpPayment.status})` } };
    }
    return { status: 200, body: { success: false, state: "PENDING" } };
  }

  if (rzpPayment.order_id !== razorpayOrderId) {
    console.error("Razorpay order ID mismatch:", { received: rzpPayment.order_id, expected: razorpayOrderId });
    return { status: 400, body: { error: "Payment order mismatch" } };
  }

  // If payment is authorized (not yet captured), attempt best-effort capture so it never auto-refunds.
  if (rzpPayment.status === "authorized" && rzpPayment.id && rzpPayment.amount) {
    try {
      const capRes = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(rzpPayment.id)}/capture`, {
        method: "POST",
        headers: {
          Authorization: basicAuth,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          amount: Number(rzpPayment.amount),
          currency: rzpPayment.currency || "INR",
        }),
      });
      if (capRes.ok) {
        const captured = await capRes.json().catch(() => null);
        if (captured?.status === "captured") {
          rzpPayment = captured;
        }
      }
    } catch (_capErr) {
      // Auto-capture may already be running on Razorpay's side
    }
  }

  // Claim atomic PENDING -> PROCESSING lock if a setting record exists.
  if (record) {
    if (record.status === "EXPIRED") {
      record = { ...record, status: "PENDING" };
      await savePhonePeRecord(key, record);
    }
    if (record.status === "PROCESSING") {
      // Another worker still holds a fresh claim: don't run in parallel.
      return razorpayRecordResponse(record);
    }
    const claimed = {
      ...record,
      status: "PROCESSING",
      processingAt: new Date().toISOString(),
    };
    // Compare-and-set on the status we just read (PENDING, RETRY or a manual retry of ERROR).
    const claim = await prisma.setting.updateMany({
      where: { key, value: { path: ["status"], equals: record.status } },
      data: { value: claimed },
    });
    if (claim.count === 0) {
      // Someone else (webhook / poll / watcher) owns the claim: never finalize in parallel.
      const latest = (await waitForPhonePeFinalization(key)) || record;
      return razorpayRecordResponse(latest);
    }
    record = claimed;
  }

  // The payment is verified at this point, so a failure must schedule a retry
  // (never fall back to plain PENDING, which the sweep would expire after an hour).
  const releaseLock = async (error = "Finalize failed") => {
    if (record) {
      record = buildRetryRecord(record, error);
      await savePhonePeRecord(key, record).catch(() => {});
      console.error(`[Razorpay Reconcile] ${razorpayOrderId} (${record.status}, attempt ${record.finalizeAttempts}):`, error?.message || error);
    }
  };

  const draftId = record?.draftId || fallbackDraftId;
  const userId = record?.userId || normalizeUserId(fallbackUserId);
  const sessionId = record?.sessionId || fallbackSessionId || null;
  const mergedBody = {
    ...(record?.body || {}),
    ...(fallbackBody || {}),
    customer: fallbackBody?.customer || record?.body?.customer || null,
    shippingAddress: fallbackBody?.shippingAddress || record?.body?.shippingAddress || null,
    billingAddress: fallbackBody?.billingAddress || record?.body?.billingAddress || null,
    appliedCoupon: fallbackBody?.appliedCoupon || record?.body?.appliedCoupon || null,
    nectorPoints: fallbackBody?.nectorPoints || record?.body?.nectorPoints || null,
    paymentMethod: fallbackBody?.paymentMethod || record?.paymentMethod || { type: "razorpay" },
  };

  if (!draftId) {
    await releaseLock("Draft order reference is missing");
    return { status: 400, body: { error: "Draft order reference is missing" } };
  }

  let liveDraftData;
  try {
    liveDraftData = await shopifyAdminFetch(`
      query getDraftOrder($id: ID!) {
        draftOrder(id: $id) {
          id
          status
          totalPrice
          order { id name }
        }
      }
    `, { id: draftId });
  } catch (lookupError) {
    await releaseLock(lookupError);
    throw lookupError;
  }

  const liveDraft = liveDraftData?.draftOrder;
  if (!liveDraft) {
    await releaseLock("Draft order not found");
    return { status: 404, body: { error: "Draft order not found" } };
  }

  if (liveDraft.status === "COMPLETED" && liveDraft.order?.id) {
    if (record) {
      record = {
        ...record,
        status: "COMPLETED",
        result: {
          paymentId: razorpayPaymentId,
          shopifyOrderId: liveDraft.order.id,
          shopifyOrderName: liveDraft.order.name,
        },
      };
      await savePhonePeRecord(key, record);
    }
    return {
      status: 200,
      body: {
        success: true,
        state: "COMPLETED",
        razorpayOrderId,
        paymentId: razorpayPaymentId,
        shopifyOrderId: liveDraft.order.id,
        shopifyOrderName: liveDraft.order.name,
      },
    };
  }

  if (liveDraft.status !== "OPEN") {
    await releaseLock(`Draft order is ${liveDraft.status}`);
    return { status: 400, body: { error: "Draft order is already completed or closed" } };
  }

  const verifiedPaymentMethod = buildPaymentMethod(mergedBody, liveDraft.totalPrice);
  const expectedAmountInSubunits = toSubunits(verifiedPaymentMethod.prepaidAmount);

  if (Number(rzpPayment.amount) < expectedAmountInSubunits) {
    console.error("PAYMENT AMOUNT TAMPERING DETECTED:", {
      paidAmountPaise: rzpPayment.amount,
      expectedAmountPaise: expectedAmountInSubunits,
      razorpayPaymentId,
      draftId,
    });
    await releaseLock(`Amount mismatch: paid ${rzpPayment.amount} paise, expected ${expectedAmountInSubunits} paise`);
    return {
      status: 400,
      body: {
        error: "Payment amount does not match order total",
        expected: expectedAmountInSubunits / 100,
        paid: rzpPayment.amount / 100,
      },
    };
  }

  let result;
  try {
    result = await finalizePaidOrder({
      request,
      body: mergedBody,
      userId,
      sessionId,
      draftId,
      paymentMethod: verifiedPaymentMethod,
      nectorPoints: mergedBody?.nectorPoints || null,
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature: razorpaySignature || null,
      gatewayName: "Razorpay",
      cartSnapshot: record?.cartSnapshot || null,
    });
  } catch (err) {
    await releaseLock(err);
    throw err;
  }

  if (result.status === 200 && result.body?.success) {
    if (record) {
      record = {
        ...record,
        status: "COMPLETED",
        result: {
          paymentId: razorpayPaymentId,
          shopifyOrderId: result.body.shopifyOrderId || null,
          shopifyOrderName: result.body.shopifyOrderName || null,
        },
      };
      await savePhonePeRecord(key, record).catch(() => {});
    }
    return {
      status: 200,
      body: {
        ...result.body,
        state: "COMPLETED",
        razorpayOrderId,
        paymentId: razorpayPaymentId,
      },
    };
  }

  await releaseLock(result.body?.error || `Finalize failed (${result.status})`);
  return result;
}

// Active per-order background watchers so orders finalize within seconds of payment
// completion even if the customer closes the app or does not wait for the success screen.
const activeBackgroundWatchers = new Set();
let pendingSweepIntervalStarted = false;

function scheduleOrderBackgroundReconciliation(type, orderId) {
  if (!orderId) return;
  const watcherKey = `${type}:${orderId}`;
  if (activeBackgroundWatchers.has(watcherKey)) return;
  activeBackgroundWatchers.add(watcherKey);

  const startedAt = Date.now();
  const maxDurationMs = 15 * 60 * 1000; // 15 minutes

  const step = async () => {
    try {
      const elapsed = Date.now() - startedAt;
      if (elapsed > maxDurationMs) {
        activeBackgroundWatchers.delete(watcherKey);
        return;
      }

      const res =
        type === "phonepe"
          ? await reconcilePhonePeOrder(orderId, null)
          : await reconcileRazorpayOrder(orderId, {});

      const state = res?.body?.state;
      if (res?.body?.success || state === "COMPLETED" || state === "FAILED" || state === "ERROR" || res?.status === 404) {
        activeBackgroundWatchers.delete(watcherKey);
        return;
      }
    } catch (err) {
      console.warn(`[Background Reconcile] ${watcherKey} transient error:`, err?.message || err);
    }

    const elapsed = Date.now() - startedAt;
    if (elapsed > maxDurationMs) {
      activeBackgroundWatchers.delete(watcherKey);
      return;
    }
    const nextDelayMs = elapsed < 3 * 60 * 1000 ? 4000 : 10000;
    const timer = setTimeout(step, nextDelayMs);
    timer.unref?.();
  };

  const initialTimer = setTimeout(step, 4000);
  initialTimer.unref?.();
}

function startPendingPaymentsSweep() {
  if (pendingSweepIntervalStarted) return;
  pendingSweepIntervalStarted = true;

  const sweep = async () => {
    try {
      // PENDING   → normal watch (or expire if abandoned & unpaid)
      // RETRY     → paid, Shopify order not created yet → retry when due
      // PROCESSING→ a claim left behind by a crash/restart → reconcile resets it once stale
      const statusFilter = (status) => ({ value: { path: ["status"], equals: status } });
      const openRows = await prisma.setting.findMany({
        where: {
          AND: [
            {
              OR: [
                { key: { startsWith: PHONEPE_KEY_PREFIX } },
                { key: { startsWith: RAZORPAY_KEY_PREFIX } },
              ],
            },
            { OR: [statusFilter("PENDING"), statusFilter("RETRY"), statusFilter("PROCESSING")] },
          ],
        },
        take: 1000,
      });

      const now = Date.now();
      for (const row of openRows) {
        const val = row?.value;
        if (!val) continue;
        const createdAtMs = new Date(val.createdAt || 0).getTime();
        const ageMs = createdAtMs > 0 ? now - createdAtMs : 0;

        if (val.status === "PENDING" && ageMs > PENDING_EXPIRY_MS && !val.paymentConfirmed) {
          // Expire abandoned unpaid sessions (compare-and-set so a concurrent claim is never overwritten).
          // A late payment still completes: webhooks/polls turn EXPIRED back into PENDING.
          await prisma.setting
            .updateMany({
              where: { key: row.key, ...statusFilter("PENDING") },
              data: { value: { ...val, status: "EXPIRED", updatedAt: new Date().toISOString() } },
            })
            .catch(() => {});
          continue;
        }
        if (val.status === "RETRY" && !isRetryDue(val)) continue;
        if (val.status === "PROCESSING") {
          const processingAge = now - new Date(val.processingAt || 0).getTime();
          if (processingAge <= PHONEPE_STALE_PROCESSING_MS) continue;
        }

        if (row.key.startsWith(PHONEPE_KEY_PREFIX) && val.merchantOrderId) {
          scheduleOrderBackgroundReconciliation("phonepe", val.merchantOrderId);
        } else if (row.key.startsWith(RAZORPAY_KEY_PREFIX) && val.razorpayOrderId) {
          scheduleOrderBackgroundReconciliation("razorpay", val.razorpayOrderId);
        }
      }
    } catch (err) {
      console.warn("[Pending Payments Sweep] Warning:", err?.message || err);
    }
  };

  const initial = setTimeout(sweep, 5000);
  initial.unref?.();
  const interval = setInterval(sweep, 45000);
  interval.unref?.();
}

export default async function checkoutRoutes(fastify) {
  startPendingPaymentsSweep();

  fastify.post("/create-order", async (request, reply) => {
    try {
      const body = request.body;

      const keyId = process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || "";
      const keySecret = process.env.RAZORPAY_KEY_SECRET || "";

      if (!keyId || !keySecret) {
        return reply.status(500).send({ error: "Razorpay credentials not configured" });
      }

      const prepared = await prepareDraftOrder(request, body, { gatewayTag: "Razorpay" });
      if (prepared.error) {
        return reply.status(prepared.error.status).send(prepared.error.body);
      }
      const { draftOrder, paymentMethod, userId, sessionId, cart, validatedItems } = prepared;

      const amountInSubunits = toSubunits(paymentMethod.prepaidAmount);
      const razorpayResponse = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          amount: amountInSubunits,
          currency: "INR",
          receipt: draftOrder.id,
        }),
      });

      const razorpayOrder = await razorpayResponse.json();
      if (!razorpayResponse.ok || !razorpayOrder?.id) {
        console.error("Razorpay order creation failed:", razorpayOrder);
        return reply.status(502).send({ error: razorpayOrder?.error?.description || "Failed to initialize Razorpay order" });
      }

      // Persist pending Razorpay session & start background watcher so the order completes
      // in Shopify immediately once paid, even if the customer closes the app before /verify-payment.
      await prisma.setting.upsert({
        where: { key: RAZORPAY_KEY_PREFIX + razorpayOrder.id },
        update: {
          value: {
            status: "PENDING",
            razorpayOrderId: razorpayOrder.id,
            draftId: draftOrder.id,
            userId: userId || null,
            sessionId: sessionId || null,
            amountInPaise: amountInSubunits,
            paymentMethod,
            cartSnapshot: {
              items: validatedItems || cart?.items || [],
              userId: userId || null,
              sessionId: sessionId || null,
            },
            body: {
              customer: body?.customer || null,
              shippingAddress: body?.shippingAddress || null,
              billingAddress: body?.billingAddress || null,
              deliveryType: body?.deliveryType || "",
              selectedStore: body?.selectedStore || null,
              appliedCoupon: body?.appliedCoupon || null,
              nectorPoints: body?.nectorPoints || null,
              orderSource: body?.orderSource || body?.order_source || null,
              order_source: body?.order_source || body?.orderSource || null,
            },
            createdAt: new Date().toISOString(),
          },
        },
        create: {
          key: RAZORPAY_KEY_PREFIX + razorpayOrder.id,
          value: {
            status: "PENDING",
            razorpayOrderId: razorpayOrder.id,
            draftId: draftOrder.id,
            userId: userId || null,
            sessionId: sessionId || null,
            amountInPaise: amountInSubunits,
            paymentMethod,
            cartSnapshot: {
              items: validatedItems || cart?.items || [],
              userId: userId || null,
              sessionId: sessionId || null,
            },
            body: {
              customer: body?.customer || null,
              shippingAddress: body?.shippingAddress || null,
              billingAddress: body?.billingAddress || null,
              deliveryType: body?.deliveryType || "",
              selectedStore: body?.selectedStore || null,
              appliedCoupon: body?.appliedCoupon || null,
              nectorPoints: body?.nectorPoints || null,
              orderSource: body?.orderSource || body?.order_source || null,
              order_source: body?.order_source || body?.orderSource || null,
            },
            createdAt: new Date().toISOString(),
          },
        },
      });

      scheduleOrderBackgroundReconciliation("razorpay", razorpayOrder.id);

      return reply.send({
        key: keyId,
        amount: amountInSubunits,
        currency: "INR",
        orderId: razorpayOrder.id,
        draftId: draftOrder.id,
        customer: body?.customer,
        shippingAddress: body?.shippingAddress,
        billingAddress: body?.billingAddress,
        paymentMethod,
      });
    } catch (error) {
      console.error("DRAFT ORDER FLOW ERROR:", error);
      return reply.status(500).send({ error: "Failed to initialize checkout" });
    }
  });

  fastify.post("/verify-payment", async (request, reply) => {
    try {
      const body = request.body;
      const userId = normalizeUserId(body?.userId);
      const sessionId = body?.sessionId || null;
      const razorpayOrderId = String(body?.razorpayOrderId || "").trim();
      const razorpayPaymentId = String(body?.razorpayPaymentId || "").trim();
      const razorpaySignature = String(body?.razorpaySignature || "").trim();
      const draftId = body?.draftId;

      console.log("COMPLETE ORDER REQUEST:", { userId, sessionId, razorpayOrderId, razorpayPaymentId, draftId });

      if (!userId && !sessionId) {
        return reply.status(400).send({ error: "UserId or SessionId is required" });
      }

      if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature || !draftId) {
        return reply.status(400).send({ error: "Payment details are incomplete" });
      }

      const result = await reconcileRazorpayOrder(razorpayOrderId, {
        razorpayPaymentId,
        razorpaySignature,
        draftId,
        userId,
        sessionId,
        body,
        request,
        requireSignature: true,
      });
      return reply.status(result.status).send(result.body);
    } catch (error) {
      console.error("COMPLETE ORDER ERROR:", error);
      return reply.status(500).send({
        error: "Failed to complete order",
        details: error.message
      });
    }
  });

  // POST /api/checkout/razorpay/check-order — { razorpayOrderId, userId, sessionId }.
  // Allows the app to poll or check a pending Razorpay order when returning from a UPI app
  // or before discarding a dismissed modal.
  fastify.post("/razorpay/check-order", async (request, reply) => {
    try {
      const razorpayOrderId = String(request.body?.razorpayOrderId || "").trim();
      if (!/^order_[A-Za-z0-9]+$/.test(razorpayOrderId)) {
        return reply.status(400).send({ error: "Invalid Razorpay order ID" });
      }
      const key = RAZORPAY_KEY_PREFIX + razorpayOrderId;
      const row = await prisma.setting.findUnique({ where: { key } });
      if (!row?.value) {
        return reply.status(404).send({ error: "Order not found" });
      }
      const record = row.value;
      const callerUserId = normalizeUserId(request.body?.userId);
      const callerSessionId = request.body?.sessionId || null;
      const ownsRecord =
        (record.userId && callerUserId && String(record.userId) === String(callerUserId)) ||
        (record.sessionId && callerSessionId && String(record.sessionId) === String(callerSessionId));
      if (!ownsRecord) {
        return reply.status(403).send({ error: "Not allowed" });
      }

      const result = await reconcileRazorpayOrder(razorpayOrderId, {
        userId: callerUserId,
        sessionId: callerSessionId,
        request,
      });
      return reply.status(result.status).send(result.body);
    } catch (error) {
      console.error("[Razorpay Check Order Error]:", error);
      return reply.status(502).send({ success: false, state: "PENDING", error: "Could not check payment status" });
    }
  });

  // POST /api/checkout/razorpay/webhook — Razorpay server-to-server webhook handler.
  fastify.post("/razorpay/webhook", async (request, reply) => {
    try {
      const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET || "";
      const signature = String(request.headers["x-razorpay-signature"] || "").trim();
      if (webhookSecret && signature && request.rawBody) {
        const expected = crypto.createHmac("sha256", webhookSecret).update(request.rawBody).digest("hex");
        if (expected !== signature) {
          console.warn("[Razorpay Webhook] Invalid signature");
          return reply.status(400).send({ error: "Invalid webhook signature" });
        }
      }

      const payload = request.body || {};
      const paymentEntity = payload?.payload?.payment?.entity || {};
      const orderEntity = payload?.payload?.order?.entity || {};
      const razorpayOrderId = String(paymentEntity?.order_id || orderEntity?.id || "").trim();
      const razorpayPaymentId = String(paymentEntity?.id || "").trim();

      if (razorpayOrderId && /^order_[A-Za-z0-9]+$/.test(razorpayOrderId)) {
        await reconcileRazorpayOrder(razorpayOrderId, {
          razorpayPaymentId,
          request,
        });
      }
      return reply.status(200).send({ status: "ok" });
    } catch (error) {
      console.error("[Razorpay Webhook Error]:", error);
      return reply.status(200).send({ status: "ok" });
    }
  });

  // POST /api/checkout/phonepe/order — draft order + PhonePe Standard Checkout session.
  // Full payment is UPI-only (≤ ₹1,00,000); the Partial COD advance allows UPI, cards and
  // net banking. Same body as /create-order, plus optional `returnBaseUrl`.
  fastify.post("/phonepe/order", async (request, reply) => {
    try {
      const body = request.body || {};

      if (!isPhonePeConfigured()) {
        return reply.status(503).send({ error: "UPI payment is not available right now. Please choose another payment option." });
      }

      const requestedType = body?.paymentMethod?.type === "partial_cod" ? "partial_cod" : "phonepe";
      const normalizedBody = { ...body, paymentMethod: { ...(body.paymentMethod || {}), type: requestedType } };

      const prepared = await prepareDraftOrder(request, normalizedBody, { gatewayTag: "PhonePe" });
      if (prepared.error) {
        return reply.status(prepared.error.status).send(prepared.error.body);
      }
      const { draftOrder, paymentMethod, customerPhone, userId, sessionId, cart, validatedItems } = prepared;
      const isPartialCod = paymentMethod.type === "partial_cod";

      if (!isPartialCod && Number(paymentMethod.prepaidAmount) > PHONEPE_UPI_MAX_AMOUNT) {
        try {
          await shopifyAdminFetch(`
            mutation draftOrderDelete($input: DraftOrderDeleteInput!) {
              draftOrderDelete(input: $input) { deletedId userErrors { field message } }
            }
          `, { input: { id: draftOrder.id } });
        } catch (_e) {
          // best effort: an unused draft is harmless
        }
        return reply.status(400).send({ error: "UPI payment is available for orders up to ₹1,00,000. Please choose Full payment." });
      }

      const merchantOrderId = `LCRAPP_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      const amountInPaise = toSubunits(paymentMethod.prepaidAmount);
      const isSdkMode = body?.mode === "sdk";
      const redirectUrl = phonePeReturnUrl(request, body, merchantOrderId);

      console.log(`[PhonePe App Order] ${merchantOrderId} amount=${amountInPaise} paise partialCod=${isPartialCod} mode=${isSdkMode ? "sdk" : "web"}`);

      const phonePe = isSdkMode
        ? await createPhonePeSdkOrder({
            merchantOrderId,
            amountInPaise,
            redirectUrl,
            message: isPartialCod ? "Lucira Partial COD Advance" : "Lucira Jewelry Order",
            upiOnly: !isPartialCod,
            phoneNumber: customerPhone,
          })
        : await createPhonePePayment({
            merchantOrderId,
            amountInPaise,
            redirectUrl,
            message: isPartialCod ? "Lucira Partial COD Advance" : "Lucira Jewelry Order",
            upiOnly: !isPartialCod,
            phoneNumber: customerPhone,
          });

      if (isSdkMode && (!phonePe?.orderId || !phonePe?.token || !phonePe?.merchantId)) {
        throw new Error("PhonePe did not return an SDK order token");
      }
      if (!isSdkMode && !phonePe?.redirectUrl) {
        throw new Error("PhonePe did not return a checkout URL");
      }

      await prisma.setting.create({
        data: {
          key: PHONEPE_KEY_PREFIX + merchantOrderId,
          value: {
            status: "PENDING",
            merchantOrderId,
            phonepeOrderId: phonePe.orderId || null,
            draftId: draftOrder.id,
            userId: userId || null,
            sessionId: sessionId || null,
            amountInPaise,
            paymentMethod,
            cartSnapshot: {
              items: validatedItems || cart?.items || [],
              userId: userId || null,
              sessionId: sessionId || null,
            },
            body: {
              customer: body.customer || null,
              shippingAddress: body.shippingAddress || null,
              billingAddress: body.billingAddress || null,
              deliveryType: body.deliveryType || "",
              selectedStore: body.selectedStore || null,
              appliedCoupon: body.appliedCoupon || null,
              nectorPoints: body.nectorPoints || null,
              orderSource: body.orderSource || body.order_source || null,
              order_source: body.order_source || body.orderSource || null,
            },
            createdAt: new Date().toISOString(),
          },
        },
      });

      scheduleOrderBackgroundReconciliation("phonepe", merchantOrderId);

      return reply.send({
        mode: isSdkMode ? "sdk" : "web",
        merchantOrderId,
        orderId: phonePe.orderId || null,
        token: phonePe.token || null,
        merchantId: phonePe.merchantId || null,
        environment: phonePe.environment || null,
        redirectUrl: phonePe.redirectUrl || null,
        returnUrl: redirectUrl,
        draftId: draftOrder.id,
        amount: amountInPaise,
        paymentMethod,
      });
    } catch (error) {
      console.error("[PhonePe App Order Error]:", error);
      return reply.status(error.statusCode || 500).send({ error: error.message || "Failed to start UPI payment" });
    }
  });

  // POST /api/checkout/phonepe/verify — { merchantOrderId, userId, sessionId }.
  // Safe to poll: the Shopify order is created once (atomic PENDING → PROCESSING claim).
  fastify.post("/phonepe/verify", async (request, reply) => {
    const merchantOrderId = String(request.body?.merchantOrderId || "").trim();
    if (!/^LCRAPP_[A-Za-z0-9_]+$/.test(merchantOrderId)) {
      return reply.status(400).send({ error: "Invalid payment reference" });
    }
    const key = PHONEPE_KEY_PREFIX + merchantOrderId;

    try {
      const row = await prisma.setting.findUnique({ where: { key } });
      if (!row?.value) {
        return reply.status(404).send({ error: "Payment not found" });
      }
      const record = row.value;

      // Only the shopper who started the payment can check it.
      const callerUserId = normalizeUserId(request.body?.userId);
      const callerSessionId = request.body?.sessionId || null;
      const ownsRecord =
        (record.userId && callerUserId && String(record.userId) === String(callerUserId)) ||
        (record.sessionId && callerSessionId && String(record.sessionId) === String(callerSessionId));
      if (!ownsRecord) {
        return reply.status(403).send({ error: "Not allowed" });
      }

      const res = await reconcilePhonePeOrder(merchantOrderId, request);
      return reply.status(res.status).send(res.body);
    } catch (error) {
      console.error("[PhonePe App Verify Error]:", error);
      // Unknown outcome: the app keeps polling and the record stays as it was.
      return reply.status(502).send({ success: false, state: "PENDING", error: "Could not check payment status" });
    }
  });

  // GET & POST /api/checkout/phonepe/return — PhonePe's redirectUrl.
  // Immediately triggers server-side verification & finalization on redirect so the order
  // completes in Shopify even if the app WebView closes or loses connection.
  const handlePhonePeReturn = async (request, reply) => {
    const merchantOrderId = String(
      request.query?.merchantOrderId || request.body?.merchantOrderId || ""
    ).trim();
    if (/^LCRAPP_[A-Za-z0-9_]+$/.test(merchantOrderId)) {
      reconcilePhonePeOrder(merchantOrderId, request).catch((err) => {
        console.warn("[PhonePe Return Reconcile] Error:", err?.message || err);
      });
    }
    reply.header("Content-Type", "text/html; charset=utf-8");
    return reply.send(
      '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lucira</title></head>' +
        '<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,Roboto,sans-serif;color:#270F05;background:#F8F8F8">' +
        '<p style="padding:24px;text-align:center">Payment processed. Returning to the Lucira app…</p></body></html>'
    );
  };
  fastify.get("/phonepe/return", handlePhonePeReturn);
  fastify.post("/phonepe/return", handlePhonePeReturn);

  // POST /api/checkout/phonepe/webhook — PhonePe server-to-server webhook.
  fastify.post("/phonepe/webhook", async (request, reply) => {
    try {
      const body = request.body || {};
      let merchantOrderId = String(
        body?.payload?.merchantOrderId ||
          body?.data?.merchantOrderId ||
          body?.merchantOrderId ||
          ""
      ).trim();

      if (!merchantOrderId && typeof body?.response === "string") {
        try {
          const decoded = JSON.parse(Buffer.from(body.response, "base64").toString("utf8"));
          merchantOrderId = String(
            decoded?.data?.merchantOrderId ||
              decoded?.payload?.merchantOrderId ||
              decoded?.merchantOrderId ||
              decoded?.data?.merchantTransactionId ||
              ""
          ).trim();
        } catch (_e) {
          // ignore malformed base64
        }
      }

      if (/^LCRAPP_[A-Za-z0-9_]+$/.test(merchantOrderId)) {
        await reconcilePhonePeOrder(merchantOrderId, request);
      }
      return reply.status(200).send({ success: true });
    } catch (err) {
      console.error("[PhonePe App Webhook Error]:", err);
      return reply.status(200).send({ success: false });
    }
  });
}
