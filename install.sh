#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
umask 022

case "${1:-}" in
    --user) base="$HOME/.local/share" ;;
    --system) base="/usr/share" ;;
    *) echo "Usage: bash install.sh --user | sudo bash install.sh --system" >&2; exit 2 ;;
esac

uuid="system-dashboard@local"
target="${DESTDIR:-}$base/cinnamon/desklets/$uuid"
if [[ -L "$target" ]]; then
    echo "Move the existing symbolic link aside before installing: $target" >&2
    exit 1
fi

files=(
    metadata.json settings-schema.json stylesheet.css icon.png
    desklet.js i18n.js monitor.js parsers.js widgets.js
)
for file in "${files[@]}"; do
    install -Dm644 -- "$file" "$target/$file"
done

printf 'Installed %s in %s\n' "$uuid" "$target"
