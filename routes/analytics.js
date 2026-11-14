import { prisma } from '../utils/prisma.js';

export default async function analyticsRoutes(fastify, options) {
  
  // Get top performing products
  fastify.get('/products', async (request, reply) => {
    try {
      const { limit = 10, sortBy = 'trendingScore', startDate = '7daysAgo', endDate = 'today' } = request.query;
      
      const allowedSortFields = ['views', 'purchases', 'revenue', 'trendingScore', 'addToCarts'];
      const sortField = allowedSortFields.includes(sortBy) ? sortBy : 'trendingScore';

      const { BetaAnalyticsDataClient } = await import('@google-analytics/data');
      const propertyId = process.env.GA4_PROPERTY_ID || "478308692";
      const analyticsDataClient = new BetaAnalyticsDataClient();

      const [response] = await analyticsDataClient.runReport({
        property: `properties/${propertyId}`,
        dateRanges: [{ startDate, endDate }],
        dimensions: [{ name: 'itemId' }],
        metrics: [
          { name: 'itemsViewed' },
          { name: 'itemsAddedToCart' },
          { name: 'itemsPurchased' },
          { name: 'itemRevenue' }
        ],
      });

      let gaData = [];
      
      if (response.rows) {
        for (const row of response.rows) {
          const itemId = row.dimensionValues[0].value;
          if (!itemId || itemId === '(not set)') continue;

          const views = parseInt(row.metricValues[0].value) || 0;
          const addToCarts = parseInt(row.metricValues[1].value) || 0;
          const purchases = parseInt(row.metricValues[2].value) || 0;
          const revenue = parseFloat(row.metricValues[3].value) || 0;
          const conversionRate = views > 0 ? (purchases / views) * 100 : 0;
          const trendingScore = (views * 1) + (addToCarts * 5) + (purchases * 20);

          gaData.push({
            itemId, views, addToCarts, purchases, revenue, conversionRate, trendingScore
          });
        }
      }

      // Sort by whatever was requested and limit to 50 BEFORE querying DB to prevent bind variable limits
      // We take 50 so that if multiple variants map to the same product, we still have enough to reach the requested limit
      gaData.sort((a, b) => b[sortField] - a[sortField]);
      gaData = gaData.slice(0, 50);

      let itemIdsToQuery = new Set();
      for (const ga of gaData) {
        itemIdsToQuery.add(ga.itemId);
        itemIdsToQuery.add(ga.itemId.toLowerCase());
        itemIdsToQuery.add(ga.itemId.replace('gid://shopify/Product/', ''));
      }

      // Fetch rich product data from DB
      const itemIdsArray = Array.from(itemIdsToQuery);
      const dbProducts = await prisma.product.findMany({
        where: {
          OR: [
            { shopifyId: { in: itemIdsArray } },
            { handle: { in: itemIdsArray } },
            { variants: { some: { sku: { in: itemIdsArray } } } }
          ]
        },
        include: { variants: true }
      });

      // Build a lookup map
      const productLookup = {};
      for (const prod of dbProducts) {
        productLookup[prod.shopifyId] = prod;
        productLookup[prod.handle] = prod;
        productLookup[`gid://shopify/Product/${prod.shopifyId}`] = prod;
        if (prod.variants) {
          for (const v of prod.variants) {
            if (v.sku) {
              productLookup[v.sku] = prod;
              productLookup[v.sku.toLowerCase()] = prod;
            }
          }
        }
      }

      let productsMap = new Map();
      for (const ga of gaData) {
        const dbProd = productLookup[ga.itemId] || productLookup[ga.itemId.toLowerCase()] || productLookup[ga.itemId.replace('gid://shopify/Product/', '')];
        
        const finalId = dbProd ? dbProd.id : ga.itemId;
        const image = dbProd ? dbProd.image : null;
        
        // Skip products without an image
        if (!image) continue;
        
        if (productsMap.has(finalId)) {
          // If we already added this product (because another variant of it was in GA), we just add the metrics together
          const existing = productsMap.get(finalId);
          existing.views += ga.views;
          existing.addToCarts += ga.addToCarts;
          existing.purchases += ga.purchases;
          existing.revenue += ga.revenue;
          existing.trendingScore += ga.trendingScore;
          existing.conversionRate = existing.views > 0 ? (existing.purchases / existing.views) * 100 : 0;
        } else {
          productsMap.set(finalId, {
            id: finalId,
            shopifyId: dbProd ? dbProd.shopifyId : ga.itemId,
            handle: dbProd ? dbProd.handle : ga.itemId.toLowerCase(),
            title: dbProd ? dbProd.title : `${ga.itemId}`,
            image: dbProd ? dbProd.image : null,
            images: dbProd ? dbProd.images : [],
            price: dbProd ? dbProd.price : 0,
            comparePrice: dbProd ? dbProd.comparePrice : null,
            variants: dbProd ? dbProd.variants : [],
            tags: dbProd ? dbProd.tags || [] : [],
            productMetafields: dbProd ? dbProd.productMetafields : null,
            reviews: dbProd && dbProd.reviewStats ? { average: dbProd.reviewStats.average, count: dbProd.reviewStats.count } : null,
            hasVideo: dbProd && Array.isArray(dbProd.media) ? dbProd.media.some(m => typeof m === 'object' && m !== null && (m.mediaContentType === 'VIDEO' || m.media_type === 'VIDEO')) : false,
            hasMultipleImages: dbProd && Array.isArray(dbProd.images) ? dbProd.images.length > 1 : false,
            colors: dbProd ? dbProd.colors : null,
            inStock: dbProd && dbProd.variants && dbProd.variants.length > 0 ? dbProd.variants.some(v => v.inStock || v.inventory > 0) : false,
            totalInventory: dbProd && dbProd.variants ? dbProd.variants.reduce((acc, v) => acc + (v.inventory || 0), 0) : 0,
            views: ga.views,
            addToCarts: ga.addToCarts,
            purchases: ga.purchases,
            revenue: ga.revenue,
            conversionRate: ga.conversionRate,
            trendingScore: ga.trendingScore
          });
        }
      }

      let finalProducts = Array.from(productsMap.values());
      // Re-sort because summing metrics might have changed the order
      finalProducts.sort((a, b) => b[sortField] - a[sortField]);
      finalProducts = finalProducts.slice(0, parseInt(limit, 10));

      return reply.send({ success: true, products: finalProducts });
    } catch (error) {
      fastify.log.error("Analytics Products Error:", error);
      return reply.status(500).send({ error: error.message });
    }
  });

  // Get daily store traffic and sessions
  fastify.get('/store-traffic', async (request, reply) => {
    try {
      const { days = 30 } = request.query;
      
      const pastDate = new Date();
      pastDate.setDate(pastDate.getDate() - parseInt(days, 10));

      const trafficData = await prisma.storeAnalyticsDaily.findMany({
        where: {
          date: { gte: pastDate }
        },
        orderBy: { date: 'asc' }
      });

      return reply.send({ success: true, data: trafficData });
    } catch (error) {
      fastify.log.error("Store Traffic Error:", error);
      return reply.status(500).send({ error: "Failed to fetch store traffic analytics" });
    }
  });

  // Get overall summary statistics (revenue, total views, etc)
  fastify.get('/summary', async (request, reply) => {
    try {
      const { startDate = '7daysAgo', endDate = 'today' } = request.query;
      const { BetaAnalyticsDataClient } = await import('@google-analytics/data');
      const propertyId = process.env.GA4_PROPERTY_ID || "478308692";
      const analyticsDataClient = new BetaAnalyticsDataClient();

      const [response] = await analyticsDataClient.runReport({
        property: `properties/${propertyId}`,
        dateRanges: [{ startDate, endDate }],
        metrics: [
          { name: 'itemsViewed' },
          { name: 'itemsAddedToCart' },
          { name: 'itemsPurchased' },
          { name: 'itemRevenue' }
        ],
      });

      const row = response.rows && response.rows.length > 0 ? response.rows[0] : null;
      const summary = {
        views: row ? parseInt(row.metricValues[0].value) : 0,
        addToCarts: row ? parseInt(row.metricValues[1].value) : 0,
        purchases: row ? parseInt(row.metricValues[2].value) : 0,
        revenue: row ? parseFloat(row.metricValues[3].value) : 0,
      };

      return reply.send({ success: true, summary });
    } catch (error) {
      fastify.log.error("Analytics Summary Error:", error);
      return reply.status(500).send({ error: "Failed to fetch analytics summary directly from GA4" });
    }
  });

  // Get Audience & Traffic stats
  fastify.get('/audience', async (request, reply) => {
    try {
      const { startDate, endDate } = request.query;
      
      let pastDate = new Date();
      pastDate.setDate(pastDate.getDate() - 30);
      if (startDate === 'today') {
        pastDate = new Date();
        pastDate.setHours(0, 0, 0, 0);
      } else if (startDate === 'yesterday') {
        pastDate.setDate(new Date().getDate() - 1);
      } else if (startDate === '7daysAgo') {
        pastDate.setDate(new Date().getDate() - 7);
      } else if (startDate === '30daysAgo') {
        pastDate.setDate(new Date().getDate() - 30);
      } else if (startDate) {
        pastDate = new Date(startDate);
      }
      
      let futureDate = new Date();
      futureDate.setHours(23, 59, 59, 999);
      if (endDate && endDate !== 'today') {
        futureDate = new Date(endDate);
        futureDate.setHours(23, 59, 59, 999);
      }

      const trafficData = await prisma.storeAnalyticsDaily.findMany({
        where: { date: { gte: pastDate, lte: futureDate } },
        orderBy: { date: 'asc' }
      });

      const customerData = await prisma.customerAnalyticsSnapshot.findMany({
        where: { date: { gte: pastDate, lte: futureDate } },
        orderBy: { date: 'asc' }
      });

      return reply.send({ success: true, traffic: trafficData, customers: customerData });
    } catch (error) {
      fastify.log.error("Audience Error:", error);
      return reply.status(500).send({ error: "Failed to fetch audience analytics" });
    }
  });

  // Get Search & Category stats
  fastify.get('/search', async (request, reply) => {
    try {
      const { startDate, endDate, limit } = request.query;
      const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 1000, 1), 10000);
      
      let pastDate = new Date();
      pastDate.setDate(pastDate.getDate() - 30);
      if (startDate === 'today') {
        pastDate = new Date();
        pastDate.setHours(0, 0, 0, 0);
      } else if (startDate === 'yesterday') {
        pastDate.setDate(new Date().getDate() - 1);
      } else if (startDate === '7daysAgo') {
        pastDate.setDate(new Date().getDate() - 7);
      } else if (startDate === '30daysAgo') {
        pastDate.setDate(new Date().getDate() - 30);
      } else if (startDate) {
        pastDate = new Date(startDate);
      }

      let futureDate = new Date();
      futureDate.setHours(23, 59, 59, 999);
      if (endDate && endDate !== 'today') {
        futureDate = new Date(endDate);
        futureDate.setHours(23, 59, 59, 999);
      }

      const topSearches = await prisma.searchTerm.findMany({
        where: { lastSearchedAt: { gte: pastDate, lte: futureDate } },
        orderBy: { count: 'desc' },
        take: parsedLimit
      });

      const collections = await prisma.collection.findMany({
        where: {
          title: {
            not: 'Smart Products Filter Index - Do not delete'
          }
        },
        select: { title: true, handle: true },
        take: 50
      });

      let ga4Searches = [];
      try {
        const { BetaAnalyticsDataClient } = await import('@google-analytics/data');
        const propertyId = process.env.GA4_PROPERTY_ID || "478308692";
        const analyticsDataClient = new BetaAnalyticsDataClient();

        const [response] = await analyticsDataClient.runReport({
          property: `properties/${propertyId}`,
          dateRanges: [{ startDate: startDate || '30daysAgo', endDate: endDate && endDate !== 'today' ? endDate : 'today' }],
          dimensions: [{ name: 'searchTerm' }],
          metrics: [{ name: 'eventCount' }],
          limit: parsedLimit
        });

        if (response && response.rows) {
          ga4Searches = response.rows
            .map(row => ({
              term: row.dimensionValues[0].value,
              count: parseInt(row.metricValues[0].value, 10)
            }))
            .filter(item => item.term && item.term !== '(not set)' && item.term.trim() !== '')
            .sort((a, b) => b.count - a.count)
            .slice(0, parsedLimit);
        }
      } catch (gaError) {
        fastify.log.warn("Could not fetch GA4 searches: " + gaError.message);
      }

      return reply.send({ success: true, searches: topSearches, categories: collections, ga4Searches });
    } catch (error) {
      fastify.log.error("Search Analytics Error:", error);
      return reply.status(500).send({ error: "Failed to fetch search analytics" });
    }
  });

  // Get most wishlisted products
  fastify.get('/wishlists', async (request, reply) => {
    try {
      const wishlists = await prisma.wishlist.groupBy({
        by: ['productId'],
        _count: { productId: true },
        orderBy: { _count: { productId: 'desc' } },
        take: 50,
      });

      const productIds = wishlists.map(w => w.productId);
      const products = await prisma.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, title: true, handle: true, image: true, price: true }
      });

      const result = wishlists.map(w => {
        const prod = products.find(p => p.id === w.productId);
        return {
          ...prod,
          wishlistCount: w._count.productId
        };
      }).filter(p => p.title); // filter out if product doesn't exist

      return reply.send({ success: true, products: result });
    } catch (error) {
      fastify.log.error("Wishlist Analytics Error:", error);
      return reply.status(500).send({ error: "Failed to fetch wishlist analytics" });
    }
  });

  // Get Drop-off funnel (GA4)
  fastify.get('/funnel', async (request, reply) => {
    try {
      const { startDate = '30daysAgo', endDate = 'today' } = request.query;
      const { BetaAnalyticsDataClient } = await import('@google-analytics/data');
      const propertyId = process.env.GA4_PROPERTY_ID || "478308692";
      const analyticsDataClient = new BetaAnalyticsDataClient();

      const [response] = await analyticsDataClient.runReport({
        property: `properties/${propertyId}`,
        dateRanges: [{ startDate, endDate }],
        metrics: [
          { name: 'itemsViewed' },
          { name: 'itemsAddedToCart' },
          { name: 'checkouts' },
          { name: 'itemsPurchased' }
        ],
      });

      const row = response.rows && response.rows.length > 0 ? response.rows[0] : null;
      const funnel = {
        views: row ? parseInt(row.metricValues[0].value) : 0,
        addToCarts: row ? parseInt(row.metricValues[1].value) : 0,
        checkouts: row ? parseInt(row.metricValues[2].value) : 0,
        purchases: row ? parseInt(row.metricValues[3].value) : 0,
      };

      return reply.send({ success: true, funnel });
    } catch (error) {
      fastify.log.error("Funnel Analytics Error:", error);
      return reply.status(500).send({ error: "Failed to fetch funnel analytics" });
    }
  });

  // Manual Sync endpoint for testing
  fastify.post('/sync', async (request, reply) => {
    try {
      const { runGa4Sync } = await import('../cron/ga4Sync.js');
      const { updateAnalyticalSection } = await import('../cron/updateAnalyticalSection.js');
      
      // Execute in the background so the UI doesn't hang
      Promise.all([runGa4Sync(), updateAnalyticalSection()]).catch(err => {
        fastify.log.error("Background GA4 Sync & Analytics Update Error:", err);
      });

      return reply.send({ success: true, message: "GA4 Sync started in the background. Data will update shortly." });
    } catch (error) {
      fastify.log.error("Analytics Sync Error:", error);
      return reply.status(500).send({ error: "Failed to start GA4 analytics sync" });
    }
  });

  // Test endpoint to view raw GA4 data
  fastify.get('/test-ga4', async (request, reply) => {
    try {
      const { BetaAnalyticsDataClient } = await import('@google-analytics/data');
      const propertyId = process.env.GA4_PROPERTY_ID || "478308692";
      const analyticsDataClient = new BetaAnalyticsDataClient();
      
      const [response] = await analyticsDataClient.runReport({
        property: `properties/${propertyId}`,
        dateRanges: [{ startDate: '7daysAgo', endDate: 'today' }],
        dimensions: [{ name: 'itemId' }],
        metrics: [
          { name: 'itemsViewed' },
          { name: 'itemsAddedToCart' },
          { name: 'itemsPurchased' }
        ],
      });
      return reply.send({ success: true, rows: response.rows });
    } catch (error) {
      return reply.status(500).send({ error: error.message });
    }
  });
}
