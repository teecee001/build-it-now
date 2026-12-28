import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import Stripe from "https://esm.sh/stripe@18.5.0";
import { createClient } from "npm:@supabase/supabase-js@2.57.2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const logStep = (step: string, details?: unknown) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : '';
  console.log(`[CHECK-SUBSCRIPTION] ${step}${detailsStr}`);
};

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const supabaseClient = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    { auth: { persistSession: false } }
  );

  try {
    logStep("Function started");

    const unauthenticated = () =>
      new Response(JSON.stringify({ subscribed: false, product_id: null, subscription_end: null }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      });

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      logStep("No authorization header - treating as signed out");
      return unauthenticated();
    }

    const token = authHeader.replace("Bearer ", "");
    const { data: userData, error: userError } = await supabaseClient.auth.getUser(token);
    if (userError || !userData?.user?.email) {
      logStep("No valid session - treating as signed out");
      return unauthenticated();
    }
    const user = userData.user;
    logStep("User authenticated", { email: user.email });

    // Stripe secret keys start with sk_ (or rk_ for restricted keys). Anything else (e.g. a
    // key *ID* like mk_...) can never work: report "not subscribed" instead of a 500.
    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
    if (!/^(sk|rk)_(test|live)_/.test(stripeKey)) {
      logStep("Stripe not configured: STRIPE_SECRET_KEY missing or not a secret key (expected sk_/rk_)");
      return new Response(JSON.stringify({ subscribed: false, product_id: null, subscription_end: null, billing_configured: false }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      });
    }

    const stripe = new Stripe(stripeKey, { apiVersion: "2025-08-27.basil" });
    const customers = await stripe.customers.list({ email: user.email, limit: 1 });

    if (customers.data.length === 0) {
      logStep("No customer found");
      return new Response(JSON.stringify({ subscribed: false }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      });
    }

    const customerId = customers.data[0].id;
    logStep("Found Stripe customer", { customerId });

    const allowedProductIds = new Set(
      [Deno.env.get("STRIPE_PRO_PRODUCT_ID") ?? "prod_U6tUwJbpoVFlFP"].filter(Boolean),
    );
    const subscriptions = await stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 10,
    });

    const activeSubscription = subscriptions.data.find((subscription) => (
      (subscription.status === "active" || subscription.status === "trialing")
      && subscription.items.data.some((item) => {
        const product = item.price?.product;
        const id = typeof product === "string" ? product : product?.id;
        return !!id && allowedProductIds.has(id);
      })
    ));

    const hasActiveSub = !!activeSubscription;
    let productId = null;
    let subscriptionEnd = null;

    if (activeSubscription) {
      subscriptionEnd = new Date(activeSubscription.current_period_end * 1000).toISOString();
      const matchingItem = activeSubscription.items.data.find((item) => {
        const product = item.price?.product;
        const id = typeof product === "string" ? product : product?.id;
        return !!id && allowedProductIds.has(id);
      });
      const product = matchingItem?.price?.product;
      productId = typeof product === "string" ? product : product?.id ?? null;
      logStep("Active subscription found", { productId, subscriptionEnd });
    }

    return new Response(JSON.stringify({
      subscribed: hasActiveSub,
      product_id: productId,
      subscription_end: subscriptionEnd,
    }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 200,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logStep("ERROR", { message: errorMessage.replace(/\b(sk|rk|mk|pk)_[A-Za-z0-9_*]+/g, "[key]") });
    // Don't echo provider errors (they can include key fragments) to the browser.
    return new Response(JSON.stringify({ error: "Subscription status unavailable" }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 500,
    });
  }
});
