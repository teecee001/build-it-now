import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import Stripe from "https://esm.sh/stripe@18.5.0";
import { createClient } from "npm:@supabase/supabase-js@2.57.2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const ALLOWED_PRODUCT_IDS = new Set(
  [Deno.env.get("STRIPE_PRO_PRODUCT_ID") ?? "prod_U6tUwJbpoVFlFP"].filter(Boolean),
);
const SITE_URL = (Deno.env.get("APP_URL") ?? "https://exosky-beta.vercel.app").replace(/\/+$/, "");

function json(body: Record<string, unknown>, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const supabaseClient = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_ANON_KEY") ?? "",
    { auth: { persistSession: false } },
  );

  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) return json({ error: "Sign in required" }, 401);

    const { data, error: userError } = await supabaseClient.auth.getUser(token);
    const user = data.user;
    if (userError || !user?.email) return json({ error: "Sign in required" }, 401);

    let payload: { price_id?: unknown };
    try {
      payload = await req.json();
    } catch {
      return json({ error: "Invalid request" }, 400);
    }
    const priceId = typeof payload?.price_id === "string" ? payload.price_id.trim() : "";
    if (!priceId || priceId.length > 128) return json({ error: "price_id is required" }, 400);

    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
    if (!stripeKey) {
      console.error("create-checkout: STRIPE_SECRET_KEY is not set");
      return json({ error: "Billing is unavailable right now" }, 500);
    }
    const stripe = new Stripe(stripeKey, { apiVersion: "2025-08-27.basil" });

    let price: Stripe.Price;
    try {
      price = await stripe.prices.retrieve(priceId);
    } catch {
      return json({ error: "That plan is not available" }, 400);
    }
    const productId = typeof price.product === "string" ? price.product : price.product?.id;
    if (!price.active || !productId || !ALLOWED_PRODUCT_IDS.has(productId)) {
      return json({ error: "That plan is not available" }, 400);
    }

    const customers = await stripe.customers.list({ email: user.email, limit: 1 });
    const customerId = customers.data[0]?.id;

    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      customer_email: customerId ? undefined : user.email,
      client_reference_id: user.id,
      metadata: { user_id: user.id },
      line_items: [{ price: priceId, quantity: 1 }],
      mode: "subscription",
      success_url: `${SITE_URL}/premium?success=true`,
      cancel_url: `${SITE_URL}/premium?canceled=true`,
    });

    return json({ url: session.url }, 200);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("create-checkout failed:", message.replace(/\b(sk|rk|mk|pk)_[A-Za-z0-9_*]+/g, "[key]"));
    return json({ error: "Could not start checkout" }, 500);
  }
});
