import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.57.2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    { auth: { persistSession: false } },
  );

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) throw new Error("No authorization header");
    const token = authHeader.replace("Bearer ", "");
    const { data: userData, error: authError } = await supabase.auth.getUser(token);
    if (authError || !userData.user) throw new Error("Not authenticated");
    const userId = userData.user.id;

    const body = await req.json();
    const { operation } = body;

    switch (operation) {
      case "send": {
        // Peer-to-peer send. The sender is ALWAYS the verified JWT user; any
        // user/sender id in the body is ignored. The whole transfer (debit,
        // credit, both ledger rows) runs inside one database function.
        const recipient = cleanRecipient(body.recipient);
        const idempotencyKey = cleanIdempotencyKey(body.idempotency_key);
        const currency = cleanCurrency(body.currency);
        const amount = roundMoney(finitePositive(body.amount, "amount"));
        const usdAmount = await usdEquivalent(currency, amount, body.usd_amount);
        const description = typeof body.description === "string"
          ? body.description.trim().slice(0, 300) || null
          : null;

        const transactionId = await p2pSend(supabase, {
          sender: userId, recipient, currency, amount, usdAmount, description, idempotencyKey,
        });
        return ok({ success: true, transaction_id: transactionId });
      }

      case "savings_transfer": {
        const direction = body.direction === "to_wallet" || body.direction === "to_savings" ? body.direction : null;
        if (!direction) throw new Error("Invalid direction");
        const amount = roundAmount(finitePositive(body.amount, "amount"));

        const wallet = await getUsdWallet(supabase, userId);
        if (direction === "to_savings" && Number(wallet.balance) + EPSILON < amount) {
          throw new Error("Insufficient wallet balance");
        }
        if (direction === "to_wallet" && Number(wallet.savings_balance ?? 0) + EPSILON < amount) {
          throw new Error("Insufficient savings balance");
        }

        const delta = direction === "to_savings"
          ? { balance: -amount, savings_balance: amount }
          : { balance: amount, savings_balance: -amount };
        await adjustWallet(supabase, wallet.id, delta);

        const { error: txError } = await supabase.from("transactions").insert({
          user_id: userId, type: "deposit", amount: direction === "to_savings" ? -amount : amount,
          description: direction === "to_savings" ? "Transfer to Savings — 6.0% APY" : "Withdrawal from Savings",
          status: "completed",
          metadata: { savings_transfer: true, direction },
        });
        if (txError) {
          await rollback(() => adjustWallet(supabase, wallet.id, direction === "to_savings"
            ? { balance: amount, savings_balance: -amount }
            : { balance: -amount, savings_balance: amount }), "savings_transfer");
          throw new Error("Could not record the transfer. No money was moved. Please try again.");
        }
        return ok({ success: true });
      }

      case "crypto_trade": {
        const code = String(body.code || "").trim().toUpperCase();
        const action = String(body.action || "").trim().toLowerCase();
        const quoted = finitePositive(body.price, "price");
        if (!code || (action !== "buy" && action !== "sell")) throw new Error("Invalid parameters");
        const price = await liveUsdPrice(code, quoted);
        const usdWallet = await getUsdWallet(supabase, userId);

        if (action === "buy") {
          const usd = roundAmount(finitePositive(body.amount, "amount"));
          if (Number(usdWallet.balance) + EPSILON < usd) throw new Error("Insufficient USD balance");
          const units = usd / price;
          await adjustWallet(supabase, usdWallet.id, { balance: -usd });
          try {
            await upsertCryptoHolding(supabase, userId, code, units, price);
          } catch (error) {
            await rollback(() => adjustWallet(supabase, usdWallet.id, { balance: usd }), "crypto buy holding");
            throw error;
          }
          const { error: txError } = await supabase.from("transactions").insert({
            user_id: userId, type: "purchase", amount: -usd, status: "completed",
            description: `Bought ${units.toFixed(6)} ${code} at $${price.toLocaleString()}`,
            metadata: { crypto: code, crypto_amount: units, price_per_unit: price, action: "buy" },
          });
          if (txError) {
            await rollback(async () => {
              await upsertCryptoHolding(supabase, userId, code, -units, price);
              await adjustWallet(supabase, usdWallet.id, { balance: usd });
            }, "crypto buy ledger");
            throw new Error("Could not record the purchase. No money was moved. Please try again.");
          }
        } else if (action === "sell") {
          const units = roundAmount(finitePositive(body.amount, "amount"));
          const holding = Number(await getCryptoHolding(supabase, userId, code));
          if (holding + EPSILON < units) throw new Error(`Insufficient ${code} balance`);
          const credit = roundAmount(units * price);
          await upsertCryptoHolding(supabase, userId, code, -units, price);
          try {
            await adjustWallet(supabase, usdWallet.id, { balance: credit });
          } catch (error) {
            await rollback(() => upsertCryptoHolding(supabase, userId, code, units, price), "crypto sell wallet");
            throw error;
          }
          const { error: txError } = await supabase.from("transactions").insert({
            user_id: userId, type: "purchase", amount: credit, status: "completed",
            description: `Sold ${units.toFixed(6)} ${code} at $${price.toLocaleString()}`,
            metadata: { crypto: code, crypto_amount: units, price_per_unit: price, action: "sell" },
          });
          if (txError) {
            await rollback(async () => {
              await adjustWallet(supabase, usdWallet.id, { balance: -credit });
              await upsertCryptoHolding(supabase, userId, code, units, price);
            }, "crypto sell ledger");
            throw new Error("Could not record the sale. No money was moved. Please try again.");
          }
        }
        return ok({ success: true });
      }

      case "crypto_send": {
        const code = String(body.code || "").trim().toUpperCase();
        const units = roundAmount(finitePositive(body.amount, "amount"));
        const address = String(body.address || body.recipient || "").trim().slice(0, 200);
        if (!code || !address) throw new Error("Invalid parameters");
        const price = await liveUsdPrice(code, finitePositive(body.price, "price"));
        const holding = Number(await getCryptoHolding(supabase, userId, code));
        if (holding + EPSILON < units) throw new Error(`Insufficient ${code} balance`);
        await upsertCryptoHolding(supabase, userId, code, -units, price);
        const { error: txError } = await supabase.from("transactions").insert({
          user_id: userId, type: "send", amount: -(units * price), status: "completed",
          description: `Sent ${units.toFixed(6)} ${code}`,
          recipient: address,
          metadata: { crypto: code, crypto_amount: units, action: "crypto_send", wallet_address: address },
        });
        if (txError) {
          await rollback(() => upsertCryptoHolding(supabase, userId, code, units, price), "crypto_send ledger");
          throw new Error("Could not record the crypto send. No money was moved. Please try again.");
        }
        return ok({ success: true });
      }

      case "crypto_swap": {
        const from = String(body.code || body.from || "").trim().toUpperCase();
        const to = String(body.swap_to || body.to || "").trim().toUpperCase();
        const units = roundAmount(finitePositive(body.amount, "amount"));
        if (!from || !to || from === to) throw new Error("Invalid swap pair");
        const fromPrice = await liveUsdPrice(from, finitePositive(body.price, "price"));
        const toPrice = await liveUsdPrice(to, finitePositive(body.swap_to_price, "swap price"));
        const holding = Number(await getCryptoHolding(supabase, userId, from));
        if (holding + EPSILON < units) throw new Error(`Insufficient ${from} balance`);
        const received = roundAmount((units * fromPrice) / toPrice);
        await upsertCryptoHolding(supabase, userId, from, -units, fromPrice);
        try {
          await upsertCryptoHolding(supabase, userId, to, received, toPrice);
        } catch (error) {
          await rollback(() => upsertCryptoHolding(supabase, userId, from, units, fromPrice), "crypto swap credit");
          throw error;
        }
        const { error: txError } = await supabase.from("transactions").insert({
          user_id: userId, type: "conversion", amount: -units, status: "completed",
          description: `Swapped ${units.toFixed(6)} ${from} → ${received.toFixed(6)} ${to}`,
          metadata: { from, to, amount: units, received, action: "swap" },
        });
        if (txError) {
          await rollback(async () => {
            await upsertCryptoHolding(supabase, userId, to, -received, toPrice);
            await upsertCryptoHolding(supabase, userId, from, units, fromPrice);
          }, "crypto swap ledger");
          throw new Error("Could not record the swap. No money was moved. Please try again.");
        }
        return ok({ success: true, received });
      }

      case "stock_trade": {
        const ticker = String(body.ticker || "").trim().toUpperCase();
        const action = String(body.action || "").trim().toLowerCase();
        const shares = roundAmount(finitePositive(body.shares, "shares"));
        const quoted = finitePositive(body.price, "price");
        if (!ticker || (action !== "buy" && action !== "sell")) throw new Error("Invalid parameters");
        const price = await liveStockPrice(ticker, quoted);
        const dollars = roundAmount(shares * price);
        const usdWallet = await getUsdWallet(supabase, userId);

        if (action === "buy") {
          if (Number(usdWallet.balance) + EPSILON < dollars) throw new Error("Insufficient USD balance");
          await adjustWallet(supabase, usdWallet.id, { balance: -dollars });
          try {
            await upsertStockHolding(supabase, userId, ticker, shares, price);
          } catch (error) {
            await rollback(() => adjustWallet(supabase, usdWallet.id, { balance: dollars }), "stock buy holding");
            throw error;
          }
          const { error: txError } = await supabase.from("transactions").insert({
            user_id: userId, type: "purchase", amount: -dollars, status: "completed",
            description: `Bought ${shares.toFixed(4)} shares of ${ticker} at $${price.toFixed(2)}`,
            metadata: { stock: ticker, shares, price_per_share: price, action: "stock_buy" },
          });
          if (txError) {
            await rollback(async () => {
              await upsertStockHolding(supabase, userId, ticker, -shares, price);
              await adjustWallet(supabase, usdWallet.id, { balance: dollars });
            }, "stock buy ledger");
            throw new Error("Could not record the purchase. No money was moved. Please try again.");
          }
        } else if (action === "sell") {
          const currentShares = Number(await getStockShares(supabase, userId, ticker));
          if (currentShares + EPSILON < shares) throw new Error(`Insufficient ${ticker} shares`);
          await upsertStockHolding(supabase, userId, ticker, -shares, price);
          try {
            await adjustWallet(supabase, usdWallet.id, { balance: dollars });
          } catch (error) {
            await rollback(() => upsertStockHolding(supabase, userId, ticker, shares, price), "stock sell wallet");
            throw error;
          }
          const { error: txError } = await supabase.from("transactions").insert({
            user_id: userId, type: "purchase", amount: dollars, status: "completed",
            description: `Sold ${shares.toFixed(4)} shares of ${ticker} at $${price.toFixed(2)}`,
            metadata: { stock: ticker, shares, price_per_share: price, action: "stock_sell" },
          });
          if (txError) {
            await rollback(async () => {
              await adjustWallet(supabase, usdWallet.id, { balance: -dollars });
              await upsertStockHolding(supabase, userId, ticker, shares, price);
            }, "stock sell ledger");
            throw new Error("Could not record the sale. No money was moved. Please try again.");
          }
        }
        return ok({ success: true });
      }

      case "demo_deposit": {
        const { data: roleRow, error: roleErr } = await supabase
          .from("user_roles")
          .select("role")
          .eq("user_id", userId)
          .eq("role", "admin")
          .maybeSingle();
        if (roleErr || !roleRow) throw new Error("Only an admin can add money to a wallet.");
        const amount = roundAmount(finitePositive(body.amount, "amount"));
        if (amount > 100000) throw new Error("Demo deposits are capped at $100,000");
        const wallet = await getUsdWallet(supabase, userId);
        await adjustWallet(supabase, wallet.id, { balance: amount });
        const method = body.method === "bank" ? "Bank transfer deposit (demo)" : "Card deposit (demo)";
        const { error: txError } = await supabase.from("transactions").insert({
          user_id: userId, type: "deposit", amount, status: "completed", description: method,
        });
        if (txError) {
          await rollback(() => adjustWallet(supabase, wallet.id, { balance: -amount }), "demo_deposit ledger");
          throw new Error("Could not record the deposit. Please try again.");
        }
        return ok({ success: true });
      }

      case "bill_pay": {
        const amount = roundAmount(finitePositive(body.amount, "amount"));
        const name = String(body.biller_name || "bill").slice(0, 80);
        const wallet = await getUsdWallet(supabase, userId);
        if (Number(wallet.balance) + EPSILON < amount) throw new Error("Insufficient balance");
        const cashback = Math.round(amount * 0.01 * 100) / 100;
        await adjustWallet(supabase, wallet.id, { balance: -amount + cashback });
        const { error: txError } = await supabase.from("transactions").insert([
          { user_id: userId, type: "bill_payment", amount: -amount, status: "completed", description: `Bill payment — ${name}` },
          { user_id: userId, type: "cashback", amount: cashback, status: "completed", description: `1% cashback — ${name}` },
        ]);
        if (txError) {
          await rollback(() => adjustWallet(supabase, wallet.id, { balance: amount - cashback }), "bill_pay ledger");
          throw new Error("Could not record the bill payment. No money was moved. Please try again.");
        }
        return ok({ success: true, cashback });
      }

      case "qr_pay": {
        // QR payments carry the payee's @handle (see QRPayments.tsx), so they use
        // the same atomic transfer as "send": the payee is credited, and a payee
        // that cannot be resolved is rejected before any money moves.
        const amount = roundMoney(finitePositive(body.amount, "amount"));
        const recipient = cleanRecipient(body.recipient);
        const idempotencyKey = cleanIdempotencyKey(body.idempotency_key);
        const note = String(body.note || "").slice(0, 140);
        const transactionId = await p2pSend(supabase, {
          sender: userId, recipient, currency: "USD", amount, usdAmount: amount,
          description: `QR Payment to ${recipient}${note ? ` — ${note}` : ""}`,
          idempotencyKey,
        });
        return ok({ success: true, transaction_id: transactionId });
      }

      case "convert": {
        const fromCurrency = String(body.from_currency ?? "").trim().toUpperCase();
        const toCurrency = String(body.to_currency ?? "").trim().toUpperCase();
        const amount = roundAmount(finitePositive(body.amount, "amount"));
        if (!fromCurrency || !toCurrency) throw new Error("Missing from/to currency");
        if (fromCurrency === toCurrency) throw new Error("Currencies must be different");
        const rate = await checkedRate(fromCurrency, toCurrency, Number(body.rate));

        const { data: fromWallet, error: fErr } = await supabase
          .from("wallets")
          .select("*")
          .eq("user_id", userId)
          .eq("currency", fromCurrency)
          .maybeSingle();

        if (fErr) throw new Error(`Wallet lookup failed: ${fErr.message}`);
        if (!fromWallet) throw new Error(`No ${fromCurrency} wallet`);

        // Float-safe: allow tiny rounding drift
        if (Number(fromWallet.balance) + EPSILON < amount) {
          throw new Error(
            `Insufficient ${fromCurrency} balance (have ${Number(fromWallet.balance).toFixed(2)}, need ${amount.toFixed(2)})`,
          );
        }

        const debit = roundAmount(Math.min(amount, Number(fromWallet.balance)));

        let toWallet: { id: string } | null = null;
        {
          const { data } = await supabase
            .from("wallets")
            .select("id")
            .eq("user_id", userId)
            .eq("currency", toCurrency)
            .maybeSingle();
          toWallet = data;
        }
        if (!toWallet) {
          const { data: newWallet, error: cErr } = await supabase
            .from("wallets")
            .insert({ user_id: userId, balance: 0, savings_balance: 0, currency: toCurrency })
            .select("id")
            .maybeSingle();
          if (cErr) throw new Error(`Could not create ${toCurrency} wallet: ${cErr.message}`);
          toWallet = newWallet;
        }
        if (!toWallet) throw new Error(`Could not open ${toCurrency} wallet`);

        const convertedAmount = roundAmount(debit * rate);

        await adjustWallet(supabase, fromWallet.id, { balance: -debit });
        try {
          await adjustWallet(supabase, toWallet.id, { balance: convertedAmount });
        } catch (error) {
          await rollback(() => adjustWallet(supabase, fromWallet.id, { balance: debit }), "convert credit");
          throw error;
        }

        const { error: txError } = await supabase.from("transactions").insert({
          user_id: userId,
          type: "conversion",
          amount: -Math.abs(debit),
          status: "completed",
          description: `Converted ${debit.toFixed(2)} ${fromCurrency} → ${convertedAmount.toFixed(4)} ${toCurrency}`,
          metadata: {
            from: fromCurrency,
            to: toCurrency,
            from_amount: debit,
            to_amount: convertedAmount,
            rate,
          },
        });
        if (txError) {
          await rollback(async () => {
            await adjustWallet(supabase, toWallet.id, { balance: -convertedAmount });
            await adjustWallet(supabase, fromWallet.id, { balance: debit });
          }, "convert ledger");
          throw new Error("Could not record the conversion. No money was moved. Please try again.");
        }

        return ok({ success: true, convertedAmount });
      }

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return new Response(JSON.stringify({ error: message }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 400,
    });
  }
});

