const SEARCHABLE_FALLBACK_FIELDS = ["title", "type", "description"];

function unique(values = []) {
  return [...new Set(values.filter(Boolean))];
}

export function extractSearchIntent(query = "") {
  let workingQuery = query.trim();
  const filter = {};
  const lowerQuery = workingQuery.toLowerCase();

  const currencyRegex = `(?:rs\\.?|₹|inr|\\$|€|£)?\\s*`;
  const numberRegex = `((?:\\d+,?)+(?:\\.\\d+)?)`;
  const unitRegex = `\\s*(k|thousand|lakh|l)?`;
  
  const underWords = `under|below|less than|under\\s?than|max|maximum`;
  const aboveWords = `above|more than|greater than|over|min|minimum`;

  const underRegex = new RegExp(`\\b(?:${underWords})\\s*${currencyRegex}${numberRegex}${unitRegex}\\b`, 'i');
  const aboveRegex = new RegExp(`\\b(?:${aboveWords})\\s*${currencyRegex}${numberRegex}${unitRegex}\\b`, 'i');

  const underMatch = lowerQuery.match(underRegex);
  const aboveMatch = lowerQuery.match(aboveRegex);

  const applyAmount = (match, operator) => {
    let amountStr = match[1].replace(/,/g, '');
    let amount = parseFloat(amountStr);
    const unit = (match[2] || "").toLowerCase();

    if (unit === "k" || unit === "thousand") amount *= 1000;
    if (unit === "lakh" || unit === "l") amount *= 100000;

    if (!Number.isNaN(amount)) {
      filter.price = filter.price || {};
      filter.price[operator] = amount;
      workingQuery = workingQuery.replace(new RegExp(match[0], "i"), "").trim();
    }
  };

  if (underMatch) {
    applyAmount(underMatch, "lte");
  } else if (aboveMatch) {
    applyAmount(aboveMatch, "gte");
  }

  const sizeMatch = lowerQuery.match(/\bsize\s*([\d\.]+)\b/i) || lowerQuery.match(/\b([\d\.]+)\s*size\b/i);
  if (sizeMatch) {
    const sizeVal = parseFloat(sizeMatch[1]);
    if (!Number.isNaN(sizeVal)) {
      filter.size = sizeVal;
      workingQuery = workingQuery.replace(new RegExp(sizeMatch[0], "i"), "").trim();
    }
  }

  return {
    filter,
    normalizedQuery: workingQuery,
    keywords: unique(
      workingQuery
        .toLowerCase()
        .split(/[\s-]+/)
        .map((term) => term.trim())
        .filter(Boolean)
    ),
  };
}

function fieldClause(field, keyword) {
  return {
    [field]: {
      contains: keyword,
      mode: 'insensitive'
    },
  };
}

export function buildFallbackKeywordMatch(keywords = []) {
  if (!keywords.length) return null;

  return {
    AND: keywords.map((keyword) => ({
      OR: [
        ...SEARCHABLE_FALLBACK_FIELDS.map((field) => fieldClause(field, keyword)),
        { variants: { some: { sku: { contains: keyword, mode: 'insensitive' } } } }
      ]
    })),
  };
}

export function mergePrismaFilters(...filters) {
  const normalized = filters.filter(Boolean);
  if (!normalized.length) return {};
  if (normalized.length === 1) return normalized[0];

  return { AND: normalized };
}

