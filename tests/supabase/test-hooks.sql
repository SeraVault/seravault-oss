-- Only in the local test stack: keep texted codes so the tests can read them.
CREATE TABLE sv.test_sms (phone TEXT, code TEXT, at TIMESTAMPTZ DEFAULT clock_timestamp());
CREATE FUNCTION public.test_send_sms(event JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, pg_temp AS $$
BEGIN
  -- user.phone is still empty while a number is being added.
  INSERT INTO test_sms (phone, code) VALUES (
    '+' || ltrim(coalesce(nullif(event#>>'{sms,phone}', ''), nullif(event#>>'{user,new_phone}', ''), event#>>'{user,phone}'), '+'), event#>>'{sms,otp}');
  RETURN '{}';
END $$;
REVOKE ALL ON FUNCTION public.test_send_sms(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.test_send_sms(JSONB) TO supabase_auth_admin;
