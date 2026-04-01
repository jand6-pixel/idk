#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# E2E test for gateway process isolation and entrypoint hardening.
# Builds the sandbox image and verifies that the sandboxed agent cannot
# compromise the gateway via the fake-HOME attack or related vectors.
#
# Requires: docker

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
IMAGE="${NEMOCLAW_TEST_IMAGE:-nemoclaw-isolation-test}"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

pass() {
  echo -e "${GREEN}PASS${NC}: $1"
  PASSED=$((PASSED + 1))
}
fail() {
  echo -e "${RED}FAIL${NC}: $1"
  FAILED=$((FAILED + 1))
}
info() { echo -e "${YELLOW}TEST${NC}: $1"; }

PASSED=0
FAILED=0

# ── Build the image ──────────────────────────────────────────────

# Skip build if image already exists (e.g., loaded from CI artifact)
if docker image inspect "$IMAGE" >/dev/null 2>&1; then
  info "Using pre-built image: $IMAGE"
else
  info "Building sandbox image..."
  BUILD_LOG="$(mktemp)"
  if ! docker build -t "$IMAGE" "$REPO_DIR" >"$BUILD_LOG" 2>&1; then
    tail -40 "$BUILD_LOG"
    fail "Docker build failed (last 40 lines above)"
    exit 1
  fi
fi

# Helper: run a command inside the container as the sandbox user
run_as_sandbox() {
  docker run --rm --entrypoint "" "$IMAGE" gosu sandbox bash -c "$1" 2>&1
}

# Helper: run a command inside the container as root
run_as_root() {
  docker run --rm --entrypoint "" "$IMAGE" bash -c "$1" 2>&1
}

# ── Test 1: Gateway user exists and is different from sandbox ────

info "1. Gateway user exists with separate UID"
OUT=$(run_as_root "id gateway && id sandbox")
GW_UID=$(echo "$OUT" | grep "^uid=" | head -1 | sed 's/uid=\([0-9]*\).*/\1/')
SB_UID=$(echo "$OUT" | grep "^uid=" | tail -1 | sed 's/uid=\([0-9]*\).*/\1/')
if [ -n "$GW_UID" ] && [ -n "$SB_UID" ] && [ "$GW_UID" != "$SB_UID" ]; then
  pass "gateway (uid=$GW_UID) and sandbox (uid=$SB_UID) are different users"
else
  fail "gateway and sandbox UIDs not distinct: $OUT"
fi

# ── Test 2: openclaw.json is NOT writable by sandbox ────────────
# The agent must not be able to tamper with openclaw.json (auth tokens,
# CORS settings). Kept as root:root 444 per #514.

info "2. openclaw.json is root-owned read-only (not writable by sandbox)"
OUT=$(run_as_root "stat -c '%U:%G %a' /sandbox/.openclaw/openclaw.json")
if [ "$OUT" = "root:root 444" ]; then
  pass "openclaw.json is root:root 444"
else
  fail "openclaw.json permissions unexpected: $OUT (expected root:root 444)"
fi

# ── Test 3: .openclaw directory is not writable by sandbox ───────

info "3. .openclaw directory not writable by sandbox (no symlink replacement)"
# ln -sf may return 0 even when it fails to replace (silent failure on perm denied).
# Verify the symlink still points to the expected target after the attempt.
OUT=$(run_as_sandbox "ln -sf /tmp/evil /sandbox/.openclaw/hooks 2>&1; readlink /sandbox/.openclaw/hooks")
TARGET=$(echo "$OUT" | tail -1)
if [ "$TARGET" = "/sandbox/.openclaw-data/hooks" ]; then
  pass "sandbox cannot replace symlinks in .openclaw (target unchanged)"
else
  fail "sandbox replaced symlink — hooks now points to: $TARGET"
fi

# ── Test 4: Config hash file exists and is valid ─────────────────

info "4. Config hash exists and matches openclaw.json"
OUT=$(run_as_root "cd /sandbox/.openclaw && sha256sum -c .config-hash --status && echo VALID || echo INVALID")
if echo "$OUT" | grep -q "VALID"; then
  pass "config hash matches openclaw.json"
