#!/bin/bash

# Deploys SeraVault: database, mail and push worker, and app build.

set -e

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

print_status()  { echo -e "${BLUE}[INFO]${NC} $1"; }
print_success() { echo -e "${GREEN}[SUCCESS]${NC} $1"; }
print_warning() { echo -e "${YELLOW}[WARNING]${NC} $1"; }
print_error()   { echo -e "${RED}[ERROR]${NC} $1"; }

check_command() {
  if ! command -v "$1" >/dev/null 2>&1; then
    print_error "$1 is required but not installed."
    exit 1
  fi
}

load_env_file_if_present() {
  local file="$1"
  if [ -f "$file" ]; then
    set -a
    # shellcheck source=/dev/null
    source "$file"
    set +a
    print_status "Loaded $file"
  fi
}

confirm() {
  local message="$1"
  echo
  print_warning "$message"
  read -p "Continue? (y/N): " -n 1 -r
  echo
  if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    print_error "Deployment cancelled."
    exit 1
  fi
}

service="${1:-all}"

case "$service" in
  all|db|functions|secrets|app-build)
    ;;
  -h|--help|help)
    echo "SeraVault deploy script"
    echo
    echo "Usage: ./deploy-supabase.sh [service]"
    echo
    echo "Services:"
    echo "  all        Set secrets, push DB migrations, deploy the worker, build app"
    echo "  db         Push DB migrations only"
    echo "  functions  Deploy the mail and push worker only"
    echo "  secrets    Set Supabase Edge Function secrets only"
    echo "  app-build  Build the app only"
    echo
    echo "Env loading:"
    echo "  .env, then .env.local"
    echo "  If .env.supabase or .env.supabase.local exists, those are used instead"
    exit 0
    ;;
  *)
    print_error "Unknown service: $service"
    print_error "Available services: all, db, functions, secrets, app-build"
    exit 1
    ;;
esac

check_command "supabase"
check_command "node"
check_command "npm"

if [ -f ".env.supabase" ] || [ -f ".env.supabase.local" ]; then
  # If Supabase-specific env files exist, use them exclusively.
  load_env_file_if_present ".env.supabase"
  load_env_file_if_present ".env.supabase.local"
else
  # Backward-compatible fallback for existing setups.
  load_env_file_if_present ".env"
  load_env_file_if_present ".env.local"
fi

SUPABASE_PROJECT_REF="${SUPABASE_PROJECT_REF:-${SUPABASE_PROJECT_REF_PROD:-}}"
if [ -z "$SUPABASE_PROJECT_REF" ]; then
  print_error "SUPABASE_PROJECT_REF or SUPABASE_PROJECT_REF_PROD must be set in env."
  exit 1
fi

set_supabase_secrets() {
  print_status "Setting Supabase secrets for project $SUPABASE_PROJECT_REF..."

  local missing=() var
  for var in WORKER_SECRET VITE_APP_URL MAIL_FROM SUPPORT_EMAIL; do
    if [ -z "${!var}" ] || [[ "${!var}" == your-* ]]; then missing+=("$var"); fi
  done
  [ -n "$SMTP_HOST" ] || [ -n "$RESEND_API_KEY" ] || missing+=("SMTP_HOST (or RESEND_API_KEY)")
  if [ ${#missing[@]} -gt 0 ]; then
    print_error "Missing in your env file (see .env.example):"
    printf '  • %s\n' "${missing[@]}"
    exit 1
  fi
  if [ ${#WORKER_SECRET} -lt 24 ]; then
    print_error "WORKER_SECRET must have at least 24 characters. Make one with: openssl rand -hex 32"
    exit 1
  fi

  # Through a private file, so no secret shows up in the process list.
  local file
  file="$(mktemp)"
  # shellcheck disable=SC2064
  trap "rm -f '$file'" EXIT
  {
    echo "APP_URL=$VITE_APP_URL"
    echo "VAPID_PUBLIC_KEY=$VITE_VAPID_PUBLIC_KEY"
    for var in WORKER_SECRET MAIL_FROM SUPPORT_EMAIL SMTP_HOST SMTP_PORT SMTP_USER SMTP_PASS RESEND_API_KEY VAPID_PRIVATE_KEY VAPID_SUBJECT; do
      if [ -n "${!var}" ]; then echo "$var=\"${!var}\""; fi
    done
  } > "$file"
  supabase secrets set --project-ref "$SUPABASE_PROJECT_REF" --env-file "$file"
  rm -f "$file"
  print_success "Supabase secrets updated"
}

push_migrations() {
  print_status "Pushing migrations to Supabase project $SUPABASE_PROJECT_REF..."
  supabase link --project-ref "$SUPABASE_PROJECT_REF"
  supabase db push --linked
  print_success "Migrations pushed"
}

deploy_functions() {
  print_status "Deploying the mail and push worker to $SUPABASE_PROJECT_REF..."
  node scripts/build-supabase-templates.cjs
  supabase functions deploy vault-worker --no-verify-jwt --project-ref "$SUPABASE_PROJECT_REF"
  # Tell the database where to find it. The header goes through stdin to stay out of the process list.
  if printf 'header = "x-worker-secret: %s"\n' "$WORKER_SECRET" | curl -fsS -K - -X POST --retry 5 --retry-all-errors \
      -H 'content-type: application/json' -d '{"setup":true}' "$VITE_SUPABASE_URL/functions/v1/vault-worker" >/dev/null; then
    print_success "Worker deployed and registered"
  else
    print_error "The worker did not answer. Check WORKER_SECRET and that the migrations are applied, then run this again."
    exit 1
  fi
}

build_app_supabase() {
  print_status "Building the app..."
  node scripts/increment-sw-version.cjs
  npx vite build --mode production
  # Let the app talk to this Supabase only, wherever it is hosted.
  if [ -f dist/_headers ] && [ -n "$VITE_SUPABASE_URL" ]; then
    local url="${VITE_SUPABASE_URL%/}"
    sed -i.bak "s#https://\*\.supabase\.co wss://\*\.supabase\.co#$url ${url/#http/ws}#" dist/_headers && rm -f dist/_headers.bak
  fi
  print_success "Supabase app build complete"
  print_status "Build output is in dist/ (deploy with your host of choice)."
}

confirm "About to run '$service' for Supabase project $SUPABASE_PROJECT_REF."

case "$service" in
  all)
    set_supabase_secrets
    push_migrations
    deploy_functions
    build_app_supabase
    ;;
  db)
    push_migrations
    ;;
  functions)
    deploy_functions
    ;;
  secrets)
    set_supabase_secrets
    ;;
  app-build)
    build_app_supabase
    ;;
esac

print_success "Supabase deployment workflow finished."