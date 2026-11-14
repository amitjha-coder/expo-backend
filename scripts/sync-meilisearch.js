import { prisma } from '../utils/prisma.js';
import { Meilisearch } from 'meilisearch';
import dotenv from 'dotenv';
dotenv.config();

const meiliClient = new Meilisearch({
  host: process.env.MEILI_HOST || "http://127.0.0.1:7700",
  apiKey: process.env.MEILI_MASTER_KEY || "gHl_mhYJ4BMPtqjnbccrjV5oWIEX54-zHy_pIiR2y_w",
});

function mapProductForSearch(node) {
  const variants = node.variants || [];
  const selectedVariant = variants.find((v) => v.inStock) || variants[0] || {};
  
  return {
    id: node.id,
    shopifyId: node.shopifyId,
    title: node.title,
    handle: node.handle,
    vendor: node.vendor || "",
    productType: node.type || "",
    tags: node.tags || [],
    description: [node.description, node.seo?.title, node.seo?.description].filter(Boolean).join(" "),
    searchableText: [
      ...(node.variants || []).map(v => {
        const sku = v.sku || "";
        return `${v.title || ""} ${sku} ${sku.replace(/-/g, "")} ${sku.replace(/-/g, " ")}`.trim();
      }),
      (variants.some(v => v.color) || node.colors?.length > 0) ? "color colors" : "",
      (variants.some(v => v.size)) ? "size sizes" : "",
      node.productMetafields?.custom?.seo_keywords,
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
}

async function main() {
  console.log("Connecting to PostgreSQL...");
  const products = await prisma.product.findMany({ 
    where: { isVisible: true },
    include: { variants: true }
  });

  console.log(`Found ${products.length} products. Loading synonyms from DB...`);

  // Load synonyms from dashboard/search-terms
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
  console.log(`Loaded ${synonymsCursor.length} synonym groups. Configuring Meilisearch...`);

  try {
    await meiliClient.index('products').updateSettings({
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
        'productType',
        'vendor',
        'price',
        'colors',
        'tags',
        'inStock'
      ],
      synonyms: meiliSynonyms,
      stopWords: ['best', 'top', 'affordable', 'cheap', 'beautiful', 'awesome', 'latest', 'new', 'buy', 'show', 'me']
    });
    console.log("Settings + synonyms updated.");
  } catch (err) {
    console.error("Warning: Failed to update settings:", err.message);
  }

  const batchSize = 100;
  for (let i = 0; i < products.length; i += batchSize) {
    const batch = products.slice(i, i + batchSize).map(mapProductForSearch);
    try {
      await meiliClient.index('products').updateDocuments(batch, { primaryKey: 'id' });
      console.log(`Pushed batch ${i / batchSize + 1} (${batch.length} items)...`);
    } catch (err) {
      console.error(`Failed to push batch:`, err.message);
    }
  }

  console.log("Meilisearch sync complete!");
  process.exit(0);
}

main().catch(console.error);
