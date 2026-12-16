#!/usr/bin/env bash
# Deploy the official GOTCHA Shopify app's configuration to a per-merchant custom distribution app
# (2026-11-22, Omer, path A, step 3).
#
#   tools/shopify-custom-app/deploy-config.sh [--dry-run] [--no-app-proxy] [--commerce-webhooks] [--without-scope <scope>]... <client_id> [app_name]
#
# Renders shopify-app/shopify.app.production.toml with this app's client_id (and an optional name) into
# a temporary config next to it (the CLI reads configs from the app directory, and the theme app extension
# under shopify-app/extensions is deployed with it), then runs
#   npx @shopify/cli@3.89.0 app deploy --config <name> --force
# and removes the temporary config. Scopes, application_url, redirect_urls, webhooks, embedded=false and
# the app proxy are exactly the official app's.
#
# --dry-run: renders the config and runs `app info --config <name>` (read-only) instead of deploying.
#
# --no-app-proxy (2026-12-06): leaves the [app_proxy] section out of the rendered config. Shopify now refuses a NEW
# app version that has an app proxy unless it requests write_app_proxy ("Version couldn't be created. This app has an
# app proxy, so it must request `write_app_proxy`"). Without the proxy the storefront chat works anonymously: the
# widget's /apps/gotcha-chat/identity call fails and it carries on with no logged-in customer (bootstrap fetchIdentity).
# Deploy again without this flag once write_app_proxy is in the scopes and in our OAuth request.
#
# --without-scope <scope> (repeatable, 2026-12-06): leaves one scope out of [access_scopes]. A new app has no approval
# for a protected scope yet ("Version couldn't be created. app_access. Validation errors: scopes: read_all_orders"):
# request it in the app's API access page, then deploy again without this flag.
#
# --commerce-webhooks (2026-12-16, abandoned carts): adds checkouts/create, checkouts/update and orders/create to the
# rendered config ONLY (the official app's TOML is untouched). Those topics carry protected customer data: request
# Protected customer data access on the app (Dev Dashboard, Settings, Access requests) BEFORE deploying with this flag.
# The routes are live in ai (services/ai/src/routes/shopify-webhooks.ts) and verify with the custom app's own secret.
#
# Auth: SHOPIFY_CLI_PARTNERS_TOKEN when it is set (a Partner Dashboard CLI token; NOT our
# SHOPIFY_PARTNER_API_TOKEN); otherwise the CLI's saved session on this machine (a person who ran
# `shopify auth login` once). Without either the CLI asks to log in.
#
# Node: the CLI needs Node 20.10 or later. ~/.local/share/node22/bin is put first on PATH when it exists;
# an older node is refused with a clear message.
#
# What stays manual in the Dev Dashboard: distribution custom, the store, the install link, the IP
# allowlist. Then paste the client id, the secret and the link in the console.
set -euo pipefail

CLI_VERSION="3.89.0"
# For the tests only: SHOPIFY_CLI_CMD replaces "npx --yes @shopify/cli@3.89.0".
CLI_CMD="${SHOPIFY_CLI_CMD:-npx --yes @shopify/cli@${CLI_VERSION}}"
DRY_RUN=0
NO_PROXY=0
COMMERCE_HOOKS=0
WITHOUT_SCOPES=()
while [[ "${1:-}" == --* ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --no-app-proxy) NO_PROXY=1 ;;
    --commerce-webhooks) COMMERCE_HOOKS=1 ;;
    --without-scope)
      shift
      if [[ ! "${1:-}" =~ ^[a-z_]{3,80}$ ]]; then echo "--without-scope needs a scope name, got: ${1:-}" >&2; exit 2; fi
      WITHOUT_SCOPES+=("$1") ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
CLIENT_ID="${1:-}"
APP_NAME="${2:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$(cd "$HERE/../../shopify-app" && pwd)"
SOURCE="$APP_DIR/shopify.app.production.toml"

if [[ ! "$CLIENT_ID" =~ ^[A-Za-z0-9_-]{8,128}$ ]]; then
  echo "usage: $0 [--dry-run] <client_id> [app_name]   (client_id: letters, digits, _ or -)" >&2
  exit 2
fi

# Node 20.10 or later: the CLI refuses older ones.
NODE22="${HOME}/.local/share/node22/bin"
if [[ -x "$NODE22/node" ]]; then export PATH="$NODE22:$PATH"; fi
if ! command -v node >/dev/null 2>&1 || ! command -v npx >/dev/null 2>&1; then
  echo "node and npx are needed (Node 20.10 or later; expected at $NODE22)." >&2
  exit 4
fi
NODE_VERSION="$(node -p 'process.versions.node')"
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>20||(a===20&&b>=10)?0:1)'; then
  echo "Node $NODE_VERSION is too old for the Shopify CLI: Node 20.10 or later is needed (put Node 22 at $NODE22)." >&2
  exit 4
fi

if [[ -n "${SHOPIFY_CLI_PARTNERS_TOKEN:-}" ]]; then
  echo "auth: SHOPIFY_CLI_PARTNERS_TOKEN"
else
  echo "auth: the Shopify CLI's saved session on this machine (no SHOPIFY_CLI_PARTNERS_TOKEN set)"
