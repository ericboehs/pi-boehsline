// A fake ssh for the tests: it records its argv, reads the options the way ssh
// does, and runs the relay command through a shell (as sshd does) against a
// second HOME, so a cross-host call needs no network or remote machine.
//
// The environment it reads (set by the test): FAKE_SSH_LOG, FAKE_NODE,
// FAKE_RELAY, FAKE_REMOTE_HOME, FAKE_REMOTE_RUNTIME, FAKE_EMPTY_HOME.
// "downbox" refuses, "slowbox" hangs, "emptybox" is empty, "garblebox" and "nolistbox" answer badly.
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";

const SCRIPT = `#!/bin/sh
printf '%s\\n' "$@" >> "$FAKE_SSH_LOG"
printf -- '---\\n' >> "$FAKE_SSH_LOG"
while [ $# -gt 0 ]; do
  case "$1" in
    -T) shift ;;
    -o) shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
target=$1; shift
home=$FAKE_REMOTE_HOME; runtime=$FAKE_REMOTE_RUNTIME
case "$target" in
  downbox) echo "ssh: connect to host downbox port 22: Connection refused" >&2; exit 255 ;;
  slowbox) while :; do :; done ;;
  emptybox) home=$FAKE_EMPTY_HOME; runtime=$FAKE_EMPTY_RUNTIME ;;
  garblebox) echo '{"ok":true,"sessions":[1,2]}'; exit 0 ;;
  blankbox) echo '{"ok":true,"sessions":[{"name":"  ","cwd":"/x","status":"idle"},{"name":"triage","cwd":"/srv/app","status":"idle"}]}'; exit 0 ;;
  nolistbox) echo '{"ok":true}'; exit 0 ;;
esac
relay=$1; shift
if [ "$relay" = "pi-agent-link-relay" ]; then relay="$FAKE_NODE $FAKE_RELAY"; fi
exec env HOME="$home" XDG_RUNTIME_DIR="$runtime" PI_AGENT_LINK_HOSTS= sh -c "$relay $*"
`;

/** Write the fake ssh; returns its path (use it as PI_AGENT_LINK_SSH). */
export function makeFakeSsh(dir) {
  const bin = path.join(dir, "ssh");
  writeFileSync(bin, SCRIPT);
  chmodSync(bin, 0o755);
  return bin;
}
