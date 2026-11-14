import { prisma } from "../utils/prisma.js";
import fetch from "node-fetch";

// Nector API fetch removed. We fetch directly from Database as requested by the user.

export default async function reviewsRoute(fastify) {
  fastify.get("/image-proxy", async (request, reply) => {
    try {
      const { url } = request.query;
      if (!url) return reply.status(400).send({ error: "Missing URL" });

      const res = await fetch(url);
      if (!res.ok) {
        return reply.status(res.status).send({ error: "Failed to fetch image" });
      }

      const arrayBuffer = await res.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      reply.header('Content-Type', res.headers.get('content-type') || 'image/jpeg');
      reply.header('Content-Disposition', 'inline');
      reply.header('Cache-Control', 'public, max-age=31536000, immutable');
      
      return reply.send(buffer);
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to proxy image" });
    }
  });

  fastify.get("/", async (request, reply) => {
    try {
      const { productId, page: queryPage, limit: queryLimit, rating, sort } = request.query;

      // Case 1: Product Specific Reviews (from our DB)
      if (productId) {
        const id = productId.includes("gid://") ? productId : `gid://shopify/Product/${productId}`;
        
        // Find product to get its handle
        const product = await prisma.product.findUnique({ where: { shopifyId: id } });
        const productHandle = product ? product.handle : "";

        const query = productHandle ? { productHandle } : { productId: id };

        const reviewsFromDb = await prisma.review.findMany({
          where: query,
          orderBy: { createdAt: 'desc' } // using createdAt as date
        });

        const statsResult = await prisma.review.groupBy({
          by: ['rating'],
          where: query,
          _count: { rating: true }
        });

        let totalRatings = 0;
        let weightedSum = 0;
        const statsMap = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
        
        statsResult.forEach(s => {
          if (s.rating) {
            statsMap[s.rating] = s._count.rating;
            totalRatings += s._count.rating;
            weightedSum += s.rating * s._count.rating;
          }
        });

        const averageRating = totalRatings > 0 ? Number((weightedSum / totalRatings).toFixed(1)) : 0;

        const items = reviewsFromDb.map((r) => ({
          id: r.id,
          name: r.name || "Verified Buyer",
          rating: r.rating || 5,
          text: r.description || "",
          date: r.postedAt || r.createdAt,
          images: Array.isArray(r.uploads) ? r.uploads : [],
          videos: [],
          image_count: Array.isArray(r.uploads) ? r.uploads.length : 0,
          video_count: 0,
          title: r.productTitle || "",
          uploads: r.uploads || []
        }));

        const reviews = {
          count: totalRatings,
          average: averageRating,
          stats: Object.keys(statsMap).map(k => ({ rating: Number(k), count: statsMap[k] })),
          items: items,
          list: items,
          isProductView: true,
          usedFallback: true
        };
        
        return reply.send(reviews);
      }

      // Case 2: All Reviews (Paginated from our DB)
      const page = parseInt(queryPage || "1");
      const limit = parseInt(queryLimit || "20");
      const skip = (page - 1) * limit;

      const query = { productHandle: { not: "" } };
      if (rating && rating !== "all" && rating !== "ALL RATINGS") {
        query.rating = parseInt(rating);
      }

      let orderBy = [{ createdAt: 'desc' }];
      if (sort === "oldest" || sort === "OLDEST FIRST") orderBy = [{ createdAt: 'asc' }];
      if (sort === "highest" || sort === "HIGHEST RATING") orderBy = [{ rating: 'desc' }, { createdAt: 'desc' }];
      if (sort === "lowest" || sort === "LOWEST RATING") orderBy = [{ rating: 'asc' }, { createdAt: 'desc' }];
      if (sort === "images" || sort === "WITH IMAGES") orderBy = [{ createdAt: 'desc' }];
      if (sort === "videos" || sort === "WITH VIDEOS") orderBy = [{ createdAt: 'desc' }];

      const total = await prisma.review.count({ where: query });
      const reviewsFromDb = await prisma.review.findMany({
        where: query,
        orderBy,
        skip,
        take: limit
      });

      const statsResult = await prisma.review.groupBy({
        by: ['rating'],
        where: { productHandle: { not: "" } },
        _count: { rating: true }
      });

      const stats = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
      let totalRatings = 0;
      let weightedSum = 0;
      statsResult.forEach(s => {
        if (s.rating) {
          stats[s.rating] = s._count.rating;
          totalRatings += s._count.rating;
          weightedSum += s.rating * s._count.rating;
        }
      });

      const averageRating = totalRatings > 0 ? (weightedSum / totalRatings).toFixed(1) : 0;

      const mappedReviews = reviewsFromDb.map((review) => {
        const imgs = Array.isArray(review.uploads) ? review.uploads : [];
        return {
          id: review.id,
          personName: review.name || "Verified Buyer",
          verified: true,
          personImage: imgs.length > 0 ? imgs[0] : null,
          images: imgs,
          review: review.description || "",
          productTitle: review.productTitle || "",
          productImage: review.productImage || "/images/product/1.jpg",
          productHandle: review.productHandle || "",
          rating: review.rating || 5,
          date: review.postedAt || review.createdAt,
          title: review.productTitle || ""
        };
      });

      const galleryItemsRaw = await prisma.review.findMany({
        where: { productHandle: { not: "" }, uploads: { not: null } },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { uploads: true, id: true }
      });

      const allGalleryImages = [];
      galleryItemsRaw.forEach(g => {
        if (allGalleryImages.length >= 20) return;
        const up = Array.isArray(g.uploads) ? g.uploads : [];
        if (up.length > 0) {
           up.forEach(img => {
              if (allGalleryImages.length < 20) {
                 allGalleryImages.push({ url: img, reviewId: g.id });
              }
           });
        }
      });

      return reply.send({
        reviews: mappedReviews,
        total,
        page,
        totalPages: Math.ceil(total / limit),
        stats: {
          average: averageRating,
          total: totalRatings,
          breakdown: stats,
          // Aliases for the frontend to prevent undefined crashes
          averageRating: averageRating,
          totalReviews: totalRatings,
          distribution: stats
        },
        gallery: allGalleryImages
      });

    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch reviews" });
    }
  });

  fastify.post("/", async (request, reply) => {
    try {
      const apiKey = process.env.NECTOR_API_KEY || "1b00001c-26f4-4b62-a601-4f874e63f108";
      const workspaceId = process.env.NECTOR_WORKSPACE_ID || "1b00001c-26f4-4b62-a601-4f874e63f108";
      if (!apiKey || !workspaceId) return reply.status(500).send({ error: "Configuration error" });

      const action = request.query.action;

      // Case 1: Image Upload (Multipart)
      if (action === "upload" && request.isMultipart()) {
        const formData = new FormData();
        
        for await (const part of request.parts()) {
          if (part.file) {
            const buffer = await part.toBuffer();
            const blob = new Blob([buffer], { type: part.mimetype });
            formData.append(part.fieldname, blob, part.filename);
          } else {
            formData.append(part.fieldname, part.value);
          }
        }

        const nectorRes = await fetch(`https://api.nector.io/v1/merchant/uploads`, {
          method: "POST",
          headers: { "x-apikey": apiKey, "x-workspaceid": workspaceId },
          body: formData,
        });

        const json = await nectorRes.json();
        return reply.status(nectorRes.status).send(json);
      }

      // Case 2: Review Submission (JSON)
      const body = request.body;
      const nectorRes = await fetch(`https://api.nector.io/v1/merchant/reviews`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-apikey": apiKey,
          "x-workspaceid": workspaceId,
        },
        body: JSON.stringify(body),
      });

      const text = await nectorRes.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch (e) {
        return reply.status(nectorRes.status).send({ error: "Invalid response from Nector", details: text });
      }

      return reply.status(nectorRes.status).send(json);

    } catch (error) {
      fastify.log.error(error);
      return reply.status(502).send({ error: "Network Error", message: "The server could not reach Nector." });
    }
  });
}