fi

if [[ ! -f "$SOURCE" ]]; then
  echo "missing $SOURCE" >&2
  exit 5
fi
OFFICIAL_ID="$(sed -n 's/^client_id = "\(.*\)"$/\1/p' "$SOURCE" | head -1)"
if [[ "$CLIENT_ID" == "$OFFICIAL_ID" ]]; then
  echo "refusing: $CLIENT_ID is the official app's client id." >&2
  exit 6
fi

CONFIG_NAME="custom-${CLIENT_ID:0:12}"
TARGET="$APP_DIR/shopify.app.${CONFIG_NAME}.toml"
trap 'rm -f "$TARGET"' EXIT

# Only the identity lines change: client_id, and the name when one is given.
sed -e "s/^client_id = \".*\"$/client_id = \"${CLIENT_ID}\"/" "$SOURCE" > "$TARGET"
if [[ -n "$APP_NAME" ]]; then
  ESCAPED_NAME="$(printf '%s' "$APP_NAME" | sed 's/[\/&"]/\\&/g')"
  sed -i -e "s/^name = \".*\"$/name = \"${ESCAPED_NAME}\"/" "$TARGET"
fi
if [[ "$NO_PROXY" == "1" ]]; then
  # From the [app_proxy] header to the next section header (or the end of the file).
  awk 'BEGIN{skip=0} /^\[app_proxy\][[:space:]]*$/{skip=1; next} skip && /^\[/{skip=0} !skip' "$TARGET" > "$TARGET.tmp" && mv "$TARGET.tmp" "$TARGET"
  if grep -q '^\[app_proxy\]' "$TARGET" || grep -q '^subpath = "gotcha-chat"' "$TARGET"; then
    echo "rendering failed: the app proxy is still in $TARGET" >&2
    exit 7
  fi
  echo "no app proxy in this deploy (--no-app-proxy): the storefront chat runs without the logged-in customer"
fi
for SC in "${WITHOUT_SCOPES[@]}"; do
  # One scope out of the scopes line: as an item of the comma list, wherever it stands.
  sed -i -E "/^scopes = \"/{s/\"${SC},/\"/; s/,${SC}\"/\"/; s/,${SC},/,/; s/\"${SC}\"/\"\"/}" "$TARGET"
  if grep -E "^scopes = " "$TARGET" | grep -qE "[\",]${SC}[\",]"; then
    echo "rendering failed: ${SC} is still in the scopes of $TARGET" >&2
    exit 7
  fi
  echo "scope left out of this deploy (--without-scope): ${SC}"
done
if [[ "$COMMERCE_HOOKS" == "1" ]]; then
  # The three subscriptions go right before [webhooks.privacy_compliance], inside the [webhooks] block, with the same
  # host as the existing subscriptions.
  HOOK_BASE="$(sed -n 's|^ *uri = "\(https://[^/]*/api/connectors/shopify/webhooks\)/app-uninstalled"$|\1|p' "$TARGET" | head -1)"
  if [[ -z "$HOOK_BASE" ]] || ! grep -qE '^ *\[webhooks\.privacy_compliance\]' "$TARGET"; then
    echo "rendering failed: no app-uninstalled subscription or privacy_compliance section to place the commerce webhooks by" >&2
    exit 7
  fi
  if grep -qE 'topics = \[ *"(checkouts/create|checkouts/update|orders/create)"' "$TARGET"; then
    echo "rendering failed: the config already subscribes a commerce topic" >&2
    exit 7
  fi
  awk -v base="$HOOK_BASE" '
    /^ *\[webhooks\.privacy_compliance\]/ && !done {
      n = split("checkouts/create checkouts-create checkouts/update checkouts-update orders/create orders-create", a, " ")
      for (i = 1; i < n; i += 2) printf "  [[webhooks.subscriptions]]\n  topics = [ \"%s\" ]\n  uri = \"%s/%s\"\n\n", a[i], base, a[i+1]
      done = 1
    }
    { print }' "$TARGET" > "$TARGET.tmp" && mv "$TARGET.tmp" "$TARGET"
  if [[ "$(grep -cE 'topics = \[ "(checkouts/create|checkouts/update|orders/create)" \]' "$TARGET")" != "3" ]]; then
    echo "rendering failed: the commerce webhooks are not in $TARGET" >&2
    exit 7
  fi
  echo "commerce webhooks in this deploy (--commerce-webhooks): checkouts/create, checkouts/update, orders/create -> ${HOOK_BASE}"
fi
if ! grep -q "^client_id = \"${CLIENT_ID}\"$" "$TARGET"; then
  echo "rendering failed: client_id not set in $TARGET" >&2
  exit 7
fi

cd "$APP_DIR"
if [[ "$DRY_RUN" == "1" ]]; then
  echo "dry run: rendered $TARGET (Node $NODE_VERSION); reading the app, nothing deployed"
  $CLI_CMD app info --config "$CONFIG_NAME"
  exit 0
fi
echo "deploying the official config to client_id ${CLIENT_ID} (config ${CONFIG_NAME}, Node $NODE_VERSION)"
$CLI_CMD app deploy --config "$CONFIG_NAME" --force
