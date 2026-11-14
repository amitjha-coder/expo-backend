import { prisma } from "../utils/prisma.js";
import redis from "../utils/redisClient.js";
import fs from "fs";
import path from "path";

export default async function (fastify, opts) {
  fastify.get("/", async (request, reply) => {
    try {
      const cacheKey = "app_menu:data";
      if (redis) {
        try {
          const cached = await redis.get(cacheKey);
          if (cached) return reply.send(JSON.parse(cached));
        } catch (e) {}
      }

      const menuDoc = await prisma.setting.findUnique({ where: { key: "app_menu" } });
      
      let responseData = { banners: { horizontal: [], single: {} }, categories: [], services: [] };
      if (menuDoc && menuDoc.value) {
        responseData = menuDoc.value;
      }

      const sendData = { success: true, data: responseData };
      if (redis) {
        try {
          await redis.setex(cacheKey, 900, JSON.stringify(sendData));
        } catch (e) {}
      }

      return reply.send(sendData);
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, message: "Server error" });
    }
  });

  fastify.post("/", async (request, reply) => {
    try {
      const { data } = request.body;

      if (!data) {
        return reply.status(400).send({ success: false, message: "Missing menu data" });
      }

      await prisma.setting.upsert({
        where: { key: "app_menu" },
        update: { value: data },
        create: { key: "app_menu", value: data }
      });

      if (redis) {
        try { await redis.del("app_menu:data"); } catch (e) {}
      }

      return reply.send({ success: true, message: "App menu updated successfully" });
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, message: "Server error" });
    }
  });
  fastify.post("/sync-counts", async (request, reply) => {
    try {
      // dynamically import to avoid circular dependency
      const { updateAppMenuCounts } = await import("./webhooks.js");
      await updateAppMenuCounts();
      
      const menuDoc = await prisma.setting.findUnique({ where: { key: "app_menu" } });
      
      if (redis) {
        try { await redis.del("app_menu:data"); } catch (e) {}
      }

      return reply.send({ success: true, message: "Sync complete", data: menuDoc?.value });
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, message: "Server error during sync" });
    }
  });
}
