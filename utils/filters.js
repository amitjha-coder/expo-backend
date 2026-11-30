import { prisma } from "./prisma.js";

const KEY_MAP = {
  "v.m.custom.in_store_available": { type: 'variant', key: 'in_store_available', name: "In Store Available" },
  "v.m.custom.ring_size": { type: 'variant', key: 'ring_size_inventory', name: "Ring Size" },
  "p.m.custom.shop_for": { type: 'product', key: 'shop_for', name: "Shop For" },
  "p.m.custom.weight": { type: 'product', key: 'weight', name: "Weight Ranges" },
  "v.m.custom.diamond_1_shape": { type: 'variant', key: 'diamonds.shape', name: "Diamond Shape" },
  "v.m.custom.gemstone_1_shape": { type: 'variant', key: 'gemstones.shape', name: "Gemstone Shape" },
  "p.m.custom.carat_range": { type: 'product', key: 'carat_range', name: "Carat Range" },
  "p.m.custom.material_type": { type: 'product', key: 'material_type', name: "Material" },
  "p.product_type": { type: 'product', key: 'type', name: "Product Type" },
  "v.m.custom.metal_purity": { type: 'variant', key: 'metal_purity', name: "Metal Purity" },
  "p.m.custom.finishing": { type: 'product', key: 'finishing', name: "Finishing" },
  "p.m.custom.fit": { type: 'product', key: 'fit', name: "Fit" },
  "price": { type: 'custom', key: 'price', name: "Price" },
};

const SHAPE_MAP = {
  "RD": "Round", "ROUND": "Round",
  "MQ": "Marquise", "MARQUISE": "Marquise",
  "OV": "Oval", "OVAL": "Oval",
  "PE": "Pear", "PEAR": "Pear",
  "CU": "Cushion", "CUSHION": "Cushion",
  "EM": "Emerald", "EMERALD": "Emerald",
  "PR": "Princess", "PRINCESS": "Princess",
  "HR": "Heart", "HEART": "Heart",
  "BG": "Baguette", "BAGUETTE": "Baguette",
  "TR": "Trillion", "TRILLION": "Trillion",
  "HX": "Hexagon", "HEXA": "Hexagon", "HEXAGON": "Hexagon",
  "AS": "Asscher", "ASSCHER": "Asscher",
  "RA": "Radiant", "RADIANT CUT": "Radiant", "RADIANT": "Radiant"
};

const PURITY_MAP = {
  "14K": "14KT", "14KT": "14KT",
  "18K": "18KT", "18KT": "18KT",
  "9K": "9KT", "9KT": "9KT",
  "22K": "22KT", "22KT": "22KT",
  "24K": "24KT", "24KT": "24KT"
};

export const BASE_STORE_MAP = {
  "80790585562": "Malad",        // Divinecarat Lifestyles Pvt Ltd / Head Office (Malad)
  "87408541914": "Borivali",     // Borivali Lucira Store (BO1)
  "84678443226": "Chembur",      // Chembur Lucira Store (CS1)
  "87380492506": "Pune",         // Pune Lucira Store (PS1)
  "89989742810": "Noida",        // Noida Lucira Store (NOS18)
  "92259778778": "Paschim Vihar",// Paschim Vihar
  "92532244698": "Lajpat Nagar", // Lajpat Nagar
  "95938969818": "Malleshwaram", // Malleshwaram Store (Bengaluru)
};

export const dynamicStoreMap = { ...BASE_STORE_MAP };

export function normalizeStoreName(rawName) {
  if (!rawName) return "";
  const lower = String(rawName).trim().toLowerCase();
  if (lower.includes("divinecarat") || lower.includes("malad") || lower.includes("goregaon")) return "Malad";
  if (lower.includes("chembur") || lower === "cs1") return "Chembur";
  if (lower.includes("pune") || lower === "ps1") return "Pune";
  if (lower.includes("borivali") || lower === "bo1") return "Borivali";
  if (lower.includes("noida") || lower === "nos18") return "Noida";
  if (lower.includes("paschim vihar")) return "Paschim Vihar";
  if (lower.includes("lajpat nagar")) return "Lajpat Nagar";
  if (lower.includes("malleshwaram") || lower.includes("malleswaram")) return "Malleshwaram";
  return rawName.trim();
}

