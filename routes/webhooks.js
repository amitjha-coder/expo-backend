import 'dotenv/config';
import crypto from 'crypto';
import { syncSingleProduct, syncSingleCollection } from '../utils/shopifySync.js';
import { syncSingleCustomer, deleteSingleCustomer } from '../utils/customerSync.js';
import { shopifyAdminFetch } from '../utils/shopifyAdminFetch.js';
import { prisma } from '../utils/prisma.js';
import { getFilteredProductIds } from '../utils/filters.js';
import { upsertWorkflowOrderInPostgres, cancelWorkflowOrderInPostgres } from '../utils/workflowService.js';
import { Meilisearch } from 'meilisearch';
import { meiliKey } from '../utils/requireEnv.js';

const meiliClient = new Meilisearch({
  host: process.env.MEILI_HOST || 'http://127.0.0.1:7700',
  apiKey: meiliKey(),
});

const webhookQueue = [];
let isProcessingQueue = false;
let currentProcessingItem = null;
let meiliSyncPending = false;

// Persistent Retry Tracking Cache (supplements PostgreSQL for fast, intelligent retries)
const failedPayloadsCache = new Map(); // shopifyId -> payload
const retryAttemptsMap = new Map();    // shopifyId -> count of retry attempts
const RETRY_INTERVAL_MS = 20000;       // Check for failed webhooks every 20 seconds
let isRetryingWorkerActive = false;

function isAlreadyInQueueOrProcessing(shopifyId) {
  if (currentProcessingItem && currentProcessingItem.shopifyId === shopifyId) {
    return true;
  }
  return webhookQueue.some(item => item.shopifyId === shopifyId);
}

function getRetryDelayMs(attempts, errorMsg = '') {
  const err = String(errorMsg || '').toLowerCase();
  // If Shopify returned 429 Too Many Requests or Throttled, allow adequate cool-down
  if (err.includes('429') || err.includes('rate limit') || err.includes('throttled')) {
    return Math.min(30000 * Math.pow(1.5, Math.min(attempts, 4)), 180000);
  }
  // Progressive backoff: 15s (1st retry), 30s (2nd), 60s (3rd), 120s (4th), 180s (5th+)
  const delays = [15000, 30000, 60000, 120000, 180000];
  return delays[Math.min(attempts, delays.length - 1)];
}

// ---------------------------------------------------------------------------
// Debounce State for Webhooks (lives in memory)
// ---------------------------------------------------------------------------
let webhookDebounceTimer = null;
const pendingWebhooks = new Map(); // deduplicates by shopifyId
const WEBHOOK_DEBOUNCE_MS = 20000; // 20 seconds quiet window

function scheduleWebhookProcessing(topic, shopifyId) {
  // Track this product. Map ensures deduplication if multiple webhooks fire for the same product.
  pendingWebhooks.set(shopifyId, topic);

  // Reset the timer every time a new webhook arrives
  if (webhookDebounceTimer) {
    clearTimeout(webhookDebounceTimer);
  }

  webhookDebounceTimer = setTimeout(() => {
    const items = Array.from(pendingWebhooks.entries());
    console.log(`[Webhook] Quiet window ended. Queueing ${items.length} unique items for sync.`);
    
    pendingWebhooks.clear();
    webhookDebounceTimer = null;

    // Push all gathered unique webhooks to the sequential processing queue
    for (const [id, t] of items) {
      if (!isAlreadyInQueueOrProcessing(id)) {
        webhookQueue.push({ topic: t, shopifyId: id });
      }
    }

    setImmediate(processWebhookQueue);
  }, WEBHOOK_DEBOUNCE_MS);
}

async function processWebhookQueue() {
  if (isProcessingQueue) return;
  isProcessingQueue = true;

  let productOrCollectionChanged = false;

  while (webhookQueue.length > 0) {
    const item = webhookQueue.shift();
    currentProcessingItem = item;
    const { topic, shopifyId, payload } = item;

    try {
      if (topic && (topic.startsWith('products/') || topic.startsWith('collections/'))) {
        productOrCollectionChanged = true;
      }
      await processWithRetry(topic, shopifyId, payload);
    } catch (e) {
      console.error(`[Webhook Queue] Unexpected error processing ${shopifyId} (${topic}):`, e);
    } finally {
      currentProcessingItem = null;
    }
  }

  isProcessingQueue = false;
  
  // Trigger Meilisearch bulk sync after webhook processing finishes only if products/collections were affected
  if (productOrCollectionChanged) {
    meiliSyncPending = true;
    setImmediate(performMeiliBulkSync);
  }
}

