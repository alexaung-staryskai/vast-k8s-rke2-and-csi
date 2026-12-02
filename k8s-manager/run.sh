#!/usr/bin/env bash
# Starts k8s-manager on http://127.0.0.1:58080 (or PORT). It listens on this computer only.
set -euo pipefail
cd "$(dirname "$0")"
PORT=${PORT:-58080}
command -v python3 >/dev/null || { echo "python3 is needed (3.10 or later)" >&2; exit 1; }
python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))' || { echo "python3 3.10 or later is needed" >&2; exit 1; }
if [ ! -x .venv/bin/python ]; then
  echo "creating .venv"; python3 -m venv .venv
fi
if ! .venv/bin/python -I -c 'import fastapi, uvicorn, kubernetes, vastpy, multipart' 2>/dev/null || [ requirements.txt -nt .venv/.installed ]; then
  echo "installing packages"; .venv/bin/pip install -q -r requirements.txt && touch .venv/.installed
fi
umask 077; mkdir -p profiles
echo "k8s-manager: open http://127.0.0.1:$PORT   (Ctrl-C to stop; passwords and tokens are forgotten on stop)"
exec .venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port "$PORT" --log-level warning