export function getStoreDisplayName(val) {
  if (!val) return "";
  let rawValId = String(val).replace("gid://shopify/Location/", "");
  if (rawValId.startsWith("store-")) {
    rawValId = rawValId.replace("store-", "");
  }
  if (dynamicStoreMap[rawValId]) return dynamicStoreMap[rawValId];
  if (dynamicStoreMap[val]) return dynamicStoreMap[val];
  if (BASE_STORE_MAP[rawValId]) return BASE_STORE_MAP[rawValId];
  return "Store - " + rawValId;
}

let allProductsCache = [];
let isCacheLoaded = false;
let cachePromise = null;

// Price filter buckets shown in the filter list. "Over 100K" has no upper limit.
const PRICE_BUCKET_RANGES = {
  "Under 15K": { min: 0, max: 15000 },
  "15K - 30K": { min: 15000, max: 30000 },
  "30K - 50K": { min: 30000, max: 50000 },
  "50K - 100K": { min: 50000, max: 100000 },
  "Over 100K": { min: 100000, max: Infinity },
};

// One price value -> { min, max }, or null if it is not a usable range.
// Accepts { min, max } (a missing/null max means no upper limit: Infinity is sent
// back as null in JSON), "10000-20000" text, or a bucket label like "Under 15K".
function toPriceRange(val) {
  if (val == null) return null;
  if (typeof val === 'object') {
    if (val.min == null && val.max == null) return null;
    const min = val.min == null || val.min === '' ? 0 : Number(val.min);
    const max = val.max == null || val.max === '' ? Infinity : Number(val.max);
    return Number.isNaN(min) || Number.isNaN(max) ? null : { min, max };
  }
  const text = String(val).trim();
  if (PRICE_BUCKET_RANGES[text]) return { ...PRICE_BUCKET_RANGES[text] };
  const m = text.replace(/[₹,\s]/g, '').match(/^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/);
  return m ? { min: Number(m[1]), max: Number(m[2]) } : null;
}

// One selected price option (any shape a client sends) -> { min, max } or null.
function priceOptionRange(opt) {
  if (opt == null) return null;
  if (typeof opt !== 'object') return toPriceRange(opt);
  for (const candidate of [opt.input?.price, opt, opt.value, opt.label]) {
    const range = toPriceRange(candidate);
    if (range) return range;
  }
  return null;
}

export function normalizeMobileFilters(filtersObj) {
  const normalized = {};
  if (!filtersObj) return normalized;
  
  if (typeof filtersObj === 'string') {
    try {
      filtersObj = JSON.parse(filtersObj);
    } catch(e) {
      return normalized;
    }
  }

  Object.entries(filtersObj).forEach(([key, options]) => {
    if (!Array.isArray(options)) return;
    
    let mappedEntry = KEY_MAP[key];
    let apiKey = key;

    if (!mappedEntry) {
        const entry = Object.entries(KEY_MAP).find(([_, v]) => v.name === key);
        if (entry) {
            apiKey = entry[0];
            mappedEntry = entry[1];
        }
    }

    if (!mappedEntry) return;

    // Price: keep only real { min, max } ranges; options without one are ignored
    // (they used to become undefined and crash the price check on range.min).
    if (apiKey === 'price') {
        const ranges = options.map(priceOptionRange).filter(Boolean);
        if (ranges.length) normalized[apiKey] = ranges;
        return;
    }

    normalized[apiKey] = options.flatMap(opt => {
        if (opt?.input) {
            let val = opt.input[apiKey] || opt.input[mappedEntry.key] || opt.label;
            return Array.isArray(val) ? val : [val];
        }
        return [opt?.label];
    });
  });

  return normalized;
}

