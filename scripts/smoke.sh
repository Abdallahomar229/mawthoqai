#!/usr/bin/env bash
# Quick post-deploy check. Usage: scripts/smoke.sh [base_url]   (default http://127.0.0.1:3101)
B="${1:-http://127.0.0.1:3101}"; fail=0
check() { # path expected_code [must_contain]
  local body code; body=$(curl -s -m 15 -w '\n%{http_code}' "$B$1"); code="${body##*$'\n'}"; body="${body%$'\n'*}"
  if [ "$code" != "$2" ] || { [ -n "$3" ] && ! grep -q -- "$3" <<<"$body"; }; then echo "FAIL $1 ($code)"; fail=1; else echo "ok   $1"; fi
}
check /healthz 200 ok
check / 200 'audit-form'
check /en 200 'audit-form'
check / 200 'application/ld+json'
check /subscribe?plan=starter 200 'pp-email'
check '/subscribe?plan=growth&cycle=year' 200 '5990'
check /blog 200
check /terms 200
check /sitemap.xml 200 '<urlset'
check /robots.txt 200 'Sitemap'
check /llms.txt 200
code=$(curl -s -o /dev/null -w "%{http_code}" -m 10 "$B/og.png"); [ "$code" = 200 ] && echo "ok   /og.png" || { echo "FAIL /og.png ($code)"; fail=1; }
check /login 200
check /thanks 200
check /app 302
check /admin 302
check /no-such-page 404
code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 -X POST "$B/api/audit" -H 'Content-Type: application/json' -d '{"brand":"","email":"x"}')
[ "$code" = 400 ] && echo "ok   POST /api/audit validation" || { echo "FAIL POST /api/audit ($code)"; fail=1; }
[ $fail = 0 ] && echo "ALL OK" || echo "SOME CHECKS FAILED"; exit $fail
