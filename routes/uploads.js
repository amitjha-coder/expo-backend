import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default async function uploadsRoute(fastify) {
  fastify.get('/*', async (request, reply) => {
    try {
      const filePath = request.params['*']; // e.g., "17192301923-image.jpg"
      const uploadsDir = path.resolve(__dirname, '../../../lucira-headless/public/uploads');
      const fullPath = path.join(uploadsDir, filePath);

      // Security check to prevent path traversal
      if (!fullPath.startsWith(uploadsDir)) {
        return reply.code(403).send({ error: "Forbidden" });
      }

      if (!fs.existsSync(fullPath)) {
        return reply.code(404).send({ error: "File not found" });
      }

      const stream = fs.createReadStream(fullPath);
      let ext = path.extname(fullPath).toLowerCase();
      let contentType = 'application/octet-stream';
      if (ext === '.png') contentType = 'image/png';
      else if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg';
      else if (ext === '.gif') contentType = 'image/gif';
      else if (ext === '.webp') contentType = 'image/webp';
      else if (ext === '.svg') contentType = 'image/svg+xml';

      reply.header('Content-Type', contentType);
      return reply.send(stream);
    } catch (e) {
      return reply.code(500).send({ error: "Internal server error" });
    }
  });
}
