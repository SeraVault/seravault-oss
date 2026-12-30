#!/bin/bash
# A throwaway local Supabase for the tests, apart from any other on this
# computer: its own name (svtest) and ports (553xx). Needs Docker.
#   tests/supabase/stack.sh start | stop | reset
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="${SUPABASE_TEST_DIR:-${TMPDIR:-/tmp}/seravault-supabase-test}"
CLI="${SUPABASE_CLI:-npx --yes supabase@2}"

prepare() {
  node "$ROOT/scripts/build-supabase-templates.cjs" >/dev/null
  mkdir -p "$WORK/supabase/functions"
  rm -rf "$WORK/supabase/migrations" "$WORK/supabase/functions/vault-worker"
  cp -r "$ROOT/supabase/migrations" "$WORK/supabase/migrations"
  cp -r "$ROOT/supabase/functions/vault-worker" "$WORK/supabase/functions/vault-worker"
  cp -r "$ROOT/supabase/templates" "$WORK/supabase/"
  cp "$ROOT/tests/supabase/test-hooks.sql" "$WORK/supabase/migrations/99990101000000_test_hooks.sql"
  python3 - "$ROOT/supabase/config.toml" "$WORK/supabase/config.toml" <<'PY'
import re, sys
s = open(sys.argv[1]).read()
s = re.sub(r'project_id = .*', 'project_id = "svtest"', s)
for old, new in (('54321', '55321'), ('54322', '55322\nshadow_port = 55320'), ('54323', '55323')):
    s = s.replace('port = ' + old, 'port = ' + new)
s = s.replace('http://localhost:5173', 'http://localhost:5174')
# No OAuth here: it needs real provider accounts.
s = re.sub(r'(\[auth\.external\.\w+\]\nenabled = )true', r'\1false', s)
s += '''
[inbucket]
enabled = true
port = 55324
[edge_runtime]
enabled = true
inspector_port = 55383
[auth.rate_limit]
sign_in_sign_ups = 10000
token_refresh = 10000
token_verifications = 10000
sms_sent = 10000
[auth.sms]
enable_signup = true
enable_confirmations = true
max_frequency = "10ms"
[auth.hook.send_sms]
enabled = true
uri = "pg-functions://postgres/public/test_send_sms"
'''
open(sys.argv[2], 'w').write(s)
PY
  cat > "$WORK/supabase/functions/.env" <<ENV
WORKER_SECRET=local-test-worker-secret-000000
APP_URL=http://localhost:5174
MAIL_FROM=SeraVault <noreply@example.test>
SUPPORT_EMAIL=support@example.test
SMTP_HOST=inbucket
SMTP_PORT=1025
ENV
}

case "${1:-}" in
  start)
    prepare
    # shellcheck disable=SC2086
    (cd "$WORK" && $CLI start -x studio,imgproxy,logflare,vector,supavisor,postgres-meta >"$WORK/start.log" 2>&1) \
      || { grep -vE 'Pull|Download|Verifying' "$WORK/start.log" | tail -30; exit 1; }
    for _ in $(seq 60); do
      curl -sf -X POST http://127.0.0.1:55321/functions/v1/vault-worker \
        -H 'x-worker-secret: local-test-worker-secret-000000' -d '{"setup":true}' >/dev/null && break
      sleep 1
    done
    echo "Local test Supabase is running." ;;
  # shellcheck disable=SC2086
  stop) (cd "$WORK" && $CLI stop --no-backup >/dev/null 2>&1); rm -rf "$WORK"; echo "Stopped." ;;
  reset) "$0" stop; "$0" start ;;
  *) echo "Usage: $0 start | stop | reset"; exit 1 ;;
esac
