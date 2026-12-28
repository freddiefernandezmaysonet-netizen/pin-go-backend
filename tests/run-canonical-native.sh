#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
bin="${PG_BIN_DIR:-$(pg_config --bindir)}"
[[ -x "$bin/initdb" && -x "$bin/postgres" ]] || { echo "Install PostgreSQL or provide PG_BIN_DIR" >&2; exit 2; }
prisma="$(pwd)/node_modules/.bin/prisma"
pgroot=$(mktemp -d /tmp/manual-pay-canonical.XXXXXX)
port=$(python -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
pid=""
cleanup(){ if [ -n "$pid" ];then kill -TERM "$pid" 2>/dev/null||true;wait "$pid" 2>/dev/null||true;fi;rm -rf "$pgroot"; }
trap cleanup EXIT
if ! "$bin/initdb" -D "$pgroot/data" -U pingo_lab --auth=trust --no-locale --encoding=UTF8 >"$pgroot/init.log" 2>&1; then cat "$pgroot/init.log";exit 1;fi
"$bin/postgres" -D "$pgroot/data" -p "$port" -h 127.0.0.1 -c 'unix_socket_directories=' >"$pgroot/server.log" 2>&1 &
pid=$!
python - "$port" <<'PY'
import socket,sys,time
for _ in range(50):
    try:
        with socket.create_connection(("127.0.0.1",int(sys.argv[1])),0.3):break
    except OSError:time.sleep(.1)
else:raise SystemExit("fixture unavailable")
PY
base="postgresql://pingo_lab@127.0.0.1:$port"
printf 'CREATE DATABASE manual_payment_canonical;\n' | "$prisma" db execute --stdin --url "$base/postgres"
export DATABASE_URL="$base/manual_payment_canonical"
export STRIPE_SECRET_KEY=sk_test_fixture_not_a_real_key
export RESEND_API_KEY=re_fixture_not_a_real_key
"$prisma" db push --skip-generate --schema prisma
"$prisma" db execute --file prisma/migrations/20261223000000_manual_reservation_payment/migration.sql --url "$DATABASE_URL"
node --import tsx --test --test-concurrency=1 tests/manual-payment-canonical.db.test.ts
