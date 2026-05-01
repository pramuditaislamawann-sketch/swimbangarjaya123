#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js belum terinstall."
  echo "Install Node.js LTS dulu, lalu jalankan script ini lagi."
  exit 1
fi
if command -v xdg-open >/dev/null 2>&1; then
  xdg-open http://localhost:3000 >/dev/null 2>&1 || true
elif command -v open >/dev/null 2>&1; then
  open http://localhost:3000 >/dev/null 2>&1 || true
fi
node server.js
