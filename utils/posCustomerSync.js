import { prisma } from './prisma.js';

// In-memory state tracking for POS sync
export const posSyncState = {
  isSyncing: false,
  syncedCount: 0,
  updatedCount: 0,
  createdCount: 0,
  totalEstimated: 0,
  progress: 0,
  step: 'Idle',
  lastSyncedAt: null,
  startedAt: null,
  error: null,
};

let cachedOrnToken = null;
let ornTokenExpiresAt = 0;

/**
 * Fetch OAuth token from Ornaverse POS auth endpoint (cached for 45 mins)
 */
export async function getOrnaverseToken() {
  if (cachedOrnToken && Date.now() < ornTokenExpiresAt) {
    return cachedOrnToken;
  }

  const tokenUrl = process.env.ORN_TOKEN_URL || "https://lucira.live.ornaverse.in/connect/token";
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: process.env.ORN_CLIENT_ID,
    scope: 'profile email',
    client_secret: process.env.ORN_SECRET,
    username: process.env.ORN_USERNAME,
    password: process.env.ORN_PASSWORD,
  });

  const tokenRes = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text();
    throw new Error(`Failed to get Ornaverse token (status ${tokenRes.status}): ${errText}`);
  }

  const tokenData = await tokenRes.json();
  cachedOrnToken = tokenData.access_token;
  ornTokenExpiresAt = Date.now() + 45 * 60 * 1000;
  return cachedOrnToken;
}

/**
 * Normalize phone number to last 10 digits for matching
 */
function extract10DigitPhone(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length >= 10) {
    return digits.slice(-10);
  }
  return null;
}

/**
 * Detect placeholder names (e.g., "User Customer", "Unlock Coupon User", or containing user/coupon/unlock)
 */
export function isPlaceholderCustomerName(name) {
  if (!name || typeof name !== 'string') return false;
  const n = name.trim().toLowerCase();
  return (
    n.includes('user') ||
    n.includes('coupon') ||
    n.includes('unlock') ||
    n === 'customer'
  );
}

/**
 * Synchronize POS Customer List into PostgreSQL (shopify_customers)
 * Merges missing fields and sets POS party_name as display name
 */
