import { prisma } from "../utils/prisma.js";

function buildIdentityQuery(userId, sessionId) {
  const identities = [];
  const normalizedUserId = String(userId ?? "").trim();

  if (normalizedUserId && normalizedUserId !== "null" && normalizedUserId !== "undefined") {
    identities.push({ userId: normalizedUserId });
  }
  if (sessionId) identities.push({ sessionId });

  if (!identities.length) return null;
  return identities.length === 1 ? identities[0] : { OR: identities };
}

function withProduct(identityQuery, productId) {
  return { AND: [identityQuery, { productId }] };
}

export default async function wishlistRoute(fastify) {
  fastify.post("/add", async (request, reply) => {
    try {
      const { userId, sessionId, productId, variantId, metadata } = request.body;
      const identityQuery = buildIdentityQuery(userId, sessionId);
      if (!identityQuery) return reply.status(400).send({ error: "userId or sessionId is required" });

      const query = withProduct(identityQuery, productId);

      // Prisma upsert for multiple conditions uses findFirst -> create/update
      const existing = await prisma.wishlist.findFirst({ where: query });
      if (existing) {
        await prisma.wishlist.update({
          where: { id: existing.id },
          data: { variantId: variantId || null, metadata: metadata || existing.metadata, updatedAt: new Date() }
        });
      } else {
        await prisma.wishlist.create({
          data: {
            productId,
            variantId: variantId || null,
            userId: userId ? String(userId) : null,
            sessionId: sessionId || null,
            metadata: metadata || {},
          }
        });
      }

      return reply.send({ added: true, action: "added" });
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to add to wishlist" });
    }
  });

  fastify.post("/toggle", async (request, reply) => {
    try {
      const { userId, sessionId, productId, variantId, metadata } = request.body;
      const identityQuery = buildIdentityQuery(userId, sessionId);
      if (!identityQuery) return reply.status(400).send({ error: "userId or sessionId is required" });
      const query = withProduct(identityQuery, productId);

      const existing = await prisma.wishlist.findFirst({ where: query });

      if (existing) {
        await prisma.wishlist.delete({ where: { id: existing.id } });
        return reply.send({ added: false, action: "removed" });
      } else {
        await prisma.wishlist.create({
          data: {
            productId,
            variantId: variantId || null,
            userId: userId ? String(userId) : null,
            sessionId: sessionId || null,
            metadata: metadata || {}
          }
        });
        return reply.send({ added: true, action: "added" });
      }
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to toggle wishlist" });
    }
  });

  fastify.get("/", async (request, reply) => {
    try {
      const { userId, sessionId } = request.query;
      const query = buildIdentityQuery(userId, sessionId);
      if (!query) return reply.status(400).send({ error: "userId or sessionId is required" });

      const items = await prisma.wishlist.findMany({ where: query, orderBy: { createdAt: 'desc' } });
      
      const productIds = items.map(i => i.productId);
      const products = await prisma.product.findMany({ where: { shopifyId: { in: productIds } } });

      const populatedItems = items.map(item => {
        const storedProduct = products.find(p => String(p.shopifyId) === String(item.productId));
        const product = storedProduct || {
          id: item.productId,
          shopifyId: item.productId,
          handle: item.metadata?.handle,
          title: item.metadata?.title,
          image: item.metadata?.image,
          featuredImage: item.metadata?.image ? { url: item.metadata.image } : undefined,
          price: item.metadata?.price,
          compareAtPrice: item.metadata?.compareAtPrice,
          sku: item.metadata?.sku,
          inStock: item.metadata?.inStock,
          selectedColor: item.metadata?.color,
          selectedSize: item.metadata?.size
        };
        return { ...item, product };
      });

      return reply.send(populatedItems);
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch wishlist" });
    }
  });

  fastify.post("/merge", async (request, reply) => {
    try {
      const { userId, sessionId } = request.body;
      if (!userId || !sessionId) return reply.send({ merged: false });

      await prisma.wishlist.updateMany({
        where: { sessionId, userId: null },
        data: { userId: String(userId) }
      });

      return reply.send({ merged: true });
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to merge wishlist" });
    }
  });

  fastify.get("/check", async (request, reply) => {
    try {
      const { userId, sessionId, productId } = request.query;
      const identityQuery = buildIdentityQuery(userId, sessionId);
      if (!identityQuery) return reply.status(400).send({ error: "userId or sessionId is required" });
      const query = withProduct(identityQuery, productId);

      const existing = await prisma.wishlist.findFirst({ where: query });
      return reply.send({ inWishlist: !!existing });
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to check wishlist" });
    }
  });
}
