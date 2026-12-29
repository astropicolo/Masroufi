-- Masroufi ("مصروفي") — Kitchen Stock & Family Sync Schema, RLS Policies, and RPCs
-- Idempotent migration: safe to run on both fresh and existing Supabase projects.
-- Ensures kitchen stock syncs reliably alongside shopping_list, products (catalog + metadata), and waste_log
-- for the same family_key, while keeping backward compatibility with 4-param upsert_kitchen_sync clients.

-- 1. Core kitchen_sync table (shared family_key for shopping_list, stock, products/catalog/meta, waste_log)
CREATE TABLE IF NOT EXISTS public.kitchen_sync (
  family_key text PRIMARY KEY CHECK (char_length(trim(family_key)) >= 16),
  products jsonb NOT NULL DEFAULT '[]'::jsonb,
  stock jsonb NOT NULL DEFAULT '[]'::jsonb,
  shopping_list jsonb NOT NULL DEFAULT '[]'::jsonb,
  waste_log jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Add dedicated stock column on existing installations that only had products/shopping_list/waste_log
ALTER TABLE public.kitchen_sync
  ADD COLUMN IF NOT EXISTS stock jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Backfill dedicated stock column from wire-tagged _syncKind='stock' entries in products if stock is still empty
UPDATE public.kitchen_sync ks
SET stock = COALESCE(
  (
    SELECT jsonb_agg(elem)
    FROM jsonb_array_elements(ks.products) AS elem
    WHERE jsonb_typeof(ks.products) = 'array'
      AND elem ->> '_syncKind' = 'stock'
  ),
  '[]'::jsonb
)
WHERE jsonb_typeof(ks.products) = 'array'
  AND (ks.stock IS NULL OR ks.stock = '[]'::jsonb)
  AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements(ks.products) AS elem
    WHERE elem ->> '_syncKind' = 'stock'
  );

-- 2. Device FCM push tokens table (matches supabase/functions/send-family-push/index.ts)
CREATE TABLE IF NOT EXISTS public.device_tokens (
  family_key text NOT NULL CHECK (char_length(trim(family_key)) >= 16),
  device_id text NOT NULL,
  role text NOT NULL DEFAULT 'admin',
  fcm_token text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (family_key, device_id)
);

CREATE INDEX IF NOT EXISTS idx_device_tokens_family_key
  ON public.device_tokens (family_key);

-- 3. Scoped family_key helper for Row Level Security
CREATE OR REPLACE FUNCTION public.masroufi_request_family_key()
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
DECLARE
  v_key text;
  v_headers_raw text;
  v_headers jsonb;
BEGIN
  v_key := NULLIF(trim(COALESCE(current_setting('app.family_key', true), '')), '');
  IF v_key IS NOT NULL AND char_length(v_key) >= 16 THEN
    RETURN v_key;
  END IF;

  v_headers_raw := NULLIF(trim(COALESCE(current_setting('request.headers', true), '')), '');
  IF v_headers_raw IS NOT NULL THEN
    BEGIN
      v_headers := v_headers_raw::jsonb;
      v_key := NULLIF(trim(COALESCE(v_headers ->> 'x-family-key', '')), '');
      IF v_key IS NOT NULL AND char_length(v_key) >= 16 THEN
        RETURN v_key;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RETURN NULL;
    END;
  END IF;

  RETURN NULL;
END;
$$;

-- 4. Row Level Security on kitchen_sync (SELECT, INSERT, UPDATE scoped to the same family_key)
ALTER TABLE public.kitchen_sync ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "kitchen_sync_select_by_family_key" ON public.kitchen_sync;
CREATE POLICY "kitchen_sync_select_by_family_key"
  ON public.kitchen_sync
  FOR SELECT
  TO anon, authenticated
  USING (
    char_length(trim(family_key)) >= 16
    AND family_key = public.masroufi_request_family_key()
  );

DROP POLICY IF EXISTS "kitchen_sync_insert_by_family_key" ON public.kitchen_sync;
CREATE POLICY "kitchen_sync_insert_by_family_key"
  ON public.kitchen_sync
  FOR INSERT
  TO anon, authenticated
  WITH CHECK (
    char_length(trim(family_key)) >= 16
    AND family_key = public.masroufi_request_family_key()
  );