function ok(data: Record<string, unknown>) {
  return new Response(JSON.stringify(data), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
    status: 200,
  });
}

function roundMoney(n: number): number {
  const r = Math.round(n * 1e8) / 1e8;
  if (!Number.isFinite(r) || r <= 0) throw new Error("Invalid amount");
  return r;
}

function cleanRecipient(value: unknown): string {
  const r = typeof value === "string" ? value.trim() : "";
  if (!r) throw new Error("Recipient is required");
  if (r.length > 254) throw new Error("Recipient is too long");
  return r;
}

function cleanIdempotencyKey(value: unknown): string {
  const k = typeof value === "string" ? value.trim() : "";
  if (!k || k.length > 128) throw new Error("Missing idempotency key. Please refresh the page and try again.");
  return k;
}

function cleanCurrency(value: unknown): string {
  const c = String(value ?? "USD").trim().toUpperCase();
  if (!/^[A-Z0-9]{2,10}$/.test(c)) throw new Error("Invalid currency");
  return c;
}

// USD value recorded on the ledger rows. Computed from live rates; the client's
// number is only a fallback if rates are unavailable (display only, it never
// affects the wallet balances, which move in the wallet's own currency).
async function usdEquivalent(currency: string, amount: number, clientUsd: unknown): Promise<number> {
  if (currency === "USD") return amount;
  try {
    const rates = await usdPerUnitRates();
    const perUsd = rates[currency];
    if (perUsd && perUsd > 0) return roundMoney(amount / perUsd);
  } catch {
    // fall through to the client value
  }
  const fallback = Number(clientUsd);
  if (Number.isFinite(fallback) && fallback > 0) return roundMoney(fallback);
  throw new Error(`No live rate for ${currency}. Try again in a moment.`);
}

