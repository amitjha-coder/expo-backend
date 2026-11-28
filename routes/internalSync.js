import { prisma } from '../utils/prisma.js';
import crypto from 'crypto';
import { shopifyAdminFetch } from '../utils/shopify.js';
import { isWebsiteCartSnapshotStale } from '../utils/websiteCartMirror.js';

export default async function internalSyncRoutes(fastify, options) {
  
  // 1. Sync Cart
  fastify.post('/cart', async (request, reply) => {
    try {
      const { id, userId, sessionId, context, source = 'website', items, totalAmount, totalQuantity, metadata, cartUpdatedAt } = request.body;

      // An out-of-date website snapshot would undo a newer app change (e.g. re-add a line
      // the shopper just removed in the app), so it is acknowledged but not applied.
      if (userId && cartUpdatedAt && await isWebsiteCartSnapshotStale({ userId, cartUpdatedAt })) {
        return reply.send({ success: true, skipped: 'stale' });
      }

      const payload = {
        userId,
        sessionId,
        context: context || 'storefront',
        source,
        items: items || [],
        totalAmount: totalAmount || 0,
        totalQuantity: totalQuantity || 0,
        metadata: metadata || {}
      };

      // Try to update existing or create new
      let existingCart;
      if (sessionId && !userId) {
         existingCart = await prisma.cart.findFirst({ where: { sessionId, context: payload.context } });
      } else if (userId) {
         existingCart = await prisma.cart.findFirst({ where: { userId, context: payload.context } });
      } else if (id) {
         existingCart = await prisma.cart.findUnique({ where: { id } });
      }

      let cart;
      if (existingCart) {
        cart = await prisma.cart.update({
          where: { id: existingCart.id },
          data: payload
        });
      } else {
        cart = await prisma.cart.create({
          data: {
            id: id || crypto.randomUUID(),
            ...payload
          }
        });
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
