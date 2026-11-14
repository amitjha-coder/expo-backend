import { proxyRequest } from "../utils/proxy.js";

export default async function proxyRoute(fastify) {
  fastify.all("/", async (request, reply) => {
    return proxyRequest(fastify, request, reply);
  });
  fastify.all("/*", async (request, reply) => {
    return proxyRequest(fastify, request, reply);
  });
}
