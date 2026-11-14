import fetch from 'node-fetch';

export const proxyRequest = async (fastify, request, reply) => {
  try {
    const baseUrl = process.env.LUCIRA_API_URL || 'http://localhost:8081';
    
    // request.url contains the path and query string (e.g. /api/collection?foo=bar)
    const targetUrl = `${baseUrl}${request.url}`;

    const headers = { ...request.headers };
    // Remove host header to avoid conflicts
    delete headers.host;

    const options = {
      method: request.method,
      headers: headers,
    };

    if (request.method !== 'GET' && request.method !== 'HEAD' && request.body) {
      options.body = JSON.stringify(request.body);
      options.headers['Content-Type'] = 'application/json';
    }

    const response = await fetch(targetUrl, options);
    
    // Forward the status code
    reply.status(response.status);

    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      const data = await response.json();
      return reply.send(data);
    } else {
      const text = await response.text();
      return reply.send(text);
    }
  } catch (err) {
    fastify.log.error(`Proxy error for ${request.url}:`, err);
    return reply.status(500).send({ error: "Server proxy error" });
  }
};