DROP POLICY IF EXISTS "kitchen_sync_update_by_family_key" ON public.kitchen_sync;
CREATE POLICY "kitchen_sync_update_by_family_key"
  ON public.kitchen_sync
  FOR UPDATE
  TO anon, authenticated
  USING (
    char_length(trim(family_key)) >= 16
    AND family_key = public.masroufi_request_family_key()
  )
  WITH CHECK (
    char_length(trim(family_key)) >= 16
    AND family_key = public.masroufi_request_family_key()
  );

GRANT SELECT, INSERT, UPDATE ON public.kitchen_sync TO anon, authenticated;

-- 5. Row Level Security on device_tokens (scoped to the same family_key)
ALTER TABLE public.device_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "device_tokens_select_by_family_key" ON public.device_tokens;
CREATE POLICY "device_tokens_select_by_family_key"
  ON public.device_tokens
  FOR SELECT
  TO anon, authenticated
  USING (
    char_length(trim(family_key)) >= 16
    AND family_key = public.masroufi_request_family_key()
  );

DROP POLICY IF EXISTS "device_tokens_insert_by_family_key" ON public.device_tokens;
CREATE POLICY "device_tokens_insert_by_family_key"
  ON public.device_tokens
  FOR INSERT
  TO anon, authenticated
  WITH CHECK (
    char_length(trim(family_key)) >= 16
    AND family_key = public.masroufi_request_family_key()
  );

DROP POLICY IF EXISTS "device_tokens_update_by_family_key" ON public.device_tokens;
CREATE POLICY "device_tokens_update_by_family_key"
  ON public.device_tokens
  FOR UPDATE
  TO anon, authenticated
  USING (
    char_length(trim(family_key)) >= 16
    AND family_key = public.masroufi_request_family_key()
  )
  WITH CHECK (
    char_length(trim(family_key)) >= 16
    AND family_key = public.masroufi_request_family_key()
  );

GRANT SELECT, INSERT, UPDATE ON public.device_tokens TO anon, authenticated;

