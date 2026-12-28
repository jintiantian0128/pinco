#!/usr/bin/env bash
set -euo pipefail

backend_dir="$(cd "$(dirname "$0")/.." && pwd)"
timestamp="$(date +%Y%m%d-%H%M%S)"
output="${1:-$backend_dir/pinco-backend-upload-$timestamp-safe.zip}"

cd "$backend_dir"
zip -j "$output" Dockerfile main.py experience.py state_store.py career_taxonomy.py expert_knowledge.py community_seed.py articles.py articles_seed.json ops_metrics.py seeker.py career_loop.py career_service.py career_cases.json ai_careers.json market.py market_admin.py market_auth.py market_seed.json requirements.txt admin_console.html
echo "$output"
