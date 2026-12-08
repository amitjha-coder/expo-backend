import crypto from "crypto";
import { prisma } from "../utils/prisma.js";

const SHOP = process.env.SHOPIFYSTORE || "luciraonline";

function formatMobile(raw) {
  const cleaned = raw.replace(/\D/g, "");
  if (cleaned.length === 10) return "91" + cleaned;
  if (cleaned.length === 12 && cleaned.startsWith("91")) return cleaned;
  return "91" + cleaned.slice(-10);
}

export default async function authRoutes(fastify) {
  fastify.post("/send-otp", async (request, reply) => {
    try {
      const { mobile, appHash } = request.body;
      if (!mobile) return reply.status(400).send({ error: "Mobile required" });

      const formattedMobile = formatMobile(mobile);

      // Bypass SMS sending for Google Play Store review test account
      if (formattedMobile === "917021052482") {
        return reply.send({ type: "success" });
      }

      const generatedOtp = Math.floor(1000 + Math.random() * 9000).toString();
      const cleanAppHash = typeof appHash === "string" ? appHash.trim() : "";

      // Use dedicated Android DLT template (with ##hash## / ##var1##) when configured and appHash is present;
      // fall back to default template for iOS, Web, or until MSG91_ANDROID_TEMPLATE_ID is configured.
      const usingAndroidHashTemplate = Boolean(cleanAppHash && process.env.MSG91_ANDROID_TEMPLATE_ID?.trim());
      const templateId = usingAndroidHashTemplate
        ? process.env.MSG91_ANDROID_TEMPLATE_ID.trim()
        : process.env.MSG91_TEMPLATE_ID;

      // MSG91 v5 SendOTP expects core routing params in the query string and
      // custom DLT template variables (case-sensitive) in the JSON body.
      const query = new URLSearchParams({
        template_id: String(templateId || ""),
        mobile: formattedMobile,
        otp: generatedOtp,
        otp_length: "4",
        otp_expiry: "5",
        realTimeResponse: "1",
      });

      const templateVars = cleanAppHash
        ? {
            hash: cleanAppHash,
            var: cleanAppHash,
            var1: cleanAppHash,
            AppHash: cleanAppHash,
          }
        : {};

      const response = await fetch(`https://control.msg91.com/api/v5/otp?${query.toString()}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          authkey: process.env.MSG91_AUTH_KEY,
        },
        body: JSON.stringify(templateVars),
      });

      const result = await response.json();
      if (result.type === "success") {
        return reply.send({
          type: "success",
          smsMode: usingAndroidHashTemplate ? "retriever" : "user_consent",
        });
      }

      return reply.status(400).send(result);
    } catch (err) {
      fastify.log.error("SEND OTP ERROR:", err);
      return reply.status(500).send({ error: "OTP send failed" });
    }
  });

  fastify.post("/verify-otp", async (request, reply) => {
    try {
      const { mobile, otp } = request.body;
      if (!mobile || !otp) return reply.status(400).send({ error: "Missing data" });

      const formattedMobile = formatMobile(mobile);

      // Bypass OTP verification for Google Play Store review test account
      if (formattedMobile === "917021052482" && otp === "1111") {
        // Bypass MSG91 and allow access
      } else {
        // Verify OTP via MSG91
        const verifyRes = await fetch(
          `https://control.msg91.com/api/v5/otp/verify?mobile=${formattedMobile}&otp=${otp}`,
          {
            method: "GET",
            headers: { authkey: process.env.MSG91_AUTH_KEY },
          }
        );
        const otpData = await verifyRes.json();
        if (!verifyRes.ok || otpData.type !== "success") {
          return reply.status(400).send({ error: otpData.message || "Invalid OTP" });
        }
      }

      // Search Customer in Shopify
      const searchQuery = encodeURIComponent(`phone:+${formattedMobile}`);
      const searchRes = await fetch(
        `https://${SHOP}.myshopify.com/admin/api/2024-10/customers/search.json?query=${searchQuery}`,
        { headers: { "X-Shopify-Access-Token": process.env.ADMIN_TOKEN } }
      );
      const searchData = await searchRes.json();
      const customer = searchData.customers?.[0];

      if (!customer) {
        return reply.send({ status: "REGISTER_REQUIRED" });
      }

      // Generate Secure Local Session Token
      const sessionToken = crypto.randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(); // 30 days

      try {
        await prisma.session.create({
          data: {
            sessionToken,
            customerId: String(customer.id),
            createdAt: new Date(),
            expiresAt: new Date(expiresAt)
          }
        });
      } catch (dbErr) {
        fastify.log.error("SESSION DB ERROR:", dbErr);
        return reply.status(500).send({ error: "Failed to create session" });
      }

      return reply.send({
        status: "LOGIN",
        user: customer,
        accessToken: sessionToken,
        expiresAt,
      });
    } catch (err) {
      fastify.log.error("VERIFY ERROR:", err);
      return reply.status(500).send({ error: "Server error" });
    }
  });

  fastify.post("/register", async (request, reply) => {
    try {
      const { firstName, lastName, email, mobile, prizeLabel } = request.body;
      if (!firstName || !email || !mobile) {
        return reply.status(400).send({ error: "Missing fields" });
      }

      const formattedMobile = formatMobile(mobile);
      const password = crypto.randomBytes(16).toString("hex");

      const metafields = [];
      if (prizeLabel) {
        metafields.push({
          namespace: "custom",
          key: "win_prize_spin_the_sheel",
          value: prizeLabel,
          type: "single_line_text_field",
        });
      }

      const createRes = await fetch(
        `https://${SHOP}.myshopify.com/admin/api/2024-10/customers.json`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Access-Token": process.env.ADMIN_TOKEN,
          },
          body: JSON.stringify({
            customer: {
              first_name: firstName,
              last_name: lastName,
              email,
              phone: "+" + formattedMobile,
              password,
              password_confirmation: password,
              verified_email: true,
              metafields,
              email_marketing_consent: { state: "subscribed", opt_in_level: "single_opt_in" },
            },
          }),
        }
      );

      const created = await createRes.json();
      if (!createRes.ok) {
        return reply.status(createRes.status).send({
          error: created.errors ? JSON.stringify(created.errors) : "Failed to create customer",
        });
      }
      const customer = created.customer;

      const sessionToken = crypto.randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

      try {
        await prisma.session.create({
          data: {
            sessionToken,
            customerId: String(customer.id),
            createdAt: new Date(),
            expiresAt: new Date(expiresAt)
          }
        });
      } catch (dbErr) {
        fastify.log.error("SESSION DB ERROR:", dbErr);
      }

      return reply.send({
        status: "REGISTER_SUCCESS",
        user: customer,
        accessToken: sessionToken,
        expiresAt,
      });
    } catch (err) {
      fastify.log.error("REGISTER ERROR:", err);
      return reply.status(500).send({ error: "Register failed" });
    }
  });

  fastify.post("/login", async (request, reply) => {
     try {
       const { email, password } = request.body || {};
       if (!email || !password) {
         return reply.status(400).send({ error: "Email and password are required" });
       }
       const loginRes = await fetch(
        `https://${SHOP}.myshopify.com/api/2024-10/graphql.json`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Storefront-Access-Token": process.env.STOREFRONT_TOKEN,
          },
          body: JSON.stringify({
            query: `
              mutation customerAccessTokenCreate($input: CustomerAccessTokenCreateInput!) {
                customerAccessTokenCreate(input: $input) {
                  customerAccessToken { accessToken expiresAt }
                }
              }
            `,
            variables: {
              input: {
                email: String(email).trim(),
                password: String(password),
              },
            },
          }),
        }
      );
      const loginData = await loginRes.json();
      const token = loginData?.data?.customerAccessTokenCreate?.customerAccessToken;
      if (token?.accessToken) {
         // Generate session token to avoid passing customerAccessToken to mobile app
         const sessionToken = crypto.randomBytes(32).toString("hex");
         const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
         
         const userRes = await fetch(`https://${SHOP}.myshopify.com/api/2024-10/graphql.json`, {
           method: "POST",
           headers: { "Content-Type": "application/json", "X-Shopify-Storefront-Access-Token": process.env.STOREFRONT_TOKEN },
           body: JSON.stringify({
             query: `query getCustomerByToken($customerAccessToken: String!) { customer(customerAccessToken: $customerAccessToken) { id } }`,
             variables: { customerAccessToken: token.accessToken },
           })
         });
         const userData = await userRes.json();
         const customerId = userData?.data?.customer?.id?.replace("gid://shopify/Customer/", "");

         if (customerId) {
           await prisma.session.create({
             data: {
               sessionToken,
               customerId,
               createdAt: new Date(),
               expiresAt: new Date(expiresAt)
             }
           });
           return reply.send({ accessToken: sessionToken, expiresAt });
         }
      }
      return reply.status(401).send({ error: "Invalid credentials" });
     } catch(e) {
       return reply.status(500).send({ error: "Login failed" });
     }
  });

  fastify.post("/logout", async (request, reply) => {
     try {
       const authHeader = request.headers?.authorization || "";
       const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
       const sessionToken = bearerToken || String(request.body?.accessToken || "").trim();
       if (sessionToken) {
         await prisma.session.deleteMany({ where: { sessionToken } }).catch(() => {});
       }
     } catch (_e) {}
     return reply.send({ success: true });
  });

  fastify.post("/check-customer", async (request, reply) => {
     try {
       const { mobile } = request.body;
       const formattedMobile = formatMobile(mobile);
       const searchQuery = encodeURIComponent(`phone:+${formattedMobile}`);
       const searchRes = await fetch(
        `https://${SHOP}.myshopify.com/admin/api/2024-10/customers/search.json?query=${searchQuery}`,
        { headers: { "X-Shopify-Access-Token": process.env.ADMIN_TOKEN } }
       );
       const searchData = await searchRes.json();
       return reply.send({ exists: searchData.customers?.length > 0 });
     } catch (e) {
       return reply.status(500).send({ error: "Failed to check customer" });
     }
  });
}
