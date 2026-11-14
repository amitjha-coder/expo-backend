export function normalizeUserId(userId) {
  if (userId === null || userId === undefined) return null;

  const value = String(userId).trim();
  if (!value || value === "null" || value === "undefined") {
    return null;
  }

  return value;
}

export function buildCartLookup({ userId, sessionId }) {
  const normalizedUserId = normalizeUserId(userId);
  const conditions = [];

  if (normalizedUserId) {
    const rawId = normalizedUserId;
    conditions.push({ userId: rawId });



    if (rawId.startsWith("gid://shopify/Customer/")) {
      const numericStr = rawId.replace("gid://shopify/Customer/", "");
      conditions.push({ userId: numericStr });

    } else {
      conditions.push({ userId: `gid://shopify/Customer/${rawId}` });
    }
  }

  if (sessionId) {
    conditions.push({ sessionId });
  }

  if (conditions.length === 0) return {};
  if (conditions.length === 1) return conditions[0];

  return { OR: conditions };
}
