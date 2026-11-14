import { PrismaClient } from '@prisma/client';
import fs from 'fs';

const prisma = new PrismaClient();

async function backup() {
  try {
    const synonyms = await prisma.searchSynonym.findMany();
    fs.writeFileSync('synonyms_backup.json', JSON.stringify(synonyms, null, 2));
    console.log(`Successfully backed up ${synonyms.length} synonyms to synonyms_backup.json`);
  } catch (err) {
    console.error('Failed to backup synonyms:', err);
  } finally {
    await prisma.$disconnect();
  }
}

backup();
