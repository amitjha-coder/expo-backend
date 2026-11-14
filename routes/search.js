import { prisma } from "../utils/prisma.js";
import { resolveSearchMatch, extractSearchIntent } from "../utils/search.js";
import { formatProductForFrontend } from "../utils/productFormatter.js";
import { calculateFilters, normalizeMobileFilters, filterProducts, getLoadedCache } from "../utils/filters.js";
import { Meilisearch } from 'meilisearch';
import { generateImageEmbedding } from '../utils/ai.js';
import { syncSingleCollection } from '../utils/shopifySync.js';
import dotenv from 'dotenv';

dotenv.config();

const meiliClient = new Meilisearch({
  host: process.env.MEILI_HOST || "http://127.0.0.1:7700",
  apiKey: process.env.MEILI_MASTER_KEY || "gHl_mhYJ4BMPtqjnbccrjV5oWIEX54-zHy_pIiR2y_w",
});

export default async function searchRoute(fastify) {
  fastify.get("/", async (request, reply) => {
    try {
      const { q: query, limit = 20, page = 1, sort, handle } = request.query;

      const limitNum = parseInt(limit, 10);
      const pageNum = parseInt(page, 10);
      
      const sortMap = {
        relevance: { title: 'asc' },
        featured: { title: 'asc' },
        best_selling: { title: 'asc' }, 
        az: { title: 'asc' },
        za: { title: 'desc' },
        price_low_high: { price: 'asc' },
        price_high_low: { price: 'desc' },
        date_new_old: { createdAt: 'desc' },
        date_old_new: { createdAt: 'asc' }
      };

      const sortConfig = sortMap[sort] || sortMap.featured;

      let baseFilter = { status: "ACTIVE", isPublished: true };

      if (handle && handle !== "all") {
        baseFilter.collectionHandles = { has: handle };
      }

      const collectionLimit = request.query.collectionLimit ? parseInt(request.query.collectionLimit, 10) : 10;

      // Add dynamic filters from query params
      let rawFilters = {};
      if (request.query.filters) {
        try {
          rawFilters = JSON.parse(request.query.filters);
        } catch (e) {
          fastify.log.warn("Failed to parse filters json in search text");
        }
      }

      // Use Meilisearch for text queries
      let matchedIds = null;
      let matchedKeywords = null;
      
      const { filter: intentFilter, normalizedQuery } = extractSearchIntent(query || "");
      let cleanSearchQuery = normalizedQuery || query || "";
      cleanSearchQuery = cleanSearchQuery.replace(/\b(?:sku|sky)\b/gi, "").trim();
      
      if (cleanSearchQuery && cleanSearchQuery.trim().length > 0) {
        try {
           const cleanQuery = cleanSearchQuery.trim();
           const queryNoHyphens = cleanQuery.replace(/-/g, "");
           const querySpaces = cleanQuery.replace(/-/g, " ");

           // Search variations
           const [resExact, resNoHyphens, resSpaces] = await Promise.all([
               meiliClient.index('products').search(cleanQuery, { limit: 1000, matchingStrategy: 'all' }),
               meiliClient.index('products').search(queryNoHyphens, { limit: 1000, matchingStrategy: 'all' }),
               meiliClient.index('products').search(querySpaces, { limit: 1000, matchingStrategy: 'all' })
           ]);

           const idScores = new Map();
           
           const addHits = (hits, weight) => {
               hits.forEach((h, index) => {
                   // Tiebreaker preserves Meilisearch's internal relevance ranking
                   const tieBreaker = (hits.length > 0) ? ((hits.length - index) / hits.length) * 0.1 : 0;
                   idScores.set(h.id, (idScores.get(h.id) || 0) + weight + tieBreaker);
               });
           };

           addHits(resExact.hits, 100);
           if (queryNoHyphens !== cleanQuery) addHits(resNoHyphens.hits, 80);
           if (querySpaces !== cleanQuery) addHits(resSpaces.hits, 80);

           matchedIds = Array.from(idScores.keys());
           
           // Mimic Shopify's broad matching: if strict search yields fewer than 1000 results, blend in OR matches
           if (matchedIds.length < 1000) {
               // Split by spaces or hyphens, keep words longer than 1 character, limit to 8 words to avoid abuse
               const words = cleanQuery.split(/[\s-]+/).filter(w => w.length > 1).slice(0, 8);
               if (words.length > 1) {
                   await Promise.all(words.map(async (word) => {
                       try {
                           const res = await meiliClient.index('products').search(word, { limit: 1000 });
                           // Adding hit with score 1. Strict matches already have >= 100.
                           addHits(res.hits, 1);
                       } catch (err) {
                           fastify.log.warn(`Meilisearch fallback failed for word: ${word}`);
                       }
                   }));
               }
           }
           
           // Sort IDs by score descending (most exact/word matches first)
           matchedIds = Array.from(idScores.entries())
               .sort((a, b) => b[1] - a[1])
               .map(entry => entry[0]);
           
           if (cleanQuery.length >= 3) {
               try {
                   const orConditions = [
                       { sku: { contains: cleanQuery, mode: 'insensitive' } }
                   ];
                   
                   const parts = cleanQuery.split(/[\s-]+/).filter(p => p.length >= 2);
                   if (parts.length > 1) {
                       orConditions.push({
                           AND: parts.map(p => ({ sku: { contains: p, mode: 'insensitive' } }))
                       });
                   }
                   
                   const skuMatches = await prisma.variant.findMany({
                       where: { OR: orConditions },
                       select: { productId: true }
                   });
                   
                   if (skuMatches.length > 0) {
                       const idSet = new Set(matchedIds);
                       const skuProductIds = skuMatches.map(v => v.productId);
                       const newMatchedIds = [];
                       for (const pid of skuProductIds) {
                           if (!idSet.has(pid)) {
                               newMatchedIds.push(pid);
                               idSet.add(pid);
                           }
                       }
                       matchedIds = [...newMatchedIds, ...matchedIds];
                   }
               } catch (skuErr) {
                   fastify.log.warn("Failed to query SKU matches: " + skuErr.message);
               }
           }

           matchedKeywords = query.trim();
        } catch (err) {
           fastify.log.error("Meilisearch text search failed", err);
        }
      }

      // Resolve the search match using our utility
      const { filter: resolvedFilter, matchedCollections } = await resolveSearchMatch(prisma, query || "", baseFilter, collectionLimit, matchedIds);
      
      const isLite = request.query.lite === 'true';
      let paginatedProducts = [];
      let filtersResponse = [];
      let total = 0;
      let products = [];

      // Load lightweight cache of all products
      const allCachedProducts = await getLoadedCache();
      products = allCachedProducts.filter(p => p.status === 'ACTIVE' || p.isVisible !== false); // basic safety

      // 1. Apply Base Filters (Handle, Matched IDs, and Intent Price)
      if (handle && handle !== "all") {
         products = products.filter(p => p.collectionHandles && p.collectionHandles.includes(handle));
      }
      
      const getCalculatedPrice = (prod) => {
         let variants = prod.variants || [];
         let priceVal = 0;
         if (variants.length > 0) {
            const inStock = variants.find(v => v.inStock === true || String(v.inStock) === "true");
            const target = inStock || variants[0];
            if (target.price) priceVal = typeof target.price === 'object' ? Number(target.price.amount || 0) : Number(target.price);
         } else {
            if (prod.price) priceVal = typeof prod.price === 'object' ? Number(prod.price.amount || 0) : Number(prod.price);
         }
         return priceVal || 0;
      };

      if (intentFilter && intentFilter.price) {
         products = products.filter(p => {
             const price = getCalculatedPrice(p);
             let pass = true;
             if (intentFilter.price.lte !== undefined) pass = pass && price <= intentFilter.price.lte;
             if (intentFilter.price.gte !== undefined) pass = pass && price >= intentFilter.price.gte;
             return pass;
         });
      }

      if (intentFilter && intentFilter.size) {
         products = products.filter(p => {
             const sizeStr = String(intentFilter.size);
             const variants = p.variants || [];
             if (variants.length === 0) return false;
             
             return variants.some(v => {
                 if (v.inStock !== true && String(v.inStock) !== "true") return false;
                 
                 const vMeta = v.metafields || {};
                 let sizeInv = vMeta.ring_size_inventory;
                 if (typeof sizeInv === 'string' && sizeInv.startsWith('[')) {
                     try { sizeInv = JSON.parse(sizeInv); } catch(e){}
                 }
                 if (Array.isArray(sizeInv)) {
                     if (sizeInv.some(s => String(s) === sizeStr)) return true;
                 } else if (sizeInv && String(sizeInv) === sizeStr) {
                     return true;
                 }
                 
                 if (v.title && new RegExp(`\\b${sizeStr}\\b`, 'i').test(v.title)) return true;
                 if (v.options && Array.isArray(v.options) && v.options.some(o => String(o) === sizeStr)) return true;
                 
                 return false;
             });
         });
      }
      
      if (matchedIds && matchedIds.length > 0) {
         const idSet = new Set(matchedIds);
         products = products.filter(p => idSet.has(p.id));
         
         // Maintain relevance order from Meilisearch if sorting by relevance
         if (!sort || sort === 'relevance') {
            const idMap = new Map();
            products.forEach(p => idMap.set(p.id, p));
            products = matchedIds.map(id => idMap.get(id)).filter(Boolean);
            
            // Post-process to push exact title/type matches to the very top (e.g. prioritize Rings for "blue gemstone ring")
            if (query && query.trim().length > 0) {
               const queryWords = query.toLowerCase().split(/[\s-]+/).filter(w => w.length > 2 || w === 'om' || w === 'ox');
               if (queryWords.length > 0) {
                  const getBoostScore = (p) => {
                     let score = 0;
                     const title = (p.title || "").toLowerCase();
                     const pType = (p.productType || "").toLowerCase();
                     
                     if (title.includes(query.toLowerCase())) score += 1000;
                     
                     let titleMatches = 0;
                     let typeMatches = 0;
                     queryWords.forEach(w => {
                        try {
                           const regex = new RegExp(`\\b${w}\\b`, 'i');
                           if (regex.test(title)) titleMatches++;
                           if (regex.test(pType)) typeMatches++;
                        } catch(e) {}
                     });
                     
                     if (titleMatches === queryWords.length) score += 500;
                     score += titleMatches * 100;
                     score += typeMatches * 50;
                     
                     return score;
                  };
                  
                  products = products.map((p, index) => ({ p, score: getBoostScore(p), index }))
                     .sort((a, b) => {
                        if (b.score !== a.score) return b.score - a.score;
                        return a.index - b.index; // Stable sort fallback to Meilisearch order
                     })
                     .map(item => item.p);
               }
            }
         }
      } else if (matchedIds && matchedIds.length === 0) {
         // Meilisearch returned an explicit empty match
         if (matchedCollections && matchedCollections.length > 0) {
            const fallbackHandle = matchedCollections[0].handle;
            products = products.filter(p => p.collectionHandles && p.collectionHandles.includes(fallbackHandle));
         } else {
            products = [];
         }
      }

      // 2. Calculate Side-Bar Filters BEFORE applying active user filters (only on full search)
      const normalizedFilters = normalizeMobileFilters(rawFilters);
      if (!isLite) {
         filtersResponse = await calculateFilters("all", "", normalizedFilters, products);
      }

      // 3. Apply User Selected Filters (if any)
      if (Object.keys(normalizedFilters).length > 0) {
         products = filterProducts(products, normalizedFilters);
      }

      // 4. Apply Sorting (if not relevance)
      if (sort && sort !== 'relevance') {
         products.sort((a, b) => {
            if (sort === 'price_low_high') return getCalculatedPrice(a) - getCalculatedPrice(b);
            if (sort === 'price_high_low') return getCalculatedPrice(b) - getCalculatedPrice(a);
            if (sort === 'az') return (a.title || "").localeCompare(b.title || "");
            if (sort === 'za') return (b.title || "").localeCompare(a.title || "");
            return 0; // fallback
         });
      }

      total = products.length;
      
      // 5. Paginate in memory
      const paginatedIds = products.slice((pageNum - 1) * limitNum, pageNum * limitNum).map(p => p.id);
      
      // 6. Fetch FULL product details with variants from DB only for the 20 items on current page
      if (paginatedIds.length > 0) {
         const rawProducts = await prisma.product.findMany({
            where: { id: { in: paginatedIds } },
            include: { variants: true }
         });
         
         const rawMap = new Map();
         rawProducts.forEach(p => rawMap.set(p.id, p));
         // Restore correct sorted order
         paginatedProducts = paginatedIds.map(id => rawMap.get(id)).filter(Boolean);
      }

      // Track search term in dashboard
      if (query && query.trim().length > 0 && (!isLite || pageNum === 1)) {
         try {
           const deliveredResult = total > 0;
           const searchMeta = JSON.stringify({ productsCount: total });
           await prisma.searchTerm.upsert({
             where: { term: query.trim().toLowerCase() },
             create: { term: query.trim().toLowerCase(), count: 1, deliveredResult, matchedKeywords: searchMeta },
             update: { count: { increment: 1 }, deliveredResult, matchedKeywords: searchMeta, lastSearchedAt: new Date() }
           });
         } catch(e) {
           fastify.log.error("Failed to track search term", e);
         }
      }

      const formattedProducts = paginatedProducts.map(p => {
        const fp = formatProductForFrontend(p);
        if (isLite) {
          return {
            id: fp.id,
            shopifyId: fp.shopifyId,
            title: fp.title,
            handle: fp.handle,
            image: fp.image,
            price: fp.price,
            compare_price: fp.compare_price
          };
        }
        return fp;
      });

      const formattedCollections = (matchedCollections || []).map(c => {
        if (isLite) {
          return {
            id: c.id,
            title: c.title,
            handle: c.handle,
            image: c.image
          };
        }
        return c;
      });

      return reply.send({
        products: formattedProducts,
        collections: formattedCollections,
        filters: filtersResponse,
        pagination: {
          total,
          page: pageNum,
          limit: limitNum,
          totalPages: Math.ceil(total / limitNum)
        }
      });

    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to search products", message: error.message });
    }
  });

  fastify.post("/track", async (request, reply) => {
    try {
      const { productId } = request.body || {};
      if (!productId) {
        return reply.status(400).send({ error: "productId is required" });
      }

      await prisma.product.update({
        where: { shopifyId: productId.includes("gid://") ? productId : `gid://shopify/Product/${productId}` },
        data: { searchClicks: { increment: 1 } }
      }).catch(async () => {
         // Fallback if productId is the UUID
         await prisma.product.update({
            where: { id: productId },
            data: { searchClicks: { increment: 1 } }
         });
      });

      return reply.send({ success: true });
    } catch (error) {
      fastify.log.error("Search track error:", error);
      return reply.send({ success: false });
    }
  });

  fastify.post("/image", async (request, reply) => {
    try {
      const data = await request.file();
      if (!data) {
        return reply.status(400).send({ error: "No image file provided" });
      }

      const buffer = await data.toBuffer();
      const embedding = await generateImageEmbedding(buffer);

      const { limit = 12, cursor = 1, sort } = request.query;
      const limitNum = parseInt(limit, 10);
      const pageNum = parseInt(cursor, 10);
      const offset = (pageNum - 1) * limitNum;

      let rawFilters = {};
      if (request.query.filters) {
        try {
          rawFilters = JSON.parse(request.query.filters);
        } catch (e) {
          fastify.log.warn("Failed to parse filters json in search/image");
        }
      }

      // Meilisearch SDK v0.33+ uses 'hybrid' for vector search
      // The 'vector' key at root level was deprecated — use hybrid.embedder + vector together
      const meiliSearchRes = await meiliClient.index('products').search('', {
        hybrid: {
          embedder: 'default',
          semanticRatio: 1.0  // 1.0 = pure visual similarity (stricter matching)
        },
        vector: embedding,
        limit: 200 
      });

      // User requested strictly 90% match or higher
      const hasSemanticScore = meiliSearchRes.hits.length > 0 && meiliSearchRes.hits[0]._semanticScore !== undefined;
      
      const matchedIds = meiliSearchRes.hits
        .filter(h => !hasSemanticScore || h._semanticScore >= 0.90)
        .map(h => h.id);

      if (matchedIds.length === 0) {
        return reply.send({
          products: [],
          collections: [],
          filters: [],
          pagination: { total: 0, page: pageNum, limit: limitNum, totalPages: 0 }
        });
      }

      // Now query Prisma for those IDs
      let baseFilter = { 
        id: { in: matchedIds },
        status: "ACTIVE", 
        isVisible: true,
        isPublished: true 
      };

      const sortMap = {
        relevance: { title: 'asc' },
        featured: { title: 'asc' },
        best_selling: { title: 'asc' }, 
        az: { title: 'asc' },
        za: { title: 'desc' },
        price_low_high: { price: 'asc' },
        price_high_low: { price: 'desc' },
        date_new_old: { createdAt: 'desc' },
        date_old_new: { createdAt: 'asc' }
      };

      const sortConfig = sortMap[sort] || sortMap.featured;

      let products = await prisma.product.findMany({
        where: baseFilter,
        orderBy: (sort === 'relevance' || !sort) ? undefined : sortConfig,
        include: { variants: true }
      });

      // If sorting by relevance (visual similarity), preserve the Meilisearch order
      if (!sort || sort === 'relevance') {
        const idMap = new Map();
        products.forEach(p => idMap.set(p.id, p));
        products = matchedIds.map(id => idMap.get(id)).filter(Boolean);
      }

      // Calculate filters based on the ALL matched products (Unfiltered options for the UI)
      const normalizedFilters = normalizeMobileFilters(rawFilters);
      const filtersResponse = await calculateFilters("all", "", normalizedFilters, products);

      // Apply the user's selected filters in-memory (just like Collection filtering)
      if (Object.keys(normalizedFilters).length > 0) {
        products = filterProducts(products, normalizedFilters);
      }

      const total = products.length;
      
      // Paginate locally
      const paginatedProducts = products.slice(offset, offset + limitNum);

      const formattedProducts = paginatedProducts.map(p => formatProductForFrontend(p));

      return reply.send({
        products: formattedProducts,
        collections: [],
        filters: filtersResponse,
        pagination: { total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) }
      });

    } catch (error) {
      fastify.log.error("Image search error: " + error.message, error);
      return reply.status(500).send({ error: "Failed to search by image", message: error.message });
    }
  });

  // ─── Sync Synonyms to Meilisearch ──────────────────────────────────────────
  // Called automatically by the dashboard whenever synonyms are saved/deleted
  fastify.post("/sync-synonyms", async (request, reply) => {
    try {
      const synonymsCursor = await prisma.searchSynonym.findMany();
      let meiliSynonyms = {};

      synonymsCursor.forEach(doc => {
        if (doc.title && doc.synonyms) {
          const titleLower = doc.title.toLowerCase();
          let synList = [];
          if (Array.isArray(doc.synonyms)) {
            synList = doc.synonyms.map(s => {
              if (typeof s === 'string') return s.trim().toLowerCase();
              if (s && s.text) return String(s.text).trim().toLowerCase();
              if (s && s.value) return String(s.value).trim().toLowerCase();
              return String(s).trim().toLowerCase();
            }).filter(Boolean);
          } else if (typeof doc.synonyms === 'string') {
            synList = doc.synonyms.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
          }

          meiliSynonyms[titleLower] = synList;
          synList.forEach(syn => {
            if (!meiliSynonyms[syn]) meiliSynonyms[syn] = [];
            if (!meiliSynonyms[syn].includes(titleLower)) meiliSynonyms[syn].push(titleLower);
          });
        }
      });

      // Push synonyms to both products and collections indexes
      await Promise.all([
        meiliClient.index('products').updateSettings({ synonyms: meiliSynonyms }),
        meiliClient.index('collections').updateSettings({ synonyms: meiliSynonyms }),
      ]);

      fastify.log.info(`✅ Synonyms synced to Meilisearch: ${synonymsCursor.length} groups`);
      return reply.send({ success: true, groups: synonymsCursor.length });
    } catch (err) {
      fastify.log.error("Synonym sync error:", err.message);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  fastify.get("/debug", async (request, reply) => {
    try {
      const { q } = request.query;
      if (!q) return reply.send({ error: "No query" });
      
      let matchedIds = null;
      let meiliRes = null;
      try {
        meiliRes = await meiliClient.index('products').search(q.trim(), { limit: 100 });
        matchedIds = meiliRes.hits.map(h => h.id);
      } catch(e) {
        return reply.send({ step: "meilisearch", error: e.message });
      }

      const { filter: resolvedFilter, matchedCollections } = await resolveSearchMatch(prisma, q, { status: "ACTIVE", isPublished: true }, 5, matchedIds);
      
      const count = await prisma.product.count({ where: resolvedFilter });
      const products = await prisma.product.findMany({ where: resolvedFilter, take: 5, select: { id: true, title: true, status: true, isPublished: true } });

      return reply.send({
        query: q,
        meilisearch_hits_count: meiliRes.hits.length,
        meilisearch_hits_sample: meiliRes.hits.slice(0, 3).map(h => ({ id: h.id, title: h.title })),
        resolved_filter: resolvedFilter,
        prisma_count: count,
        prisma_sample: products,
      });
    } catch(err) {
      return reply.send({ error: err.message, stack: err.stack });
    }
  });

  fastify.get("/sync-stores", async (request, reply) => {
    try {
      const { prisma } = await import('../utils/prisma.js');
      const results = [];
      const targets = ["paschim-vihar", "lajpat-nagar-store"];

      for (const handle of targets) {
        try {
          // Forcefully use Storefront API because Admin API is mysteriously blocking access!
          const query = `
            query {
              collection(handle: "${handle}") {
                id
                title
                handle
                description
                descriptionHtml
                updatedAt
                image { url altText }
              }
            }
          `;
          
          const storeUrl = process.env.SHOPIFY_STORE || process.env.SHOPIFYSTORE;
          const token = process.env.STOREFRONT_TOKEN || process.env.SHOPIFY_STOREFRONT_TOKEN;
          
          const res = await fetch(`https://${storeUrl}/api/2024-10/graphql.json`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Shopify-Storefront-Access-Token": token
            },
            body: JSON.stringify({ query })
          });
          
          const json = await res.json();
          const c = json?.data?.collection;
          
          if (c && c.id) {
            // Reformat Storefront ID if needed, but it's usually gid://shopify/Collection/...
            const mappedCollection = {
              id: c.id,
              title: c.title || "",
              handle: c.handle || "",
              description: c.description || null,
              descriptionHtml: c.descriptionHtml || null,
              image: c.image ? { url: c.image.url, altText: c.image.altText } : null,
              updatedAt: new Date(c.updatedAt || Date.now())
            };
            
            await prisma.collection.upsert({
              where: { id: c.id },
              update: mappedCollection,
              create: mappedCollection
            });
            
            results.push({ handle, status: "success", id: c.id, source: "storefront_api" });
          } else {
            results.push({ handle, status: "not_found_in_storefront", raw: json });
          }
        } catch (e) {
          results.push({ handle, status: "error", message: e.message });
        }
      }
      
      return reply.send({ success: true, results });
    } catch(err) {
      return reply.send({ success: false, error: err.message, stack: err.stack });
    }
  });
}