async function performMeiliBulkSync() {
  if (!meiliSyncPending) return;
  console.log('[Meilisearch] Starting automatic bulk sync...');
  try {
    const products = await prisma.product.findMany({ where: { isVisible: true } });
    
    await meiliClient.index('products').updateSettings({
      searchableAttributes: ['title', 'vendor', 'productType', 'tags', 'colors'],
      filterableAttributes: ['price', 'vendor', 'productType', 'tags', 'colors'],
      sortableAttributes: ['price', 'reviewsCount', 'reviewsAverage']
    });

    let batch = [];
    const batchSize = 100;

    for (const node of products) {
      batch.push(mapProductForSearch(node));

      if (batch.length >= batchSize) {
        const response = await meiliClient.index('products').updateDocuments(batch);
        try { if (meiliClient.waitForTasks) await meiliClient.waitForTasks([response.taskUid]); } catch(e) {}
        await new Promise(r => setTimeout(r, 1500));
        batch = [];
      }
    }

    if (batch.length > 0) {
      const response = await meiliClient.index('products').updateDocuments(batch);
      try { if (meiliClient.waitForTasks) await meiliClient.waitForTasks([response.taskUid]); } catch(e) {}
    }
    
    await prisma.syncStatus.upsert({
      where: { type: "meilisearch" },
      update: { status: "complete", updatedAt: new Date() },
      create: { type: "meilisearch", status: "complete", updatedAt: new Date() }
    });
    
    console.log('[Meilisearch] Bulk sync completed successfully.');
    meiliSyncPending = false; // clear flag on success
    
    // Trigger automated product counts for the app menu
    setImmediate(updateAppMenuCounts);
  } catch (err) {
    console.error('[Meilisearch] Bulk sync failed, will retry later:', err.message);
    meiliSyncPending = true; // keep flag true to retry
  }
}

export async function updateAppMenuCounts() {
  console.log('[AppMenu] Starting automated product count sync...');
  try {
    const menuDoc = await prisma.setting.findUnique({ where: { key: "app_menu" } });
    if (!menuDoc || !menuDoc.value) return;

    let updated = false;

    const traverseAndCount = async (obj) => {
      if (!obj || typeof obj !== 'object') return;
      
      if (Array.isArray(obj)) {
        for (let i = 0; i < obj.length; i++) {
          await traverseAndCount(obj[i]);
        }
        return;
      }

      if (obj.route && obj.route.startsWith('/category/')) {
        const handle = obj.route.split('/')[2]?.split('?')[0];
        if (handle) {
          const ids = await getFilteredProductIds(handle, "", {});
          const currentCount = ids.length;
          if (obj.productCount !== currentCount) {
            obj.productCount = currentCount;
            updated = true;
          }
        }
      }

      for (const key of Object.keys(obj)) {
        if (key !== 'route' && typeof obj[key] === 'object') {
          await traverseAndCount(obj[key]);
        }
      }
    };

    await traverseAndCount(menuDoc.value);

    if (updated) {
      await prisma.setting.update({
        where: { key: "app_menu" },
        data: { value: menuDoc.value }
      });
      console.log('[AppMenu] Product counts updated successfully.');
    } else {
      console.log('[AppMenu] Product counts unchanged.');
    }
  } catch (e) {
    console.error('[AppMenu] Failed to update product counts:', e);
  }
}

// ---------------------------------------------------------------------------
// Persistent Self-Healing Webhook Retry Engine
// Automatically picks up failed webhooks from point of failure and retries till success
// ---------------------------------------------------------------------------
async function runPersistentRetryWorker() {
  if (isRetryingWorkerActive) return;
  isRetryingWorkerActive = true;

  try {
    const failures = await prisma.webhookFailure.findMany({
      where: { status: 'failed' },
      orderBy: { lastAttempt: 'asc' }
    });

    if (failures.length > 0) {
      const now = Date.now();
      let addedCount = 0;

      for (const f of failures) {
        if (!f.shopifyId || !f.topic) continue;

        // Prevent duplicate queue flooding if already queued or currently processing
        if (isAlreadyInQueueOrProcessing(f.shopifyId)) {
          continue;
        }

        const attempts = retryAttemptsMap.get(f.shopifyId) || 1;
        const requiredDelay = getRetryDelayMs(attempts, f.error || '');
        const timeSinceLast = now - new Date(f.lastAttempt || 0).getTime();

        if (timeSinceLast < requiredDelay) {
          // Still waiting for backoff window
          continue;
        }

        console.log(`[Webhook Retry Engine] Re-queueing failed webhook from point of failure: ${f.shopifyId} (${f.topic}) [Attempt #${attempts + 1}, waited ${Math.round(timeSinceLast / 1000)}s]`);
        
        const payload = failedPayloadsCache.get(f.shopifyId) || null;
        webhookQueue.push({ topic: f.topic, shopifyId: f.shopifyId, payload, isRetry: true });
        addedCount++;
      }

      if (addedCount > 0) {
        setImmediate(processWebhookQueue);
      }
    }

    if (meiliSyncPending) {
      console.log('[Webhook Retry Engine] Retrying Meilisearch bulk sync...');
      setImmediate(performMeiliBulkSync);
    }
  } catch (err) {
    console.error('[Webhook Retry Engine] Error in persistent retry cycle:', err.message);
  } finally {
    isRetryingWorkerActive = false;
  }
}

