/**
 * Reads a password or key from the environment. These must never be written in the
 * code, so a missing one gives an error that names it. Several names can be given:
 * the first one that is set wins.
 */
export function requireEnv(...names) {
  for (const name of names) {
    const value = String(process.env[name] || '').trim();
    if (value) return value;
  }
  throw new Error(`${names.join(' or ')} is not set in the app-backend env file.`);
}

/**
 * The Meilisearch key. The clients are made while the server starts, so a missing key
 * is logged and only search fails, not the whole backend.
 */
export function meiliKey() {
  try {
    return requireEnv('MEILI_MASTER_KEY', 'MEILISEARCH_MASTER_KEY', 'MEILI_KEY');
  } catch (err) {
    console.error('[meilisearch]', err.message);
    return undefined;
  }
}
