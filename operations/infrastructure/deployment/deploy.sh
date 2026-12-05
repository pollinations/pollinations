#!/usr/bin/env bash

set -euo pipefail

APP_PATH=${1:-}
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../../.." && pwd)

if [[ -z "$APP_PATH" || ! -f "$REPO_ROOT/$APP_PATH/deploy.json" ]]; then
    echo "Usage: operations/infrastructure/deployment/deploy.sh <app-path>" >&2
    exit 1
fi

MANIFEST="$REPO_ROOT/$APP_PATH/deploy.json"
APP_DIR="$REPO_ROOT/$APP_PATH"
APP_NAME=$(basename "$APP_PATH")

field() {
    MANIFEST="$MANIFEST" FIELD="$1" node -e '
        const config = require(process.env.MANIFEST);
        const value = config[process.env.FIELD];
        if (Array.isArray(value)) process.stdout.write(value.join("\n"));
        else if (value !== undefined && value !== null) process.stdout.write(String(value));
    '
}

run_command() {
    local command=$1
    [[ -z "$command" ]] || (cd "$APP_DIR" && bash -c "$command")
}

verify_url() {
    local url=$1
    echo "Verifying $url"
    local result expected="200 "
    [[ -z "$VERIFY_REDIRECT" ]] || expected="301 $VERIFY_REDIRECT"
    for _ in $(seq 1 30); do
        result=$(curl --silent --show-error --output /dev/null \
            --write-out '%{http_code} %{redirect_url}' "$url" || true)
        if [[ "$result" == "$expected" ]]; then
            return
        fi
        sleep 10
    done
    echo "$url did not return HTTP $expected (last: $result)" >&2
    return 1
}

TARGET=$(field target)
INSTALL=$(field install)
BUILD=$(field build)
DEPLOY=$(field deploy)
OUTPUT=$(field output)
SUBDOMAIN=$(field subdomain)
VERIFY_REDIRECT=$(field verify_redirect)

echo "Deploying $APP_PATH ($TARGET)"

run_command "$INSTALL"
run_command "$BUILD"

case "$TARGET" in
    pages)
        OUTPUT=${OUTPUT:-dist}
        SUBDOMAIN=${SUBDOMAIN:-$APP_NAME}
        node "$SCRIPT_DIR/cloudflare-pages.cjs" "$APP_PATH" --phase=origin
        npx wrangler pages deploy "$APP_DIR/$OUTPUT" \
            --project-name="apps-$SUBDOMAIN" \
            --branch=production \
            --commit-dirty=true
        verify_url "https://$SUBDOMAIN.myceli.ai"
        node "$SCRIPT_DIR/cloudflare-pages.cjs" "$APP_PATH" --phase=cutover
        verify_url "https://$SUBDOMAIN.pollinations.ai"
        ;;
    worker)
        [[ -n "$DEPLOY" ]] || { echo "worker target requires deploy" >&2; exit 1; }
        run_command "$DEPLOY"
        if [[ -n "$SUBDOMAIN" ]]; then
            verify_url "https://$SUBDOMAIN.myceli.ai"
            verify_url "https://$SUBDOMAIN.pollinations.ai"
        fi
        ;;
    script)
        [[ -n "$DEPLOY" ]] || { echo "script target requires deploy" >&2; exit 1; }
        run_command "$DEPLOY"
        ;;
    *)
        echo "Unsupported deployment target: $TARGET" >&2
        exit 1
        ;;
esac

while IFS= read -r url || [[ -n "$url" ]]; do
    [[ -z "$url" ]] || verify_url "$url"
done < <(field verify)

echo "Deployment complete: $APP_PATH"
