import { prisma } from "./prisma.js";
import { shopifyAdminFetch, shopifyStorefrontFetch } from "./shopify.js";

export async function validateCouponCode(couponCode, cartItems) {
  const normalizedCouponCode = String(couponCode || "").trim();
  const rawItems = Array.isArray(cartItems) ? cartItems : [];

  if (!normalizedCouponCode) {
    return { valid: false, error: "Coupon code is required" };
  }

  const INSURANCE_VID = "47709366026458";
  const normalizeVid = (id) => String(id || "").replace(/.*ProductVariant\//i, "").trim();

  // 1. Separate physical products from non-discountable items (like shipping insurance)
  const physicalItems = rawItems.filter(item => !String(item.variantId || "").includes(INSURANCE_VID));
  const activeItems = physicalItems.length > 0 ? physicalItems : rawItems;

  const normalizedItems = activeItems.map((item) => ({
    ...item,
    quantity: Number(item.quantity || 1),
    price: Number(item.price || item.finalPrice || 0)
  }));

  // 2. Resolve variant & product details from PostgreSQL if missing
  const variantIds = normalizedItems.map(i => normalizeVid(i.variantId)).filter(Boolean);
  let dbVariants = [];
  if (variantIds.length > 0) {
    try {
      dbVariants = await prisma.variant.findMany({
        where: {
          OR: [
            { id: { in: variantIds } },
            { id: { in: variantIds.map(vid => `gid://shopify/ProductVariant/${vid}`) } }
          ]
        },
        include: {
          product: {
            include: {
              collections: true
            }
          }
        }
      });
    } catch (dbErr) {
      console.warn("Coupon validator DB variant lookup warning:", dbErr.message);
    }
  }

  // 3. Enrich items with complete product information
  const enrichedItems = normalizedItems.map(item => {
    const vid = normalizeVid(item.variantId);
    const dbVariant = dbVariants.find(v => normalizeVid(v.id) === vid);
    const dbProduct = dbVariant?.product;

    const rawShopifyId = dbProduct?.shopifyId || item.shopifyId || item.productId;
    const resolvedProductGid = rawShopifyId
      ? (String(rawShopifyId).includes("gid://shopify/Product/")
          ? String(rawShopifyId).trim()
          : (/^\d+$/.test(String(rawShopifyId).trim())
              ? `gid://shopify/Product/${String(rawShopifyId).trim()}`
              : null))
      : null;

    const collectionHandles = [
      ...(dbProduct?.collectionHandles || []),
      ...(dbProduct?.collections?.map(c => c.handle) || []),
      ...(item.collectionHandles || []),
      ...(item.collections?.map(c => c.handle) || [])
    ].filter(Boolean);

    const collectionIds = [
      ...(dbProduct?.collections?.map(c => c.id) || []),
      ...(item.collectionIds || []),
      ...(item.collections?.map(c => c.id) || [])
    ].filter(Boolean);

    return {
      ...item,
      productGid: resolvedProductGid,
      shopifyId: resolvedProductGid || item.shopifyId,
      productId: resolvedProductGid || item.productId,
      handle: dbProduct?.handle || item.handle || "",
      title: item.title || dbProduct?.title || "",
      productTitle: dbProduct?.title || item.productTitle || item.title || "",
      type: dbProduct?.type || item.type || item.category || "",
      category: dbProduct?.type || item.category || item.type || "",
      tags: [...(dbProduct?.tags || []), ...(item.tags || [])],
      collectionHandles: [...new Set(collectionHandles)],
      collectionIds: [...new Set(collectionIds)],
      diamondCharges: Number(item.diamondCharges || 0),
      diamondTotalPcs: Number(item.diamondTotalPcs || 0),
      goldWeight: Number(item.goldWeight || 0),
    };
  });

  try {
    const discountData = await shopifyAdminFetch(`
      query getDiscount($code: String!) {
        codeDiscountNodeByCode(code: $code) {
          id
          codeDiscount {
            ... on DiscountCodeBasic {
              __typename
              title
              status
              summary
              shortSummary
              minimumRequirement {
                ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity }
                ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } }
              }
              customerGets {
                value {
                  ... on DiscountAmount {
                    amount { amount }
                  }
                  ... on DiscountPercentage {
                    percentage
                  }
                }
                items {
                  ... on AllDiscountItems { allItems }
                  ... on DiscountProducts {
                    products(first: 100) { nodes { id } }
                  }
                  ... on DiscountCollections {
                    collections(first: 100) { nodes { id } }
                  }
                }
              }
            }
            ... on DiscountCodeBxgy {
              __typename
              title
              status
              summary
            }
            ... on DiscountCodeFreeShipping {
              __typename
              title
              status
              summary
              minimumRequirement {
                ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity }
                ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } }
              }
            }
          }
        }
      }
    `, { code: normalizedCouponCode });

    const discountNode = discountData?.codeDiscountNodeByCode;
    const discountInfo = discountNode?.codeDiscount;

    if (!discountNode || !discountInfo || discountInfo.status !== "ACTIVE") {
      return { valid: false, error: "Invalid or expired coupon code" };
    }

    const discountType = discountInfo.__typename;

    let value = 0;
    let valueType = "FIXED_AMOUNT";
    let summary = discountInfo.summary || discountInfo.shortSummary || "Coupon applied successfully";

    if (discountType === "DiscountCodeBasic") {
      if (discountInfo.customerGets?.value?.amount) {
        value = Number(discountInfo.customerGets.value.amount.amount);
        valueType = "FIXED_AMOUNT";
      } else if (discountInfo.customerGets?.value?.percentage !== undefined) {
        value = Number(discountInfo.customerGets.value.percentage) * 100;
        valueType = "PERCENTAGE";
      }

      const minRequirement = discountInfo.minimumRequirement;
      if (minRequirement?.greaterThanOrEqualToSubtotal) {
        const minAmount = Number(minRequirement.greaterThanOrEqualToSubtotal.amount);
        const cartSubtotal = enrichedItems.reduce((sum, item) => sum + (Number(item.price || 0) * Number(item.quantity || 1)), 0);
        if (cartSubtotal < minAmount) {
          return { valid: false, error: `Minimum purchase of ₹${minAmount.toLocaleString("en-IN")} required` };
        }
      }

      const entitledItems = discountInfo.customerGets?.items;

      if (entitledItems && !entitledItems.allItems) {
        const entitledProductIds = entitledItems.products?.nodes?.map(p => p.id) || [];
        const entitledCollectionIds = entitledItems.collections?.nodes?.map(c => c.id) || [];

        const cartProductIds = enrichedItems
          .map(item => item.productGid)
          .filter(Boolean);

        let shopifyProducts = [];
        if (cartProductIds.length > 0) {
          try {
            const productsData = await shopifyAdminFetch(`
              query getCartProductsAdmin($ids: [ID!]!) {
                nodes(ids: $ids) {
                  ... on Product {
                    id
                    handle
                    productType
                    tags
                    collections(first: 50) {
                      nodes { id handle }
                    }
                  }
                }
              }
            `, { ids: [...new Set(cartProductIds)] });
            shopifyProducts = productsData?.nodes?.filter(Boolean) || [];
          } catch (adminErr) {
            console.warn("Shopify Admin product query for coupon fallback:", adminErr.message);
            try {
              const sfData = await shopifyStorefrontFetch(`
                query getCartProductsStorefront($ids: [ID!]!) {
                  nodes(ids: $ids) {
                    ... on Product {
                      id
                      collections(first: 20) {
                        nodes { id handle }
                      }
                    }
                  }
                }
              `, { ids: [...new Set(cartProductIds)] });
              shopifyProducts = sfData?.nodes?.filter(Boolean) || [];
            } catch (sfErr) {
              console.warn("Shopify Storefront product query fallback failed:", sfErr.message);
            }
          }
        }

        let entitledCollectionHandles = [];
        if (entitledCollectionIds.length > 0) {
          const uniqueCollIds = [...new Set(entitledCollectionIds)];
          const CHUNK_SIZE = 100;
          const collNodes = [];
          const chunkPromises = [];

          for (let i = 0; i < uniqueCollIds.length; i += CHUNK_SIZE) {
            const chunk = uniqueCollIds.slice(i, i + CHUNK_SIZE);
            chunkPromises.push(
              shopifyAdminFetch(`
                query getCollections($ids: [ID!]!) {
                  nodes(ids: $ids) {
                    ... on Collection {
                      id
                      handle
                    }
                  }
                }
              `, { ids: chunk }).catch(collErr => null)
            );
          }

          const chunkResults = await Promise.all(chunkPromises);
          chunkResults.forEach((collectionsData) => {
            if (collectionsData?.nodes) {
              collNodes.push(...collectionsData.nodes);
            }
          });

          entitledCollectionHandles = collNodes.map(n => n?.handle).filter(Boolean) || [];
        }

        const applicableItems = enrichedItems.filter(item => {
          const productGid = item.productGid;

          const isProductEntitled = Boolean(productGid && entitledProductIds.includes(productGid));
          const shopifyProduct = productGid ? shopifyProducts.find(p => p.id === productGid) : null;
          const liveCollectionIds = shopifyProduct?.collections?.nodes?.map(c => c.id) || [];
          const liveCollectionHandles = shopifyProduct?.collections?.nodes?.map(c => c.handle) || [];

          const allProductCollectionIds = [...new Set([...liveCollectionIds, ...item.collectionIds])];
          const allProductCollectionHandles = [...new Set([...liveCollectionHandles, ...item.collectionHandles])];

          let isCollectionEntitled = entitledCollectionIds.some(cid => allProductCollectionIds.includes(cid)) ||
            entitledCollectionHandles.some(ch => allProductCollectionHandles.includes(ch));

          if (!isCollectionEntitled && entitledCollectionHandles.length > 0) {
            const lowerHandle = (item.handle || item.title || "").toLowerCase();
            const lowerTitle = (item.productTitle || item.title || "").toLowerCase();
            const lowerType = (item.type || item.category || "").toLowerCase();

            const normalize = (str) => String(str || "").replace(/['"’”]/g, "").replace(/[^a-z0-9\s-]/g, " ").replace(/-/g, " ").split(/\s+/).map(w => w.endsWith("s") && w.length > 3 ? w.slice(0, -1) : w).filter(Boolean).join(" ");
            const normTitle = normalize(lowerTitle);
            const normHandle = normalize(lowerHandle);
            const normType = normalize(lowerType);

            isCollectionEntitled = entitledCollectionHandles.some(ch => {
              const normColl = normalize(ch);
              if (normHandle.includes(normColl) || normTitle.includes(normColl) || normType.includes(normColl)) return true;
              const collWords = normColl.split(" ").filter(w => w.length > 2 && w !== "all" && w !== "collection");
              if (collWords.length > 0) {
                return collWords.every(w => normHandle.includes(w) || normTitle.includes(w) || normType.includes(w));
              }
              return false;
            });

            // Diamond Jewelry collection entitlement fallback:
            const isDiamondCollection = entitledCollectionHandles.some(ch =>
              ch.includes("diamond") || ch.includes("jewel") || ch === "all" || ch === "rings" || ch === "earrings" || ch === "pendants" || ch === "bracelets"
            );
            if (!isCollectionEntitled && isDiamondCollection) {
              const hasDiamondIndicator = item.diamondCharges > 0 || item.diamondTotalPcs > 0 || /diamond|solitaire|gem|jewel|ring|pendant|earring|bracelet/i.test(`${lowerHandle} ${lowerTitle} ${lowerType}`);
              if (hasDiamondIndicator) {
                isCollectionEntitled = true;
              }
            }
          }
          return isProductEntitled || isCollectionEntitled;
        });

        if (applicableItems.length === 0 && enrichedItems.length > 0) {
          return { valid: false, error: "Coupon is not applicable to items in your cart." };
        }
      }

    } else if (discountType === "DiscountCodeFreeShipping") {
      value = 0;
      valueType = "FREE_SHIPPING";
      const minRequirement = discountInfo.minimumRequirement;
      if (minRequirement?.greaterThanOrEqualToSubtotal) {
        const minAmount = Number(minRequirement.greaterThanOrEqualToSubtotal.amount);
        const cartSubtotal = enrichedItems.reduce((sum, item) => sum + (Number(item.price || 0) * Number(item.quantity || 1)), 0);
        if (cartSubtotal < minAmount) {
          return { valid: false, error: `Minimum purchase of ₹${minAmount.toLocaleString("en-IN")} required` };
        }
      }
    } else if (discountType === "DiscountCodeBxgy") {
      value = 0;
      valueType = "BXGY";
      summary = discountInfo.summary || "Buy X Get Y offer — discount will apply at checkout";
    }

    return {
      valid: true,
      code: normalizedCouponCode.toUpperCase(),
      summary,
      value,
      valueType
    };
  } catch (error) {
    console.error("Coupon Validation Error:", error);
    return { valid: false, error: "Failed to validate coupon" };
  }
}
