#!/usr/bin/env bash
# Applies every numbered SQL migration in order to the database named by
# DATABASE_URL. Each migration is additive and safe to apply twice (README,
# docs/CONTRACT.md section 7), so a re-run changes nothing. The URL is never
# printed. Run from the repository root; used by .github/workflows/release.yml.
set -euo pipefail

url="${DATABASE_URL:-}"
case "$url" in
  postgres://*|postgresql://*) ;;
  *)
    echo "DATABASE_URL is missing or not a postgres address." >&2
    exit 2
    ;;
esac

if ! command -v psql >/dev/null 2>&1; then
  echo "psql is not installed." >&2
  exit 2
fi

shopt -s nullglob
migrations=(supabase/migrations/[0-9][0-9][0-9][0-9]_*.sql)
if [ "${#migrations[@]}" -eq 0 ]; then
  echo "No numbered migrations found under supabase/migrations/." >&2
  exit 1
fi

for file in "${migrations[@]}"; do
  echo "Applying $file"
  psql "$url" -v ON_ERROR_STOP=1 --no-psqlrc --single-transaction -f "$file"
done
echo "Applied ${#migrations[@]} migration file(s)."