type RpcClient = {
  rpc: (
    fn: string,
    args: Record<string, unknown>,
  ) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;
};

// Error codes raised by public.p2p_send whose message is safe and useful to show.
const P2P_USER_ERROR_CODES = new Set(["22023", "P0002", "23514"]);

async function p2pSend(
  client: unknown,
  t: {
    sender: string;
    recipient: string;
    currency: string;
    amount: number;
    usdAmount: number;
    description: string | null;
    idempotencyKey: string;
  },
): Promise<string> {
  const supabase = client as RpcClient;
  const { data, error } = await supabase.rpc("p2p_send", {
    p_sender: t.sender,
    p_recipient: t.recipient,
    p_currency: t.currency,
    p_amount: t.amount,
    p_usd_amount: t.usdAmount,
    p_description: t.description,
    p_idempotency_key: t.idempotencyKey,
  });
  if (error) {
    if (error.code && P2P_USER_ERROR_CODES.has(error.code)) throw new Error(error.message ?? "Transfer failed");
    console.error("p2p_send failed", error.code, error.message);
    if (error.code === "PGRST202" || /could not find the function/i.test(error.message ?? "")) {
      // Migration not applied yet: nothing was moved.
      throw new Error("Transfers are temporarily unavailable. No money was moved. Please try again later.");
    }
    throw new Error("Transfer failed. No money was moved. Please try again.");
  }
  if (typeof data !== "string" || !data) {
    console.error("p2p_send returned no transaction id", data);
    throw new Error("Transfer could not be confirmed. Please check your activity before retrying.");
  }
  return data;
}

