import 'dotenv/config';
import { BetaAnalyticsDataClient } from '@google-analytics/data';
import { prisma } from '../utils/prisma.js';
import redis from '../utils/redisClient.js';
import { fileURLToPath } from 'url';

// Initialize the GA4 client.
// This relies on the GOOGLE_APPLICATION_CREDENTIALS environment variable
// pointing to your downloaded Service Account JSON key file.
const analyticsDataClient = new BetaAnalyticsDataClient();

// The GA4 Property ID should be in your .env file
const propertyId = process.env.GA4_PROPERTY_ID;

/**
 * Syncs Daily Store Traffic Analytics
 */
async function syncStoreAnalytics() {
  if (!propertyId) throw new Error("GA4_PROPERTY_ID is not set in environment variables");

  console.log("Starting GA4 Store Analytics Sync...");
  try {
    const [response] = await analyticsDataClient.runReport({
      property: `properties/${propertyId}`,
      dateRanges: [{ startDate: 'yesterday', endDate: 'today' }],
      dimensions: [{ name: 'date' }],
      metrics: [
        { name: 'sessions' },
        { name: 'activeUsers' },
        { name: 'bounceRate' },
        { name: 'averageSessionDuration' }
      ],
    });

    for (const row of response.rows) {
      const dateStr = row.dimensionValues[0].value; // e.g., '20260721'
      const year = parseInt(dateStr.substring(0, 4));
      const month = parseInt(dateStr.substring(4, 6)) - 1;
      const day = parseInt(dateStr.substring(6, 8));
      const date = new Date(year, month, day);

      const sessions = parseInt(row.metricValues[0].value) || 0;
      const users = parseInt(row.metricValues[1].value) || 0;
      const bounce = parseFloat(row.metricValues[2].value) || 0;
      const duration = parseFloat(row.metricValues[3].value) || 0;

      await prisma.storeAnalyticsDaily.upsert({
        where: { date },
        update: {
          totalSessions: sessions,
          uniqueVisitors: users,
          bounceRate: bounce,
          sessionDuration: duration
        },
        create: {
          date,
          totalSessions: sessions,
          uniqueVisitors: users,
          bounceRate: bounce,
          sessionDuration: duration
        }
      });
    }
    console.log("Store Analytics Sync Complete.");
  } catch (error) {
    console.error("Error syncing store analytics:", error);
  }
}

/**
 * Syncs Product Performance Metrics
 */
