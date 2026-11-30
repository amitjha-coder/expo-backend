import { prisma } from '../utils/prisma.js';
import crypto from 'crypto';
import { shopifyAdminFetch } from '../utils/shopify.js';
import { buildCartLookup, normalizeUserId } from '../utils/cartIdentity.js';
import { isWebsiteCartSnapshotStale, mirrorCartToWebsite } from '../utils/websiteCartMirror.js';
import { clearRemovedVariants, reconcileWebsiteSyncItems } from '../utils/cartSyncState.js';

export default async function internalSyncRoutes(fastify, options) {
  
  // 1. Sync Cart
  fastify.post('/cart', async (request, reply) => {
    try {
      const { id, userId, sessionId, context, source = 'website', items, metadata, cartUpdatedAt } = request.body || {};
      const normalizedUserId = normalizeUserId(userId);
      const normalizedSessionId = sessionId ? String(sessionId).trim() : null;
      const targetContext = context || 'storefront';

      // An out-of-date website snapshot would undo a newer app change (e.g. re-add a line
      // the shopper just removed in the app), so it is acknowledged but not applied.
      if (normalizedUserId && cartUpdatedAt && await isWebsiteCartSnapshotStale({ userId: normalizedUserId, cartUpdatedAt })) {
        return reply.send({ success: true, skipped: 'stale' });
      }

      // Resolve existing row(s) across both numeric and gid customer IDs so website syncs
      // never spawn duplicate carts alongside the mobile app's cart.
      let matchingCarts = [];
      if (normalizedUserId) {
        const userWhere = { ...buildCartLookup({ userId: normalizedUserId }), context: targetContext };
        matchingCarts = await prisma.cart.findMany({ where: userWhere, orderBy: { updatedAt: 'desc' } });
      }
      if (matchingCarts.length === 0 && normalizedSessionId) {
        const sessionWhere = normalizedUserId
          ? { sessionId: normalizedSessionId, context: targetContext }
          : { sessionId: normalizedSessionId, userId: null, context: targetContext };
        matchingCarts = await prisma.cart.findMany({ where: sessionWhere, orderBy: { updatedAt: 'desc' } });
      }
      let existingCart = matchingCarts[0] || null;
      if (!existingCart && id) {
        existingCart = await prisma.cart.findUnique({ where: { id } });
      }

      const rawExistingItems = existingCart?.items
        ? (typeof existingCart.items === 'string' ? JSON.parse(existingCart.items) : existingCart.items)
        : [];

      const reconciled = await reconcileWebsiteSyncItems({
        userId: normalizedUserId,
        incomingItems: Array.isArray(items) ? items : [],
        existingItems: Array.isArray(rawExistingItems) ? rawExistingItems : [],
        context: targetContext,
      });

      if (reconciled.unblockedVariantIds.length > 0 && normalizedUserId) {
        await clearRemovedVariants({ userId: normalizedUserId, variantIds: reconciled.unblockedVariantIds });
      }

      const payload = {
        userId: existingCart?.userId || normalizedUserId,
        sessionId: normalizedSessionId ?? existingCart?.sessionId ?? null,
        context: targetContext,
        source,
        items: reconciled.items,
        totalAmount: reconciled.totalAmount,
        totalQuantity: reconciled.totalQuantity,
        metadata: metadata || {}
      };

      let cart;
      if (existingCart) {
        cart = await prisma.cart.update({
          where: { id: existingCart.id },
          data: payload
        });
        if (normalizedUserId && matchingCarts.length > 1) {
          const duplicateIds = matchingCarts.slice(1).map((c) => c.id);
          await prisma.cart.deleteMany({ where: { id: { in: duplicateIds } } }).catch(() => {});
        }
      } else {
        cart = await prisma.cart.create({
          data: {
            id: id || crypto.randomUUID(),
            ...payload
          }
        });
      }

      // If the un-updated website auto-healed app-removed lines back into MongoDB, strip
      // them back out of MongoDB too so both databases stay aligned.
      if (reconciled.droppedAppRemoved && normalizedUserId) {
        mirrorCartToWebsite({ userId: normalizedUserId, items: reconciled.items, context: targetContext });
      }

      return reply.send({ success: true, cart });
    } catch (error) {
      fastify.log.error("Sync Cart Error:", error);
      return reply.status(500).send({ error: "Failed to sync cart to Postgres" });
    }
  });

  // 2. Sync Wishlist
  fastify.post('/wishlist', async (request, reply) => {
    try {
      const { userId, sessionId, productId, variantId, action, metadata } = request.body;
      
      if (!productId) return reply.status(400).send({ error: "productId required" });

      if (action === 'remove') {
         const deleteWhere = {
           productId,
           OR: [
             userId ? { userId } : { id: -1 },
             sessionId ? { sessionId } : { id: -1 }
           ]
         };
         if (variantId) {
           deleteWhere.variantId = variantId;
         }

         await prisma.wishlist.deleteMany({
           where: deleteWhere
         });
      } else {
         // Add
         const existing = await prisma.wishlist.findFirst({
           where: {
             productId,
             variantId: variantId || null,
             OR: [
               userId ? { userId } : { id: -1 },
               sessionId ? { sessionId } : { id: -1 }
             ]
           }
         });

         if (!existing) {
           await prisma.wishlist.create({
             data: {
               userId,
               sessionId,
               productId,
               variantId,
               metadata: metadata || {}
             }
           });
         }
      }
      return reply.send({ success: true });
    } catch (error) {
      fastify.log.error("Sync Wishlist Error:", error);
      return reply.status(500).send({ error: "Failed to sync wishlist to Postgres" });
    }
  });

  // 3. Sync Activity (Analytics Event)
  fastify.post('/activity', async (request, reply) => {
    try {
      const { event, page, sessionId, anonymousId, customerId, productId, variantId, productTitle, price, quantity, metadata } = request.body;
      
      if (!event || !sessionId) return reply.status(400).send({ error: "event and sessionId required" });

      let resolvedCustomerId = customerId;

      if (!resolvedCustomerId && metadata?.email && metadata.email.trim()) {
        try {
          const data = await shopifyAdminFetch(`
            query { customers(first: 1, query: "email:${metadata.email.trim()}") { edges { node { id } } } }
          `);
          const fetchedId = data.customers?.edges?.[0]?.node?.id;
          if (fetchedId) {
            resolvedCustomerId = String(fetchedId).replace("gid://shopify/Customer/", "");
          }
        } catch (e) {
          fastify.log.error("InternalSync Shopify email lookup failed:", e.message);
        }
      }

      // Upsert Session first just in case
      let session = await prisma.analyticsSession.findUnique({ where: { sessionId } });
      if (!session) {
        session = await prisma.analyticsSession.create({
          data: {
            sessionId,
            anonymousId: anonymousId || sessionId,
            customerId: resolvedCustomerId,
            landingPage: page || 'unknown',
          }
        });
      } else if (resolvedCustomerId && !session.customerId) {
        session = await prisma.analyticsSession.update({
          where: { sessionId },
          data: { customerId: resolvedCustomerId }
        });
      }

      await prisma.analyticsEvent.create({
        data: {
          sessionId,
          anonymousId: anonymousId || sessionId,
          customerId: resolvedCustomerId,
          event,
          page: page || 'unknown',
          productId,
          variantId,
          productTitle,
          price,
          quantity,
          metadata: metadata || { source: 'website' }
        }
      });
      
      return reply.send({ success: true });
    } catch (error) {
      fastify.log.error("Sync Activity Error:", error);
      return reply.status(500).send({ error: "Failed to sync activity to Postgres" });
    }
  });

  // 4. Sync Order/Payment
  fastify.post('/payment', async (request, reply) => {
    try {
      const { shopifyOrderId, customerId, userId, sessionId, email, totalAmount, status, paymentStatus, items, customer, source = 'website' } = request.body;
      
      // Upsert Order
      if (shopifyOrderId) {
        const existing = await prisma.order.findFirst({ where: { shopifyOrderId } });
        if (existing) {
          await prisma.order.update({
            where: { id: existing.id },
            data: { paymentStatus, status, totalAmount, items, customer }
          });
        } else {
          await prisma.order.create({
            data: {
              shopifyOrderId,
              customerId,
              userId,
              sessionId,
              email,
              totalAmount,
              status,
              paymentStatus,
              items,
              customer,
            }
          });
        }
      }
      return reply.send({ success: true });
    } catch (error) {
      fastify.log.error("Sync Payment Error:", error);
      return reply.status(500).send({ error: "Failed to sync payment to Postgres" });
    }
  });
}
