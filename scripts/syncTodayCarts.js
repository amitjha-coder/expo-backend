import { MongoClient } from 'mongodb';
import { PrismaClient } from '@prisma/client';
import dotenv from 'dotenv';
import path from 'path';
import crypto from 'crypto';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const prisma = new PrismaClient();
const mongoUri = process.env.MONGODB_URI || "mongodb+srv://lucira_db_user:admin1985@cluster0.f1hn1yl.mongodb.net/shopify-app";
const client = new MongoClient(mongoUri);

async function syncCarts() {
  try {
    await client.connect();
    const db = client.db('shopify-app');

    // Default to today IST
    const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const startD = new Date(`${todayStr}T00:00:00+05:30`);
    
    console.log(`Starting targeted cart sync for date >= ${startD.toISOString()} (${todayStr} IST)...`);

    const query = {
      "items.0": { $exists: true },
      updatedAt: { $gte: startD }
    };

    const abandonedCarts = db.collection('abandoned_carts');
    const totalDocs = await abandonedCarts.countDocuments(query);
    console.log(`Found ${totalDocs} carts to sync from MongoDB for today.`);

    const cursor = abandonedCarts.find(query);
    let count = 0;
    let created = 0;
    let updated = 0;

    for await (const doc of cursor) {
      count++;
      const payload = {
        userId: doc.userId ? String(doc.userId).replace('gid://shopify/Customer/', '') : null,
        sessionId: doc.sessionId || null,
        context: doc.context || 'storefront',
        source: doc.source || 'website',
        items: doc.items || [],
        totalAmount: doc.totalAmount || 0,
        totalQuantity: doc.totalQuantity || 0,
        metadata: {
          customer: doc.customer || doc.metadata?.customer,
          ip: doc.ip || doc.metadata?.ip,
          source: doc.source || doc.metadata?.source,
          utmSource: doc.utmSource || doc.metadata?.utmSource,
          utmMedium: doc.utmMedium || doc.metadata?.utmMedium,
          utmCampaign: doc.utmCampaign || doc.metadata?.utmCampaign
        },
        createdAt: doc.createdAt || new Date(),
        updatedAt: doc.updatedAt || new Date()
      };

      let existing = null;
      if (payload.userId) {
        existing = await prisma.cart.findFirst({ where: { userId: payload.userId, context: payload.context } });
      }
      if (!existing && payload.sessionId) {
        existing = await prisma.cart.findFirst({ where: { sessionId: payload.sessionId, context: payload.context } });
      }

      if (existing) {
        await prisma.cart.update({
          where: { id: existing.id },
          data: payload
        });
        updated++;
      } else {
        await prisma.cart.create({
          data: {
            id: crypto.randomUUID(),
            ...payload
          }
        });
        created++;
      }

      if (count % 50 === 0 || count === totalDocs) {
        console.log(`[Progress] Synced ${count} / ${totalDocs} carts (Updated: ${updated}, Created: ${created})`);
      }
    }

    console.log(`\n✅ Completed cart sync successfully! Total processed: ${count} (Updated: ${updated}, Created: ${created})`);
  } catch (err) {
    console.error("❌ Sync error:", err);
  } finally {
    await client.close();
    await prisma.$disconnect();
    process.exit(0);
  }
}

syncCarts();