-- 6. Pull RPC: get_kitchen_sync (returns full products, stock, shopping_list, waste_log, updated_at)
DROP FUNCTION IF EXISTS public.get_kitchen_sync(text);
CREATE OR REPLACE FUNCTION public.get_kitchen_sync(p_family_key text)
RETURNS TABLE (
  family_key text,
  products jsonb,
  stock jsonb,
  shopping_list jsonb,
  waste_log jsonb,
  updated_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_family_key text := trim(COALESCE(p_family_key, ''));
BEGIN
  IF char_length(v_family_key) < 16 THEN
    RETURN;
  END IF;

  PERFORM set_config('app.family_key', v_family_key, true);

  RETURN QUERY
  SELECT
    ks.family_key AS family_key,
    COALESCE(ks.products, '[]'::jsonb) AS products,
    COALESCE(ks.stock, '[]'::jsonb) AS stock,
    COALESCE(ks.shopping_list, '[]'::jsonb) AS shopping_list,
    COALESCE(ks.waste_log, '[]'::jsonb) AS waste_log,
    ks.updated_at AS updated_at
  FROM public.kitchen_sync AS ks
  WHERE ks.family_key = v_family_key;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_kitchen_sync(text) TO anon, authenticated;

-- 7. Push RPC: upsert_kitchen_sync
-- Accepts both 5-param calls (with explicit p_stock) and legacy 4-param calls (p_stock defaults to NULL).
DROP FUNCTION IF EXISTS public.upsert_kitchen_sync(text, jsonb, jsonb, jsonb);
DROP FUNCTION IF EXISTS public.upsert_kitchen_sync(text, jsonb, jsonb, jsonb, jsonb);
CREATE OR REPLACE FUNCTION public.upsert_kitchen_sync(
  p_family_key text,
  p_products jsonb DEFAULT '[]'::jsonb,
  p_shopping_list jsonb DEFAULT '[]'::jsonb,
  p_waste_log jsonb DEFAULT '[]'::jsonb,
  p_stock jsonb DEFAULT NULL
)
RETURNS TABLE (
  family_key text,
  products jsonb,
  stock jsonb,
  shopping_list jsonb,
  waste_log jsonb,
  updated_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_family_key text := trim(COALESCE(p_family_key, ''));
  v_products jsonb := CASE WHEN p_products IS NOT NULL AND jsonb_typeof(p_products) = 'array' THEN p_products ELSE '[]'::jsonb END;
  v_shopping jsonb := CASE WHEN p_shopping_list IS NOT NULL AND jsonb_typeof(p_shopping_list) = 'array' THEN p_shopping_list ELSE '[]'::jsonb END;
  v_waste jsonb := CASE WHEN p_waste_log IS NOT NULL AND jsonb_typeof(p_waste_log) = 'array' THEN p_waste_log ELSE '[]'::jsonb END;
  v_stock jsonb;
  v_has_v2_tags boolean := false;
BEGIN
  IF char_length(v_family_key) < 16 THEN
    RAISE EXCEPTION 'family_key must be at least 16 characters';
  END IF;

  PERFORM set_config('app.family_key', v_family_key, true);

  IF p_stock IS NOT NULL AND jsonb_typeof(p_stock) = 'array' THEN
    v_stock := p_stock;
  ELSE
    SELECT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(v_products) AS elem
      WHERE elem ? '_syncKind'
    ) INTO v_has_v2_tags;

    IF v_has_v2_tags THEN
      SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
      INTO v_stock
      FROM jsonb_array_elements(v_products) AS elem
      WHERE elem ->> '_syncKind' = 'stock';
    ELSE
      SELECT COALESCE(ks.stock, '[]'::jsonb)
      INTO v_stock
      FROM public.kitchen_sync AS ks
      WHERE ks.family_key = v_family_key;
      v_stock := COALESCE(v_stock, '[]'::jsonb);
    END IF;
  END IF;

  RETURN QUERY
  INSERT INTO public.kitchen_sync AS ks (family_key, products, stock, shopping_list, waste_log, updated_at)
  VALUES (v_family_key, v_products, v_stock, v_shopping, v_waste, now())
  ON CONFLICT (family_key) DO UPDATE SET
    products = EXCLUDED.products,
    stock = EXCLUDED.stock,
    shopping_list = EXCLUDED.shopping_list,
    waste_log = EXCLUDED.waste_log,
    updated_at = now()
  RETURNING
    ks.family_key,
    ks.products,
    ks.stock,
    ks.shopping_list,
    ks.waste_log,
    ks.updated_at;
END;
$$;

GRANT EXECUTE ON FUNCTION public.upsert_kitchen_sync(text, jsonb, jsonb, jsonb, jsonb) TO anon, authenticated;

-- 8. Device push token RPC: upsert_device_token
CREATE OR REPLACE FUNCTION public.upsert_device_token(
  p_family_key text,
  p_device_id text,
  p_role text DEFAULT 'admin',
  p_fcm_token text DEFAULT ''
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_family_key text := trim(COALESCE(p_family_key, ''));
  v_device_id text := trim(COALESCE(p_device_id, ''));
  v_role text := CASE WHEN lower(trim(COALESCE(p_role, ''))) = 'kitchen' THEN 'kitchen' ELSE 'admin' END;
  v_token text := trim(COALESCE(p_fcm_token, ''));
BEGIN
  IF char_length(v_family_key) < 16 OR v_device_id = '' OR v_token = '' THEN
    RETURN;
  END IF;

  PERFORM set_config('app.family_key', v_family_key, true);

  INSERT INTO public.device_tokens AS dt (family_key, device_id, role, fcm_token, updated_at)
  VALUES (v_family_key, v_device_id, v_role, v_token, now())
  ON CONFLICT (family_key, device_id) DO UPDATE SET
    role = EXCLUDED.role,
    fcm_token = EXCLUDED.fcm_token,
    updated_at = now();
END;
$$;

GRANT EXECUTE ON FUNCTION public.upsert_device_token(text, text, text, text) TO anon, authenticated;

-- 9. Ensure kitchen_sync is included in Supabase Realtime publication (idempotent)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1
       FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
         AND schemaname = 'public'
         AND tablename = 'kitchen_sync'
     ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.kitchen_sync';
  END IF;
END;
$$;

-- 10. Reload PostgREST schema cache so the updated RPC signature & stock column take effect immediately
NOTIFY pgrst, 'reload schema';