async function syncProductPerformance() {
  console.log("Starting GA4 Product Performance Sync...");
  try {
    const [response] = await analyticsDataClient.runReport({
      property: `properties/${propertyId}`,
      dateRanges: [{ startDate: '7daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'itemId' }], // Ensure your DataLayer passes item_id as the shopifyId or handle
      metrics: [
        { name: 'itemsViewed' },
        { name: 'itemsAddedToCart' },
        { name: 'itemsPurchased' },
        { name: 'itemRevenue' }
      ],
    });

    console.log(`GA4 returned ${response.rows.length} product rows for the last 7 days.`);

    const allItemIds = new Set();
    const rowsParsed = [];

    for (const row of response.rows) {
      const itemId = row.dimensionValues[0].value;
      if (!itemId || itemId === '(not set)') continue;
      
      allItemIds.add(itemId);
      const views = parseInt(row.metricValues[0].value) || 0;
      const added = parseInt(row.metricValues[1].value) || 0;
      const purchased = parseInt(row.metricValues[2].value) || 0;
      const revenue = parseFloat(row.metricValues[3].value) || 0;
      
      rowsParsed.push({ itemId, views, added, purchased, revenue });
    }

    const itemIdsArray = Array.from(allItemIds);
    const itemIdsLower = itemIdsArray.map(id => id.toLowerCase());
    const itemIdsCleaned = itemIdsArray.map(id => id.replace('gid://shopify/Product/', ''));

    // Batch query for products
    const matchingProducts = await prisma.product.findMany({
      where: {
        OR: [
          { shopifyId: { in: itemIdsArray } },
          { handle: { in: itemIdsLower } },
          { shopifyId: { in: itemIdsCleaned } }
        ]
      },
      select: { id: true, shopifyId: true, handle: true }
    });

    // Batch query for variants
    const matchingVariants = await prisma.variant.findMany({
      where: { sku: { in: itemIdsArray } },
      select: { productId: true, sku: true }
    });

    // Build a map of itemId -> productId
    const itemIdToProductId = {};
    for (const prod of matchingProducts) {
      itemIdToProductId[prod.shopifyId] = prod.id;
      itemIdToProductId[prod.handle] = prod.id;
      // also handle the cleaned shopifyId format just in case
      itemIdToProductId[`gid://shopify/Product/${prod.shopifyId}`] = prod.id;
    }
    for (const v of matchingVariants) {
      if (v.sku) itemIdToProductId[v.sku] = v.productId;
    }

    // Aggregate metrics
    const productMetrics = {};
    for (const row of rowsParsed) {
      let productId = itemIdToProductId[row.itemId] || itemIdToProductId[row.itemId.toLowerCase()] || itemIdToProductId[row.itemId.replace('gid://shopify/Product/', '')];
      
      if (productId) {
        if (!productMetrics[productId]) {
          productMetrics[productId] = { views: 0, added: 0, purchased: 0, revenue: 0 };
        }
        productMetrics[productId].views += row.views;
        productMetrics[productId].added += row.added;
        productMetrics[productId].purchased += row.purchased;
        productMetrics[productId].revenue += row.revenue;
      } else {
        console.log(`Could not find DB match for GA4 item: ${row.itemId}`);
      }
    }

    // Reset analytics
    await prisma.product.updateMany({
      where: { trendingScore: { gt: 0 } },
      data: { views: 0, addToCarts: 0, purchases: 0, revenue: 0, conversionRate: 0, trendingScore: 0 }
    });

    // Batch updates
    let updateCount = 0;
    const updatePromises = [];
    
    for (const [productId, metrics] of Object.entries(productMetrics)) {
      const conversionRate = metrics.views > 0 ? (metrics.purchased / metrics.views) * 100 : 0;
      const trendingScore = (metrics.views * 1) + (metrics.added * 5) + (metrics.purchased * 20);

      updatePromises.push(
        prisma.product.update({
          where: { id: productId },
          data: {
            views: metrics.views,
            addToCarts: metrics.added,
            purchases: metrics.purchased,
            revenue: metrics.revenue,
            conversionRate,
            trendingScore
          }
        })
      );
      updateCount++;
    }

    // Execute updates in chunks of 50 to avoid connection limits
    const chunkSize = 50;
    for (let i = 0; i < updatePromises.length; i += chunkSize) {
      const chunk = updatePromises.slice(i, i + chunkSize);
      await Promise.all(chunk);
    }
    
    console.log(`Successfully updated ${updateCount} unique products with GA4 metrics.`);
    console.log("Product Performance Sync Complete.");
  } catch (error) {
    console.error("Error syncing product performance:", error);
  }
}

/**
 * Syncs GA4 Search Queries (Top 15) and stores in HomepageComponent
 */
async function syncGA4Searches() {
  console.log("Starting GA4 Search Queries Sync...");
  try {
    const [response] = await analyticsDataClient.runReport({
      property: `properties/${propertyId}`,
      dateRanges: [{ startDate: '7daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'searchTerm' }],
      metrics: [{ name: 'eventCount' }]
    });

    let topSearches = [];
    if (response && response.rows) {
      topSearches = response.rows
        .map(row => ({
          term: row.dimensionValues[0].value,
          count: parseInt(row.metricValues[0].value, 10)
        }))
        .filter(item => item.term && item.term !== '(not set)' && item.term.trim() !== '')
        .sort((a, b) => b.count - a.count)
        .slice(0, 15);
    }

    console.log(`Extracted top ${topSearches.length} GA4 search queries.`);

    await prisma.homepageComponent.upsert({
      where: { componentId: 'ga4-search-queries' },
      update: { data: topSearches },
      create: { componentId: 'ga4-search-queries', data: topSearches }
    });

    if (redis) {
      try {
        await redis.del('cms:homepage-components:ga4-search-queries');
        console.log("Invalidated Redis cache for ga4-search-queries");
      } catch (e) {
        console.error("Failed to invalidate Redis cache:", e);
      }
    }

    console.log("GA4 Search Queries Sync Complete.");
  } catch (error) {
    console.error("Error syncing GA4 search queries:", error);
  }
}

/**
 * Main Cron Entry Point
 */
export async function runGa4Sync() {
  if (!process.env.GA4_PROPERTY_ID) {
    console.log("Skipping GA4 Sync: GA4_PROPERTY_ID is not configured.");
    return;
  }
  console.log("--- GA4 Sync Cron Job Started ---");
  await syncStoreAnalytics();
  await syncProductPerformance();
  await syncGA4Searches();
  console.log("--- GA4 Sync Cron Job Finished ---");
}

// If run directly via node
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runGa4Sync().then(() => process.exit(0));
}