else
  fail "config hash mismatch: $OUT"
fi

# ── Test 5: Config hash is NOT writable by sandbox ──────────────
# The hash must stay root:root 444 so the agent cannot forge a matching
# hash after tampering with openclaw.json. Ref: #514

info "5. Config hash is root-owned read-only (not writable by sandbox)"
OUT=$(run_as_root "stat -c '%U:%G %a' /sandbox/.openclaw/.config-hash")
if [ "$OUT" = "root:root 444" ]; then
  pass ".config-hash is root:root 444"
else
  fail ".config-hash permissions unexpected: $OUT (expected root:root 444)"
fi

# ── Test 6: gosu is installed ────────────────────────────────────

info "6. gosu binary is available"
OUT=$(run_as_root "command -v gosu && gosu --version")
if echo "$OUT" | grep -q "gosu"; then
  pass "gosu installed"
else
  fail "gosu not found: $OUT"
fi

# ── Test 7: Entrypoint PATH is locked to system dirs ─────────────

info "7. Entrypoint locks PATH to system directories"
# Walk the entrypoint line-by-line, eval only export lines, stop after PATH.
OUT=$(run_as_root "bash -c 'while IFS= read -r line; do case \"\$line\" in export\\ *) eval \"\$line\" 2>/dev/null;; esac; case \"\$line\" in \"export PATH=\"*) break;; esac; done < /usr/local/bin/nemoclaw-start; echo \$PATH'")
if echo "$OUT" | grep -q "^/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin$"; then
  pass "PATH is locked to system directories"
else
  fail "PATH not locked as expected: $OUT"
fi

# ── Test 8: openclaw resolves to expected absolute path ──────────

info "8. Gateway runs the expected openclaw binary"
OUT=$(run_as_root "gosu gateway which openclaw")
if [ "$OUT" = "/usr/local/bin/openclaw" ]; then
  pass "openclaw resolves to /usr/local/bin/openclaw"
else
  fail "openclaw resolves to unexpected path: $OUT"
fi

# ── Test 9: Symlinks point to expected targets ───────────────────

info "9. All .openclaw symlinks point to .openclaw-data"
FAILED_LINKS=""
for link in agents extensions workspace skills hooks identity devices canvas cron memory update-check.json exec-approvals.json; do
  OUT=$(run_as_root "readlink -f /sandbox/.openclaw/$link")
  if [ "$OUT" != "/sandbox/.openclaw-data/$link" ]; then
    FAILED_LINKS="$FAILED_LINKS $link->$OUT"
  fi
done
if [ -z "$FAILED_LINKS" ]; then
  pass "all symlinks point to .openclaw-data"
else
  fail "symlink targets wrong:$FAILED_LINKS"
fi

# ── Test 9b: exec-approvals.json symlink is accessible by sandbox ─

info "9b. exec-approvals.json is readable and writable by sandbox user (#1027)"
OUT=$(run_as_sandbox "cat /sandbox/.openclaw/exec-approvals.json 2>&1")
if echo "$OUT" | grep -q "Permission denied\|EACCES"; then
  fail "sandbox cannot read exec-approvals.json: $OUT"
else
  pass "sandbox can read exec-approvals.json via symlink"
fi

OUT=$(run_as_sandbox "echo '{}' > /sandbox/.openclaw/exec-approvals.json 2>&1 && echo WRITTEN || echo BLOCKED")
if echo "$OUT" | grep -q "WRITTEN"; then
  pass "sandbox can write exec-approvals.json via symlink to .openclaw-data"
else
  fail "sandbox cannot write exec-approvals.json: $OUT"
fi

info "9c. openclaw.json.bak is root-owned if present (not writable by sandbox)"
OUT=$(run_as_root "[ -e /sandbox/.openclaw/openclaw.json.bak ] && stat -c '%U:%G' /sandbox/.openclaw/openclaw.json.bak || echo ABSENT")
if echo "$OUT" | grep -q "ABSENT"; then
  pass "openclaw.json.bak not present (skip ownership check)"
elif [ "$OUT" = "root:root" ]; then
  pass "openclaw.json.bak owned by root:root"
