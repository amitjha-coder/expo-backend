import { prisma } from "../utils/prisma.js";
import redis from "../utils/redisClient.js";
import { formatProductForFrontend } from "../utils/productFormatter.js";
import { slimAnalyticalSection } from "../utils/slimAnalyticalSection.js";

export default async function cmsRoute(fastify) {
  fastify.get("/styled-videos", async (request, reply) => {
    try {
      const videos = await prisma.styledVideo.findMany({ orderBy: { order: 'asc' } });
      return reply.send(videos);
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch styled videos" });
    }
  });

  fastify.post("/styled-videos/:id/like", async (request, reply) => {
    try {
      const { id } = request.params;
      const { action } = request.body;
      
      const incValue = action === 'increment' ? 1 : -1;

      await prisma.styledVideo.update({
        where: { id },
        data: { likes: { increment: incValue } }
      });
      
      return reply.send({ success: true });
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to toggle like" });
    }
  });

  fastify.get("/categories", async (request, reply) => {
    try {
      if (redis) {
        try { const cached = await redis.get("cms:categories"); if (cached) return reply.send(JSON.parse(cached)); } catch (e) {}
      }
      const categories = await prisma.category.findMany({ orderBy: { order: 'asc' } });
      if (redis) { try { await redis.setex("cms:categories", 900, JSON.stringify(categories)); } catch (e) {} }
      return reply.send(categories);
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch categories" });
    }
  });

  fastify.get("/home-reviews", async (request, reply) => {
    try {
      if (redis) {
        try { const cached = await redis.get("cms:home-reviews"); if (cached) return reply.send(JSON.parse(cached)); } catch (e) {}
      }
      const reviews = await prisma.homeReview.findMany({ orderBy: { date: 'desc' } });
      if (redis) { try { await redis.setex("cms:home-reviews", 900, JSON.stringify(reviews)); } catch (e) {} }
      return reply.send(reviews);
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch home reviews" });
    }
  });

  fastify.get("/curated-looks", async (request, reply) => {
    try {
      if (redis) {
        try { const cached = await redis.get("cms:curated-looks"); if (cached) return reply.send(JSON.parse(cached)); } catch (e) {}
      }
      const looks = await prisma.curatedLook.findMany({ orderBy: { order: 'asc' } });
      const sendData = { looks };
      if (redis) { try { await redis.setex("cms:curated-looks", 900, JSON.stringify(sendData)); } catch (e) {} }
      return reply.send(sendData);
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch curated looks" });
    }
  });

  fastify.get("/homepage-components", async (request, reply) => {
    try {
      const { id, refresh, full } = request.query;
      // analytical-section is sent slimmed (see utils/slimAnalyticalSection.js) under its own
      // cache key, so an old full-size cached copy is never served; ?full=true skips the trim.
      const slimAnalytical = id === "analytical-section" && full !== "true";
      const cacheKey = id
        ? `cms:homepage-components:${id}${slimAnalytical ? ":slim" : ""}`
        : "cms:homepage-components:all";

      if (redis) {
        if (refresh === 'true') {
          try { await redis.del(cacheKey); } catch (e) {}
        } else {
          try { const cached = await redis.get(cacheKey); if (cached) return reply.send(JSON.parse(cached)); } catch (e) {}
        }
      }

      if (id) {
        let component = await prisma.homepageComponent.findUnique({ where: { componentId: id } });
        let sendData = { success: true, data: component ? component.data : [] };

        // Dynamically populate "Most Viewed Products" (top 20 in last 7 days)
        if (id === "analytical-section" && sendData.data && sendData.data.viewed) {
          try {
            const sevenDaysAgo = new Date();
            sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

            const topProductViewsGroup = await prisma.searchEvent.groupBy({
              by: ['productId'],
              where: {
                timestamp: { gte: sevenDaysAgo },
                eventType: 'PRODUCT_VIEW',
                productId: { not: null }
              },
              _count: { productId: true },
              orderBy: { _count: { productId: 'desc' } },
              take: 20
            });

            if (topProductViewsGroup.length > 0) {
              const productIdsToFetch = topProductViewsGroup.map(g => {
                const rawId = g.productId.replace("gid://shopify/Product/", "").replace("gid://shopify/ProductVariant/", "");
                return `gid://shopify/Product/${rawId}`;
              });

              const dbProducts = await prisma.product.findMany({
                where: { shopifyId: { in: productIdsToFetch } },
                include: { variants: true }
              });

              const sortedProducts = [];
              for (const group of topProductViewsGroup) {
                const rawId = group.productId.replace("gid://shopify/Product/", "").replace("gid://shopify/ProductVariant/", "");
                const shopifyGid = `gid://shopify/Product/${rawId}`;
                const productMatch = dbProducts.find(p => p.shopifyId === shopifyGid);
                if (productMatch) {
                  sortedProducts.push(formatProductForFrontend(productMatch));
                }
              }

              if (sortedProducts.length > 0) {
                sendData.data.viewed.products = sortedProducts;
              }
            }
          } catch (analyticsError) {
            fastify.log.error("Error fetching dynamic viewed products:", analyticsError);
            // Fallback to static data from DB
          }
        }

        if (slimAnalytical) {
          sendData = { ...sendData, data: slimAnalyticalSection(sendData.data) };
        }

        if (redis) { try { await redis.setex(cacheKey, 86400, JSON.stringify(sendData)); } catch (e) {} }
        return reply.send(sendData);
      } else {
        const components = await prisma.homepageComponent.findMany();
        const sendData = { success: true, components };
        if (redis) { try { await redis.setex(cacheKey, 86400, JSON.stringify(sendData)); } catch (e) {} }
        return reply.send(sendData);
      }
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ success: false, error: "Failed to fetch homepage components" });
    }
  });
}
