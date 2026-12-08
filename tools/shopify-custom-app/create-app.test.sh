#!/usr/bin/env bash
# Tests for create-app.sh against a fake Shopify CLI and a fake deploy-config.sh. Nothing reaches Shopify.
#   bash tools/shopify-custom-app/create-app.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/create-app.sh"
ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT
SECRET="shpss_fakeSECRETvalue1234567890"
CLIENT="abcdef0123456789abcdef0123456789"
PASS=0; FAIL=0

# The fake CLI: logs its arguments; `app init` makes <path>/<name>/shopify.app.toml; `app env show` prints the env
# lines (coloured, like the CLI). FAKE_INIT_FAIL / FAKE_ENV_FAIL / FAKE_ENV_KEY / FAKE_ENV_SECRET steer it.
cat > "$ROOT/fake-cli" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$FAKE_LOG"
if [[ "$1 $2" == "app init" ]]; then
  [[ -n "${FAKE_INIT_FAIL:-}" ]] && { echo "init exploded"; exit 1; }
  path=""; name=""
  while [[ $# -gt 0 ]]; do case "$1" in --path) path="$2"; shift;; --name) name="$2"; shift;; esac; shift; done
  dir="$path/$(printf '%s' "$name" | tr ' A-Z' '-a-z')"
  mkdir -p "$dir/node_modules/x"
  printf 'client_id = "%s"\nname = "%s"\n' "${FAKE_CLIENT}" "$name" > "$dir/shopify.app.toml"
  echo "init ok"
  exit 0
fi
if [[ "$1 $2 $3" == "app env show" ]]; then
  [[ -n "${FAKE_ENV_FAIL:-}" ]] && { echo "SHOPIFY_API_SECRET=${FAKE_SECRET}"; echo "env failed" >&2; exit 1; }
  printf '\n    \033[32mSHOPIFY_API_KEY\033[39m=%s\n    \033[32mSHOPIFY_API_SECRET\033[39m=%s\n    \033[32mSCOPES\033[39m=read_products\n' "${FAKE_ENV_KEY:-$FAKE_CLIENT}" "${FAKE_ENV_SECRET-$FAKE_SECRET}"
  exit 0
fi
echo "unexpected: $*" >&2; exit 9
EOF
cat > "$ROOT/fake-deploy" <<'EOF'
#!/usr/bin/env bash
echo "deploy $*" >> "$FAKE_LOG"
[[ -n "${FAKE_DEPLOY_FAIL:-}" ]] && exit 1
echo "deployed"
EOF
chmod +x "$ROOT/fake-cli" "$ROOT/fake-deploy"

# run <case> [args...]: one run with a fresh log and output dir; sets RC, OUT (stdout+stderr), LOG, DIR.
run() {
  local c="$1"; shift
  DIR="$ROOT/$c/out"; LOG="$ROOT/$c/log"; mkdir -p "$ROOT/$c"; : > "$LOG"
  OUT="$(env FAKE_LOG="$LOG" FAKE_CLIENT="$CLIENT" FAKE_SECRET="$SECRET" GOTCHA_CUSTOM_APP_DIR="$DIR" \
    SHOPIFY_CLI_CMD="$ROOT/fake-cli" DEPLOY_CONFIG_CMD="$ROOT/fake-deploy" GOTCHA_SKIP_NODE_CHECK=1 \
    HOME="$ROOT/$c/home" "$@" bash "$SCRIPT" "${ARGS[@]}" 2>&1)"; RC=$?
}
ok() { if eval "$2"; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); echo "FAIL: $1"; echo "  rc=$RC"; echo "$OUT" | sed 's/^/  | /' | head -20; fi; }
no_secret() { ! grep -q "$SECRET" <<< "$OUT"; }

ARGS=(bad-shop.example.com "Store"); run bad_shop SHOPIFY_ORG_ID=123
ok "a shop that is not myshopify.com is refused before any CLI call" '[[ $RC == 2 && ! -s $LOG ]]'

ARGS=(store.myshopify.com 'Bad"Name'); run bad_name SHOPIFY_ORG_ID=123
ok "a name with a quote is refused" '[[ $RC == 2 && ! -s $LOG ]]'

ARGS=(store.myshopify.com "A name far too long for Shopify"); run long_name SHOPIFY_ORG_ID=123
ok "a name over 30 characters (with the GOTCHA prefix) is refused" '[[ $RC == 2 && ! -s $LOG ]]'

ARGS=(store.myshopify.com "חנות"); run no_org
ok "no organization id: exit 3, no CLI call" '[[ $RC == 3 && ! -s $LOG ]]'

ARGS=(store.myshopify.com "חנות"); mkdir -p "$ROOT/org_file/home/.config/gotcha"; echo " 4242 " > "$ROOT/org_file/home/.config/gotcha/shopify-org-id"; run org_file
ok "the organization id file is read, and a Hebrew name is accepted" '[[ $RC == 0 ]] && grep -q -- "--organization-id 4242" "$LOG"'

ARGS=(--dry-run store.myshopify.com "Store"); run dry SHOPIFY_ORG_ID=123
ok "dry run: exit 0, no CLI call, no file" '[[ $RC == 0 && ! -s $LOG && ! -e $DIR/store.myshopify.com.env ]]'

ARGS=(Store.MyShopify.com "Store"); run happy SHOPIFY_ORG_ID=123
F="$DIR/store.myshopify.com.env"
ok "happy path: exit 0" '[[ $RC == 0 ]]'
ok "init runs non-interactively: --name, --organization-id, --template none" 'grep -q -- "app init --name GOTCHA Store --organization-id 123 --template none" "$LOG"'
ok "the official config is deployed to the new client id" 'grep -q "deploy $CLIENT GOTCHA Store" "$LOG"'
ok "the credentials file is mode 600 with the id and secret" '[[ $(stat -c %a "$F") == 600 ]] && grep -qx "CLIENT_SECRET=$SECRET" "$F" && grep -qx "CLIENT_ID=$CLIENT" "$F" && grep -qx "SHOP=store.myshopify.com" "$F"'
ok "its directory is mode 700" '[[ $(stat -c %a "$DIR") == 700 ]]'
ok "the secret is never on the terminal" 'no_secret'
ok "the client id and the manual steps are printed" 'grep -q "client id $CLIENT" <<< "$OUT" && grep -q "Generate link" <<< "$OUT"'

ARGS=(store.myshopify.com "Store"); run exists SHOPIFY_ORG_ID=123; mkdir -p "$DIR"; echo "old" > "$DIR/store.myshopify.com.env"; run exists SHOPIFY_ORG_ID=123
ok "an existing credentials file is never overwritten, and nothing is created" '[[ $RC == 5 && ! -s $LOG ]] && grep -qx old "$DIR/store.myshopify.com.env"'

ARGS=(store.myshopify.com "Store"); run init_fail SHOPIFY_ORG_ID=123 FAKE_INIT_FAIL=1
ok "init fails: exit 10, no deploy, no file, the Dev Dashboard hint" '[[ $RC == 10 ]] && ! grep -q "^deploy" "$LOG" && [[ ! -e $DIR/store.myshopify.com.env ]] && grep -q "Dev Dashboard" <<< "$OUT"'

ARGS=(store.myshopify.com "Store"); run deploy_fail SHOPIFY_ORG_ID=123 FAKE_DEPLOY_FAIL=1
ok "deploy fails: exit 11, the credentials still saved, the rerun command printed, no secret shown" '[[ $RC == 11 && -s $DIR/store.myshopify.com.env ]] && grep -q "deploy-config.sh $CLIENT" <<< "$OUT" && no_secret'

ARGS=(store.myshopify.com "Store"); run env_fail SHOPIFY_ORG_ID=123 FAKE_ENV_FAIL=1
ok "env show fails: exit 12, no file, and its output (which held the secret) is not shown" '[[ $RC == 12 && ! -e $DIR/store.myshopify.com.env ]] && no_secret'

ARGS=(store.myshopify.com "Store"); run env_other SHOPIFY_ORG_ID=123 FAKE_ENV_KEY=someotherclientid123
ok "env show for another app: exit 12, nothing saved" '[[ $RC == 12 && ! -e $DIR/store.myshopify.com.env ]] && no_secret'

ARGS=(store.myshopify.com "Store"); run env_nosecret SHOPIFY_ORG_ID=123 FAKE_ENV_SECRET=
ok "no secret in env show: exit 12, nothing saved" '[[ $RC == 12 && ! -e $DIR/store.myshopify.com.env ]]'

ARGS=(store.myshopify.com "Store"); run cleanup SHOPIFY_ORG_ID=123 TMPDIR="$ROOT/cleanup/tmp"
mkdir -p "$ROOT/cleanup/tmp"; run cleanup SHOPIFY_ORG_ID=123 TMPDIR="$ROOT/cleanup/tmp"
ok "the temp directory (scaffold, env show output) is removed" '[[ -z $(ls -A "$ROOT/cleanup/tmp") ]]'

echo "create-app.sh: $PASS passed, $FAIL failed"
[[ $FAIL == 0 ]]
