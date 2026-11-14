import { prisma } from "../utils/prisma.js";

export default async function collectionFiltersRoute(fastify) {
  fastify.get("/", async (request, reply) => {
    try {
      const { handle } = request.query;
      const where = { isVisible: true };
      
      if (handle) {
        where.collectionHandles = { has: handle };
      }

      const products = await prisma.product.findMany({
        where,
        select: { type: true, colors: true, price: true }
      });

      if (products.length === 0) {
         return reply.send({ filters: { price: [0, 10000], type: [], metal: [] } });
      }

      const types = new Set();
      const metals = new Set();
      let minPrice = Infinity;
      let maxPrice = -Infinity;

      for (const p of products) {
        if (p.type) types.add(p.type);
        if (p.price != null) {
          if (p.price < minPrice) minPrice = p.price;
          if (p.price > maxPrice) maxPrice = p.price;
        }
        if (Array.isArray(p.colors)) {
          p.colors.forEach(c => c && metals.add(c));
        }
      }

      if (minPrice === Infinity) minPrice = 0;
      if (maxPrice === -Infinity) maxPrice = 10000;

      return reply.send({
        filters: {
          price: [minPrice, maxPrice],
          type: Array.from(types),
          metal: Array.from(metals)
        }
      });
    } catch (error) {
       fastify.log.error(error);
       return reply.status(500).send({ error: "Failed to fetch filters" });
    }
  });
}
