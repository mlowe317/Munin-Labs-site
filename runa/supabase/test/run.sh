#!/usr/bin/env bash
# Applies the migration to a throwaway Postgres database and runs the policy checks.
# Usage: supabase/test/run.sh   (needs psql and a reachable server; PG* env vars apply)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
db="runa_policy_test_$$"
createdb "$db"
trap 'dropdb --if-exists "$db"' EXIT
psql -v ON_ERROR_STOP=1 -q -d "$db" -f "$here/supabase_stubs.sql"
psql -v ON_ERROR_STOP=1 -q -d "$db" -f "$here/../migrations/0001_runa_schema.sql"
psql -v ON_ERROR_STOP=1 -q -d "$db" -f "$here/policies_test.sql"