// Periodically reload the cache to keep it fresh
async function loadCache() {
  if (cachePromise) return cachePromise;

  cachePromise = (async () => {
    try {
      const rawProducts = await prisma.product.findMany({
        where: { isVisible: true },
        include: {
          variants: true
        }
      });
      
      allProductsCache = rawProducts.map(p => {
        const productMetafields = p.productMetafields || {};
        // Parse product metafields once
        Object.keys(productMetafields).forEach(k => {
          if (typeof productMetafields[k] === 'string' && productMetafields[k].startsWith('[')) {
            try { productMetafields[k] = JSON.parse(productMetafields[k]); } catch (e) {}
          }
        });

        return {
          id: p.id || p._id?.toString(),
          type: p.type,
          title: p.title,
          handle: p.handle || p.id || p._id?.toString(),
          tags: p.tags,
          collectionHandles: p.collectionHandles,
          productMetafields: productMetafields,
          price: p.price,
          variants: (p.variants || []).map(v => {
            const vMeta = v.metafields || {};
            // Parse variant metafields once
            Object.keys(vMeta).forEach(k => {
              if (typeof vMeta[k] === 'string' && vMeta[k].startsWith('[')) {
                try { vMeta[k] = JSON.parse(vMeta[k]); } catch (e) {}
              }
            });
            return {
              id: v.id,
              metafields: vMeta,
              price: v.price,
              inStock: v.inStock,
              availableForSale: v.availableForSale
            };
          })
        };
      });

      // Dynamically populate stores from prisma.store
      try {
        const dbStores = await prisma.store.findMany();
        for (const s of dbStores) {
          if (!s || !s.id) continue;
          const cleanId = String(s.id).replace("gid://shopify/Location/", "").replace(/^store-/, "");
          const name = normalizeStoreName(s.name || s.city || "");
          if (name) {
            dynamicStoreMap[cleanId] = name;
            dynamicStoreMap[s.id] = name;
          }
        }
      } catch (storeErr) {
        console.warn("Could not load stores from DB into dynamicStoreMap:", storeErr.message);
      }

      // Also inspect variant inventory levels for any store location names
      for (const p of rawProducts) {
        if (Array.isArray(p.variants)) {
          for (const v of p.variants) {
            if (Array.isArray(v.inventoryLevels)) {
              for (const inv of v.inventoryLevels) {
                if (inv && inv.locationId && inv.locationName) {
                  const cleanId = String(inv.locationId).replace("gid://shopify/Location/", "").replace(/^store-/, "");
                  const name = normalizeStoreName(inv.locationName);
                  if (name) {
                    dynamicStoreMap[cleanId] = name;
                    dynamicStoreMap[inv.locationId] = name;
                  }
                }
              }
            }
          }
        }
      }
      
      isCacheLoaded = true;
    } catch (error) {
      console.error("Failed to load products into cache:", error);
    } finally {
      cachePromise = null;
    }
  })();

  return cachePromise;
}

// Initial load
loadCache();
setInterval(loadCache, 5 * 60 * 1000); // refresh every 5 mins

export function getCachedAllProducts() {
  return allProductsCache;
}

export async function getLoadedCache() {
  if (!isCacheLoaded) {
    await loadCache();
  }
  return allProductsCache;
}

export function filterProducts(products, normalizedFilters) {
  return products.filter(p => {
    let keep = true;
    
    // Custom Filters (like Price)
    if (normalizedFilters["price"] && normalizedFilters["price"].length > 0) {
      let pPrice = null;
      const getAmount = (pObj) => {
        if (!pObj) return null;
        if (typeof pObj === "number" || typeof pObj === "string") return Number(pObj);
        if (pObj.amount) return Number(pObj.amount);
        return null;
      };

      if (p.variants && p.variants.length > 0) {
         const selectedVariant = p.variants.find(v => v.inStock || v.availableForSale) || p.variants[0];
         pPrice = getAmount(selectedVariant.price) || getAmount(selectedVariant.price_breakup?.total);
      } else if (p.price) {
         pPrice = getAmount(p.price);
      }
      
      if (pPrice == null || isNaN(pPrice)) {
         keep = false;
      } else {
         const matchesPrice = normalizedFilters["price"].some(range => {
            return range && pPrice >= range.min && pPrice < range.max;
         });
         if (!matchesPrice) keep = false;
      }
    }

    if (!keep) return false;

    // Product Filters
    Object.entries(normalizedFilters).forEach(([apiKey, values]) => {
      if (apiKey === "price") return;
      
      const mapped = KEY_MAP[apiKey];
      if (!mapped || mapped.type !== 'product') return;
      
      if (mapped.key === 'type') {
        if (!values.includes(p.type)) keep = false;
        return;
      }

      const meta = p.productMetafields || {};
      let pVal = meta[mapped.key];
      if (typeof pVal === 'string' && pVal.startsWith('[')) {
        try { pVal = JSON.parse(pVal); } catch (e) {}
      }
      
      if (Array.isArray(pVal)) {
        if (!values.some(v => pVal.includes(v))) keep = false;
      } else {
        if (!values.includes(pVal)) keep = false;
      }
    });

    if (!keep) return false;

    // Variant Filters
    if (!p.variants || p.variants.length === 0) return true;
    
    let hasMatchingVariant = false;
    for (const v of p.variants) {
      let variantMatches = true;
      const vMeta = v.metafields || {};
      
      Object.entries(normalizedFilters).forEach(([apiKey, values]) => {
        if (apiKey === "price") return;
        const mapped = KEY_MAP[apiKey];
        if (!mapped || mapped.type !== 'variant') return;
        
        if (mapped.key.includes("diamonds.") || mapped.key.includes("gemstones.")) {
           const arrKey = mapped.key.split('.')[0];
           const subKey = mapped.key.split('.')[1];
           const arr = vMeta[arrKey];
           let found = false;
           if (Array.isArray(arr)) {
             for (const item of arr) {
               if (values.includes(item[subKey])) found = true;
             }
           }
           if (!found) variantMatches = false;
        } else {
          let vVal = vMeta[mapped.key];
          if (typeof vVal === 'string' && vVal.startsWith('[')) {
            try { vVal = JSON.parse(vVal); } catch (e) {}
          }
          if (Array.isArray(vVal)) {
             const matches = values.some(val => {
               if (vVal.includes(val)) return true;
               if (mapped.key === 'in_store_available') {
                 return vVal.some(vLoc => getStoreDisplayName(vLoc) === val);
               }
               return false;
             });
             if (!matches) variantMatches = false;
          } else {
             const matches = values.includes(vVal) || (mapped.key === 'in_store_available' && getStoreDisplayName(vVal) === values[0]);
             if (!matches) variantMatches = false;
          }
        }
      });
      
      if (variantMatches) hasMatchingVariant = true;
    }

    return hasMatchingVariant;
  });
}

