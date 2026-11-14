import { prisma } from '../utils/prisma.js';
import { shopifyAdminFetch } from '../utils/shopify.js';

export default async function searchAnalyticsRoute(fastify) {
  // START SEARCH
  fastify.post("/start", async (request, reply) => {
    try {
      const { customerId, anonymousId, sessionId, query, resultsCount } = request.body;
      
      const normalizedQuery = (query || "").toLowerCase().replace(/\s+/g, " ").trim();
      
      // Generate unique search context ID
      const searchId = `search_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      
      const safeCustomerId = customerId ? String(customerId) : null;
      const safeAnonymousId = anonymousId ? String(anonymousId) : null;
      
      const session = await prisma.searchSession.create({
        data: {
          searchId,
          customerId: safeCustomerId,
          anonymousId: safeAnonymousId,
          sessionId: sessionId ? String(sessionId) : null,
          query: query || "",
          normalizedQuery,
          resultsCount: parseInt(resultsCount, 10) || 0,
          status: "ACTIVE"
        }
      });
      
      return { success: true, searchId: session.searchId };
    } catch (error) {
      request.log.error(error);
      return reply.status(500).send({ error: "Failed to start search session" });
    }
  });

  // RECORD EVENT
  fastify.post("/event", async (request, reply) => {
    try {
      const { searchId, eventType, customerId, anonymousId, sessionId, productId, variantId, metadata } = request.body;
      
      if (!searchId || !eventType) {
        return reply.status(400).send({ error: "Missing required fields" });
      }

      const session = await prisma.searchSession.findUnique({
        where: { searchId }
      });

      if (!session) {
        return reply.status(404).send({ error: "Search session not found" });
      }

      // 1. String Type Safety & Login Mid-Funnel
      const safeCustomerId = customerId ? String(customerId) : session.customerId;
      const safeAnonymousId = anonymousId ? String(anonymousId) : session.anonymousId;

      // Check if user logged in mid-funnel
      let midFunnelLogin = false;
      if (safeCustomerId && safeCustomerId !== session.customerId) {
        midFunnelLogin = true;
      }

      // 2. Idempotency Locks
      if (eventType === 'PRODUCT_VIEW' && productId) {
        const fiveMinsAgo = new Date(Date.now() - 5 * 60 * 1000);
        const existingView = await prisma.searchEvent.findFirst({
          where: { searchId, eventType: 'PRODUCT_VIEW', productId, timestamp: { gte: fiveMinsAgo } }
        });
        if (existingView) {
          return { success: true, message: "Duplicate view ignored (5-minute lock)" };
        }
      }

      if (eventType === 'ADD_TO_CART' && productId) {
        const tenSecsAgo = new Date(Date.now() - 10 * 1000);
        const existingCart = await prisma.searchEvent.findFirst({
          where: { searchId, eventType: 'ADD_TO_CART', productId, timestamp: { gte: tenSecsAgo } }
        });
        if (existingCart) {
          return { success: true, message: "Duplicate cart ignored (10-second lock)" };
        }
      }

      if (eventType === 'BEGIN_CHECKOUT' || eventType === 'PURCHASE') {
        const existing = await prisma.searchEvent.findFirst({
          where: { searchId, eventType }
        });
        if (existing) {
           return { success: true, message: "Event already recorded" };
        }
      }

      const event = await prisma.searchEvent.create({
        data: {
          searchId,
          eventType,
          customerId: safeCustomerId,
          anonymousId: safeAnonymousId,
          sessionId: sessionId || session.sessionId,
          productId: productId || null,
          variantId: variantId || null,
          metadata: metadata || null,
        }
      });

      // Update session metrics
      const updateData = { lastActivityAt: new Date() };
      
      if (midFunnelLogin) {
        updateData.customerId = safeCustomerId;
      }
      
      if (eventType === "PRODUCT_CLICK") {
        updateData.productClickCount = { increment: 1 };
        if (!session.firstProductId) updateData.firstProductId = productId;
        updateData.lastProductId = productId;
      } else if (eventType === "PRODUCT_VIEW") {
        updateData.productViewCount = { increment: 1 };
      } else if (eventType === "ADD_TO_CART") {
        updateData.addToCartCount = { increment: 1 };
      } else if (eventType === "BEGIN_CHECKOUT") {
        updateData.checkoutCount = { increment: 1 };
      } else if (eventType === "PURCHASE") {
        updateData.purchaseCount = { increment: 1 };
        updateData.converted = true;
        updateData.conversionType = "PURCHASE";
        updateData.completedAt = new Date();
        updateData.status = "CONVERTED";
      }

      await prisma.searchSession.update({
        where: { searchId },
        data: updateData
      });

      return { success: true, eventId: event.id };
    } catch (error) {
      request.log.error(error);
      return reply.status(500).send({ error: "Failed to record search event" });
    }
  });

  // GET USER SEARCHES
  fastify.get("/user/:customerId", async (request, reply) => {
    try {
      const { customerId } = request.params;
      const { startDate, endDate } = request.query;

      const rawId = String(customerId).trim();
      const cleanNumericId = rawId.replace("gid://shopify/Customer/", "");
      const gid = `gid://shopify/Customer/${cleanNumericId}`;

      const whereClause = {
        OR: [
          { customerId: rawId },
          { customerId: cleanNumericId },
          { customerId: gid },
          { anonymousId: rawId },
          { sessionId: rawId }
        ]
      };

      if (startDate && endDate) {
        whereClause.createdAt = {
          gte: new Date(startDate),
          lte: new Date(new Date(endDate).setHours(23, 59, 59, 999))
        };
      }

      const sessions = await prisma.searchSession.findMany({
        where: whereClause,
        orderBy: { createdAt: 'desc' },
        include: {
          events: {
            orderBy: { timestamp: 'asc' }
          }
        }
      });

      // Enrich events with Product titles and handles
      const queryProductIds = new Set();
      const queryVariantIds = new Set();
      sessions.forEach(s => s.events?.forEach(e => {
        if (e.productId) {
          const pId = e.productId.replace("gid://shopify/Product/", "").replace("gid://shopify/ProductVariant/", "");
          queryProductIds.add(pId);
          queryProductIds.add(`gid://shopify/Product/${pId}`);
          queryVariantIds.add(pId);
          queryVariantIds.add(`gid://shopify/ProductVariant/${pId}`);
        }
      }));

      let productMap = {};
      if (queryProductIds.size > 0) {
        const products = await prisma.product.findMany({
          where: { shopifyId: { in: Array.from(queryProductIds) } },
          select: { shopifyId: true, title: true, handle: true }
        });
        products.forEach(p => { 
          productMap[p.shopifyId] = p; 
          productMap[p.shopifyId.replace("gid://shopify/Product/", "")] = p;
        });

        const variants = await prisma.variant.findMany({
          where: { id: { in: Array.from(queryVariantIds) } },
          include: { product: { select: { shopifyId: true, title: true, handle: true } } }
        });
        variants.forEach(v => {
          if (v.product) {
            productMap[v.id] = v.product;
            productMap[v.id.replace("gid://shopify/ProductVariant/", "")] = v.product;
          }
        });
      }

      const enrichedSessions = sessions.map(session => ({
        ...session,
        events: (session.events || []).map(ev => {
          let product = null;
          if (ev.productId) {
            const pId = ev.productId.replace("gid://shopify/Product/", "").replace("gid://shopify/ProductVariant/", "");
            product = productMap[ev.productId] || productMap[pId] || productMap[`gid://shopify/Product/${pId}`] || productMap[`gid://shopify/ProductVariant/${pId}`];
          }
          return {
            ...ev,
            productTitle: product ? product.title : null,
            productHandle: product ? product.handle : null
          };
        })
      }));

      return { success: true, sessions: enrichedSessions };
    } catch (error) {
      request.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch user searches" });
    }
  });

  // GET SEARCH FUNNEL
  fastify.get("/:searchId", async (request, reply) => {
    try {
      const { searchId } = request.params;
      const session = await prisma.searchSession.findUnique({
        where: { searchId },
        include: { 
          events: {
            orderBy: { timestamp: 'asc' }
          } 
        }
      });
      
      if (!session) return reply.status(404).send({ error: "Search not found" });
      
      return { success: true, session };
    } catch (error) {
      request.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch search funnel" });
    }
  });

  // GET UNIQUE USERS
  fastify.get("/users", async (request, reply) => {
    try {
       const { startDate, endDate } = request.query;
       
       const whereClause = {};
       if (startDate && endDate) {
         whereClause.lastActivityAt = {
           gte: new Date(startDate),
           lte: new Date(new Date(endDate).setHours(23, 59, 59, 999)) // Include the whole end day
         };
       }

       const allSessions = await prisma.searchSession.findMany({
         where: whereClause,
         orderBy: { lastActivityAt: 'desc' },
       });
       
       const usersMap = {};
       const customerIds = new Set();
       const anonToCustomerMap = {};
       
       // Pass 1: Identify which anonymous session IDs belong to which customers
       for (const session of allSessions) {
         if (session.anonymousId && session.customerId) {
           anonToCustomerMap[session.anonymousId] = session.customerId;
         }
       }
       
       // Pass 2: Group sessions using the resolved customer identity
       for (const session of allSessions) {
         const resolvedCustomerId = session.customerId || (session.anonymousId ? anonToCustomerMap[session.anonymousId] : null);
         const id = resolvedCustomerId || session.anonymousId || "guest";
         const type = resolvedCustomerId ? "Customer" : "Guest";
         
         if (resolvedCustomerId) {
           customerIds.add(resolvedCustomerId);
         }
         
         if (!usersMap[id]) {
           usersMap[id] = { 
             id, 
             type, 
             searches: 0, 
             lastActive: session.lastActivityAt, 
             details: null, 
             sessionId: session.anonymousId ? session.anonymousId : (session.sessionId || "unknown")
           };
         }
         
         if (new Date(session.lastActivityAt) > new Date(usersMap[id].lastActive)) {
           usersMap[id].lastActive = session.lastActivityAt;
         }
         
         usersMap[id].searches += 1;
       }
       
       const customerMap = {};
       if (customerIds.size > 0) {
         const gids = Array.from(customerIds).map(id => {
           const strId = String(id).trim();
           return strId.includes("gid://shopify/Customer/") ? strId : `gid://shopify/Customer/${strId}`;
         });

         try {
           const data = await shopifyAdminFetch(`
             query getCustomers($ids: [ID!]!) {
               nodes(ids: $ids) {
                 ... on Customer {
                   id
                   firstName
                   lastName
                   email
                   phone
                 }
               }
             }
           `, { ids: gids });

           if (data && data.nodes) {
             data.nodes.forEach(node => {
               if (node) {
                 const numericId = node.id.replace("gid://shopify/Customer/", "");
                 customerMap[numericId] = node;
                 customerMap[node.id] = node;
               }
             });
           }
         } catch (err) {
           request.log.error("Failed to fetch customer details:", err);
         }
       }
       
       const users = Object.values(usersMap).map(u => {
         if (u.type === "Customer" && customerMap[u.id]) {
           u.details = customerMap[u.id];
         }
         return u;
       });
       
       return { success: true, users };
    } catch(err) {
       request.log.error(err);
       return reply.status(500).send({error: "Failed to fetch users"});
    }
  });

  // GET AGGREGATE STATS
  fastify.get("/stats", async (request, reply) => {
    try {
      const { startDate, endDate, limit } = request.query;
      const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 10000);
      
      const whereClause = {};
      if (startDate && endDate) {
        whereClause.createdAt = {
          gte: new Date(startDate),
          lte: new Date(new Date(endDate).setHours(23, 59, 59, 999))
        };
      }

      // Basic aggregate stats for the dashboard
      const totalSearches = await prisma.searchSession.count({ where: whereClause });
      const convertedSearches = await prisma.searchSession.count({ where: { ...whereClause, converted: true } });
      const zeroResultSearches = await prisma.searchSession.count({ where: { ...whereClause, resultsCount: 0 } });
      
      const eventAggregations = await prisma.searchSession.aggregate({
        where: whereClause,
        _sum: {
          productClickCount: true,
          productViewCount: true,
          addToCartCount: true,
          checkoutCount: true
        }
      });
      
      const recentSessions = await prisma.searchSession.findMany({
        where: whereClause,
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: {
          events: {
            orderBy: { timestamp: 'asc' }
          }
        }
      });
      
      const anonToCustomerMap = {};
      const anonIdsInRecent = recentSessions.map(s => s.anonymousId).filter(Boolean);
      if (anonIdsInRecent.length > 0) {
        const resolvingSessions = await prisma.searchSession.findMany({
          where: { 
            anonymousId: { in: anonIdsInRecent },
            customerId: { not: null }
          },
          select: { anonymousId: true, customerId: true }
        });
        resolvingSessions.forEach(s => {
          anonToCustomerMap[s.anonymousId] = s.customerId;
        });
      }
      
      // --- New Aggregations ---
      const topQueriesGroup = await prisma.searchSession.groupBy({
        by: ['normalizedQuery'],
        where: {
           ...whereClause,
           normalizedQuery: { not: "" }
        },
        _count: { normalizedQuery: true },
        _max: { resultsCount: true },
        orderBy: { _count: { normalizedQuery: 'desc' } },
        take: parsedLimit
      });
      const topQueries = topQueriesGroup.map(g => ({
        query: g.normalizedQuery,
        count: g._count.normalizedQuery,
        results: g._max.resultsCount || 0
      }));

      let eventWhereClause = {};
      if (startDate && endDate) {
        eventWhereClause.timestamp = {
          gte: new Date(startDate),
          lte: new Date(new Date(endDate).setHours(23, 59, 59, 999))
        };
      }
      
      const topProductViewsGroup = await prisma.searchEvent.groupBy({
        by: ['productId'],
        where: {
          ...eventWhereClause,
          eventType: 'PRODUCT_VIEW',
          productId: { not: null }
        },
        _count: { productId: true },
        orderBy: { _count: { productId: 'desc' } },
        take: parsedLimit
      });

      // Enrich events with Product titles and handles
      const queryProductIds = new Set();
      const queryVariantIds = new Set();
      recentSessions.forEach(s => s.events.forEach(e => {
        if (e.productId) {
          const rawId = e.productId.replace("gid://shopify/Product/", "").replace("gid://shopify/ProductVariant/", "");
          queryProductIds.add(rawId);
          queryProductIds.add(`gid://shopify/Product/${rawId}`);
          queryVariantIds.add(rawId);
          queryVariantIds.add(`gid://shopify/ProductVariant/${rawId}`);
        }
      }));
      
      // Add top products to query sets
      topProductViewsGroup.forEach(g => {
        if (g.productId) {
          const rawId = g.productId.replace("gid://shopify/Product/", "").replace("gid://shopify/ProductVariant/", "");
          queryProductIds.add(rawId);
          queryProductIds.add(`gid://shopify/Product/${rawId}`);
          queryVariantIds.add(rawId);
          queryVariantIds.add(`gid://shopify/ProductVariant/${rawId}`);
        }
      });
      
      let productMap = {};
      if (queryProductIds.size > 0) {
        const products = await prisma.product.findMany({
          where: { shopifyId: { in: Array.from(queryProductIds) } },
          select: { shopifyId: true, title: true, handle: true }
        });
        products.forEach(p => { 
          productMap[p.shopifyId] = p; 
          productMap[p.shopifyId.replace("gid://shopify/Product/", "")] = p;
        });

        const variants = await prisma.variant.findMany({
          where: { id: { in: Array.from(queryVariantIds) } },
          include: { product: { select: { shopifyId: true, title: true, handle: true } } }
        });
        variants.forEach(v => {
          if (v.product) {
            productMap[v.id] = v.product;
            productMap[v.id.replace("gid://shopify/ProductVariant/", "")] = v.product;
          }
        });
      }

      const enrichedSessions = recentSessions.map(session => {
        const resolvedCustomerId = session.customerId || (session.anonymousId ? anonToCustomerMap[session.anonymousId] : null);
        return {
        ...session,
        customerId: resolvedCustomerId,
        events: session.events.map(ev => {
          let product = null;
          if (ev.productId) {
             const rawId = ev.productId.replace("gid://shopify/Product/", "").replace("gid://shopify/ProductVariant/", "");
             product = productMap[ev.productId] || productMap[rawId] || productMap[`gid://shopify/Product/${rawId}`] || productMap[`gid://shopify/ProductVariant/${rawId}`];
          }
          return {
            ...ev,
            productTitle: product ? product.title : null,
            productHandle: product ? product.handle : null
          };
        })
      };
      });
      
      const topProducts = topProductViewsGroup.map(g => {
        const rawId = g.productId.replace("gid://shopify/Product/", "").replace("gid://shopify/ProductVariant/", "");
        const product = productMap[g.productId] || productMap[rawId] || productMap[`gid://shopify/Product/${rawId}`] || productMap[`gid://shopify/ProductVariant/${rawId}`];
        return {
          productId: g.productId,
          count: g._count.productId,
          productTitle: product ? product.title : g.productId,
          productHandle: product ? product.handle : null
        };
      });
      
      return {
        success: true,
        stats: {
          totalSearches,
          convertedSearches,
          conversionRate: totalSearches > 0 ? ((convertedSearches / totalSearches) * 100).toFixed(2) : 0,
          zeroResultSearches,
          totalProductClicks: eventAggregations._sum.productClickCount || 0,
          totalProductViews: eventAggregations._sum.productViewCount || 0,
          totalAddToCart: eventAggregations._sum.addToCartCount || 0,
          totalBeginCheckout: eventAggregations._sum.checkoutCount || 0,
          topQueries,
          topProducts
        },
        recentSessions: enrichedSessions
      };
    } catch (error) {
      request.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch stats" });
    }
  });
}
