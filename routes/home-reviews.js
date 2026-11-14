import { prisma } from "../utils/prisma.js";
import { Prisma } from "@prisma/client";

export default async function homeReviewsRoute(fastify) {
  fastify.get("/", async (request, reply) => {
    try {
      let reviewsFromDb = await prisma.review.findMany({
        where: {
          OR: [
            { productHandle: { not: "" } },
            { productId: { not: "" } },
            { referenceProductId: { not: null } }
          ],
          uploads: { not: Prisma.JsonNull }
        },
        orderBy: { createdAt: 'desc' },
        take: 150
      });

      // Filter in memory to ensure we only get reviews with actual uploads
      reviewsFromDb = reviewsFromDb.filter(r => {
        try {
          const uploads = typeof r.uploads === 'string' ? JSON.parse(r.uploads) : r.uploads;
          return Array.isArray(uploads) && uploads.length > 0;
        } catch(e) {
          return false;
        }
      });

      if (reviewsFromDb.length === 0) {
        const anyReviews = await prisma.review.findMany({
          orderBy: { createdAt: 'desc' },
          take: 50
        });

        if (anyReviews.length === 0) {
          return reply.send([]);
        }
        reviewsFromDb = anyReviews;
      }

      const mappedReviews = reviewsFromDb.map((review) => {
        let personImage = null;
        if (review.images && review.images.length > 0) personImage = review.images[0];
        else if (review.uploads && Array.isArray(review.uploads) && review.uploads.length > 0) {
          const u = review.uploads[0];
          personImage = typeof u === "string" ? u : (u.link || u.url);
        }

        return {
          id: review.id,
          personName: review.name || "Verified Buyer",
          verified: true,
          personImage: personImage,
          images: review.images || [],
          uploads: review.uploads || [],
          review: review.text || review.description || "",
          productTitle: review.productTitle || review.title || review.referenceProductName || "",
          productImage: review.productImage || "/images/product/1.jpg",
          productHandle: review.productHandle || "",
          rating: review.rating || 5,
          date: review.postedAt || review.createdAt,
          title: review.title || review.referenceProductName || ""
        };
      });

      const shuffled = mappedReviews.sort(() => 0.5 - Math.random()).slice(0, 10);

      return reply.send(shuffled);
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch reviews" });
    }
  });
}
