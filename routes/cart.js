import { prisma } from "../utils/prisma.js";
import { normalizeUserId } from "../utils/cartIdentity.js";
import { shopifyAdminFetch, shopifyStorefrontFetch } from "../utils/shopify.js";
import { validateCouponCode } from "../utils/couponValidator.js";
import { getFreeGiftOfferSettings } from "./settings.js";
import { getShippingDateValue, parseLeadTimeDays } from "../utils/dispatch.js";
import { mirrorCartToWebsite } from "../utils/websiteCartMirror.js";

function withCartDispatch(item = {}, inStock) {
  const resolvedInStock = Boolean(inStock);
  const rawLead = item.leadTime ?? item.metafields?.lead_time ?? item.productMetafields?.lead_time;
  const leadTime = parseLeadTimeDays(rawLead);
  return {
    ...item,
    inStock: resolvedInStock,
    orderStatus: resolvedInStock ? "RTS" : "MTO",
    leadTime,
    shippingDate: getShippingDateValue({ inStock: resolvedInStock, leadTime }),
  };
}

// Helper to format the cart as a Shopify GraphQL-like object 
// because the Expo app's Redux slices expect this exact structure!
function formatCartForFrontend(cart) {
  if (!cart) {
    return {
      data: {
        cart: {
          id: null,
          totalQuantity: 0,
          lines: { edges: [] },
          cost: {
            totalAmount: { amount: "0.0", currencyCode: "INR" },
            subtotalAmount: { amount: "0.0", currencyCode: "INR" }
          }
        }
      }
    };
  }

  const items = cart.items ? [...cart.items].reverse() : [];
  const edges = items.map((item) => {
    const isFree = item.isFreeGift === true ||
      item.properties?._is_free_gift === 'true' ||
      item.properties?.is_free_gift === 'true' ||
      String(item.title || '').toLowerCase().includes('gold coin') ||
      String(item.title || '').toLowerCase().includes('free gift') ||
      String(item.title || '').toLowerCase().includes('silver bracelet') ||
      String(item.variantTitle || '').toLowerCase().includes('free gift') ||
      String(item.variantTitle || '').toLowerCase().includes('gold coin') ||
      String(item.variantTitle || '').toLowerCase().includes('silver bracelet') ||
      (Number(item.price) === 0 && !String(item.variantId || '').includes("47709366026458"));

    const itemPrice = isFree ? "0" : String(item.price || item.finalPrice || 0);

    const isItemInStock = item.inStock !== false && item.inStock !== "false";

    return {
      node: {
        id: `${item.variantId}_${isItemInStock ? 'instock' : 'mto'}`,
        quantity: item.quantity || 1,
        inStock: isItemInStock,
        orderStatus: isItemInStock ? 'RTS' : 'MTO',
        leadTime: parseLeadTimeDays(item.leadTime ?? item.metafields?.lead_time ?? item.productMetafields?.lead_time),
        shippingDate: item.shippingDate || getShippingDateValue({
          inStock: isItemInStock,
          leadTime: item.leadTime ?? item.metafields?.lead_time ?? item.productMetafields?.lead_time,
        }),
        diamondTotalPcs: item.diamondTotalPcs || 0,
        diamondCharges: item.diamondCharges || 0,
        makingCharges: item.makingCharges || 0,
        goldWeight: item.goldWeight || 0,
        goldPrice: item.goldPrice || 0,
        goldPricePerGram: item.goldPricePerGram || 0,
        finalPrice: isFree ? 0 : (item.finalPrice || item.price || 0),
        estDelivery: item.estDelivery || "",
        isFreeGift: isFree,
        properties: item.properties || {},
        customAttributes: item.customAttributes || (item.properties ? Object.entries(item.properties).map(([k, v]) => ({ key: k, value: String(v) })) : []),
        merchandise: {
          id: item.variantId,
          sku: item.sku || "",
          title: item.variantTitle || item.title || "Product",
          inStock: isItemInStock,
          price: { amount: itemPrice, currencyCode: "INR" },
          compareAtPrice: { amount: String(item.compareAtPrice || item.comparePrice || item.price || 0), currencyCode: "INR" },
          comparePrice: { amount: String(item.comparePrice || item.compareAtPrice || item.price || 0), currencyCode: "INR" },
          image: { url: item.image?.url || item.image || "https://placehold.co/100x100" },
          selectedOptions: [
            { name: "Color", value: item.color || "" },
            { name: "Size", value: item.size ? String(item.size) : "" }
          ],
          product: {
            id: item.productId || item.shopifyId || item.id,
            title: item.title || "Product",
            handle: item.handle || "product",
            inStock: isItemInStock,
            leadTime: parseLeadTimeDays(item.leadTime ?? item.metafields?.lead_time ?? item.productMetafields?.lead_time),
            metafields: {
              lead_time: item.leadTime ?? item.metafields?.lead_time ?? item.productMetafields?.lead_time ?? null,
            },
            availableSizes: item.availableSizes || [],
            productType: item.productType || item.type || ""
          },
          variantInStock: item.variantInStock !== undefined ? Boolean(item.variantInStock) : isItemInStock
        }
      }
    };
  });

  const totalAmountStr = String(cart.totalAmount || 0);

  return {
    data: {
      cart: {
        id: cart.id ? cart.id.toString() : (cart._id ? cart._id.toString() : null),
        totalQuantity: cart.totalQuantity || 0,
        cost: {
          totalAmount: { amount: totalAmountStr, currencyCode: "INR" },
          subtotalAmount: { amount: totalAmountStr, currencyCode: "INR" }
        },
        lines: { edges }
      }
    }
  };
}

// Single source of truth for a cart line's stock state (matches formatCartForFrontend).
function isLineInStock(value) {
  return value !== false && value !== "false";
}

function stripCartItemHeavyFields(item = {}) {
  const { variantOptions, variants, images, media, ...rest } = item;
  return rest;
}

function buildCartQuery(userId, sessionId, context = 'storefront') {
  const conditions = [];
  if (userId) {
    const rawId = String(userId).trim();
    conditions.push({ userId: rawId, context });

    if (rawId.startsWith("gid://shopify/Customer/")) {
      const numericStr = rawId.replace("gid://shopify/Customer/", "");
      conditions.push({ userId: numericStr, context });
    } else {
      conditions.push({ userId: `gid://shopify/Customer/${rawId}`, context });
    }
  }
  if (sessionId) {
    conditions.push({ sessionId, context });
  }
  return conditions.length === 1 ? conditions[0] : { OR: conditions };
}