// Proactive background runner every 20 seconds
setInterval(runPersistentRetryWorker, RETRY_INTERVAL_MS);

// Run immediately on boot to resume any unfinished or failed webhooks from previous server runs
setImmediate(runPersistentRetryWorker);

const mapProductForSearch = (node) => {
  const enrichedVariants = (node.variants || []).map((v) => ({
    size: v.size || null,
    color: v.color || null,
    price: v.price,
    compare_price: v.comparePrice,
    inStock: v.inStock,
    image: v.image || node.image,
    altText: "",
    metafields: {
      metal_weight: v.metafields?.metal_weight || null,
      components: v.metafields?.components || null,
    },
  }));

  const variants = [];
  const seenColors = new Set();
  enrichedVariants.forEach((v) => {
    if (!v.color || !seenColors.has(v.color)) {
      variants.push(v);
      if (v.color) seenColors.add(v.color);
    }
  });

  const selectedVariant = variants.find((v) => v.inStock) || variants[0] || {};

  return {
    id: node.id || node._id?.toString() || (node.shopifyId ? node.shopifyId.split("/").pop() : ""),
    shopifyId: node.shopifyId,
    title: node.title,
    handle: node.handle,
    vendor: node.vendor || "",
    productType: node.type || "",
    tags: node.tags || [],
    description: [node.bodyHtml, node.body_html, node.description, node.descriptionHtml, node.seoTitle, node.seoDescription].filter(Boolean).join(" "),
    searchableText: [
      ...(node.variants || []).map(v => {
        const sku = v.sku || "";
        return `${v.title || ""} ${sku} ${sku.replace(/-/g, "")} ${sku.replace(/-/g, " ")}`.trim();
      }),
      (variants.some(v => v.color) || node.colors?.length > 0) ? "color colors" : "",
      (variants.some(v => v.size)) ? "size sizes" : "",
      node.metafields?.custom?.seo_keywords,
    ].filter(Boolean).join(" "),
    price: selectedVariant.price || node.price || 0,
    compare_price: selectedVariant.compare_price || node.comparePrice || null,
    selectedColor: selectedVariant.color || null,
    colors: [...new Set(variants.map((v) => v.color).filter(Boolean))],
    image: selectedVariant.image || node.image || null,
    altText: selectedVariant.altText || "",
    variants,
    reviewsCount: node.reviewStats?.count || 0,
    reviewsAverage: node.reviewStats?.average || 0,
    inStockCount: variants.filter((v) => v.inStock).length,
    _vectors: { default: node.imageEmbedding || null }
  };
};

