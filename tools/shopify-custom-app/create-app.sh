#!/usr/bin/env bash
# Create one merchant's Shopify custom app from the terminal (2026-12-06, Omer via the Supervisor).
#
#   tools/shopify-custom-app/create-app.sh [--dry-run] <shop>.myshopify.com <name>
#
# 1. `shopify app init` (CLI 3.93.0: the first version with --organization-id) creates a NEW app named
#    "GOTCHA <name>" in our organization, in a throwaway directory, with no prompt (--name + --organization-id,
#    --template none, stdin closed). Its scaffold also runs npm install inside that temp directory, never in the repo.
# 2. deploy-config.sh deploys the official app's configuration to it (scopes, URLs, webhooks, app proxy, theme
#    extension; CLI 3.89.0 there, unchanged).
# 3. `shopify app env show` reads the client id and secret. They are written ONLY to a mode-600 file,
#    $GOTCHA_CUSTOM_APP_DIR/<shop>.env (default ~/shopify-custom-apps), never to the terminal or a log.
# 4. Prints the client id, the file and the clicks that stay manual.
#
# What no CLI command or API does (checked in the CLI source, 3.89.0 and 3.93.0): custom distribution, the
# store, the install link, the IP allowlist. Those stay in the Dev Dashboard (the printed checklist).
#
# Needs:
#   SHOPIFY_ORG_ID   our organization id (the number in https://dev.shopify.com/dashboard/<id>), or the same in
#                    ~/.config/gotcha/shopify-org-id
#   auth             SHOPIFY_CLI_PARTNERS_TOKEN, or the CLI's saved session on this machine. Without either the CLI
#                    would ask to log in; with stdin closed it fails instead, and the script says so.
#   Node 20.10+      ~/.local/share/node22/bin is put first on PATH when it exists (as deploy-config.sh does).
#
# --dry-run: checks everything that needs no Shopify call and prints the plan. No CLI command runs.
#
# Exit codes: 2 usage, 3 no org id, 4 node, 5 the credentials file exists, 10 init, 11 deploy (the app exists; its
# credentials are still saved), 12 env show.
#
# For the tests only: SHOPIFY_CLI_CMD replaces "npx --yes @shopify/cli@3.93.0", DEPLOY_CONFIG_CMD replaces
# deploy-config.sh, GOTCHA_SKIP_NODE_CHECK=1 skips the Node check.
set -euo pipefail
set +x # never trace: a traced line could carry the secret
# UTF-8 whatever the caller's locale: a Hebrew name is letters, and its length is counted in characters.
export LC_ALL=C.UTF-8

CLI_VERSION="3.93.0"
HERE="$(cd "$(dirname "$0")" && pwd)"

DRY_RUN=0
if [[ "${1:-}" == "--dry-run" ]]; then DRY_RUN=1; shift; fi
SHOP="${1:-}"
NAME_ARG="${2:-}"

