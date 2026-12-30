import 'dotenv/config';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import dotenv from 'dotenv';

import collectionRoute from "./routes/collection.js";
import collectionFiltersRoute from "./routes/collectionFilters.js";
import productRoute from "./routes/product.js";
import reviewsRoute from "./routes/reviews.js";
import productPricingRoutes from './routes/productPricing.js';
import variantPricingRoutes from './routes/variantPricing.js';
import authRoute from './routes/auth.js';
import cartRoutes from "./routes/cart.js";
import customerRoutes from "./routes/customer.js";
import searchRoute from "./routes/search.js";
import wishlistRoute from "./routes/wishlist.js";
import schemesRoute from "./routes/schemes.js";
import cmsRoute from "./routes/cms.js";
import homeReviewsRoute from "./routes/home-reviews.js";
import storesRoute from "./routes/stores.js";
import pincodesRoute from "./routes/pincodes.js";
import checkoutRoutes from "./routes/checkout.js";
import clickpostRoutes from "./routes/clickpost.js";
import orderEventsRoutes from "./routes/orderEvents.js";
import uploadsRoute from "./routes/uploads.js";
import notificationsRoute from "./routes/notifications.js";
import couponsRoute from "./routes/coupons.js";
import webhooksRoute from "./routes/webhooks.js";
import appMenuRoute from "./routes/appMenu.js";
import analyticsRoute from "./routes/analytics.js";
import searchAnalyticsRoute from "./routes/searchAnalytics.js";
import internalSyncRoute from "./routes/internalSync.js";
import settingsRoute from "./routes/settings.js";
import { initializeAI, initializeVoiceAI } from './utils/ai.js';

// 🔥 Load env FIRST
dotenv.config();

const fastify = Fastify({
  logger: true
});

import { runGa4Sync } from './cron/ga4Sync.js';
import { updateAnalyticalSection } from './cron/updateAnalyticalSection.js';

// Schedule daily cron tasks at exactly 4:00 PM IST (10:30 AM UTC)
function scheduleDaily() {
  const target = new Date();
  target.setUTCHours(10, 30, 0, 0); // 10:30 UTC = 16:00 IST
  
  const nowMs = Date.now();
  if (target.getTime() <= nowMs) {
    target.setUTCDate(target.getUTCDate() + 1); // If already passed today, run tomorrow
  }
  
  const msToWait = target.getTime() - nowMs;
  console.log(`Scheduled daily GA4 Sync & Analytics Update to run in ${Math.round(msToWait / 60000)} minutes (4:00 PM IST)`);
  
  setTimeout(async () => {
    try {
      console.log("Running scheduled daily GA4 Sync & Analytics Update...");
      await runGa4Sync();
      await updateAnalyticalSection();
    } catch (err) {
      console.error("Scheduled sync error:", err);
    }
    // Re-schedule for next day
    scheduleDaily();
  }, msToWait);
}

scheduleDaily();

const start = async () => {
  try {
    await fastify.register(cors, {
      origin: "*",
      methods: ["GET", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"]
    });
    await fastify.register(multipart, {
      limits: {
        fileSize: 10 * 1024 * 1024 // 10MB limit
      }
    });

    // Register Routes
    await fastify.register(collectionRoute, { prefix: '/api/collection' });
    await fastify.register(collectionFiltersRoute, { prefix: '/api/collection/filters' });
    await fastify.register(productRoute, { prefix: '/api/product' });
    await fastify.register(productRoute, { prefix: '/api/products' });
    await fastify.register(reviewsRoute, { prefix: '/api/reviews' });
    await fastify.register(productPricingRoutes, { prefix: '/api/product-pricing' });
    await fastify.register(variantPricingRoutes, { prefix: '/api/variant-pricing' });
    await fastify.register(authRoute, { prefix: '/api/auth' });
    await fastify.register(cartRoutes, { prefix: '/api/cart' });
    await fastify.register(customerRoutes, { prefix: '/api/customer' });
    await fastify.register(searchRoute, { prefix: '/api/search' });
    await fastify.register(wishlistRoute, { prefix: '/api/wishlist' });
    await fastify.register(schemesRoute, { prefix: '/api/schemes' });
    await fastify.register(cmsRoute, { prefix: '/api/cms' });
    await fastify.register(homeReviewsRoute, { prefix: '/api/home-reviews' });
    await fastify.register(storesRoute, { prefix: '/api/stores' });
    await fastify.register(pincodesRoute, { prefix: '/api/pincodes' });
    await fastify.register(pincodesRoute, { prefix: '/api/pincode' });
    await fastify.register(checkoutRoutes, { prefix: '/api/checkout' });
    await fastify.register(clickpostRoutes, { prefix: '/api/clickpost' });
    await fastify.register(orderEventsRoutes, { prefix: '/api/order-events' });
    await fastify.register(uploadsRoute, { prefix: '/uploads' });
    await fastify.register(notificationsRoute, { prefix: '/api/notifications' });
    await fastify.register(couponsRoute, { prefix: '/api/coupons' });
    await fastify.register(webhooksRoute, { prefix: '/api/webhooks' });
    await fastify.register(appMenuRoute, { prefix: '/api/app-menu' });
    await fastify.register(analyticsRoute, { prefix: '/api/analytics' });
    await fastify.register(searchAnalyticsRoute, { prefix: '/api/analytics/search' });
    await fastify.register(internalSyncRoute, { prefix: '/api/internal/sync' });
    await fastify.register(settingsRoute, { prefix: '/api/settings' });

    // Alias for frontend expecting direct curated-looks without /cms
    fastify.get('/api/curated-looks', async (req, reply) => {
      const { prisma } = await import('./utils/prisma.js');
      const { default: redis } = await import('./utils/redisClient.js');

      if (redis) {
        try { const cached = await redis.get("cms:curated-looks:alias"); if (cached) return reply.send(JSON.parse(cached)); } catch (e) {}
      }

      const looks = await prisma.curatedLook.findMany({ orderBy: { order: 'asc' } });
      const mapped = looks.map(l => ({ ...l, id: l.id }));
      const sendData = { looks: mapped };
      
      if (redis) { try { await redis.setex("cms:curated-looks:alias", 900, JSON.stringify(sendData)); } catch (e) {} }
      
      return reply.send(sendData);
    });

    const port = Number(process.env.PORT) || 5000;
    await fastify.listen({ port, host: '0.0.0.0' });
    console.log(`🚀 Fastify Server running on http://localhost:${port}`);

    // Seed analytical section and trending categories in background on startup
    updateAnalyticalSection().catch(e => console.error("Startup analytics seed error:", e));

    // Pre-warm AI models in background so first image/voice search is instant
    initializeAI().catch(e => console.error("[AI] Failed to pre-warm CLIP model:", e.message));
    initializeVoiceAI().catch(e => console.error("[AI] Failed to pre-warm Whisper model:", e.message));


  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};

fastify.get("/", async (request, reply) => {
  return {
    success: true,
    message: "Lucira API Server is running",
    version: "1.0.0",
  };
});

start();
