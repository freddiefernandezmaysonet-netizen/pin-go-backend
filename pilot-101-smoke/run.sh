#!/usr/bin/env bash
set -euo pipefail
if [[ "${RAILWAY_PROJECT_ID:-}" != 0aabf62e-9ec6-49ae-9eaa-72e865a11987 || "${RAILWAY_ENVIRONMENT_ID:-}" != bbc2c009-b4a8-4f8e-bf8c-3798396399b4 || "${RAILWAY_SERVICE_NAME:-}" != pingo-101-browser-smoke-dec16 ]]; then
 echo 'PILOT_101_SCOPE_DENIED'
 exit 2
fi
root="$PWD"
dbdir="$(mktemp -d /tmp/pingo-101-railway.XXXXXX)"
pid=""
cleanup() {
 if [[ -n "$pid" ]]; then kill -TERM "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
 rm -rf "$dbdir"
}
trap cleanup EXIT
trap 'exit 143' TERM INT
# The platform's service variables cannot point the fixture at another DB or a mail provider.
unset DATABASE_URL RESEND_API_KEY TWILIO_ACCOUNT_SID TWILIO_AUTH_TOKEN TTLOCK_CLIENT_ID TTLOCK_CLIENT_SECRET
bin="$(dirname "$(find /usr/lib/postgresql -path '*/bin/initdb' -type f -print -quit)")"
test -x "$bin/initdb"
port="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
"$bin/initdb" -D "$dbdir/data" -U pingo_lab --auth-local=trust --auth-host=trust --no-locale --encoding=UTF8 >"$dbdir/init.log" 2>&1
"$bin/postgres" -D "$dbdir/data" -p "$port" -h 127.0.0.1 -c 'unix_socket_directories=' >"$dbdir/server.log" 2>&1 &
pid=$!
for i in $(seq 1 40); do "$bin/pg_isready" -h 127.0.0.1 -p "$port" -q && break; sleep 0.2; done
"$bin/createdb" -h 127.0.0.1 -p "$port" -U pingo_lab cleaner_account_test
export DATABASE_URL="postgresql://pingo_lab@127.0.0.1:$port/cleaner_account_test"
export CLEANER_ACCOUNT_TEST_DATABASE_URL="$DATABASE_URL"
cp prisma/schema.prisma "$dbdir/schema.prisma"
prisma="$root/node_modules/.bin/prisma"
"$prisma" db push --skip-generate
for m in 20260907141000_add_enterprise_auth_e2_email_sms_otp 20260916133000_add_enterprise_auth_e4_trusted_session 20261020210000_host_session_policy; do
 "$prisma" db execute --file "prisma/migrations/$m/migration.sql" --url "$DATABASE_URL"
done
"$prisma" db pull --schema "$dbdir/schema.prisma"
python3 pilot-101-smoke/restore-client-defaults.py "$dbdir/schema.prisma"
cp "$dbdir/schema.prisma" prisma/schema.prisma
"$prisma" generate
cp pilot-101-smoke/login.mjs src/auth/fixture-pilot-login.mjs
cp pilot-101-smoke/{portal-web.mjs,portal-client.js} src/auth/
python3 pilot-101-smoke/patch-native-harness.py src/auth/cleaner-login.database.test.ts
python3 pilot-101-smoke/patch-browser-harness.py src/auth/cleaner-login.database.test.ts
python3 pilot-101-smoke/patch-activation-harness.py src/services/cleaner-account.database.test.ts
export PILOT_CERT="$dbdir/cert.pem" PILOT_KEY="$dbdir/key.pem"
openssl req -x509 -nodes -newkey rsa:2048 -keyout "$PILOT_KEY" -out "$PILOT_CERT" -days 1 -subj /CN=localhost -addext 'subjectAltName = IP:127.0.0.1' >/dev/null 2>&1
export NODE_EXTRA_CA_CERTS="$PILOT_CERT" CHROMIUM_PATH=/usr/bin/chromium PLAYWRIGHT_PATH="$root/node_modules/playwright-core" NODE_ENV=test
node --import tsx --test --test-force-exit src/auth/cleaner-login.database.test.ts src/services/cleaner-account.database.test.ts
echo 'PILOT_101_RAILWAY_RESULT {"pass":true,"syntheticMail":true,"loopbackDatabase":true,"noDoorTransport":true}'