function finitePositive(value: unknown, label: string): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid ${label}`);
  return n;
}

let usdRatesCache: { at: number; rates: Record<string, number> } | null = null;

const COINGECKO_IDS: Record<string, string> = {
  BTC: "bitcoin", ETH: "ethereum", USDT: "tether", BNB: "binancecoin",
  XRP: "ripple", ADA: "cardano", DOGE: "dogecoin", SOL: "solana",
  TRX: "tron", DOT: "polkadot", MATIC: "polygon-ecosystem-token", LTC: "litecoin",
  SHIB: "shiba-inu", AVAX: "avalanche-2", UNI: "uniswap", LINK: "chainlink",
  ATOM: "cosmos", XMR: "monero", ETC: "ethereum-classic", BCH: "bitcoin-cash",
  XLM: "stellar", ALGO: "algorand", FIL: "filecoin", VET: "vechain",
  ICP: "internet-computer", APT: "aptos", HBAR: "hedera-hashgraph",
  NEAR: "near", ARB: "arbitrum", OP: "optimism",
};

async function usdPerUnitRates(): Promise<Record<string, number>> {
  const now = Date.now();
  if (usdRatesCache && now - usdRatesCache.at < 60_000) return usdRatesCache.rates;
  const rates: Record<string, number> = { USD: 1 };
  const fiat = await fetch("https://open.er-api.com/v6/latest/USD");
  if (!fiat.ok) throw new Error("Could not load exchange rates");
  const fiatJson = await fiat.json();
  if (fiatJson?.rates) {
    for (const [code, value] of Object.entries(fiatJson.rates as Record<string, number>)) {
      if (typeof value === "number" && value > 0) rates[code] = value;
    }
  }
  try {
    const ids = Object.values(COINGECKO_IDS).join(",");
    const crypto = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`,
    );
    if (crypto.ok) {
      const data = await crypto.json();
      for (const [code, id] of Object.entries(COINGECKO_IDS)) {
        const usd = data?.[id]?.usd;
        if (typeof usd === "number" && usd > 0) rates[code] = 1 / usd;
      }
    }
  } catch {
    // Fiat rates still work if CoinGecko is down.
  }
  usdRatesCache = { at: now, rates };
  return rates;
}

