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
  const clientId = String(
    process.env.PHONEPE_CLIENT_ID || process.env.PHONEPE_PROD_CLIENT_ID || process.env.PHONEPE_SANDBOX_CLIENT_ID || ""
  ).trim();
  const clientSecret = String(
    process.env.PHONEPE_CLIENT_SECRET || process.env.PHONEPE_PROD_CLIENT_SECRET || process.env.PHONEPE_SANDBOX_CLIENT_SECRET || ""
  ).trim();
  const clientVersion = parseInt(
    process.env.PHONEPE_CLIENT_VERSION || process.env.PHONEPE_PROD_CLIENT_VERSION || process.env.PHONEPE_SANDBOX_CLIENT_VERSION || "1",
    10
  );

  const rawEnv = String(process.env.PHONEPE_ENV || "").toLowerCase().trim();
  const isSandbox =
    ["sandbox", "uat", "test"].includes(rawEnv) || clientId.includes("_") || clientId.toLowerCase().includes("test");
  const isProd = !isSandbox;

  const baseUrl = isProd ? "https://api.phonepe.com" : "https://api-preprod.phonepe.com";

  return {
    clientId,
    clientSecret,
    clientVersion,
    isProd,
    env: isProd ? "production" : "sandbox",
    tokenUrl: isProd
      ? `${baseUrl}/apis/identity-manager/v1/oauth/token`
      : `${baseUrl}/apis/pg-sandbox/v1/oauth/token`,
    payUrl: isProd ? `${baseUrl}/apis/pg/checkout/v2/pay` : `${baseUrl}/apis/pg-sandbox/checkout/v2/pay`,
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

/**
 * Create a Standard Checkout session. Full payments are UPI-only (cards / net banking
 * go through Razorpay); the Partial COD advance allows UPI, cards and net banking —
 * the website's rules.
 * Returns PhonePe's { orderId, state, expireAt, redirectUrl }.
 */
export async function createPhonePePayment({
  merchantOrderId,
  amountInPaise,
  redirectUrl,
  message = "Lucira Jewelry Order",
  upiOnly = true,
  phoneNumber = null,
}) {
  const token = await getPhonePeToken();
  const config = getPhonePeConfig();

  const payload = {
    merchantOrderId,
    amount: amountInPaise,
    expireAfter: 1200,
    paymentFlow: {
      type: "PG_CHECKOUT",
      message,
      merchantUrls: { redirectUrl },
      paymentModeConfig: {
        version: "V2",
        enabledPaymentModes: upiOnly
          ? [{ type: "UPI" }]
          : [{ type: "UPI" }, { type: "CARD" }, { type: "NET_BANKING" }],
      },
    },
  };

  const phone = toPhonePePhone(phoneNumber);
  if (phone) payload.prefillUserLoginDetails = { phoneNumber: phone };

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
