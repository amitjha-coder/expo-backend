import { prisma } from "../utils/prisma.js";
import { normalizeUserId } from "../utils/cartIdentity.js";
import { shopifyAdminFetch, shopifyStorefrontFetch } from "../utils/shopify.js";
import { validateCouponCode } from "../utils/couponValidator.js";
import { getFreeGiftOfferSettings } from "./settings.js";
import { getShippingDateValue, parseLeadTimeDays } from "../utils/dispatch.js";
import { mirrorCartToWebsite, waitForMirror } from "../utils/websiteCartMirror.js";
import {
  clearRemovedVariants,
  computeCartQty,
  computeCartTotal,
  isFreeGiftItemCheck,
  isLineInStock,
  normalizeVariantId,
  recordCartCleared,
  recordRemovedVariants,
  syncFreeGiftQuantity,
  syncInsuranceQuantity,
} from "../utils/cartSyncState.js";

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

function stripCartItemHeavyFields(item = {}) {
  const { variantOptions, variants, images, media, ...rest } = item;
  return rest;
}

function buildCartQuery(userId, sessionId, context = 'storefront') {
  const normalizedUserId = normalizeUserId(userId);
  const normalizedSessionId = normalizeUserId(sessionId);
  const conditions = [];
  if (normalizedUserId) {
    conditions.push({ userId: normalizedUserId, context });

    if (normalizedUserId.startsWith("gid://shopify/Customer/")) {
      const numericStr = normalizedUserId.replace("gid://shopify/Customer/", "");
      conditions.push({ userId: numericStr, context });
    } else {
      conditions.push({ userId: `gid://shopify/Customer/${normalizedUserId}`, context });
    }
  }
  if (normalizedSessionId) {
    conditions.push({ sessionId: normalizedSessionId, context });
  }
  if (conditions.length === 0) return { id: "__impossible__" };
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

export default async function cartRoutes(fastify) {

  // Merge helper function
  async function mergeCartsIfNeeded(userId, sessionId, context) {
    const uid = normalizeUserId(userId);
    const sid = normalizeUserId(sessionId);
    if (!uid || !sid) return null;

    // Find both carts
    const userQuery = buildCartQuery(uid, null, context);
    // Only a true guest cart (no owner) is merged. A row that already belongs to a user is
    // not a guest cart: merging it re-added items that were removed on the website (whose
    // sync writes a different row) and could even pull in another account's cart on a
    // shared device.
    const sessionQuery = { ...buildCartQuery(null, sid, context), userId: null };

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
      let sessionItems = typeof sessionCart.items === 'string' ? JSON.parse(sessionCart.items) : sessionCart.items;
      if (!Array.isArray(sessionItems)) sessionItems = [];
      const nowIso = new Date().toISOString();
      const promotedVids = sessionItems.map(i => normalizeVariantId(i.variantId)).filter(Boolean);

      if (!userCart) {
        const stampedItems = sessionItems.map(item => ({
          ...item,
          addedAt: item.addedAt || nowIso,
          updatedAt: nowIso,
        }));
        try {
          await prisma.cart.update({
            where: { id: sessionCart.id },
            data: { userId: uid, sessionId: null, items: stampedItems, updatedAt: new Date() },
          });
        } catch (e) {
          console.error("Cart merge update error (likely race condition):", e.message);
        }
        await clearRemovedVariants({ userId: uid, variantIds: promotedVids });
        await waitForMirror(mirrorCartToWebsite({ userId: uid, items: stampedItems, context }));
        return { ...sessionCart, items: stampedItems, userId: uid, sessionId: null };
      } else {
        // Merge items
        let userItems = typeof userCart.items === 'string' ? JSON.parse(userCart.items) : userCart.items;
        if (!Array.isArray(userItems)) userItems = [];

        sessionItems.forEach(sessionItem => {
          const targetVid = normalizeVariantId(sessionItem.variantId);
          const existingIndex = userItems.findIndex(i => normalizeVariantId(i.variantId) === targetVid);

          if (existingIndex > -1) {
            userItems[existingIndex].quantity = Number(userItems[existingIndex].quantity || 0) + Number(sessionItem.quantity || 1);
            userItems[existingIndex].updatedAt = nowIso;
          } else {
            userItems.push({ ...sessionItem, addedAt: sessionItem.addedAt || nowIso, updatedAt: nowIso });
          }
        });

        userCart.items = userItems;

        syncInsuranceQuantity(userCart);
        await syncFreeGiftQuantity(userCart);
        userCart.totalAmount = computeCartTotal(userCart.items);
        userCart.totalQuantity = computeCartQty(userCart.items);
        userCart.updatedAt = new Date();

        try {
          await prisma.cart.update({ where: { id: userCart.id }, data: { items: userCart.items, totalAmount: userCart.totalAmount, totalQuantity: userCart.totalQuantity, updatedAt: new Date() } });
          await prisma.cart.delete({ where: { id: sessionCart.id } });
        } catch (e) {
          console.error("Cart merge delete error (likely race condition):", e.message);
        }
        await clearRemovedVariants({ userId: uid, variantIds: promotedVids });
        await waitForMirror(mirrorCartToWebsite({ userId: uid, items: userCart.items, context }));
        return userCart;
      }
    }
    return userCart;
  }

  async function handleGetCart(params, reply) {
    const { userId, sessionId, context = 'storefront', source } = params || {};
    const uid = normalizeUserId(userId);
    const sid = normalizeUserId(sessionId);
    if (!uid && !sid) return reply.code(400).send({ error: 'Identity required' });

    let cart = null;

    if (uid && sid) {
      cart = await mergeCartsIfNeeded(uid, sid, context);
    }

    if (!cart) {
      const query = buildCartQuery(uid, sid, context);
      cart = await prisma.cart.findFirst({ where: query, orderBy: { updatedAt: 'desc' } });
    }

    // Live Pricing Recalculation Step
    if (cart && cart.items) {
      let cartItems = typeof cart.items === 'string' ? JSON.parse(cart.items) : cart.items;
      if (!Array.isArray(cartItems)) cartItems = [];

      if (cartItems.length > 0) {
        const variantIds = cartItems.map(item => normalizeVariantId(item.variantId));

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

          const vid = normalizeVariantId(item.variantId);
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
              const itemIsInStock = isLineInStock(item.inStock);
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
          cart.totalAmount = computeCartTotal(cart.items);
          cart.totalQuantity = computeCartQty(cart.items);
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
  }

  // POST /api/cart/merge
  fastify.post('/merge', async (request, reply) => {
    const { userId, sessionId, context = 'storefront' } = request.body || {};
    const uid = normalizeUserId(userId);
    const sid = normalizeUserId(sessionId);
    if (!uid && !sid) return reply.code(400).send({ error: 'Identity required' });

    try {
      const cart = await mergeCartsIfNeeded(uid, sid, context);
      const result = cart || { items: [], totalAmount: 0, totalQuantity: 0, context };
      return reply.send(formatCartForFrontend(result));
    } catch (err) {
      console.error("Merge endpoint error:", err);
      return reply.code(500).send({ error: err.message });
    }
  });

  fastify.post('/get', async (request, reply) => {
    return handleGetCart(request.body || request.query || {}, reply);
  });

  fastify.get('/get', async (request, reply) => {
    return handleGetCart(request.query || {}, reply);
  });

  async function deleteDuplicateUserCarts(userId, context, keepCartId) {
    const uid = normalizeUserId(userId);
    if (!uid || !keepCartId) return;
    await prisma.cart.deleteMany({
      where: {
        ...buildCartQuery(uid, null, context),
        id: { not: keepCartId },
      },
    }).catch(() => {});
  }

  // POST /api/cart/add
  fastify.post('/add', async (request, reply) => {
    const { userId, sessionId, product, context = 'storefront', source } = request.body || {};
    const uid = normalizeUserId(userId);
    const sid = normalizeUserId(sessionId);
    if (!uid && !sid) return reply.code(400).send({ error: 'Identity required' });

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

    let cart = await resolveIdentityCart(uid, sid, context);
    if (!cart) {
      cart = { items: [], totalAmount: 0, totalQuantity: 0, context };
    } else if (typeof cart.items === 'string') {
      cart.items = JSON.parse(cart.items);
    }
    if (!Array.isArray(cart.items)) cart.items = [];

    const isBoolTrue = (v) => v === true || v === "true" || v === 1 || v === "1";
    const targetVid = normalizeVariantId(product.variantId);
    const productInStock = product.inStock !== undefined ? isBoolTrue(product.inStock) : true;
    const incomingQty = Math.max(1, Number(product.quantity || 1));
    const nowIso = new Date().toISOString();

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
      normalizeVariantId(i.variantId) === targetVid && (i.inStock === undefined || isBoolTrue(i.inStock))
    );
    const mtoIndex = cart.items.findIndex(i =>
      normalizeVariantId(i.variantId) === targetVid && (i.inStock === false || i.inStock === "false")
    );

    if (isFreeGift) {
      const existingFreeIdx = cart.items.findIndex(i => normalizeVariantId(i.variantId) === targetVid);
      if (existingFreeIdx > -1) {
        cart.items[existingFreeIdx].order_source = resolvedOrderSource;
        cart.items[existingFreeIdx].orderSource = resolvedOrderSource;
        cart.items[existingFreeIdx].quantity = incomingQty;
        cart.items[existingFreeIdx].updatedAt = nowIso;
      } else {
        cart.items.unshift(stripCartItemHeavyFields(withCartDispatch({
          ...product,
          order_source: resolvedOrderSource,
          orderSource: resolvedOrderSource,
          quantity: incomingQty,
          variantInStock: Boolean(productInStock),
          addedAt: nowIso,
          updatedAt: nowIso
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
          updatedAt: nowIso,
        }, true);

        if (!product.fromCart) {
          if (mtoIndex > -1) {
            cart.items[mtoIndex] = withCartDispatch({
              ...cart.items[mtoIndex],
              quantity: Number(cart.items[mtoIndex].quantity || 1) + incomingQty,
              order_source: resolvedOrderSource,
              orderSource: resolvedOrderSource,
              updatedAt: nowIso,
            }, false);
          } else {
            const mtoItem = stripCartItemHeavyFields(withCartDispatch({
              ...product,
              variantInStock: true,
              order_source: resolvedOrderSource,
              orderSource: resolvedOrderSource,
              quantity: incomingQty,
              addedAt: nowIso,
              updatedAt: nowIso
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
          addedAt: nowIso,
          updatedAt: nowIso
        }, true));
        cart.items.unshift(inStockItem);

        // Any quantity beyond 1 splits into a separate Made to Order item
        if (incomingQty > 1) {
          const extraMtoQty = incomingQty - 1;
          const currentMtoIdx = cart.items.findIndex(i =>
            normalizeVariantId(i.variantId) === targetVid && (i.inStock === false || i.inStock === "false")
          );
          if (currentMtoIdx > -1) {
            cart.items[currentMtoIdx] = withCartDispatch({
              ...cart.items[currentMtoIdx],
              quantity: Number(cart.items[currentMtoIdx].quantity || 1) + extraMtoQty,
              updatedAt: nowIso,
            }, false);
          } else {
            const mtoItem = stripCartItemHeavyFields(withCartDispatch({
              ...product,
              variantInStock: true,
              order_source: resolvedOrderSource,
              orderSource: resolvedOrderSource,
              quantity: extraMtoQty,
              addedAt: nowIso,
              updatedAt: nowIso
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
          updatedAt: nowIso,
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
          addedAt: nowIso,
          updatedAt: nowIso
        }, false)));
      }
    }

    syncInsuranceQuantity(cart);
    await syncFreeGiftQuantity(cart);

    // Recalculate totals
    cart.totalAmount = computeCartTotal(cart.items);
    cart.totalQuantity = computeCartQty(cart.items);
    cart.updatedAt = new Date();
    cart.context = context;

    if (source) cart.source = source;

    if (cart.id) {
      cart = await prisma.cart.update({
        where: { id: cart.id },
        data: {
          userId: cart.userId || uid || null,
          items: cart.items,
          totalAmount: cart.totalAmount,
          totalQuantity: cart.totalQuantity,
          context: cart.context,
          source: cart.source,
          updatedAt: new Date()
        }
      });
    } else {
      cart = await prisma.cart.create({
        data: {
          userId: uid || null,
          sessionId: sid || null,
          context: cart.context,
          source: cart.source || 'web',
          items: cart.items,
          totalAmount: cart.totalAmount,
          totalQuantity: cart.totalQuantity
        }
      });
    }

    if (uid) {
      await deleteDuplicateUserCarts(uid, context, cart.id);
      if (targetVid) await clearRemovedVariants({ userId: uid, variantIds: [targetVid] });
    }
    await waitForMirror(mirrorCartToWebsite({ userId: uid, items: cart?.items, context }));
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
    const uid = normalizeUserId(userId);
    const sid = normalizeUserId(sessionId);
    if (!uid && !sid) return reply.code(400).send({ error: 'Identity required' });

    let targetVid = normalizeVariantId(variantId);
    // Same stock rule as formatCartForFrontend, so the line the app shows is the line we remove.
    let targetInStock = inStock === undefined || inStock === null ? undefined : isLineInStock(inStock);

    // lineId format from formatCartForFrontend: `${variantId}_instock` | `${variantId}_mto`
    if (lineId) {
      const m = String(lineId).match(/^(.*)_(instock|mto)$/);
      if (m) {
        if (!targetVid) targetVid = normalizeVariantId(m[1]);
        if (targetInStock === undefined) targetInStock = m[2] === 'instock';
      }
    }
    if (!targetVid) return reply.code(400).send({ error: 'variantId is required' });

    try {
      // Merge guest + user carts first (exactly like /get) so we never edit a stale duplicate.
      if (uid && sid) {
        try {
          await mergeCartsIfNeeded(uid, sid, context);
        } catch (e) {
          console.error("Cart remove merge error:", e.message);
        }
      }

      // Remove the line from every cart row belonging to this identity (duplicate rows
      // with numeric vs gid user ids, or a leftover guest cart, would otherwise bring it back).
      const carts = await prisma.cart.findMany({ where: buildCartQuery(uid, sid, context), orderBy: { updatedAt: 'desc' } });
      const removedItems = [];

      for (const row of carts) {
        let items = typeof row.items === 'string' ? JSON.parse(row.items) : row.items;
        if (!Array.isArray(items)) items = [];
        if (!items.some(i => normalizeVariantId(i.variantId) === targetVid)) continue;

        let nextItems;
        if (targetInStock !== undefined) {
          nextItems = items.filter(i => !(normalizeVariantId(i.variantId) === targetVid && isLineInStock(i.inStock) === targetInStock));
          // Stored stock flag drifted from what the app displayed → remove by variant.
          if (nextItems.length === items.length) {
            nextItems = items.filter(i => normalizeVariantId(i.variantId) !== targetVid);
          }
        } else {
          nextItems = items.filter(i => normalizeVariantId(i.variantId) !== targetVid);
        }

        const removedSet = new Set(nextItems);
        for (const item of items) {
          if (!removedSet.has(item) && normalizeVariantId(item.variantId) === targetVid) {
            removedItems.push(item);
          }
        }

        const working = { ...row, items: nextItems };
        syncInsuranceQuantity(working);
        await syncFreeGiftQuantity(working);
        const totalAmount = computeCartTotal(working.items);
        const totalQuantity = computeCartQty(working.items);

        await prisma.cart.update({
          where: { id: row.id },
          data: { items: working.items, totalAmount, totalQuantity, updatedAt: new Date() },
        });
      }

      const cart = await resolveIdentityCart(uid, sid, context);
      if (uid && cart?.id) {
        await deleteDuplicateUserCarts(uid, context, cart.id);
      }

      const remainingItems = Array.isArray(cart?.items)
        ? cart.items
        : typeof cart?.items === 'string'
          ? JSON.parse(cart.items)
          : [];
      const remainingHasVariant = Array.isArray(remainingItems) && remainingItems.some(i => normalizeVariantId(i.variantId) === targetVid);
      const extraRemovedVariantIds = uid && !remainingHasVariant ? [targetVid] : [];

      if (uid && !remainingHasVariant) {
        await recordRemovedVariants({
          userId: uid,
          removedItems,
          removedVariantIds: [targetVid],
        });
      }

      // Wait briefly so the website MongoDB document reflects this deletion before the response returns.
      await waitForMirror(
        mirrorCartToWebsite({
          userId: uid,
          items: remainingItems || [],
          context,
          extraRemovedVariantIds,
        })
      );
      return reply.send(formatCartForFrontend(cart || { items: [], totalAmount: 0, totalQuantity: 0, context }));
    } catch (err) {
      console.error("Cart remove error:", err);
      return reply.code(500).send({ error: "Failed to remove item from cart" });
    }
  });

  // POST /api/cart/update
  fastify.post('/update', async (request, reply) => {
    const { userId, sessionId, currentVariantId, nextVariantId, quantity, size, color, image, price, finalPrice, compareAtPrice, comparePrice, variantTitle, inStock, currentInStock, sku, goldWeight, diamondTotalPcs, diamondCarat, leadTime, estDelivery, shippingDate, orderStatus, context = 'storefront', source } = request.body || {};
    const uid = normalizeUserId(userId);
    const sid = normalizeUserId(sessionId);
    if (!uid && !sid) return reply.code(400).send({ error: 'Identity required' });

    const cart = await resolveIdentityCart(uid, sid, context);

    if (cart) {
      if (typeof cart.items === 'string') cart.items = JSON.parse(cart.items);
      if (!Array.isArray(cart.items)) cart.items = [];

      const isBoolTrue = (v) => v === true || v === "true" || v === 1 || v === "1";
      const targetVid = normalizeVariantId(currentVariantId);
      const nowIso = new Date().toISOString();
      const itemIndex = cart.items.findIndex(i => {
        const matchVid = normalizeVariantId(i.variantId) === targetVid;
        if (currentInStock !== undefined) {
           const itemInStock = i.inStock !== undefined ? isBoolTrue(i.inStock) : true;
           const targetInStock = isBoolTrue(currentInStock);
           return matchVid && itemInStock === targetInStock;
        }
        return matchVid;
      });

      let extraRemovedVariantIds = [];
      let swappedOutItemSnapshot = null;
      let effectiveNextVid = targetVid;
      let variantChanged = false;

      if (itemIndex > -1) {
        let currentItem = cart.items[itemIndex];
        swappedOutItemSnapshot = { ...currentItem };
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

        effectiveNextVid = normalizeVariantId(fNextVid || currentItem.variantId);
        variantChanged = effectiveNextVid !== targetVid;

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
        currentItem.updatedAt = nowIso;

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
            normalizeVariantId(i.variantId) === effectiveNextVid &&
            (i.inStock === undefined || isBoolTrue(i.inStock))
          );
          const otherMtoIdx = cart.items.findIndex((i, idx) =>
            idx !== itemIndex &&
            normalizeVariantId(i.variantId) === effectiveNextVid &&
            (i.inStock === false || i.inStock === "false")
          );

          if (!variantChanged && wasItemInStock) {
            // Keep 1 unit In-Stock on this line; any excess qty > 1 becomes a separate Made to Order item
            currentItem = withCartDispatch({
              ...currentItem,
              variantInStock: true,
              quantity: 1,
              updatedAt: nowIso,
            }, true);
            cart.items[itemIndex] = stripCartItemHeavyFields(currentItem);

            if (newQty > 1) {
              const extraMtoQty = newQty - 1;
              if (otherMtoIdx > -1) {
                cart.items[otherMtoIdx] = withCartDispatch({
                  ...cart.items[otherMtoIdx],
                  quantity: Number(cart.items[otherMtoIdx].quantity || 1) + extraMtoQty,
                  updatedAt: nowIso,
                }, false);
              } else {
                const mtoClone = stripCartItemHeavyFields(withCartDispatch({
                  ...currentItem,
                  variantInStock: true,
                  quantity: extraMtoQty,
                  addedAt: nowIso,
                  updatedAt: nowIso
                }, false));
                cart.items.splice(itemIndex, 0, mtoClone);
              }
            }
          } else if (!variantChanged && !wasItemInStock) {
            // Editing an existing Made to Order line
            currentItem = withCartDispatch({
              ...currentItem,
              quantity: newQty,
              updatedAt: nowIso,
            }, false);
            cart.items[itemIndex] = stripCartItemHeavyFields(currentItem);
          } else {
            // Variant / size changed
            if (variantHasStock && otherInStockIdx === -1) {
              currentItem = withCartDispatch({
                ...currentItem,
                variantInStock: true,
                quantity: 1,
                updatedAt: nowIso,
              }, true);
              cart.items[itemIndex] = stripCartItemHeavyFields(currentItem);

              if (newQty > 1) {
                const extraMtoQty = newQty - 1;
                if (otherMtoIdx > -1) {
                  cart.items[otherMtoIdx] = withCartDispatch({
                    ...cart.items[otherMtoIdx],
                    quantity: Number(cart.items[otherMtoIdx].quantity || 1) + extraMtoQty,
                    updatedAt: nowIso,
                  }, false);
                } else {
                  const mtoClone = stripCartItemHeavyFields(withCartDispatch({
                    ...currentItem,
                    variantInStock: true,
                    quantity: extraMtoQty,
                    addedAt: nowIso,
                    updatedAt: nowIso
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
                  updatedAt: nowIso,
                }, false);
                cart.items.splice(itemIndex, 1);
              } else {
                currentItem = withCartDispatch({
                  ...currentItem,
                  variantInStock: Boolean(variantHasStock),
                  quantity: newQty,
                  updatedAt: nowIso,
                }, false);
                cart.items[itemIndex] = stripCartItemHeavyFields(currentItem);
              }
            }
          }
        }
      }

      syncInsuranceQuantity(cart);
      await syncFreeGiftQuantity(cart);

      cart.totalAmount = computeCartTotal(cart.items);
      cart.totalQuantity = computeCartQty(cart.items);
      cart.updatedAt = new Date();
      if (source) cart.source = source;
      await prisma.cart.update({ where: { id: cart.id }, data: { items: cart.items, totalAmount: cart.totalAmount, totalQuantity: cart.totalQuantity, source: cart.source, updatedAt: new Date() } });

      if (uid) {
        await deleteDuplicateUserCarts(uid, context, cart.id);
        if (variantChanged && targetVid) {
          const stillHasOld = cart.items.some(i => normalizeVariantId(i.variantId) === targetVid);
          if (!stillHasOld) {
            extraRemovedVariantIds = [targetVid];
            await recordRemovedVariants({
              userId: uid,
              removedItems: swappedOutItemSnapshot ? [swappedOutItemSnapshot] : [],
              removedVariantIds: [targetVid],
            });
          }
        }
        if (effectiveNextVid) {
          await clearRemovedVariants({ userId: uid, variantIds: [effectiveNextVid] });
        }
      }

      await waitForMirror(
        mirrorCartToWebsite({ userId: uid, items: cart.items, context, extraRemovedVariantIds })
      );
    }

    return reply.send(formatCartForFrontend(cart || { items: [], totalAmount: 0, totalQuantity: 0, context }));
  });

  // POST /api/cart/sync
  fastify.post('/sync', async (request, reply) => {
    const { userId, sessionId, items, context = 'storefront', source } = request.body || {};
    const uid = normalizeUserId(userId);
    const sid = normalizeUserId(sessionId);
    if (!uid && !sid) return reply.code(400).send({ error: 'Identity required' });
    if (!Array.isArray(items)) return reply.code(400).send({ error: 'Items array is required' });

    let cart = await resolveIdentityCart(uid, sid, context);

    if (!cart) {
      cart = {
        userId: uid || undefined,
        sessionId: sid || undefined,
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

    const nowIso = new Date().toISOString();
    const incomingItemsMapped = items.map(incomingItem => {
      const incVid = normalizeVariantId(incomingItem.variantId);
      const existing = cart.items.find(i => {
        if (!i.variantId || !incomingItem.variantId) return false;
        const matchVid = normalizeVariantId(i.variantId) === incVid;
        if (incomingItem.inStock !== undefined && matchVid) {
          const itemInStock = isLineInStock(i.inStock);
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
        addedAt: existing?.addedAt || nowIso,
        updatedAt: nowIso,
      });
    });

    const existingItemsToKeep = (cart.items || []).filter(existing => {
      return !items.some(inc => {
        if (!inc.variantId || !existing.variantId) return false;
        return normalizeVariantId(inc.variantId) === normalizeVariantId(existing.variantId);
      });
    });

    cart.items = [...incomingItemsMapped, ...existingItemsToKeep.map(stripCartItemHeavyFields)];

    syncInsuranceQuantity(cart);
    await syncFreeGiftQuantity(cart);

    cart.totalAmount = computeCartTotal(cart.items);
    cart.totalQuantity = computeCartQty(cart.items);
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
          userId: uid || null,
          sessionId: sid || null,
          context: cart.context,
          source: cart.source || 'web',
          items: cart.items,
          totalAmount: cart.totalAmount,
          totalQuantity: cart.totalQuantity
        }
      });
    }

    if (uid) {
      await deleteDuplicateUserCarts(uid, context, cart.id);
      const syncedVids = items.map(i => normalizeVariantId(i.variantId)).filter(Boolean);
      if (syncedVids.length > 0) await clearRemovedVariants({ userId: uid, variantIds: syncedVids });
    }
    await waitForMirror(mirrorCartToWebsite({ userId: uid, items: cart?.items, context }));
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
  fastify.post('/clear', async (req, reply) => {
    try {
      const { userId, sessionId, context = 'storefront' } = req.body || {};
      const uid = normalizeUserId(userId);
      const sid = normalizeUserId(sessionId);
      if (!uid && !sid) return reply.code(400).send({ error: 'Identity required' });

      const query = buildCartQuery(uid, sid, context);
      const carts = await prisma.cart.findMany({ where: query });
      const existingItems = [];
      for (const row of carts) {
        const items = typeof row.items === 'string' ? JSON.parse(row.items) : row.items;
        if (Array.isArray(items)) existingItems.push(...items);
      }

      if (carts.length > 0) {
        await prisma.cart.updateMany({
          where: { id: { in: carts.map(c => c.id) } },
          data: { items: [], totalQuantity: 0, totalAmount: 0, updatedAt: new Date() },
        });
      }
      if (uid) {
        await recordCartCleared({ userId: uid, items: existingItems });
      }
      await waitForMirror(mirrorCartToWebsite({ userId: uid, items: [], context }));
      return { success: true };
    } catch (error) {
      return reply.code(500).send({ error: 'Failed to clear cart' });
    }
  });
}
