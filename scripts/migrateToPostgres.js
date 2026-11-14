import { MongoClient } from 'mongodb';
import { PrismaClient } from '@prisma/client';
import dotenv from 'dotenv';
import path from 'path';
import crypto from 'crypto';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const prisma = new PrismaClient();

// Connect to MongoDB
const mongoUri = process.env.MONGODB_URI || "mongodb+srv://lucira_db_user:admin1985@cluster0.f1hn1yl.mongodb.net/shopify-app";
const client = new MongoClient(mongoUri);

async function runMigration() {
  try {
    await client.connect();
    const db = client.db('shopify-app');
    
    console.log("Connected to MongoDB and Postgres. Starting migration...");

    // 1. Migrate Abandoned Carts
    const abandonedCarts = db.collection('abandoned_carts');
    const cartsCursor = abandonedCarts.find({});
    let cartCount = 0;
    
    for await (const doc of cartsCursor) {
      if (!doc.items || doc.items.length === 0) continue;
      
      const payload = {
        id: crypto.randomUUID(),
        userId: doc.userId ? String(doc.userId).replace('gid://shopify/Customer/', '') : null,
        sessionId: doc.sessionId || null,
        context: doc.context || 'storefront',
        source: 'website',
        items: doc.items || [],
        totalAmount: doc.totalAmount || 0,
        totalQuantity: doc.totalQuantity || 0,
        metadata: { customer: doc.customer, ip: doc.ip },
        createdAt: doc.createdAt || new Date(),
        updatedAt: doc.updatedAt || new Date()
      };
      
      // Upsert by sessionId or userId
      if (payload.userId) {
        const existing = await prisma.cart.findFirst({ where: { userId: payload.userId, context: payload.context } });
        if (existing) {
          await prisma.cart.update({ where: { id: existing.id }, data: payload });
        } else {
          await prisma.cart.create({ data: payload });
        }
      } else if (payload.sessionId) {
        const existing = await prisma.cart.findFirst({ where: { sessionId: payload.sessionId, context: payload.context } });
        if (existing) {
          await prisma.cart.update({ where: { id: existing.id }, data: payload });
        } else {
          await prisma.cart.create({ data: payload });
        }
      }
      cartCount++;
    }
    console.log(`Migrated ${cartCount} abandoned carts.`);

    // 2. Migrate Wishlist
    const wishlistCollection = db.collection('wishlist');
    const wishlistCursor = wishlistCollection.find({});
    let wishlistCount = 0;

    for await (const doc of wishlistCursor) {
      const payload = {
        userId: doc.userId ? String(doc.userId).replace('gid://shopify/Customer/', '') : null,
        sessionId: doc.sessionId || null,
        productId: doc.productId,
        variantId: doc.variantId || null,
        metadata: doc.metadata || { source: 'website' },
        createdAt: doc.addedAt || new Date()
      };

      if (!payload.productId) continue;

      const existing = await prisma.wishlist.findFirst({
        where: {
          productId: payload.productId,
          variantId: payload.variantId,
          OR: [
            payload.userId ? { userId: payload.userId } : { id: -1 },
            payload.sessionId ? { sessionId: payload.sessionId } : { id: -1 }
          ]
        }
      });

      if (!existing) {
        await prisma.wishlist.create({ data: payload });
      }
      wishlistCount++;
    }
    console.log(`Migrated ${wishlistCount} wishlist items.`);

    // 3. Migrate User Tracking (AnalyticsEvents)
    const trackingCollection = db.collection('user_tracking');
    // Fetching ALL event types
    const trackingCursor = trackingCollection.find({});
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
    console.log(`Migrated ${trackingCount} user tracking events.`);

    console.log("Migration completed successfully.");
    process.exit(0);
  } catch (err) {
    console.error("Migration failed:", err);
    process.exit(1);
  }
}

runMigration();
