import { GoogleAuth } from 'google-auth-library';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getCredentialsPath() {
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS && fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
    return process.env.GOOGLE_APPLICATION_CREDENTIALS;
  }
  const defaultPath = path.join(__dirname, 'utils', 'lucirajewelry-prod-fdd41fb550db.json');
  if (fs.existsSync(defaultPath)) return defaultPath;
  return null;
}

async function listTables() {
  try {
    const keyFile = getCredentialsPath();
    const auth = new GoogleAuth({
      keyFile: keyFile || undefined,
      scopes: [
        'https://www.googleapis.com/auth/cloud-platform',
        'https://www.googleapis.com/auth/bigquery'
      ],
    });
    
    const client = await auth.getClient();
    const projectId = 'lucirajewelry-prod';
    
    console.log("Fetching datasets for project:", projectId);
    
    // 1. Get Datasets
    const datasetsUrl = `https://bigquery.googleapis.com/bigquery/v2/projects/${projectId}/datasets`;
    const datasetsRes = await client.request({ url: datasetsUrl });
    const datasets = datasetsRes.data.datasets || [];
    
    console.log("=== DATASETS AND TABLES ===");
    for (const d of datasets) {
      const datasetId = d.datasetReference.datasetId;
      console.log(`\nDataset: ${datasetId}`);
      
      // 2. Get Tables
      try {
        const tablesUrl = `https://bigquery.googleapis.com/bigquery/v2/projects/${projectId}/datasets/${datasetId}/tables`;
        const tablesRes = await client.request({ url: tablesUrl });
        const tables = tablesRes.data.tables || [];
        
        if (tables.length === 0) {
          console.log(" (No tables found)");
        } else {
          for (const t of tables) {
            console.log(` - ${t.tableReference.tableId}`);
          }
        }
      } catch (err) {
        console.log(` Error fetching tables for ${datasetId}: ${err.message}`);
      }
    }
  } catch (error) {
    console.error("Error:", error.message);
  }
}

listTables();