async function processWithRetry(topic, shopifyId, payload = null, maxImmediateRetries = 2) {
  // Retain payload in memory cache so retries can resume with original payload if needed
  if (payload && shopifyId) {
    failedPayloadsCache.set(shopifyId, payload);
  } else if (!payload && shopifyId && failedPayloadsCache.has(shopifyId)) {
    payload = failedPayloadsCache.get(shopifyId);
  }

  let attempt = 0;
  while (attempt < maxImmediateRetries) {
    try {
      if (topic === 'products/delete') {
        const product = await prisma.product.findUnique({ where: { shopifyId } });
        if (product) {
          try { await meiliClient.index('products').deleteDocument(product.id); } catch (e) {}
        }
        await prisma.product.deleteMany({ where: { shopifyId } });
        console.log(`[Webhook] Deleted product ${shopifyId} successfully via webhook.`);
      } else if (topic === 'products/create' || topic === 'products/update') {
        let product;
        try {
          product = await syncSingleProduct(shopifyId);
        } catch (syncErr) {
          // If product no longer exists in Shopify, treat it as a delete
          if (syncErr.message && (syncErr.message.includes('not found') || syncErr.message.includes('Not Found'))) {
            console.warn(`[Webhook] Product ${shopifyId} not found in Shopify (likely deleted). Treating as delete.`);
            const existing = await prisma.product.findUnique({ where: { shopifyId } });
            if (existing) {
              try { await meiliClient.index('products').deleteDocument(existing.id); } catch (e) {}
              await prisma.product.deleteMany({ where: { shopifyId } });
            }
            await prisma.webhookFailure.deleteMany({ where: { shopifyId } });
            failedPayloadsCache.delete(shopifyId);
            retryAttemptsMap.delete(shopifyId);
            console.log(`[Webhook] Cleaned up missing product ${shopifyId} from DB and Meilisearch.`);
            return true; // Stop retrying
          }
          throw syncErr;
        }
        
        // Push to Meilisearch if visible, otherwise remove
        try {
          const productId = product.id || product.shopifyId?.split("/").pop();
          if (product && product.isVisible) {
            const doc = mapProductForSearch(product);
            await meiliClient.index('products').updateDocuments([doc], { primaryKey: 'id' });
          } else if (product && !product.isVisible && productId) {
            await meiliClient.index('products').deleteDocument(productId);
          }
        } catch (meiliErr) {
          console.warn(`[Webhook] Meilisearch product index update skipped/failed for ${shopifyId}: ${meiliErr.message}. Database sync succeeded.`);
          meiliSyncPending = true; // Mark pending so background bulk sync catches up when Meilisearch is ready
        }
        
        console.log(`[Webhook] Synced product ${shopifyId} successfully via webhook.`);
      } else if (topic === 'collections/delete') {
        await prisma.collection.deleteMany({ where: { id: shopifyId } });
        
        // Remove from Meilisearch
        const meiliId = shopifyId.split("/").pop();
        try { await meiliClient.index('collections').deleteDocument(meiliId); } catch (e) {}
        
        console.log(`[Webhook] Deleted collection ${shopifyId} successfully via webhook.`);
      } else if (topic === 'collections/create' || topic === 'collections/update') {
        let collection;
        try {
          collection = await syncSingleCollection(shopifyId);
        } catch (syncErr) {
          // If collection no longer exists in Shopify, treat it as a delete
          if (syncErr.message && syncErr.message.includes('not found in Shopify')) {
            console.warn(`[Webhook] Collection ${shopifyId} not found in Shopify (likely deleted). Treating as delete.`);
            await prisma.collection.deleteMany({ where: { id: shopifyId } });
            const meiliId = shopifyId.split('/').pop();
            try { await meiliClient.index('collections').deleteDocument(meiliId); } catch (e) {}
            await prisma.webhookFailure.deleteMany({ where: { shopifyId } });
            failedPayloadsCache.delete(shopifyId);
            retryAttemptsMap.delete(shopifyId);
            console.log(`[Webhook] Cleaned up missing collection ${shopifyId} from DB and Meilisearch.`);
            return true; // Stop retrying
          }
          throw syncErr; // Re-throw other errors so retry logic still applies
        }
        
        // Push to Meilisearch
        try {
          const meiliDoc = {
            id: collection.id.split("/").pop(),
            shopifyId: collection.id,
            handle: collection.handle,
            title: collection.title,
            description: [collection.descriptionHtml, collection.description].filter(Boolean).join(" "),
          };
          await meiliClient.index('collections').updateDocuments([meiliDoc], { primaryKey: 'id' });
        } catch (meiliErr) {
          console.warn(`[Webhook] Meilisearch collection index update skipped/failed for ${shopifyId}: ${meiliErr.message}. Database sync succeeded.`);
          meiliSyncPending = true;
        }
        
        console.log(`[Webhook] Synced collection ${shopifyId} successfully via webhook.`);
      } else if (topic === 'customers/delete') {
        await deleteSingleCustomer(shopifyId);
        console.log(`[Webhook] Deleted customer ${shopifyId} successfully via webhook.`);
      } else if (
        topic === 'customers/create' ||
        topic === 'customers/update' ||
        topic === 'customers/enable' ||
        topic === 'customers/disable'
      ) {
        await syncSingleCustomer(shopifyId, payload);
        console.log(`[Webhook] Synced customer ${shopifyId} (${topic}) successfully via webhook.`);
        
        // Update syncStatus timestamp so dashboard shows latest lastSyncedAt
        try {
          await prisma.syncStatus.upsert({
            where: { type: 'shopify_customers' },
            update: { status: 'complete', updatedAt: new Date() },
            create: { type: 'shopify_customers', status: 'complete', updatedAt: new Date() }
          });
        } catch (statusErr) {
          // non-critical
        }
      } else {
        console.log(`[Webhook] Unhandled webhook topic: ${topic}`);
        return true;
      }
      
      // SUCCESS: Clear failure record from PostgreSQL and caches
      await prisma.webhookFailure.deleteMany({ where: { shopifyId } });
      failedPayloadsCache.delete(shopifyId);
      retryAttemptsMap.delete(shopifyId);
      console.log(`[Webhook Retry Engine] SUCCESS: ${shopifyId} (${topic}) processed successfully. Cleared failure record.`);
      return true;
    } catch (error) {
      attempt++;
      console.error(`[Webhook] Attempt ${attempt} failed for ${shopifyId} (${topic}):`, error.message, error.stack || '');
      
      if (attempt >= maxImmediateRetries) {
        const currentAttempts = (retryAttemptsMap.get(shopifyId) || 0) + 1;
        retryAttemptsMap.set(shopifyId, currentAttempts);

        try {
          const failures = await prisma.webhookFailure.findMany({ where: { shopifyId } });
          if (failures.length > 0) {
            await prisma.webhookFailure.updateMany({
              where: { shopifyId },
              data: { topic, error: error.message, lastAttempt: new Date(), status: 'failed' }
            });
          } else {
            await prisma.webhookFailure.create({
              data: { shopifyId, topic, error: error.message, lastAttempt: new Date(), status: 'failed' }
            });
          }
          console.warn(`[Webhook Retry Engine] Persisted failure for ${shopifyId} (${topic}) [Attempt #${currentAttempts}]. Engine will automatically retry from this point until success.`);
        } catch (dbErr) {
          console.error('[Webhook Retry Engine] Failed to record failure in DB:', dbErr.message);
        }
        return false;
      }
      await new Promise(res => setTimeout(res, 3000 * attempt));
    }
  }
}

