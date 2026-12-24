# Progress — Logic Loop

Phase-by-phase history: what shipped, what was found live, what's still
open. Append-only. Referenced from CLAUDE.md.

- Phase 0 (terminal shell): ACCEPTED
- Phase 1 (event spine): ACCEPTED
- Phase 2 (deterministic panels): ACCEPTED 2026-07-11
- Phase 3 (decision tracker + extraction): ACCEPTED 2026-07-11 — golden set
  (docs/golden/) passing 12/12; rerun `npm run golden` after ANY prompt change
- Phase 4 (landing note / residue / momentum): ACCEPTED 2026-07-18 — needed a
  cwd-canonical fix mid-test (see docs/LANDMINES.md + ROADMAP "Project identity")
- Phase 5 (hardening: project identity / tab tether / hook contract): ACCEPTED
  2026-08-11 — re-entry/unclaimed/nudges moved to Phase 6; public artifact
  split to a later phase
- Phase 6 (re-entry / unclaimed results / nudges): ACCEPTED 2026-08-15 —
  migration 7 (`session_bindings`), `SessionStart` hook, `resume_session`,
  per-tab unclaimed-result flag/claim, notify mute. Audit fixed restart-seeded
  claim (see docs/LANDMINES.md) + cwd-less `result_landed` write. Two dev-workflow
  TCC issues surfaced, documented as landmines, not regressions.
- Phase 7 (fan-out spawn groups + side panel resize/collapse): ACCEPTED
  2026-08-17 — extractor-tether exemption holds for fan-out children (verified
  not to reproduce the 2026-07-19 self-ingest bug). Post-acceptance smoke
  testing found/fixed a non-Claude fan-out display gap (`isUnboundFanOutChild`).
- Phase 8 (OpenCode adapter): ACCEPTED 2026-08-18 — first non-Claude ingestion
  pipeline. `src-tauri/src/opencode.rs` writes a plugin entry in
  `~/.config/opencode/opencode.json`, translates native events into Claude's
  `hook_event_name` wire shape. Decision/blocker extraction stays Claude-only
  (deliberate non-goal). Also fixed a fan-out spurious-landing-note bug and
  split adapter toggles into `AgentStatusBar.tsx`.
- Phase 10 (Codex adapter): ACCEPTED 2026-08-27 — second non-Claude ingestion
  pipeline; Codex's hook contract near-clones Claude's, so `codex.rs` reuses
  `ingest::hook_command()` verbatim into a standalone `~/.codex/hooks.json`.
  Found/fixed a scope leak: `ensure_tailer` was persisting Codex's raw rollout
  transcript into `events`; gated with `is_claude_transcript_path()`. Built as
  a sidequest ahead of Phase 9's own formal acceptance.
