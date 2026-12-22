#!/bin/bash
# Sync the Bulb Chat stack from this repo onto a provisioned VM.
# Secrets and runtime state are never touched.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="/srv/bulb-chat/deploy-backup-$STAMP"

mkdir -p "$BACKUP"
for f in /usr/local/bin/bulb*; do
  [ -f "$f" ] && cp -a "$f" "$BACKUP/$(basename "$f")" || true
done
for f in /srv/bulb-chat/router/router.mjs /srv/bulb-chat/router/admin.mjs \
         /srv/bulb-chat/router/AGENTS.template.md /srv/bulb-chat/router/connected-apps-SKILL.md \
         /srv/bulb-chat/router/responsibilities.md; do
  [ -f "$f" ] && cp -a "$f" "$BACKUP/router-$(basename "$f")" || true
done
echo "Backup: $BACKUP"

cp "$ROOT"/bin/bulb* /usr/local/bin/
chmod 755 /usr/local/bin/bulb /usr/local/bin/bulb-apps /usr/local/bin/bulb-browser-client \
          /usr/local/bin/bulb-browserd.py /usr/local/bin/bulb-composio-proxy.py /usr/local/bin/bulb-key-proxy.py
chmod 750 /usr/local/bin/bulb-tenant-manager /usr/local/bin/bulb-browser
chmod 700 /usr/local/bin/bulb-policy.py /usr/local/bin/bulb-register-oauth-app
ln -sf /usr/local/bin/bulb-policy.py /usr/local/bin/bulb_policy.py

cp "$ROOT"/router/* /srv/bulb-chat/router/
chmod 600 /srv/bulb-chat/router/AGENTS.template.md
cp "$ROOT"/browser/{cdp.py,init.sh} /srv/bulb-chat/browser/
cp "$ROOT"/systemd/bulb-*.service /etc/systemd/system/

# landing (static site, served by nginx from /srv/bulb-chat-landing)
mkdir -p /srv/bulb-chat-landing
rsync -a --delete --exclude 'connected' "$ROOT"/landing/ /srv/bulb-chat-landing/
mkdir -p /srv/bulb-chat-landing/connected
cp "$ROOT"/landing/connected/index.html /srv/bulb-chat-landing/connected/

systemctl daemon-reload
systemctl restart bulb-router.service bulb-key-proxy.service bulb-composio-proxy.service bulb-browserd.service
systemctl is-active bulb-router.service bulb-key-proxy.service bulb-composio-proxy.service bulb-browserd.service
echo "Deployed."
