import { PrismaClient } from '@prisma/client';
import fs from 'fs';

const prisma = new PrismaClient();

async function restore() {
  try {
    if (!fs.existsSync('synonyms_backup.json')) {
      console.log('No backup file found at synonyms_backup.json');
      return;
    }

    const data = JSON.parse(fs.readFileSync('synonyms_backup.json', 'utf8'));
    console.log(`Found ${data.length} synonyms in backup.`);

    let count = 0;
    for (const item of data) {
      if (item.term && item.synonyms) {
        // Build the structure to match the new schema
        const title = item.term;
        // The old synonyms was a string array. The UI expects a JSON array of strings or objects. We map to an array of objects to match standard react-select or similar UI if needed, but an array of strings is standard JSON. Let's map it as an array of strings if they were strings.
        const synonymsJson = Array.isArray(item.synonyms) ? item.synonyms : [item.synonyms];
        
        // We do not provide ID because the new ID is a UUID String.
        await prisma.searchSynonym.create({
          data: {
            title: title,
            synonyms: synonymsJson,
            createdAt: item.createdAt ? new Date(item.createdAt) : undefined,
            updatedAt: item.updatedAt ? new Date(item.updatedAt) : undefined,
          }
        });
        count++;
      }
    }
    
    console.log(`Successfully restored ${count} synonyms to the new database schema.`);
  } catch (err) {
    console.error('Failed to restore synonyms:', err);
  } finally {
    await prisma.$disconnect();
  }
}

restore();
