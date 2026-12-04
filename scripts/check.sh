#!/usr/bin/env bash
# Every gate of the action: install, formatting, lint, typecheck, tests, the bundle, and that the
# committed dist/ is exactly what the sources build (GitHub runs dist/index.js as committed).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

step() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }

step "install"
pnpm install --frozen-lockfile

step "formatting"
pnpm format:check

step "lint"
pnpm lint

step "typecheck"
pnpm typecheck

step "tests"
pnpm test

step "bundle"
pnpm build

step "dist is current"
if [ -n "$(git status --porcelain -- dist)" ]; then
  git status --short -- dist
  echo "dist/ differs from the sources: run pnpm build and commit dist/" >&2
  exit 1
fi

if command -v gitleaks >/dev/null 2>&1; then
  step "secrets"
  gitleaks git --no-banner --redact .
fi
