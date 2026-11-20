#!/usr/bin/env bash
# Starts a THROWAWAY copy of the service to look at the Christmas pages while the product
# is switched off in production: its own directory, an empty database, the public test
# mnemonic ("abandon … about" — never fund its addresses), no .env, no Telegram, no
# BlockCypher token, no phoenixd, no Stripe. Port 3999.
#
#   tools/christmas_demo.sh start [tree]   # tree defaults to the directory above tools/
#   tools/christmas_demo.sh stop
#
# From another machine:  ssh -N -L 3999:localhost:3999 <this host>   then  http://localhost:3999/christmas
# The operator's page is http://localhost:3999/admin/gifts.html, password "demo-admin-password".
# Payments cannot arrive here. To see a later state, edit the demo database by hand.
set -euo pipefail
DEMO="$HOME/sw_christmas_demo"
PORT=3999
pid_on_port() { ss -ltnp 2>/dev/null | grep ":$PORT " | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1; }
stop() {
    local pid; pid=$(pid_on_port)
    [ -n "$pid" ] || { echo "nothing is listening on $PORT"; return 0; }
    # Only ever our own instance: a process on this port that runs from somewhere else is left alone.
    [ "$(readlink "/proc/$pid/cwd")" = "$DEMO/backend" ] || { echo "port $PORT belongs to another process ($pid); not touching it"; return 1; }
    kill "$pid"; echo "demo stopped"
}
case "${1:-}" in
  stop) stop ;;
  start)
    TREE="${2:-$(cd "$(dirname "$0")/.." && pwd)}"
    LIVE_MODULES="$HOME/webseiten/op_returner/backend/node_modules"
    stop || exit 1
    mkdir -p "$DEMO"
    rsync -a --delete --exclude ".git" --exclude "node_modules" --exclude ".env*" --exclude "backend/data" "$TREE/" "$DEMO/"
    [ -e "$DEMO/backend/node_modules" ] || ln -s "$LIVE_MODULES" "$DEMO/backend/node_modules"
    cd "$DEMO/backend"
    MNEMONIC="abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about" \
    WEBHOOK_RECEIVER_BASE_URL="http://localhost:$PORT" ADMIN_PASSWORD="demo-admin-password" API_KEY="demo-key" \
    NOTIFY_ENABLED=false PORT=$PORT CHRISTMAS_ENABLED=true GIFT_CODE_SECRET="demo-secret-demo-secret-demo-secret-0123456789" \
    nohup node server.js > /tmp/christmas_demo.log 2>&1 &
    sleep 5
    curl -s -o /dev/null -w "shop: %{http_code}\n" "http://localhost:$PORT/christmas"
    echo "log: /tmp/christmas_demo.log" ;;
  *) echo "usage: $0 start [tree] | stop"; exit 2 ;;
esac