async function checkedRate(from: string, to: string, clientRate: number): Promise<number> {
  if (!Number.isFinite(clientRate) || clientRate <= 0) throw new Error("Invalid exchange rate");
  const rates = await usdPerUnitRates();
  const fromPerUsd = rates[from];
  const toPerUsd = rates[to];
  if (!fromPerUsd || !toPerUsd) {
    throw new Error(`No live rate for ${from} → ${to}`);
  }
  const live = toPerUsd / fromPerUsd;
  if (Math.abs(clientRate - live) / live > 0.08) {
    throw new Error("Exchange rate is out of date. Refresh and try again.");
  }
  return live;
}

async function liveUsdPrice(code: string, clientPrice: number): Promise<number> {
  const rates = await usdPerUnitRates();
  const perUsd = rates[code];
  if (!perUsd) throw new Error(`No live price for ${code}`);
  const live = 1 / perUsd;
  if (Math.abs(clientPrice - live) / live > 0.08) {
    throw new Error(`${code} price is out of date. Refresh and try again.`);
  }
  return live;
}

async function liveStockPrice(ticker: string, clientPrice: number): Promise<number> {
  const sym = ticker === "BRK.B" ? "BRK-B" : ticker;
  const res = await fetch(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=1d`,
    { headers: { "User-Agent": "Mozilla/5.0 ExoSky/1.0" } },
  );
  if (!res.ok) throw new Error("Could not load stock price");
  const data = await res.json();
  const live = Number(data?.chart?.result?.[0]?.meta?.regularMarketPrice);
  if (!Number.isFinite(live) || live <= 0) throw new Error(`No live price for ${ticker}`);
  if (Math.abs(clientPrice - live) / live > 0.08) {
    throw new Error(`${ticker} price is out of date. Refresh and try again.`);
  }
  return live;
}

// Balances and holdings are read-modify-write in PostgREST, so every mutation
// below uses compare-and-swap on the previous value and retries on conflict.
// That stops two concurrent requests from spending the same balance twice.
const MAX_CAS_ATTEMPTS = 6;
const EPSILON = 1e-8;

function roundAmount(n: number): number {
  const r = Math.round(n * 1e8) / 1e8;
  if (!Number.isFinite(r)) throw new Error("Invalid amount");
  return r;
}

async function rollback(step: () => Promise<unknown>, label: string): Promise<void> {
  try {
    await step();
  } catch (error) {
    console.error(`[wallet-operation] rollback failed (${label}):`, error instanceof Error ? error.message : error);
  }
}

async function getUsdWallet(supabase: SupabaseClient, userId: string) {
  const { data, error } = await supabase
    .from("wallets").select("*").eq("user_id", userId).eq("currency", "USD").maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("USD wallet not found");
  return data;
}

async function adjustWallet(
  supabase: SupabaseClient,
  walletId: string,
  delta: { balance?: number; savings_balance?: number },
): Promise<void> {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const { data: wallet, error } = await supabase
      .from("wallets")
      .select("id, balance, savings_balance")
      .eq("id", walletId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!wallet) throw new Error("Wallet not found");

    const oldBalance = Number(wallet.balance);
    const oldSavings = Number(wallet.savings_balance ?? 0);
    const newBalance = roundAmount(oldBalance + (delta.balance ?? 0));
    const newSavings = roundAmount(oldSavings + (delta.savings_balance ?? 0));
    if (newBalance < -EPSILON || newSavings < -EPSILON) throw new Error("Insufficient balance");

    const { data: updated, error: updateError } = await supabase
      .from("wallets")
      .update({
        balance: Math.max(0, newBalance),
        savings_balance: Math.max(0, newSavings),
        updated_at: new Date().toISOString(),
      })
      .eq("id", walletId)
      .eq("balance", oldBalance)
      .eq("savings_balance", oldSavings)
      .select("id");

    if (updateError) {
      if (/check constraint|balance >= 0|savings_balance >= 0/i.test(updateError.message ?? "")) {
        throw new Error("Insufficient balance");
      }
      throw new Error(updateError.message);
    }
    if (Array.isArray(updated) && updated.length === 1) return;
  }
  throw new Error("Your wallet changed while processing. Please try again.");
}

type HoldingSpec = {
  table: "crypto_holdings" | "stock_holdings";
  codeColumn: "crypto_code" | "ticker";
  amountColumn: "amount" | "shares";
  zeroThreshold: number;
};

const CRYPTO_HOLDING: HoldingSpec = {
  table: "crypto_holdings",
  codeColumn: "crypto_code",
  amountColumn: "amount",
  zeroThreshold: 0.000001,
};

const STOCK_HOLDING: HoldingSpec = {
  table: "stock_holdings",
  codeColumn: "ticker",
  amountColumn: "shares",
  zeroThreshold: 0.0001,
};

async function adjustHolding(
  supabase: SupabaseClient,
  userId: string,
  spec: HoldingSpec,
  code: string,
  delta: number,
  price: number,
): Promise<void> {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const { data: existing, error } = await supabase
      .from(spec.table)
      .select("*")
      .eq("user_id", userId)
      .eq(spec.codeColumn, code)
      .maybeSingle();
    if (error) throw new Error(error.message);

    if (!existing) {
      if (delta < 0) throw new Error(`Insufficient ${code} balance`);
      const { error: insertError } = await supabase.from(spec.table).insert({
        user_id: userId,
        [spec.codeColumn]: code,
        [spec.amountColumn]: roundAmount(delta),
        avg_buy_price: price,
      });
      if (!insertError) return;
      if (insertError.code === "23505") continue;
      throw new Error(insertError.message);
    }

    const current = Number(existing[spec.amountColumn]);
    const next = roundAmount(current + delta);
    if (next < -EPSILON) throw new Error(`Insufficient ${code} balance`);

    if (next <= spec.zeroThreshold) {
      const { data: deleted, error: deleteError } = await supabase
        .from(spec.table)
        .delete()
        .eq("id", existing.id)
        .eq(spec.amountColumn, current)
        .select("id");
      if (deleteError) throw new Error(deleteError.message);
      if (Array.isArray(deleted) && deleted.length === 1) return;
      continue;
    }

    const newAvg = delta > 0
      ? ((Number(existing.avg_buy_price) * current) + (price * delta)) / next
      : Number(existing.avg_buy_price);
    const { data: updated, error: updateError } = await supabase
      .from(spec.table)
      .update({ [spec.amountColumn]: next, avg_buy_price: roundAmount(newAvg) })
      .eq("id", existing.id)
      .eq(spec.amountColumn, current)
      .select("id");
    if (updateError) throw new Error(updateError.message);
    if (Array.isArray(updated) && updated.length === 1) return;
  }
  throw new Error(`Could not update your ${code} holding. Please try again.`);
}

async function upsertCryptoHolding(
  supabase: SupabaseClient,
  userId: string,
  code: string,
  amountDelta: number,
  price: number,
) {
  await adjustHolding(supabase, userId, CRYPTO_HOLDING, code, amountDelta, price);
}

async function getCryptoHolding(supabase: SupabaseClient, userId: string, code: string): Promise<number> {
  const { data, error } = await supabase
    .from("crypto_holdings").select("amount").eq("user_id", userId).eq("crypto_code", code).maybeSingle();
  if (error) throw new Error(error.message);
  return Number(data?.amount ?? 0);
}

async function upsertStockHolding(
  supabase: SupabaseClient,
  userId: string,
  ticker: string,
  sharesDelta: number,
  price: number,
) {
  await adjustHolding(supabase, userId, STOCK_HOLDING, ticker, sharesDelta, price);
}

async function getStockShares(supabase: SupabaseClient, userId: string, ticker: string): Promise<number> {
  const { data, error } = await supabase
    .from("stock_holdings").select("shares").eq("user_id", userId).eq("ticker", ticker).maybeSingle();
  if (error) throw new Error(error.message);
  return Number(data?.shares ?? 0);
}
