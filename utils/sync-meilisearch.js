import * as dotenv from 'dotenv';
dotenv.config();

import { Meilisearch } from 'meilisearch';
import { prisma } from './prisma.js';

const client = new Meilisearch({
  host: process.env.MEILI_URL || process.env.MEILI_HOST || 'http://127.0.0.1:7700',
  apiKey: process.env.MEILI_KEY || process.env.MEILI_MASTER_KEY || "gHl_mhYJ4BMPtqjnbccrjV5oWIEX54-zHy_pIiR2y_w",
});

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
    price: Number(selectedVariant.price || node.price || 0),
    compare_price: Number(selectedVariant.compare_price || node.comparePrice || 0) || null,
    selectedColor: selectedVariant.color || null,
    colors: [...new Set(variants.map((v) => v.color).filter(Boolean))],
    image: selectedVariant.image || node.image || null,
    altText: selectedVariant.altText || "",
    variants,
    reviewsCount: node.reviewStats?.count || 0,
    reviewsAverage: node.reviewStats?.average || 0,
    inStockCount: variants.filter((v) => v.inStock).length,
    inStock: variants.some(v => v.inStock) || node.inStock === true || node.inStock === "true" || node.inventory_quantity > 0,
    _vectors: { default: node.imageEmbedding || null }
  };
};

async function sync() {
  console.log("Connecting to PostgreSQL to fetch products...");
  const products = await prisma.product.findMany({ where: { isVisible: true } });

  console.log(`Found ${products.length} products. Formatting for Meilisearch...`);
  const documents = products.map(mapProductForSearch);

  console.log("Connecting to local Meilisearch (port 7700)...");
  const index = client.index('products');

  console.log("Fetching search_synonyms to build Meilisearch dictionary...");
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
                if (s && s.id) return String(s.id).trim().toLowerCase();
                return String(s).trim().toLowerCase();
            });
        } else if (typeof doc.synonyms === 'string') {
            synList = doc.synonyms.split(',').map(s => s.trim().toLowerCase());
        }
        
        meiliSynonyms[titleLower] = synList;
        synList.forEach(syn => {
           if (!meiliSynonyms[syn]) meiliSynonyms[syn] = [];
           if (!meiliSynonyms[syn].includes(titleLower)) meiliSynonyms[syn].push(titleLower);
        });
     }
  });

  console.log("Configuring products index settings (Searchable, Filterable, Synonyms, StopWords)...");
  await index.updateSettings({
    searchableAttributes: [
      'title',
      'handle',
      'vendor',
      'productType',
      'tags',
      'description',
      'searchableText'
    ],
    filterableAttributes: [
      'price',
      'colors',
      'productType',
      'vendor',
      'tags',
      'inStock',
      'shop_for',
      'weight',
      'carat_range',
      'material_type',
      'finishing',
      'fit',
      'diamond_shape',
      'gemstone_shape',
      'in_store_available',
      'ring_size_inventory',
      'metal_purity'
    ],
    sortableAttributes: [
      'price',
      'inStock'
    ],
    synonyms: meiliSynonyms,
    stopWords: ['best', 'top', 'affordable', 'cheap', 'beautiful', 'awesome', 'latest', 'new', 'buy', 'show', 'me']
  });

  console.log("Pushing products...");
  const response = await index.updateDocuments(documents, { primaryKey: 'id' });
  console.log(`Pushed products! Task UID: ${response.taskUid}`);
  
  console.log("Fetching collections for Meilisearch...");
  const collections = await prisma.collection.findMany();
  const collectionDocs = collections.map(c => ({
     id: c.id || c._id.toString(),
     title: c.title,
     handle: c.handle,
     seo_keywords: c.metafields?.custom?.seo_keywords || []
  }));
  
  const colIndex = client.index('collections');
  await colIndex.updateSettings({
    searchableAttributes: ['title', 'handle', 'seo_keywords'],
    synonyms: meiliSynonyms,
    stopWords: ['best', 'top', 'affordable', 'cheap', 'beautiful', 'awesome', 'latest', 'new', 'buy', 'show', 'me']
  });
  
  console.log("Pushing collections...");
  const colResponse = await colIndex.updateDocuments(collectionDocs, { primaryKey: 'id' });
  console.log(`Pushed collections! Task UID: ${colResponse.taskUid}`);
  
  console.log("Waiting for indexing to complete...");
  try {
    await client.waitForTask(response.taskUid);
    await client.waitForTask(colResponse.taskUid);
  } catch(e) {
    console.log("Waiting for task failed, but documents were pushed.", e.message);
  }
  
  process.exit(0);
}

sync().catch(console.error);
