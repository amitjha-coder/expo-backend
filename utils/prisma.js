import { PrismaClient } from '@prisma/client';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

let dbUrl = process.env.DATABASE_URL;

try {
  // Read .env explicitly to bypass PM2 cached env vars
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    const envConfig = dotenv.parse(fs.readFileSync(envPath));
    if (envConfig.DATABASE_URL) {
      dbUrl = envConfig.DATABASE_URL;
    }
  }
} catch (e) {
  console.error("Error reading .env in prisma.js", e);
}

const prisma = new PrismaClient({
  datasources: {
    db: {
      url: dbUrl,
    },
  },
});

export { prisma };
