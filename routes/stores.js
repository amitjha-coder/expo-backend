import { prisma } from "../utils/prisma.js";

export default async function (fastify, opts) {
  fastify.get("/", async (request, reply) => {
    try {
      const stores = await prisma.store.findMany({ where: { isActive: true } });
      reply.send({ success: true, stores });
    } catch (err) {
      fastify.log.error(err);
      reply.code(500).send({ success: false, error: err.message });
    }
  });
}