export async function getFilteredProductIds(handle, q, normalizedFilters) {
  if (!isCacheLoaded) {
    await loadCache();
  }

  let initialFiltered = allProductsCache || [];

  if (handle && handle !== "all") {
    initialFiltered = initialFiltered.filter(p => {
      let hasMatch = false;
      if (p.collectionHandles) {
        if (Array.isArray(p.collectionHandles)) {
          hasMatch = p.collectionHandles.some(ch => {
            if (typeof ch === 'string') return ch === handle;
            if (ch && typeof ch === 'object') return ch.handle === handle;
            return false;
          });
        } else if (typeof p.collectionHandles === 'string') {
          const handles = p.collectionHandles.split(',').map(s => s.trim());
          hasMatch = handles.includes(handle);
        }
      }
      if (hasMatch) return true;
      
      const searchHandle = handle.replace(/-/g, ' ').toLowerCase();
      if (p.type && p.type.toLowerCase() === searchHandle) return true;
      if (p.productType && p.productType.toLowerCase() === searchHandle) return true;
      if (p.tags && Array.isArray(p.tags) && p.tags.some(t => typeof t === 'string' && t.toLowerCase() === searchHandle)) return true;
      
      return false;
    });
  }
  if (q) {
    const queryLower = String(q).toLowerCase();
    initialFiltered = initialFiltered.filter(p => 
      p.title?.toLowerCase().includes(queryLower) || 
      p.type?.toLowerCase().includes(queryLower) ||
      p.tags?.some(t => t.toLowerCase().includes(queryLower))
    );
  }

  if (Object.keys(normalizedFilters || {}).length === 0) {
    return initialFiltered.map(p => p.id);
  }

  const filtered = filterProducts(initialFiltered, normalizedFilters);
  return filtered.map(p => p.id);
}

