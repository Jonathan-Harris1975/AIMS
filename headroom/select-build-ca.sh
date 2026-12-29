#!/bin/sh
# Select an explicit trusted builder CA when supplied, otherwise use the
# digest-pinned official public CA bundle. Never disable TLS verification,
# fall back from an invalid supplied CA, or fetch a trust anchor over HTTP.
set -eu
output="${1:?output path required}"
pinned="${2:?pinned CA bundle required}"
runner="${3:?runner CA path required}"
if [ -e "$runner" ]; then
    source="$runner"
else
    source="$pinned"
fi
test -s "$source"
grep -q -- '-----BEGIN CERTIFICATE-----' "$source"
grep -q -- '-----END CERTIFICATE-----' "$source"
cp "$source" "$output"
chmod 0644 "$output"