export async function runPosCustomerSync() {
  if (posSyncState.isSyncing) {
    console.log('[PosSync] POS customer sync already in progress.');
    return;
  }

  Object.assign(posSyncState, {
    isSyncing: true,
    syncedCount: 0,
    updatedCount: 0,
    createdCount: 0,
    totalEstimated: 0,
    progress: 5,
    step: 'Authenticating with Ornaverse POS...',
    lastSyncedAt: posSyncState.lastSyncedAt,
    startedAt: new Date().toISOString(),
    error: null,
  });

  try {
    const token = await getOrnaverseToken();
    posSyncState.step = 'Fetching POS customer records...';
    posSyncState.progress = 10;

    const listUrl = "https://lucira.live.ornaverse.in/Services/POS/Customer/List";
    const take = 100;
    let skip = 0;
    let totalCount = 0;
    let hasMore = true;
    let batch = 0;

    let totalUpdated = 0;
    let totalCreated = 0;

    while (hasMore) {
      batch++;
      posSyncState.step = `Fetching batch ${batch} from POS (offset ${skip})...`;

      const payload = {
        ContainsText: "",
        IncludeColumns: [
          "party_id",
          "party_code",
          "party_name",
          "creation_date",
          "address",
          "phone",
          "mobile",
          "email",
          "pin_code",
          "city_name",
          "state_name",
          "country_name",
          "party_address"
        ],
        Take: take,
        Skip: skip,
        company_id: 1,
      };

      const res = await fetch(listUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const errorText = await res.text();
        throw new Error(`POS Customer List API returned status ${res.status}: ${errorText}`);
      }

      const data = await res.json();
      const entities = data.Entities || [];
      totalCount = data.TotalCount || totalCount;
      posSyncState.totalEstimated = totalCount || (skip + entities.length);

      if (entities.length === 0) {
        hasMore = false;
        break;
      }

      for (const entity of entities) {
        const partyId = entity.party_id ? Number(entity.party_id) : null;
        const partyCode = entity.party_code ? String(entity.party_code).trim() : null;
        const partyName = entity.party_name ? String(entity.party_name).trim() : null;
        const email = entity.email ? String(entity.email).trim().toLowerCase() : null;
        const rawPhone = entity.phone || entity.mobile || null;
        const phone10 = extract10DigitPhone(rawPhone);

        // Find existing customer in PostgreSQL
        let existing = null;

        // 1. Match by partyId if already linked, or by shopifyId
        if (partyId) {
          existing = await prisma.shopifyCustomer.findFirst({
            where: {
              OR: [
                { partyId: partyId },
                { shopifyId: `pos_${partyId}` }
              ]
            }
          });
        }

        // 2. Match by email
        if (!existing && email) {
          const matchedByEmail = await prisma.shopifyCustomer.findMany({
            where: { email: { equals: email, mode: 'insensitive' } }
          });
          if (matchedByEmail.length > 0) {
            existing = matchedByEmail.find(c => !c.partyCode || c.partyCode === partyCode) || null;
          }
        }

        // 3. Match by 10-digit phone
        if (!existing && phone10) {
          const matchedByPhone = await prisma.shopifyCustomer.findMany({
            where: {
              OR: [
                { phone: { endsWith: phone10 } },
                { phone: { contains: phone10 } }
              ]
            }
          });
          if (matchedByPhone.length > 0) {
            existing = matchedByPhone.find(c => !c.partyCode || c.partyCode === partyCode) || null;
          }
        }

        if (existing) {
          // Merge POS details into existing PostgreSQL customer
          const updateData = {
            partyId: partyId || existing.partyId,
            partyCode: partyCode || existing.partyCode,
            partyName: partyName || existing.partyName,
            posData: entity,
            posSyncedAt: new Date(),
            shopifyUpdatedAt: new Date(),
          };

          // Override display name with POS party_name if present
          const isExistingPlaceholder =
            isPlaceholderCustomerName(existing.displayName) ||
            isPlaceholderCustomerName(existing.firstName) ||
            isPlaceholderCustomerName(existing.lastName);

          if (partyName && (!isPlaceholderCustomerName(partyName) || isExistingPlaceholder)) {
            updateData.displayName = partyName;
            // If existing Shopify name was placeholder (e.g. "Unlock Coupon User" or "User Customer"), replace firstName and lastName with partyName
            if (isExistingPlaceholder) {
              const nameParts = partyName.trim().split(/\s+/);
              updateData.firstName = nameParts[0] || partyName;
              updateData.lastName = nameParts.slice(1).join(' ') || null;
            }
          }

          // Fill missing phone in PostgreSQL if missing
          if (!existing.phone && rawPhone) {
            updateData.phone = rawPhone;
          }

          // Fill missing email in PostgreSQL if missing
          if (!existing.email && email) {
            updateData.email = email;
          }

          // Fill missing location in PostgreSQL if missing
          const posLocation = [entity.city_name, entity.state_name].filter(Boolean).join(", ");
          if (!existing.location && posLocation) {
            updateData.location = posLocation;
          }

          // Fill missing address in PostgreSQL if missing
          if (!existing.defaultAddress && (entity.address || entity.city_name || entity.pin_code)) {
            updateData.defaultAddress = {
              address1: entity.address || null,
              city: entity.city_name || null,
              province: entity.state_name || null,
              zip: entity.pin_code ? String(entity.pin_code) : null,
              country: entity.country_name || "India",
            };
          }

          await prisma.shopifyCustomer.update({
            where: { id: existing.id },
            data: updateData,
          });

          totalUpdated++;
        } else {
          // Customer does not exist in PostgreSQL -> Create new record from POS data
          const nameParts = partyName ? partyName.split(' ') : [];
          const firstName = nameParts[0] || null;
          const lastName = nameParts.slice(1).join(' ') || null;
          const posLocation = [entity.city_name, entity.state_name].filter(Boolean).join(", ");

          const newCustomerData = {
            shopifyId: partyId ? `pos_${partyId}` : `pos_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
            firstName,
            lastName,
            displayName: partyName || email || "Customer",
            email: email || null,
            phone: rawPhone || null,
            emailSubscribed: false,
            marketingState: "NOT_SUBSCRIBED",
            ordersCount: 0,
            totalSpent: 0.0,
            currency: "INR",
            defaultAddress: (entity.address || entity.city_name || entity.pin_code) ? {
              address1: entity.address || null,
              city: entity.city_name || null,
              province: entity.state_name || null,
              zip: entity.pin_code ? String(entity.pin_code) : null,
              country: entity.country_name || "India",
            } : null,
            location: posLocation || null,
            partyId: partyId,
            partyCode: partyCode,
            partyName: partyName,
            posData: entity,
            posSyncedAt: new Date(),
            shopifyCreatedAt: entity.creation_date ? new Date(entity.creation_date) : new Date(),
            shopifyUpdatedAt: new Date(),
          };

          await prisma.shopifyCustomer.upsert({
            where: { shopifyId: newCustomerData.shopifyId },
            update: newCustomerData,
            create: newCustomerData,
          });

          totalCreated++;
        }

        const currentProcessed = totalUpdated + totalCreated;
        posSyncState.syncedCount = currentProcessed;
        posSyncState.updatedCount = totalUpdated;
        posSyncState.createdCount = totalCreated;

        if (totalCount > 0) {
          posSyncState.progress = Math.min(95, Math.round((currentProcessed / totalCount) * 85) + 10);
        }
      }

      skip += entities.length;
      if (skip >= totalCount || entities.length < take) {
        hasMore = false;
      }

      // Safety cap on pagination batches
      if (batch > 100) break;
    }

    const completedAt = new Date().toISOString();
    Object.assign(posSyncState, {
      isSyncing: false,
      syncedCount: totalUpdated + totalCreated,
      updatedCount: totalUpdated,
      createdCount: totalCreated,
      totalEstimated: totalUpdated + totalCreated,
      progress: 100,
      step: `Sync complete! ${totalUpdated} customers merged, ${totalCreated} new customers added.`,
      lastSyncedAt: completedAt,
      startedAt: null,
      error: null,
    });

    console.log(`[PosSync] Completed POS Sync: ${totalUpdated} merged, ${totalCreated} created.`);
  } catch (error) {
    console.error("[PosSync] Error during POS customer sync:", error);
    Object.assign(posSyncState, {
      isSyncing: false,
      error: error.message,
      step: `Sync failed: ${error.message}`,
    });
  }
}
