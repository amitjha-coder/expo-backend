import { prisma } from './prisma.js';
import { shopifyAdminFetch } from './shopifyAdminFetch.js';
import { calculatePriceBreakup } from './priceEngine.js';
import { fetchNectorReviews } from './nector.js';
import { fetchWithRetry } from './helpers.js';
import { invalidatePublishedVariantsCache } from './publishedVariants.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function syncSingleProduct(shopifyId) {
  const SHOPIFY_DOMAIN = process.env.SHOPIFY_STORE || process.env.SHOPIFYSTORE;
  const ACCESS_TOKEN = process.env.ADMIN_TOKEN || process.env.SHOPIFY_ADMIN_TOKEN;

  if (!SHOPIFY_DOMAIN || !ACCESS_TOKEN) {
    throw new Error("Missing Shopify credentials in server env");
  }

  // 1. Fetch Product Data
  const productQuery = `
    query getProduct($id: ID!) {
      product(id: $id) {
        id title handle descriptionHtml vendor productType status tags createdAt publishedAt
        seo { title description }
        featuredImage { url }
        collections(first: 100) { edges { node { handle } } }
        shop_for: metafield(namespace: "custom", key: "shop_for") { value }
        weight: metafield(namespace: "ornaverse", key: "weight") { value }
        quality: metafield(namespace: "ornaverse", key: "quality") { value }
        carat_range: metafield(namespace: "ornaverse", key: "carat_range") { value }
        material_type: metafield(namespace: "ornaverse", key: "material_type") { value }
        components: metafield(namespace: "ornaverse", key: "components") { value }
        finishing: metafield(namespace: "custom", key: "finishing") { value }
        fit: metafield(namespace: "custom", key: "fit") { value }
        bestsellers: metafield(namespace: "ornaverse", key: "bestsellers") { value }
        matching_products: metafield(namespace: "custom", key: "matching_product") { value }
        complementary_products: metafield(namespace: "shopify--discovery--product_recommendation", key: "complementary_products") { value }
        lead_time: metafield(namespace: "ornaverse", key: "lead_time") { value }
        media(first: 12) {
          edges {
            node {
              mediaContentType
              alt
              ... on MediaImage { image { url altText } }
              ... on Video { sources { url format mimeType } preview { image { url } } }
              ... on ExternalVideo { embeddedUrl preview { image { url } } }
            }
          }
        }
      }
    }
  `;

  const productData = await shopifyAdminFetch(productQuery, { id: shopifyId });
  const p = productData?.product;

  if (!p) {
    throw new Error(`Product not found in Shopify GraphQL for ID: ${shopifyId}`);
  }

  // 1.5 Fetch Collection Handles & Published Variant IDs from Storefront API.
  // Admin API hides channel collections and returns ALL variants (including unpublished ones),
  // whereas Storefront API only returns variants published on the Online Store channel.
  let storefrontCollectionHandles = [];
  let publishedVariantIdSet = null;
  try {
    const storeUrl = process.env.SHOPIFY_STORE || process.env.SHOPIFYSTORE;
    const token = process.env.STOREFRONT_TOKEN || process.env.SHOPIFY_STOREFRONT_TOKEN;
    const sfQuery = `query { product(id: "${shopifyId}") { collections(first: 100) { edges { node { handle } } } variants(first: 250) { edges { node { id } } } } }`;
    const res = await fetch(`https://${storeUrl}/api/2024-10/graphql.json`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Storefront-Access-Token": token },
      body: JSON.stringify({ query: sfQuery })
    });
    const sfJson = await res.json();
    if (sfJson?.data?.product?.collections?.edges) {
      storefrontCollectionHandles = sfJson.data.product.collections.edges.map(e => e.node.handle);
    }
    if (Array.isArray(sfJson?.data?.product?.variants?.edges)) {
      publishedVariantIdSet = new Set(
        sfJson.data.product.variants.edges
          .map((e) => String(e?.node?.id || "").split("/").pop())
          .filter(Boolean)
      );
    }
  } catch(e) {
    console.warn("[ShopifySync] Storefront API collections/variants fetch failed for product:", e.message);
  }

  // Fetch Media
  const media = p.media.edges.map(({ node: m }) => {
    const type = m.mediaContentType;
    let url = type === "IMAGE" ? m.image?.url : (type === "VIDEO" ? m.sources?.[0]?.url : m.embeddedUrl);
    return { type, url, preview: m.preview?.image?.url || "", alt: m.alt || "", sources: m.sources || [] };
  });

  // 2. Fetch Variant Data (Rich details)
  const variantQuery = `
    query getProductVariants($id: ID!) {
      product(id: $id) {
        variants(first: 250) {
          edges {
            node {
              id title price compareAtPrice sku selectedOptions { name value }
              image { url }
              inventoryItem {
                inventoryLevels(first: 15) {
                  edges {
                    node {
                      location { id name }
                      quantities(names: ["available"]) { name quantity }
                    }
                  }
                }
              }
              in_store: metafield(namespace: "custom", key: "in_store_available") { value }
              ring_size: metafield(namespace: "custom", key: "ring_size_inventory") { value }
              diamond_shape: metafield(namespace: "custom", key: "diamond_1_shape") { value }
              metal_purity: metafield(namespace: "custom", key: "metal_purity") { value }
              custom_metal_weight: metafield(namespace: "custom", key: "metal_weight") { value }
              ornaverse_metal_weight: metafield(namespace: "ornaverse", key: "metal_weight") { value }
              metal_color: metafield(namespace: "custom", key: "metal_color") { value }
              custom_gross_weight: metafield(namespace: "custom", key: "gross_weight") { value }
              ornaverse_gross_weight: metafield(namespace: "ornaverse", key: "gross_weight") { value }
              top_height: metafield(namespace: "custom", key: "top_height") { value }
              top_width: metafield(namespace: "custom", key: "top_width") { value }
              ornaverse_components: metafield(namespace: "ornaverse", key: "components") { value }
              d1_clarity: metafield(namespace: "custom", key: "diamond_1_clarity") { value }
              d1_color: metafield(namespace: "custom", key: "diamond_1_color") { value }
              d1_shape: metafield(namespace: "custom", key: "diamond_1_shape") { value }
              d1_pcs: metafield(namespace: "custom", key: "diamond_1_numbers") { value }
              d1_wt: metafield(namespace: "custom", key: "diamond_1_weight") { value }
              d2_clarity: metafield(namespace: "custom", key: "diamond_2_clarity") { value }
              d2_color: metafield(namespace: "custom", key: "diamond_2_color") { value }
              d2_shape: metafield(namespace: "custom", key: "diamond_2_shape") { value }
              d2_pcs: metafield(namespace: "custom", key: "diamond_2_numbers") { value }
              d2_wt: metafield(namespace: "custom", key: "diamond_2_weight") { value }
              d3_clarity: metafield(namespace: "custom", key: "diamond_3_clarity") { value }
              d3_color: metafield(namespace: "custom", key: "diamond_3_color") { value }
              d3_shape: metafield(namespace: "custom", key: "diamond_3_shape") { value }
              d3_pcs: metafield(namespace: "custom", key: "diamond_3_numbers") { value }
              d3_wt: metafield(namespace: "custom", key: "diamond_3_weight") { value }
              d4_clarity: metafield(namespace: "custom", key: "diamond_4_clarity") { value }
              d4_color: metafield(namespace: "custom", key: "diamond_4_color") { value }
              d4_shape: metafield(namespace: "custom", key: "diamond_4_shape") { value }
              d4_pcs: metafield(namespace: "custom", key: "diamond_4_numbers") { value }
              d4_wt: metafield(namespace: "custom", key: "diamond_4_weight") { value }
              gem1_color: metafield(namespace: "custom", key: "gemstone_1_color") { value }
              gem1_shape: metafield(namespace: "custom", key: "gemstone_1_shape") { value }
              gem1_pcs: metafield(namespace: "custom", key: "gemstone_1_numbers") { value }
              gem1_wt: metafield(namespace: "custom", key: "gemstone_1_weight") { value }
              gem2_color: metafield(namespace: "custom", key: "gemstone_2_color") { value }
              gem2_shape: metafield(namespace: "custom", key: "gemstone_2_shape") { value }
              gem2_pcs: metafield(namespace: "custom", key: "gemstone_2_numbers") { value }
              gem2_wt: metafield(namespace: "custom", key: "gemstone_2_weight") { value }
              gem3_color: metafield(namespace: "custom", key: "gemstone_3_color") { value }
              gem3_shape: metafield(namespace: "custom", key: "gemstone_3_shape") { value }
              gem3_pcs: metafield(namespace: "custom", key: "gemstone_3_numbers") { value }
              gem3_wt: metafield(namespace: "custom", key: "gemstone_3_weight") { value }
              gem4_color: metafield(namespace: "custom", key: "gemstone_4_color") { value }
              gem4_shape: metafield(namespace: "custom", key: "gemstone_4_shape") { value }
              gem4_pcs: metafield(namespace: "custom", key: "gemstone_4_numbers") { value }
              gem4_wt: metafield(namespace: "custom", key: "gemstone_4_weight") { value }
              variant_config: metafield(namespace: "DI-GoldPrice", key: "variant_config") { value }
            }
          }
        }
      }
    }
  `;

  const variantDataResponse = await shopifyAdminFetch(variantQuery, { id: shopifyId });
  const rawShopifyVariants = variantDataResponse?.product?.variants?.edges?.map(e => e.node) || [];
  // Keep only variants published on the Online Store channel (matching website PDP & cards).
  const shopifyVariants =
    publishedVariantIdSet instanceof Set && publishedVariantIdSet.size > 0
      ? rawShopifyVariants.filter((v) => publishedVariantIdSet.has(String(v?.id || "").split("/").pop()))
      : rawShopifyVariants;

  // Fetch Shop-level Gold Rates for price calculation
  const shopQuery = `{ shop { metal_prices: metafield(namespace: "DI-GoldPrice", key: "metal_prices") { value } stone_pricing: metafield(namespace: "DI-GoldPrice", key: "stone_pricing") { value } } }`;
  const shopData = await shopifyAdminFetch(shopQuery);
  const metalRates = JSON.parse(shopData?.shop?.metal_prices?.value || "{}");
  const stonePricingDb = JSON.parse(shopData?.shop?.stone_pricing?.value || "[]");

  // Format Variants
  const existingProduct = await prisma.product.findUnique({ where: { shopifyId } });
  const existingVariants = Array.isArray(existingProduct?.variants) ? existingProduct.variants : [];

  const variants = shopifyVariants.map((v) => {
    const config = v.variant_config?.value ? JSON.parse(v.variant_config.value) : null;
    let priceBreakup = null;
    if (config) {
      try {
        priceBreakup = calculatePriceBreakup(config, metalRates, stonePricingDb);
      } catch (e) {
        console.error(`Price breakup failed for variant ${v.id}:`, e.message);
      }
    }

    // A. Diamonds from ornaverse components
    const ornaverseComponents = v.ornaverse_components?.value ? JSON.parse(v.ornaverse_components.value).components : [];
    let diamonds = ornaverseComponents?.filter(s => s.item_group_name?.toLowerCase() === "diamond")?.map(s => ({
      pieces: s.pieces,
      weight: s.weight,
      quality: `${s.quality_code || ""}${s.stone_color_code ? `, ${s.stone_color_code}` : ""}`.trim().replace(/^,/, ""),
      shape: s.shape_code,
    })) || [];

    if (diamonds.length === 0) {
      [1, 2, 3, 4].forEach(j => {
        if (v[`d${j}_clarity`]?.value || v[`d${j}_wt`]?.value) {
          diamonds.push({
            quality: `${v[`d${j}_clarity`]?.value || ""}, ${v[`d${j}_color`]?.value || ""}`.trim().replace(/^, | ,$|^,|,$/g, ""),
            shape: v[`d${j}_shape`]?.value || "Round",
            pieces: v[`d${j}_pcs`]?.value || "1",
            weight: v[`d${j}_wt`]?.value || "0"
          });
        }
      });
    }

    // C. Gemstones
    const excludeTypes = ["gold", "metal", "silver", "platinum", "diamond"];
    let gemstones = ornaverseComponents?.filter(s => 
      s.item_group_name && !excludeTypes.includes(s.item_group_name.toLowerCase())
    )?.map(s => ({
      pieces: s.pieces,
      weight: s.weight,
      color: s.stone_color_code,
      shape: s.shape_code,
    })) || [];

    if (gemstones.length === 0) {
      [1, 2, 3, 4].forEach(j => {
        if (v[`gem${j}_color`]?.value || v[`gem${j}_wt`]?.value) {
          gemstones.push({
            color: v[`gem${j}_color`]?.value || "",
            shape: v[`gem${j}_shape`]?.value || "Round",
            pieces: v[`gem${j}_pcs`]?.value || "1",
            weight: v[`gem${j}_wt`]?.value || "0"
          });
        }
      });
    }

    const variantId = v.id.split("/").pop();
    const existingV = existingVariants.find(ev => ev.id === variantId);

    const inventoryLevels = v.inventoryItem?.inventoryLevels?.edges?.map(({ node: inv }) => ({
      locationId: inv.location.id,
      locationName: inv.location.name,
      available: inv.quantities?.find(q => q.name === "available")?.quantity || 0
    })) || [];

    const inStoreAvailable = inventoryLevels
      .filter(inv => inv.available > 0)
      .map(inv => inv.locationId);

    const totalInventory = inventoryLevels.reduce((sum, inv) => sum + inv.available, 0);

    return {
      id: variantId,
      title: v.title,
      sku: v.sku,
      price: parseFloat(v.price),
      comparePrice: v.compareAtPrice ? parseFloat(v.compareAtPrice) : null,
      inventory: totalInventory,
      inStock: totalInventory > 0,
      inventoryLevels,
      options: v.selectedOptions.reduce((acc, opt) => ({ ...acc, [opt.name.toLowerCase()]: opt.value }), {}),
      color: v.selectedOptions.find(o => o.name.toLowerCase().includes("color") || o.name.toLowerCase().includes("metal"))?.value,
      size: v.selectedOptions.find(o => o.name.toLowerCase().includes("size"))?.value,
      image: v.image?.url || p.featuredImage?.url || (media.find(m => m.type === "IMAGE")?.url || null),
      priceBreakup: priceBreakup || existingV?.priceBreakup,
      metafields: {
        ...(existingV?.metafields || {}),
        in_store_available: inStoreAvailable,
        diamond_1_shape: v.diamond_shape?.value || v.d1_shape?.value,
        ring_size_inventory: v.ring_size?.value,
        metal_purity: v.metal_purity?.value || config?.purity,
        metal_weight: v.ornaverse_metal_weight?.value || v.custom_metal_weight?.value || config?.metal_weight,
        metal_color: v.metal_color?.value,
        gross_weight: v.ornaverse_gross_weight?.value || v.custom_gross_weight?.value,
        top_height: v.top_height?.value,
        top_width: v.top_width?.value,
        ornaverse_components: v.ornaverse_components?.value ? JSON.parse(v.ornaverse_components.value) : (existingV?.metafields?.ornaverse_components || null),
        diamonds: diamonds.length > 0 ? diamonds : (existingV?.metafields?.diamonds || null),
        gemstones: gemstones.length > 0 ? gemstones : (existingV?.metafields?.gemstones || null)
      }
    };
  });

  // 3. Fetch Nector Reviews
  let reviewsData = { count: 0, average: 0, list: [], stats: [], usedFallback: false };
  try {
    reviewsData = await fetchNectorReviews(shopifyId, { noFallback: true });
  } catch (reviewErr) {
    console.error(`Failed to fetch reviews for ${shopifyId}`);
  }

  // 4. Combine everything for the final product document
  const matchingProductIds = p.matching_products?.value ? JSON.parse(p.matching_products.value).map(gid => gid.split("/").pop()) : [];
  const complementaryProductIds = p.complementary_products?.value ? JSON.parse(p.complementary_products.value).map(gid => gid.split("/").pop()) : [];

  const inStockVariants = variants.filter(v => v.inStock === true || v.inStock === "true");
  const isRing = String(p.productType || "").toLowerCase().includes("ring");
  
  let representativeVariant = null;
  if (inStockVariants.length > 0) {
    if (isRing) representativeVariant = inStockVariants.find(v => String(v.color || v.title).includes("Yellow Gold"));
    if (!representativeVariant) representativeVariant = inStockVariants[0];
  } else {
    representativeVariant = variants[0];
  }

  const mappedProduct = {
    shopifyId: p.id,
    title: p.title,
    handle: p.handle,
    description: p.descriptionHtml,
    vendor: p.vendor,
    type: p.productType,
    status: p.status,
    isPublished: !!p.publishedAt,
    isVisible: p.status === "ACTIVE" && !!p.publishedAt && !p.tags?.some(t => t?.toLowerCase() === 'hidden'),
    tags: p.tags,
    createdAt: p.createdAt,
    publishedAt: p.publishedAt,
    image: representativeVariant?.image || p.featuredImage?.url || (media.find(m => m.type === "IMAGE")?.url || null),
    images: media.filter(m => m.type === "IMAGE").map(m => ({ url: m.url, alt: m.alt })),
    media: media,
    price: representativeVariant?.price || 0,
    comparePrice: representativeVariant?.comparePrice || null,
    selectedColor: representativeVariant?.color,
    colors: [...new Set(variants.map(v => v.color).filter(Boolean))],
    variants: variants,
    diamondDiscount: representativeVariant?.priceBreakup?.diamond?.discount_percent || 0,
    makingDiscount: representativeVariant?.priceBreakup?.making_charges?.discount_percent || 0,
    seo: { title: p.seo?.title || p.title, description: p.seo?.description || p.descriptionHtml?.replace(/<[^>]*>?/gm, '').slice(0, 160) },
    reviewStats: { 
      count: reviewsData.count || 0, 
      average: reviewsData.average || 0, 
      stats: reviewsData.stats || [],
      usedFallback: reviewsData.usedFallback || false
    },
    collectionHandles: Array.from(new Set([...storefrontCollectionHandles, ...(p.collections?.edges?.map(e => e.node.handle) || [])])),
    matchingProductIds,
    complementaryProductIds,
    productMetafields: {
      shop_for: p.shop_for?.value, weight: p.weight?.value, carat_range: p.carat_range?.value,
      material_type: p.material_type?.value, components: p.components?.value, finishing: p.finishing?.value,
      fit: p.fit?.value, lead_time: p.lead_time?.value, bestsellers: p.bestsellers?.value, quality: p.quality?.value
    },
    lastUpdated: new Date(),
    lastReviewsUpdated: new Date()
  };

  const cleanJson = (obj) => obj ? JSON.parse(JSON.stringify(obj)) : obj;

  const { variants: _variants, ...baseProduct } = mappedProduct;

  const createData = {
    ...baseProduct,
    images: cleanJson(baseProduct.images),
    media: cleanJson(baseProduct.media),
    colors: cleanJson(baseProduct.colors),
    seo: cleanJson(baseProduct.seo),
    reviewStats: cleanJson(baseProduct.reviewStats),
    productMetafields: cleanJson(baseProduct.productMetafields),
    variants: {
      create: cleanJson(variants)
    }
  };

  const updateData = {
    ...baseProduct,
    images: cleanJson(baseProduct.images),
    media: cleanJson(baseProduct.media),
    colors: cleanJson(baseProduct.colors),
    seo: cleanJson(baseProduct.seo),
    reviewStats: cleanJson(baseProduct.reviewStats),
    productMetafields: cleanJson(baseProduct.productMetafields),
    variants: {
      deleteMany: {},
      create: cleanJson(variants)
    }
  };

  // 5. Update PostgreSQL via Prisma
  await prisma.product.upsert({
    where: { shopifyId: p.id },
    update: updateData,
    create: createData
  });

  invalidatePublishedVariantsCache(p.handle);

  return mappedProduct;
}

