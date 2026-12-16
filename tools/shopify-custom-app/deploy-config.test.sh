#!/usr/bin/env bash
# Tests for deploy-config.sh against a fake Shopify CLI. Nothing reaches Shopify.
#   bash tools/shopify-custom-app/deploy-config.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/deploy-config.sh"
SOURCE="$HERE/../../shopify-app/shopify.app.production.toml"
ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT
CLIENT="abcdef0123456789abcdef0123456789"
PASS=0; FAIL=0

# The fake CLI logs its arguments and keeps a copy of the config it was given (the script removes its own on exit).
cat > "$ROOT/fake-cli" <<'FAKE'
#!/usr/bin/env bash
echo "$*" >> "$FAKE_LOG"
cfg=""; while [[ $# -gt 0 ]]; do [[ "$1" == "--config" ]] && cfg="$2"; shift; done
cp "shopify.app.${cfg}.toml" "$FAKE_COPY"
echo "fake cli ok"
FAKE
chmod +x "$ROOT/fake-cli"

ok() { PASS=$((PASS+1)); echo "ok   $1"; }
bad() { FAIL=$((FAIL+1)); echo "FAIL $1"; }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

run() { : > "$ROOT/log"; rm -f "$ROOT/copy.toml"
  FAKE_LOG="$ROOT/log" FAKE_COPY="$ROOT/copy.toml" SHOPIFY_CLI_CMD="$ROOT/fake-cli" bash "$SCRIPT" "$@" > "$ROOT/out" 2>&1; echo $? > "$ROOT/code"; }
code() { cat "$ROOT/code"; }
topics() { grep -cE 'topics = \[ "(checkouts/create|checkouts/update|orders/create)" \]' "$ROOT/copy.toml"; }
toml_ok() { python3 -c 'import sys,tomllib; d=tomllib.load(open(sys.argv[1],"rb")); print(" ".join(t for s in d["webhooks"]["subscriptions"] for t in s["topics"]))' "$ROOT/copy.toml"; }

SRC_SUM="$(sha256sum "$SOURCE" | cut -d' ' -f1)"

# 1. The flag adds the three subscriptions, inside [webhooks], on the existing host; the dry run only reads.
run --dry-run --commerce-webhooks "$CLIENT"
check "commerce: exit 0" '[[ "$(code)" == 0 ]]'
check "commerce: three topics" '[[ "$(topics)" == 3 ]]'
check "commerce: uris on the live host" '[[ "$(grep -c "uri = \"https://app.gotcha.co.il/api/connectors/shopify/webhooks/\(checkouts-create\|checkouts-update\|orders-create\)\"" "$ROOT/copy.toml")" == 3 ]]'
check "commerce: valid TOML, topics are webhook subscriptions" 'toml_ok | grep -q "checkouts/create checkouts/update orders/create"'
check "commerce: app/uninstalled still subscribed" 'toml_ok | grep -q "app/uninstalled"'
check "commerce: client_id is the custom app" 'grep -q "^client_id = \"$CLIENT\"$" "$ROOT/copy.toml"'
check "commerce: dry run reads (app info), no deploy" 'grep -q "^app info --config custom-abcdef012345$" "$ROOT/log" && ! grep -q deploy "$ROOT/log"'
check "commerce: says so" 'grep -q "commerce webhooks in this deploy" "$ROOT/out"'
check "rendered config removed after the run" '! ls "$HERE/../../shopify-app"/shopify.app.custom-*.toml >/dev/null 2>&1'
check "official TOML untouched" '[[ "$(sha256sum "$SOURCE" | cut -d" " -f1)" == "$SRC_SUM" ]]'

# 2. Without the flag: no commerce topics.
run --dry-run "$CLIENT"
check "no flag: exit 0" '[[ "$(code)" == 0 ]]'
check "no flag: no commerce topics" '[[ "$(topics)" == 0 ]]'

# 3. With the 12-06 flags too: each still holds.
run --dry-run --no-app-proxy --without-scope read_all_orders --commerce-webhooks "$CLIENT" "GOTCHA Test"
check "combined: exit 0" '[[ "$(code)" == 0 ]]'
check "combined: three topics" '[[ "$(topics)" == 3 ]]'
check "combined: no app proxy" '! grep -q "^\[app_proxy\]" "$ROOT/copy.toml"'
check "combined: read_all_orders left out, read_orders kept" 'grep "^scopes = " "$ROOT/copy.toml" | grep -qv "read_all_orders" && grep "^scopes = " "$ROOT/copy.toml" | grep -q "read_orders"'
check "combined: name set" 'grep -q "^name = \"GOTCHA Test\"$" "$ROOT/copy.toml"'
check "combined: valid TOML" 'toml_ok >/dev/null'

# 4. A real run deploys with --force.
run --commerce-webhooks "$CLIENT"
check "deploy: exit 0" '[[ "$(code)" == 0 ]]'
check "deploy: app deploy --force" 'grep -q "^app deploy --config custom-abcdef012345 --force$" "$ROOT/log"'

# 5. The official app is never a target.
OFFICIAL="$(sed -n 's/^client_id = "\(.*\)"$/\1/p' "$SOURCE" | head -1)"
run --commerce-webhooks "$OFFICIAL"
check "official client id refused (exit 6), CLI never called" '[[ "$(code)" == 6 ]] && [[ ! -s "$ROOT/log" ]]'

# 6. An unknown option still stops.
run --commerce-hooks "$CLIENT"
check "unknown option: exit 2" '[[ "$(code)" == 2 ]]'

echo "passed $PASS, failed $FAIL"
[[ "$FAIL" == 0 ]]