usage() { echo "usage: $0 [--dry-run] <shop>.myshopify.com <name>" >&2; exit 2; }
[[ $# -eq 2 ]] || usage

SHOP="$(printf '%s' "$SHOP" | tr 'A-Z' 'a-z')"
if [[ ! "$SHOP" =~ ^[a-z0-9][a-z0-9-]*\.myshopify\.com$ ]]; then
  echo "the shop must be the store's <name>.myshopify.com address, got: $SHOP" >&2
  exit 2
fi
# Letters (any script), digits, spaces and . _ - only: the name goes into a TOML string and a command line.
if [[ -z "${NAME_ARG// /}" ]] || ! printf '%s' "$NAME_ARG" | grep -qP '^[\p{L}\p{N} ._-]+$'; then
  echo "the name may hold letters, digits, spaces and . _ - only, got: $NAME_ARG" >&2
  exit 2
fi
APP_NAME="GOTCHA ${NAME_ARG}"
if (( ${#APP_NAME} > 30 )); then
  echo "\"$APP_NAME\" is ${#APP_NAME} characters; Shopify app names are at most 30" >&2
  exit 2
fi

ORG_ID="${SHOPIFY_ORG_ID:-}"
ORG_FILE="${HOME}/.config/gotcha/shopify-org-id"
if [[ -z "$ORG_ID" && -f "$ORG_FILE" ]]; then ORG_ID="$(tr -d '[:space:]' < "$ORG_FILE")"; fi
if [[ ! "$ORG_ID" =~ ^[0-9]+$ ]]; then
  echo "SHOPIFY_ORG_ID is not set (or not a number). Put our organization id (the number in" >&2
  echo "https://dev.shopify.com/dashboard/<id>) in SHOPIFY_ORG_ID or in $ORG_FILE." >&2
  exit 3
fi

OUT_DIR="${GOTCHA_CUSTOM_APP_DIR:-$HOME/shopify-custom-apps}"
OUT_FILE="$OUT_DIR/${SHOP}.env"
if [[ -e "$OUT_FILE" ]]; then
  echo "refusing: $OUT_FILE already exists (an app was made for this store before). Move it away first." >&2
  exit 5
fi

if [[ "${GOTCHA_SKIP_NODE_CHECK:-}" != "1" ]]; then
  NODE22="${HOME}/.local/share/node22/bin"
  if [[ -x "$NODE22/node" ]]; then export PATH="$NODE22:$PATH"; fi
  if ! command -v node >/dev/null 2>&1 || ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>20||(a===20&&b>=10)?0:1)'; then
    echo "Node 20.10 or later is needed for the Shopify CLI (expected at $NODE22)." >&2
    exit 4
  fi
fi

if [[ -n "${SHOPIFY_CLI_CMD:-}" ]]; then read -r -a CLI <<< "$SHOPIFY_CLI_CMD"; else CLI=(npx --yes "@shopify/cli@${CLI_VERSION}"); fi
if [[ -n "${DEPLOY_CONFIG_CMD:-}" ]]; then read -r -a DEPLOY <<< "$DEPLOY_CONFIG_CMD"; else DEPLOY=("$HERE/deploy-config.sh"); fi
AUTH="the CLI's saved session on this machine"
[[ -n "${SHOPIFY_CLI_PARTNERS_TOKEN:-}" ]] && AUTH="SHOPIFY_CLI_PARTNERS_TOKEN"

echo "shop:          $SHOP"
echo "app name:      $APP_NAME"
echo "organization:  $ORG_ID"
echo "auth:          $AUTH"
echo "credentials:   $OUT_FILE (mode 600)"
if [[ "$DRY_RUN" == "1" ]]; then
  echo
  echo "dry run: nothing created. A real run would:"
  echo "  1. ${CLI[*]} app init --name \"$APP_NAME\" --organization-id $ORG_ID --template none (in a temp directory)"
  echo "  2. ${DEPLOY[*]} <client_id> \"$APP_NAME\""
  echo "  3. ${CLI[*]} app env show, into $OUT_FILE only"
  exit 0
fi

WORK="$(mktemp -d)"
chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT

# 1. Create the app. stdin closed: the CLI never waits on a prompt; it fails instead.
echo
echo "1/3 creating \"$APP_NAME\" in organization $ORG_ID (CLI $CLI_VERSION)..."
if ! ( cd "$WORK" && "${CLI[@]}" app init --name "$APP_NAME" --organization-id "$ORG_ID" --template none --package-manager npm --path "$WORK" < /dev/null > "$WORK/init.log" 2>&1 ); then
  echo "app init failed. Its last lines:" >&2
  tail -n 20 "$WORK/init.log" >&2 || true
  echo "If it got as far as creating the app, \"$APP_NAME\" is in the Dev Dashboard: delete it there before running again." >&2
  exit 10
fi
TOML="$(find "$WORK" -mindepth 2 -maxdepth 3 -name shopify.app.toml -not -path '*/node_modules/*' | head -1)"
CLIENT_ID="$( [[ -n "$TOML" ]] && sed -n 's/^client_id = "\(.*\)"$/\1/p' "$TOML" | head -1 || true)"
if [[ ! "$CLIENT_ID" =~ ^[A-Za-z0-9_-]{8,128}$ ]]; then
  echo "app init finished but no client_id was found in its shopify.app.toml." >&2
  echo "Check the Dev Dashboard for \"$APP_NAME\" (delete it there before running again)." >&2
  exit 10
fi
APP_DIR="$(dirname "$TOML")"
echo "    created: client id $CLIENT_ID"

# 2. The official configuration.
echo "2/3 deploying the official configuration..."
DEPLOY_FAILED=0
if ! "${DEPLOY[@]}" "$CLIENT_ID" "$APP_NAME" < /dev/null; then
  DEPLOY_FAILED=1
  echo "deploy-config.sh failed. The app exists; its credentials are still saved below." >&2
fi

# 3. The credentials, into the 600 file only. The env show output holds the secret: it stays in $WORK (700, removed
#    on exit) and is never printed, even on a failure.
echo "3/3 reading the client secret into $OUT_FILE..."
if ! ( cd "$APP_DIR" && "${CLI[@]}" app env show --path "$APP_DIR" < /dev/null > "$WORK/env.out" 2> "$WORK/env.err" ); then
  echo "app env show failed (its output is not shown: it may hold the secret)." >&2
  echo "Read the secret in the Dev Dashboard (app \"$APP_NAME\", client id $CLIENT_ID)." >&2
  exit 12
fi
strip() { sed -e 's/\x1b\[[0-9;]*m//g' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'; }
KEY="$(strip < "$WORK/env.out" | sed -n 's/^SHOPIFY_API_KEY=//p' | head -1)"
SECRET="$(strip < "$WORK/env.out" | sed -n 's/^SHOPIFY_API_SECRET=//p' | head -1)"
if [[ "$KEY" != "$CLIENT_ID" ]]; then
  echo "app env show answered for another app (its key is not $CLIENT_ID). Nothing saved." >&2
  exit 12
fi
if [[ ! "$SECRET" =~ ^[A-Za-z0-9_-]{8,256}$ ]]; then
  echo "app env show gave no usable client secret. Nothing saved; read it in the Dev Dashboard." >&2
  exit 12
fi

mkdir -p "$OUT_DIR"
chmod 700 "$OUT_DIR"
(
  umask 077
  set -o noclobber
  {
    printf 'SHOP=%s\n' "$SHOP"
    printf 'APP_NAME=%q\n' "$APP_NAME"
    printf 'CLIENT_ID=%s\n' "$CLIENT_ID"
    printf 'CLIENT_SECRET=%s\n' "$SECRET"
    printf 'CREATED_AT=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } > "$OUT_FILE"
)
chmod 600 "$OUT_FILE"
unset SECRET

cat <<EOF

Done: "$APP_NAME", client id $CLIENT_ID.
The client id and secret are in $OUT_FILE (mode 600). The secret is not shown here.

Still by hand:
  1. Dev Dashboard, app "$APP_NAME": Distribution > Custom distribution > store $SHOP > Generate link.
     The app is locked to that store from here on, so check the address first. Copy the install link.
  2. REQUIRED (Shopify, since 2026-11-20; no CLI or TOML setting exists, checked CLI 3.93): Dev Dashboard,
     app "$APP_NAME": Settings > IP allowlist > Manage > add 51.84.227.95 (prod egress) > Enforce ON > Save.
     Without it the merchant's install fails with "IP allowlist required".
  3. GOTCHA console: create the organization with its Shopify custom app (or "new link" on an existing one).
     Paste the client id and secret from $OUT_FILE, and the install link.
  4. Delete $OUT_FILE (or move it to the vault).
EOF
if [[ "$DEPLOY_FAILED" == "1" ]]; then
  echo
  echo "BEFORE step 1: the configuration was NOT deployed. Run: $HERE/deploy-config.sh $CLIENT_ID \"$APP_NAME\"" >&2
  exit 11
fi
