import { requireEnv } from './requireEnv.js';

export async function validateNectorPoints(userId, requestedCoinValue, requestedFiatValue, subtotalAmount) {
  if (!userId) {
    return { valid: false, error: "User ID is required to validate Nector points" };
  }
  
  if (!requestedCoinValue || requestedCoinValue <= 0) {
    return { valid: false, error: "Invalid coin value" };
  }

  try {
    const numericId = String(userId).match(/\d+/)?.[0] || userId;
    const customerId = `shopify-${numericId}`;
    const webhookKey = requireEnv('NECTOR_WEBHOOK_KEY');
    
    const nectorRes = await fetch(`https://platform.nector.io/api/open/integrations/customcheckoutwebhook/${webhookKey}`, {
      method: "POST",
      headers: { "x-source": "web", "Content-Type": "application/json" },
      body: JSON.stringify({
        customer_id: customerId,
        action: "list",
        amount: Math.max(Number(subtotalAmount) || 1, 1)
      }),
    });

    const data = await nectorRes.json();
    const pointsData = data?.data || data;

    // 1. Verify user actually has enough points balance
    const pointsBalance = Number(pointsData?.points_balance || 0);
    if (pointsBalance < requestedCoinValue) {
      return { valid: false, error: `Insufficient Lucira Coins. You only have ${pointsBalance}.` };
    }

    // 2. Verify the promotion fiat value is legitimate
    const promotions = pointsData?.promotions || [];
    // Find the promotion that matches the requested coin value or gives better/equal fiat value
    const matchedPromotion = promotions.find(p => Number(p.coin_value) === Number(requestedCoinValue));

    if (matchedPromotion) {
      // If we found an exact match in the promotions list, use its true fiat value from Nector
      return {
        valid: true,
        coinValue: Number(matchedPromotion.coin_value),
        fiatValue: Number(matchedPromotion.fiat_value)
      };
    }

    // Fallback: Check if we can derive a fair conversion rate based on the available promotions.
    // Sometimes Nector returns dynamic promotions, or the user requested less than the max.
    const maxPromotion = promotions.sort((a, b) => Number(b.coin_value) - Number(a.coin_value))[0];
    if (maxPromotion) {
      const conversionRate = Number(maxPromotion.fiat_value) / Number(maxPromotion.coin_value);
      const calculatedFiatValue = Number(requestedCoinValue) * conversionRate;
      
      // If the requested fiat value is within 1 rupee of the calculated true value, allow it.
      if (Math.abs(calculatedFiatValue - Number(requestedFiatValue)) <= 1) {
        return {
          valid: true,
          coinValue: Number(requestedCoinValue),
          fiatValue: calculatedFiatValue
        };
      }
    }

    // If we have no promotions at all, but the user has points balance, 
    // we could either reject or assume a standard 1 point = 1 rupee (or whatever standard is).
    // Let's rely on the frontend's requested value ONLY IF we can't fetch promotions, but cap it at pointsBalance.
    // Wait, that's insecure. We MUST reject if we can't verify the rate.
    
    return { valid: false, error: "Invalid points promotion or conversion rate." };

  } catch (error) {
    console.error("Nector Validation Error:", error);
    return { valid: false, error: "Failed to validate Nector points with the provider" };
  }
}
