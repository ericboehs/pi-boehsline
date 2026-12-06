// A fake ssh for the tests: it records its argv, drops the options, and runs
// the relay against a second HOME, so a cross-host call is exercised end to end
// without a network, a remote machine or a real key.
//
// The environment it reads (set by the test): FAKE_SSH_LOG, FAKE_NODE,
// FAKE_RELAY, FAKE_REMOTE_HOME, FAKE_REMOTE_RUNTIME. "downbox" always refuses
// and "slowbox" never answers, so an unreachable host can be tested too.
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";

const SCRIPT = `#!/bin/sh
printf '%s\\n' "$@" >> "$FAKE_SSH_LOG"
printf -- '---\\n' >> "$FAKE_SSH_LOG"
while [ "$1" = "-o" ]; do shift 2; done
target=$1; shift
case "$target" in
  downbox) echo "ssh: connect to host downbox port 22: Connection refused" >&2; exit 255 ;;
  slowbox) while :; do :; done ;;
esac
relay=$1; shift
exec env HOME="$FAKE_REMOTE_HOME" XDG_RUNTIME_DIR="$FAKE_REMOTE_RUNTIME" "$FAKE_NODE" "$FAKE_RELAY" "$@"
`;

/** Write the fake ssh; returns its path (use it as PI_AGENT_LINK_SSH). */
export function makeFakeSsh(dir) {
  const bin = path.join(dir, "ssh");
  writeFileSync(bin, SCRIPT);
  chmodSync(bin, 0o755);
  return bin;
}