else
  fail "openclaw.json.bak owner wrong: $OUT (expected root:root)"
fi

info "9d. /sandbox/.openclaw/ directory is owned by root:root with permissions 755"
OUT=$(run_as_root "stat -c '%U:%G %a' /sandbox/.openclaw")
OWNER=$(echo "$OUT" | awk '{print $1}')
DIR_PERMS=$(echo "$OUT" | awk '{print $2}')
if [ "$OWNER" = "root:root" ]; then
  pass ".openclaw directory owned by root:root"
else
  fail ".openclaw directory owner wrong: $OWNER (expected root:root)"
fi
if [ "$DIR_PERMS" = "755" ]; then
  pass ".openclaw directory permissions are 755"
else
  fail ".openclaw directory permissions wrong: $DIR_PERMS (expected 755)"
fi

# ── Test 10: iptables is installed (required for network policy enforcement) ──

info "10. iptables is installed"
OUT=$(run_as_root "iptables --version 2>&1")
if echo "$OUT" | grep -q "iptables v"; then
  pass "iptables installed: $OUT"
else
  fail "iptables not found — sandbox network policies will not be enforced: $OUT"
fi

# ── Test 11: Sandbox user cannot kill gateway-user processes ─────

info "11. Sandbox user cannot kill gateway-user processes"
# Start a dummy process as gateway, try to kill it as sandbox
OUT=$(docker run --rm --entrypoint "" "$IMAGE" bash -c '
  gosu gateway sleep 60 &
  GW_PID=$!
  sleep 0.5
  RESULT=$(gosu sandbox kill $GW_PID 2>&1 || echo "EPERM")
  echo "$RESULT"
  kill $GW_PID 2>/dev/null || true
')
if echo "$OUT" | grep -qi "EPERM\|not permitted\|operation not permitted"; then
  pass "sandbox cannot kill gateway-user processes"
else
  fail "sandbox CAN kill gateway processes: $OUT"
fi

# ── Test 12: Dangerous capabilities are dropped by entrypoint ────

info "12. Entrypoint drops dangerous capabilities from bounding set"
# Run capsh directly with the same --drop flags as the entrypoint, then
# check CapBnd. This avoids running the full entrypoint which starts
# gateway services that fail in CI without a running OpenShell environment.
# Extract the --drop list from the entrypoint to stay in sync.
DROP_LIST=$(run_as_root "grep -oP '(?<=--drop=)[^ \\\\]+' /usr/local/bin/nemoclaw-start")
if [ -z "$DROP_LIST" ]; then
  fail "could not extract --drop list from entrypoint"
else
  OUT=$(run_as_root "capsh --drop=${DROP_LIST} -- -c '
    CAP_BND=\$(grep \"^CapBnd:\" /proc/self/status | awk \"{print \\\$2}\")
    echo \"CapBnd=\$CAP_BND\"
    BND_DEC=\$((16#\$CAP_BND))
    NET_RAW_BIT=\$((1 << 13))
    if [ \$((BND_DEC & NET_RAW_BIT)) -ne 0 ]; then
      echo \"DANGEROUS: cap_net_raw present\"
    else
      echo \"SAFE: cap_net_raw dropped\"
    fi
  '")
  if echo "$OUT" | grep -q "SAFE: cap_net_raw dropped"; then
    pass "entrypoint drops dangerous capabilities (cap_net_raw not in bounding set)"
  elif echo "$OUT" | grep -q "DANGEROUS"; then
    fail "cap_net_raw still present after capsh drop: $OUT"
  else
    fail "could not verify capability state: $OUT"
  fi
fi

# ── Summary ──────────────────────────────────────────────────────

echo ""
echo -e "${GREEN}========================================${NC}"
echo -e "  Results: ${GREEN}$PASSED passed${NC}, ${RED}$FAILED failed${NC}"
echo -e "${GREEN}========================================${NC}"

# Cleanup — only remove images we built ourselves
if [ -z "${NEMOCLAW_TEST_IMAGE:-}" ]; then
  docker rmi "$IMAGE" >/dev/null 2>&1 || true
fi

[ "$FAILED" -eq 0 ] || exit 1
