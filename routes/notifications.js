import { prisma } from "../utils/prisma.js";
import fetch from "node-fetch";
import fs from "fs";
import path from "path";

export default async function notificationsRoute(fastify, options) {
  // 1. Register the token from the mobile app
  fastify.post("/register", async (request, reply) => {
    const { token, userId } = request.body;

    if (!token) {
      return reply.status(400).send({ error: "Token is required" });
    }

    try {
      await prisma.pushToken.upsert({
        where: { token },
        update: { userId: userId ? String(userId) : null },
        create: { token, userId: userId ? String(userId) : null }
      });

      return reply.send({ success: true, message: "Token registered" });
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Database error" });
    }
  });

  // 2. Send push notification to all users
  fastify.post("/send-all", async (request, reply) => {
    const { title, body, url, expiryTime, type, forceUpdate, data: extraData } = request.body;

    if (!title || !body) {
      return reply.status(400).send({ error: "Title and body are required" });
    }

    try {
      await prisma.notification.create({
        data: {
          title,
          body,
          url: url || null,
          expiryTime: expiryTime ? new Date(expiryTime) : null
        }
      });

      const allTokensDocs = await prisma.pushToken.findMany();
      const pushTokens = allTokensDocs.map(doc => doc.token);

      if (pushTokens.length === 0) {
        return reply.send({ success: true, message: "Notification saved to history. No push tokens found to send." });
      }

      // Expo accepts up to 100 messages at a time
      const payloadData = {
        ...(extraData && typeof extraData === "object" ? extraData : {}),
        url: url || extraData?.url || null,
        ...(type ? { type } : {}),
        ...(forceUpdate !== undefined ? { forceUpdate: Boolean(forceUpdate) } : {}),
      };

      const messages = pushTokens.map(token => ({
        to: token,
        sound: 'default',
        title: title,
        body: body,
        channelId: 'default',
        priority: 'high',
        data: payloadData,
      }));

      const chunks = [];
      for (let i = 0; i < messages.length; i += 100) {
        chunks.push(messages.slice(i, i + 100));
      }

      const results = [];
      for (let chunk of chunks) {
        let response = await fetch('https://exp.host/--/api/v2/push/send', {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Accept-encoding': 'gzip, deflate',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(chunk),
        });
        let data = await response.json();

        // Handle PUSH_TOO_MANY_EXPERIENCE_IDS (e.g. mix of @devamitjha/lucira and @lucirajewelry/lucira)
        if (data?.errors && data.errors.some(e => e.code === 'PUSH_TOO_MANY_EXPERIENCE_IDS')) {
          const errItem = data.errors.find(e => e.code === 'PUSH_TOO_MANY_EXPERIENCE_IDS');
          const details = errItem?.details || {};

          // Purge any tokens that do NOT belong to @lucirajewelry/lucira
          const obsoleteTokens = [];
          for (const [expId, tokens] of Object.entries(details)) {
            if (expId !== '@lucirajewelry/lucira') {
              obsoleteTokens.push(...tokens);
            }
          }

          if (obsoleteTokens.length > 0) {
            try {
              await prisma.pushToken.deleteMany({
                where: { token: { in: obsoleteTokens } }
              });
              console.log(`Deleted ${obsoleteTokens.length} obsolete conflicting tokens from database`);
            } catch (delErr) {
              console.error("Failed to delete obsolete tokens:", delErr);
            }
          }

          // Resend only the valid @lucirajewelry/lucira tokens
          const validTokens = details['@lucirajewelry/lucira'] || [];
          if (validTokens.length > 0) {
            const validMessages = chunk.filter(m => validTokens.includes(m.to));
            response = await fetch('https://exp.host/--/api/v2/push/send', {
              method: 'POST',
              headers: {
                Accept: 'application/json',
                'Accept-encoding': 'gzip, deflate',
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(validMessages),
            });
            data = await response.json();
          }
        }

        results.push(data);
        
        // DEBUG LOGGING FOR EXPO RESPONSE
        try {
          fs.writeFileSync(path.join(process.cwd(), 'push_debug_log.json'), JSON.stringify(data, null, 2));
          console.log("Wrote push debug log to push_debug_log.json");
        } catch(err) {
          console.error("Failed to write debug log", err);
        }
      }

      return reply.send({ success: true, message: `Sent notifications to ${pushTokens.length} devices`, results });
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to send notifications" });
    }
  });

  // 3. Get Notification History
  fastify.get("/history", async (request, reply) => {
    try {
      const limit = parseInt(request.query.limit) || 50;
      const offset = parseInt(request.query.offset) || 0;
      const notifications = await prisma.notification.findMany({
        orderBy: { createdAt: 'desc' },
        skip: offset,
        take: limit
      });
        
      return reply.send({ success: true, notifications });
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: "Failed to fetch notifications history" });
    }
  });
}
