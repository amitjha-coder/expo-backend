import crypto from "crypto";
import { prisma } from "../utils/prisma.js";
import { buildCartLookup, normalizeUserId } from "../utils/cartIdentity.js";
import { shopifyAdminFetch, shopifyAdminRestFetch } from "../utils/shopify.js";
import { validateCouponCode } from "../utils/couponValidator.js";
import { validateNectorPoints } from "../utils/nectorValidator.js";
import { getFreeGiftOfferSettings } from "./settings.js";
import fs from 'fs';

// TRIGGER DEPLOYMENT: Push the 20% partial COD math and Custom Line Item Variant ID omission fixes.

function toSubunits(amount) {
  const numericAmount = Number(amount || 0);
  return Math.round(numericAmount * 100);
}

function buildPaymentMethod(body = {}, draftTotal = 0) {
  const method = body?.paymentMethod || {};
  const type = method?.type === "partial_cod" ? "partial_cod" : "razorpay";
  const grandTotal = Number(draftTotal || 0);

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

function buildMailingAddress(address = null) {
  if (!address) return null;

  return {
    firstName: address.firstName || "",
    lastName: address.lastName || "",
    company: formatCompanyWithGstin(address.company, address.gstin),
    address1: address.address1 || "",
    address2: address.address2 || "",
    city: address.city || "",
    province: address.province || "",
    zip: address.zip || "",
    country: address.country || "",
    phone: normalizePhone(address.phone || ""),
  };
}

function buildRestMailingAddress(address = null) {
  if (!address) return null;

  return {
    first_name: address.firstName || "",
    last_name: address.lastName || "",
    company: formatCompanyWithGstin(address.company, address.gstin),
    address1: address.address1 || "",
    address2: address.address2 || "",
    city: address.city || "",
    province: address.province || "",
    zip: String(address.zip || ""),
    country: address.country || "",
    phone: normalizePhone(address.phone || ""),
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

function buildLineItemProperties(item = {}, orderSource = "") {
  const resolvedSource = item.order_source || item.orderSource || orderSource || "android";
  const isFree = item.isFreeGift === true ||
    item.properties?._is_free_gift === 'true' ||
    item.properties?.is_free_gift === 'true' ||
    String(item.title || '').toLowerCase().includes('free gold coin') ||
    String(item.variantTitle || '').toLowerCase().includes('free gift');

  const pairs = [
    ["order_source", resolvedSource],
    ["_is_free_gift", isFree ? "true" : undefined],
    ["is_free_gift", isFree ? "true" : undefined],
    ["EngravingText", item.engravingText || item.engraving || ""],
    ["EngravingFont", item.engravingFont || ""],
    ["GiftText", item.giftText || ""],
    ["_Shipping Date", item.shippingDate || ""],
    ["_Gold Price Per Gram", item.goldPricePerGram],
    ["_Gold Weight", item.goldWeight],
    ["_Gold Price", item.goldPrice],
    ["_Making Charges", item.makingCharges],
    ["_Diamond Charges", item.diamondCharges],
    ["_GST", item.gst],
    ["_Final Price", isFree ? 0 : (item.finalPrice || item.price)],
    ["_Diamond Total Pcs", item.diamondTotalPcs],
    ["Color", item.color || ""],
    ["Karat", item.karat || ""],
    ["Size", item.size || ""],
    ["Variant Title", item.variantTitle || ""],
  ];

  if (item.properties && typeof item.properties === "object") {
    for (const [k, v] of Object.entries(item.properties)) {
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
}) {
  const pairs = [
    ["order_source", orderSource || "android"],
    ["payment_gateway", paymentMethod?.type === "partial_cod" ? "Partial COD" : "Razorpay"],
    ["razorpay_order_id", razorpayOrderId],
    ["razorpay_payment_id", razorpayPaymentId],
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
}) {
  return buildOrderCustomAttributes({
    shippingAddress,
    billingAddress,
    razorpayOrderId,
    razorpayPaymentId,
    nectorPoints,
    paymentMethod,
    orderSource,
  }).map(({ key, value }) => ({
    name: key,
    value,
  }));
}

function buildOrderNote({ shippingAddress, billingAddress, paymentMethod }) {
  return [
    "Order created via custom Razorpay checkout.",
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
    const webhookKey = process.env.NECTOR_WEBHOOK_KEY || "1b00001c-26f4-4b62-a601-4f874e63f108";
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

async function recordPartialCodPayment({ orderId, amount, razorpayPaymentId }) {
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
      paymentMethodName: razorpayPaymentId ? `Razorpay ${razorpayPaymentId}` : "Razorpay",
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
          gateway: "Razorpay",
          authorization: razorpayPaymentId || undefined,
          source_name: "external",
          message: "Partial COD prepaid amount captured via Razorpay",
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
  razorpayOrderId,
  razorpayPaymentId,
  appliedCoupon,
  nectorPoints,
  paymentMethod,
  orderSource = "android",
}) {
  const lineItems = (cart?.items || []).map((item) => {
    const numericVariantId = getNumericShopifyId(item.variantId);
    const isFree = item.isFreeGift === true ||
      item.properties?._is_free_gift === 'true' ||
      item.properties?.is_free_gift === 'true' ||
      String(item.title || '').toLowerCase().includes('free gold coin') ||
      String(item.variantTitle || '').toLowerCase().includes('free gift');

    const price = isFree ? 0 : Number(item.price || 0);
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

  const subtotalBeforeDiscount = (cart?.items || []).reduce(
    (acc, item) => acc + (Number(item.price || 0) * Number(item.quantity || 1)),
    0
  );
  const couponDetails = typeof appliedCoupon === "object" ? appliedCoupon : { code: appliedCoupon, value: 0, valueType: "FIXED_AMOUNT" };
  let couponDiscountAmount = 0;
  if (appliedCoupon) {
    if (couponDetails.valueType === "FIXED_AMOUNT") {
      couponDiscountAmount = Number(couponDetails.value || 0);
    } else if (couponDetails.valueType === "PERCENTAGE") {
      couponDiscountAmount = (subtotalBeforeDiscount * Number(couponDetails.value || 0)) / 100;
    }
  }
  const nectorValue = Number(nectorPoints?.fiat_value || 0);
  const discountCodes = [
    couponDiscountAmount > 0
      ? {
          code: couponDetails.code || "Coupon Discount",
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
  const tags = ["Razorpay", "Partial COD", appTag];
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
          note: buildOrderNote({ shippingAddress, billingAddress, paymentMethod }),
          note_attributes: buildRestNoteAttributes({
            shippingAddress,
            billingAddress,
            razorpayOrderId,
            razorpayPaymentId,
            nectorPoints,
            paymentMethod,
            orderSource,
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
              gateway: "Razorpay",
              authorization: razorpayPaymentId || razorpayOrderId,
            },
          ],
        },
      },
    }
  );

  return data?.order || null;
}

export default async function checkoutRoutes(fastify) {
  fastify.post("/create-order", async (request, reply) => {
    try {
      const body = request.body;
      const userId = normalizeUserId(body?.userId);
      const sessionId = body?.sessionId || null;
      const customer = body?.customer;
      const shippingAddress = body?.shippingAddress;
      const billingAddress = body?.billingAddress;
      const appliedCoupon = body?.appliedCoupon;
      const nectorPoints = body?.nectorPoints;

      // Extract customer identity
      const customerEmail = customer?.email || shippingAddress?.email || null;
      const customerPhone = customer?.phone || shippingAddress?.phone || null;
      const customerId = customer?.id || customer?.customerId || userId;

      // SECURITY: Require customer login / contact to create order and avoid orphaned "No customer" draft orders
      if (!customerId && !customerEmail && !customerPhone) {
        return reply.status(401).send({ error: "Customer login is required to proceed with checkout" });
      }

      if (!userId && !sessionId) {
        return reply.status(400).send({ error: "UserId or SessionId is required" });
      }

      const keyId = process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || "";
      const keySecret = process.env.RAZORPAY_KEY_SECRET || "";

      if (!keyId || !keySecret) {
        return reply.status(500).send({ error: "Razorpay credentials not configured" });
      }

      const cart = await prisma.cart.findFirst({ where: buildCartLookup({ userId, sessionId }), orderBy: { updatedAt: 'desc' } });

      if (!cart?.items?.length) {
        return reply.status(400).send({ error: "Your cart is empty" });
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
      const validatedItems = cart.items.map(item => {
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

      const subtotalBeforeDiscount = validatedItems
        .filter(item => !item.isFreeGift)
        .reduce((acc, item) => acc + (Number(item.price || 0) * Number(item.quantity || 1)), 0);

      // SECURITY: Re-verify Nector Points with the provider
      let nectorValue = 0;
      if (nectorPoints?.coin_value) {
        const nectorCheck = await validateNectorPoints(userId, nectorPoints.coin_value, nectorPoints.fiat_value, subtotalBeforeDiscount);
        if (!nectorCheck.valid) {
          return reply.status(400).send({ error: nectorCheck.error });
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
          return reply.status(400).send({ error: couponCheck.error });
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

        const customAttributes = [
          { key: "order_source", value: String(item.order_source || item.orderSource || resolvedOrderSource || "android") },
          { key: "_Shopify Variant ID", value: normalizeVariantId(item.variantId) },
          { key: "_is_free_gift", value: isFree ? "true" : "false" },
          { key: "is_free_gift", value: isFree ? "true" : "false" },
          { key: "_Gold Weight", value: String(item.goldWeight || "") },
          { key: "_Gold Price", value: String(item.goldPrice || "") },
          { key: "_Gold Price Per Gram", value: String(item.goldPricePerGram || "") },
          { key: "_Making Charges", value: String(item.makingCharges || "") },
          { key: "_Diamond Charges", value: String(item.diamondCharges || "") },
          { key: "_Diamond Total Pcs", value: String(item.diamondTotalPcs || "") },
          { key: "_GST", value: String(item.gst || "") },
          { key: "_Final Price", value: String(isFree ? 0 : (item.finalPrice || item.price || "")) },
          { key: "_Shipping Date", value: String(item.shippingDate || "") },
          { key: "Variant Title", value: String(item.variantTitle || (isFree ? "Free Gift" : "")) },
          { key: "Color", value: String(item.color || "") },
          { key: "Karat", value: String(item.karat || "") },
          { key: "Size", value: String(item.size || "") },
          { key: "EngravingText", value: String(item.engravingText || item.engraving || "") },
          { key: "EngravingFont", value: String(item.engravingFont || "") },
          { key: "GiftText", value: String(item.giftText || "") },
        ].filter(attr => attr.value !== "" && attr.value !== "0" && attr.value !== "undefined");

        const lineItem = {
          title: item.title ? (item.variantTitle && item.variantTitle !== "Default Title" ? `${item.title} - ${item.variantTitle}` : item.title) : (item.variantTitle || (isFree ? "Free Gift" : "Custom Jewelry")),
          quantity: Number(item.quantity || 1),
          originalUnitPrice: String(unitPrice),
          requiresShipping: true,
          taxable: true,
          customAttributes
        };

        if (isFree) {
          lineItem.appliedDiscount = {
            title: item.title || "Free Gift",
            value: 100,
            valueType: "PERCENTAGE"
          };
          if (item.variantId) {
            lineItem.variantId = normalizeVariantId(item.variantId);
          }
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
      const tags = ["Razorpay", appTag];
      const requestedPaymentMethod = body?.paymentMethod?.type === "partial_cod" ? "partial_cod" : "razorpay";
      if (requestedPaymentMethod === "partial_cod") {
        tags.push("Partial COD");
      }
      if (nectorPoints?.coin_value) {
        customAttributes.push({ key: "NECTOR_USED_AMOUNT", value: String(nectorPoints.coin_value) });
        customAttributes.push({ key: "nector_points_used", value: String(nectorPoints.coin_value) });
        tags.push("nector_redeem");
      }

      fs.appendFileSync('checkout_debug.log', JSON.stringify({
        subtotalBeforeDiscount,
        couponValue,
        nectorValue,
        verifiedCouponType,
        finalDiscount
      }) + '\n');

      const draftOrderInput = {
        lineItems: lineItems,
        appliedDiscount: finalDiscount,
        useCustomerDefaultAddress: false,
        taxExempt: true,
        shippingLine: { title: "Shipping Rate - FREE", price: 0 },
        shippingAddress: buildMailingAddress(shippingAddress),
        billingAddress: buildMailingAddress(billingAddress || shippingAddress),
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

      fs.appendFileSync('checkout_debug.log', JSON.stringify({
        draftOrderInput,
        shopifyDraftData
      }) + '\n');

      const draftOrder = shopifyDraftData.draftOrderCreate.draftOrder;
      const userErrors = shopifyDraftData.draftOrderCreate.userErrors;

      if (userErrors?.length) {
        return reply.status(400).send({ error: userErrors[0].message });
      }

      const paymentMethod = buildPaymentMethod(body, draftOrder.totalPrice);
      if (requestedPaymentMethod === "partial_cod" && paymentMethod.type !== "partial_cod") {
        return reply.status(400).send({ error: "Partial COD is available only below ₹50,000 with COD up to ₹30,000" });
      }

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
      const nectorPoints = body?.nectorPoints;
      const paymentMethod = body?.paymentMethod?.type === "partial_cod"
        ? body.paymentMethod
        : { type: "razorpay" };

      console.log("COMPLETE ORDER REQUEST:", { userId, sessionId, razorpayOrderId, razorpayPaymentId, draftId });

      if (!userId && !sessionId) {
        return reply.status(400).send({ error: "UserId or SessionId is required" });
      }

      if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature || !draftId) {
        return reply.status(400).send({ error: "Payment details are incomplete" });
      }

      const secret = process.env.RAZORPAY_KEY_SECRET || "";
      if (!verifyRazorpaySignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature, secret })) {
        console.error("Razorpay signature verification failed");
        return reply.status(400).send({ error: "Invalid payment signature" });
      }

      // SECURITY: 1. Prevent Replay Attacks (duplicate submission of the same payment ID)
      const existingPayment = await prisma.shopifyOrderPayment.findFirst({
        where: { razorpayPaymentId }
      });
      if (existingPayment) {
        console.warn("Payment replay attempt blocked for payment ID:", razorpayPaymentId);
        return reply.status(400).send({ error: "Payment has already been processed and verified" });
      }

      // SECURITY: 2. Query Razorpay API directly to verify actual amount captured and payment status
      const keyId = process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || "";
      const rzpRes = await fetch(`https://api.razorpay.com/v1/payments/${razorpayPaymentId}`, {
        headers: {
          Authorization: `Basic ${Buffer.from(`${keyId}:${secret}`).toString("base64")}`,
        },
      });

      if (!rzpRes.ok) {
        console.error("Failed to verify payment with Razorpay API:", razorpayPaymentId, rzpRes.status);
        return reply.status(400).send({ error: "Unable to verify payment with gateway" });
      }

      const rzpPayment = await rzpRes.json();
      if (rzpPayment.status !== "captured" && rzpPayment.status !== "authorized") {
        console.error("Payment status not successful:", rzpPayment.status);
        return reply.status(400).send({ error: `Payment is not successful (status: ${rzpPayment.status})` });
      }

      if (rzpPayment.order_id !== razorpayOrderId) {
        console.error("Razorpay order ID mismatch:", { received: rzpPayment.order_id, expected: razorpayOrderId });
        return reply.status(400).send({ error: "Payment order mismatch" });
      }

      // SECURITY: 3. Fetch Shopify Draft Order to verify OPEN status and amount match
      const liveDraftData = await shopifyAdminFetch(`
        query getDraftOrder($id: ID!) {
          draftOrder(id: $id) {
            id
            status
            totalPrice
          }
        }
      `, { id: draftId });

      const liveDraft = liveDraftData?.draftOrder;
      if (!liveDraft) {
        return reply.status(404).send({ error: "Draft order not found" });
      }

      if (liveDraft.status !== "OPEN") {
        return reply.status(400).send({ error: "Draft order is already completed or closed" });
      }

      const verifiedPaymentMethod = buildPaymentMethod(body, liveDraft.totalPrice);
      const expectedAmountInSubunits = toSubunits(verifiedPaymentMethod.prepaidAmount);

      // SECURITY: 4. Prevent ₹0 / ₹1 tampering: ensure actual paid amount matches or exceeds expected total
      if (Number(rzpPayment.amount) < expectedAmountInSubunits) {
        console.error("PAYMENT AMOUNT TAMPERING DETECTED:", {
          paidAmountPaise: rzpPayment.amount,
          expectedAmountPaise: expectedAmountInSubunits,
          razorpayPaymentId,
          draftId
        });
        return reply.status(400).send({
          error: "Payment amount does not match order total",
          expected: expectedAmountInSubunits / 100,
          paid: rzpPayment.amount / 100
        });
      }

      const cartLookup = buildCartLookup({ userId, sessionId });
      const cart = await prisma.cart.findFirst({ where: cartLookup, orderBy: { updatedAt: 'desc' } });
      const resolvedOrderSource = resolveOrderSource(request, body, cart);

      if (paymentMethod.type === "partial_cod") {
        const partialOrder = await createPartialCodOrder({
          cart,
          customer: body?.customer,
          shippingAddress: body?.shippingAddress,
          billingAddress: body?.billingAddress || body?.shippingAddress,
          razorpayOrderId,
          razorpayPaymentId,
          appliedCoupon: body?.appliedCoupon,
          nectorPoints,
          paymentMethod,
          orderSource: resolvedOrderSource,
        });

        if (!partialOrder?.id) {
          return reply.status(500).send({ error: "Failed to create Partial COD order" });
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

        const targetCart = await prisma.cart.findFirst({ where: cartLookup, orderBy: { updatedAt: 'desc' } });
        if (targetCart) {
          await prisma.cart.update({ where: { id: targetCart.id }, data: { items: [], totalQuantity: 0, updatedAt: new Date() } });
        }

        return reply.send({
          success: true,
          shopifyOrderId,
          shopifyOrderName: partialOrder.name,
        });
      }

      const appTag = resolvedOrderSource === "ios" ? "iOS App" : "Android App";
      const tags = ["Razorpay", appTag];
      if (paymentMethod.type === "partial_cod") {
        tags.push("Partial COD");
      }
      if (nectorPoints?.coin_value) {
        tags.push("nector_redeem");
      }

      await shopifyAdminFetch(`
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
          shippingAddress: buildMailingAddress(body?.shippingAddress),
          billingAddress: buildMailingAddress(body?.billingAddress || body?.shippingAddress),
          note: buildOrderNote({
            shippingAddress: body?.shippingAddress,
            billingAddress: body?.billingAddress,
            paymentMethod,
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
          })
        }
      });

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
        const existingCart = await prisma.cart.findFirst({ where: cartLookup, orderBy: { updatedAt: 'desc' } });
        if (existingCart) {
          await prisma.cart.update({ where: { id: existingCart.id }, data: { items: [], totalQuantity: 0, updatedAt: new Date() } });
        }
        return reply.send({
          success: true,
          message: "Order already completed"
        });
      }

      if (payload?.userErrors?.length) {
        console.error("DraftOrderComplete UserErrors:", payload.userErrors);
        return reply.status(400).send({ error: payload.userErrors[0].message });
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

      const targetCart = await prisma.cart.findFirst({ where: cartLookup, orderBy: { updatedAt: 'desc' } });
      if (targetCart) {
        await prisma.cart.update({ where: { id: targetCart.id }, data: { items: [], totalQuantity: 0, updatedAt: new Date() } });
      }

      return reply.send({
        success: true,
        shopifyOrderId: order.id,
        shopifyOrderName: order.name,
      });
    } catch (error) {
      console.error("COMPLETE ORDER ERROR:", error);
      return reply.status(500).send({ 
        error: "Failed to complete order",
        details: error.message
      });
    }
  });
}
