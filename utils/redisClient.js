import Redis from "ioredis";

let redis;
let redisEnabled = true;

try {
  redis = new Redis({
    host: "127.0.0.1",
    port: 6379,

    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });

  // 🔥 THIS LINE SILENCES THE ERROR
  redis.on("error", () => {});

  await redis.connect();
  console.log("✅ Redis connected");
} catch {
  redisEnabled = false;
  console.warn("⚠️ Redis not available, falling back to memory cache");
}

/* ================= MEMORY FALLBACK ================= */
if (!redisEnabled) {
  const memoryCache = new Map();

  redis = {
    async get(key) {
      return memoryCache.get(key) ?? null;
    },
    async setex(key, ttl, value) {
      memoryCache.set(key, value);
      setTimeout(() => memoryCache.delete(key), ttl * 1000);
    },
    async del(key) {
      memoryCache.delete(key);
    },
  };
}

export default redis;
