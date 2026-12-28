import { prisma } from "../utils/prisma.js";
import { formatProductForFrontend } from "../utils/productFormatter.js";
import { calculateFilters, normalizeMobileFilters, getFilteredProductIds, getCachedAllProducts } from "../utils/filters.js";

const sortCache = new Map();
const SORT_CACHE_TTL = 1000 * 60 * 30; // 30 minutes

export default async function collectionRoute(fastify) {
  fastify.get("/", async (request, reply) => {
    try {
      const { handle, limit = 20, cursor, sort, filters } = request.query;

      // 1. Parse Filters
      let rawFilters = {};
      try {
        if (filters) rawFilters = JSON.parse(filters);
      } catch (e) {
        fastify.log.warn("Failed to parse filters json");
      }
      const normalizedFilters = normalizeMobileFilters(rawFilters);

      // 1.5 Fetch collection metadata (Shopify GID + title) for Category Viewed analytics
      let collectionMeta = null;
      if (handle && handle !== "all") {
        try {
          collectionMeta = await prisma.collection.findUnique({
            where: { handle },
            select: { id: true, title: true, handle: true }
          });
        } catch (e) {
          fastify.log.warn("Failed to fetch collection metadata: " + e.message);
        }
      }

      // 2. Calculate Aggregations for UI (Native MongoDB cache)
      const filtersResponse = await calculateFilters(handle, "", normalizedFilters);

      // 3. Get Matching Product IDs
      const matchingIds = await getFilteredProductIds(handle, "", normalizedFilters);

      if (matchingIds.length === 0) {
        return reply.send({
          collection: collectionMeta,
          products: [],
          filters: filtersResponse,
          totalProducts: 0,
          pageInfo: { hasNextPage: false, endCursor: null }
        });
      }

      // 4. Fetch Lightweight Cached Products for Sorting
      const allCached = getCachedAllProducts();
      
      const matchingIdsSet = new Set(matchingIds.map(String));
      const lightweightProducts = allCached.filter(p => matchingIdsSet.has(String(p.id)));

      // 5. Lightweight Map & Calculate Prices
      const is9KTCollection = handle === '9kt-collection';

      const sortableProducts = lightweightProducts.map(node => {
        let selectedVariant = null;
        let productVariants = node.variants || [];

        if (is9KTCollection && productVariants.length > 0) {
          const nineKVariants = productVariants.filter(v => 
             String(v.color || "").toUpperCase().includes("9K") || 
             String(v.title || "").toUpperCase().includes("9K")
          );
          if (nineKVariants.length > 0) {
            productVariants = nineKVariants;
          }
        }

        if (productVariants.length > 0) {
          const strictlyInStock = productVariants.find(v => v.inStock === true || v.inStock === "true" || (v.inventory_quantity !== undefined && v.inventory_quantity > 0) || (v.inventoryQuantity !== undefined && v.inventoryQuantity > 0));
          selectedVariant = strictlyInStock || productVariants[0];
        }

        const getAmount = (priceObj) => {
          if (!priceObj) return null;
          if (typeof priceObj === "number" || typeof priceObj === "string") return Number(priceObj);
          if (priceObj.amount) return Number(priceObj.amount);
          return null;
        };

        const price = selectedVariant ? (getAmount(selectedVariant.price) || getAmount(selectedVariant.price_breakup?.total)) : getAmount(node.price);

        return {
          id: node.id || node._id?.toString(),
          handle: node.handle || node.id || node._id?.toString(),
          title: node.title || "",
          price: price || 0,
          publishedAt: node.publishedAt
        };
      });

      // 5.5 Fetch Real Shopify Sort Order for Best Selling / Featured
      let sfSortOrder = null;
      if (!sort || sort === "featured" || sort === "best_selling" || sort === "manual") {
        const cacheKey = `${handle}_${sort}`;
        const cached = sortCache.get(cacheKey);
        
        if (cached && Date.now() - cached.time < SORT_CACHE_TTL) {
          sfSortOrder = cached.order;
        } else {
          try {
            const isBestSelling = sort === "best_selling";
            const sfQuery = handle === "all" ? `
              query {
                products(first: 250, sortKey: ${isBestSelling ? "BEST_SELLING" : "TITLE"}) {
                  edges { node { handle } }
                }
              }
            ` : `
              query {
                collectionByHandle(handle: "${handle}") {
                  products(first: 250, sortKey: ${isBestSelling ? "BEST_SELLING" : "MANUAL"}) {
                    edges { node { handle } }
                  }
                }
              }
            `;
            const sfRes = await fetch(`https://${process.env.SHOPIFY_STORE || process.env.SHOPIFYSTORE}/api/2024-10/graphql.json`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-Shopify-Storefront-Access-Token": process.env.STOREFRONT_TOKEN || process.env.SHOPIFY_STOREFRONT_TOKEN
              },
              body: JSON.stringify({ query: sfQuery })
            });
            const sfData = await sfRes.json();
            const edges = handle === "all" ? sfData.data?.products?.edges : sfData.data?.collectionByHandle?.products?.edges;
            if (edges) {
              sfSortOrder = edges.map(e => e.node.handle);
              sortCache.set(cacheKey, { order: sfSortOrder, time: Date.now() });
            }
          } catch(e) {
            fastify.log.warn("Failed to fetch Shopify sort order: " + e.message);
            if (cached) {
              sfSortOrder = cached.order;
            }
          }
        }
      }

      // Stable base sort
      const indexMap = new Map();
      if (sfSortOrder && sfSortOrder.length > 0) {
        sfSortOrder.forEach((h, index) => indexMap.set(h, index));
      } else {
        matchingIds.forEach((id, index) => indexMap.set(String(id), index));
      }
      
      sortableProducts.sort((a, b) => {
         const keyA = sfSortOrder && sfSortOrder.length > 0 ? a.handle : a.id;
         const keyB = sfSortOrder && sfSortOrder.length > 0 ? b.handle : b.id;
         const indexA = indexMap.get(keyA) ?? Number.MAX_SAFE_INTEGER;
         const indexB = indexMap.get(keyB) ?? Number.MAX_SAFE_INTEGER;
         
         if (indexA !== indexB) {
           return indexA - indexB;
         }
         return String(a.id).localeCompare(String(b.id));
      });

      // 6. Apply UI Sort
      if (sort === "price_low_high") {
        sortableProducts.sort((a, b) => a.price - b.price);
      } else if (sort === "price_high_low") {
        sortableProducts.sort((a, b) => b.price - a.price);
      } else if (sort === "az") {
        sortableProducts.sort((a, b) => String(a.title || "").localeCompare(String(b.title || "")));
      } else if (sort === "za") {
        sortableProducts.sort((a, b) => String(b.title || "").localeCompare(String(a.title || "")));
      }

      // 7. Paginate IDs
      const limitNum = parseInt(limit, 10);
      let startIndex = 0;
      if (cursor) {
        startIndex = sortableProducts.findIndex(p => String(p.id) === String(cursor)) + 1;
        if (startIndex === 0) {
          startIndex = 0;
        }
      }

      const paginatedIdsData = sortableProducts.slice(startIndex, startIndex + limitNum);
      const paginatedIds = paginatedIdsData.map(p => String(p.id));
      const hasNextPage = startIndex + limitNum < sortableProducts.length;
      const endCursor = hasNextPage ? paginatedIdsData[paginatedIdsData.length - 1].id : null;

      // 8. Fetch ONLY the Paginated Full Products from Database
      const fullProducts = await prisma.product.findMany({
        where: { id: { in: paginatedIds } },
        select: {
          id: true, shopifyId: true, title: true, handle: true, price: true, comparePrice: true,
          images: true, media: true, image: true, createdAt: true, tags: true, colors: true, type: true,
          productMetafields: true, reviewStats: true, diamondDiscount: true, makingDiscount: true,
          variants: {
            select: { id: true, sku: true, price: true, comparePrice: true, color: true, image: true, inStock: true, inventoryLevels: true, metafields: true }
          },
          matchingProductIds: true, complementaryProductIds: true
        }
      });

      const fullProductsMap = new Map();
      fullProducts.forEach(p => {
        fullProductsMap.set(String(p.id), p);
      });

      const orderedFullProducts = paginatedIds.map(id => fullProductsMap.get(id)).filter(Boolean);

      // 9. Map Final Products
      const mappedProducts = orderedFullProducts.map(node => formatProductForFrontend(node, is9KTCollection));

      return reply.send({
        collection: collectionMeta,
        products: mappedProducts,
        filters: filtersResponse,
        totalProducts: sortableProducts.length,
        pageInfo: {
          hasNextPage,
          endCursor
        }
      });
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch collection" });
    }
  });
}
