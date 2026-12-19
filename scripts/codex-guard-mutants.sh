#!/usr/bin/env bash
# Prove the Codex rotation and reserve tests can fail: break each guard in the
# built daemon/dist/codexAccounts.js, one at a time, and expect
# codexAccounts.test.js to go red. Run after `npm run -s build -w daemon`.
# Exits non-zero if any mutant survives.
set -u
cd "$(dirname "$0")/../daemon"
target=dist/codexAccounts.js
backup=$(mktemp)
cp "$target" "$backup"
trap 'cp "$backup" "$target"; rm -f "$backup"' EXIT

# name | exact text in the built file | what it becomes
mutants=(
  "reserve line ignored|const line = 100 - Math.max(0, reserve);|const line = 100;"
  "reserve boundary off by one|l.usedPercent < line|l.usedPercent <= line"
  "past resets still count|if (l.resetsAt !== null \&\& l.resetsAt <= now)|if (false)"
  "cached limits never skip an account|if (until === null)\n                continue;\n            const id = this.deps.identityOf(acc);|continue;\n            const id = this.deps.identityOf(acc);"
  "stale reading lifts a limit|readingAt > markedAt \&\&|true \&\&"
  "lowering a reserve keeps its mark|this.state.limited.delete(id);\n            this.reserveMarks.delete(id);\n            return { until: null, movedTo: null };|this.reserveMarks.delete(id);\n            return { until: null, movedTo: null };"
  "a real 100% is treated as the reserve's|if (codexSpentUntil(limits, now, 0) === null)\n                this.reserveMarks.set(id, until);\n            this.deps.log|this.reserveMarks.set(id, until);\n            this.deps.log"
  "own-account chats left behind|for (const sessionId of this.deps.chatsOwning(configDir))|for (const sessionId of [])"
  "default left on a spent reserve|if (accountKey(this.deps.defaultAccount()) === accountKey(configDir)) {|if (false) {"
)

survived=0
for m in "${mutants[@]}"; do
  IFS='|' read -r name from to <<<"$m"
  cp "$backup" "$target"
  if ! FROM="$from" TO="$to" node -e '
    const fs = require("fs");
    const f = process.argv[1];
    const from = process.env.FROM.replace(/\\n/g, "\n").replace(/\\&/g, "&");
    const to = process.env.TO.replace(/\\n/g, "\n").replace(/\\&/g, "&");
    const s = fs.readFileSync(f, "utf8");
    if (!s.includes(from)) { console.error("pattern not found"); process.exit(2); }
    fs.writeFileSync(f, s.replace(from, to));
  ' "$target"; then
    echo "SKIPPED  $name (the built code changed; update the pattern)"
    survived=1
    continue
  fi
  if node --test dist/codexAccounts.test.js >/dev/null 2>&1; then
    echo "SURVIVED $name"
    survived=1
  else
    echo "killed   $name"
  fi
done
exit $survived