export async function syncSingleCollection(shopifyId) {
  const collectionQuery = `
    query getCollection($id: ID!) {
      collection(id: $id) {
        id title handle description descriptionHtml updatedAt
        image { url altText }
      }
    }
  `;
  const data = await shopifyAdminFetch(collectionQuery, { id: shopifyId });
  let c = data?.collection;
  
  if (!c) {
    // FALLBACK: Try fetching from Storefront API because Admin API often blocks new collections based on app sales channel config!
    console.warn(`[ShopifySync] Admin API returned null for ${shopifyId}. Attempting Storefront API fallback...`);
    try {
      const storeUrl = process.env.SHOPIFY_STORE || process.env.SHOPIFYSTORE;
      const token = process.env.STOREFRONT_TOKEN || process.env.SHOPIFY_STOREFRONT_TOKEN;
      const fallbackQuery = `query { collection(id: "${shopifyId}") { id title handle description descriptionHtml updatedAt image { url altText } } }`;
      
      const res = await fetch(`https://${storeUrl}/api/2024-10/graphql.json`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Storefront-Access-Token": token
        },
        body: JSON.stringify({ query: fallbackQuery })
      });
      const json = await res.json();
      if (json?.data?.collection) {
        c = json.data.collection;
        console.log(`[ShopifySync] Storefront API successfully fetched ${shopifyId}`);
      }
    } catch (fallbackErr) {
      console.error(`[ShopifySync] Storefront fallback failed:`, fallbackErr.message);
    }
  }

  if (!c) {
    throw new Error(`Collection not found in Shopify GraphQL (Admin & Storefront) for ID: ${shopifyId}`);
  }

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
  
  return mappedCollection;
}
