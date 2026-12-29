-- Masroufi ("مصروفي") — Fix SQLSTATE 42702 ambiguous column references in sync RPCs
-- Idempotent incremental migration: safe to apply directly to existing Supabase databases
-- without modifying or deleting any existing data.
--
-- Root cause:
--   In PL/pgSQL functions using RETURNS TABLE (...), output column names become OUT variables
--   in function scope. In public.upsert_kitchen_sync, ON CONFLICT (family_key) collided with the
--   RETURNS TABLE output variable `family_key`, raising HTTP 400 / SQLSTATE 42702.
--   Adding `#variable_conflict use_column` while keeping all parameters prefixed `p_*`, local
--   variables prefixed `v_*`, explicit table aliases (`ks`, `dt`), `EXCLUDED.*`, and qualified
--   RETURNING columns resolves the ambiguity cleanly while preserving PostgREST JSON keys and
--   legacy table column order compatibility.

BEGIN;

-- Safe no-op guard for older installations missing the dedicated stock column
ALTER TABLE IF EXISTS public.kitchen_sync
  ADD COLUMN IF NOT EXISTS stock jsonb NOT NULL DEFAULT '[]'::jsonb;

-- 1. Pull RPC: get_kitchen_sync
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

-- 2. Push RPC: upsert_kitchen_sync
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

-- 3. Device push token RPC: upsert_device_token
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

-- 4. Reload PostgREST schema cache so the updated RPC definitions take effect immediately
NOTIFY pgrst, 'reload schema';

COMMIT;