export default async function webhookRoutes(fastify, options) {
  // Endpoints for Dashboard
  fastify.get('/failures', async (req, reply) => {
    try {
      const failures = await prisma.webhookFailure.findMany({ where: { status: 'failed' }, orderBy: { lastAttempt: 'desc' } });
      const successCount = await prisma.product.count();
      const meiliStatus = await prisma.syncStatus.findUnique({ where: { type: 'meilisearch' } });
      return reply.send({
        success: true,
        failures,
        successCount,
        failCount: failures.length,
        meiliLastSynced: meiliStatus?.updatedAt,
        queueLength: webhookQueue.length,
        isProcessing: isProcessingQueue
      });
    } catch (err) {
      return reply.status(500).send({ error: 'Failed to fetch webhook failures' });
    }
  });

  fastify.post('/retry', async (req, reply) => {
    try {
      const { shopifyId, topic } = req.body || {};
      if (!shopifyId || !topic) return reply.status(400).send({ error: 'Missing shopifyId or topic' });
      
      // Reset backoff counter for immediate execution
      retryAttemptsMap.set(shopifyId, 0);

      if (!isAlreadyInQueueOrProcessing(shopifyId)) {
        const payload = failedPayloadsCache.get(shopifyId) || null;
        webhookQueue.push({ topic, shopifyId, payload, isRetry: true });
        setImmediate(processWebhookQueue);
      }
      return reply.send({ success: true, message: `Retry initiated for ${shopifyId}` });
    } catch (err) {
      return reply.status(500).send({ error: 'Failed to initiate retry' });
    }
  });

  fastify.post('/retry-all', async (req, reply) => {
    try {
      const failures = await prisma.webhookFailure.findMany({ where: { status: 'failed' } });
      let queuedCount = 0;
      for (const f of failures) {
        if (!f.shopifyId || !f.topic) continue;
        retryAttemptsMap.set(f.shopifyId, 0);
        if (!isAlreadyInQueueOrProcessing(f.shopifyId)) {
          const payload = failedPayloadsCache.get(f.shopifyId) || null;
          webhookQueue.push({ topic: f.topic, shopifyId: f.shopifyId, payload, isRetry: true });
          queuedCount++;
        }
      }
      if (queuedCount > 0) {
        setImmediate(processWebhookQueue);
      }
      return reply.send({ success: true, message: `Retry initiated for ${queuedCount} items`, count: queuedCount });
    } catch (err) {
      return reply.status(500).send({ error: 'Failed to initiate bulk retry' });
    }
  });

  // ── Customer Webhooks Management Endpoints ── //
  fastify.get('/customer-webhooks', async (req, reply) => {
    try {
      const CUSTOMER_TOPICS_GRAPHQL = [
        'CUSTOMERS_CREATE',
        'CUSTOMERS_UPDATE',
        'CUSTOMERS_DELETE',
        'CUSTOMERS_ENABLE',
        'CUSTOMERS_DISABLE',
      ];
      
      const query = `
        query {
          webhookSubscriptions(first: 50) {
            edges {
              node {
                id
                topic
                endpoint {
                  __typename
                  ... on WebhookHttpEndpoint {
                    callbackUrl
                  }
                }
              }
            }
          }
        }
      `;
      
      const data = await shopifyAdminFetch(query);
      const edges = data?.webhookSubscriptions?.edges || [];
      const allWebhooks = edges.map(e => ({
        id: e.node.id,
        topic: e.node.topic,
        callbackUrl: e.node.endpoint?.callbackUrl || null,
      }));

      const customerWebhooks = allWebhooks.filter(w => CUSTOMER_TOPICS_GRAPHQL.includes(w.topic));
      const registeredTopics = new Set(customerWebhooks.map(w => w.topic));
      const missingTopics = CUSTOMER_TOPICS_GRAPHQL.filter(t => !registeredTopics.has(t));

      return reply.send({
        success: true,
        customerWebhooks,
        allWebhooksCount: allWebhooks.length,
        isFullyConfigured: missingTopics.length === 0 && customerWebhooks.length > 0,
        registeredCount: customerWebhooks.length,
        missingTopics,
        supportedTopics: [
          { topic: 'CUSTOMERS_CREATE', event: 'customers/create', description: 'Customer Creation' },
          { topic: 'CUSTOMERS_UPDATE', event: 'customers/update', description: 'Customer Update' },
          { topic: 'CUSTOMERS_DELETE', event: 'customers/delete', description: 'Customer Deletion' },
          { topic: 'CUSTOMERS_ENABLE', event: 'customers/enable', description: 'Customer Account Enabled' },
          { topic: 'CUSTOMERS_DISABLE', event: 'customers/disable', description: 'Customer Account Disabled' },
        ]
      });
    } catch (err) {
      console.error('Error querying Shopify customer webhooks:', err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  fastify.post('/register-customer-webhooks', async (req, reply) => {
    try {
      const { callbackUrl: providedUrl } = req.body || {};
      
      let callbackUrl = providedUrl;
      if (!callbackUrl) {
        callbackUrl = process.env.APP_URL || process.env.PUBLIC_URL || process.env.BACKEND_PUBLIC_URL;
        if (callbackUrl) {
          callbackUrl = `${callbackUrl.replace(/\/+$/, '')}/api/webhooks/shopify`;
        }
      }

      if (!callbackUrl) {
        return reply.status(400).send({
          success: false,
          error: 'Missing callbackUrl. Please provide your public callback URL (e.g., https://your-domain.com/api/webhooks/shopify or ngrok URL)'
        });
      }

      if (!callbackUrl.startsWith('https://')) {
        return reply.status(400).send({
          success: false,
          error: 'Shopify requires an HTTPS callback URL for webhook subscriptions.'
        });
      }

      const topicsToRegister = [
        'CUSTOMERS_CREATE',
        'CUSTOMERS_UPDATE',
        'CUSTOMERS_DELETE',
        'CUSTOMERS_ENABLE',
        'CUSTOMERS_DISABLE',
      ];

      const listQuery = `
        query {
          webhookSubscriptions(first: 50) {
            edges {
              node {
                id
                topic
                endpoint {
                  __typename
                  ... on WebhookHttpEndpoint {
                    callbackUrl
                  }
                }
              }
            }
          }
        }
      `;
      const existingData = await shopifyAdminFetch(listQuery);
      const existingEdges = existingData?.webhookSubscriptions?.edges || [];
      const existingMap = new Map();
      existingEdges.forEach(e => {
        existingMap.set(`${e.node.topic}_${e.node.endpoint?.callbackUrl}`, e.node.id);
      });

      const results = [];
      const mutation = `
        mutation webhookSubscriptionCreate($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
          webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
            userErrors {
              field
              message
            }
            webhookSubscription {
              id
              topic
              endpoint {
                __typename
                ... on WebhookHttpEndpoint {
                  callbackUrl
                }
              }
            }
          }
        }
      `;

      for (const topic of topicsToRegister) {
        const key = `${topic}_${callbackUrl}`;
        if (existingMap.has(key)) {
          results.push({
            topic,
            status: 'already_registered',
            id: existingMap.get(key),
            callbackUrl
          });
          continue;
        }

        try {
          const res = await shopifyAdminFetch(mutation, {
            topic,
            webhookSubscription: {
              callbackUrl,
              format: 'JSON'
            }
          });

          const userErrors = res?.webhookSubscriptionCreate?.userErrors || [];
          if (userErrors.length > 0) {
            results.push({
              topic,
              status: 'error',
              error: userErrors.map(u => u.message).join(', ')
            });
          } else {
            results.push({
              topic,
              status: 'registered',
              id: res?.webhookSubscriptionCreate?.webhookSubscription?.id,
              callbackUrl
            });
          }
        } catch (subErr) {
          results.push({
            topic,
            status: 'error',
            error: subErr.message
          });
        }
      }

      return reply.send({
        success: true,
        callbackUrl,
        results,
        summary: {
          total: topicsToRegister.length,
          registered: results.filter(r => r.status === 'registered' || r.status === 'already_registered').length,
          errors: results.filter(r => r.status === 'error').length
        }
      });
    } catch (err) {
      console.error('Error registering customer webhooks:', err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  fastify.post('/test-customer-webhook', async (req, reply) => {
    try {
      const { topic = 'customers/update', shopifyId, payload } = req.body || {};
      if (!shopifyId && !payload?.id) {
        return reply.status(400).send({ success: false, error: 'shopifyId or payload with id is required' });
      }

      const entityId = shopifyId || (payload?.id ? `gid://shopify/Customer/${payload.id}` : null);
      
      let result = null;
      if (topic === 'customers/delete') {
        result = await deleteSingleCustomer(entityId);
      } else {
        result = await syncSingleCustomer(entityId, payload);
      }

      return reply.send({
        success: true,
        message: `Successfully processed test webhook for ${topic}`,
        entityId,
        data: result
      });
    } catch (err) {
      console.error('Test customer webhook error:', err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  fastify.all('/delete-graphql-webhooks', async (req, reply) => {
    try {
      const CUSTOMER_TOPICS_GRAPHQL = [
        'CUSTOMERS_CREATE',
        'CUSTOMERS_UPDATE',
        'CUSTOMERS_DELETE',
        'CUSTOMERS_ENABLE',
        'CUSTOMERS_DISABLE',
      ];
      
      const listQuery = `
        query {
          webhookSubscriptions(first: 50) {
            edges {
              node {
                id
                topic
              }
            }
          }
        }
      `;
      const data = await shopifyAdminFetch(listQuery);
      const edges = data?.webhookSubscriptions?.edges || [];
      const toDelete = edges.filter(e => CUSTOMER_TOPICS_GRAPHQL.includes(e.node.topic));

      const deleteMutation = `
        mutation webhookSubscriptionDelete($id: ID!) {
          webhookSubscriptionDelete(id: $id) {
            userErrors {
              field
              message
            }
            deletedWebhookSubscriptionId
          }
        }
      `;

      const results = [];
      for (const item of toDelete) {
        try {
          await shopifyAdminFetch(deleteMutation, { id: item.node.id });
          results.push({ id: item.node.id, topic: item.node.topic, deleted: true });
        } catch (e) {
          results.push({ id: item.node.id, topic: item.node.topic, error: e.message });
        }
      }

      return reply.send({ success: true, deletedCount: results.length, results });
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // Override JSON parser for this scope to capture the raw body
  // Override JSON parser for this scope to capture the exact raw body Buffer for HMAC verification
  fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, function (req, body, done) {
    try {
      req.rawBody = body; // Exact raw buffer
      const json = JSON.parse(body.toString('utf8'));
      done(null, json);
    } catch (err) {
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  fastify.post('/shopify', async (req, reply) => {
    try {
      const hmac = req.headers['x-shopify-hmac-sha256'];
      const topic = req.headers['x-shopify-topic'];
      const shop = req.headers['x-shopify-shop-domain'];

      if (!hmac || !topic || !shop) {
        return reply.status(401).send({ error: 'Missing Shopify headers' });
      }

      const possibleSecrets = [
        process.env.SHOPIFY_WEBHOOK_SECRET,
        process.env.SHOPIFY_API_SECRET,
        process.env.SHOPIFY_SECRET
      ].filter(Boolean).map(s => s.trim());

      if (possibleSecrets.length === 0) {
        console.error("SHOPIFY_WEBHOOK_SECRET is not configured in .env");
        return reply.status(500).send({ error: 'Webhook secret not configured' });
      }

      const rawPayload = req.rawBody || Buffer.from('');
      const isValid = possibleSecrets.some(sec => {
        const hash = crypto
          .createHmac('sha256', sec)
          .update(rawPayload)
          .digest('base64');
        return hash === hmac;
      });

      if (!isValid) {
        const generatedHash = crypto
          .createHmac('sha256', possibleSecrets[0])
          .update(rawPayload)
          .digest('base64');
        console.error("Webhook HMAC validation failed", {
          generatedHash,
          hmac,
          topic,
          secretsTested: possibleSecrets.length
        });
        return reply.status(401).send({ error: 'Unauthorized webhook request' });
      }

      const payload = req.body;
      const entityId = payload.id;

      if (!entityId) {
        return reply.status(400).send({ error: 'Missing ID in payload' });
      }

      let shopifyId;
      if (topic.startsWith('products/')) {
        shopifyId = `gid://shopify/Product/${entityId}`;
      } else if (topic.startsWith('collections/')) {
        shopifyId = `gid://shopify/Collection/${entityId}`;
      } else if (topic.startsWith('customers/')) {
        shopifyId = `gid://shopify/Customer/${entityId}`;
      } else {
        shopifyId = entityId.toString();
      }
      
      console.log(`Received Webhook: ${topic} for Entity: ${shopifyId}`);

      // Respond 200 OK immediately to Shopify to prevent timeout
      reply.status(200).send({ success: true });

      // For customer events, queue immediately without debounce for real-time responsiveness
      if (topic.startsWith('customers/')) {
        webhookQueue.push({ topic, shopifyId, payload });
        setImmediate(processWebhookQueue);
        return;
      }

      // For order events, process immediately into PostgreSQL workflow_orders
      if (topic.startsWith('orders/')) {
        try {
          if (topic === 'orders/cancelled' || topic === 'orders/delete') {
            await cancelWorkflowOrderInPostgres(payload, payload.cancel_reason || `Shopify webhook: ${topic}`);
          } else {
            await upsertWorkflowOrderInPostgres(payload);
          }
          console.log(`[Workflow] Successfully processed order webhook ${topic} for #${payload.order_number || payload.id}`);
        } catch (orderErr) {
          console.error(`[Workflow] Error processing order webhook ${topic}:`, orderErr);
        }
        return;
      }

      // Debounce and deduplicate webhooks before queuing
      scheduleWebhookProcessing(topic, shopifyId);

      return;
    } catch (error) {
      console.error('Webhook error:', error);
      if (!reply.sent) {
        reply.status(500).send({ error: 'Internal Server Error' });
      }
    }
  });

  // Dedicated order webhook endpoints
  const orderWebhookHandler = async (req, reply) => {
    try {
      const topic = req.headers['x-shopify-topic'] || 'orders/create';
      const payload = req.body;

      if (!payload || !payload.id) {
        return reply.status(400).send({ error: 'Missing order payload or ID' });
      }

      reply.status(200).send({ success: true });

      if (topic === 'orders/cancelled' || topic === 'orders/delete') {
        await cancelWorkflowOrderInPostgres(payload, payload.cancel_reason || `Shopify webhook: ${topic}`);
      } else {
        await upsertWorkflowOrderInPostgres(payload);
      }
      console.log(`[Workflow] Order webhook ${topic} processed for #${payload.order_number || payload.id}`);
    } catch (err) {
      console.error('[Workflow] Error handling order webhook:', err);
      if (!reply.sent) reply.status(500).send({ error: err.message });
    }
  };

  fastify.post('/shopify/orders', orderWebhookHandler);
  fastify.post('/orders', orderWebhookHandler);
  fastify.get('/shopify/orders', async (req, reply) => reply.send({ status: 'ok', service: 'Workflow Order Webhook' }));
  fastify.get('/orders', async (req, reply) => reply.send({ status: 'ok', service: 'Workflow Order Webhook' }));
}

// ---------------------------------------------------------------------------
// Daily Scheduled Tasks
// ---------------------------------------------------------------------------
function scheduleDailyAt9PMIST() {
  const now = new Date();
  
  // IST is UTC + 5:30. 9:00 PM IST = 21:00 IST = 15:30 UTC
  const target = new Date();
  target.setUTCHours(15, 30, 0, 0);

  if (now.getTime() > target.getTime()) {
    // If it's already past 9 PM IST today, schedule for tomorrow
    target.setUTCDate(target.getUTCDate() + 1);
  }

  const msToNext = target.getTime() - now.getTime();
  console.log(`[Scheduler] Next review sync scheduled in ${Math.round(msToNext / 1000 / 60)} minutes (9:00 PM IST)`);
  
  setTimeout(() => {
    console.log('[Scheduler] Running daily review sync at 9:00 PM IST...');
    fetch("http://localhost:3000/api/sync-reviews", { method: "POST" }).catch(e => {
      console.error('[Scheduler] Failed to trigger review sync:', e.message);
    });
    
    // Schedule the next one for tomorrow
    scheduleDailyAt9PMIST();
  }, msToNext);
}

// Start scheduler immediately when server boots
scheduleDailyAt9PMIST();
