import { MongoClient } from 'mongodb';
import { PrismaClient } from '@prisma/client';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const prisma = new PrismaClient();
const mongoUri = process.env.MONGODB_URI || "mongodb+srv://lucira_db_user:admin1985@cluster0.f1hn1yl.mongodb.net/shopify-app";
const client = new MongoClient(mongoUri);

async function runMigration() {
  try {
    await client.connect();
    const db = client.db('shopify-app');
    
    console.log("Connected to MongoDB and Postgres. Starting partial migration...");

    // 3. Migrate Missing User Tracking (AnalyticsEvents)
    const trackingCollection = db.collection('user_tracking');
    const trackingCursor = trackingCollection.find({ type: { $nin: ['try_at_home_click', 'scheme_view', 'product_view'] } });
    let trackingCount = 0;

    for await (const doc of trackingCursor) {
      const sessionId = doc.sessionId || 'unknown';
      let session = await prisma.analyticsSession.findUnique({ where: { sessionId } });
      if (!session) {
        session = await prisma.analyticsSession.create({
          data: {
            sessionId,
            anonymousId: doc.anonymousId || sessionId,
            customerId: doc.userId !== 'guest' ? String(doc.userId) : null,
            landingPage: doc.sourcePage || 'unknown'
          }
        });
      }

      await prisma.analyticsEvent.create({
        data: {
          sessionId,
          anonymousId: doc.anonymousId || sessionId,
          customerId: doc.userId !== 'guest' ? String(doc.userId) : null,
          event: doc.type,
          page: doc.sourcePage || 'unknown',
          productId: doc.product || null,
          productTitle: doc.product || null,
          variantId: doc.variantId || null,
          timestamp: doc.timestamp || new Date(),
          metadata: { source: 'website', ip: doc.ip }
        }
      });
      trackingCount++;
    }
    console.log(`Migrated ${trackingCount} MISSING user tracking events.`);

    console.log("Migration completed successfully.");
    process.exit(0);
  } catch (err) {
    console.error("Migration failed:", err);
    process.exit(1);
  }
}

runMigration();