// /get re-prices the cart it read and writes it back. If a /remove or /update landed in
// between, an unconditional write would resurrect the removed item, so only write when the
// row is still the version we read (compare-and-set on updatedAt).
async function persistRepricedCart(cart) {
  if (!cart?.id) return;
  const readVersion = cart.updatedAt instanceof Date ? cart.updatedAt : cart.updatedAt ? new Date(cart.updatedAt) : null;
  if (!readVersion || Number.isNaN(readVersion.getTime())) return;
  await prisma.cart.updateMany({
    where: { id: cart.id, updatedAt: readVersion },
    data: { items: cart.items, totalAmount: cart.totalAmount, totalQuantity: cart.totalQuantity, updatedAt: new Date() },
  });
}

function syncInsuranceQuantity(cart) {
  if (!cart || !cart.items) return;
  const INSURANCE_VID = "47709366026458";
  const normalizeVid = (id) => String(id || '').replace(/.*ProductVariant\//i, '').trim();

  const physicalQty = cart.items.reduce((sum, item) => {
    const isFree = item.isFreeGift === true || item.properties?._is_free_gift === 'true' || item.properties?.is_free_gift === 'true';
    if (normalizeVid(item.variantId) === INSURANCE_VID || isFree) return sum;
    return sum + (Number(item.quantity) || 1);
  }, 0);

  if (physicalQty === 0) {
    cart.items = cart.items.filter(i => normalizeVid(i.variantId) !== INSURANCE_VID);
  } else {
    const insItem = cart.items.find(i => normalizeVid(i.variantId) === INSURANCE_VID);
    if (insItem) {
      insItem.quantity = physicalQty;
    }
  }
}

function isFreeGiftItemCheck(item) {
  if (!item) return false;
  if (item.isFreeGift === true) return true;
  if (item.properties?._is_free_gift === 'true' || item.properties?.is_free_gift === 'true') return true;
  if (Array.isArray(item.customAttributes) && item.customAttributes.some(a => (a.key === '_is_free_gift' || a.key === 'is_free_gift') && String(a.value).toLowerCase() === 'true')) return true;

  const title = String(item.title || item.variantTitle || '').toLowerCase();
  if (title.includes('gold coin') || title.includes('free gift') || title.includes('silver bracelet') || title.startsWith('free ')) {
    return true;
  }
  const cleanVid = String(item.variantId || '').replace(/.*ProductVariant\//i, '').trim();
  if (cleanVid !== '47709366026458' && Number(item.price ?? item.finalPrice ?? -1) === 0) {
    return true;
  }
  return false;
}

function calculateDiamondSpend(items = []) {
  const STONE_KEYWORDS = /(diamond|solitaire|gemstone)/i;
  const INSURANCE_VID = "47709366026458";
  const normalizeVid = (id) => String(id || '').replace(/.*ProductVariant\//i, '').trim();

  return (items || []).reduce((sum, item) => {
    const vid = normalizeVid(item.variantId);
    if (vid === INSURANCE_VID) return sum;
    if (isFreeGiftItemCheck(item)) return sum;

    const diamondCharges = Number(item.diamondCharges || 0);
    const diamondTotalPcs = Number(item.diamondTotalPcs || 0);
    const title = String(item.title || item.productTitle || '').toLowerCase();
    const type = String(item.type || item.productType || item.category || '').toLowerCase();
    const handle = String(item.handle || '').toLowerCase();

    const isDiamond = diamondCharges > 0 ||
      diamondTotalPcs > 0 ||
      STONE_KEYWORDS.test(title) ||
      STONE_KEYWORDS.test(type) ||
      STONE_KEYWORDS.test(handle);

    if (isDiamond) {
      const price = Number(item.finalPrice || item.price || 0);
      const qty = Number(item.quantity || 1);
      return sum + (price * qty);
    }
    return sum;
  }, 0);
}

async function syncFreeGiftQuantity(cart, passedOffer = null) {
  if (!cart || !Array.isArray(cart.items) || cart.items.length === 0) return;

  const normalizeVid = (id) => String(id || '').replace(/.*ProductVariant\//i, '').trim().toLowerCase();

  // Find if cart currently has a free gift item
  const giftIndex = cart.items.findIndex(item => isFreeGiftItemCheck(item));

  if (giftIndex === -1) {
    return;
  }

  const offer = passedOffer || await getFreeGiftOfferSettings().catch(() => null);
  const isOfferActive = offer && offer.enabled !== false && offer.enabledInApp !== false;
  const tiers = Array.isArray(offer?.tiers) ? offer.tiers : [];

  const giftItem = cart.items[giftIndex];
  const giftVid = normalizeVid(giftItem.variantId);

  // If the entire offer is disabled for app, remove the gift
  if (!isOfferActive) {
    cart.items.splice(giftIndex, 1);
    return;
  }

  // Find matching tier
  let matchedTier = tiers.find(t => normalizeVid(t.giftVariantId) === giftVid);
  if (!matchedTier && tiers.length > 0) {
    const itemTitle = String(giftItem.title || '').toLowerCase();
    matchedTier = tiers.find(t => t.enabled !== false && t.enabledInApp !== false && String(t.title || t.giftTitle || '').toLowerCase() === itemTitle)
      || tiers.find(t => t.enabled !== false && t.enabledInApp !== false);
  }

  if (!matchedTier || matchedTier.enabled === false || matchedTier.enabledInApp === false) {
    cart.items.splice(giftIndex, 1);
    return;
  }

  const minSpend = Number(matchedTier.min || matchedTier.threshold || 0);
  const diamondSpend = calculateDiamondSpend(cart.items);

  // If diamond spend falls below the tier threshold, automatically remove the gift!
  if (diamondSpend < minSpend || minSpend <= 0) {
    cart.items.splice(giftIndex, 1);
    return;
  }

  // Otherwise, adjust quantity according to tier scaling logic
  let targetQty = 1;
  if (matchedTier.scaleQuantityWithSpend === true && minSpend > 0) {
    const rawMultiple = Math.floor(diamondSpend / minSpend);
    const limit = matchedTier.allocationLimit ? Number(matchedTier.allocationLimit) : null;
    targetQty = limit ? Math.min(limit, rawMultiple) : rawMultiple;
    targetQty = Math.max(1, targetQty);
  }

  // Ensure free gift properties, zero price, and scaled quantity
  cart.items[giftIndex].quantity = targetQty;
  cart.items[giftIndex].price = "0";
  cart.items[giftIndex].finalPrice = "0";
  cart.items[giftIndex].isFreeGift = true;
  cart.items[giftIndex].properties = {
    ...(cart.items[giftIndex].properties || {}),
    _is_free_gift: "true",
  };
}

export default async function cartRoutes(fastify) {

  // Merge helper function
  async function mergeCartsIfNeeded(userId, sessionId, context) {
    if (!userId || !sessionId) return null;

    // Find both carts
    const userQuery = buildCartQuery(userId, null, context);
    // Only a true guest cart (no owner) is merged. A row that already belongs to a user is
    // not a guest cart: merging it re-added items that were removed on the website (whose
    // sync writes a different row) and could even pull in another account's cart on a
    // shared device.
    const sessionQuery = { ...buildCartQuery(null, sessionId, context), userId: null };

    const [userCart, sessionCart] = await Promise.all([
      prisma.cart.findFirst({ where: userQuery, orderBy: { updatedAt: 'desc' } }),
      prisma.cart.findFirst({ where: sessionQuery, orderBy: { updatedAt: 'desc' } })
    ]);

    // App carts are stored with both userId and sessionId, so both lookups can return the
    // same row. Merging a row into itself doubled every quantity and then deleted the cart.
    if (sessionCart && userCart && sessionCart.id === userCart.id) {
      return userCart;
    }

    if (sessionCart && sessionCart.items && sessionCart.items.length > 0) {
      if (!userCart) {
        try {
          await prisma.cart.update({ where: { id: sessionCart.id }, data: { userId: String(userId), sessionId: null } });
        } catch (e) {
          console.error("Cart merge update error (likely race condition):", e.message);
        }
        return { ...sessionCart, userId: String(userId), sessionId: null };
      } else {
        // Merge items
        const normalizeVid = (id) => String(id || '').replace(/.*ProductVariant\//i, '').trim();
        let sessionItems = typeof sessionCart.items === 'string' ? JSON.parse(sessionCart.items) : sessionCart.items;
        let userItems = typeof userCart.items === 'string' ? JSON.parse(userCart.items) : userCart.items;
        if (!Array.isArray(sessionItems)) sessionItems = [];
        if (!Array.isArray(userItems)) userItems = [];

        sessionItems.forEach(sessionItem => {
          const targetVid = normalizeVid(sessionItem.variantId);
          const existingIndex = userItems.findIndex(i => normalizeVid(i.variantId) === targetVid);

          if (existingIndex > -1) {
            userItems[existingIndex].quantity += (sessionItem.quantity || 1);
          } else {
            userItems.push(sessionItem);
          }
        });

        userCart.items = userItems;

        syncInsuranceQuantity(userCart);
        await syncFreeGiftQuantity(userCart);
        userCart.totalAmount = userCart.items.reduce((sum, item) => sum + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1)), 0);
        userCart.totalQuantity = userCart.items.reduce((sum, item) => sum + item.quantity, 0);
        userCart.updatedAt = new Date();

        try {
          await prisma.cart.update({ where: { id: userCart.id }, data: { items: userCart.items, totalAmount: userCart.totalAmount, totalQuantity: userCart.totalQuantity, updatedAt: new Date() } });
          await prisma.cart.delete({ where: { id: sessionCart.id } });
        } catch (e) {
          console.error("Cart merge delete error (likely race condition):", e.message);
        }
        mirrorCartToWebsite({ userId, items: userCart.items, context });
        return userCart;
      }
    }
    return userCart;
  }

  // GET /api/cart/get
  fastify.post('/merge', async (request, reply) => {
    const { userId, sessionId, context = 'storefront', source } = request.body || {};
    if (!userId && !sessionId) return reply.code(400).send({ error: 'Identity required' });
    
    try {
      const cart = await mergeCartsIfNeeded(userId, sessionId, context);
      const result = cart || { items: [], totalAmount: 0, totalQuantity: 0, context };
      return reply.send(formatCartForFrontend(result));
    } catch (err) {
      console.error("Merge endpoint error:", err);
      return reply.code(500).send({ error: err.message });
    }
  });

  fastify.post('/get', async (request, reply) => {
    const { userId, sessionId, context = 'storefront', source } = request.body || request.query || {};
    if (!userId && !sessionId) return reply.code(400).send({ error: 'Identity required' });

    let cart = null;

    if (userId && sessionId) {
      cart = await mergeCartsIfNeeded(userId, sessionId, context);
    }

    if (!cart) {
      const query = buildCartQuery(userId, sessionId, context);
      cart = await prisma.cart.findFirst({ where: query, orderBy: { updatedAt: 'desc' } });
    }

    // Live Pricing Recalculation Step
    if (cart && cart.items) {
      let cartItems = typeof cart.items === 'string' ? JSON.parse(cart.items) : cart.items;
      if (!Array.isArray(cartItems)) cartItems = [];

      if (cartItems.length > 0) {
        const variantIds = cartItems.map(item => String(item.variantId || '').replace(/.*ProductVariant\//i, '').trim());

        const liveProducts = await prisma.product.findMany({
          where: {
            variants: { some: { id: { in: variantIds } } }
          },
          include: { variants: true }
        });

        let cartChanged = false;

        cartItems = cartItems.map(item => {
          const isFree = isFreeGiftItemCheck(item);

          if (isFree) {
            item.price = "0";
            item.finalPrice = "0";
            item.isFreeGift = true;
            return item;
          }

          const vid = String(item.variantId || '').replace(/.*ProductVariant\//i, '').trim();
          const liveProduct = liveProducts.find(p => p.variants && p.variants.some(v => String(v.id).includes(vid)));

            if (liveProduct) {
              const liveVariant = liveProduct.variants.find(v => String(v.id).includes(vid));
              const livePrice = Number(liveVariant.price || 0);

              if (livePrice > 0 && livePrice !== Number(item.price || 0)) {
                item.price = String(livePrice);
                item.finalPrice = String(livePrice);
                cartChanged = true;
              }

              const stockValue = liveVariant.inStock ?? liveVariant.availableForSale;
              const trueInStock = stockValue === true || stockValue === "true" || stockValue === 1 || stockValue === "1" || liveVariant.inventory_quantity > 0;
              if (item.variantInStock !== trueInStock) {
                item.variantInStock = trueInStock;
                cartChanged = true;
              }

              const liveLeadTime = liveProduct.productMetafields?.lead_time;
              if (liveLeadTime != null && String(liveLeadTime).trim() !== "" && parseLeadTimeDays(item.leadTime) !== parseLeadTimeDays(liveLeadTime)) {
                item.leadTime = parseLeadTimeDays(liveLeadTime);
                const itemIsInStock = item.inStock !== false && item.inStock !== "false";
                item.shippingDate = getShippingDateValue({ inStock: itemIsInStock, leadTime: item.leadTime });
                cartChanged = true;
              }
            }
            return item;
        });

        cart.items = cartItems;
        const initialCount = cart.items.length;
        await syncFreeGiftQuantity(cart);
        if (cartChanged || cart.items.length !== initialCount) {
          cart.totalAmount = cart.items.reduce((sum, item) => sum + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1)), 0);
          cart.totalQuantity = cart.items.reduce((sum, item) => sum + item.quantity, 0);
          await persistRepricedCart(cart);
        }
      }
      if (cart && source && source !== cart.source && source.startsWith('app')) {
        cart.source = source;
        await prisma.cart.update({ where: { id: cart.id }, data: { source } });
      }
    } else if (cart && source && source !== cart.source && source.startsWith('app')) {
      cart.source = source;
      await prisma.cart.update({ where: { id: cart.id }, data: { source } });
    }

    const result = cart || { items: [], totalAmount: 0, totalQuantity: 0, context };
    return reply.send(formatCartForFrontend(result));
  });

  fastify.get('/get', async (request, reply) => {
    const { userId, sessionId, context = 'storefront', source } = request.query;
    if (!userId && !sessionId) return reply.code(400).send({ error: 'Identity required' });

    let cart = null;

    if (userId && sessionId) {
      cart = await mergeCartsIfNeeded(userId, sessionId, context);
    }

    if (!cart) {
      const query = buildCartQuery(userId, sessionId, context);
      cart = await prisma.cart.findFirst({ where: query, orderBy: { updatedAt: 'desc' } });
    }

    // Live Pricing Recalculation Step
    if (cart && cart.items) {
      let cartItems = typeof cart.items === 'string' ? JSON.parse(cart.items) : cart.items;
      if (!Array.isArray(cartItems)) cartItems = [];

      if (cartItems.length > 0) {
        const variantIds = cartItems.map(item => String(item.variantId || '').replace(/.*ProductVariant\//i, '').trim());

        const liveProducts = await prisma.product.findMany({
          where: {
            variants: { some: { id: { in: variantIds } } }
          },
          include: { variants: true }
        });

        let cartChanged = false;

        cartItems = cartItems.map(item => {
          const isFree = isFreeGiftItemCheck(item);

          if (isFree) {
            item.price = "0";
            item.finalPrice = "0";
            item.isFreeGift = true;
            return item;
          }

          const vid = String(item.variantId || '').replace(/.*ProductVariant\//i, '').trim();
          const liveProduct = liveProducts.find(p => p.variants && p.variants.some(v => String(v.id).includes(vid)));

            if (liveProduct) {
              const liveVariant = liveProduct.variants.find(v => String(v.id).includes(vid));
              const livePrice = Number(liveVariant.price || 0);

              if (livePrice > 0 && livePrice !== Number(item.price || 0)) {
                item.price = String(livePrice);
                item.finalPrice = String(livePrice);
                cartChanged = true;
              }

              const stockValue = liveVariant.inStock ?? liveVariant.availableForSale;
              const trueInStock = stockValue === true || stockValue === "true" || stockValue === 1 || stockValue === "1" || liveVariant.inventory_quantity > 0;
              if (item.variantInStock !== trueInStock) {
                item.variantInStock = trueInStock;
                cartChanged = true;
              }

              const liveLeadTime = liveProduct.productMetafields?.lead_time;
              if (liveLeadTime != null && String(liveLeadTime).trim() !== "" && parseLeadTimeDays(item.leadTime) !== parseLeadTimeDays(liveLeadTime)) {
                item.leadTime = parseLeadTimeDays(liveLeadTime);
                const itemIsInStock = item.inStock !== false && item.inStock !== "false";
                item.shippingDate = getShippingDateValue({ inStock: itemIsInStock, leadTime: item.leadTime });
                cartChanged = true;
              }
            }
            return item;
        });

        cart.items = cartItems;
        const initialCount = cart.items.length;
        await syncFreeGiftQuantity(cart);
        if (cartChanged || cart.items.length !== initialCount) {
          cart.totalAmount = cart.items.reduce((sum, item) => sum + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1)), 0);
          cart.totalQuantity = cart.items.reduce((sum, item) => sum + item.quantity, 0);
          await persistRepricedCart(cart);
        }
      }
      if (cart && source && source !== cart.source && source.startsWith('app')) {
        cart.source = source;
        await prisma.cart.update({ where: { id: cart.id }, data: { source } });
      }
    } else if (cart && source && source !== cart.source && source.startsWith('app')) {
      cart.source = source;
      await prisma.cart.update({ where: { id: cart.id }, data: { source } });
    }

    const result = cart || { items: [], totalAmount: 0, totalQuantity: 0, context };
    return reply.send(formatCartForFrontend(result));
  });

  // POST /api/cart/add
  fastify.post('/add', async (request, reply) => {
    const { userId, sessionId, product, context = 'storefront', source } = request.body;
    if (!userId && !sessionId) return reply.code(400).send({ error: 'Identity required' });

    // Determine order_source ('ios', 'android', or 'web')
    const incomingSource = String(
      request.body?.order_source ||
      request.body?.orderSource ||
      product?.order_source ||
      product?.orderSource ||
      source ||
      ""
    ).toLowerCase();

    let resolvedOrderSource = "android";
    if (incomingSource.includes("ios") || incomingSource.includes("iphone") || incomingSource.includes("ipad")) {
      resolvedOrderSource = "ios";
    } else if (incomingSource.includes("android") || incomingSource.includes("apk")) {
      resolvedOrderSource = "android";
    } else if (incomingSource.includes("web")) {
      resolvedOrderSource = "web";
    }

    const lookupQuery = buildCartQuery(userId, sessionId, context);
    let cart = await prisma.cart.findFirst({ where: lookupQuery, orderBy: { updatedAt: 'desc' } });
    if (!cart) {
      cart = { items: [], totalAmount: 0, totalQuantity: 0, context };
    } else if (typeof cart.items === 'string') {
      cart.items = JSON.parse(cart.items);
    }
    if (!Array.isArray(cart.items)) cart.items = [];

    const normalizeVid = (id) => String(id || '').replace(/.*ProductVariant\//i, '').trim();
    const isBoolTrue = (v) => v === true || v === "true" || v === 1 || v === "1";
    const targetVid = normalizeVid(product.variantId);
    const productInStock = product.inStock !== undefined ? isBoolTrue(product.inStock) : true;
    const incomingQty = Math.max(1, Number(product.quantity || 1));

    // Hydrate lead_time metafield from DB when caller omitted it (e.g. wishlist/quick-add without metafield)
    const rawIncomingLead = product.leadTime ?? product.metafields?.lead_time ?? product.productMetafields?.lead_time;
    if (rawIncomingLead === undefined || rawIncomingLead === null || String(rawIncomingLead).trim() === "") {
      try {
        const dbVariant = await prisma.variant.findFirst({
          where: { id: { in: [String(product.variantId || ""), targetVid].filter(Boolean) } },
          include: { product: { select: { productMetafields: true } } },
        });
        const dbLead = dbVariant?.product?.productMetafields?.lead_time;
        if (dbLead !== undefined && dbLead !== null && String(dbLead).trim() !== "") {
          product.leadTime = dbLead;
        }
      } catch (e) {}
    }

    const isFreeGift = Boolean(
      product.isFreeGift === true ||
      product.properties?._is_free_gift === "true" ||
      product.properties?.is_free_gift === "true" ||
      (Array.isArray(product.customAttributes) && product.customAttributes.some(a => (a.key === "_is_free_gift" || a.key === "is_free_gift") && String(a.value).toLowerCase() === "true"))
    );

    const inStockIndex = cart.items.findIndex(i =>
      normalizeVid(i.variantId) === targetVid && (i.inStock === undefined || isBoolTrue(i.inStock))
    );
    const mtoIndex = cart.items.findIndex(i =>
      normalizeVid(i.variantId) === targetVid && (i.inStock === false || i.inStock === "false")
    );

    if (isFreeGift) {
      const existingFreeIdx = cart.items.findIndex(i => normalizeVid(i.variantId) === targetVid);
      if (existingFreeIdx > -1) {
        cart.items[existingFreeIdx].order_source = resolvedOrderSource;
        cart.items[existingFreeIdx].orderSource = resolvedOrderSource;
        cart.items[existingFreeIdx].quantity = incomingQty;
      } else {
        cart.items.unshift(stripCartItemHeavyFields(withCartDispatch({
          ...product,
          order_source: resolvedOrderSource,
          orderSource: resolvedOrderSource,
          quantity: incomingQty,
          variantInStock: Boolean(productInStock),
          addedAt: new Date().toISOString()
        }, productInStock)));
      }
    } else if (productInStock) {
      if (inStockIndex > -1) {
        // 1 qty is already in stock in the cart — any additional qty creates/increments a separate Made to Order item
        cart.items[inStockIndex] = withCartDispatch({
          ...cart.items[inStockIndex],
          quantity: 1,
          order_source: resolvedOrderSource,
          orderSource: resolvedOrderSource,
        }, true);

        if (!product.fromCart) {
          if (mtoIndex > -1) {
            cart.items[mtoIndex] = withCartDispatch({
              ...cart.items[mtoIndex],
              quantity: Number(cart.items[mtoIndex].quantity || 1) + incomingQty,
              order_source: resolvedOrderSource,
              orderSource: resolvedOrderSource,
            }, false);
          } else {
            const mtoItem = stripCartItemHeavyFields(withCartDispatch({
              ...product,
              variantInStock: true,
              order_source: resolvedOrderSource,
              orderSource: resolvedOrderSource,
              quantity: incomingQty,
              addedAt: new Date().toISOString()
            }, false));
            cart.items.splice(inStockIndex, 0, mtoItem);
          }
        }
      } else {
        // First 1 unit goes to In-Stock
        const inStockItem = stripCartItemHeavyFields(withCartDispatch({
          ...product,
          variantInStock: true,
          order_source: resolvedOrderSource,
          orderSource: resolvedOrderSource,
          quantity: 1,
          addedAt: new Date().toISOString()
        }, true));
        cart.items.unshift(inStockItem);

        // Any quantity beyond 1 splits into a separate Made to Order item
        if (incomingQty > 1) {
          const extraMtoQty = incomingQty - 1;
          const currentMtoIdx = cart.items.findIndex(i =>
            normalizeVid(i.variantId) === targetVid && (i.inStock === false || i.inStock === "false")
          );
          if (currentMtoIdx > -1) {
            cart.items[currentMtoIdx] = withCartDispatch({
              ...cart.items[currentMtoIdx],
              quantity: Number(cart.items[currentMtoIdx].quantity || 1) + extraMtoQty,
            }, false);
          } else {
            const mtoItem = stripCartItemHeavyFields(withCartDispatch({
              ...product,
              variantInStock: true,
              order_source: resolvedOrderSource,
              orderSource: resolvedOrderSource,
              quantity: extraMtoQty,
              addedAt: new Date().toISOString()
            }, false));
            cart.items.unshift(mtoItem);
          }
        }
      }
    } else {
      // Variant itself is Made to Order
      if (mtoIndex > -1) {
        cart.items[mtoIndex] = withCartDispatch({
          ...cart.items[mtoIndex],
          order_source: resolvedOrderSource,
          orderSource: resolvedOrderSource,
          quantity: !product.fromCart
            ? Number(cart.items[mtoIndex].quantity || 1) + incomingQty
            : cart.items[mtoIndex].quantity,
        }, false);
      } else {
        cart.items.unshift(stripCartItemHeavyFields(withCartDispatch({
          ...product,
          variantInStock: false,
          order_source: resolvedOrderSource,
          orderSource: resolvedOrderSource,
          quantity: incomingQty,
          addedAt: new Date().toISOString()
        }, false)));
      }
    }

    syncInsuranceQuantity(cart);
    await syncFreeGiftQuantity(cart);

    // Recalculate totals
    cart.totalAmount = cart.items.reduce((sum, item) => sum + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1)), 0);
    cart.totalQuantity = cart.items.reduce((sum, item) => sum + item.quantity, 0);
    cart.updatedAt = new Date();
    cart.context = context;

    if (source) cart.source = source;

    if (cart.id) {
      cart = await prisma.cart.update({
        where: { id: cart.id },
        data: { items: cart.items, totalAmount: cart.totalAmount, totalQuantity: cart.totalQuantity, context: cart.context, source: cart.source, updatedAt: new Date() }
      });
    } else {
      cart = await prisma.cart.create({
        data: {
          userId: userId ? String(userId) : null,
          sessionId: sessionId || null,
          context: cart.context,
          source: cart.source || 'web',
          items: cart.items,
          totalAmount: cart.totalAmount,
          totalQuantity: cart.totalQuantity
        }
      });
    }

    mirrorCartToWebsite({ userId, items: cart?.items, context });
    return reply.send(formatCartForFrontend(cart));
  });

  // Resolves the exact cart that /get returns for this identity (merge-aware), so
  // mutations always hit the cart the shopper is actually looking at.
  async function resolveIdentityCart(userId, sessionId, context) {
    let cart = null;
    if (userId && sessionId) {
      try {
        cart = await mergeCartsIfNeeded(userId, sessionId, context);
      } catch (e) {
        console.error("resolveIdentityCart merge error:", e.message);
      }
    }
    if (!cart) {
      cart = await prisma.cart.findFirst({ where: buildCartQuery(userId, sessionId, context), orderBy: { updatedAt: 'desc' } });
    }
    return cart;
  }

  // POST /api/cart/remove
  fastify.post('/remove', async (request, reply) => {
    const { userId, sessionId, variantId, inStock, lineId, context = 'storefront' } = request.body || {};
    if (!userId && !sessionId) return reply.code(400).send({ error: 'Identity required' });

    const normalizeVid = (id) => String(id || '').replace(/.*ProductVariant\//i, '').trim();
    let targetVid = normalizeVid(variantId);
    // Same stock rule as formatCartForFrontend, so the line the app shows is the line we remove.
    let targetInStock = inStock === undefined || inStock === null ? undefined : isLineInStock(inStock);

    // lineId format from formatCartForFrontend: `${variantId}_instock` | `${variantId}_mto`
    if (lineId) {
      const m = String(lineId).match(/^(.*)_(instock|mto)$/);
      if (m) {
        if (!targetVid) targetVid = normalizeVid(m[1]);
        if (targetInStock === undefined) targetInStock = m[2] === 'instock';
      }
    }
    if (!targetVid) return reply.code(400).send({ error: 'variantId is required' });

    try {
      // Merge guest + user carts first (exactly like /get) so we never edit a stale duplicate.
      if (userId && sessionId) {
        try {
          await mergeCartsIfNeeded(userId, sessionId, context);
        } catch (e) {
          console.error("Cart remove merge error:", e.message);
        }
      }

      // Remove the line from every cart row belonging to this identity (duplicate rows
      // with numeric vs gid user ids, or a leftover guest cart, would otherwise bring it back).
      const carts = await prisma.cart.findMany({ where: buildCartQuery(userId, sessionId, context), orderBy: { updatedAt: 'desc' } });

      for (const row of carts) {
        let items = typeof row.items === 'string' ? JSON.parse(row.items) : row.items;
        if (!Array.isArray(items)) items = [];
        if (!items.some(i => normalizeVid(i.variantId) === targetVid)) continue;

        let nextItems;
        if (targetInStock !== undefined) {
          nextItems = items.filter(i => !(normalizeVid(i.variantId) === targetVid && isLineInStock(i.inStock) === targetInStock));
          // Stored stock flag drifted from what the app displayed → remove by variant.
          if (nextItems.length === items.length) {
            nextItems = items.filter(i => normalizeVid(i.variantId) !== targetVid);
          }
        } else {
          nextItems = items.filter(i => normalizeVid(i.variantId) !== targetVid);
        }

        const working = { ...row, items: nextItems };
        syncInsuranceQuantity(working);
        await syncFreeGiftQuantity(working);
        const totalAmount = working.items.reduce((sum, item) => sum + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1)), 0);
        const totalQuantity = working.items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);

        await prisma.cart.update({
          where: { id: row.id },
          data: { items: working.items, totalAmount, totalQuantity, updatedAt: new Date() },
        });
      }

      const cart = await resolveIdentityCart(userId, sessionId, context);
      // Without this the website's next cart sync writes the removed item back.
      mirrorCartToWebsite({ userId, items: cart?.items || [], context });
      return reply.send(formatCartForFrontend(cart || { items: [], totalAmount: 0, totalQuantity: 0, context }));
    } catch (err) {
      console.error("Cart remove error:", err);
      return reply.code(500).send({ error: "Failed to remove item from cart" });
    }
  });

  // POST /api/cart/update
  fastify.post('/update', async (request, reply) => {
    const { userId, sessionId, currentVariantId, nextVariantId, quantity, size, color, image, price, finalPrice, compareAtPrice, comparePrice, variantTitle, inStock, currentInStock, sku, goldWeight, diamondTotalPcs, diamondCarat, leadTime, estDelivery, shippingDate, orderStatus, context = 'storefront', source } = request.body;

    const lookupQuery = buildCartQuery(userId, sessionId, context);
    const cart = await prisma.cart.findFirst({ where: lookupQuery, orderBy: { updatedAt: 'desc' } });

    if (cart) {
      if (typeof cart.items === 'string') cart.items = JSON.parse(cart.items);
      if (!Array.isArray(cart.items)) cart.items = [];

      const normalizeVid = (id) => String(id || '').replace(/.*ProductVariant\//i, '').trim();
      const isBoolTrue = (v) => v === true || v === "true" || v === 1 || v === "1";
      const targetVid = normalizeVid(currentVariantId);
      const itemIndex = cart.items.findIndex(i => {
        const matchVid = normalizeVid(i.variantId) === targetVid;
        if (currentInStock !== undefined) {
           const itemInStock = i.inStock !== undefined ? isBoolTrue(i.inStock) : true;
           const targetInStock = isBoolTrue(currentInStock);
           return matchVid && itemInStock === targetInStock;
        }
        return matchVid;
      });
      if (itemIndex > -1) {
        const currentItem = cart.items[itemIndex];
        const wasItemInStock = currentItem.inStock !== undefined ? isBoolTrue(currentItem.inStock) : true;

        let fNextVid = nextVariantId;
        let fSize = size;
        let fPrice = price;
        let fVTitle = variantTitle;
        let fInStock = inStock;
        let fSku = sku;
        let fGWeight = goldWeight;
        let fDPcs = diamondTotalPcs;
        let fDCarat = diamondCarat;

        if (!fNextVid && size && currentItem.variantOptions) {
          const opt = currentItem.variantOptions.find(v => String(v.size) === String(size));
          if (opt) {
            fNextVid = opt.variantId;
            fSize = opt.size;
            fPrice = opt.price;
            fVTitle = opt.variantTitle;
            fInStock = opt.inStock;
            fSku = opt.sku;
            if (opt.goldWeight) fGWeight = opt.goldWeight;
            if (opt.diamondTotalPcs) fDPcs = opt.diamondTotalPcs;
            if (opt.diamondCarat) fDCarat = opt.diamondCarat;
          }
        }

        const effectiveNextVid = normalizeVid(fNextVid || currentItem.variantId);
        const variantChanged = effectiveNextVid !== targetVid;

        if (fNextVid) {
          currentItem.variantId = fNextVid;
          if (fSize !== undefined) currentItem.size = fSize;
          if (color !== undefined) currentItem.color = color;
          if (image !== undefined) currentItem.image = image;
          if (fPrice !== undefined) currentItem.price = fPrice;
          if (finalPrice !== undefined) currentItem.finalPrice = finalPrice;
          else if (fPrice !== undefined) currentItem.finalPrice = fPrice;
          if (compareAtPrice !== undefined) currentItem.compareAtPrice = compareAtPrice;
          if (comparePrice !== undefined) currentItem.comparePrice = comparePrice;
          if (fVTitle !== undefined) currentItem.variantTitle = fVTitle;
          if (fSku !== undefined) currentItem.sku = fSku;
          if (fGWeight !== undefined) currentItem.goldWeight = fGWeight;
          if (fDPcs !== undefined) currentItem.diamondTotalPcs = fDPcs;
          if (fDCarat !== undefined) currentItem.diamondCarat = fDCarat;
          if (leadTime !== undefined) currentItem.leadTime = leadTime;
          if (estDelivery !== undefined) currentItem.estDelivery = estDelivery;
          if (shippingDate !== undefined) currentItem.shippingDate = shippingDate;
          if (orderStatus !== undefined) currentItem.orderStatus = orderStatus;
        }

        const newQty = quantity !== undefined ? Math.max(1, Number(quantity || 1)) : Math.max(1, Number(currentItem.quantity || 1));
        const isItemFreeGift = Boolean(
          currentItem.isFreeGift === true ||
          currentItem.properties?._is_free_gift === "true" ||
          currentItem.properties?.is_free_gift === "true"
        );

        if (isItemFreeGift) {
          currentItem.quantity = newQty;
          cart.items[itemIndex] = stripCartItemHeavyFields(currentItem);
        } else {
          const variantHasStock = variantChanged
            ? (fInStock !== undefined ? isBoolTrue(fInStock) : false)
            : (wasItemInStock || isBoolTrue(fInStock) || isBoolTrue(currentItem.variantInStock));

          const otherInStockIdx = cart.items.findIndex((i, idx) =>
            idx !== itemIndex &&
            normalizeVid(i.variantId) === effectiveNextVid &&
            (i.inStock === undefined || isBoolTrue(i.inStock))
          );
          const otherMtoIdx = cart.items.findIndex((i, idx) =>
            idx !== itemIndex &&
            normalizeVid(i.variantId) === effectiveNextVid &&
            (i.inStock === false || i.inStock === "false")
          );

          if (!variantChanged && wasItemInStock) {
            // Keep 1 unit In-Stock on this line; any excess qty > 1 becomes a separate Made to Order item
            currentItem = withCartDispatch({
              ...currentItem,
              variantInStock: true,
              quantity: 1,
            }, true);
            cart.items[itemIndex] = stripCartItemHeavyFields(currentItem);

            if (newQty > 1) {
              const extraMtoQty = newQty - 1;
              if (otherMtoIdx > -1) {
                cart.items[otherMtoIdx] = withCartDispatch({
                  ...cart.items[otherMtoIdx],
                  quantity: Number(cart.items[otherMtoIdx].quantity || 1) + extraMtoQty,
                }, false);
              } else {
                const mtoClone = stripCartItemHeavyFields(withCartDispatch({
                  ...currentItem,
                  variantInStock: true,
                  quantity: extraMtoQty,
                  addedAt: new Date().toISOString()
                }, false));
                cart.items.splice(itemIndex, 0, mtoClone);
              }
            }
          } else if (!variantChanged && !wasItemInStock) {
            // Editing an existing Made to Order line
            currentItem = withCartDispatch({
              ...currentItem,
              quantity: newQty,
            }, false);
            cart.items[itemIndex] = stripCartItemHeavyFields(currentItem);
          } else {
            // Variant / size changed
            if (variantHasStock && otherInStockIdx === -1) {
              currentItem = withCartDispatch({
                ...currentItem,
                variantInStock: true,
                quantity: 1,
              }, true);
              cart.items[itemIndex] = stripCartItemHeavyFields(currentItem);

              if (newQty > 1) {
                const extraMtoQty = newQty - 1;
                if (otherMtoIdx > -1) {
                  cart.items[otherMtoIdx] = withCartDispatch({
                    ...cart.items[otherMtoIdx],
                    quantity: Number(cart.items[otherMtoIdx].quantity || 1) + extraMtoQty,
                  }, false);
                } else {
                  const mtoClone = stripCartItemHeavyFields(withCartDispatch({
                    ...currentItem,
                    variantInStock: true,
                    quantity: extraMtoQty,
                    addedAt: new Date().toISOString()
                  }, false));
                  cart.items.splice(itemIndex, 0, mtoClone);
                }
              }
            } else {
              // Target variant is Made to Order OR its 1 In-Stock unit is already in the cart
              if (otherMtoIdx > -1) {
                cart.items[otherMtoIdx] = withCartDispatch({
                  ...cart.items[otherMtoIdx],
                  quantity: Number(cart.items[otherMtoIdx].quantity || 1) + newQty,
                }, false);
                cart.items.splice(itemIndex, 1);
              } else {
                currentItem = withCartDispatch({
                  ...currentItem,
                  variantInStock: Boolean(variantHasStock),
                  quantity: newQty,
                }, false);
                cart.items[itemIndex] = stripCartItemHeavyFields(currentItem);
              }
            }
          }
        }
      }

      syncInsuranceQuantity(cart);
      await syncFreeGiftQuantity(cart);

      cart.totalAmount = cart.items.reduce((sum, item) => sum + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1)), 0);
      cart.totalQuantity = cart.items.reduce((sum, item) => sum + item.quantity, 0);
      cart.updatedAt = new Date();
      if (source) cart.source = source;
      await prisma.cart.update({ where: { id: cart.id }, data: { items: cart.items, totalAmount: cart.totalAmount, totalQuantity: cart.totalQuantity, source: cart.source, updatedAt: new Date() } });
      mirrorCartToWebsite({ userId, items: cart.items, context });
    }

    return reply.send(formatCartForFrontend(cart || { items: [], totalAmount: 0, totalQuantity: 0, context }));
  });

  // POST /api/cart/sync
  fastify.post('/sync', async (request, reply) => {
    const { userId, sessionId, items, context = 'storefront', source } = request.body || {};
    if (!userId && !sessionId) return reply.code(400).send({ error: 'Identity required' });
    if (!Array.isArray(items)) return reply.code(400).send({ error: 'Items array is required' });

    const lookupQuery = buildCartQuery(userId, sessionId, context);
    let cart = await prisma.cart.findFirst({ where: lookupQuery, orderBy: { updatedAt: 'desc' } });

    if (!cart) {
      cart = {
        userId: userId ? String(userId) : undefined,
        sessionId: sessionId || undefined,
        context,
        items: [],
        totalAmount: 0,
        totalQuantity: 0,
        createdAt: new Date()
      };
    } else {
      if (typeof cart.items === 'string') cart.items = JSON.parse(cart.items);
      if (!Array.isArray(cart.items)) cart.items = [];
    }

    const incomingItemsMapped = items.map(incomingItem => {
      const existing = cart.items.find(i => {
        if (!i.variantId || !incomingItem.variantId) return false;
        const matchVid = String(i.variantId).toLowerCase() === String(incomingItem.variantId).toLowerCase();
        if (incomingItem.inStock !== undefined && matchVid) {
          const itemInStock = i.inStock !== undefined ? Boolean(i.inStock) : true;
          const targetInStock = Boolean(incomingItem.inStock);
          return itemInStock === targetInStock;
        }
        return matchVid;
      });
      return stripCartItemHeavyFields({
        ...(existing || {}),
        variantId: incomingItem.variantId,
        productId: incomingItem.productId || incomingItem.id,
        quantity: Math.max(1, Number(incomingItem.quantity || 1)),
        price: Number(incomingItem.price || incomingItem.finalPrice || 0),
        variantTitle: incomingItem.variantTitle || "",
        title: incomingItem.title || "",
        sku: incomingItem.sku || "",
        image: incomingItem.image || "",
        handle: incomingItem.handle || "",

        goldWeight: incomingItem.goldWeight || existing?.goldWeight || 0,
        goldPrice: incomingItem.goldPrice || existing?.goldPrice || 0,
        goldPricePerGram: incomingItem.goldPricePerGram || existing?.goldPricePerGram || 0,
        makingCharges: incomingItem.makingCharges || existing?.makingCharges || 0,
        diamondCharges: incomingItem.diamondCharges || existing?.diamondCharges || 0,
        gst: incomingItem.gst || existing?.gst || 0,
        finalPrice: incomingItem.finalPrice || existing?.finalPrice || 0,
        diamondTotalPcs: incomingItem.diamondTotalPcs || existing?.diamondTotalPcs || 0,
        engraving: incomingItem.engraving || existing?.engraving || "",
        engravingText: incomingItem.engravingText || existing?.engravingText || "",
        engravingFont: incomingItem.engravingFont || existing?.engravingFont || "",
        giftText: incomingItem.giftText || existing?.giftText || "",
        availableSizes: incomingItem.availableSizes || existing?.availableSizes || [],
        inStock: incomingItem.inStock !== undefined ? incomingItem.inStock : existing?.inStock,
        leadTime: parseLeadTimeDays(incomingItem.leadTime ?? existing?.leadTime),
        estDelivery: incomingItem.estDelivery || existing?.estDelivery || "",
        orderStatus: (incomingItem.inStock !== undefined ? incomingItem.inStock : existing?.inStock) === false ? "MTO" : "RTS",
        shippingDate: incomingItem.shippingDate || getShippingDateValue({
          inStock: (incomingItem.inStock !== undefined ? incomingItem.inStock : existing?.inStock) !== false,
          leadTime: parseLeadTimeDays(incomingItem.leadTime ?? existing?.leadTime),
        }),
      });
    });

    const existingItemsToKeep = (cart.items || []).filter(existing => {
      return !items.some(inc => {
        if (!inc.variantId || !existing.variantId) return false;
        return String(inc.variantId).toLowerCase() === String(existing.variantId).toLowerCase();
      });
    });

    cart.items = [...incomingItemsMapped, ...existingItemsToKeep.map(stripCartItemHeavyFields)];

    syncInsuranceQuantity(cart);

    cart.totalAmount = cart.items.reduce((sum, item) => sum + (Number(item.price || 0) * Number(item.quantity || 1)), 0);
    cart.totalQuantity = cart.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    cart.updatedAt = new Date();
    cart.context = context;

    if (source) cart.source = source;

    if (cart.id) {
      cart = await prisma.cart.update({
        where: { id: cart.id },
        data: { items: cart.items, totalAmount: cart.totalAmount, totalQuantity: cart.totalQuantity, context: cart.context, source: cart.source, updatedAt: new Date() }
      });
    } else {
      cart = await prisma.cart.create({
        data: {
          userId: cart.userId || null,
          sessionId: cart.sessionId || null,
          context: cart.context,
          source: cart.source || 'web',
          items: cart.items,
          totalAmount: cart.totalAmount,
          totalQuantity: cart.totalQuantity
        }
      });
    }

    mirrorCartToWebsite({ userId, items: cart?.items, context });
    return reply.send(formatCartForFrontend(cart));
  });

  // POST /api/cart/coupon/validate
  fastify.post('/coupon/validate', async (request, reply) => {
    try {
      const body = request.body || {};
      const rawCouponCode = body.couponCode ?? body.code;
      const normalizedCouponCode = String(rawCouponCode || "").trim();
      let items = Array.isArray(body.items) ? body.items : [];

      if (!normalizedCouponCode) {
        return reply.code(400).send({ error: "Coupon code is required" });
      }

      if (items.length === 0 && (body.userId || body.sessionId)) {
        const query = buildCartQuery(body.userId, body.sessionId, body.context || 'storefront');
        const userCart = await prisma.cart.findFirst({ where: query, orderBy: { updatedAt: 'desc' } });
        if (userCart?.items) {
          items = typeof userCart.items === 'string' ? JSON.parse(userCart.items) : userCart.items;
        }
      }

      const result = await validateCouponCode(normalizedCouponCode, items);

      if (!result.valid) {
        return reply.code(400).send({ error: result.error });
      }

      return {
        success: true,
        code: result.code,
        summary: result.summary,
        value: result.value,
        valueType: result.valueType
      };
    } catch (error) {
      console.error("COUPON VALIDATION ERROR:", error);
      return reply.code(500).send({ error: "Failed to validate coupon" });
    }
  });
  fastify.post('/api/cart/clear', async (req, reply) => {
    try {
      const { userId, sessionId, context = 'storefront' } = req.body;
      const query = buildCartQuery(userId, sessionId, context);
      const cart = await prisma.cart.findFirst({ where: query, orderBy: { updatedAt: 'desc' } });
      if (cart) {
        await prisma.cart.update({ where: { id: cart.id }, data: { items: [], totalQuantity: 0, totalAmount: 0 } });
      }
      mirrorCartToWebsite({ userId, items: [], context });
      return { success: true };
    } catch (error) {
      return reply.code(500).send({ error: 'Failed to clear cart' });
    }
  });
}