export async function calculateFilters(handle, q, normalizedFilters, preFilteredProducts = null) {
  try {
    if (!isCacheLoaded) {
      await loadCache();
    }

    let initialFiltered = preFilteredProducts || allProductsCache;

    if (!preFilteredProducts && handle && handle !== "all") {
      initialFiltered = initialFiltered.filter(p => {
        let hasMatch = false;
        if (p.collectionHandles) {
          if (Array.isArray(p.collectionHandles)) {
            hasMatch = p.collectionHandles.some(ch => {
              if (typeof ch === 'string') return ch === handle;
              if (ch && typeof ch === 'object') return ch.handle === handle;
              return false;
            });
          } else if (typeof p.collectionHandles === 'string') {
            const handles = p.collectionHandles.split(',').map(s => s.trim());
            hasMatch = handles.includes(handle);
          }
        }
        if (hasMatch) return true;
        
        const searchHandle = handle.replace(/-/g, ' ').toLowerCase();
        const singularHandle = searchHandle.endsWith('s') ? searchHandle.slice(0, -1) : searchHandle;
        
        const typeLower = p.type ? p.type.toLowerCase() : "";
        const productTypeLower = p.productType ? p.productType.toLowerCase() : "";
        
        if (typeLower === searchHandle || typeLower === singularHandle) return true;
        if (productTypeLower === searchHandle || productTypeLower === singularHandle) return true;
        
        if (p.tags && Array.isArray(p.tags)) {
          if (p.tags.some(t => {
            const tLower = typeof t === 'string' ? t.toLowerCase() : "";
            return tLower === searchHandle || tLower === singularHandle;
          })) return true;
        }
        
        return false;
      });
    }
    if (!preFilteredProducts && q) {
      const queryLower = String(q).toLowerCase();
      initialFiltered = initialFiltered.filter(p => 
        p.title?.toLowerCase().includes(queryLower) || 
        p.type?.toLowerCase().includes(queryLower) ||
        p.tags?.some(t => t.toLowerCase().includes(queryLower))
      );
    }

    const results = {};
    const categoriesToCount = Object.entries(KEY_MAP).map(([apiKey, config]) => ({
        apiKey,
        ...config
    }));

    const checkProductFilter = (p, excludeApiKey) => {
      let keep = true;

      // Check Custom Filters (Price) if it's not the one we are excluding
      if (excludeApiKey !== "price" && normalizedFilters["price"] && normalizedFilters["price"].length > 0) {
        let pPrice = null;
        const getAmount = (pObj) => {
          if (!pObj) return null;
          if (typeof pObj === "number" || typeof pObj === "string") return Number(pObj);
          if (pObj.amount) return Number(pObj.amount);
          return null;
        };

        if (p.variants && p.variants.length > 0) {
           const selectedVariant = p.variants.find(v => v.inStock || v.availableForSale) || p.variants[0];
           pPrice = getAmount(selectedVariant.price) || getAmount(selectedVariant.price_breakup?.total);
        } else if (p.price) {
           pPrice = getAmount(p.price);
        }
        
        if (pPrice == null || isNaN(pPrice)) {
           keep = false;
        } else {
           const matchesPrice = normalizedFilters["price"].some(range => {
              return range && pPrice >= range.min && pPrice < range.max;
           });
           if (!matchesPrice) keep = false;
        }
      }

      if (!keep) return false;

      Object.entries(normalizedFilters).forEach(([apiKey, values]) => {
        if (apiKey === excludeApiKey) return;
        const mapped = KEY_MAP[apiKey];
        if (!mapped || mapped.type !== 'product') return;
        
        if (mapped.key === 'type') {
          if (!values.includes(p.type)) keep = false;
          return;
        }

        const meta = p.productMetafields || {};
        let pVal = meta[mapped.key];
        
        if (Array.isArray(pVal)) {
          if (!values.some(v => pVal.includes(v))) keep = false;
        } else {
          if (!values.includes(pVal)) keep = false;
        }
      });
      return keep;
    };

    const checkVariantFilter = (v, excludeApiKey) => {
      let variantMatches = true;
      const vMeta = v.metafields || {};
      
      Object.entries(normalizedFilters).forEach(([apiKey, values]) => {
        if (apiKey === excludeApiKey) return;
        const mapped = KEY_MAP[apiKey];
        if (!mapped || mapped.type !== 'variant') return;
        
        if (mapped.key.includes("diamonds.") || mapped.key.includes("gemstones.")) {
           const arrKey = mapped.key.split('.')[0];
           const subKey = mapped.key.split('.')[1];
           const arr = vMeta[arrKey];
           let found = false;
           if (Array.isArray(arr)) {
             for (const item of arr) {
               if (values.includes(item[subKey])) found = true;
             }
           }
           if (!found) variantMatches = false;
        } else {
          let vVal = vMeta[mapped.key];
          if (Array.isArray(vVal)) {
             const matches = values.some(val => {
               if (vVal.includes(val)) return true;
               if (mapped.key === 'in_store_available') {
                 return vVal.some(vLoc => getStoreDisplayName(vLoc) === val);
               }
               return false;
             });
             if (!matches) variantMatches = false;
          } else {
             const matches = values.includes(vVal) || (mapped.key === 'in_store_available' && getStoreDisplayName(vVal) === values[0]);
             if (!matches) variantMatches = false;
          }
        }
      });

      return variantMatches;
    };

    for (const cat of categoriesToCount) {
      // Yield event loop to prevent blocking node for too long during heavy search filter calculations
      await new Promise(resolve => setTimeout(resolve, 0));

      const counts = {};

      for (const p of initialFiltered) {
        if (!checkProductFilter(p, cat.apiKey)) continue;

        let matchedVariants = p.variants;
        if (matchedVariants && matchedVariants.length > 0) {
          matchedVariants = matchedVariants.filter(v => checkVariantFilter(v, cat.apiKey));
        }

        if (p.variants && p.variants.length > 0 && matchedVariants.length === 0) continue;

        let valuesToCount = [];

        if (cat.type === 'product') {
          if (cat.key === 'type') {
            if (p.type) valuesToCount.push(p.type);
          } else {
            const meta = p.productMetafields || {};
            let pVal = meta[cat.key];
            if (Array.isArray(pVal)) {
              valuesToCount.push(...pVal.filter(Boolean));
            } else if (pVal) {
              valuesToCount.push(pVal);
            }
          }
        } else {
          for (const v of matchedVariants) {
            const vMeta = v.metafields || {};
            if (cat.key.includes("diamonds.") || cat.key.includes("gemstones.")) {
              const arrKey = cat.key.split('.')[0];
              const subKey = cat.key.split('.')[1];
              const arr = vMeta[arrKey];
              if (Array.isArray(arr)) {
                for (const item of arr) {
                  if (item[subKey]) valuesToCount.push(item[subKey]);
                }
              }
            } else {
              let vVal = vMeta[cat.key];
              if (Array.isArray(vVal)) {
                valuesToCount.push(...vVal.filter(Boolean));
              } else if (vVal) {
                valuesToCount.push(vVal);
              }
            }
          }
        }

        const uniqueValues = [...new Set(valuesToCount)];
        for (const val of uniqueValues) {
          let label = String(val).trim();

          // Apply Mappings
          if (cat.apiKey === "v.m.custom.diamond_1_shape" || cat.apiKey === "v.m.custom.gemstone_1_shape") {
             const up = label.toUpperCase();
             if (SHAPE_MAP[up]) label = SHAPE_MAP[up];
          }
          if (cat.apiKey === "v.m.custom.metal_purity") {
             const up = label.toUpperCase();
             if (PURITY_MAP[up]) label = PURITY_MAP[up];
          }

          if (cat.apiKey === "v.m.custom.in_store_available") {
            label = getStoreDisplayName(val);
          }
          
          if (!counts[label]) counts[label] = { label, count: 0, input: {} };
          
          if (!counts[label].input[cat.apiKey]) {
              counts[label].input[cat.apiKey] = [val];
          } else if (!counts[label].input[cat.apiKey].includes(val)) {
              counts[label].input[cat.apiKey].push(val);
          }
          
          counts[label].count++;
        }
      }

      if (Object.keys(counts).length > 0) {
        results[cat.name] = Object.values(counts).sort((a, b) => b.count - a.count);
      }
    }

    // Add Price Ranges
    const priceBuckets = Object.fromEntries(
      Object.entries(PRICE_BUCKET_RANGES).map(([label, range]) => [label, { ...range, count: 0 }])
    );

    for (const p of initialFiltered) {
      if (!checkProductFilter(p, "price")) continue;

      let matchedVariants = p.variants;
      if (matchedVariants && matchedVariants.length > 0) {
        matchedVariants = matchedVariants.filter(v => checkVariantFilter(v, "price"));
      }

      if (p.variants && p.variants.length > 0 && (!matchedVariants || matchedVariants.length === 0)) continue;

      let pPrice = null;
      const getAmount = (pObj) => {
        if (!pObj) return null;
        if (typeof pObj === "number" || typeof pObj === "string") return Number(pObj);
        if (pObj.amount) return Number(pObj.amount);
        return null;
      };

      if (p.variants && p.variants.length > 0) {
         const selectedVariant = p.variants.find(v => v.inStock || v.availableForSale) || p.variants[0];
         pPrice = getAmount(selectedVariant.price) || getAmount(selectedVariant.price_breakup?.total);
      } else if (p.price) {
         pPrice = getAmount(p.price);
      }

      if (pPrice != null && !isNaN(pPrice)) {
         for (const [label, bucket] of Object.entries(priceBuckets)) {
           if (pPrice >= bucket.min && pPrice < bucket.max) {
             bucket.count++;
           }
         }
      }
    }

    const priceFilters = Object.entries(priceBuckets)
      .filter(([_, b]) => b.count > 0)
      .map(([label, bucket]) => ({
         label,
         count: bucket.count,
         input: { price: { min: bucket.min, max: bucket.max } }
      }));

    if (priceFilters.length > 0) {
       results["Price"] = priceFilters;
    }

    return results;
  } catch (err) {
    console.error("❌ Filter Calculation Error:", err);
    return {};
  }
}
