import { prisma } from "../utils/prisma.js";
import { formatProductForFrontend } from "../utils/productFormatter.js";
import { filterPublishedVariants } from "../utils/publishedVariants.js";

export default async function productRoute(fastify) {
  const getMediaArray = (media) => {
    if (Array.isArray(media) && !media.edges) return media;
    if (media?.edges) return media.edges.map(e => e.node).filter(Boolean);
    return [];
  };

  const normalizeImage = (image) => {
    if (!image) return null;
    if (typeof image === "string") return image;
    return image.url || null;
  };

  const normalizeMedia = (product) => {
    const seen = new Set();
    const result = [];
    const pushMedia = (item) => {
      if (!item) return;
      const type = item.type || item.mediaContentType || "IMAGE";
      const url = item.url || item.image?.url || item.previewImage?.url;
      const sources = item.sources || [];
      const sourceKey = url || sources[0]?.url;
      if (!sourceKey) return;
      const cleanKey = sourceKey.split("?")[0].split("&")[0];
      if (seen.has(cleanKey)) return;
      seen.add(cleanKey);
      result.push({
        type,
        url: url || sources[0]?.url,
        preview: item.preview || item.previewImage?.url || "",
        alt: item.alt || item.altText || item.image?.altText || "",
        sources
      });
    };

    getMediaArray(product.media).forEach(pushMedia);
    (product.images || []).forEach((image) => {
      if (typeof image === "string") {
        pushMedia({ type: "IMAGE", url: image });
      } else {
        pushMedia({
          type: "IMAGE",
          url: image.url || image.image?.url,
          alt: image.alt || image.altText || image.image?.altText || ""
        });
      }
    });

    return result;
  };

  const getVariantColor = (variant) =>
    variant?.color || variant?.selectedOptions?.find(o => o?.name?.toLowerCase() === "color")?.value || null;

  const getVariantSize = (variant) =>
    variant?.size || variant?.selectedOptions?.find(o => o?.name?.toLowerCase() === "size")?.value || null;

  const isVariantInStock = (variant) =>
    variant?.inStock === true ||
    variant?.inStock === "true" ||
    variant?.availableForSale === true ||
    (variant?.inventory > 0) ||
    (variant?.inventory_quantity > 0) ||
    (variant?.inventoryQuantity > 0);

  const getDefaultVariant = (product) => {
    const variants = product.variants || [];
    if (variants.length === 0) return null;
    const inStock = variants.filter(isVariantInStock);
    if (inStock.length > 0) {
      return inStock[0];
    }
    return variants[0];
  };

  const mapVariantForInitial = (variant) => {
    if (!variant) return null;
    return {
      id: variant.id,
      title: variant.title,
      sku: variant.sku || "",
      price: variant.price,
      compare_price: variant.compare_price || variant.comparePrice || variant.compareAtPrice || null,
      inStock: isVariantInStock(variant),
      availableForSale: variant.availableForSale,
      inventory: variant.inventory,
      inventory_quantity: variant.inventory_quantity,
      inventoryQuantity: variant.inventoryQuantity,
      color: getVariantColor(variant),
      size: getVariantSize(variant),
      selectedOptions: variant.selectedOptions || [],
      image: normalizeImage(variant.image),
      metafields: variant.metafields || {}
    };
  };

  const mapInStoreVariant = (variant) => ({
    id: variant.id,
    title: variant.title,
    color: getVariantColor(variant),
    size: getVariantSize(variant),
    image: normalizeImage(variant.image),
    inStock: isVariantInStock(variant),
    inventoryLevels: variant.inventoryLevels || [],
    metafields: {
      in_store_available: variant.metafields?.in_store_available || []
    }
  });

  const buildVariantOptions = (variants = []) => ({
    colors: [...new Set(variants.map(getVariantColor).filter(Boolean))],
    sizes: [...new Set(variants.map(getVariantSize).filter(Boolean))]
      .sort((a, b) => Number(a) - Number(b))
  });

  const buildLabels = (product) => {
    const labels = [];
    if (product.label) labels.push(product.label);
    const lowerTags = (product.tags || []).map(t => String(t).toLowerCase());
    const bestsellerMeta = String(product.productMetafields?.bestsellers || "").toLowerCase();
    if (lowerTags.some(t => t.includes("fast shipping") || t.includes("fastshipping"))) labels.push("Fast Shipping");
    if (lowerTags.some(t => t.includes("best seller") || t.includes("bestseller")) || bestsellerMeta === "bestseller") labels.push("Best Seller");
    if (lowerTags.some(t => t.includes("new arrival") || t === "new")) labels.push("New Arrival");
    if (lowerTags.some(t => t.includes("trending"))) labels.push("Trending");
    return [...new Set(labels)].slice(0, 2);
  };

  const mapLeanProduct = (product, complementaryProducts) => {
    const defaultVariant = mapVariantForInitial(getDefaultVariant(product));
    const media = normalizeMedia(product);
    const featuredImage =
      normalizeImage(product.featuredImage) ||
      defaultVariant?.image ||
      media.find(m => m.type === "IMAGE")?.url ||
      product.image ||
      "";

    return {
      id: product.id,
      shopifyId: product.shopifyId,
      handle: product.handle,
      title: product.title,
      vendor: product.vendor,
      type: product.type,
      productType: product.type || "",
      description: product.description,
      compare_price: product.comparePrice || product.compareAtPrice,
      price: defaultVariant?.price || product.price || 0,
      featuredImage,
      image: featuredImage,
      images: media.filter(m => m.type === 'IMAGE').map(m => ({ url: m.url, alt: m.alt })),
      category: product.type || "",
      media,
      selectedColor: defaultVariant?.color || product.selectedColor || null,
      defaultVariant,
      variantOptions: buildVariantOptions(product.variants || []),
      inStoreVariants: (product.variants || [])
        .filter(variant =>
          isVariantInStock(variant) &&
          Array.isArray(variant.metafields?.in_store_available) &&
          variant.metafields.in_store_available.length > 0
        )
        .map(mapInStoreVariant),
      matchingProductIds: product.matchingProductIds || [],
      complementaryProductIds: product.complementaryProductIds || [],
      complementaryProducts,
      labels: buildLabels(product),
      engravingAvailable: (product.tags || []).some(tag => String(tag).toLowerCase().includes("engraving")),
      leadTime: product.productMetafields?.lead_time || null,
      metafields: {
        lead_time: product.productMetafields?.lead_time || null
      },
      diamondDiscount: product.diamondDiscount,
      makingDiscount: product.makingDiscount,
      reviewStats: product.reviewStats || { count: 0, average: 0, stats: [], usedFallback: false },
      seo: product.seo,
      status: product.status,
      isPublished: product.isPublished,
      isVisible: product.isVisible
    };
  };

  const mapLightweight = (node) => {
    let price = node.price;
    let compare_price = node.comparePrice || node.compareAtPrice;
    let image = node.featuredImage?.url || (Array.isArray(node.images) && node.images[0]?.url) || (Array.isArray(node.images) && typeof node.images[0] === 'string' ? node.images[0] : null) || node.image || "";

    if (node.variants && node.variants.length > 0) {
        const v = node.variants[0];
        price = v.price || price;
        compare_price = v.comparePrice || v.compareAtPrice || compare_price;
        image = v.image || image;
    }

    return {
       id: node.id,
       shopifyId: node.shopifyId,
       handle: node.handle,
       title: node.title,
       price: Number(price) || 0,
       compare_price: Number(compare_price) || 0,
       image: image
    };
  };

  const relatedSelect = {
    id: true, shopifyId: true, handle: true, title: true, price: true, comparePrice: true,
    image: true, images: true, 
    variants: {
      select: { price: true, comparePrice: true, image: true }
    }
  };

  const fetchRelatedProducts = async (product) => {
    let complementaryProducts = [];
    if (product.complementaryProductIds?.length > 0) {
      const idFilters = product.complementaryProductIds.map(id => ({
        shopifyId: { endsWith: id }
      }));
      const rawComplementary = await prisma.product.findMany({
        where: {
          AND: [
            { OR: idFilters },
            { status: "ACTIVE", isPublished: true }
          ]
        },
        include: { variants: true }
      });
      complementaryProducts = rawComplementary.map(p => formatProductForFrontend(p));
    }

    let matchingProducts = [];
    if (product.matchingProductIds?.length > 0) {
      const idFilters = product.matchingProductIds.map(id => ({
        shopifyId: { endsWith: id }
      }));
      const rawMatching = await prisma.product.findMany({
        where: {
          AND: [
            { OR: idFilters },
            { status: "ACTIVE", isPublished: true }
          ]
        },
        include: { variants: true }
      });
      matchingProducts = rawMatching.map(p => formatProductForFrontend(p));
    }

    return { complementaryProducts, matchingProducts };
  };

  fastify.get("/media", async (request, reply) => {
    try {
      const { handle, id, shopifyId } = request.query;
      if (!handle && !id && !shopifyId) {
        return reply.status(400).send({ error: "Product handle, id, or shopifyId is required" });
      }

      const query = handle
        ? { handle }
        : shopifyId
          ? { shopifyId }
          : { id };

      const product = await prisma.product.findFirst({
        where: query,
        select: { id: true, shopifyId: true, handle: true, title: true, media: true }
      });

      if (!product) {
        return reply.status(404).send({ error: "Product not found" });
      }

      let media = [];
      if (product.media?.edges) {
        media = product.media.edges.map(e => e.node).filter(Boolean);
      } else if (Array.isArray(product.media)) {
        media = product.media;
      }

      const videoMedia = media.filter(m =>
        m?.type === "VIDEO" || m?.type === "EXTERNAL_VIDEO" ||
        m?.mediaContentType === "VIDEO" || m?.mediaContentType === "EXTERNAL_VIDEO"
      );

      return reply.send({
        id: product.id,
        shopifyId: product.shopifyId,
        handle: product.handle,
        media: videoMedia
      });
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch product media" });
    }
  });

  fastify.get("/related", async (request, reply) => {
    try {
      const { handle } = request.query;
      if (!handle) {
        return reply.status(400).send({ error: "Handle is required" });
      }

      const product = await prisma.product.findUnique({
        where: { handle },
        select: {
            id: true,
            shopifyId: true,
            handle: true,
            title: true,
            type: true,
            matchingProductIds: true,
            complementaryProductIds: true
        }
      });

      if (!product) {
        return reply.status(404).send({ error: "Product not found" });
      }

      const { matchingProducts } = await fetchRelatedProducts(product);

      return reply.send({
        product: {
          id: product.id,
          shopifyId: product.shopifyId,
          handle: product.handle,
          title: product.title,
          type: product.type,
          productType: product.type,
          matchingProducts
        }
      });
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch related products" });
    }
  });

  fastify.get("/variants", async (request, reply) => {
    try {
      const { handle } = request.query;
      if (!handle) {
        return reply.status(400).send({ error: "Handle is required" });
      }

      const product = await prisma.product.findUnique({
        where: { handle },
        select: { id: true, shopifyId: true, handle: true, variants: true }
      });

      if (!product) {
        return reply.status(404).send({ error: "Product not found" });
      }

      const publishedVariants = await filterPublishedVariants(product.variants || [], product.handle);

      return reply.send({
        id: product.id,
        shopifyId: product.shopifyId,
        handle: product.handle,
        variants: publishedVariants
      });
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch product variants" });
    }
  });

  fastify.get("/same-collection", async (request, reply) => {
    try {
      const { handle } = request.query;
      if (!handle) {
        return reply.status(400).send({ error: "Handle is required" });
      }

      const product = await prisma.product.findUnique({
        where: { handle },
        select: { id: true, shopifyId: true, handle: true, collectionHandles: true, price: true, type: true, matchingProductIds: true }
      });

      if (!product) {
        return reply.status(404).send({ error: "Product not found" });
      }

      // Use matchingProductIds instead of collection matching
      const matchingIds = product.matchingProductIds || [];
      if (matchingIds.length === 0) {
        return reply.send({ products: [] });
      }

      // Convert numeric IDs to full Shopify GIDs
      const shopifyGids = matchingIds.map(id => 
        id.startsWith('gid://') ? id : `gid://shopify/Product/${id}`
      );

      const sameCollectionProducts = await prisma.product.findMany({
        where: {
          shopifyId: { in: shopifyGids },
          status: "ACTIVE",
          isPublished: true
        },
        take: 10,
        include: { variants: true }
      });

      // Map to full product cards
      const leanProducts = sameCollectionProducts.map(p => formatProductForFrontend(p));

      // Preserve the order of the matchingProductIds
      const orderedProducts = [];
      shopifyGids.forEach(gid => {
        const found = leanProducts.find(p => p.shopifyId === gid);
        if (found) orderedProducts.push(found);
      });

      return reply.send({ products: orderedProducts });
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch same collection products" });
    }
  });

  fastify.get("/", async (request, reply) => {
    try {
      const { handle } = request.query;
      if (!handle) {
        return reply.status(400).send({ error: "Handle is required" });
      }

      const product = await prisma.product.findUnique({ 
          where: { handle },
          include: { variants: true }
      });

      if (!product) {
        return reply.status(404).send({ error: "Product not found" });
      }

      const publishedVariants = await filterPublishedVariants(product.variants || [], product.handle);
      const filteredProduct = { ...product, variants: publishedVariants };

      const { complementaryProducts } = await fetchRelatedProducts(filteredProduct);
      const leanProduct = mapLeanProduct(filteredProduct, complementaryProducts);

      const goldCoinSetting = await prisma.setting.findUnique({ where: { key: "gold_coin_offer" } });
      const goldCoinEnabled = goldCoinSetting?.value?.enabled || false;

      // Reformat the product to match what the mobile app expects
      return reply.send({ product: leanProduct, goldCoinEnabled });
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch product" });
    }
  });

  fastify.get("/recently-viewed", async (request, reply) => {
    try {
      const { ids } = request.query; // expects a comma separated list of shopifyIds
      if (!ids) {
        return reply.status(400).send({ error: "ids parameter is required" });
      }
      
      const idArray = ids.split(',').filter(Boolean);
      if (idArray.length === 0) {
        return reply.send({ products: [] });
      }

      const products = await prisma.product.findMany({
        where: {
          shopifyId: { in: idArray },
          status: "ACTIVE",
          isPublished: true
        },
        include: { variants: true }
      });

      // Map to full product cards
      const leanProducts = products.map(p => formatProductForFrontend(p));
      
      // Preserve the order of the ids
      const orderedProducts = [];
      idArray.forEach(id => {
        const found = leanProducts.find(p => p.shopifyId === id);
        if (found) orderedProducts.push(found);
      });

      return reply.send({ products: orderedProducts });
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch recently viewed products" });
    }
  });

  // =========================================================================
  // POST /social-proof (Strictly App-Only Data; NEVER mixes website activity)
  // =========================================================================
  let appSocialProofCache = { timestamp: 0, maps: null };
  let mongoClientPromise = null;

  async function getAppMongoDb() {
    const uri = process.env.LIVE_MONGODB_URI || process.env.MONGODB_URI;
    if (!uri) return null;
    try {
      if (!mongoClientPromise) {
        const { MongoClient } = await import("mongodb");
        mongoClientPromise = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 }).connect();
      }
      const client = await mongoClientPromise;
      return client.db("shopify-app");
    } catch (err) {
      mongoClientPromise = null;
      return null;
    }
  }

  const normalizeProductId = (id) => {
    const m = String(id || "").match(/\d+/g);
    return m ? m[m.length - 1] : "";
  };

  fastify.post("/social-proof", async (request, reply) => {
    try {
      const ids = Array.isArray(request.body?.productIds) ? request.body.productIds : [];
      const now = Date.now();

      if (!appSocialProofCache.maps || now - appSocialProofCache.timestamp > 5 * 60 * 1000) {
        const orderMap = {};
        const cartMap = {};
        const wishlistMap = {};

        // 1. App Wishlists (PostgreSQL prisma.wishlist from app users)
        try {
          const wishlists = await prisma.wishlist.findMany({
            select: { productId: true }
          });
          for (const w of wishlists) {
            const nid = normalizeProductId(w.productId);
            if (nid) wishlistMap[nid] = (wishlistMap[nid] || 0) + 1;
          }
        } catch (e) {
          fastify.log.warn("[social-proof] prisma.wishlist count error: " + e.message);
        }

        // 2. App Carts (PostgreSQL prisma.cart where source starts with 'app' or is android/ios)
        try {
          const carts = await prisma.cart.findMany({
            where: {
              OR: [
                { source: { startsWith: 'app' } },
                { source: 'android' },
                { source: 'ios' },
                { context: 'app' }
              ]
            },
            select: { items: true }
          });
          for (const c of carts) {
            let items = c.items;
            if (typeof items === 'string') {
              try { items = JSON.parse(items); } catch { items = []; }
            }
            if (Array.isArray(items)) {
              const seenInCart = new Set();
              for (const it of items) {
                const nid = normalizeProductId(it?.productId || it?.product_id || it?.merchandise?.product?.id);
                if (nid && !seenInCart.has(nid)) {
                  seenInCart.add(nid);
                  cartMap[nid] = (cartMap[nid] || 0) + 1;
                }
              }
            }
          }
        } catch (e) {
          fastify.log.warn("[social-proof] prisma.cart count error: " + e.message);
        }

        // 3. App Orders (PostgreSQL prisma.order where order originates from app)
        try {
          const orders = await prisma.order.findMany({
            where: {
              OR: [
                { paymentStatus: { in: ['PAID', 'paid', 'success', 'SUCCESS'] } },
                { status: { in: ['PAID', 'paid', 'success', 'SUCCESS'] } }
              ]
            },
            select: { items: true }
          });
          for (const o of orders) {
            let items = o.items;
            if (typeof items === 'string') {
              try { items = JSON.parse(items); } catch { items = []; }
            }
            if (Array.isArray(items)) {
              const seenInOrder = new Set();
              for (const it of items) {
                const nid = normalizeProductId(it?.productId || it?.product_id);
                if (nid && !seenInOrder.has(nid)) {
                  seenInOrder.add(nid);
                  orderMap[nid] = (orderMap[nid] || 0) + 1;
                }
              }
            }
          }
        } catch (e) {
          fastify.log.warn("[social-proof] prisma.order count error: " + e.message);
        }

        // 4. Check MongoDB for app-only tagged carts (STRICTLY excluding web carts)
        try {
          const db = await getAppMongoDb();
          if (db) {
            const mongoAppCarts = await db.collection('abandoned_carts').find({
              $or: [
                { source: { $regex: '^app', $options: 'i' } },
                { order_source: { $in: ['android', 'ios'] } }
              ]
            }, { projection: { items: 1 } }).toArray();

            for (const c of mongoAppCarts) {
              if (Array.isArray(c.items)) {
                const seenInCart = new Set();
                for (const it of c.items) {
                  const nid = normalizeProductId(it?.productId || it?.product_id);
                  if (nid && !seenInCart.has(nid)) {
                    seenInCart.add(nid);
                    cartMap[nid] = (cartMap[nid] || 0) + 1;
                  }
                }
              }
            }
          }
        } catch (mErr) {
          // non-fatal
        }

        appSocialProofCache = {
          timestamp: now,
          maps: { orderMap, cartMap, wishlistMap }
        };
      }

      const { orderMap, cartMap, wishlistMap } = appSocialProofCache.maps;
      const counts = {};
      for (const rawId of ids) {
        const nid = normalizeProductId(rawId);
        if (!nid) continue;
        counts[rawId] = {
          orders: orderMap[nid] || 0,
          addToCart: cartMap[nid] || 0,
          wishlist: wishlistMap[nid] || 0,
        };
      }

      return reply.send({ success: true, counts, source: "app-only" });
    } catch (err) {
      fastify.log.error("[social-proof] error: " + err.message);
      return reply.status(500).send({ error: "Failed to fetch social proof", message: err.message });
    }
  });
}
