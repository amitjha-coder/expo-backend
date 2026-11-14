const reviewCache = new Map();
let rateLimitedUntil = 0;

/**
 * Main function to fetch Nector reviews using Direct API (No Proxy)
 */
export const fetchNectorReviews = async (productId, options = {}) => {
  if (!productId) return { count: 0, average: 0, list: [], items: [], stats: [], isProductView: false, usedFallback: false };

  // Convert shopify ID to simple ID
  const id = productId.split("/").pop();

  if (reviewCache.has(id)) {
    return reviewCache.get(id);
  }

  // If currently in a Nector 429 rate limit backoff period, return empty fallback without hammering the API
  if (Date.now() < rateLimitedUntil) {
    return { count: 0, average: 0, list: [], items: [], stats: [], isProductView: !!id, usedFallback: true };
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000); // 10s timeout

    const res = await fetch(
      `https://cachefront.nector.io/api/v2/merchant/reviews?page=1&limit=10&sort=image_count&sort_op=DESC&reference_product_id=${id}&reference_product_source=shopify`,
      {
        headers: {
          "x-apikey": process.env.NECTOR_API_KEY,
          "x-workspaceid": process.env.NECTOR_WORKSPACE_ID,
          "x-source": "web",
        },
        signal: controller.signal,
      }
    );
    clearTimeout(timeoutId);

    const json = await res.json();
    if (!res.ok) {
      if (res.status === 429) {
        // Nector rate limit: maximum 600 attempts in 60s. Back off for 60 seconds
        rateLimitedUntil = Date.now() + 60000;
        console.warn(`[Nector API] 429 Rate limit reached (max 600 req/60s). Pausing requests for 60s.`);
      } else {
        console.error(`Nector API Error for ${id}:`, res.status, json);
      }
      const emptyResult = { count: 0, average: 0, list: [], items: [], stats: [] };
      reviewCache.set(id, emptyResult);
      setTimeout(() => reviewCache.delete(id), 60 * 1000);
      return emptyResult;
    }

    const data = json?.data || {};
    const stats = data.stats || [];
    const count = data.count || 0;
    const items = data.items || [];

    let total = 0;
    let ratingCount = 0;

    stats.forEach(s => {
      total += Number(s.rating) * Number(s.count);
      ratingCount += Number(s.count);
    });

    const reviews = {
      count,
      average: ratingCount ? Number((total / ratingCount).toFixed(1)) : 0,
      stats: stats.map(s => ({ rating: Number(s.rating), count: Number(s.count) })),
      items: items.map(r => ({
        id: r.id || r._id,
        name: r.name || "Verified Buyer",
        rating: r.rating,
        text: r.text || r.description || "",
        date: r.posted_at || r.created_at || r.date,
        images: r.uploads?.filter(u => u.type === "image" && u.link).map(u => u.link) || [],
        videos: r.uploads?.filter(u => u.type === "video" && u.link).map(u => u.link) || [],
        image_count: r.image_count || 0,
        video_count: r.video_count || 0,
        title: r.title || r.reference_product_name || "",
        uploads: r.uploads
      })),
      isProductView: !!id,
      usedFallback: false
    };

    reviews.list = reviews.items;
    reviewCache.set(id, reviews);
    setTimeout(() => reviewCache.delete(id), 5 * 60 * 1000);

    return reviews;
  } catch (e) {
    console.error(`Error fetching Nector reviews for ${id}:`, e.message);
    return { count: 0, average: 0, list: [], items: [], stats: [], isProductView: !!id, usedFallback: false };
  }
};

export const loadNectorReviews = fetchNectorReviews;

/**
 * Submission logic - Direct API implementation
 */
export async function submitReview(payload) {
  try {
    const res = await fetch(`https://api.nector.io/v1/merchant/reviews`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-apikey": process.env.NECTOR_API_KEY,
        "x-workspaceid": process.env.NECTOR_WORKSPACE_ID,
      },
      body: JSON.stringify(payload),
    });
    
    const json = await res.json();
    if (!res.ok) throw new Error(json.message || `HTTP ${res.status}`);
    return json;
  } catch (error) {
    console.error("Nector Submit Review Error:", error);
    throw error;
  }
}

/**
 * Upload single image - Direct API implementation
 */
export async function uploadSingleImage(file, reviewId) {
  try {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('parent_type', 'reviews');
    formData.append('parent_id', reviewId);

    const res = await fetch(`https://api.nector.io/v1/merchant/uploads`, {
      method: 'POST',
      headers: {
        "x-apikey": process.env.NECTOR_API_KEY,
        "x-workspaceid": process.env.NECTOR_WORKSPACE_ID,
      },
      body: formData,
    });

    const json = await res.json();
    if (!res.ok) throw new Error(json.message || `Upload HTTP ${res.status}`);
    return json;
  } catch (error) {
    console.error("Nector Upload Error:", error);
    throw error;
  }
}

export function extractReviewId(result) {
  return (
    result?.data?.review?._id ||
    result?.data?.item?._id   ||
    result?.data?._id         ||
    result?.data?.id          ||
    result?.review?._id       ||
    result?._id               ||
    null
  );
}
