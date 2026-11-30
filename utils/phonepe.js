/**
 * PhonePe Payment Gateway — Standard Checkout v2 (same integration as the website,
 * lucira-website/lucira-backend/lib/phonepe.js): OAuth token, create pay session,
 * order status.
 *
 * Env: PHONEPE_CLIENT_ID, PHONEPE_CLIENT_SECRET, PHONEPE_CLIENT_VERSION (default 1),
 *      PHONEPE_ENV ("production" | "sandbox"; sandbox is also inferred from test client ids).
 */

let cachedToken = null;
let cachedTokenKey = null;
let tokenExpiresAt = 0;

export function getPhonePeConfig() {
  const rawEnv = String(process.env.PHONEPE_ENV || "").toLowerCase().trim();
  const forceSandbox = ["sandbox", "uat", "test"].includes(rawEnv);
  const forceProd = ["prod", "production", "live"].includes(rawEnv);

  const pickEnv = (suffix, fallback = "") => {
    const primary = `PHONEPE_${suffix}`;
    const prod = `PHONEPE_PROD_${suffix}`;
    const sandbox = `PHONEPE_SANDBOX_${suffix}`;
    const val = forceSandbox
      ? process.env[sandbox] || process.env[primary]
      : forceProd
        ? process.env[prod] || process.env[primary]
        : process.env[primary] || process.env[prod] || process.env[sandbox];
    return String(val || fallback).trim();
  };

  const clientId = pickEnv("CLIENT_ID");
  const clientSecret = pickEnv("CLIENT_SECRET");
  const merchantId = pickEnv("MERCHANT_ID");
  const clientVersion = parseInt(pickEnv("CLIENT_VERSION", "1"), 10);

  const isSandbox =
    forceSandbox || (!forceProd && (clientId.includes("_") || clientId.toLowerCase().includes("test")));
  const isProd = !isSandbox;

  const baseUrl = isProd ? "https://api.phonepe.com" : "https://api-preprod.phonepe.com";

  return {
    clientId,
    clientSecret,
    merchantId,
    clientVersion,
    isProd,
    env: isProd ? "production" : "sandbox",
    tokenUrl: isProd
      ? `${baseUrl}/apis/identity-manager/v1/oauth/token`
      : `${baseUrl}/apis/pg-sandbox/v1/oauth/token`,
    payUrl: isProd ? `${baseUrl}/apis/pg/checkout/v2/pay` : `${baseUrl}/apis/pg-sandbox/checkout/v2/pay`,
    sdkOrderUrl: isProd ? `${baseUrl}/apis/pg/checkout/v2/sdk/order` : `${baseUrl}/apis/pg-sandbox/checkout/v2/sdk/order`,
    statusUrl: isProd ? `${baseUrl}/apis/pg/checkout/v2/order` : `${baseUrl}/apis/pg-sandbox/checkout/v2/order`,
  };
}

export function isPhonePeConfigured() {
  const { clientId, clientSecret } = getPhonePeConfig();
  return Boolean(clientId && clientSecret);
}

async function getPhonePeToken() {
  const config = getPhonePeConfig();
  if (!config.clientId || !config.clientSecret) {
    throw Object.assign(new Error("PhonePe is not configured (PHONEPE_CLIENT_ID / PHONEPE_CLIENT_SECRET missing)"), {
      statusCode: 503,
    });
  }

  const key = `${config.clientId}_${config.env}`;
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedTokenKey === key && tokenExpiresAt > now + 60) {
    return cachedToken;
  }

  const response = await fetch(config.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_version: String(config.clientVersion),
      grant_type: "client_credentials",
      client_id: config.clientId,
      client_secret: config.clientSecret,
    }).toString(),
  });

  if (!response.ok) {
    const text = await response.text();
    console.error("[PhonePe] OAuth error:", response.status, text);
    throw new Error(`PhonePe authentication failed (${response.status})`);
  }

  const data = await response.json();
  if (!data?.access_token) throw new Error("PhonePe OAuth did not return an access_token");

  cachedToken = data.access_token;
  cachedTokenKey = key;
  tokenExpiresAt = Number(data.expires_at || now + (Number(data.expires_in) || 3600));
  return cachedToken;
}

function toPhonePePhone(phoneNumber) {
  const digits = String(phoneNumber || "").replace(/\D/g, "");
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith("91")) return `+${digits}`;
  return null;
}

function buildPhonePeOrderPayload({
  merchantOrderId,
  amountInPaise,
  redirectUrl = null,
  message = "Lucira Jewelry Order",
  upiOnly = true,
  phoneNumber = null,
}) {
  const paymentFlow = {
    type: "PG_CHECKOUT",
    message,
    paymentModeConfig: {
      version: "V2",
      enabledPaymentModes: upiOnly
        ? [{ type: "UPI" }]
        : [{ type: "UPI" }, { type: "CARD" }, { "type": "NET_BANKING" }],
    },
  };
  if (redirectUrl) {
    paymentFlow.merchantUrls = { redirectUrl };
  }

  const payload = {
    merchantOrderId,
    amount: amountInPaise,
    expireAfter: 1200,
    paymentFlow,
  };

  const phone = toPhonePePhone(phoneNumber);
  if (phone) payload.prefillUserLoginDetails = { phoneNumber: phone };
  return payload;
}

/**
 * Create a Web Standard Checkout session (redirectUrl). Kept for backwards
 * compatibility with WebView/older app builds.
 * Returns PhonePe's { orderId, state, expireAt, redirectUrl }.
 */
export async function createPhonePePayment(params) {
  const token = await getPhonePeToken();
  const config = getPhonePeConfig();
  const payload = buildPhonePeOrderPayload(params);

  const response = await fetch(config.payUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `O-Bearer ${token}` },
    body: JSON.stringify(payload),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("[PhonePe] Pay error:", response.status, data);
    throw new Error(data?.message || data?.error || `PhonePe payment initialization failed (${response.status})`);
  }
  return data;
}

/**
 * Create a Mobile SDK Standard Checkout v2 order token (/checkout/v2/sdk/order)
 * for `react-native-phonepe-pg`.
 * Returns PhonePe's { orderId, state, expireAt, token }.
 */
export async function createPhonePeSdkOrder(params) {
  const token = await getPhonePeToken();
  const config = getPhonePeConfig();
  if (!config.merchantId) {
    throw Object.assign(new Error("PhonePe merchantId is not configured (PHONEPE_MERCHANT_ID missing)"), {
      statusCode: 503,
    });
  }
  const payload = buildPhonePeOrderPayload(params);

  const response = await fetch(config.sdkOrderUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `O-Bearer ${token}` },
    body: JSON.stringify(payload),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("[PhonePe] SDK order error:", response.status, data);
    throw new Error(data?.message || data?.error || `PhonePe SDK order creation failed (${response.status})`);
  }
  return { ...data, merchantId: config.merchantId, environment: config.isProd ? "PRODUCTION" : "SANDBOX" };
}

/** Order status by merchantOrderId. `state` is PENDING | COMPLETED | FAILED; `amount` is in paise. */
export async function getPhonePeOrderStatus(merchantOrderId) {
  const token = await getPhonePeToken();
  const config = getPhonePeConfig();

  const response = await fetch(`${config.statusUrl}/${encodeURIComponent(merchantOrderId)}/status?details=true`, {
    method: "GET",
    headers: { "Content-Type": "application/json", Authorization: `O-Bearer ${token}` },
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("[PhonePe] Status error:", response.status, data);
    throw new Error(data?.message || data?.error || `Failed to check PhonePe order status (${response.status})`);
  }
  return data;
}
