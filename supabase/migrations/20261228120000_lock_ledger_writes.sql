-- Ledger rows are written only by the wallet-operation edge function (service role)
-- and by database triggers. Signed-in browsers must not be able to fabricate
-- transactions, which would corrupt activity, analytics and statements.
DROP POLICY IF EXISTS "Users can insert own transactions (restricted)" ON public.transactions;
DROP POLICY IF EXISTS "Users can insert own transactions" ON public.transactions;

-- Referrals are recorded by the redeem-referral edge function (service role).
-- Users keep read access to their own rows via the existing SELECT policy.
DROP POLICY IF EXISTS "Users can insert referrals" ON public.referrals;
DROP POLICY IF EXISTS "Users can update own referrals" ON public.referrals;