export async function resolveSearchMatch(prisma, query = "", baseFilter = {}, collectionLimit = 10, matchedIds = null) {
  const activeFilter = { status: "ACTIVE", isPublished: true };
  const combinedBaseFilter = { ...baseFilter, ...activeFilter };
  
  const { filter: intentFilter, normalizedQuery, keywords } = extractSearchIntent(query);
  const filters = [combinedBaseFilter, intentFilter];

  let matchedCollections = [];
  let groupTitles = [];
  const trimmedQuery = query.trim();

  if (trimmedQuery.length >= 2) {
    try {
      // Fetch all synonym groups. This table is very small, so in-memory filtering is fast and safe.
      // This completely avoids Prisma JSON filtering issues and allows case-insensitive matching inside arrays.
      const allSynonyms = await prisma.searchSynonym.findMany();
      const lowerQuery = trimmedQuery.toLowerCase();
      
      const synonymGroups = allSynonyms.filter(group => {
        const titleLower = group.title ? group.title.toLowerCase() : "";
        const titleSingular = titleLower.endsWith('s') ? titleLower.slice(0, -1) : titleLower;
        
        // Match if the query is a subset of the title (e.g. query="neck", title="necklaces")
        // OR if the title (or its singular) is a subset of the query (e.g. query="necklace under 2 lakh", title="necklaces")
        const matchTitle = titleLower && (
          titleLower.includes(lowerQuery) || 
          new RegExp(`\\b${titleLower}\\b`, 'i').test(lowerQuery) ||
          (titleSingular !== titleLower && new RegExp(`\\b${titleSingular}\\b`, 'i').test(lowerQuery))
        );
        
        let matchSynonym = false;
        if (group.synonyms && Array.isArray(group.synonyms)) {
          matchSynonym = group.synonyms.some(s => {
             const sLower = typeof s === 'string' ? s.toLowerCase() : "";
             const sSingular = sLower.endsWith('s') ? sLower.slice(0, -1) : sLower;
             return sLower && (
               sLower.includes(lowerQuery) || 
               new RegExp(`\\b${sLower}\\b`, 'i').test(lowerQuery) ||
               (sSingular !== sLower && new RegExp(`\\b${sSingular}\\b`, 'i').test(lowerQuery))
             );
          });
        }
        return matchTitle || matchSynonym;
      });

      groupTitles = synonymGroups.map(g => g.title);
      const handleFriendlyQuery = trimmedQuery.toLowerCase().replace(/\s+/g, "-");

      const orConditions = [
        { title: { contains: trimmedQuery, mode: 'insensitive' } },
        { handle: { contains: handleFriendlyQuery, mode: 'insensitive' } }
      ];

      if (groupTitles.length > 0) {
        orConditions.push({ title: { in: groupTitles } });
        orConditions.push({ handle: { in: groupTitles.map(t => t.toLowerCase().replace(/\s+/g, "-")) } });
      }

      // Add fuzzy keyword matching for collections
      const { keywords: parsedKeywords } = extractSearchIntent(query);
      if (parsedKeywords && parsedKeywords.length > 0) {
        parsedKeywords.forEach(kw => {
          if (kw.length >= 3) {
            orConditions.push({ title: { contains: kw, mode: 'insensitive' } });
            orConditions.push({ handle: { contains: kw, mode: 'insensitive' } });
          }
        });
      }
      
      const noSpaceQuery = trimmedQuery.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (noSpaceQuery.length >= 4) {
          const prefix = noSpaceQuery.substring(0, 4);
          orConditions.push({ handle: { contains: prefix, mode: 'insensitive' } });
          orConditions.push({ title: { contains: prefix, mode: 'insensitive' } });
      }

      let rawMatchedCollections = await prisma.collection.findMany({
        where: { OR: orConditions }
      });

      const normalizeForSort = (str) => (str || "").toLowerCase().replace(/[^a-z0-9]/g, '');
      const normalizedQueryStr = normalizeForSort(trimmedQuery);
      const lowerGroupTitles = groupTitles.map(t => normalizeForSort(t));
      
      // Filter out false positives from the broad OR conditions
      rawMatchedCollections = rawMatchedCollections.filter(c => {
          const normTitle = normalizeForSort(c.title);
          const normHandle = normalizeForSort(c.handle);
          
          if (normTitle.includes(normalizedQueryStr) || normHandle.includes(normalizedQueryStr)) return true;
          if (lowerGroupTitles.includes(normTitle) || lowerGroupTitles.includes(normHandle)) return true;
          
          if (parsedKeywords && parsedKeywords.length > 0) {
              const validKws = parsedKeywords.filter(k => k.length >= 3);
              if (validKws.length > 0) {
                  return validKws.every(kw => {
                      const normKw = normalizeForSort(kw);
                      return normTitle.includes(normKw) || normHandle.includes(normKw);
                  });
              }
          }
          return false;
      });
      
      rawMatchedCollections.sort((a, b) => {
        const titleA = (a.title || "").toLowerCase();
        const titleB = (b.title || "").toLowerCase();
        const normTitleA = normalizeForSort(titleA);
        const normTitleB = normalizeForSort(titleB);
        
        // 1. Exact match (ignoring apostrophes)
        if (normTitleA === normalizedQueryStr && normTitleB !== normalizedQueryStr) return -1;
        if (normTitleB === normalizedQueryStr && normTitleA !== normalizedQueryStr) return 1;

        // 1.5. Synonym Group match (if query matched a synonym, boost the main synonym title)
        const isSynonymA = lowerGroupTitles.includes(normTitleA);
        const isSynonymB = lowerGroupTitles.includes(normTitleB);
        if (isSynonymA && !isSynonymB) return -1;
        if (isSynonymB && !isSynonymA) return 1;
        
        // 2. Contains full phrase
        const hasFullA = normTitleA.includes(normalizedQueryStr);
        const hasFullB = normTitleB.includes(normalizedQueryStr);
        if (hasFullA && !hasFullB) return -1;
        if (hasFullB && !hasFullA) return 1;
        
        // 3. Number of matched keywords
        if (parsedKeywords && parsedKeywords.length > 0) {
           const normKeywords = parsedKeywords.map(kw => normalizeForSort(kw));
           const scoreA = normKeywords.filter(kw => normTitleA.includes(kw)).length;
           const scoreB = normKeywords.filter(kw => normTitleB.includes(kw)).length;
           if (scoreA !== scoreB) return scoreB - scoreA; // higher score first
        }
        
        return 0; // fallback
      });


      matchedCollections = rawMatchedCollections.slice(0, collectionLimit);

    } catch (err) {
      console.error("Collection lookup error:", err);
    }
  }

  if (matchedIds) {
    if (matchedIds.length > 0) {
      filters.push({ id: { in: matchedIds } });
    } else {
      // Meilisearch found nothing textually.
      // BUT if we successfully detected a product type (e.g. from a Hindi synonym "Gale ka haar"),
      // we should fall back to just returning all products of that type!
      if (groupTitles.length > 0) {
         const typeOr = groupTitles.map(t => {
            const singular = t.toLowerCase().endsWith('s') ? t.slice(0, -1) : t;
            return { type: { contains: singular, mode: 'insensitive' } };
         });
         filters.push({ OR: typeOr });
      } else {
         // Force empty result if Meilisearch found nothing and we didn't detect a product category
         filters.push({ id: "no-match-found" });
      }
    }
    return {
      filter: mergePrismaFilters(...filters),
      normalizedQuery,
      keywords,
      strategy: "meilisearch",
      matchedCollections,
    };
  }

  return {
    filter: mergePrismaFilters(...filters),
    normalizedQuery,
    keywords,
    strategy: "base",
    matchedCollections,
  };
}
