# update

*Opt-in:* `/boehsline enable update`.

`/update` for a pi that runs from a source checkout (`~/.pi/agent/bin/pi` execs the checkout's `dist/`), which `pi update` can't touch. **Command:** `/update [check]`.

The checkout is one of two kinds, told apart by whether it has `scripts/sync-upstream.sh`:

- **Clean clone of upstream** (no sync script): `/update` fetches, fast-forwards to `<remote>/main` with `git merge --ff-only`, runs `npm ci --ignore-scripts` when `package-lock.json` moved (or `node_modules` is missing), then `npm run build`. Only while `main` is checked out: a feature branch or a detached HEAD is refused rather than moved to main. Local commits or a dirty tree that block the fast-forward stop it before any install or build. Nothing to pull means nothing to build.
- **Fork** (has the sync script): `/update` runs the fork's `scripts/sync-upstream.sh`: merge `upstream/main`, `npm ci` when the lockfile moved, build, test, and push `main` so other machines pull the same merge. A merge that conflicts or a build or test that fails stops there and leaves the tree to inspect.

The remote is `upstream` when the checkout has one, else the remote `main` tracks, else `origin`. Once it updates, restart pi to run the new build. `/update check` fetches and says how many commits the checkout is behind, changing nothing.

It also replaces pi's startup "Update Available" banner, which compares against npm and only says `pi update`, with one that compares the running pi against `<remote>/main`'s version and names `/update`. The check runs at most every 6 hours, shared across sessions through `update-check.json` in the agent directory. Banners are saved as UI-only entries (never sent to the model) and hide themselves once the running pi catches up. A startup check that can't find the checkout or can't fetch shows a warning instead of staying quiet, since silence reads as "up to date"; it writes a failed stamp, so the warning comes once an hour rather than in every new pane.

```jsonc
// ~/.pi/agent/boehsline.json
{ "update": { "dir": "~/Code/github.com/earendil-works/pi", "args": ["--quick-tests", "--push"] } }
```

With no `dir`, the checkout is the one the running pi was started from. `args` go to a fork's `sync-upstream.sh` (`--quick-tests`, `--skip-tests`, `--push`; drop `--quick-tests` for the full suite); a clean clone ignores them. `PI_OFFLINE` turns the startup check off.
