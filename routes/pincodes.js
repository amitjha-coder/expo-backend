import { prisma } from "../utils/prisma.js";

export default async function (fastify, opts) {
  fastify.get("/", async (request, reply) => {
    try {
      const { q } = request.query;
      const where = {};

      if (q) {
        where.code = { contains: q, mode: "insensitive" };
      }

      const pincodes = await prisma.pincode.findMany({ where });
      reply.send({ success: true, pincodes });
    } catch (err) {
      fastify.log.error(err);
      reply.code(500).send({ success: false, error: "Failed to fetch pincodes" });
    }
  });

  fastify.get("/check", async (request, reply) => {
    try {
      const rawPincode = String(request.query.pincode || request.query.q || "").trim();
      if (!rawPincode) {
        return reply.code(400).send({ success: false, error: "Pincode is required" });
      }

      const pincodeDoc = await prisma.pincode.findUnique({
        where: { code: rawPincode },
      });

      const deliverable = Boolean(pincodeDoc && pincodeDoc.isServiceable);

      return reply.send({
        success: true,
        pincode: rawPincode,
        deliverable,
        data: pincodeDoc || null,
      });
    } catch (err) {
      fastify.log.error(err);
      reply.code(500).send({ success: false, error: "Failed to check pincode" });
    }
  });
}
