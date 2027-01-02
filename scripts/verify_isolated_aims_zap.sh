#!/usr/bin/env bash
# Private AIMS application security acceptance. Same ZAP engine as public DAST.
# No production target, auth token, host port, host mount, or provider credential.
set -euo pipefail
image='ghcr.io/zaproxy/zaproxy@sha256:d0fa70b1d435b883ed66ab97f8b50a5406dc75e9fbaeef80a8884293c8f9437c'
fixture='aims-ci-zap-api'
scanner='aims-ci-zap-scanner'
docker pull "$image"
cleanup() {
  docker rm -f "$scanner" "$fixture" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker run -d --name "$fixture" --network none aims:ci \
  node scripts/privateSecurityFixture.js --isolated-security-fixture
test "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$fixture")" = none
case "$(docker inspect --format '{{json .HostConfig.PortBindings}}' "$fixture")" in
  "{}"|null) ;;
  *) exit 1 ;;
esac
ready=false
for _ in {1..60}; do
  if docker logs "$fixture" 2>&1 | grep -Fx 'AIMS isolated private HTTP boundary passed' >/dev/null; then
    ready=true
    break
  fi
  test "$(docker inspect --format '{{.State.Running}}' "$fixture")" = true
  sleep 1
done
test "$ready" = true
docker exec "$fixture" curl --fail --silent --show-error --max-time 5 http://127.0.0.1:3000/livez >/dev/null
# No bearer is supplied to ZAP, matching the historical unauthenticated scan.
# The fixture separately validates synthetic authenticated protected endpoints.
# Preserve the former public full-scan spider allowance. The outer hard
# timeout fails closed rather than allowing an internally truncated scan to pass.
timeout 20m docker run --name "$scanner" --rm --network "container:$fixture" "$image" \
  zap-full-scan.py -t http://127.0.0.1:3000 -I -m 60
echo 'Isolated AIMS ZAP full scan completed'