- Phase 9 (isolate loop / Commit & Push footer): ACCEPTED 2026-08-27 — found +
  fixed the wip-branch-checkout bug (see docs/LANDMINES.md) plus a recurrence of
  the untracked-file-checkbox trap, this time on real Phase 11 content (PR #4).
- Phase 11 (Antigravity `agy` adapter): ACCEPTED 2026-08-27 — third non-Claude
  ingestion pipeline; grouped vs. flat event shapes, no `PreToolUse`
  registration. Two upstream contract limits pinned by unit test as tripwires:
  `run_command` `is_error` blindness, and named hooks not merging on
  `PostToolUse` (later confirmed fixed upstream, see Phase 16 follow-up).
- Phase 12 (CI + Windows leg): ACCEPTED — GitHub Actions with a Windows
  compile leg (PR #5). Backfilled per Phase 14 PLAN.md's numbering note.
- Phase 14 (since-you-left delta + clock on state): ACCEPTED 2026-09-05 —
  7/8 manual steps passed; found a real gap, deliberately unfixed: a turn
  interrupted by quitting doesn't survive relaunch (logged in IDEAS.md).
- Phase 15 (turn provenance + loop digest): ACCEPTED 2026-09-06 — human-vs-auto
  provenance tagging + loop-digest collapsing. Found/fixed unserialized
  concurrent `claude -p` extractor spawns causing tab-switch lag; fixed with
  one shared queue (`src/lib/extractorQueue.ts`).
- Phase 16 (Codex + Antigravity follow-up fixes): BUILT 2026-09-06 — Codex
  gained an `X-Logic-Loop-Agent` marker + `Interrupt`/`SessionEnd` handling;
  Antigravity's turn-epoch-stuck bug fixed via `PreInvocation` +
  `invocationNum == 0` (see docs/LANDMINES.md); Antigravity tool payloads
  normalized. Follow-up 2026-09-07: `PostToolUse` named-hook merge bug confirmed
  fixed upstream in agy 1.1.27; shipped defensive `detect_foreign_post_tool_use()`
  regardless for older installs. `run_command` `is_error` blindness remains
  permanent (no exit-code field exists to map).
- Windows `$HOME`/`USERPROFILE` fix (PR #18, merged 2026-09-06): collapsed
  four adapters' private `home()` fns into `src-tauri/src/home.rs`, trying
  `HOME` then `USERPROFILE`, fixing silent hook-registration failure on
  native Windows.
- Phase 17 (decisions cleanup — grouped by session, bulk-dismiss): ACCEPTED
  2026-09-06 — found/fixed a real bug: `SidePanel.tsx`'s `reload()` was
  scoping `decisions` state by session before grouping, killing cross-session
  clustering.
- Phase 18 (Idea Board): ACCEPTED 2026-09-06 — `.logic-loop/board.md` per
  project (git-committed markdown), pure parse/splice/append module
  (`src/lib/board.ts`), two Rust commands, `IdeaBoard.tsx` bottom dock.
  Reload-before-write on every card move to avoid stomping hand-edits.
- Phase 19 (decisions empty-state clarity): ACCEPTED 2026-09-06 — found/fixed
  the Codex hook-trust-hash invalidation bug live (see docs/LANDMINES.md).
  Decisions empty state now distinguishes unbound/blind/non-Claude/actually-empty.
- Phase 20 (Idea Board "Now" set): ACCEPTED 2026-09-06 — `now: boolean` on
  cards, hard cap of 3, ★ toggle, momentum fallback prefers first Now card.
- Phase 21 (Codex decision/blocker tracking): ACCEPTED 2026-09-07 — Codex
  rollout transcripts now use the shared tailer/decision pipeline; extractor
  tether still holds so the app's own `claude -p` child can't self-ingest.
- Phase 24 (blockers bulk clear): ACCEPTED 2026-09-08 — `clear all` (2+ open
  blockers) moves active project's open blockers to resolved history.
- Phase 25 (folded side rail): ACCEPTED 2026-09-09 — compact icon rail adds
  no new Inbox/Lock-In/fan-out/commit/ingestion/claim/PTY semantics.
- Phase 26 (cross-project Attention Inbox): ACCEPTED 2026-09-09 — live dogfood
  across two projects/six tabs; inbox stuck at `99+` because route-unavailable
  durable rows still counted, motivating Phase 27.
- Phase 27 (Attention triage and backlog control): ACCEPTED 2026-09-10 —
  Active/Backlog/Archived partitioning, occurrence-scoped archive/restore.
  Archive state never mutates source decision/blocker status or claims.

- Phase 28 (landing-note manual/auto capture): ACCEPTED 2026-09-10 — the
  maintainer reported the live macOS matrix passing and wrote
  `PHASE 28 APPROVED` after the earlier implementation gate
  `PHASE 28 ACCEPTED`. All 23 frontend checks, strict
  TypeScript, production build, Rust tests (57/57), clippy, and diff checks are
  clean. A global setting defaults existing installs to Auto, while Manual
  consumes departure activity without opening a modal or running the
  landing-draft extractor. **Notes and reminders** owns the mode control and a
  rainbow-bordered active-project manual capture action. It toggles the shared
  Notes input to a rainbow landing state with the return-action prompt inline;
  Enter saves and no manual popup/draft/countdown exists. Both Save paths reuse
  the existing landing-note/Momentum contract. Inline borders reuse the popup
  Save button's subtle 0.6-opacity gradient; the automatic popup uses a quieter
  0.3-opacity card border and a solid `Landing note` heading with no cwd suffix.
  No migration, Rust, ingestion, PTY, adapter, notification, or
  extraction-prompt change.

- Phase 29 (preserve bookmark tab presentation through re-entry): ACCEPTED
  2026-09-10 — manual test (docs/TESTING.md §41) all 7 checks passed;
  maintainer wrote `PHASE 29 APPROVED` after the live relaunch matrix.
  Bookmark-opened ghost tabs now restore their custom display name and
  accent color across quit/relaunch instead of falling back to project
  basename/gray, migration 12 adds `tab_title`/`tab_color` to
  `session_bindings`, latest-per-tether selection keeps two same-cwd
  bookmarks from merging presentation, and pre-Phase-29 rows with no stored
  title/color still fall back cleanly. Unclaimed-result seed-before-
  activation ordering (Phase 6) verified undisturbed. Quality gates clean:
  `npm run reentry:check` (extended), `tsc --noEmit`, `cargo test` 57/57,
  `npm run check` 23/23, production build, clippy, `git diff --check`.

- Phase 30 (repeatable window dragging from app chrome): ACCEPTED 2026-09-10 —
  implementation authorized via `PHASE 30 ACCEPTED`, then approved by the
  maintainer via `PHASE 30 APPROVED`. Root cause: Tauri's
  injected drag script calls `plugin:window|start_dragging`, which
  `core:window:default` excludes — fixed by adding only
  `core:window:allow-start-dragging` plus Tauri 2.11.5's deep drag-region
  attribute (`data-tauri-drag-region="deep"`) on the three intended chrome
  owners (titlebar in `App.tsx`, `BookmarksBar.tsx`, `TabBar.tsx`); no
  broader window permission added. Quality gates clean (`tsc --noEmit`,
  `cargo test` 57/57, `npm run check` 23/23, production build, clippy,
  `git diff --check`, drag-region rg audit). Live macOS matrix
  (docs/TESTING.md §42) is partial: maintainer confirmed PASS on the
  20-consecutive-drag count, inactive-app first drag, nested empty
  tab-strip/bookmark-bar chrome, titlebar double-click zoom, and the
  bundled dogfood app — remaining unchecked: ordinary tab/bookmark
  click-close-reorder-context-menu non-drag regression, Landing Note/modal
  overlay drag-through, and file-drop/text-select/panel-resize/native-edge
  resize regression. The first tab-reorder pass found a regression: project
  tabs are interactive `div`s, so Tauri's deep drag-region script did not
  classify them as clickable and moved the native window before React's
  pointer reorder could run. The Phase 30 follow-up adds the supported
  `data-tauri-drag-region="false"` boundary to each tab; its live reorder
  retest passed. The maintainer accepted the two expanded regression groups
  that were not separately rerun after this narrow follow-up; §42 records
  those explicitly rather than presenting them as tested.

- Phase 31 (first-run agent activation): BUILT 2026-09-10 — implementation
  authorized by `PHASE 31 ACCEPTED`; clean-profile live acceptance remains.
  A versioned, reopenable Setup checklist detects all four supported agents,
  states their truthful activity/decision/re-entry depth, and reuses the
  header's single adapter state/toggle path. Hook installation remains an
  explicit click. Connected requires a real tethered structured event in the
  current app run; PTY output and elapsed time are never evidence. Startup now
  only reads notification permission, while the explained checklist action is
  the sole request path. Setup/version persistence uses the existing typed
  settings repository with no migration. Invalid config errors render as
  capped plain text and fail open. Automated gates pass: all 24 frontend
  checks (including `onboarding:check`), strict TypeScript, production build,
  Rust tests 58/58, clippy, and diff validation; no golden run because prompts
  are unchanged. Live matrix: `docs/TESTING.md` §43.

  Phase 31 acceptance exception (2026-09-10): the maintainer intentionally
  deferred the clean-profile live matrix to ship Phase 32 tonight. Section 43
  remains unchecked and is not represented as passing. The maintainer then
  authorized the next implementation with `PHASE 32 ACCEPTED`.

- Phase 32 (two-terminal split view): ACCEPTED 2026-09-11 — live macOS matrix
  (docs/TESTING.md §44) all 5 tests passed. A labeled Split pill
  beside Lock-in uses the maintainer-supplied `split_screen.svg` geometry and
  opens an ordinary second tab through the existing PTY spawn path. Two tabs
  remain independently tethered in a fixed vertical split; focus drives the
  side panel, visible tabs suppress unseen-result/nudge behavior, and selecting
  a third tab replaces only the focused pane. Closing a pane expands its
  survivor; turning Split off retains both processes and shows the focused one.
  Layout is deliberately in-memory with no schema or re-entry changes. All 25
  frontend checks, strict TypeScript, production build, Rust tests 58/58,
  clippy, and diff validation pass. Golden was not run because prompts are
  unchanged. Live matrix: `docs/TESTING.md` §44.

- Phase 33 (decision reconciliation): manual test all 11 steps passed
  2026-09-11. Live cost finding, not a functional bug: running the sidebar
  LM on Claude CLI through the 11 steps burned ~60% of a five-hour session
  limit, consistent with the ~7-14x token estimate in docs/LANDMINES.md — flag
  before adding any more extraction triggers.
  Known duplicate-card artifact recurred (an agent's own "pick one"
  follow-up gets extracted as a second open card) — already-flagged gap,
  not a regression. Tab-restore-loses-a-tab bug found during this pass is
  unrelated, tracked as its own landmine, not part of Phase 33 scope.

- Phase 33.1 (extractor spend emergency sprint + haiku reconciliation
  default): BUILT 2026-09-12 — implementation authorized by
  `PHASE 33.1 ACCEPTED` following
  `plans/013-extractor-spend-emergency-sprint.md`, haiku-default follow-up
  directed live by the maintainer on `feat/phase33.1-haiku-default`. Root
  cause measured and fixed (see the rewritten Phase 33 landmine in
  docs/LANDMINES.md): stripped `claude -p` child spawn cuts fixed per-call
  overhead ~41-51x; Answer-now deterministic close, reconciliation skip gates,
  insert-time dedup, and tighter prompt caps all shipped. Haiku on
  reconciliation regressed first (fence-wrapped JSON failed strict parsing),
  then the real bug was fixed (`parseReconciliation` fence intolerance) and
  re-verified 3x full golden for flakiness: reconciliation clean 3/3 on haiku,
  extraction showed a reproducible ~1-in-7 miss on `09-question-in-code`.
  Reconciliation now defaults to haiku (~40x cheaper, user-dialable back to
  sonnet via a new `⚙ Sidebar LM` control, `ExtractorSettings.reconcileModel`);
  extraction stays sonnet, not switchable, because a false-positive decision
  card is a worse failure than the extra spend. `scripts/golden.ts` gained an
  `EXTRACTOR_MODEL` env var for any future model-default experiment.
  Automated gates clean: `npm run check` 26/26, `npm run golden` 21/21, `tsc
  --noEmit`, production build, `cargo test` 60/60, clippy, `git diff
  --check`. Unverified: live manual matrix (`docs/TESTING.md` §46, including
  a re-run of Phase 33's own 11-step matrix to compare session-limit
  consumption against that pass's ~60% figure), and no live UI test of the
  new Sidebar LM control. Plan: `plans/014-reconciliation-haiku-default.md`.

- Phase 33.1 live-test outcome (2026-09-12): the deferred live manual matrix
  above finally ran (first real Claude-CLI-backed UI pass since the
  rebuild). Cost/haiku-default fix confirmed working from live token counts.
  Found a real, unresolved app-wide freeze bug on extractor-triggered
  actions — see docs/LANDMINES.md and `plans/015-decision-panel-freeze-
  investigation.md` for the full trail. That investigation concluded the
  freeze predates Phase 33 (lives in Phase 3's extraction call) and that
  Phase 33's automatic reconciliation isn't load-bearing (manual dismiss +
  Answer-Now + notifications already cover it, and it's the source of the
  duplicate-card landmine plus a card-not-closing bug found this pass) —
  decided to descope it. `feat/phase33.1-haiku-default` ends here; work
  continues on a new branch per `plans/016-descope-auto-reconciliation.md`.

- Plan 016 (descope automatic reconciliation): BUILT and live-tested
  2026-09-12 on `fix/descope-auto-reconciliation`. Not a numbered phase —
  removed the guessed-match reconciliation call (`run_extractor` +
  `buildReconciliationPrompt`/`parseReconciliation`/`shouldSkipReconciliation`
  /`isBareAffirmation`/`hasContentWordOverlap`, the `reconcileModel` setting,
  and the ⚙ Sidebar LM "Reconciliation model" control) entirely.
  `reconcile()` now only checks the deterministic Answer-Now match; manual
  dismiss, insert-time dedup, and notifications are untouched and remain the
  mechanism for staying aware of open decisions. 7 reconciliation golden
  fixtures deleted; golden is extraction-only (14/14). New contract-lock
  assertion in `decision-integrity:check` pins that `reconcile()` never
  contains `run_extractor`. All 5 live manual steps passed
  (docs/TESTING.md §48); the ~20-30s tab-switch freeze observed during that
  pass is the pre-existing, already-tracked landmine, not a
  regression. Automated gates clean: `npm run check` 26/26, `tsc --noEmit`,
  production build, `cargo test` 60/60 (no Rust changes), clippy, `git diff
  --check`.

- Plan 017 (fix the decision-extractor app freeze): DONE, live-confirmed
  2026-09-12 on `fix/descope-auto-reconciliation`. Root-caused via a live
  `sample` capture (see the rewritten "Extractor calls can freeze the whole
  app" landmine in docs/LANDMINES.md for the full mechanism) to `SidePanel.tsx`'s
  `reload()` awaiting five synchronous, main-thread-blocking Tauri commands
  — never `run_extractor`, which Plan 015's two fixes had already correctly
  handled. All 15 git-shelling commands (`pty.rs`) plus `read_board`/
  `write_board` (`board.rs`) converted to `async fn` + `spawn_blocking`.
  Also hardened every one of those 15 commands with `has_own_repo(cwd)`
  against an unrelated, unintended `~/.git` found during live testing
  (empty, no commits, not created by this codebase) that had been letting
  `git -C <cwd> ...` silently operate on the whole home directory for any
  project without its own `.git` — almost certainly why the original freeze
  measured ~31s specifically. Maintainer confirmed live: "exceptionally
  snappy... no lag." Automated gates clean: `cargo test` 61/61 (new
  regression test for the `.git`-boundary fix), `cargo clippy -D warnings`,
  `cargo check`. No TS/frontend changes, so no `npm run check`/golden/build
  rerun needed. Two unrelated findings surfaced live, neither fixed here
  (see `plans/017-fix-extractor-freeze.md`'s addendum): Claude Code CLI not
  writing transcript files for new sessions in the test project since
  ~9:31am 2026-09-12, and an occasional extractor token-usage spike.

  Live testing after this fix also surfaced a separate finding, initially
  overstated in an earlier version of this note and corrected the same day
  once a full extraction round-trip was actually observed working:
  Claude Code CLI v2.1.270 adds several new preamble/metadata line types to
  its local transcript (`last-prompt`/`mode`/`permission-mode`/
  `atis-latch`/`bridge-session` — confirmed via a control test run entirely
  outside this repo, plain Terminal.app, no Logic Loop involved, ruling out
  anything in this codebase, GPT-authored or otherwise, as the cause). The
  first read only sampled the first 5 lines of a 41-line file and wrongly
  concluded the whole format had changed. A live decision card extracted
  correctly from a later Terminal.app test proved otherwise: `type:
  "assistant"`/`"user"` lines are still present and still exactly the shape
  `textFromTranscriptLine` already handles — the new types are additional
  noise mixed in, not a replacement. **Extraction is not currently broken by
  this.** Anthropic's own docs still say the format "is internal to Claude
  Code and changes between versions, so scripts that parse these files
  directly can break on any release" — real standing risk, just not
  triggered today — so Plan 018's tripwire (below) is kept as preemptive,
  not as a fix for an active break. See CLAUDE.md invariant #1's caveat.
  Separately, still unexplained and still real: a session spawned through
  Logic Loop's own PTY writes no local transcript file at all (old or new
  format) in a directory where an identical Terminal.app-launched session
  does — not root-caused, not this plan's scope. **Likely explained
  2026-09-14** (see the `CLAUDE_CODE_CHILD_SESSION` landmine in
  docs/LANDMINES.md): if the dev server or app was itself launched from
  inside a Claude Code CLI shell that carried that env var, every spawned
  PTY tab would inherit it and silently disable its own transcript saving —
  matching this symptom exactly. Not confirmed as the same root cause for
  this specific 2026-09-12 instance (no env captured at the time), but the
  mechanism fits precisely and is now a known, reproducible cause of the
  same symptom.

- Phase 34 (Plan 020 Codex extractor spend and transcript audit): BUILT
  2026-09-12. Two bounded Codex CLI 0.154.0 calls on the real extractor prompt
  measured 16,756 input / 5,888 cached-input tokens in 5.36s for the current
  app arguments, versus 15,139 / 9,984 in 4.36s with
  `--ignore-user-config` while explicitly preserving the configured
  `gpt-5.6-terra` / high-reasoning choice. That 9.6% reduction is real but
  not Claude's former 40x failure. The app's persisted Codex model override
  is blank, so isolation would otherwise silently change a user's configured
  model/effort; it was deliberately not shipped. `codex_final_message` now
  logs completed-turn aggregate usage and rejects failed/incomplete turns;
  golden follows the same completion contract. Automated gates are clean
  (63 Rust tests, clippy, all frontend checks, tsc, build). The fresh
  `npm run tauri dev` Codex rollout/card test then passed: a card landed in
  about four seconds, ordinary replies stayed open, Answer-Now closed the
  intended card, manual dismissal worked, and the terminal/UI stayed snappy.
  Three observed usage lines were `16744/5888/108/70`, `19262/5888/14/0`, and
  `16741/5888/35/0` (input/cached-input/output/reasoning-output); no recursive
  extractor behavior was seen. The warning strip was not separately inspected.

- Sidebar LM Claude model override (2026-09-12): not a numbered phase.
  Codex's Sidebar LM control let users override its model; Claude's did not
  — an unexplained asymmetry, fixed for parity. Added `claudeModel` to
  `ExtractorSettings` (persisted as `claude_model`), wired through all three
  `run_extractor` call sites (`decisions.ts`, `landing.ts`,
  `commitMessage.ts`) in place of a hardcoded `"sonnet"` literal — Rust's
  `run_extractor` already accepted a `model` param and defaulted to sonnet on
  empty, so no Rust or migration change was needed. The UI shows a warning
  only when overridden away from sonnet, since extraction quality is
  model-sensitive: haiku missed ~1-in-7 decisions in Phase 33.1 golden
  testing, so the dial ships but the tradeoff is stated up front, not hidden.
  Also fixed a `claude CLI` → `Claude CLI` capitalization typo in the same
  control. Gates clean: `tsc --noEmit`, `npm run check` 26/26, production
  build; no Rust changes, so no cargo/clippy rerun. Shipped together with
  Phase 34 in PR #26 (`fix/descope-auto-reconciliation` → `main`) — merged.

- Plan 018 (transcript schema-drift tripwire): DONE 2026-09-12, directed
  live by the maintainer ("build the local detection tripwire") after
  discussing and rejecting a heavier alternative (an AI agent reading CLI
  changelogs) in favor of detecting a real break locally, if one ever
  happens. Not a numbered phase, and — per the corrected Plan 017 note
  above — not a fix for anything currently broken: live testing confirmed
  extraction still works fine on v2.1.270, so this shipped as standing,
  preemptive insurance against a future break, not a patch for today's.
  `decisions.ts` gained `transcriptEnvelopeType()` (pure, tested against the
  new v2.1.270 preamble line types alongside real `assistant`/`user` lines)
  and a per-session consecutive-miss counter; past a threshold of 20, it
  fires once through the existing `adapterWarnings` strip (`onAdapterWarning`'s
  same UI, no new Rust command, no new Tauri event). Live-verified 2026-09-12
  it does **not** false-fire on a real, healthy v2.1.270 session (3 turns,
  correct decision card extracted, warning stayed silent) — confirms the
  threshold is calibrated correctly, though it means the tripwire's actual
  firing behavior on a genuine break is still unobserved live, only unit-
  tested. Gates clean: `npm run check` 26/26, `tsc --noEmit`, production
  build; no Rust or extraction-prompt changes, so no cargo/golden rerun.

- Antigravity re-entry sprint (2026-09-16, Plan 025): the maintainer
  explicitly authorized an isolated build on `feat/antigravity-session-reentry`
  despite the normal phase and pre-code live-test gates, then approved the
  current sprint after all §51 manual checks passed. No numbered phase was
  assigned. The branch emits synthetic `SessionStart` before
  `UserPromptSubmit` on each `PreInvocation` with `invocationNum == 0`,
  persists exact tethered bindings (with a scoped missing-cwd fallback), and
  selects `agy --conversation <id>` for PTY re-entry. Agy 1.2.4 restored a
  disposable prior conversation in a second CLI process. The Logic Loop dev
  app preserved title/color across quit/relaunch and re-entered the same
  conversation with correct prior-context recall. The maintainer reports
  the remaining projectless/outside-terminal, fail-open usability, and
  Claude/Codex/OpenCode regression checks passed. Setup now labels
  Antigravity re-entry supported. Final automated gates are in §51; merge is
  a separate action.

- Pi Agent adapter, Build steps 1-3 (2026-09-17, Plan 026): the maintainer
  explicitly authorized bypassing the literal `PHASE 26 ACCEPTED` token
  in-session, same precedent as Plan 025. Plan 026's other two dependency
  gates resolved differently: the branch-reconciliation gate (Plan 024) was
  moot — local `main` and `origin/main` were already reconciled at
  `d95a7c7` by the time this started — while Step 0's live Pi-contract
  verification was explicitly kept, not bypassed, and run first
  (`docs/TESTING.md` §53): installed Pi 0.85.1
  (`npm install -g --ignore-scripts @earendil-works/pi-coding-agent`,
  maintainer's explicit choice over the `curl | sh` alternative), confirmed
  session/tool-call/error event shapes, `--session <uuid>` context-recall
  continuity, and that a file dropped in `~/.pi/agent/extensions/` loads
  automatically with no settings.json entry and no trust prompt — one real
  deviation from upstream docs found and logged (`session_start.reason`
  never reports `"resume"`, non-blocking, Build step 2 doesn't branch on
  it). `src-tauri/src/pi.rs` (new) follows `opencode.rs`'s pure-function
  installer pattern (`plan_setup`/`plan_remove` decide from current file
  content, `pi_hooks_setup`/`remove`/`status` are thin fs wrappers) rather
  than opencode's JSON-array splice, since Pi's global extension directory
  auto-discovers a dropped file with no config file to edit. The generated
  extension maps `session_start`/`before_agent_start`/`tool_execution_end`/
  `agent_settled` to `SessionStart`/`UserPromptSubmit`/`PostToolUse`/`Stop`,
  captures only an allowlisted `command`/`file_path`/`description` from
  `tool_execution_start` in a `toolCallId`-keyed map cleared on
  `session_start`/`session_shutdown`, and never awaits its POST from inside
  a lifecycle handler. Verified two ways: `cargo test --lib` (14 new pi.rs
  tests plus an ingest.rs `RECOGNIZED_AGENTS`/tailer-gate update, 81/81
  overall) asserting the generated source's contract, and a live smoke test
  — the real generated string, extracted verbatim (not hand-transcribed),
  run in an actual Pi session against a throwaway mock ingest server on an
  isolated `$HOME` (the real dev app was live on its real ingest port at
  the time, confirmed via `lsof`, so this had to not touch it) — produced
  exactly the four expected POSTs in order with correct headers and a
  correctly bounded `PostToolUse` body. `AdapterId`, `ADAPTERS`,
  `adapterIdForHook`, the shared `ADAPTER_ACTIONS` map in
  `AgentStatusBar.tsx`, `scripts/onboarding-check.ts`'s pinned contract, and
  a new `scripts/pi-check.ts` (wired into `npm run check`) all extended;
  `ONBOARDING_VERSION` deliberately not bumped, per the plan. Pi's
  `capabilities.reentry` stays `false` until Build step 4 lands and its own
  live re-entry gate passes. Gates clean: `npm run check` 28/28, `tsc
  --noEmit`, production build, `cargo test --lib` 81/81, clippy. Build step
  4 (resume command) and step 5 (live macOS matrix) remain; see
  `plans/026-pi-agent-adapter.md` and `plans/README.md`'s status row.

- Pi Agent adapter, Build step 4 (2026-09-17, Plan 026): added the fixed
  `Some("pi") => format!("pi --session {sid}; exec {shell} -l")` arm to
  `resume_command` (`pty.rs`), matching Step 0's confirmed `--session
  <uuid>` contract. `valid_resume_id` needed no change — Pi's UUID ids
  already fit its alphanumeric/`.`/`_`/`-` set. New unit test
  `resume_command_selects_pi_syntax`; existing
  `resume_command_defaults_to_claude_syntax` already covers an
  unrecognized/rejected agent falling through to Claude's syntax rather
  than being guessed. Extended `scripts/reentry-check.ts` with a Pi case
  mirroring Antigravity's — no tailed transcript, latest tethered binding
  still restores `agent`/`tab_title`/`tab_color` correctly. The
  `agent=pi` + empty transcript-path sentinel + tailer-gate exclusion
  this step also asks to confirm were already covered by steps 1-3's
  `RECOGNIZED_AGENTS`/`is_transcript_path` work — no code change needed,
  just re-verified via `ingest.rs`'s existing tests. Gates clean:
  `cargo test --lib` 82/82, clippy, `npm run check` 28/28 (incl.
  `reentry:check`), `tsc --noEmit`, production build, `git diff --check`.
  Step 5 (live macOS matrix) remains; `capabilities.reentry` still gates
  on that live pass before flipping to `true`.

- Pi Agent adapter, Step 5 unattended groundwork (2026-09-17, Plan 026):
  while the maintainer was away, pushed the non-GUI, non-auth-dependent
  slice of Step 5 (`docs/TESTING.md` §54). Tauri's WKWebView has no CDP
  bridge, so none of this drove the actual app UI — that half of Step 5
  (toggle, tab spawn, tool detail/error rendering, disable-while-running,
  two-tabs-one-cwd, foreign-file UI error) is unchanged, still pending
  the maintainer. What's newly confirmed live: `SessionStart` fires
  correctly on real boot via a real `pi` process against a real mock
  ingest server; `/new` mid-process fires a second `SessionStart` with a
  distinct `session_id`; absent-ingest-server fail-open holds (extension
  swallows the failed POST, no hang, clean exit). Correctly stopped
  rather than worked around: this session's own permission guard
  declined a credential-access attempt when isolating `$HOME` blocked
  provider auth (Step 0's live smoke test had used a symlink into the
  real `~/.pi` for this, which needs a human's own action, not an
  unattended one) — so tool calls, multi-turn, and quit/relaunch
  `--session` continuity are still unverified, and Pi turns out not to
  persist a session file at all until a turn completes, so there was
  nothing to resume in the isolated environment regardless. One new open
  question surfaced, not yet explained: a fresh boot with no
  `--session`/`--continue` flag returned the *same* `session_id` as a
  prior run in the same `--session-dir` — worth the live matrix
  specifically checking whether a brand-new tab in a cwd with existing
  Pi history starts clean or silently resumes. All cleanup verified: no
  stray processes, real `~/.context-terminal` and `~/.pi` untouched
  (`cargo test --lib` 82/82, `git diff --check` clean throughout).

- Phase 35 (agent identity icons in terminal tabs): ACCEPTED and APPROVED
  2026-09-19 (PR #42). Two-row tab layout: status/state/age/auto-turn/counts/
  close on top, agent icon + project name on bottom. `Tab.agent` (structured
  hook identity, never PTY output) drives a small adapter→SVG mapping; a
  fresh shell with no session/agentState shows no icon rather than guessing
  Claude. Five live layout refinements during the same session (spacing/
  padding). Automated gates clean; broader regression matrix in
  `docs/TESTING.md` §59 recorded without claiming unrun cases. (Backfilled
  into this log 2026-09-19 — missing from the initial CLAUDE.md split.)

- Plan 032 (trust and responsiveness): BUILT 2026-09-19 — maintainer
  authorized in-session ("Let's start 032"), same precedent as Plans
  016/017/025/026/029. Fixed three bugs from the 2026-09-19 codebase review
  before further feature work: `ingest.rs`'s tailer could lose a transcript
  record on file replacement/truncation (offset advanced past unterminated
  fragments; the fd was never reopened on a new inode at the same path) —
  replaced with `TranscriptReader`, a byte-level incremental reader that
  buffers unterminated tails across polls and detects replacement via
  (dev, inode)/(volume, file-index) identity, cross-platform. `extractor.rs`'s
  LM Studio HTTP call had no total deadline, so a stalled local model wedged
  `extractorQueue.ts`'s serialized queue forever — added `timeout_global` via
  `ureq::Agent::config_builder()`, reusing the existing 120s CLI deadline for
  one policy across backends. `pty.rs`'s `pty_write` synchronously called
  `write_all` while holding the same per-session lock `pty_kill`/`pty_resize`
  need, so a backpressured child (busy TUI, full PTY buffer) could block
  those too, not just input — fixed with `spawn_ordered_writer`, a dedicated
  per-session thread draining an unbounded FIFO channel, so the blocking
  syscall never runs under any lock and multiple concurrent `pty_write`
  calls can't reorder each other (a risk plain `spawn_blocking`-per-call
  would have reintroduced). No PTY-cancellation release-blocker was hit.
  11 new Rust tests (7 ingest, 1 extractor, 3 pty), all using real file I/O /
  a real TCP listener / a mock `Write` — no new dependency. Automated gates
  clean: `cargo test --lib` 122/122, clippy, `npm run check` 32/32, `tsc
  --noEmit`, production build, `git diff --check`. Live manual pass
  completed by the maintainer on `npm run tauri dev`: large-paste order/
  responsiveness, bounded close (confirmed via process tree — no orphaned
  shell), LM Studio connection-refused fail-open (clean UI error, no hang),
  transcript replacement (safe-write swap over an active session's live
  transcript — 37 lines before/after, session kept responding normally,
  no data loss), and recovery. Not separately live-verified: the 120s
  deadline on a *stalled* (vs. refused) LM Studio response — unit-tested
  only (`lmstudio_request_respects_a_total_deadline`). `docs/TESTING.md`
  §60. Plan: `plans/032-trust-and-responsiveness.md`.

  Addendum, same session: live testing surfaced a separate real bug —
  `App.tsx`'s `adapterWarnings` state was append-only, so the
  `extraction_failed` banner never cleared even after fixing Sidebar LM's
  backend. Fixed: `decisions.ts`'s `extract()` gained an
  `onExtractionSucceeded` callback (fires whenever `run_extractor` returns
  successfully, regardless of whether that turn's JSON later parses),
  threaded through `enqueue`/`onTranscript`/`onStop` alongside the existing
  `onExtractionFailed`; `App.tsx` uses it to clear a matching
  `extraction_failed` warning. Structural warnings (schema drift, foreign
  hook) are untouched — they don't self-heal. Added a generic manual `×`
  dismiss button on every warning-strip entry (`SidePanel.tsx`). Caught and
  fixed a real mistake mid-fix: reformatting one `enqueue(...)` call onto
  multiple lines broke `decision-integrity-check.ts`'s literal-substring
  ordering contract lock; reverted to single-line. Gates clean: `npm run
  check` 32/32, `tsc --noEmit`, build, `git diff --check` (no Rust
  changes). Live-confirmed by the maintainer: auto-clear and the × button
  both "tested and working."

- Plan 033 (first useful session — launch flow + bookmark save integrity):
  MERGED 2026-09-20 (PR #44, `2f4fb1f`), but never logged here at the time —
  backfilled 2026-09-21. Steps 1–3 of `plans/033-first-useful-session.md`:
  (1) Setup modal gained an explicit "Start a session" launch state machine —
  folder pick with a real nonexistent/invalid-path check (no silent fallback
  to the home directory), agent-or-shell pick, waiting → connected driven
  only by a real tethered structured event, never PTY output or elapsed
  time; `pty.rs`'s `pty_spawn` now errors on an invalid cwd instead of
  silently dropping it (the exact gap `PLAN.md`'s drift check had flagged
  against `a87bafd`). (2) `BookmarksBar` add/update/delete now await actual
  persistence before clearing the form — a failed save keeps the typed
  values and shows an inline error with Retry instead of silently
  discarding the edit.
  **Doc/process gap, not a code gap:** this shipped without the literal
  `PLAN 033 ACCEPTED` gate this file's process calls for — `PLAN.md` still
  reads "Awaiting maintainer authorization. Not yet started" against the
  pre-merge `a87bafd` candidate, and `docs/TESTING.md`'s v4 section header
  still says "Not yet gated." Both are stale against `main` as of this
  writing and need reconciling, not treated as historical fact.
  **Manual test status:** live matrix run 2026-09-21 against the merged
  build (`docs/TESTING.md` v4 §11 + §9 re-verify) found four real bugs —
  filed the same day as `docs/TESTING.md`'s "Findings" section, repro steps
  included. All four have a code fix on `fix/dsh-path-and-readability` as
  of this writing: (1) `pty_spawn` gained a `strict_cwd` flag, set only by
  Setup's launch flow, that errors instead of silently substituting cwd
  when a picked folder is deleted before Start; (2) `board.rs`'s
  `read_board`/`write_board` no longer `create_dir_all` a project folder
  that doesn't exist yet — root cause was the Idea Board panel auto-seeding
  on tab-open, not the bookmark launch path itself; (3) Setup's Start
  button now also disables once a session has actually launched for the
  current pick, closing the timing window where a fast IPC round-trip let a
  genuine second click past the in-flight guard; (4) confirmed NOT a code
  bug via an isolated WAL-mode repro — the original chmod-restore test
  procedure only restored the main `.db` file, leaving `.db-wal` stuck
  read-only independent of any app restart. `tsc --noEmit`, `cargo clippy
  --all-targets -D warnings`, `cargo test --lib` (136/136, 9 new), `npm run
  check`, and `npm run golden` all clean; new regression tests cover (1)
  and (2) directly.
  **PLAN 033 ACCEPTED 2026-09-21.** Live re-run of v4 §11 + §9 against a
  rebuilt release app came back clean; `[FAIL]` markers in `docs/TESTING.md`
  flipped to `[x]`. `PLAN.md`'s gate section and `docs/TESTING.md`'s v4
  header updated to match — the doc-gate lag this entry originally flagged
  is reconciled.
  **Overlaps Phase 31's deferred clean-profile matrix (§43):** both exercise
  the same underlying tether-based Connected transition and the
  invalid-folder/no-silent-home-fallback path — §43's close-out disposition
  (2026-09-13) already flagged Phase 31 as pending supersession by this
  project-or-home launch-flow work (tracked there under the "Plan 021"
  precedent name; Plan 033's own scope note says Plan 021 was background
  only, not a separate work order — Plan 033 is what actually shipped it).
  Running v4 §11 covers §43's core agent-detection → Enable → Waiting →
  Connected flow and its invalid-folder case, so a v4 pass should fold that
  part of §43 in rather than re-running it separately. It does **not** cover
  §43's other, distinct checks: Escape/×/backdrop/Skip-for-now persisting
  `onboarding_version` 2, invalid adapter-config JSON → Setup failed → Retry,
  header-toggle/checklist state sync, the notification-permission opt-in
  click path, or keyboard-nav-during-streaming isolation — none of those are
  in Plan 033's scope (`PLAN.md`'s Out list excludes hook-installer and full
  onboarding-redesign work). After a v4 pass, close §43 as **SUPERSEDED by
  Plan 033** for the overlapping items only, and keep the remaining five
  checks as their own small residual matrix rather than carrying all ten
  forward as open debt.

- Hotfix (tab-identity hijack, off-phase): found live 2026-09-22 — a
  foreign session sharing a tab's `LOGIC_LOOP_TAB_ID` tether (e.g. a one-off
  second-CLI run as a subprocess inside an existing tab's shell) could
  overwrite that tab's `agent`/`sessionId`/`agentState`, flipping the Phase
  35 icon and silently corrupting resume identity. Fixed by extracting the
  tab-update reducer to `mergeTabIdentity` (`src/lib/ingest.ts`), gated on
  session ownership (`!t.sessionId || t.sessionId === p.session_id`), not
  just tether match. Covered by `scripts/tab-identity-check.ts` (wired into
  `npm run check`); automated gates (`tsc --noEmit`, `cargo clippy`, `npm
  run check` 34/34, `cargo test --lib` 136/136, `npm run build`, `git diff
  --check`) all clean. Live confirmation still open — see
  `docs/TESTING.md` §59's new regression subsection.

Update this file as phases are accepted.

- Phase 39 / Plan 039 (Pi decision extraction): **DONE 2026-09-22; live pass
  confirmed by the maintainer.** Literal `PHASE 39 ACCEPTED` received after PR 51 merged.
  Pi 0.85.1 live probing confirmed finalized `message_end` text blocks for
  user/assistant roles and safely distinguishable toolCall/toolResult traffic.
  The v2 generated extension posts strict `pi_message` synthetic transcript
  lines; ingest accepts them only from Pi/OpenCode; the existing decision
  pipeline is reused unchanged. Focused and full TypeScript/Rust gates pass;
  after launching the new dev build, the stale-v1 → enable-v2 flow and real Pi
  decision extraction passed live. No extraction prompt or schema changed, so
  golden was not run.

- Phase 40 / Plan 040 (DeepSeek Harness decision extraction): **BUILT
  2026-09-22; automated gates clean, rebuilt-app live matrix pending.** Literal `PHASE 40 ACCEPTED`
  received after PR 52 merged. An isolated `DSH_HOME` probe against Harness
  0.1.5-rc.2 confirmed finalized append-only `assistant/message` events after
  `whenIdle()`, including tool turns and cross-process resume. Adapter v2 posts
  explicit `deepseek_message` rows from the exact submitted line and committed
  visible text only; reasoning, tools/results, attempts, replacements, injected
  messages, terminal output, and persisted session files remain excluded.
  All 36 frontend checks, TypeScript, production build, 137/137 non-ignored
  Rust tests, Clippy with warnings denied, and `git diff --check` pass. The
  first sandboxed Rust run only failed because the existing LM Studio deadline
  test could not bind loopback; the required unsandboxed rerun passed.
  The first rebuilt-app probe found `src/messages.js` missing from the explicit
  Tauri resource manifest, so Harness could not load the v2 plugin. The fix
  adds that resource, makes status reject incomplete installs, and bumps the
  adapter to v3 so the broken v2 deployment is automatically stale.
  The rebuilt v3 then passed its first real extraction and re-entry test: a
  Decision card appeared and the resumed model correctly recalled the supplied
  number `1818`. DeepSeek retains model context but, unlike the other adapters,
  the custom runner does not replay prior chat text into the terminal; this is
  now documented as a visible-history UX limitation. Remaining live-matrix rows
  are still open.

- Phase 41 / Plan 037 Part C (Antigravity decision extraction): **DONE
  2026-09-24.** Literal `PHASE 41 ACCEPTED` received 2026-09-22. Scoped
  Antigravity transcript path gate + parser reuse the existing decision
  pipeline. First live check (2026-09-22, agy 1.2.8) was quota-blocked;
  retest 2026-09-24 on agy 1.2.9 passed — a real Antigravity question became
  a Decisions card in the correct project. Rebased on #56/#57 with all gates
  clean (`npm run check`, `tsc`, 140 Rust tests, clippy); merged via PR #55.
- Phase 43 / Plan 043 (momentum "↳ Ask" action): SHIPPED 2026-09-23, automated
  gates clean, live click-through passed. Manual pass caught a speaker-
  inversion bug — decision-sourced Next cards seeded the agent's own question
  verbatim instead of reply-framed; fixed to match `answerNow`'s
  `Re: "<question>" — ` wrapping. Idea-doc item 3 ("potential next
  actions") was scoped down twice in design discussion before any code: first
  from LLM-only to a deterministic-default design, then caught that
  `SidePanel.tsx`'s existing "Next" momentum card already read the same
  blockers/decisions/board data — corrected to extract that cascade into
  `src/lib/momentum.ts::computeMomentum` (characterization-tested identical
  to the prior inline logic) and add a second "↳ Ask" action to the existing
  card, reusing the `answerNow`/`ptyWrite` prefill pattern rather than
  building a new component. Step 0 then found no uniform turn-end error
  signal exists for hook-based adapters, so error-retry and the LLM-riding
  toggle (tier 2, opt-in, rides the existing per-turn extraction call) were
  dropped from this sprint rather than built on a guessed contract — they
  remain recorded in `plans/043-next-action-suggestions.md` for a later
  increment. See docs/TESTING.md §65.
- Phase 44 / Plan 044 (Codex tab identity with a shared daemon): **ACCEPTED
  2026-09-26** (literal `PHASE 44 ACCEPTED`). Root cause: Codex CLI 0.157
  (installed 2026-09-25) auto-starts a shared app-server daemon, and hooks run
  in the daemon's environment, so every bare `codex` reported the tab that
  first started the daemon. Fix: Setup and re-entry launch `codex --no-daemon`;
  zsh tabs get app-owned `ZDOTDIR` startup files (under `~/.context-terminal/zsh/`)
  that source the user's own and define a `codex` function adding the flag
  once. No user dotfiles, PATH, Codex config, or daemon touched. Same-tab
  session takeover was built, found unsafe in review (Codex run by Claude's
  Codex plugin inherits the Claude tab's tether), and reverted before release.
  Live §66 matrix passed: + tab, two tabs in one folder, bookmark, Setup +
  Re-enter, Claude tab with Codex plugin, shell preservation, daemon untouched.
  Deferred: launch registry + in-tab session replacement, bash/fish. Open:
  side-panel cards reported not working after close + Re-enter (unconfirmed).
- Phase 45 / Plan 045 (Codex launch registry and in-tab session
  replacement): **ACCEPTED 2026-09-27** (literal `PHASE 45 ACCEPTED`). Each
  managed Codex run registers a launch for its tab's PTY and carries it as
  `LOGIC_LOOP_TAB_ID=<tab>:<launch>`; a registered launch's first
  `SessionStart` replaces the tab's session. Within one launch, only
  `/clear`, in-TUI `/resume`, and `/fork` replace — `/new` does not (Step 0:
  it sends the same `startup` source as a child `codex exec`). Launch-less
  Codex events still bind an unbound tab (Decision A). Live §67 matrix
  passed all 10 items 2026-09-27: relaunch replaces, in-TUI switches,
  child exec doesn't switch the tab, Claude/Codex plugin stays Claude,
  Setup + Re-enter (`source=resume` on re-enter, session id preserved),
  stale-daemon fakes (bound tab unaffected, unbound tab binds per Decision
  A), two tabs no cross-talk, registration failure fails open
  (`launch=none`, Codex still works), daemon/shell untouched across
  rebuild, bash plain tether. Finding, not yet root-caused: tab A's idle
  dot stayed green after `/quit`, before any stale-daemon event — separate
  from the stale-daemon binding logic itself, which passed. Also flagged for
  follow-up, not confirmed as bugs: tab id changing across Setup Re-enter
  while session id persists, and decision cards appearing shared across two
  tabs in one folder. See docs/TESTING.md §67.
- Phase 47 / Plan 047 (first-run guided feature tour): **PHASE 47 ACCEPTED
  2026-09-28**, build complete same day, closure pending a live manual pass.
  Added a skippable, spotlight-style tour (`src/components/FeatureTour.tsx`)
  over the real side-panel sections — Decisions, Since You Left,
  Accomplished, Blockers, Next, Idea Board, Attention Inbox, header controls
  — via `data-tour-target` DOM attributes, dropping any step whose target
  isn't mounted rather than showing it broken. Deliberately does not seed
  fake data into any panel (would violate architecture invariant 3 — panels
  stay dumb SQL views over real events); the tour's own cards carry static
  explanatory copy instead. Gated by a new `tour_version` setting
  (`src/lib/repo.ts`), independent of `onboarding_version` on purpose, same
  reasoning already documented for `has_launched_session`. Auto-starts once
  after Setup closes on a stale/fresh `tour_version`; reopenable any time via
  a new "Tour" header button next to "Setup." `npx tsc --noEmit`, Clippy,
  151 Rust tests, the full `npm run check` (38 scripts), `npm run build`,
  and `git diff --check` all pass. A computer-controlled installed-app pass
  on 2026-09-28 exercised seven mounted cards and found three issues:
  compact-panel launch captured only two steps, a tall Blockers target put
  its card offscreen, and Tab escaped the tour dialog. The rebuilt app passed
  all three regression checks plus click-through, keyboard navigation,
  narrow-window positioning, and saved-version behavior after relaunch and
  Setup close. Fresh-profile auto-start and a real Since You Left digest
  remained untested at commit time. See docs/TESTING.md §69. **Closed
  2026-09-29**: maintainer wrote the literal `PHASE 47 ACCEPTED`, covering
  the two outstanding live cases.
- Phase 46 / Plan 046 (Codex cleanup investigation): **APPROVED 2026-09-27**;
  literal `PHASE 46 ACCEPTED` authorized implementation and `PHASE 46
  APPROVED` closed the phase. Read-only code and
  SQLite inspection found the cross-tab Decisions display comes from the
  Phase 17 project-wide query; stored rows retain session/tab identity.
  The maintainer chose owning-tab cards: the Decisions section, badge, and
  bulk dismiss now use tab/session ownership, while Attention remains
  project-wide. Answer Now can route to an active restored tab with the
  exact persisted session before Codex's first lazy hook; the panel guards
  against stale card rows during tab switches. The §67 tab-ID change matches
  close-then-new-tab resume, while same-tab restart and app ghost restoration
  reuse the tether. `SessionEnd` maps to green idle by the existing state
  contract. Focused/full frontend checks, TypeScript, build, 151 Rust tests,
  Clippy, and diff check pass. Computer-controlled testing in the installed
  app confirmed owning-tab decisions and badges, global Attention, scoped
  bulk dismiss, Answer Now, same-tab Re-enter, fresh-tab session resume,
  and app quit/relaunch ghost restoration. The active-tab session mismatch
  has no normal live panel click path and passed its focused routing check.
  See docs/TESTING.md §68.
- Phase 48 / Plan 048 (Home dashboard and Project Overview): **APPROVED
  2026-09-29** (literal `PHASE 48 APPROVED`, given alongside `PHASE 47
  ACCEPTED` in the same message). Origin: one external user-feedback session,
  2026-09-25. Adds a Home surface and per-project Overview reading only
  existing tables (bookmarks, session_bindings, decisions, blockers, notes,
  attention_state_observed, git_log, board) — no migration. Keeps Inbox as an
  optional triage view. See `plans/048-project-dashboard.md` for the full
  spec, §5 for the numbered implementation sequence, §7 for manual checks to
  land in docs/TESTING.md before close.

  **Build complete 2026-09-30, closure pending a live manual pass.** All 7
  implementation steps landed across 8 commits: surface/visibility plumbing
  (new `AppSurface` type, `effectiveVisibleTerminalIds`, and a real fix —
  `viewedId()`'s `activeIdRef.current` fallback would have silently marked a
  Home-surface background result as viewed, changed to `null`); a read-only
  `peek_board` Rust command distinct from `read_board`'s seed-on-missing
  behavior; `listProjectCatalog` unioning every table that carries a project
  key plus per-row `projectKeyOf` resolution for bookmarks; pure shaping in
  the new `src/lib/dashboard.ts` (`observedAgentTime`, `buildUpdateMarkdown`,
  `buildProjectCards`, `projectDisplayName`); the Home screen and Project
  Overview themselves (`HomeDashboard.tsx`, `ProjectOverview.tsx`,
  `CopyUpdateModal.tsx`, `DashboardErrorBoundary.tsx`); and Inbox/tour
  wiring (`attention` icon replacing `global-mail-*`, `inbox_badge`
  setting, a new opening tour card, `TOUR_VERSION` 1 → 2). Simplified versus
  the full §3 spec: no per-card "Continue" button or its ambiguous-tabs
  chooser, and the "Inbox" → "Activity" relabel was left for the explicit
  approval the plan calls for. `npx tsc --noEmit`, the full `npm run check`
  (39 scripts, incl. new `dashboard:check`), `npm run build`, `git diff
  --check`, and `cargo clippy`/`cargo test --lib` (155 passed) all pass after
  every commit. See `docs/TESTING.md` §70 for the manual checklist — none of
  it run yet.


### Phase 48 fix-it follow-up — 2026-09-30

Maintainer authorized the fix-it plan after the partial release pass found
Overview blockers. Read-only timing found 277 historical tether/JSON scans
needed 111.71s; the new session-owned production work-log query fetched relevant
rows in 0.168s. Overview now publishes independent bounded read states, avoids
clock-triggered reloads, coalesces outstanding work, and caches board/Git.
Decision counts, session/day attribution, Git timestamp units/full date-window
errors, draft minimization and modal focus are repaired. Startup preference
and workspace chooser were approved and implemented; Setup uses a portal so
Home startup can display it. Per-card Continue/full Actions are explicitly
deferred. Tests and release evidence: `docs/TESTING.md` §71. Phase 48 remains
NOT ACCEPTED; pending live checks remain disclosed. The maintainer authorized
committing and opening a PR; delivery proceeds as a draft pending those checks.

### Phase 48 bounded project identity revision — 2026-10-02

Maintainer approved bookmark colors and independent project nicknames before
closeout. Home card borders use canonical matching bookmark colors; new tabs
started through Overview inherit those colors and the project display name.
Existing workspaces keep their presentation. Overview provides a nickname
editor stored in per-project settings, with nickname → first saved matching
bookmark → folder fallback across Home, Overview and Copy update. Automated
gates pass; new live checks and previous gaps remain in TESTING.md.
Phase 48 remains NOT ACCEPTED; PR 67 closeout awaits manual acceptance.

### Phase 48 live-feedback follow-up — 2026-10-03

Approved compact parent/folder labels in zinc-400 on Home/Overview and a New
session tab button below existing Continue controls. Fresh-session actions reuse
openTab and project identity; Continue alone reuses existing workspaces. Required
automated gates pass; live checks remain in TESTING.md. Phase 48 not accepted.

### Phase 48 acceptance — 2026-10-03

Maintainer wrote `PHASE 48 ACCEPTED` and requested return to main. This closes
Phase 48, including approved Overview repairs, bookmark/nickname identity,
compact path labels and fresh-session actions. Maintainer confirmed the final
UI was good. Previously unrun manual scenarios remain disclosed rather than
being marked tested. Phase 49 implementation is not approved by acceptance.

### Phase 49 acceptance — 2026-10-03

Maintainer wrote `PHASE 49 ACCEPTED` after rebuilt-app review: "Looks great".
Accepted sidebar/header hierarchy, attached fold, Home/Tour placement, fixed
scrollbar and dismiss spacing, collapsed cleared blockers, compact completion
notices, blue Setup/hooks and orange Isolate Loop identity. Automated gates
pass. Previously unrun manual scenarios remain disclosed rather than marked
tested. Maintainer authorized opening a PR for the complete UI overhaul.

### Phase 50 acceptance — 2026-10-06

Maintainer wrote `PHASE 50 ACCEPTED` after live testing. Delivered Plan 050:
semantic color roles (Part A, incl. inline-RGB launcher rings and fan-out
glows missed by the first pass, now sky/neutral; Git log neutral grey),
Traffic and Sidebar LM hidden until usable (Part B) with an explicit
"Show in sidebar" toggle on the Setup Sidebar LM card (`sidebar_lm_pinned`),
Since-you-left on Home cards (Part C), a Sidebar LM popover viewport clamp,
and a clearer Home decision-count header. Automated gates pass; manual
scenarios not run are disclosed in docs/TESTING.md rather than marked tested.
Parked in docs/IDEAS.md: stale-decisions age-out (748 open decisions in the
real profile). PR #69.

### Phase 51 — Stale decisions (2026-10-06)

Maintainer wrote `PHASE 51 APPROVED` with a 14-day threshold, the combined
age + dormant-session rule and the proposed defaults (Plan 051). Built on
`feat/phase-51-stale-decisions`: derived stale predicate
(`src/lib/staleDecisions.ts`), excluded from Home counts/badges, Inbox, Overview
and momentum; collapsed `Stale (N)` group plus project-wide "dismiss stale" in
the sidebar; count line in Overview. Real profile: 303 of 765 open decisions
stale. Awaiting live checks (TESTING.md 23-30) and acceptance.

### Phase 51 acceptance — 2026-10-06

Maintainer wrote `PHASE 51 ACCEPTED` after live testing. The first PR build
failed CI: it renamed a constant a Rust test reads (and the agent had not run
`cargo test`), and the new check needed Node 22 while CI ran 20. Fixed (constant
restored, stale ids subtracted in `openDecisionsForProject`; CI to Node 22).
Full `cargo test --lib` (160 passed, 1 ignored) and clippy now run clean locally.
Unrun manual scenarios stay disclosed in docs/TESTING.md.

### Phase 52 — Next order, two-tier Blockers, working agreement (2026-10-07)

Maintainer wrote `PHASE 52 APPROVED` with all plan defaults except the
Detected tier, which starts with every row shown (Plan 052). Built on
`feat/phase-52-next-blockers`: Next cascade is now landing note, Now card,
oldest decision, unstarred planned card, with blockers removed; planned
picks say Start; landing picks show their age. Blockers split into project
blockers (manual, red cards, counted) and a muted Accomplished-style
Detected tier (regex rows, counted nowhere else, promote/clear). AGENTS.md
adapter matrix corrected and the working agreement added (cap raised to
4,096 bytes by maintainer decision); the local, gitignored CLAUDE.md imports
AGENTS.md and points to this file for phase status (fresh clones have no
CLAUDE.md, so Claude reads AGENTS.md directly); README extraction claims
corrected. Gates:
`tsc`, full `npm run check`, `vite build`, `cargo test --lib` (160 passed, 1
ignored), clippy, `git diff --check`. Awaiting live checks (TESTING.md
Phase 52, items 31-40) and acceptance. The 2-week working-agreement trial
starts at merge (baseline in Plan 052).

Live-review follow-ups the same day (Plan 052 revisions 7-9): Detected
collapses to the newest 5 with `＋N`; Detected header, "clear detected" and
row labels tinted to match Blockers; promoted cards keep the label-over-
detail layout (`source = 'promoted:<label>'`). Gates re-run green.

### Phase 52 acceptance — 2026-10-07

Maintainer wrote `PHASE 52 ACCEPTED` after reviewing the rebuilt app,
including the revision 7-9 follow-ups ("This is beautiful!"). Individual
TESTING.md Phase 52 items were not reported one by one, so they stay
unmarked rather than recorded as tested. The working-agreement trial starts
at merge, with landing mode switched to Auto; reviews at +7 and +14 days
against the baseline in Plan 052.

### Phase 53 — Detector precision (2026-10-07)

Maintainer wrote `PHASE 53 APPROVED`, decisions 1-5 as recommended. Built on
`feat/phase-53-detector-precision` (Plan 053). Step 1 audit (plan table):
Claude, OpenCode (`metadata.exit` + `output`) and Antigravity (`is_error` +
`error`) have a structured failure signal and are wired; Codex, Pi and
DeepSeek have none and produce no detected rows. Claude now registers
`PostToolUseFailure` (matcher `Bash`); detectors scan only failed-command
text via `detectorTextFor`, never successful `PostToolUse` output; "No such
file or directory" dropped from Missing file/module. `hooks_status` now
reports off/partial/on; a partial install shows **Update** (re-runs the
idempotent setup; settings.json changes only through the app's toggle).
Plan revision 1 added the OpenCode and Antigravity branches. Gates: `tsc`,
full `npm run check`, `vite build`, `cargo test --lib`, clippy, `git diff
--check` (results in the phase report). Awaiting live checks (TESTING.md
Phase 53, items 41-47) and acceptance.


### Phase 53 revision 2 — Codex detector gap (2026-10-07)

Maintainer authorized a Codex-only scope extension within Phase 53.
Context7 and current Codex source show no failure-specific hook, but recent
rollout files and read-only DB structural counts confirm persisted
`event_msg.item_completed` / `CommandExecution` items with integer
`exit_code` and text `aggregated_output` (DB: 3,532 zero / 255 non-zero).
`exec_command_end` is transient, not persisted. Codex failures now use the
existing transcript listener and detector persistence path; integer
non-zero exits qualify, successes and malformed/missing fields do not.
Hook text stays unscanned. No hook registration/configuration, second
route, terminal input, extraction prompt or historical-row changes.
Legacy rollouts lacking completion fields remain invisible. Revision 2 is
explicit in Plan 053; TESTING item 45 is superseded by new live item 48.
Verified: focused `detectors:check`, `opencode:check`, full `npm run check`,
`npx tsc --noEmit`, `npm run build`, `cargo test --lib` (162 passed, 1
existing live-session test ignored), clippy with warnings denied, and
`git diff --check`. Sandbox IPC/socket failures passed on permitted reruns.
Build retains its large-chunk warning. Golden not run (prompts unchanged).
Rebuilt-app live checks passed (Claude Update, failure row, no row on
successful detector-source read, Codex failure/success, hooks off/on). OpenCode
non-zero stays fixture-only; the ~7/day baseline is a one-week watch.
**PHASE 53 ACCEPTED** (2026-10-07).

### Hotfix — re-entry launch folder (2026-10-07)

Off-phase, authorized in-session. Ghost tabs restored with `cwd =
project_key` since Phase 6 (`0ab71be`), and Re-enter spawned `claude
--resume` there. A session started in a subfolder resumed one level up,
Claude reported a nonexistent transcript path, and the tailer went blind
(two NSSA sessions live; read-only DB check, paths and IDs only). Tabs now
carry `resumeCwd` from SessionStart / the binding's `cwd`;
`restartSpawnCwd` (`src/lib/pty.ts`) uses it for resumes only. Gates pass;
live items 49-52 in docs/TESTING.md pending.

### Phase 54 — Context meter (2026-10-07)

Maintainer wrote `PHASE 54 APPROVED`, decisions 1-4 as recommended. Built on
`feat/phase-54-context-meter` (Plan 054). A subtle `ctx` bar + percent sits
right-aligned in the Idea Board's top bar (collapsed and expanded) for the
active tab. Claude: `emit_statusline` now also forwards the statusLine's
`context_window`; the meter shows its `used_percentage` (input-only, same as
`/context`), hidden without the wrapper and while `current_usage` is null
(before the first response, after `/compact`). Codex: rollout `token_count`
events already flowing through `onTranscriptLine` give
`last_token_usage.total_tokens / model_context_window`. Pure parsers in
`src/lib/contextMeter.ts` read numeric fields only; state is transient (not
persisted), same precedent as Plan 023. Gates: `context-meter:check`, full
`npm run check`, `npx tsc --noEmit`, `npm run build` (existing large-chunk
warning), `cargo test --lib` (162 passed, 1 ignored), clippy `-D warnings`,
`git diff --check`. Golden not run (prompts unchanged). Awaiting live checks
(TESTING.md Phase 54, items 53-60) and acceptance.

Live-review follow-up the same day: the meter's text matches the Idea Board
label size (`text-xs`) and its bar is wider (`w-12` → `w-16`).

Live checks 53-59 passed on the rebuilt app; 60 (amber/red thresholds) not
reached live, accepted to watch in use. **PHASE 54 ACCEPTED** (2026-10-07).

### Phase 55 — Adoption blockers (2026-10-07)

Source: outside feedback (a prospective user's Claude called the app a
"non-starter"). Maintainer wrote `PHASE 55 APPROVED`, decisions 1-4 as
recommended. Built on `feat/phase-55-adoption-blockers` (Plan 055).
(A) Claude's multiple-choice prompts (`AskUserQuestion`, a tool call the
transcript extractor never saw) now become Decision cards straight from hooks:
new `PreToolUse` entry matched to `AskUserQuestion` opens a card per question
with its options and sets the tab waiting; the existing PostToolUse answers it;
a Stop or new prompt dismisses an escaped one. No model call
(`src/lib/askUserQuestion.ts`). (B) Tab-only Claude install: Setup → Claude →
*Logic Loop tabs only* moves hooks and the status-line wrapper to
`~/.context-terminal/claude-settings.json`, passed by an app-owned zsh
`claude` function as `--settings`; `~/.claude/settings.json` is never
written. Global stays the default. (C) README states the Sonnet default, the
~1.4k-token per-call overhead and that multiple-choice cards are free.
Extractor model unchanged (Sonnet). Gates: `ask-user-question:check`, full
`npm run check`, `npx tsc --noEmit`, `npm run build` (existing large-chunk
warning), `cargo test --lib` (167 passed, 1 ignored), clippy `-D warnings`,
`git diff --check`. Golden not run (prompts unchanged). Awaiting live checks
(TESTING.md Phase 55, items 61-69) and acceptance.

Live fix during testing (item 61 passed): the card landed 7.2s after
`PreToolUse` because it shared the extractor queue with an in-flight Sonnet
call from the previous turn's Stop. Multiple-choice writes now run on their
own chain in `decisions.ts`; ordering is kept among them only.

Live checks 61-69 passed on the rebuilt app: Global → tab-only → Global left
`~/.claude/settings.json` byte-identical; re-entry resume spawns with
`--settings`; outside terminals stay silent. Known caveat (TESTING.md item 64):
Claude sessions already running at Switch time go silent until restarted.
**PHASE 55 ACCEPTED** (2026-10-07).

### Phase 56 — Haiku 5.5 default Sidebar LM (2026-10-08)

Plan: `plans/056-haiku-default.md` (`PHASE 56 APPROVED`, decisions 1-4 as
recommended). Branch `feat/phase-56-haiku-default`. Claude Sidebar LM
default `sonnet` → pinned `claude-haiku-5-5` (extraction, landing notes,
commit messages; `extractor.rs`). Evidence: golden 140/140 over 10 full runs
and 50/50 on `09-question-in-code` (Haiku 4.5's ~1-in-7 miss); bench 42/42
per model, Haiku ~10× cheaper uncached and 0.5 s faster at the median.
Sonnet is pinned as `claude-sonnet-5-5` in Sidebar LM copy (bare `sonnet`
still accepted); the warning names both verified models, case-insensitive
(macOS autocapitalized `sonnet`). `npm run golden` defaults to Haiku and
prints median cost/time per call. README prices both models. Gates: golden ×3 (Haiku) +
×1 (`EXTRACTOR_MODEL=sonnet`) clean, `npm run check`, `npx tsc --noEmit`,
`npm run build` (existing large-chunk warning), `cargo test --lib` (167
passed, 1 ignored), clippy `-D warnings`, `git diff --check`. Live checks 70-73 passed
(spawns confirmed `--model claude-haiku-5-5`; landing note and commit
message drafts usable). **PHASE 56 ACCEPTED** (2026-10-08).

### Phase 57 — Human time in projects (2026-10-08)

Plan: `plans/057-time-in-projects.md` (`PHASE 57 APPROVED`, decisions 1-4 as
recommended, 15 min idle cap). Two new append-only event types beside
`tab_left`, same writer and bound-session rule: `tab_entered` (tab joins the
visible set while focused, or window refocus) and `tab_active` (human input
presence — keydown/pointerdown/wheel, never content — at most one per tab per
minute). `humanTime` (`dashboard.ts`, pure) counts per-tab intervals capped
at 15 min, nothing from `tab_left`, unions a project's tabs, clips to the
range, splits by local day. Project Overview shows "Your time" beside agent
time; Copy update gains a **Time** section (per-day lines + total). History
starts clean (no backfill). Plain shell tabs without a session aren't
counted. Query has no `events(type)` index: 0.15 s on a 262k-row DB.
Revised live: the time row moved to the top of Project Overview (info-tinted
card, larger totals, range tabs now page-wide), "tracking since" no longer
counts pre-057 `tab_left` rows, and the card adds an all-time total. Live
checks 74-79 passed (stopwatch 5/5 min, time away 0, idle 20 → 15, split
5 not 10, Copy update Time section, `tab_active` ≤1 per tab-minute).
**PHASE 57 ACCEPTED** (2026-10-08).

### Phase 58 — Compact re-entry brief (2026-10-08)

Plan: `plans/058-reentry-brief.md` (`PHASE 58 APPROVED`, decisions 1-4 as
recommended). The Since You Left card becomes a four-field brief: project ·
agent · branch, Goal (board Now card only), You left (landing note),
Changed (files · commands · turns, or loop iterations), Needs you (new
decisions · agent waiting), Next (momentum, hidden when it repeats the
note). Changed expands to files (each opens the diff pop-out) or the loop
digest; Needs you and Next jump to their sections; agent's last words are
collapsed by default. Shows whenever the tab has been left and there's
activity, a note, or something waiting. `buildBrief` (`delta.ts`) is pure;
no ingestion, migration, Rust or model call. Revised live (6 revisions in the plan):
failed commands now counted (Claude Code's `PostToolUseFailure` — a Phase 14
gap), context line wraps so the dirty ● shows, Changed toggles only when
there's something to open and opens inline, Next hidden when it repeats the
note or the Goal, and the card is titled **Progress** when you watched the
activity live (Plan 057's `tab_entered`). Live checks 80-86 passed.
**PHASE 58 ACCEPTED** (2026-10-08).

### Phase 59 — Token spend meter (2026-10-09)

Plan: `plans/059-token-spend-meter.md` (`PHASE 59 APPROVED`, decisions 1-5
as recommended, Decision 5 amended). Source: IDEAS "Token spend: TSPM +
cost by project", with a Codex spend-source spike and a Checkpoint 0
sampler/reconciliation. Three checkpoints:
(1) `SubagentStart`/`SubagentStop` hooks for Claude and Codex (Codex gains
an "outdated"/update path that keeps existing entries and their trust in
place); subagent hooks never start a tailer or touch parent tab state;
"N subagents" badge on Home cards and the dock, keyed by tab tether, "?"
for a possibly-lost Stop, aging out after 10 min.
(2) A usage-only Rust reader (`usage.rs`) and migration 13
(`usage_records`): Codex rollouts for a root session across all date
dirs (parent, workers, guardians), backfilled and followed, never fed to
extraction. Effort units (fresh 1 / cache read 0.1 / cache write 1.25 /
output 5), not dollars.
(3) Claude transcripts plus `subagents/`, input normalized, latest
snapshot per `message.id`.
UI: dock chip, Home card line, Overview "Agent spend" (two columns, per
thread, coverage). Revised live (9 revisions in the plan): badge keyed by
tether after a stale-binding miss; fixed-scale 15-bar sparkline instead of
self-scaled glyphs; rate window grows with the session (1-5 min) plus a
last-1-min tooltip figure; bars blue / amber ≥110k / red ≥200k units/min
from the maintainer's own history. Live checks 87-95 passed (94 reconciled
exactly with Claude's `modelUsage`; 92 showed a real 89k cache-expiry turn
after restart). Open: hook delivery lagged 30-50 s under a subagent burst
(pre-existing, LANDMINES); per-user thresholds parked in IDEAS.
**PHASE 59 ACCEPTED** (2026-10-09).
Merged to `main` via PR #88 (2026-10-09).

### Phase 60 — Seen ≠ reviewed ≠ resolved (2026-10-09)

Plan: `plans/060-seen-reviewed-resolved.md`; **PHASE 60 APPROVED**
(2026-10-09), defaults 1–4 including the documented provenance limitations.
Source: IDEAS C (first half), the pair to Phase 58's
brief in that file's suggested sequence. Docs sync in the same change:
ROADMAP's Plan 048 row (was "build in progress") and spend follow-on (spend
shipped in Phase 59, cost by project still gated), IDEAS shipped markers for
TSPM (059) and Plan 050's two entries.

Built on `feat/phase-60-seen-reviewed`: migration 14 starts tracking clean;
Accomplished keeps seen results until a result-specific review/dismiss or a
subsequent explicitly human-labelled prompt. The SQL selects the newest row
before resolution; older results never resurface. Rows carry session/tab
identity and Open navigation; closed tabs stay reviewable. Next decisions
use Ask / Delegate / Dismiss, never a Done→answered write. The brief has
separate review and decision links. Project Overview callback wiring follows
the momentum interface without changing its behavior.
Built-app checks 96–103 passed, including restart persistence and maintainer
Dock badge observation. **PHASE 60 ACCEPTED** (2026-10-09).

Verification: focused queue/momentum/delta/unclaimed checks,
`npm run opencode:check`, `npm run check`, `npx tsc --noEmit`,
`npm run build`, `cargo test --lib` (177 passed, 1 ignored),
`cargo clippy --all-targets -- -D warnings`, `git diff --check` passed.
Before PR submission, full `cargo test` and `review-queue:check` also passed.
Sandbox localhost/IPC restrictions required escalated check execution.
Build emits the existing chunk-size warning. No golden (no prompt change).

### Phase 61 — Open in editor / Show in Finder (2026-10-10)

Plan: `plans/061-open-in-editor.md`; **PHASE 61 APPROVED** (2026-10-10),
defaults 1–3 with Decision 2 revised to the dashboard project view after
the maintainer's mockup. Source: field feedback from a non-user vibe-coder
who lives in VS Code; recorded in IDEAS "Editor-native users".

Built on `feat/phase-61-open-in-editor`: `pty::open_in_editor` resolves the
agent-reported path inside the project (canonicalized, so `..` and
symlinks that escape are rejected, regular files only) and opens it with
the named editor via `open -a` on macOS, never the default handler.
Setting `editor_app` (default Visual Studio Code). One shared
`OpenInEditor` component on the diff modal and on the dashboard project
view's path line; Show in Finder uses the opener plugin's
`revealItemInDir`, already allowed by `opener:default`. No capability or
schema change. ROADMAP's Windows gap table gained the non-macOS fallback.

Verification: `cargo test --lib resolve_inside` (3 new tests),
`npm run check`, `npm run opencode:check`, `npx tsc --noEmit`,
`npm run build`, `cargo test --lib` (180 passed, 1 ignored),
`cargo clippy --all-targets -- -D warnings`, `git diff --check` passed.
Live: `open -a <missing app>` exits 1 with "Unable to find application
named …", which is the error the UI shows. Built-app checks 104–110
pending. No golden (no prompt change).

Built-app follow-up (2026-10-10, Codex computer use): macOS checks 104–106
and 108–110 passed, with labeled structured-hook fixtures for file rows
and the actual project for dashboard actions. Executable `x.command`
opened as text in both VS Code and TextEdit; `/tmp/pwn` stayed absent.
Check 107's missing-app error and correction passed; quit/relaunch
persistence remains pending at the maintainer's explicit request to
preserve live Claude/Codex sessions. Original editor preference restored,
test tab/bookmark removed, and focused `resolve_inside` tests passed 3/3.
Details and fixture-coverage limits are in `docs/TESTING.md` Phase 61.
No source changes or phase acceptance in this pass.

Restart follow-up (2026-10-10, Codex computer use): the maintainer quit
and reopened Logic Loop. The editor field still showed Visual Studio Code
without resaving, and Open in editor successfully handed the project to
VS Code. Check 107 is now passed; all macOS UI checks 104–110 are complete
with the fixture-coverage limits documented in `docs/TESTING.md`.
Windows/non-macOS behavior remains unverified. Phase acceptance is still
the maintainer's decision; no source changes or next-phase work.

Maintainer UI fix (2026-10-10): button order is now Show in Finder ·
Open in editor · change editor, so the editor setting sits beside the
action it configures (both placements share `OpenInEditor`). `tsc` and
`build` passed; `git diff --check` clean.
Maintainer rebuilt and confirmed the reordered buttons still work.
**PHASE 61 ACCEPTED** (2026-10-10).

### Phase 62 — Markdown editor for project instruction files (2026-10-10)

Plan: `plans/062-markdown-editor.md`; **PHASE 62 APPROVED** (2026-10-10),
defaults 1–4 (`.claude/CLAUDE.md` included, Reload + Overwrite, 1 MB cap,
board.md listed). Partial reversal of IDEAS "Editable code view pop-out",
markdown only; code editing still not recommended.

Built on `feat/phase-62-markdown-editor`, first stacked on the Phase 61
branch while PR #90 was open, then moved onto `main` (`c5cc736`) after it
merged. New
`markdown.rs`: `md_list` (fixed set, then root `*.md`; out-pointing
symlinks and >1 MB dropped), `md_read`, and `md_write` with
compare-and-swap against the exact text loaded. A name must be in a fresh
list, then pass `pty::resolve_inside`. `MarkdownEditor` view replaces the
overview body (Markdown button first on the path line), with a plain
textarea, Cmd+S, CRLF round-trip, a conflict banner (Reload / Overwrite),
focus re-read, 061's Open in editor beside the filename, and a reload note
under agent memory files. Two stated build revisions: unsaved drafts are
kept in memory (marked `●`) instead of discard prompts, since a prompt
can't catch leaving via a terminal tab; and the button always shows, with
an empty state.

Verification: `cargo test --lib markdown` (5 new tests),
`npm run markdown-editor:check` (new, in `npm run check`), `npm run check`,
`npm run opencode:check`, `npx tsc --noEmit`, `npm run build`,
`cargo test --lib` (185 passed, 1 ignored),
`cargo clippy --all-targets -- -D warnings`, `git diff --check` passed.
Built-app checks 111–119 pending. No golden (no prompt change).

Maintainer revisions before the manual pass (2026-10-10), recorded in the
plan: (1) the file list also covers `docs/*.md`, one level; (2) a segmented
Overview | Markdown toggle beside the title replaces the path-line button,
and the header stays in both views (the editor is body-only); (3) header
regrouped: session actions (Continue control, New session tab) top-right,
housekeeping (Copy update, Pin, Archive) on the path row. New check 119
covers the layout. Gates re-run green: `npm run check`,
`npm run opencode:check`, `npx tsc --noEmit`, `npm run build`,
`cargo test --lib` (185 passed, 1 ignored), clippy, `git diff --check`.

Second revision (maintainer, 2026-10-10): syntax colours in the editor. A
colour layer under a transparent textarea (no new dependency, still no
preview; tokens render as React text only). `#` and `##` headings, list
markers, bold, code, links, `@imports`, fences, quotes and rules each get
a colour. New check 120; tokenizer asserts added to
`npm run markdown-editor:check`. Gates: `npm run check`,
`npm run opencode:check`, `npx tsc --noEmit`, `npm run build`,
`git diff --check` passed (no Rust change).

Built-app checks 111–120 passed (Codex computer use; 116's `/clear`
reload confirmed by the maintainer); results in `docs/TESTING.md`.
**PHASE 62 ACCEPTED** (2026-10-10).

### Phase 63 — Diff pop-out shows unstaged edits and new files (2026-10-10)

Plan: `plans/063-diff-unstaged-fallback.md`; **PHASE 63 APPROVED**
(2026-10-10), defaults 1–3: HEAD first, then staged, then new file;
3,000-line render cap; new-file text only inside the tab's project.
Source: IDEAS "Half 1c", found testing Phase 62.

Built on `feat/phase-63-diff-fallback`.
- `pty.rs`: `git_diff_head` (shares a `git_diff_blocking` helper with
  `git_diff_cached`) and `git_new_file`. `git_new_file` runs
  `resolve_inside`, then `ls-files --others --exclude-standard` with
  `--literal-pathspecs` and a root-relative path, then reads ≤1 MB of
  UTF-8 via `markdown::read_text`, now `pub(crate)`.
- `diff.ts`: `newFileDiff`, `pickDiff`, and `loadFileDiff` returning
  `{ source, text } | null`.
- `DiffModal`: a source label, a "not only this turn" note for HEAD, a
  3,000-line cap and new empty-state copy.
- Commit & Push footer unchanged.

Stated revisions: the cap is an inline slice, with no helper or assert. An
extra Rust case covers literal pathspecs, and a mutation check confirmed
it fails without the flag.

Verification: `cargo test --lib git_` (2 new tests), `npm run diff:check`,
`npm run check`, `npm run opencode:check`, `npx tsc --noEmit`,
`npm run build`, `cargo test --lib` (187 passed, 1 ignored),
`cargo clippy --all-targets -- -D warnings`, `git diff --check` passed.
Built-app checks 121–128 passed (Codex computer use with labeled synthetic
hook fixtures; evidence and coverage limits in `docs/TESTING.md`).
**PHASE 63 ACCEPTED** (2026-10-10). No golden (no prompt change).

### Phase 64 — Remember human-confirmed decisions (2026-10-14)

Plan: `plans/064-decision-log.md`; **PHASE 64 APPROVED** (2026-10-14),
defaults 1–5: Remember on open cards plus answered/delegated closed rows;
no status change; sharing in Project Overview; missing instruction files
never created; DECISIONS.md listed in the Markdown view. Source: IDEAS
"Human-confirmed project decisions" build brief.

Built on `feat/phase-64-decision-log` (Parts A and B, no slip).
- `board.rs`: `read_decision_log` (fail open to ""),
  `append_decision_log` (single `- D-` line ≤1,000 bytes, header via
  `create_new`, `OpenOptions::append`), `write_decision_log`
  (compare-and-swap, supersede only), private `ensure_union_merge`, and
  `decision_log_travel` (`has_own_repo`, now `pub(crate)`, then
  `git check-ignore -q`, fail open to tracked).
- `markdown.rs` `FIXED` gains `.logic-loop/DECISIONS.md`.
- `src/lib/decisionLog.ts`: formatter, ids, entry/trailer parsing,
  supersede, link-line add/remove, command wrappers.
- `RememberEditor.tsx` inline under cards; `SidePanel.tsx` `◆ remember` /
  "Remembered as D-…"; `ProjectOverview.tsx` "Remembered decisions" block
  with Claude/Codex Share/Unshare and the "won't travel" note.

Stated revisions: the header lives only in Rust (the plan's TS `HEADER`
had no caller once Rust writes it). Decision/Reason/Revisit inputs carry
`maxLength` at the caps; the formatter still enforces them. Remember is
hidden on dismissed closed rows, as planned.

Verification: `cargo test --lib decision_log` (6 new tests),
`npm run decision-log:check`, `npm run check`, `npm run opencode:check`,
`npx tsc --noEmit`, `npm run build`, `cargo test --lib` (193 passed,
1 ignored), `cargo clippy --all-targets -- -D warnings`, `git diff --check`
passed. Built-app checks 129–138 passed (evidence in docs/TESTING.md).
**PHASE 64 ACCEPTED** by the maintainer on 2026-10-15. The two-week
experiment review remains a follow-up. No golden (no prompt change), no
migration.

### Phase 65 — Idea Board modes (2026-10-15)

Plan: `plans/065-idea-board-modes.md`; **PHASE 65 APPROVED** by the maintainer
2026-10-15. Implemented List / Kanban / Workflow over the existing board
format. Mode changes only update a per-project setting; no status migration.
Kanban preserves original status labels and maps lane changes to
planned/building/done. Same-lane selection preserves idea/later.

Added pure view/matching helpers and focused board checks. The board's inner
component is keyed by project, with stale-load guards, serialized preference
writes across remounts, guarded unique-title matching instead of stale-offset
fallback, pending-mutation exclusion, and error/draft retention. Existing
Momentum/Overview semantics and the maintainer's board remain unchanged.
No new dependencies, Rust changes, schema changes or prompt changes.

Verification: board/opencode/full frontend checks, TypeScript and production
build passed; Rust library tests (193 passed, 1 ignored) and clippy passed.
Initial fixture socket sandbox restrictions were resolved by rerunning with
local-socket access. Installed-app checks covered presentation/file identity,
grouping, mutations, empty boards, per-project modes/drafts, stale-card guards,
external edits and basic switching isolation. A short-window dock overflow
was fixed by clamping to workspace height with a terminal reserve; the fix
passed component/CSS computer-use regression checks and all automated gates.
Rebuilt installed-app verification, restart/preferences failure injection and
forced slow-I/O races remain coverage limits in docs/TESTING.md.
Read-before-write is still not atomic against external file writers.
**PHASE 65 ACCEPTED** by the maintainer on 2026-10-15 with these recorded
coverage limits. Phase 66 not begun.

### Phase 66 — Light mode (2026-10-17 → 2026-10-18)

Plan: `plans/066-light-mode.md`; **PHASE 66 APPROVED** by the maintainer
2026-10-17 (defaults, toggle in the titlebar). System / Light / Dark theme
for app chrome; terminal pane untouched. One CSS override block re-points
zinc to a warm neutral scale on #F5F0E8 (raised surfaces #E7E2DA) and
re-shades the Plan 050 role tokens; no class rewrites. Preference lives in
localStorage and is applied before first render. Titlebar holds Tour and the
theme toggle. `public/*.svg` icons darken in light via `.mono-icon`.
No new dependencies, Rust, schema or prompt changes.

Verification: `npm run check` (new `theme:check`), `npx tsc --noEmit`,
`npm run build`, `git diff --check`. Rust untouched (cargo not rerun).
Maintainer rebuilt and reviewed the installed app between tuning rounds; a
preview-harness Playwright pass covered toggle behavior and the light
surfaces (docs/TESTING.md). **PHASE 66 ACCEPTED** by the maintainer on
2026-10-17; post-acceptance tuning (palette, icons, Tour placement) done at
the maintainer's request on 2026-10-18. Titlebar drag and the pre-JS launch
frame remain installed-app checks.

### Phase 67 — Drag Idea Board cards (2026-10-19)

Plan: `plans/067-idea-board-drag.md`; **PHASE 67 APPROVED** by the maintainer
2026-10-19 with within-column reorder added. Cards move by dragging their
header: another column changes status, the same column (or List view)
reorders the file. Pointer events, not HTML5 drag (the webview's file-drop
handler swallows DOM drops). Status select kept as a focus-revealed keyboard
path. New `placeCard` (`board.ts`) and `dropCard` (`boardModes.ts`) move a
card's block verbatim; a drop into the current visible slot writes nothing.
Mid-phase revisions at the maintainer's request: board-view select replaced by
List / Kanban / Workflow pills; page-wide `select-none` during a drag fixes
WebKit highlighting labels mid-drag.
No new dependencies, Rust, schema or prompt changes.

Verification: `npm run check` (board checks extended), `npx tsc --noEmit`,
`npm run build`, `git diff --check`. Rust untouched (cargo not rerun).
Preview-harness Playwright pass covered Workflow/Kanban/List drags, no-op
drops, click-through and the focus-revealed select (docs/TESTING.md).
Maintainer rebuilt and used the installed app between rounds (the selection
bug came from that pass). **PHASE 67 ACCEPTED** by the maintainer on
2026-10-19. Release-outside-window, Finder file drop and external-rename
checks were not individually confirmed; listed in docs/TESTING.md.

### Phase 68 — Stop the events table growing (2026-11-06 → 2026-11-15)

Plan: `plans/068-events-storage.md`; **PHASE 68 APPROVED** by the maintainer
2026-11-06. Stacked on PR #100 (migrations 15 and 16, `events` indexes).
Built on `feat/phase-68-events-storage`: transcript lines with no readable
text are no longer stored, fallback dedupe keys are a fixed-size hash, and a
human-triggered "Reclaim space" action, offered once by a side-panel nudge,
deletes old unreadable lines, clears their keys and runs `VACUUM`. The cleanup
is a one-time, human-confirmed exception to the append-only rule. No schema
change, app Rust, prompt change or new dependency. Stated revisions 1–5 are in
the plan.

Verification: `npm run check` (new `compaction:check`), `npx tsc --noEmit`,
`npm run build`, `cargo test --lib` (195 passed, 1 ignored),
`cargo clippy --all-targets -- -D warnings`, `git diff --check`, rerun
2026-11-15. Preview-harness pass in dark and light (docs/TESTING.md).

Installed-app run: the maintainer ran the cleanup from the nudge on 2026-11-14
without the planned before/after checks. A retroactive row-level comparison of
the 2026-11-06 backup against the live database on 2026-11-15 passed: 18.41 GB
to 2.58 GB, all 23,601 readable transcript lines kept byte-identical, all
352,534 unreadable ones removed, all 136,858 other event rows untouched, and
8 days of new transcript rows all readable with keys of 134 chars at most.
A second run by the maintainer on 2026-11-15 finished in 10–15 s and reclaimed
about 1 MB while a terminal kept printing every second, and no nudge appeared
after relaunch. Not checked: the landing draft, hook exit codes during
`VACUUM`, and `Not now` on the installed app (docs/TESTING.md).
**PHASE 68 ACCEPTED** by the maintainer on 2026-11-15 with these recorded
coverage limits.

### Phase 69 — Stop slow leaks in a long-running app (2026-11-15)

Plan: `plans/069-uptime-hygiene.md`; **PHASE 69 APPROVED** by the maintainer
2026-11-15 with the default decisions (30-minute idle window, 2,000-char cap
with failures kept whole, old payloads left alone, all four parts in one
phase). Built on `feat/phase-69-uptime-hygiene`: transcript tailers hold no
file handle and park their reader after 30 quiet minutes, resuming at the same
offset on the same path on the next hook; a shell that exits on its own is
removed and reaped at PTY EOF (closed tabs were already reaped by
portable-pty's `kill()`); new `hook:PostToolUse` rows are stored through
`trimForStorage` (`src/lib/payloadTrim.ts`); CI's `frontend` job runs
`npm run build`. No schema change, migration, prompt change or new dependency.
Stated revisions 1–6 are in the plan; 5 and 6 are the plan author's review
findings R1 and R2.

Verification: `npm run check` (new `payload-trim:check`), `npx tsc --noEmit`,
`npm run build`, `cargo test --lib` (200 passed, 1 ignored; the 7 reader tests
unchanged, 5 new; the R1 and R2 tests each shown failing with their fix
removed), `cargo clippy --all-targets -- -D warnings`,
`git diff --check`. Read-only reader comparison on an APFS clone, last 14 days:
11,145 rows, 525.5 MB to 28.9 MB; the only reader difference is `detail` on 603
long-command rows (docs/TESTING.md). Installed-app checks 2 and 6 passed
2026-11-15; 1, 3, 4 and 5 partly observed.

**Revision 7 (2026-12-03, folded in by the maintainer).** After 14 days of
uptime the installed build held 33 zombies and 214 threads. 32 zombies were
extractor `claude -p` children dropped unreaped when the prompt write failed;
about 115 threads were Plan 059 usage readers, one per file ever seen, each
Claude main reader scanning every root under one lock each second. Fixed:
`extractor::feed_stdin` and `codex_meter::talk` kill and reap on error; usage
readers park after 30 quiet minutes and resume at their offset when the file
grows; a main reader claims only its own root's children, scanning outside the
lock. Verification: `npm run check`, `npx tsc --noEmit`, `npm run build`,
`cargo test --lib` (204 passed, 1 ignored; 4 new, 3 shown failing with their
fix removed), `cargo clippy --all-targets -- -D warnings`, `git diff --check`
on unstaged changes. Merged as PR #102 (`4a7e2e0`) on 2026-12-04.

Installed-app run of revision 7 (docs/TESTING.md): check 9 passed 2026-12-04
(meter totals matched both responses across a 30m 53s gap, one snapshot
each). Checks 7 and 8 passed 2026-12-07 at 3 days 11 hours of uptime:
55 threads, 2 `read_loop` lines in a sample, 0 zombies, against 214 threads
and 33 zombies before. Coverage limits: 3 open tabs rather than 20, and no
observed extractor failure, so that reap path rests on its unit test.
Checks 3 and 5 stayed partly observed.
**PHASE 69 ACCEPTED** by the maintainer on 2026-12-07 with these recorded
coverage limits.

### Phase 71 — Total tokens per project (2026-12-15 → 2026-12-24)

Plan: `plans/071-total-tokens.md`; **PHASE 71 APPROVED** by the maintainer
2026-12-15, decisions 1-3 as recommended, built ahead of the Plan 070 draft.
Built on `feat/phase-71-total-tokens`: raw token totals over every recorded
Claude and Codex session, per project root folder, from `usage_records`. Shown
in the Home header, on Home cards and in a "Total tokens" Overview section with
the input, cache and output split. Home reads once per visit, not per usage
update. No schema change, migration, Rust app code, prompt change or new
dependency. Revisions 1 and 2 are in the plan.

Verification: `npm run check`, `npx tsc --noEmit`, `npm run build`,
`cargo test --lib` (206 passed, 1 ignored; the new test shown failing with the
latest-snapshot filter removed), `cargo clippy --all-targets -- -D warnings`,
`git diff --check`. The real function matched an independent sum for all 48
recorded projects on the live database, read-only, in 171 ms. Both screens were
rendered headlessly with fake data. All four installed-app checks passed
2026-12-24 (docs/TESTING.md). Coverage limits: CPU was sampled for 15 seconds
with one agent working, and a moved project folder counts as a new project, so
its earlier tokens stay under the old path.
**PHASE 71 ACCEPTED** by the maintainer on 2026-12-24 with these recorded
coverage limits.
