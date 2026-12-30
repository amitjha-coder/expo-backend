export function formatProductForFrontend(node, is9KTCollection = false) {
  let selectedVariant = null;
  let productVariants = (node.variants || []).filter(
    (v) => v?.metafields?.published_on_storefront !== false
  );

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
  const compare_price = selectedVariant ? (getAmount(selectedVariant.comparePrice) || getAmount(selectedVariant.compare_price)) : (getAmount(node.comparePrice) || getAmount(node.compare_price));

  let images = [];
  let media = [];
  if (node.media && node.media.edges) {
    media = node.media.edges.map(e => e.node);
    node.media.edges.forEach(({ node: m }) => {
      if (m.mediaContentType === "IMAGE" && m.image) {
        images.push({ url: m.image.url, altText: m.image.altText || "", alt: m.image.altText || "" });
      }
    });
  } else if (Array.isArray(node.images)) {
      images = node.images.map(img => typeof img === 'string' ? { url: img } : { url: img.url, altText: img.altText || img.alt || "", alt: img.alt || img.altText || "" });
  }
  
  if (Array.isArray(node.media) && !node.media.edges) {
    media = node.media;
  }

  const videoMedia = media.filter(m => 
    m.type === "VIDEO" || m.type === "EXTERNAL_VIDEO" || 
    m.mediaContentType === "VIDEO" || m.mediaContentType === "EXTERNAL_VIDEO"
  );
  const hasVideo = videoMedia.length > 0;
  const mediaType = hasVideo
    ? (videoMedia[0].type || videoMedia[0].mediaContentType || "VIDEO")
    : null;

  const inStock = productVariants.some(v => 
    v.inStock === true || v.inStock === "true" || v.inventory_quantity > 0 || v.inventoryQuantity > 0
  ) || (productVariants.length === 0 && (node.inStock === true || node.inStock === "true" || node.inventory_quantity > 0 || node.inventoryQuantity > 0));

  if (selectedVariant && selectedVariant.color) {
    const c = String(selectedVariant.color).toLowerCase();
    let colorKey = null;
    if (c.includes("yellow")) colorKey = "yellow";
    else if (c.includes("rose")) colorKey = "rose";
    else if (c.includes("white")) colorKey = "white";

    if (colorKey) {
      images.sort((a, b) => {
        const aMatch = (a.alt || a.altText || "").toLowerCase().includes(colorKey);
        const bMatch = (b.alt || b.altText || "").toLowerCase().includes(colorKey);
        if (aMatch && !bMatch) return -1;
        if (!aMatch && bMatch) return 1;
        return 0;
      });
    }
  }

  const featuredImage = selectedVariant?.image?.url || selectedVariant?.image || (images.length > 0 ? images[0].url : node.image) || "";

  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
  const createdAt = node.createdAt ? new Date(node.createdAt) : new Date();
  const isNew = createdAt > thirtyDaysAgo;

  const labelTag = node.tags?.find(tag => 
    ["best seller", "hot", "trending", "limited"].includes(tag.toLowerCase())
  );

  let instockList = [];
  if (productVariants.length > 0) {
      const stores = new Set();
      productVariants.forEach(v => {
        if (v.inventoryLevels && Array.isArray(v.inventoryLevels)) {
            v.inventoryLevels.forEach(inv => {
              if (inv.available > 0 && inv.locationName) {
                  const lower = inv.locationName.toLowerCase();
                  if (lower.includes("divinecarat") || lower.includes("malad") || lower.includes("goregaon")) stores.add("Malad");
                  else if (lower.includes("chembur") || lower.includes("cs1")) stores.add("Chembur");
                  else if (lower.includes("pune") || lower.includes("ps1")) stores.add("Pune");
                  else if (lower.includes("borivali") || lower.includes("bo1")) stores.add("Borivali");
                  else if (lower.includes("noida") || lower.includes("nos18")) stores.add("Noida");
                  else if (lower.includes("paschim vihar") || lower.includes("delhi")) stores.add("New Delhi");
                  else stores.add(inv.locationName);
              }
            });
        }
      });
      instockList = Array.from(stores);
  }

  return {
    id: node.id,
    shopifyId: node.shopifyId,
    sku: selectedVariant?.sku || "",
    variantId: selectedVariant?.id || "",
    title: node.title,
    handle: node.handle,
    images,
    hasVideo,
    mediaType,
    inStock,
    instockList,
    price: price || 0,
    compare_price,
    isNew,
    label: labelTag || (isNew ? "New" : null),
    image: featuredImage,
    productType: node.productType || node.type || "",
    selectedColor: selectedVariant?.color || null,
    colors: node.colors || [],
    tags: Array.isArray(node.tags) ? node.tags : (typeof node.tags === 'string' ? node.tags.split(',').map(t => t.trim()).filter(Boolean) : []),
    diamondDiscount: node.diamondDiscount,
    makingDiscount: node.makingDiscount,
    leadTime: node.productMetafields?.lead_time || null,
    productMetafields: {
      bestsellers: node.productMetafields?.bestsellers,
      lead_time: node.productMetafields?.lead_time || null,
    },
    metafields: {
      in_store_available: node.metafields?.in_store_available || node.productMetafields?.in_store_available,
      lead_time: node.productMetafields?.lead_time || null,
    },
    reviewStats: node.reviewStats || { count: 0, average: 0 },
    metalWeight: selectedVariant?.metafields?.metal_weight || productVariants[0]?.metafields?.metal_weight || "1.687",
    karat: (() => {
      const color = (selectedVariant?.color || productVariants[0]?.color || node.colors?.[0] || "").toUpperCase();
      if (color.includes("9K")) return "9K";
      if (color.includes("18K")) return "18K";
      if (color.includes("22K")) return "22K";
      if (color.includes("24K")) return "24K";
      return "14K";
    })(),
    matchingProductIds: node.matchingProductIds || [],
    complementaryProductIds: node.complementaryProductIds || []
  };
}
