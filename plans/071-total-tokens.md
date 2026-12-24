# Total tokens per project

Status: **PHASE 71 ACCEPTED** by the maintainer 2026-12-24. Approved 2026-12-15,
decisions 1-3 as recommended. Built ahead of the Plan 070 draft. Gates green;
installed-app checks passed 2026-12-24.

*Revision 1 (build):* a failed read hides the Home figures, but Overview shows
its usual "Couldn't load … Retry" line, like the sections beside it.
*Revision 2 (build):* the Home header total covers every recorded project,
including six keys on the maintainer database that have no Home card.

Planned at `30c4c01` (`main`). Source: maintainer request 2026-12-15.

No schema change, migration, Rust, new dependency or prompt change.

## Result

Each project shows the tokens used by all its recorded sessions, open or closed:

- **Home header:** total across all projects.
- **Home card:** `584M tokens · 52 sessions`.
- **Project Overview:** a "Total tokens" section beside Agent time, with the
  split (fresh input, cache read, cache write, output), session count and start
  date.

Today's Home and Overview figures cover open tabs only, show the current
session, and use weighted effort units. They stay as they are.

## What the data says (live database, read-only, 2026-12-15)

- `usage_records` holds 92,652 rows since 2026-10-09: 307 Claude and 190 Codex
  sessions, 48 project keys, none without a project.
- After keeping the latest snapshot per response, the total is about 10.1B
  tokens. About 98% of that is cache reads; output is 37.7M.
- One read covering every project takes 0.16 s; one project takes 0.02 s.
- No usage is recorded for OpenCode, Antigravity, Pi or DeepSeek sessions.
- Claude deletes transcripts after about 30 days. Of 166 main transcripts on
  disk, 22 contain usage that was never recorded.

## Decisions

1. **Unit: raw tokens** (input including cache, plus output), with the split
   shown. Alternative: effort units, which match the existing meter but aren't
   a token count. No dollars; `docs/IDEAS.md` "Cost by project" stays gated.
2. **Scope: the project's own root folder**, matching one Home card. Projects in
   subfolders keep their own totals. Alternative: roll subfolders up. `~` and
   `~/Desktop/dev` are themselves projects, so they would absorb most others.
3. **Coverage: recorded sessions only**, labelled with the start date.
   Alternative: also backfill the Claude transcripts still on disk. That adds
   Rust work and recovers at most the last 30 days.

## Build

1. `src/lib/repo.ts`: exported `PROJECT_TOKENS_SQL`, grouped by `project_key`
   and using `usageRows`' latest-snapshot rule, plus `projectTokenTotals()`.
2. `src/lib/contextMeter.ts`: `formatTokens` gains a billions tier.
3. `HomeDashboard.tsx`: read once per Home visit. It must not depend on
   `spendRefresh`, which can fire every second and would repeat the 0.16 s read.
4. `ProjectOverview.tsx`: one more `watch(...)` read and the new section.

A failed read hides the figure. A project with no usage rows shows no Home
figure and "No token usage recorded" in Overview, never 0.

## Checks

- `src-tauri/src/dashboard_checks.rs` runs the real SQL on a fixture: repeated
  snapshots count once, projects stay separate, closed sessions and child
  threads count, and rows without a tab count.
- Focused check for the billions format.
- One project's total compared with an independent sum over the live database,
  read-only.
- All gates in `AGENTS.md`.
- Manual, installed app: figures show on Home and Overview, and a project with
  no recorded usage shows no number.
