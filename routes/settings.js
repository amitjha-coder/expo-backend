import { MongoClient } from 'mongodb';
import { prisma } from '../utils/prisma.js';

const MONGODB_URI = process.env.LIVE_MONGODB_URI || process.env.MONGODB_URI || 'mongodb+srv://lucira_db_user:admin1985@cluster0.f1hn1yl.mongodb.net/shopify-app';

let mongoClient = null;
async function getMongoDb() {
  if (!mongoClient) {
    mongoClient = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 4000 });
    await mongoClient.connect();
  }
  return mongoClient.db('shopify-app');
}

export async function getFreeGiftOfferSettings() {
  try {
    const db = await getMongoDb();
    const doc = await db.collection('settings').findOne({ key: 'silver_bracelet_offer' });
    if (doc) {
      // Sync to Postgres in background so both stay consistent
      prisma.setting.upsert({
        where: { key: 'silver_bracelet_offer' },
        update: { value: { enabled: doc.enabled !== false, enabledInApp: doc.enabledInApp !== false, tiers: doc.tiers || [] } },
        create: { key: 'silver_bracelet_offer', value: { enabled: doc.enabled !== false, enabledInApp: doc.enabledInApp !== false, tiers: doc.tiers || [] } }
      }).catch(() => {});

      return {
        enabled: doc.enabled !== false,
        enabledInApp: doc.enabledInApp !== false,
        tiers: Array.isArray(doc.tiers)
          ? doc.tiers.map((t) => ({ ...t, enabledInApp: t.enabledInApp !== false }))
          : []
      };
    }
  } catch (mongoErr) {
    console.warn("[settings] Mongo read failed, falling back to PostgreSQL Setting:", mongoErr.message);
  }

  // Fallback to PostgreSQL
  try {
    const pgDoc = await prisma.setting.findUnique({ where: { key: 'silver_bracelet_offer' } });
    if (pgDoc && pgDoc.value) {
      const val = typeof pgDoc.value === 'string' ? JSON.parse(pgDoc.value) : pgDoc.value;
      return {
        enabled: val.enabled !== false,
        enabledInApp: val.enabledInApp !== false,
        tiers: Array.isArray(val.tiers)
          ? val.tiers.map((t) => ({ ...t, enabledInApp: t.enabledInApp !== false }))
          : []
      };
    }
  } catch (pgErr) {
    console.error("[settings] PostgreSQL Setting read failed:", pgErr.message);
  }

  return { enabled: false, enabledInApp: true, tiers: [] };
}

export default async function settingsRoutes(fastify, options) {
  // GET /api/settings/silver-bracelet
  fastify.get('/silver-bracelet', async (request, reply) => {
    const result = await getFreeGiftOfferSettings();
    return reply.send(result);
  });

  // POST /api/settings/silver-bracelet
  fastify.post('/silver-bracelet', async (request, reply) => {
    const { enabled, enabledInApp, tiers } = request.body || {};
    if (!Array.isArray(tiers)) {
      return reply.code(400).send({ error: 'tiers must be an array' });
    }

    const cleanDate = (val) => {
      if (!val) return null;
      const d = new Date(val);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    };

    const cleanTiers = tiers.map((t) => ({
      id: t.id || `tier_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      title: String(t.title || '').trim(),
      enabled: t.enabled !== false,
      enabledInApp: t.enabledInApp !== false,
      triggerType: t.triggerType === "quantity" ? "quantity" : "amount",
      min: Number(t.min) || 0,
      minQuantity: Number(t.minQuantity) || 1,
      rewardType: t.rewardType || "free",
      rewardPercentage: Number(t.rewardPercentage) || 0,
      rewardAmountOff: Number(t.rewardAmountOff) || 0,
      giftVariantId: String(t.giftVariantId || '').trim(),
      giftProductId: String(t.giftProductId || '').trim(),
      giftTitle: String(t.giftTitle || t.title || '').trim(),
      giftWorthValue: Number(t.giftWorthValue) || 0,
      giftImage: String(t.giftImage || '').trim(),
      bannerImage: String(t.bannerImage || t.giftImage || '').trim(),
      bannerText: String(t.bannerText || '').trim(),
      scaleQuantityWithSpend: Boolean(t.scaleQuantityWithSpend),
      allocationLimit: t.allocationLimit ? Number(t.allocationLimit) : null,
      coinsApplicable: Boolean(t.coinsApplicable),
      combineCoupons: Boolean(t.combineCoupons),
      startsAt: cleanDate(t.startsAt),
      endsAt: cleanDate(t.endsAt),
    }));

    const updatePayload = {
      enabled: enabled !== false,
      enabledInApp: enabledInApp !== false,
      tiers: cleanTiers,
      updatedAt: new Date()
    };

    // Save to Postgres
    try {
      await prisma.setting.upsert({
        where: { key: 'silver_bracelet_offer' },
        update: { value: updatePayload },
        create: { key: 'silver_bracelet_offer', value: updatePayload }
      });
    } catch (pgErr) {
      console.error("[settings] Failed to save silver_bracelet_offer to Postgres:", pgErr.message);
    }

    // Save to Mongo
    try {
      const db = await getMongoDb();
      await db.collection('settings').updateOne(
        { key: 'silver_bracelet_offer' },
        { $set: updatePayload },
        { upsert: true }
      );
    } catch (mongoErr) {
      console.error("[settings] Failed to save silver_bracelet_offer to MongoDB:", mongoErr.message);
    }

    return reply.send({
      success: true,
      enabled: enabled !== false,
      enabledInApp: enabledInApp !== false,
      tiers: cleanTiers
    });
  });

  // GET /api/settings/gold-coin
  fastify.get('/gold-coin', async (request, reply) => {
    try {
      const db = await getMongoDb();
      const doc = await db.collection('settings').findOne({ key: 'gold_coin_offer' });
      if (doc) return reply.send({ enabled: doc.enabled !== false, threshold: doc.threshold || 20000 });
    } catch (e) {}

    try {
      const pgDoc = await prisma.setting.findUnique({ where: { key: 'gold_coin_offer' } });
      if (pgDoc && pgDoc.value) {
        const val = typeof pgDoc.value === 'string' ? JSON.parse(pgDoc.value) : pgDoc.value;
        return reply.send({ enabled: val.enabled !== false, threshold: val.threshold || 20000 });
      }
    } catch (e) {}

    return reply.send({ enabled: false, threshold: 20000 });
  });

  // GET /api/settings/webengage-config
  // Public client-side WebEngage license code & region sourced strictly from backend .env.
  fastify.get('/webengage-config', async (_request, reply) => {
    const licenseCode = String(
      process.env.WEBENGAGE_LICENSE_CODE ||
        process.env.WEBENGAGE_LICENCE_CODE ||
        ""
    ).trim();
    const env = String(process.env.WEBENGAGE_ENV || "us")
      .trim()
      .toLowerCase();
    return reply.send({ licenseCode, env });
  });
}
