import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import * as repo from "../lib/repo";
import { burst } from "../lib/confetti";
import { generateCommitMessage } from "../lib/commitMessage";
import { AGENT_ICONS } from "../lib/agentIcons";
import { briefTitle, buildBrief, summarizeDelta, type Delta } from "../lib/delta";
import { collapseNoopRuns, groupIterations, isLoopRun, type Iteration } from "../lib/loop";
import { deriveClock, formatAge, sessionStatusLabel } from "../lib/ingest";
import { adapterSupportsDecisions } from "../lib/onboarding";
import { parseBoard, readBoard, spliceCard, writeBoard, type Card } from "../lib/board";
import { computeMomentum } from "../lib/momentum";
import { resolveAttentionRoute, type AttentionTabSnapshot } from "../lib/attention";
import type { ReviewResult } from "../lib/reviewQueue";
import { topPlannedCard } from "./IdeaBoard";
import { PanelIcon } from "./PanelIcon";
import { SidebarControls } from "./SidebarControls";
import { ClaudeUsageBlock } from "./ClaudeUsageBlock";
import { CodexUsageBlock, type CodexMeterSnapshot } from "./CodexUsageBlock";
import {
  gitAddAll,
  gitAddU,
  gitCommit,
  gitCreateBranch,
  gitCheckout,
  gitCurrentBranch,
  gitDiffCached,
  gitHasChanges,
  gitPrCreate,
  gitPush,
  gitUntrackedFiles,
} from "../lib/pty";
import { DiffModal } from "./DiffModal";
import { RememberEditor } from "./RememberEditor";
import { StorageNudge } from "./StorageControls";
import { readDecisionLog, rememberedCards } from "../lib/decisionLog";
import { askOptionsFromContext } from "../lib/askUserQuestion";
import { cycle, HUES, RainbowText } from "./RainbowText";
import {
  PANEL_COMPACT_WIDTH,
  PANEL_DEFAULT_WIDTH,
  clampPanelWidth,
  type VisiblePanelMode,
} from "../lib/panelLayout";
import type {
  AgentState,
  Blocker,
  ClaudeStatuslineSnapshot,
  Commit,
  Decision,
  FanOutRollup,
  LandingNoteMode,
  Note,
  PanelMode,
  ToolEvent,
} from "../types";

// Shared landing-note gradient: ties inline capture to the Next card that later
// surfaces the saved landing note ahead of decisions and blockers.
const RAINBOW_BORDER = `linear-gradient(90deg, ${[...HUES, HUES[0]].map((h) => `hsl(${h} 85% 62%)`).join(", ")})`;
const SUBTLE_RAINBOW_BORDER = `linear-gradient(135deg, ${HUES.map((_, i) => cycle(i, 0.6)).join(", ")})`;

interface Props {
  mode: PanelMode;
  onModeChange: (mode: VisiblePanelMode) => void;
  lockIn: boolean;
  cwd: string; // expanded absolute project dir of the active tab
  sessionId: string | null; // session currently bound to the active tab, for scoping decisions/tool events away from sibling tabs on the same cwd
  tabTether: string; // active tab's own id — the since-you-left anchor key
  agentState?: AgentState;
  lastEventTs?: number; // Phase 14b clock
  now: number; // Phase 14b tick
  accent: string | null; // matching bookmark's color, if the project is bookmarked
  refreshKey: number; // bump to force reload (new events / blocker changes)
  blindPaths: string[]; // transcripts that failed to open — panels are incomplete
  adapterWarnings?: Array<{ agent: string; reason: string }>; // adapter setup warnings (e.g. foreign PostToolUse collision)
  onDismissAdapterWarning?: (agent: string, reason: string) => void; // manual × close on a warning strip entry
  onRetrySchemaDriftWarning?: (agent: string) => void; // re-arm detection and hide the "transcript_schema_unrecognized" row, in case it was a stale/false trip
  sessionBlind: boolean; // active tab's own session has no transcript — decisions may be missed, not confirmed absent
  agent?: string; // active tab's adapter marker ("codex"/"opencode"/"antigravity"), undefined for plain Claude
  fanOut: FanOutRollup[]; // every fan-out group the active tab belongs to (as parent, possibly several; as child, at most one), oldest first
  onSelectTab: (id: string) => void; // jump to a fan-out child/parent tab
  reviewTabs: (AttentionTabSnapshot & { title: string })[];
  onDismissMember: (groupId: string, childTabId: string) => void; // drop a lingering row from the fan-out rollup
  onBlockersChanged: () => void;
  onDecisionsChanged: () => void;
  onAttentionChanged: () => void;
  onAnswerNow: (d: Decision) => void; // prefill terminal — user still hits Enter
  onSeedInput: (text: string) => void; // prefill the active tab's terminal — user still hits Enter
  onMuteChanged: () => void; // App's notify-hot-path mute cache needs a refresh
  attentionCount: number;
  attentionLoading: boolean;
  attentionStale: boolean;
  /** Plan 048 `inbox_badge` setting (default on) — hides the unread count
   * without hiding the Attention button itself. */
  inboxBadgeEnabled: boolean;
  onOpenAttention: () => void;
  onOpenTraffic: () => void;
  landingNoteMode: LandingNoteMode;
  onLandingNoteModeChange: (mode: LandingNoteMode) => Promise<void>;
  claudeStatusline: ClaudeStatuslineSnapshot | null; // latest mirrored statusLine payload for the active tab's exact session
  codexMeter: CodexMeterSnapshot | null;
}

// Long lists collapse to this many rows behind a full-width ＋ toggle.
const ROW_CAP = 5;
const EXPAND_BTN =
  "mt-1.5 w-full rounded border border-zinc-800 py-0.5 text-center text-zinc-500 hover:border-zinc-700 hover:bg-zinc-800/50 hover:text-zinc-200";

type RailSection = "since-left" | "notes" | "fan-out" | "next" | "decisions" | "blockers" | "accomplished" | "gitlog";

function RailButton({
  label,
  section,
  icon,
  count,
  className = "text-zinc-500",
  onClick,
}: {
  label: string;
  section: RailSection | "attention" | "warnings";
  icon: ReactNode;
  count?: number;
  className?: string;
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  const shownCount = count === undefined ? null : count > 99 ? "99+" : String(count);
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      data-rail-section={section}
      className={`relative flex h-10 w-10 shrink-0 items-center justify-center rounded-md hover:bg-zinc-800 hover:text-zinc-200 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-400 ${className}`}
      onClick={onClick}
    >
      {icon}
      {shownCount && (
        <span className="absolute top-0 right-0 min-w-3.5 rounded-full bg-zinc-700 px-0.5 text-center font-mono text-[8px] leading-3.5 text-zinc-100">
          {shownCount}
        </span>
      )}
    </button>
  );
}

// Unicode ▾/▸ render as an unstyled fallback glyph (tofu dot) at 9px in the
// webview font — SVG avoids relying on font glyph coverage.
function Chevron({ collapsed, className }: { collapsed: boolean; className?: string }) {
  return (
    <svg
      width="8"
      height="8"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`shrink-0 transition-transform ${collapsed ? "-rotate-90" : ""} ${className ?? ""}`}
    >
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

function WarningIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M12 2.5 22 20.5H2L12 2.5Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <path d="M12 8v6" stroke="white" strokeWidth="2" strokeLinecap="round" />
      <circle cx="12" cy="17.25" r="1.15" fill="white" />
    </svg>
  );
}

/** Format adapter setup warning messages for the side-panel warning strip. */
export function adapterWarningMessage(w: { agent: string; reason: string }): string {
  if (w.reason === "foreign_post_tool_use") {
    return `${w.agent}: foreign PostToolUse hook detected in hooks.json — tool events may not fire in older agy releases`;
  }
  if (w.reason === "transcript_schema_unrecognized") {
    return `${w.agent}: transcript format doesn't match what this build expects (a CLI update likely changed it) — decision tracking may be broken until Logic Loop is updated`;
  }
  if (w.reason === "extraction_failed") {
    return `${w.agent}: decision extraction failed — check the ⚙ Sidebar LM backend/model settings, or this may be a Logic Loop bug`;
  }
  return `${w.agent}: adapter warning (${w.reason})`;
}

/** Why the Decisions section is showing zero open decisions — distinguishes
 * a confirmed-empty session from one where decisions may simply have never
 * been extracted, so the panel never overstates confidence (Phase 19). */
export function decisionsEmptyReason(args: {
  isUnboundFanOutChild: boolean;
  sessionBlind: boolean;
  agent?: string;
}): string {
  if (args.isUnboundFanOutChild) {
    return "Can't tell — this tab isn't bound to a tracked session yet.";
  }
  if (args.sessionBlind) {
    return "Can't tell — no transcript for this session (extraction never ran).";
  }
  if (args.agent && !adapterSupportsDecisions(args.agent)) {
    return "Decision tracking isn't available for this agent yet.";
  }
  return "Nothing waiting on you.";
}

function ago(ts: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export function SidePanel({
  mode,
  onModeChange,
  lockIn,
  cwd,
  sessionId,
  tabTether,
  agentState,
  lastEventTs,
  now,
  accent,
  refreshKey,
  blindPaths,
  adapterWarnings = [],
  onDismissAdapterWarning,
  onRetrySchemaDriftWarning,
  sessionBlind,
  agent,
  fanOut,
  onSelectTab,
  reviewTabs,
  onDismissMember,
  onBlockersChanged,
  onDecisionsChanged,
  onAttentionChanged,
  onAnswerNow,
  onSeedInput,
  onMuteChanged,
  attentionCount,
  attentionLoading,
  attentionStale,
  inboxBadgeEnabled,
  onOpenAttention,
  onOpenTraffic,
  landingNoteMode,
  onLandingNoteModeChange,
  claudeStatusline,
  codexMeter,
}: Props) {
  const [toolEvents, setToolEvents] = useState<ToolEvent[]>([]);
  const [muted, setMuted] = useState(false);
  const [showClearedBlockers, setShowClearedBlockers] = useState(false);
  const [showAllDetected, setShowAllDetected] = useState(false); // Plan 052: newest ROW_CAP, ＋N expands
  const [showOlderCompletions, setShowOlderCompletions] = useState(false);
  const [showStaleDecisions, setShowStaleDecisions] = useState(false);
  useEffect(() => {
    setShowClearedBlockers(false);
    setShowAllDetected(false);
    setShowOlderCompletions(false);
    setShowStaleDecisions(false);
  }, [cwd]);
  const [reviewView, setReviewView] = useState<{ cwd: string; rows: ReviewResult[] }>({ cwd: "", rows: [] });
  const resultsToReview = reviewView.cwd === cwd ? reviewView.rows : [];
  const [commits, setCommits] = useState<Commit[]>([]);
  const [blockers, setBlockers] = useState<Blocker[]>([]);
  // The component survives tab switches. Keep the loaded owner beside its
  // rows so the previous tab's cards cannot flash while the new query runs.
  const decisionScope = JSON.stringify([cwd, tabTether, sessionId]);
  const [decisionView, setDecisionView] = useState<{ scope: string; rows: Decision[] }>({ scope: "", rows: [] });
  const decisions = decisionView.scope === decisionScope ? decisionView.rows : [];
  const [delta, setDelta] = useState<Delta | null>(null); // since-you-left digest (Phase 14a)
  const [loopIterations, setLoopIterations] = useState<Iteration[] | null>(null); // loop digest (Phase 15), null = flat delta shape
  const [leftAt, setLeftAt] = useState<number | null>(null); // Plan 058 brief: when you last left this tab
  const [briefHeading, setBriefHeading] = useState<"Since you left" | "Progress">("Since you left");
  const [briefChangedOpen, setBriefChangedOpen] = useState(false);
  const [lastWordsOpen, setLastWordsOpen] = useState(false); // Plan 058: collapsed by default
  const [landing, setLanding] = useState<Note | null>(null); // active project, momentum
  const [notes, setNotes] = useState<Note[]>([]); // active project, open notes & reminders
  const [context, setContext] = useState<Decision | null>(null);
  const [diffPath, setDiffPath] = useState<string | null>(null);
  const [expandedSessions, setExpandedSessions] = useState<Set<string>>(new Set());
  const [plannedCard, setPlannedCard] = useState<Card | null>(null);
  // Plan 064: DECISIONS.md, keyed by cwd so another project's file never shows.
  const [logView, setLogView] = useState({ cwd: "", text: "" });
  const [logVersion, setLogVersion] = useState(0);
  const [remembering, setRemembering] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    void readDecisionLog(cwd).then((text) => { if (!cancelled) setLogView({ cwd, text }); });
    return () => { cancelled = true; };
  }, [cwd, logVersion]);
  useEffect(() => setRemembering(null), [cwd]);
  const decisionLog = logView.cwd === cwd ? logView.text : "";
  const remembered = rememberedCards(decisionLog);
  const seededCwdRef = useRef<string | null>(null);
  const seededTopSessionRef = useRef<string | null>(null);
  const [draft, setDraft] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const [editingNoteId, setEditingNoteId] = useState<number | null>(null);
  const [landingCapture, setLandingCapture] = useState(false);
  const [landingModeSaving, setLandingModeSaving] = useState(false);
  const [landingModeError, setLandingModeError] = useState(false);
  const [showAllTools, setShowAllTools] = useState(false);
  const [showAllCommits, setShowAllCommits] = useState(false);
  const [showAllFanOut, setShowAllFanOut] = useState(false);
  const [expandedBlockers, setExpandedBlockers] = useState<Set<number>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  // Commit & Push footer (Phase 9): gitBranch "" means "not a repo / not
  // loaded yet" — the footer hides rather than flashing "no changes".
  const [gitBranch, setGitBranch] = useState("");
  const [gitDirty, setGitDirty] = useState(false);
  // Files `git add -u` never stages (new, not yet tracked) — surfaced as a
  // warning rather than silently omitted from the commit. `includeUntracked`
  // is the user's opt-in to stage them too; defaults off per commit/cwd.
  const [untrackedFiles, setUntrackedFiles] = useState<string[]>([]);
  const [includeUntracked, setIncludeUntracked] = useState(false);
  const [commitMsg, setCommitMsg] = useState("");
  const [footerBusy, setFooterBusy] = useState<"generate" | "commit" | "pr" | null>(null);
  const [footerError, setFooterError] = useState<string | null>(null);
  const [footerOpen, setFooterOpen] = useState(false);
  const [prUrl, setPrUrl] = useState<string | null>(null);
  const [liveWidth, setLiveWidth] = useState(PANEL_DEFAULT_WIDTH);
  const resizeStart = useRef<{ x: number; width: number } | null>(null);
  const pendingSectionRef = useRef<RailSection | null>(null);
  const sinceLeftRef = useRef<HTMLElement>(null);
  const notesRef = useRef<HTMLElement>(null);
  const noteInputRef = useRef<HTMLInputElement>(null);
  const fanOutRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLElement>(null);
  const decisionsRef = useRef<HTMLElement>(null);
  const blockersRef = useRef<HTMLElement>(null);
  const accomplishedRef = useRef<HTMLElement>(null);
  const gitLogRef = useRef<HTMLElement>(null);
  // cwd -> the diff a cached message was generated from, so a repeat click
  // (or an unrelated panel refresh) never re-calls the LLM for the same diff.
  const commitCacheRef = useRef(new Map<string, { diff: string; message: string }>());
  // cwd currently generated/generating for — reset when the tree goes clean,
  // so a genuinely new dirty state regenerates but a `refreshKey` tick while
  // the same diff is still pending (or the user is mid-edit) does not.
  const generatingForRef = useRef<string | null>(null);

  const toggleBlocker = (id: number) =>
    setExpandedBlockers((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const [reviewSaving, setReviewSaving] = useState<Set<number>>(new Set());
  const [reviewError, setReviewError] = useState<number | null>(null);
  const finishReview = async (result: ReviewResult, action: "reviewed" | "dismissed") => {
    setReviewSaving((current) => new Set(current).add(result.id));
    setReviewError(null);
    try {
      await repo.reviewResult(result, action);
      await reload();
      onAttentionChanged();
    } catch {
      setReviewError(result.id);
    } finally {
      setReviewSaving((current) => {
        const next = new Set(current);
        next.delete(result.id);
        return next;
      });
    }
  };

  const toggleSection = (key: string) =>
    setCollapsed((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const [jumpTick, setJumpTick] = useState(0);
  const openRailSection = (section: RailSection) => {
    pendingSectionRef.current = section;
    setJumpTick((t) => t + 1); // re-runs the scroll effect even when already expanded (Plan 058 brief links)
    setCollapsed((current) => {
      const firstParentGroup = section === "fan-out" ? fanOut.find((group) => group.isParent) : undefined;
      const collapseKey = firstParentGroup ? `fanout-${firstParentGroup.groupId}` : section;
      if (!current.has(collapseKey)) return current;
      const next = new Set(current);
      next.delete(collapseKey);
      return next;
    });
    onModeChange("expanded");
  };

  useEffect(() => {
    if (mode !== "expanded" || !pendingSectionRef.current) return;
    const refs: Record<RailSection, RefObject<HTMLElement | null>> = {
      "since-left": sinceLeftRef,
      notes: notesRef,
      "fan-out": fanOutRef,
      next: nextRef,
      decisions: decisionsRef,
      blockers: blockersRef,
      accomplished: accomplishedRef,
      gitlog: gitLogRef,
    };
    const target = pendingSectionRef.current;
    refs[target].current?.scrollIntoView({ block: "start" });
    pendingSectionRef.current = null;
  }, [mode, jumpTick]);

  // A fan-out child never picked up its own tether (its CLI fires no Claude
  // Code hooks, so `sessionId` stays null forever) is not the same "no
  // session yet" as a plain tab or a genuinely external terminal — those get
  // scopeBySession's cwd-wide fallback because there's no better signal. A
  // spawn-launched child already has a definite identity (it's this specific
  // fan-out row); showing it the whole project's decisions/tool-events
  // instead is wrong, not a fallback. Isolate it to empty instead.
  const isUnboundFanOutChild = !sessionId && fanOut.some((f) => !f.isParent);

  // gitDirty alone misses untracked-only changes (git_has_changes excludes
  // them on purpose — see git_add_u's landmine note in CLAUDE.md). The
  // footer must still open in that case so the untracked-files warning is
  // reachable, even though nothing is staged until the box is checked.
  const hasStageable = gitDirty || untrackedFiles.length > 0;

  const reload = useCallback(async () => {
    const [te, bl, gl, dc, ln, nt, uc, branch, dirty, untracked, boardMd] = await Promise.all([
      repo.listToolEvents(cwd).catch(() => []),
      repo.listBlockers(cwd).catch(() => []),
      invoke<Commit[]>("git_log", { cwd, limit: 15 }).catch(() => []),
      repo.listDecisions(cwd, tabTether, sessionId).catch(() => []),
      repo.latestLandingNote(cwd).catch(() => null),
      repo.listNotes(cwd, "residue").catch(() => []),
      repo.resultsToReview(cwd).catch(() => []),
      gitCurrentBranch(cwd).catch(() => ""),
      gitHasChanges(cwd).catch(() => false),
      gitUntrackedFiles(cwd).catch(() => []),
      readBoard(cwd).catch(() => ""),
    ]);
    setToolEvents(isUnboundFanOutChild ? [] : repo.scopeBySession(te, sessionId));
    setBlockers(bl);
    setCommits(gl);
    // The repo query keeps this tab's rows and any rows from the bound
    // session, including a conversation resumed in a new tab. Phase 17's
    // clustering still groups the visible rows by session.
    setDecisionView({ scope: decisionScope, rows: isUnboundFanOutChild ? [] : dc });
    setLanding(ln);
    setNotes(nt.filter((n) => n.status === "open").slice(0, 3));
    setReviewView({ cwd, rows: uc });
    setGitBranch(branch);
    setGitDirty(dirty);
    setUntrackedFiles(untracked);
    // Now (Phase 20) is an explicit human pick and outranks the plain
    // top-of-column fallback; no Now cards → today's top-planned pick.
    const boardCards = parseBoard(boardMd);
    setPlannedCard(boardCards.find((c) => c.now) ?? topPlannedCard(boardCards));

    // Since-you-left delta (Phase 14a): no anchor → no section (a tab never
    // left has nothing to delta against — that's the landing note's job).
    // Same fan-out isolation rule as toolEvents/decisions above.
    if (isUnboundFanOutChild) {
      setDelta(null);
      setLoopIterations(null);
      setLeftAt(null);
    } else {
      const since = await repo.lastLeft(tabTether).catch(() => null);
      setLeftAt(since);
      if (since == null) {
        setDelta(null);
        setLoopIterations(null);
      } else {
        const [rows, decisionsSince, returnedAt] = await Promise.all([
          repo.eventsSince(tabTether, sessionId, since).catch(() => []),
          repo.decisionsOpenedSince(cwd, since).catch(() => []),
          repo.firstEnteredSince(tabTether, since).catch(() => null),
        ]);
        const decisionsScoped = repo.scopeBySession(decisionsSince, sessionId);
        setDelta(summarizeDelta(rows, decisionsScoped));
        setBriefHeading(briefTitle(rows, decisionsScoped, returnedAt));
        // Loop digest (Phase 15) takes over the section when the window
        // contains a qualifying run; otherwise the flat delta above renders.
        const iters = groupIterations(rows, decisionsScoped);
        setLoopIterations(isLoopRun(iters) ? iters : null);
      }
    }
  }, [cwd, sessionId, isUnboundFanOutChild, tabTether, decisionScope]);

  useEffect(() => {
    void reload();
  }, [reload, refreshKey]);

  useEffect(() => {
    let cancelled = false;
    void repo
      .getPanelWidth()
      .then((storedWidth) => {
        if (!cancelled) setLiveWidth(storedWidth);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // Footer state (error/PR link/expanded) belongs to whichever cwd produced
  // it — carrying it across a tab switch makes a stale error from tab A read
  // as if it just happened on tab B's branch. Reset on cwd change only;
  // commitAndPush already clears/sets these itself mid-action.
  useEffect(() => {
    setFooterError(null);
    setPrUrl(null);
    setFooterOpen(false);
    setIncludeUntracked(false);
  }, [cwd]);

  useEffect(() => {
    void repo.isProjectMuted(cwd).then(setMuted).catch(() => undefined);
  }, [cwd]);

  // Auto-generate the commit message once per genuinely-new dirty state, not
  // on every `refreshKey` tick — that would stomp an in-progress manual edit
  // and re-call the LLM for the same diff. Stages with `git add -u` first so
  // the diff (and therefore the message) matches exactly what a commit click
  // is about to commit.
  useEffect(() => {
    if (!hasStageable) {
      generatingForRef.current = null;
      setCommitMsg("");
      return;
    }
    const genKey = `${cwd}:${includeUntracked}`;
    if (generatingForRef.current === genKey) return;
    generatingForRef.current = genKey;
    let cancelled = false;
    setFooterBusy("generate");
    void (async () => {
      try {
        await (includeUntracked ? gitAddAll(cwd) : gitAddU(cwd));
        const diff = await gitDiffCached(cwd);
        if (cancelled) return;
        if (!diff.trim()) {
          // Untracked-only change, box still unchecked — nothing staged yet,
          // nothing to generate a message from.
          setCommitMsg("");
          return;
        }
        const cached = commitCacheRef.current.get(genKey);
        const message = cached && cached.diff === diff ? cached.message : await generateCommitMessage(diff);
        if (cancelled) return;
        commitCacheRef.current.set(genKey, { diff, message });
        setCommitMsg(message);
      } catch {
        // fail open — footer still shows an empty, editable, committable field
      } finally {
        if (!cancelled) setFooterBusy(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hasStageable, cwd, includeUntracked]);

  const commitAndPush = async (target: "branch" | "main") => {
    if (target === "main") {
      const ok = await ask("Push to origin/main?", {
        title: "Push to main",
        kind: "warning",
        okLabel: "Push",
        cancelLabel: "Cancel",
      });
      if (!ok) return;
    }
    setFooterError(null);
    setPrUrl(null);
    setFooterBusy("commit");
    // `gitCreateBranch` below is a real `git checkout -b` in the tab's live
    // working directory (not a worktree) — set only when we actually switch,
    // so the `finally` can check the tab back out to where it started rather
    // than stranding it on the new wip branch regardless of how this ends.
    let switchedFrom: string | null = null;
    try {
      let branch = gitBranch;
      if (target === "branch" && gitBranch === "main") {
        const stamp = new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14);
        branch = `wip/${stamp}`;
        switchedFrom = gitBranch;
        await gitCreateBranch(cwd, branch);
      }
      await (includeUntracked ? gitAddAll(cwd) : gitAddU(cwd));
      const msg = commitMsg.trim();
      if (!msg) throw new Error("commit message is empty");
      await gitCommit(cwd, msg);
      try {
        await gitPush(cwd, branch, false);
      } catch (e) {
        // no upstream yet is a config gap, not a rejected push — safe to
        // retry with -u; any other failure (e.g. diverged remote) surfaces.
        if (/upstream/i.test(String(e))) {
          await gitPush(cwd, branch, true);
        } else {
          throw e;
        }
      }
      setGitBranch(branch);
      setGitDirty(false);
      setUntrackedFiles((prev) => (includeUntracked ? [] : prev));
      generatingForRef.current = null;
      commitCacheRef.current.delete(`${cwd}:${includeUntracked}`);
      setCommitMsg("");
      // PR only makes sense off main — a push to main has nothing to PR
      // against. Best-effort: the commit/push above already landed, so a
      // failure here (no gh, unauthenticated, PR already open) surfaces
      // separately and must not read as the commit having failed.
      if (target === "branch") {
        setFooterBusy("pr");
        try {
          const [title, ...rest] = msg.split("\n");
          setPrUrl(await gitPrCreate(cwd, title, rest.join("\n").trim()));
        } catch (e) {
          setFooterError(`pushed — PR failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } catch (e) {
      setFooterError(e instanceof Error ? e.message : String(e));
    } finally {
      // Runs on every exit path (success, push failure, PR failure) — a
      // half-finished wip flow must not leave a live terminal parked on a
      // branch the user never asked to be on.
      if (switchedFrom) {
        await gitCheckout(cwd, switchedFrom).catch(() => undefined);
        setGitBranch(switchedFrom);
      }
      setFooterBusy(null);
    }
  };

  const toggleMute = async () => {
    const next = !muted;
    setMuted(next); // optimistic — matches the rest of the panel's local-first pattern
    await repo.setProjectMuted(cwd, next).catch(() => undefined);
    onMuteChanged();
  };

  const addQuickNote = async () => {
    const text = noteDraft.trim();
    if (!text) return;
    if (editingNoteId !== null) {
      await repo.updateNote(editingNoteId, text);
      setEditingNoteId(null);
    } else {
      await repo.addNote(cwd, landingCapture ? "landing" : "residue", text, sessionId);
    }
    setNoteDraft("");
    setLandingCapture(false);
    await reload();
  };

  const toggleLandingCapture = () => {
    setLandingCapture((active) => !active);
    requestAnimationFrame(() => noteInputRef.current?.focus());
  };

  const dismissNote = async (n: Note) => {
    await repo.setNoteStatus(n.id, "done");
    await reload();
  };

  const startEditNote = (n: Note) => {
    setEditingNoteId(n.id);
    setNoteDraft(n.body);
    requestAnimationFrame(() => noteInputRef.current?.focus());
  };

  const changeLandingMode = async (next: LandingNoteMode) => {
    if (next === landingNoteMode || landingModeSaving) return;
    setLandingModeSaving(true);
    setLandingModeError(false);
    try {
      await onLandingNoteModeChange(next);
    } catch {
      setLandingModeError(true);
    } finally {
      setLandingModeSaving(false);
    }
  };

  // Momentum: latest open landing note → Now card → oldest open decision →
  // planned card. Nothing open → no card. Cascade lives in
  // src/lib/momentum.ts (Plan 052) so it can be reused/tested outside this
  // component; the resolvers below still own the actual writes.
  const doneRef = useRef<HTMLButtonElement>(null);
  const momentum = computeMomentum({
    landing,
    decisions: decisions.filter((d) => !d.stale),
    plannedCard,
    onLandingDone: (n) => repo.setNoteStatus(n.id, "done"),
    onDecisionDelegate: (d) => repo.setDecisionStatus(d.id, "delegated"),
    onDecisionDismiss: (d) => repo.setDecisionStatus(d.id, "dismissed"),
    // Start (the button's label for this kind) advances the card into
    // Building rather than clearing it — the work started. Also clears
    // `now`: acted on, the slot frees up for the next pick.
    onPlannedCardDone: async (card) => {
      const fresh = await readBoard(cwd);
      const match = parseBoard(fresh).find((c) => c.title === card.title) ?? card;
      await writeBoard(cwd, spliceCard(fresh, { ...match, status: "building", now: false }));
    },
  });

  // Same mark as the tab bar; unknown adapters fall back to their name.
  const briefAgent = agent ?? "claude";
  const briefAgentIcon = AGENT_ICONS[briefAgent] ?? null;
  // Plan 058 re-entry brief: Since You Left as four fields. Only with an
  // anchor (delta is null until this tab has been left once).
  const brief = delta
    ? buildBrief({
        delta,
        loopIterations: loopIterations?.length ?? null,
        project: cwd.split("/").filter(Boolean).pop() ?? cwd,
        branch: gitBranch,
        dirty: gitDirty,
        goal: plannedCard?.now ? plannedCard.title : null,
        landing: landing?.body ?? null,
        agentWaiting: agentState === "waiting",
        reviewsToDo: sessionId ? resultsToReview.filter((r) => r.session_id === sessionId).length : 0,
        next: momentum?.text ?? null,
      })
    : null;

  const finishMomentum = async (run: () => Promise<void>) => {
    if (!momentum) return;
    if (doneRef.current) burst(doneRef.current);
    await run();
    await reload();
    onBlockersChanged();
    onDecisionsChanged();
  };

  const addManual = async () => {
    const text = draft.trim();
    if (!text) return;
    await repo.addBlocker(cwd, text, "manual");
    setDraft("");
    await reload();
    onBlockersChanged();
  };

  const resolve = async (b: Blocker) => {
    await repo.setBlockerResolved(b.id, b.resolved === 0);
    await reload();
    onBlockersChanged();
  };

  const clearAllBlockers = async () => {
    await repo.resolveAllBlockers(cwd);
    await reload();
    onBlockersChanged();
  };

  const clearDetected = async () => {
    await repo.resolveDetectedBlockers(cwd);
    await reload();
    onBlockersChanged();
  };

  const promote = async (b: Blocker) => {
    await repo.promoteBlocker(b);
    await reload();
    onBlockersChanged();
  };

  const remove = async (b: Blocker) => {
    await repo.deleteBlocker(b.id);
    await reload();
    onBlockersChanged();
  };

  const setStatus = async (d: Decision, status: Decision["status"]) => {
    await repo.setDecisionStatus(d.id, status);
    await reload();
    onDecisionsChanged();
  };

  // Plan 052: project blockers get the cards, counts and Cleared list;
  // detector rows only appear in the muted Detected tier below.
  const open = blockers.filter((b) => b.resolved === 0 && repo.isProjectBlocker(b));
  const done = blockers.filter((b) => b.resolved !== 0 && repo.isProjectBlocker(b)).slice(0, 10);
  const detected = blockers.filter((b) => b.resolved === 0 && !repo.isProjectBlocker(b));
  const openDecisions = decisions.filter((d) => d.status === "open" && !d.stale);
  const staleDecisions = decisions.filter((d) => d.status === "open" && d.stale);
  const recentCompletions = resultsToReview;
  const closedDecisions = decisions.filter((d) => d.status !== "open").slice(0, 10);
  // Plan 064: Remember writes DECISIONS.md only; card status never changes.
  const rememberButton = (id: number) =>
    remembered.has(id) ? (
      <span className="shrink-0 text-zinc-600" title="In .logic-loop/DECISIONS.md">Remembered as {remembered.get(id)}</span>
    ) : (
      <button className="shrink-0 text-info-400 hover:text-info-300" title="Save this decision to .logic-loop/DECISIONS.md for future agents"
        onClick={() => setRemembering((cur) => (cur === id ? null : id))}>
        <span className="text-[0.8em] leading-none">◇</span> remember
      </button>
    );
  const rememberEditor = (d: Decision) =>
    remembering === d.id && !remembered.has(d.id) && (
      <RememberEditor decision={d} projectKey={cwd} log={decisionLog} onCancel={() => setRemembering(null)}
        onSaved={() => { setRemembering(null); setLogVersion((v) => v + 1); }} />
    );
  const decisionGroups = repo.groupDecisionsBySession(openDecisions);
  const hasWarnings = adapterWarnings.length > 0 || blindPaths.length > 0 || sessionBlind;

  // Most recent cluster expanded by default, older ones collapsed. Reseeds
  // whenever the top cluster itself changes (new project, or a new/dismissed
  // session takes over slot 0) — not just once per cwd, since an early fetch
  // can settle on a stale top before extraction finishes landing the real
  // one. A manual toggle on a cluster that's already on top still survives
  // (we only ever add to expandedSessions here, never remove).
  useEffect(() => {
    if (seededCwdRef.current !== cwd) {
      seededCwdRef.current = cwd;
      seededTopSessionRef.current = null;
    }
    const top = decisionGroups[0]?.session_id;
    if (!top || top === seededTopSessionRef.current) return;
    seededTopSessionRef.current = top;
    setExpandedSessions((prev) => new Set(prev).add(top));
  }, [cwd, decisionGroups]);

  const dismissSessionCluster = async (sessionId: string) => {
    await repo.dismissSession(sessionId);
    await reload();
    onDecisionsChanged();
  };

  const dismissStaleForProject = async () => {
    await repo.dismissStaleDecisions(cwd);
    await reload();
    onDecisionsChanged();
  };

  const dismissAllDecisionsForTab = async () => {
    await repo.dismissAllDecisions(cwd, tabTether, sessionId);
    await reload();
    onDecisionsChanged();
  };

  // A tab is a member of at most one group (a child is only ever created by a
  // single launch), but can *parent* several — fan out again from a tab
  // before clearing the last group, and both exist. Oldest first, so the
  // original fan-out stays put and a newer one queues behind it rather than
  // silently replacing it in the lookup (the bug this replaced).
  // ponytail: pointer events, not native resize-x — resize-x's grip only
  // lives in the bottom-right corner, unreachable on a full-height panel.
  const onResizePointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
    resizeStart.current = { x: e.clientX, width: liveWidth };
    let completedWidth = liveWidth;
    const onMove = (ev: PointerEvent) => {
      if (!resizeStart.current) return;
      const next = resizeStart.current.width + (ev.clientX - resizeStart.current.x);
      completedWidth = clampPanelWidth(next);
      setLiveWidth(completedWidth);
    };
    const onUp = () => {
      resizeStart.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      void repo.setPanelWidth(completedWidth).catch(() => undefined);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const childStrip = fanOut.find((f) => !f.isParent) ?? null;
  const parentGroups = fanOut.filter((f) => f.isParent);
  const visibleParentGroups = showAllFanOut ? parentGroups : parentGroups.slice(0, 1);

  if (mode === "compact") {
    const projectName = cwd.split("/").filter(Boolean).pop() ?? cwd;
    const status = sessionStatusLabel(agentState, sessionId);
    const stateLabel = `${projectName}: ${status.state}${
      lastEventTs !== undefined
        ? `, last event ${formatAge(deriveClock({ agentState, lastEventTs }, now).quietMs)} ago`
        : `, ${status.noEvents}`
    }`;
    const stateColor = lockIn
      ? "bg-zinc-500"
      : agentState === "working"
        ? "bg-info-400"
        : agentState === "waiting"
          ? "bg-attn-400"
          : agentState === "idle"
            ? "bg-ok-500"
            : agentState === "error"
              ? "bg-danger-500"
              : "bg-zinc-600";
    const warningLabel = [
      ...adapterWarnings.map(adapterWarningMessage),
      ...(blindPaths.length > 0
        ? [`No transcript for ${blindPaths.length} session${blindPaths.length === 1 ? "" : "s"}`]
        : sessionBlind
          ? ["No transcript for this session"]
          : []),
    ].join("; ");

    return (
      <aside
        className={`flex h-full shrink-0 flex-col overflow-hidden border-r border-zinc-800 bg-zinc-900 text-zinc-500 ${lockIn ? "lock-in-panel" : ""}`}
        style={{ width: PANEL_COMPACT_WIDTH }}
        aria-label="Compact project panel"
        data-lock-in={lockIn}
      >
        <div
          className="flex h-10 w-full shrink-0 items-center justify-center"
          role="img"
          aria-label={stateLabel}
          title={stateLabel}
        >
          <span
            className={`lock-in-state h-2.5 w-2.5 rounded-full ${stateColor}`}
            style={!lockIn && accent ? { boxShadow: `0 0 0 2px var(--color-zinc-900), 0 0 0 4px ${accent}` } : undefined}
          />
        </div>
        <SidebarControls compact hideInbox onOpenTraffic={onOpenTraffic} onOpenAttention={onOpenAttention}
          attentionCount={attentionCount} attentionLoading={attentionLoading}
          attentionStale={attentionStale} inboxBadgeEnabled={inboxBadgeEnabled} lockIn={lockIn} />
        <div className="flex min-h-0 flex-1 flex-col items-center overflow-x-hidden overflow-y-auto px-1 py-1">
          <RailButton
            label={
              attentionLoading
                ? "Attention: loading"
                : attentionStale
                  ? `Attention may be stale: ${attentionCount} item${attentionCount === 1 ? "" : "s"}`
                  : `Attention: ${attentionCount} item${attentionCount === 1 ? "" : "s"}`
            }
            section="attention"
            icon={<PanelIcon name="attention" className="h-5 w-5" />}
            count={!lockIn && inboxBadgeEnabled ? attentionCount || undefined : undefined}
            className={lockIn ? "text-zinc-500" : attentionStale ? "text-attn-300" : attentionCount > 0 ? "text-info-300" : "text-zinc-600"}
            onClick={(e) => { e.currentTarget.focus(); onOpenAttention(); }}
          />
          {hasWarnings && (
            <RailButton
              label={`Panel warning: ${warningLabel}`}
              section="warnings"
              icon={<WarningIcon className="h-5 w-5" />}
              className="text-attn-300"
              onClick={() => onModeChange("expanded")}
            />
          )}
          <div className="my-1 w-7 shrink-0 border-t border-zinc-800" />
          {brief && (
            <RailButton
              label={briefHeading === "Progress" ? "Progress" : "Since You Left"}
              section="since-left"
              icon={<PanelIcon name="since-left" className="h-5 w-5" />}
              className="text-info-400"
              onClick={() => openRailSection("since-left")}
            />
          )}
          <RailButton
            label={notes.length > 0 ? `Notes and Reminders: ${notes.length} open` : "Notes and Reminders: none open"}
            section="notes"
            icon={<PanelIcon name="notes" className="h-5 w-5" />}
            count={!lockIn ? notes.length || undefined : undefined}
            className={notes.length > 0 ? "text-zinc-200" : "text-zinc-600"}
            onClick={() => openRailSection("notes")}
          />
          {parentGroups.length > 0 && (
            <RailButton
              label={`Fan-out: ${parentGroups.length} group${parentGroups.length === 1 ? "" : "s"}`}
              section="fan-out"
              icon={<PanelIcon name="fan-out" className="h-5 w-5" />}
              className="text-info-400"
              onClick={() => openRailSection("fan-out")}
            />
          )}
          {momentum && (
            <RailButton
              label={`Next: ${momentum.label}`}
              section="next"
              icon={<PanelIcon name="next" className="h-5 w-5" rainbow={!lockIn && momentum.label === "landing note"} />}
              className="text-attn-300"
              onClick={() => openRailSection("next")}
            />
          )}
          <RailButton
            label={openDecisions.length > 0 ? `Decisions: ${openDecisions.length} open` : "Decisions: none open"}
            section="decisions"
            icon={<PanelIcon name="decisions" className="h-[18px] w-[18px]" />}
            count={!lockIn ? openDecisions.length || undefined : undefined}
            className={openDecisions.length > 0 ? "text-attn-400" : "text-zinc-600"}
            onClick={() => openRailSection("decisions")}
          />
          <RailButton
            label={open.length > 0 ? `Blockers: ${open.length} open` : "Blockers: none open"}
            section="blockers"
            icon={<PanelIcon name="blockers" className="h-5 w-5" />}
            count={!lockIn ? open.length || undefined : undefined}
            className={open.length > 0 ? "text-danger-400" : "text-zinc-600"}
            onClick={() => openRailSection("blockers")}
          />
          <RailButton
            label={`Accomplished: ${resultsToReview.length} to review`}
            section="accomplished"
            icon={<PanelIcon name="accomplished" className="h-5 w-5" />}
            count={!lockIn ? resultsToReview.length || undefined : undefined}
            className={resultsToReview.length > 0 ? "text-ok-400" : "text-zinc-600"}
            onClick={() => openRailSection("accomplished")}
          />
        </div>
        <div className="mx-2 border-t border-zinc-800" />
        <div className="flex h-12 shrink-0 items-center justify-center">
          <RailButton
            label="GitHub and Git log"
            section="gitlog"
            icon={<PanelIcon name="github" className="h-5 w-5" />}
            onClick={() => openRailSection("gitlog")}
          />
        </div>
      </aside>
    );
  }

  return (
    <div
      className={`sidebar-expanded relative flex h-full shrink-0 flex-col overflow-hidden border-r border-zinc-800 bg-zinc-900 text-xs text-zinc-300 ${lockIn ? "lock-in-panel" : ""}`}
      style={{ width: liveWidth }}
      data-lock-in={lockIn}
    >
      <div
        className="absolute right-0 top-0 z-10 h-full w-1.5 -mr-0.5 cursor-col-resize hover:bg-zinc-600/60 active:bg-zinc-500"
        onPointerDown={onResizePointerDown}
      />
      <SidebarControls onOpenTraffic={onOpenTraffic} onOpenAttention={onOpenAttention}
        attentionCount={attentionCount} attentionLoading={attentionLoading}
        attentionStale={attentionStale} inboxBadgeEnabled={inboxBadgeEnabled} lockIn={lockIn} />
      {/* Pinned header: never scrolls away. Text takes the project's bookmark
          color when one exists; plain grey otherwise. */}
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-zinc-800 px-3">
        <div className="min-w-0 flex-1">
          <p
            className="w-full truncate font-mono text-[10px] leading-none text-zinc-500"
            style={!lockIn && accent ? { color: accent } : undefined}
            title={cwd}
          >
            project: {cwd.split("/").filter(Boolean).pop() ?? cwd}
          </p>
          <p className="mt-0.5 w-full truncate text-[9px] leading-none text-zinc-600" title="Phase 14b clock">
            {sessionStatusLabel(agentState, sessionId).state}
            {" · "}
            {lastEventTs !== undefined
              ? `${formatAge(deriveClock({ agentState, lastEventTs }, now).quietMs)} ago`
              : sessionStatusLabel(agentState, sessionId).noEvents}
          </p>
        </div>
        <button
          className={`ml-auto flex h-7 shrink-0 items-center gap-1 rounded-full px-2 leading-none ${muted ? "text-zinc-600 hover:bg-zinc-800 hover:text-zinc-400" : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"}`}
          title={muted ? "Notifications muted for this project — click to unmute" : "Mute notifications for this project"}
          onClick={() => void toggleMute()}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="shrink-0"
          >
            <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
            {muted && (
              <>
                <line x1="4" y1="4" x2="20" y2="20" />
                <line x1="20" y1="4" x2="4" y2="20" />
              </>
            )}
          </svg>
          {muted ? "muted" : "notify"}
        </button>
      </div>
      <ClaudeUsageBlock agent={agent} sessionId={sessionId} lastEventTs={lastEventTs} now={now} snapshot={claudeStatusline} />
      <CodexUsageBlock agent={agent} sessionId={sessionId} snapshot={codexMeter} now={now} />
      {!lockIn && <StorageNudge />}
      {/* Adapter warnings: e.g. foreign PostToolUse collision in older agy releases */}
      {adapterWarnings.map((w, i) => (
        <p
          key={`${w.agent}-${w.reason}-${i}`}
          className="flex shrink-0 items-center gap-2 border-b border-attn-400/40 bg-danger-500/10 px-3 py-1.5 text-[10px] text-attn-200"
        >
          <WarningIcon className="h-7 w-7 shrink-0 text-attn-300" />
          <span className="min-w-0 flex-1 leading-4">{adapterWarningMessage(w)}</span>
          {w.reason === "transcript_schema_unrecognized" && onRetrySchemaDriftWarning && (
            <button
              type="button"
              onClick={() => onRetrySchemaDriftWarning(w.agent)}
              title="Re-check now — clears this warning; it returns on its own if the schema drift is still there"
              className="shrink-0 rounded border border-attn-300/50 px-1.5 py-0.5 text-attn-200 hover:bg-attn-400/10 hover:text-attn-100"
            >
              Retry
            </button>
          )}
          {onDismissAdapterWarning && (
            <button
              type="button"
              onClick={() => onDismissAdapterWarning(w.agent, w.reason)}
              aria-label="Dismiss warning"
              className="shrink-0 px-1 text-attn-300 hover:text-attn-100"
            >
              ×
            </button>
          )}
        </p>
      ))}
      {/* Blind sessions: hooks arrive but the transcript file will not open, so
          decisions and every transcript-fed panel are silently incomplete. This
          says so rather than looking like a quiet day. */}
      {blindPaths.length > 0 && (
        <p
          className="flex shrink-0 items-center gap-2 border-b border-attn-400/40 bg-danger-500/10 px-3 py-1.5 text-[10px] text-attn-200"
          title={blindPaths.join("\n")}
        >
          <WarningIcon className="h-7 w-7 shrink-0 text-attn-300" />
          <span className="min-w-0 flex-1 leading-4">
            <span className="block">
              no transcript for {blindPaths.length} session{blindPaths.length > 1 ? "s" : ""}
            </span>
            <span className="block">— decisions incomplete</span>
          </span>
          {/* Not every blind session is a failure: Claude Desktop cowork sessions
              share ~/.claude/settings.json (so they send hooks) but never write a
              flat <id>.jsonl, so they warn forever. Detecting them is Phase 6;
              until then, say so here rather than let the strip cry wolf. */}
          <span
            className="ml-auto flex h-7 w-7 shrink-0 cursor-help items-center justify-center text-xl leading-none text-attn-200/60"
            title={
              "Expected for Claude Desktop cowork sessions: they send hooks but never write a transcript file, so this warning will not clear.\n\n" +
              "For a Claude Code session it means decisions are genuinely being missed."
            }
          >
            ⓘ
          </span>
        </p>
      )}
      {childStrip && (
        <p
          className="flex shrink-0 cursor-pointer items-center gap-1 border-b border-info-500/20 bg-info-400/5 px-3 py-1.5 text-[10px] text-info-300 hover:bg-info-400/10"
          onClick={() => onSelectTab(childStrip.parentTabId)}
          title="Jump to the parent tab"
        >
          part of {childStrip.label ?? "a fan-out"} ({childStrip.parentTitle} ↗)
        </p>
      )}
      <div className="sidebar-scroll flex min-h-0 flex-1 flex-col gap-4 overflow-y-scroll p-3 pr-2">
      {brief && (
        <section ref={sinceLeftRef} data-tour-target="since-left" className="scroll-mt-3 rounded-lg border border-info-500/30 bg-info-400/5 p-3">
          <h2
            className="mb-1.5 flex cursor-pointer items-center gap-1.5 font-semibold tracking-wide text-info-300 uppercase select-none"
            onClick={() => toggleSection("since-left")}
          >
            <Chevron collapsed={collapsed.has("since-left")} className="text-info-300/85" />
            <PanelIcon name="since-left" className="h-4 w-4" />
            {briefHeading}
            {briefHeading === "Since you left" && leftAt != null && (
              <span className="font-normal normal-case text-info-300/70">· {formatAge(now - leftAt)} ago</span>
            )}
          </h2>
          {!collapsed.has("since-left") && (
            <div className="flex flex-col gap-1.5 text-zinc-300">
              <p className="break-words text-zinc-400">
                {briefAgentIcon ? (
                  <img
                    src={briefAgentIcon.src}
                    alt={`${briefAgentIcon.label} agent`}
                    title={`${briefAgentIcon.label} agent`}
                    draggable={false}
                    className="mr-1.5 inline-block h-3.5 w-3.5 object-contain align-[-2px]"
                  />
                ) : (
                  `${briefAgent} · `
                )}
                {brief.context}
              </p>
              {brief.goal && (
                <p className="truncate" title={brief.goal}>
                  <span className="text-zinc-500">Goal: </span>
                  {brief.goal}
                </p>
              )}
              <dl className="grid grid-cols-[4.75rem_1fr] gap-x-2 gap-y-1">
                <dt className="text-zinc-500">You left</dt>
                <dd className={brief.youLeft ? "break-words" : "text-zinc-600"}>{brief.youLeft ? `“${brief.youLeft}”` : "no note"}</dd>
                <dt className="text-zinc-500">Changed</dt>
                <dd>
                  {/* Only a toggle when there's something to open: files or a loop digest. Commands are counts only. */}
                  {brief.changed && (loopIterations || (delta?.files.length ?? 0) > 0) ? (
                    <button
                      type="button"
                      className="flex items-start gap-1 text-left hover:text-zinc-100"
                      aria-expanded={briefChangedOpen}
                      onClick={() => setBriefChangedOpen((o) => !o)}
                    >
                      <Chevron collapsed={!briefChangedOpen} className="mt-0.5 shrink-0 text-zinc-500" />
                      <span className="hover:underline">{brief.changed}</span>
                    </button>
                  ) : brief.changed ? (
                    <span>{brief.changed}</span>
                  ) : (
                    <span className="text-zinc-600">no agent activity</span>
                  )}
                  {briefChangedOpen && delta && (loopIterations ? (
                    <ul className="flex flex-col gap-1 text-zinc-300">
                      <li className="flex gap-1.5 text-zinc-500">
                        <span className="shrink-0 text-info-500/60">•</span>
                        <span>
                          {loopIterations.length} iteration{loopIterations.length === 1 ? "" : "s"} while you were away
                        </span>
                      </li>
                      {loopIterations.flatMap((it) => it.decisions).map((d) => (
                        <li key={d.id} className="flex gap-1.5 text-attn-300">
                          <span className="shrink-0 text-info-500/60">•</span>
                          <span>decision opened: {d.question}</span>
                        </li>
                      ))}
                      {collapseNoopRuns(loopIterations).map((line, i) =>
                        line.kind === "noop-run" ? (
                          <li key={i} className="flex gap-1.5 text-zinc-600">
                            <span className="shrink-0 text-info-500/60">•</span>
                            <span>
                              ×{line.count} no change
                            </span>
                          </li>
                        ) : (
                          <li key={i} className="flex gap-1.5">
                            <span className="shrink-0 text-info-500/60">•</span>
                            <span>
                              {line.iteration.toolCount} tool{line.iteration.toolCount === 1 ? "" : "s"}
                              {line.iteration.errorCount > 0 && (
                                <span className="text-danger-400"> ({line.iteration.errorCount} failed)</span>
                              )}
                              {line.iteration.endTs === null && <span className="text-zinc-500"> · running</span>}
                              {line.iteration.firstAssistantText && (
                                <span className="text-zinc-400"> — {line.iteration.firstAssistantText}</span>
                              )}
                            </span>
                          </li>
                        )
                      )}
                    </ul>
                  ) : delta.files.length > 0 && (
                    <ul className="mt-1 flex flex-col gap-0.5 rounded bg-black/20 light:bg-black/5 p-1.5">
                      {delta.files.map((f) => (
                        <li key={f}>
                          <button
                            type="button"
                            className="block w-full truncate text-left text-ok-300 hover:text-ok-200 hover:underline"
                            title={`Show diff — ${f}`}
                            onClick={() => setDiffPath(f)}
                          >
                            {f.split("/").filter(Boolean).pop()}
                          </button>
                        </li>
                      ))}
                    </ul>
                  ))}
                </dd>
                <dt className="text-zinc-500">Needs you</dt>
                <dd>
                  {brief.needsYou.length > 0 ? (
                    brief.needsYou.map((item, i) => (
                      <span key={item.text}>
                        {i > 0 && " · "}
                        {item.target ? (
                          <button type="button" className="text-left text-attn-300 hover:underline" onClick={() => item.target && openRailSection(item.target)}>
                            {item.text}
                          </button>
                        ) : <span className="text-attn-300">{item.text}</span>}
                      </span>
                    ))
                  ) : (
                    <span className="text-zinc-600">nothing</span>
                  )}
                </dd>
                {brief.next && (
                  <>
                    <dt className="text-zinc-500">Next</dt>
                    <dd>
                      <button type="button" className="text-left hover:text-zinc-100 hover:underline" onClick={() => openRailSection("next")}>
                        {brief.next}
                      </button>
                    </dd>
                  </>
                )}
              </dl>
              {delta?.lastWords && (
                <div>
                  <button
                    type="button"
                    className="flex items-center gap-1 text-zinc-500 hover:text-zinc-300"
                    aria-expanded={lastWordsOpen}
                    onClick={() => setLastWordsOpen((o) => !o)}
                  >
                    <Chevron collapsed={!lastWordsOpen} className="text-zinc-500" />
                    agent's last words
                  </button>
                  {lastWordsOpen && (
                    <p className="mt-1 break-words rounded bg-black/20 light:bg-black/5 p-1.5 text-zinc-400">{delta.lastWords}</p>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      )}
      <section ref={notesRef} className="scroll-mt-3 border-b border-zinc-800 pb-3">
        <h2 className="mb-1.5 flex items-center gap-1.5 font-semibold tracking-wide text-zinc-300 uppercase">
          <PanelIcon name="notes" className="h-4 w-4" />
          Notes and reminders
        </h2>
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <span className="text-zinc-500">Landing notes</span>
          <div className="flex rounded border border-zinc-700 p-0.5" role="group" aria-label="Landing notes mode">
            {(["auto", "manual"] as const).map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={landingNoteMode === option}
                disabled={landingModeSaving}
                className={`rounded px-1.5 py-0.5 capitalize focus-visible:outline-2 focus-visible:outline-focus-400 disabled:opacity-50 ${
                  landingNoteMode === option ? "bg-zinc-700 text-zinc-100" : "text-zinc-500 hover:text-zinc-200"
                }`}
                onClick={() => void changeLandingMode(option)}
              >
                {option}
              </button>
            ))}
          </div>
          <button
            type="button"
            aria-pressed={landingCapture}
            className={`ml-auto rounded border-2 px-1.5 py-0.5 text-zinc-200 hover:brightness-125 focus-visible:outline-2 focus-visible:outline-focus-400 ${lockIn ? "border-zinc-600" : "border-transparent"}`}
            style={
              lockIn
                ? undefined
                : { background: `linear-gradient(var(--color-zinc-900), var(--color-zinc-900)) padding-box, ${SUBTLE_RAINBOW_BORDER} border-box` }
            }
            onClick={toggleLandingCapture}
          >
            Set landing note
          </button>
        </div>
        {landingModeError && <p className="mb-2 text-attn-300">Couldn’t save landing-note mode.</p>}
        <div className={`relative ${landingCapture ? "mb-1" : "mb-2"}`}>
          <PanelIcon
            name="leave-note"
            className="pointer-events-none absolute top-1/2 left-2 h-4 w-4 -translate-y-1/2 text-zinc-600"
          />
          <input
            ref={noteInputRef}
            className={`w-full rounded py-1 pr-2 pl-7 text-zinc-200 outline-none placeholder:text-zinc-500 ${
              landingCapture ? `border-2 ${lockIn ? "border-zinc-600 bg-zinc-800" : "border-transparent"}` : "border border-zinc-100 bg-zinc-800"
            }`}
            style={
              landingCapture && !lockIn
                ? { background: `linear-gradient(var(--color-zinc-800), var(--color-zinc-800)) padding-box, ${SUBTLE_RAINBOW_BORDER} border-box` }
                : undefined
            }
            placeholder={landingCapture ? "Leave a landing note for this project…" : "Leave a note for this project…"}
            value={noteDraft}
            onChange={(e) => setNoteDraft(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void addQuickNote()}
          />
        </div>
        {landingCapture && (
          <p className="mb-2 text-zinc-400">What's the next physical action here when you come back?</p>
        )}
        {notes.length === 0 ? (
          <p className="text-zinc-600">Nothing parked here.</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {notes.map((n) => (
              <li key={n.id} className="flex items-start gap-2">
                <PanelIcon name="note" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-300" />
                <span className="min-w-0 flex-1 break-words text-zinc-400">{n.body}</span>
                <button className="shrink-0 text-zinc-600 hover:text-zinc-200" title="Edit" onClick={() => startEditNote(n)}>
                  <PanelIcon name="edit-note" className="h-4 w-4" />
                </button>
                <button className="shrink-0 text-zinc-600 hover:text-zinc-200" title="Clear" onClick={() => void dismissNote(n)}>
                  ✕
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      {parentGroups.length > 0 && (
      <div ref={fanOutRef} className="flex scroll-mt-3 flex-col gap-1.5">
      {visibleParentGroups.map((f) => (
        <section key={f.groupId} className="rounded-lg border border-info-500/30 bg-info-400/5 p-3">
          <h2
            className="mb-1.5 flex cursor-pointer items-center gap-1.5 font-semibold tracking-wide text-info-300 uppercase select-none"
            onClick={() => toggleSection(`fanout-${f.groupId}`)}
          >
            <Chevron collapsed={collapsed.has(`fanout-${f.groupId}`)} className="text-info-300/85" />
            <PanelIcon name="fan-out" className="h-4 w-4" />
            Fan-out
            {f.label && (
              <span className="ml-auto font-normal text-[10px] normal-case text-zinc-500">{f.label}</span>
            )}
          </h2>
          {!collapsed.has(`fanout-${f.groupId}`) && (
            <>
          <p className="mb-2 text-zinc-500">
            {f.members.filter((m) => m.status === "done").length}/{f.members.length} done
          </p>
          <ul className="flex flex-col gap-1">
            {f.members.map((m) => (
              <li
                key={m.childTabId}
                className={`flex items-center gap-2 rounded px-1.5 py-1 ${
                  m.status !== "gone" ? "cursor-pointer hover:bg-info-500/10" : ""
                }`}
                onClick={() => m.status !== "gone" && onSelectTab(m.childTabId)}
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    m.status === "flag"
                      ? "bg-ok-400 shadow-[0_0_6px_2px_rgba(16,185,129,0.6)]"
                      : m.status === "done"
                        ? "bg-ok-700"
                        : m.status === "dead"
                          ? "bg-danger-500"
                          : m.status === "gone"
                            ? "bg-zinc-700"
                            : "bg-info-400"
                  }`}
                />
                <span className="min-w-0 flex-1 truncate text-zinc-300">{m.title}</span>
                <span className="shrink-0 text-zinc-600">{m.status}</span>
                <button
                  className="shrink-0 leading-none text-zinc-600 hover:text-danger-400"
                  title="Remove from group"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDismissMember(f.groupId, m.childTabId);
                  }}
                >
                  ✕
                </button>
              </li>
            ))}
          </ul>
            </>
          )}
        </section>
      ))}
      {parentGroups.length > 1 && (
        <button
          className="w-full rounded border border-info-500/10 bg-info-400/[0.015] py-0.5 text-center text-zinc-500 hover:border-info-500/27 hover:bg-info-400/[0.09] hover:text-info-300/90"
          onClick={() => setShowAllFanOut((v) => !v)}
        >
          {showAllFanOut ? "− hide newer fan-outs" : `+ ${parentGroups.length - 1} more fan-out${parentGroups.length - 1 === 1 ? "" : "s"}`}
        </button>
      )}
      </div>
      )}
      {momentum && (
        <section
          ref={nextRef}
          data-tour-target="next"
          className={
            momentum.label === "landing note"
              ? "rounded-lg p-3"
              : "rounded-lg border border-attn-500/30 bg-attn-400/5 p-3"
          }
          style={
            !lockIn && momentum.label === "landing note"
              ? {
                  border: "1px solid transparent",
                  // Panel bg (zinc-900) pre-blended with the same 5% yellow tint the
                  // other Next cards get — has to be opaque, or the gradient behind it
                  // (clipped to border-box) bleeds through the whole card, not just the ring.
                  backgroundImage: "linear-gradient(var(--surface-warm), var(--surface-warm)), " + RAINBOW_BORDER,
                  backgroundOrigin: "border-box",
                  backgroundClip: "padding-box, border-box",
                }
              : undefined
          }
        >
          <h2 className="mb-1 flex items-center gap-1.5 font-semibold tracking-wide text-attn-300 uppercase">
            <Chevron collapsed={false} className="text-attn-300" />
            <PanelIcon name="next" className="h-4 w-4" rainbow={!lockIn && momentum.label === "landing note"} /> Next
            <span
              className={`ml-auto font-normal text-[10px] normal-case ${
                momentum.label === "decision" ? "text-attn-400" : "text-zinc-500"
              }`}
            >
              {!lockIn && momentum.label === "landing note" ? <RainbowText text={momentum.label} /> : momentum.label}
              {/* Age so an old note reads as old (Plan 052) — no expiry rule. */}
              {momentum.label === "landing note" && landing && <span className="text-zinc-600"> · {ago(landing.ts)}</span>}
            </span>
          </h2>
          <p className="mb-2 break-words text-zinc-200">{momentum.text}</p>
          <div className="ml-auto flex w-fit flex-wrap justify-end gap-1.5">
            <button
              className="rounded border border-attn-400/40 px-2.5 py-1 font-medium text-attn-300 hover:bg-attn-400/10"
              title="Prefill this in the terminal — you still hit Enter"
              onClick={() => onSeedInput(momentum.text)}
            >
              ↳ Ask
            </button>
            {momentum.actions.map((action, i) => (
              <button
                key={action.label}
                ref={i === 0 ? doneRef : undefined}
                className="rounded bg-attn-400 px-2.5 py-1 font-medium text-zinc-950 hover:bg-attn-300"
                title={momentum.label === "planned" ? "Moves this card to Building and frees its Now slot" : undefined}
                onClick={() => void finishMomentum(action.run)}
              >
                {action.label}
              </button>
            ))}
          </div>
        </section>
      )}

      <section ref={decisionsRef} data-tour-target="decisions" className="scroll-mt-3">
        <h2
          className="mb-1.5 flex cursor-pointer items-center gap-1.5 font-semibold tracking-wide text-attn-400 uppercase select-none"
          onClick={() => toggleSection("decisions")}
        >
          <Chevron collapsed={collapsed.has("decisions")} className="text-attn-400/85" />
          <PanelIcon name="decisions" className="h-3.5 w-3.5" />
          Decisions {openDecisions.length > 0 && `(${openDecisions.length})`}
          {openDecisions.length > 1 && (
            <button
              className="ml-auto font-normal text-[10px] text-attn-700 normal-case hover:text-attn-400"
              title="Dismiss every open decision shown in this tab"
              onClick={(e) => {
                e.stopPropagation();
                void dismissAllDecisionsForTab();
              }}
            >
              dismiss all
            </button>
          )}
        </h2>
        {!collapsed.has("decisions") && (
          <>
            {openDecisions.length === 0 && (
              <p className="text-zinc-600">
                {decisionsEmptyReason({ isUnboundFanOutChild, sessionBlind, agent })}
              </p>
            )}
            <div className="flex flex-col gap-2">
              {decisionGroups.map((g) => {
                const rows = openDecisions.filter((d) => d.session_id === g.session_id);
                const isExpanded = expandedSessions.has(g.session_id);
                return (
                  <div key={g.session_id}>
                    <div
                      className="flex cursor-pointer items-center gap-1.5 py-0.5 text-zinc-500 select-none"
                      onClick={() =>
                        setExpandedSessions((prev) => {
                          const next = new Set(prev);
                          if (next.has(g.session_id)) next.delete(g.session_id);
                          else next.add(g.session_id);
                          return next;
                        })
                      }
                    >
                      <Chevron collapsed={!isExpanded} className="text-zinc-500" />
                      <span>
                        {ago(g.max_ts)} · {g.n} decision{g.n === 1 ? "" : "s"}
                      </span>
                      {g.n > 1 && (
                        <button
                          className="ml-auto text-attn-700 hover:text-attn-400"
                          title="Dismiss this batch — not real decisions"
                          onClick={(e) => {
                            e.stopPropagation();
                            void dismissSessionCluster(g.session_id);
                          }}
                        >
                          dismiss batch
                        </button>
                      )}
                    </div>
                    {isExpanded && (
                      <ul className="flex flex-col gap-2">
                        {rows.map((d) => {
                          // Plan 055: multiple-choice cards — answered in the
                          // terminal's picker, so no prefill and no turn pair.
                          const askOptions = askOptionsFromContext(d.context_json);
                          return (
                          <li key={d.id} className="relative rounded border border-attn-800/60 bg-attn-950/20 p-2">
                            <button
                              className="absolute top-1 right-2 flex h-5 w-5 items-center justify-center rounded focus-visible:outline-2 focus-visible:outline-focus-400 text-attn-800 hover:text-attn-500"
                              title="Dismiss — not a real decision"
                              onClick={() => void setStatus(d, "dismissed")}
                            >
                              ✕
                            </button>
                            <p className="break-words pr-8 text-attn-300">{d.question}</p>
                            {d.assumption && (
                              <p className="mt-1 text-zinc-400">agent assumed: {d.assumption}</p>
                            )}
                            {askOptions && askOptions.length > 0 && (
                              <ul className="mt-1 flex flex-col gap-0.5 text-zinc-400">
                                {askOptions.map((o, i) => (
                                  <li key={i} className="break-words" title={o.description}>○ {o.label}</li>
                                ))}
                              </ul>
                            )}
                            <div className="mt-1.5 flex flex-wrap gap-x-2 gap-y-1 text-zinc-400">
                              {askOptions ? (
                                <span className="text-zinc-500">pick in terminal</span>
                              ) : (
                                <>
                                  <button className="text-danger-400 hover:text-danger-300" title="Prefill answer in terminal" onClick={() => onAnswerNow(d)}>
                                    ✎ answer
                                  </button>
                                  <button className="text-attn-400 hover:text-attn-300" title="Show surrounding conversation" onClick={() => setContext(d)}>
                                    <span className="text-[1.2em] leading-none">⌕</span> context
                                  </button>
                                </>
                              )}
                              <button className="text-ok-400 hover:text-ok-300" title="Fine — agent's call" onClick={() => void setStatus(d, "delegated")}>
                                <span className="text-[1.2em] leading-none">⤳</span> delegate
                              </button>
                              {rememberButton(d.id)}
                              <span className="ml-auto text-zinc-600">{ago(d.ts)}</span>
                            </div>
                            {rememberEditor(d)}
                          </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>
            {staleDecisions.length > 0 && (
              <div className="mt-2 border-t border-zinc-800 pt-2">
                <div className="flex items-center gap-1.5">
                  <button type="button" aria-expanded={showStaleDecisions}
                    onClick={() => setShowStaleDecisions((shown) => !shown)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 rounded py-1 text-left text-zinc-500 hover:text-zinc-300 focus-visible:outline-2 focus-visible:outline-focus-400">
                    <Chevron collapsed={!showStaleDecisions} />
                    Stale <span className="text-zinc-600">({staleDecisions.length})</span>
                  </button>
                  <button type="button" className="shrink-0 rounded text-[10px] text-zinc-600 hover:text-zinc-300 focus-visible:outline-2 focus-visible:outline-focus-400"
                    title="Dismiss every stale decision in this project: older than 14 days with no session activity"
                    onClick={() => void dismissStaleForProject()}>
                    dismiss stale
                  </button>
                </div>
                {showStaleDecisions && (
                  <ul className="mt-1 flex flex-col gap-1.5">
                    {staleDecisions.map((d) => (
                      <li key={d.id} className="relative rounded border border-zinc-800 p-2">
                        <button
                          className="absolute top-1 right-2 flex h-5 w-5 items-center justify-center rounded text-zinc-600 hover:text-zinc-300 focus-visible:outline-2 focus-visible:outline-focus-400"
                          title="Dismiss — not a real decision"
                          onClick={() => void setStatus(d, "dismissed")}
                        >
                          ✕
                        </button>
                        <p className="break-words pr-8 text-zinc-400">{d.question}</p>
                        <div className="mt-1.5 flex gap-2 text-zinc-500">
                          <button className="text-danger-400 hover:text-danger-300" title="Prefill answer in terminal" onClick={() => onAnswerNow(d)}>
                            ✎ answer
                          </button>
                          <button className="text-ok-400 hover:text-ok-300" title="Fine — agent's call" onClick={() => void setStatus(d, "delegated")}>
                            <span className="text-[1.2em] leading-none">⤳</span> delegate
                          </button>
                          <span className="ml-auto text-zinc-600">{ago(d.ts)}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {closedDecisions.length > 0 && (
              <ul className="mt-2 flex flex-col gap-1 border-t border-zinc-800 pt-2 text-zinc-600">
                {closedDecisions.map((d) => (
                  <li key={d.id}>
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate" title={`${d.question}${d.user_answer ? ` → ${d.user_answer}` : ""}`}>
                        {d.status === "delegated" ? "⤳" : d.status === "dismissed" ? "✕" : "✓"} {d.question}
                      </span>
                      {d.status !== "dismissed" && rememberButton(d.id)}
                    </div>
                    {rememberEditor(d)}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>

      <section ref={blockersRef} data-tour-target="blockers" className="scroll-mt-3">
        <h2
          className="mb-1.5 flex cursor-pointer items-center gap-1.5 font-semibold tracking-wide text-danger-400 uppercase select-none"
          onClick={() => toggleSection("blockers")}
        >
          <Chevron collapsed={collapsed.has("blockers")} className="text-danger-400/85" />
          <PanelIcon name="blockers" className="h-4 w-4" />
          Blockers {open.length > 0 && `(${open.length})`}
          {open.length > 1 && (
            <button
              className="ml-auto font-normal text-[10px] text-danger-700 normal-case hover:text-danger-400"
              title="Resolve all open blockers"
              onClick={(e) => {
                e.stopPropagation();
                void clearAllBlockers();
              }}
            >
              clear all
            </button>
          )}
        </h2>
        {!collapsed.has("blockers") && (
          <>
            <div className="mb-2 flex gap-1">
              <input
                className="min-w-0 flex-1 rounded bg-zinc-800 px-2 py-1 text-zinc-200 outline-none placeholder:text-zinc-600"
                placeholder="Add blocker…"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void addManual()}
              />
            </div>
            {open.length === 0 && <p className="text-zinc-600">None open.</p>}
            <ul className="flex flex-col gap-2">
              {open.map((b) => {
                const promoted = repo.promotedParts(b);
                return (
                <li key={b.id} className="relative flex items-start gap-2 rounded border border-danger-800/60 bg-danger-950/20 p-2 pr-8">
                  <button
                    className="absolute top-1 right-2 flex h-5 w-5 items-center justify-center rounded focus-visible:outline-2 focus-visible:outline-focus-400 text-danger-800 hover:text-danger-500"
                    title="Delete"
                    onClick={() => void remove(b)}
                  >
                    ✕
                  </button>
                  <input
                    type="checkbox"
                    checked={false}
                    onChange={() => void resolve(b)}
                    className="mt-0.5 accent-danger-500"
                  />
                  <span className="min-w-0 flex-1">
                    {promoted ? (
                      // Promoted detector row: label leads, raw match line below,
                      // clamped to two lines with a ＋ to expand.
                      <>
                        <span className="break-words text-danger-300">
                          {promoted.label}
                          <button
                            className="ml-1 text-zinc-100 hover:text-zinc-50"
                            title={expandedBlockers.has(b.id) ? "Collapse" : "Expand"}
                            onClick={() => toggleBlocker(b.id)}
                          >
                            {expandedBlockers.has(b.id) ? "−" : "＋"}
                          </button>
                        </span>
                        <p
                          className={`break-all font-mono text-[10px] text-zinc-500 ${
                            expandedBlockers.has(b.id) ? "" : "line-clamp-2"
                          }`}
                        >
                          {promoted.detail}
                        </p>
                      </>
                    ) : (
                      <span className="break-words text-danger-300">{b.text}</span>
                    )}
                    <span className="mt-1.5 block text-right text-zinc-600">{ago(b.ts)}</span>
                  </span>
                </li>
                );
              })}
            </ul>
            {detected.length > 0 && (
              // Plan 052: detector rows (keyword hits on tool output) in the
              // Accomplished row shape — muted, counted nowhere else.
              <div className="mt-2 border-t border-zinc-800 pt-2">
                <div className="mb-1 flex items-center gap-1.5 text-danger-400/60">
                  Detected <span className="text-zinc-600">({detected.length})</span>
                  {detected.length > 1 && (
                    <button
                      className="ml-auto text-[10px] text-danger-400/60 hover:text-danger-300"
                      title="Clear every detected row for this project; project blockers stay"
                      onClick={() => void clearDetected()}
                    >
                      clear detected
                    </button>
                  )}
                </div>
                <ul className="flex flex-col gap-1.5">
                  {(showAllDetected ? detected : detected.slice(0, ROW_CAP)).map((b) => (
                    <li key={b.id} className="flex gap-2">
                      <span className="w-8 shrink-0 text-right text-zinc-600">{ago(b.ts)}</span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-danger-300/80">{b.source}</span>
                        <span className="block truncate font-mono text-[10px] text-zinc-600" title={b.text}>
                          {b.text}
                        </span>
                      </span>
                      <button
                        className="shrink-0 self-start text-zinc-600 hover:text-danger-300"
                        title="Promote to a project blocker"
                        onClick={() => void promote(b)}
                      >
                        ↑
                      </button>
                      <button
                        className="shrink-0 self-start text-zinc-700 hover:text-zinc-200"
                        title="Clear"
                        onClick={() => void resolve(b)}
                      >
                        ✕
                      </button>
                    </li>
                  ))}
                </ul>
                {detected.length > ROW_CAP && (
                  <button className={EXPAND_BTN} onClick={() => setShowAllDetected((s) => !s)}>
                    {showAllDetected ? "−" : `＋ ${detected.length - ROW_CAP}`}
                  </button>
                )}
              </div>
            )}
            {done.length > 0 && (
              <div className="mt-2 border-t border-zinc-800 pt-2">
                <button type="button" aria-expanded={showClearedBlockers}
                  onClick={() => setShowClearedBlockers((shown) => !shown)}
                  className="flex w-full items-center gap-1.5 rounded py-1 text-left text-danger-400/60 hover:text-danger-300 focus-visible:outline-2 focus-visible:outline-focus-400">
                  <Chevron collapsed={!showClearedBlockers} />
                  Cleared Blockers <span className="text-zinc-600">({done.length})</span>
                </button>
              {showClearedBlockers && <ul className="mt-1 flex flex-col gap-1">
                {done.map((b) => (
                  <li key={b.id} className="flex items-start gap-2 text-zinc-600 line-through">
                    <input type="checkbox" checked onChange={() => void resolve(b)} className="mt-0.5" />
                    <span className="min-w-0 flex-1 break-words">{b.text}</span>
                    <button className="shrink-0 text-zinc-700 hover:text-zinc-200" title="Delete" onClick={() => void remove(b)}>
                      ✕
                    </button>
                  </li>
                ))}
              </ul>}
              </div>
            )}
          </>
        )}
      </section>

      <section ref={accomplishedRef} data-tour-target="accomplished" className="scroll-mt-3">
        <h2
          className="mb-1.5 flex cursor-pointer items-center gap-1.5 font-semibold tracking-wide text-ok-400 uppercase select-none"
          onClick={() => toggleSection("accomplished")}
        >
          <Chevron collapsed={collapsed.has("accomplished")} className="text-ok-400/85" />
          <PanelIcon name="accomplished" className="h-4 w-4" />
          Accomplished: {resultsToReview.length} to review
        </h2>
        {!collapsed.has("accomplished") && (
          <>
            {resultsToReview.length > 0 && (
              <ul className="mb-1.5 flex flex-col gap-1 border-b border-ok-800/40 pb-1.5">
                {(showOlderCompletions ? recentCompletions : recentCompletions.slice(0, 1)).map((u) => {
                  const route = resolveAttentionRoute({
                    id: `result:${u.id}`, kind: "result", projectKey: u.project_key,
                    sessionId: u.session_id, tabId: u.tab_id, adapterId: u.adapter_id,
                    actorId: null, createdAt: u.ts, lastActivityAt: null, text: "Agent finished",
                    evidenceId: u.id, runId: null, observedState: null, archived: false,
                  }, reviewTabs);
                  const owner = reviewTabs.find((t) => t.id === route.tabId);
                  const icon = AGENT_ICONS[u.adapter_id ?? "claude"];
                  return (
                    <li key={u.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded bg-black/10 p-1.5">
                      {icon ? <img src={icon.src} alt={icon.label} className="h-3.5 w-3.5 shrink-0" /> : <span>{u.adapter_id}</span>}
                      <span className="min-w-0 flex-1 truncate text-ok-200" title={owner?.title ?? u.session_id}>
                        Agent finished · {owner?.title ?? "tab closed"}
                      </span>
                      <span className="text-zinc-600">{ago(u.ts)}</span>
                      <div className="flex w-full flex-wrap items-center gap-2">
                        <span className={`flex items-center gap-1.5 ${u.claimed_ts == null ? "text-ok-300" : "text-zinc-500"}`}>
                          {u.claimed_ts == null ? <>
                            <span className="h-1.5 w-1.5 rounded-full bg-ok-400 shadow-[0_0_6px_var(--color-ok-400)]" />
                            unseen
                          </> : `○ seen ${ago(u.claimed_ts)} ago`}
                        </span>
                        {owner && owner.id !== tabTether && (
                          <button type="button" className="text-info-300 hover:underline" onClick={() => onSelectTab(owner.id)}>↗ Open</button>
                        )}
                        <button type="button" disabled={reviewSaving.has(u.id)} className="ml-auto text-ok-300 hover:underline disabled:opacity-50"
                          onClick={() => void finishReview(u, "reviewed")}>✓ Reviewed</button>
                        <button type="button" disabled={reviewSaving.has(u.id)} className="text-zinc-500 hover:text-zinc-200 disabled:opacity-50"
                          aria-label="Dismiss result" onClick={() => void finishReview(u, "dismissed")}>✕</button>
                      </div>
                      {reviewError === u.id && <p className="w-full text-attn-300">Couldn’t save review. Try again.</p>}
                    </li>
                  );
                })}
                {recentCompletions.length > 1 && <li>
                  <button type="button" aria-expanded={showOlderCompletions}
                    className="flex items-center gap-1 rounded py-1 text-zinc-500 hover:text-ok-300 focus-visible:outline-2 focus-visible:outline-focus-400"
                    onClick={() => setShowOlderCompletions((shown) => !shown)}>
                    <Chevron collapsed={!showOlderCompletions} />
                    {showOlderCompletions ? "Hide older completions" : `${recentCompletions.length - 1} older results to review`}
                  </button>
                </li>}
              </ul>
            )}
            {resultsToReview.length > 0 && <p className="mb-2 text-zinc-500">Results are also closed by your next prompt.</p>}
            {toolEvents.length === 0 && resultsToReview.length === 0 && (
              <p className="text-zinc-600">No tool activity in the last 30 days.</p>
            )}
            <ul className="flex flex-col gap-1.5">
              {(showAllTools ? toolEvents : toolEvents.slice(0, ROW_CAP)).map((e) => (
                <li key={e.id} className="flex gap-2">
                  <span className="w-8 shrink-0 text-right text-zinc-600">{ago(e.ts)}</span>
                  <span className="min-w-0 flex-1">
                    {e.filePath ? (
                      <button
                        className="block w-full truncate text-left text-ok-300 hover:text-ok-200 hover:underline"
                        title={`Show diff — ${e.plain}`}
                        onClick={() => setDiffPath(e.filePath)}
                      >
                        {e.plain}
                      </button>
                    ) : (
                      <span className="block truncate text-ok-300" title={e.plain}>
                        {e.plain}
                      </span>
                    )}
                    {e.detail && (
                      <span className="block truncate font-mono text-[10px] text-zinc-600" title={e.detail}>
                        {e.tool} {e.detail}
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
            {toolEvents.length > ROW_CAP && (
              <button
                className={EXPAND_BTN}
                onClick={() => setShowAllTools((s) => !s)}
              >
                {showAllTools ? "−" : `＋ ${toolEvents.length - ROW_CAP}`}
              </button>
            )}
          </>
        )}
      </section>

      <section ref={gitLogRef} className="scroll-mt-3">
        <h2
          className="mb-1.5 flex cursor-pointer items-center gap-1.5 font-semibold tracking-wide text-zinc-400 uppercase select-none"
          onClick={() => toggleSection("gitlog")}
        >
          <Chevron collapsed={collapsed.has("gitlog")} className="text-zinc-500" />
          <PanelIcon name="github" className="h-4 w-4" />
          Git log
        </h2>
        {!collapsed.has("gitlog") && (
          <>
            {commits.length === 0 && <p className="text-zinc-600">Not a git repo.</p>}
            <ul className="flex flex-col gap-1">
              {(showAllCommits ? commits : commits.slice(0, ROW_CAP)).map((c) => (
                <li key={c.hash} className="flex gap-2">
                  <span className="w-8 shrink-0 text-right text-zinc-600">{ago(c.ts * 1000)}</span>
                  <span className="min-w-0 flex-1 truncate text-zinc-300" title={c.subject}>
                    <span className="font-mono text-zinc-500">{c.hash}</span> {c.subject}
                  </span>
                </li>
              ))}
            </ul>
            {commits.length > ROW_CAP && (
              <button
                className={EXPAND_BTN}
                onClick={() => setShowAllCommits((s) => !s)}
              >
                {showAllCommits ? "−" : `＋ ${commits.length - ROW_CAP}`}
              </button>
            )}
          </>
        )}
      </section>

      {diffPath && <DiffModal filePath={diffPath} cwd={cwd} onClose={() => setDiffPath(null)} />}

      {context && (
        // top-7 keeps the titlebar drag region reachable under the overlay
        <div className="fixed inset-x-0 top-7 bottom-0 z-30 flex items-center justify-center bg-black/60" onClick={() => setContext(null)}>
          {/* Same skin as a decision card (border-attn-800/60 +
              bg-attn-950/20), but the modal floats over a translucent
              overlay — so the tint is pre-composited against zinc-900 rather
              than layered. Keep in sync with the decision <li> above. */}
          <div
            className="max-h-[70vh] w-[36rem] max-w-[90vw] overflow-y-auto rounded-lg border border-attn-800/60 bg-[var(--surface-warm-deep)] p-4"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="mb-2 font-semibold text-attn-300">{context.question}</h3>
            {(() => {
              try {
                const pair = JSON.parse(context.context_json) as { assistant: string; user: string | null };
                return (
                  <>
                    <p className="mb-1 text-zinc-500">agent said:</p>
                    <pre className="mb-3 whitespace-pre-wrap rounded bg-black/30 light:bg-black/5 p-2 text-zinc-300">{pair.assistant}</pre>
                    <p className="mb-1 text-zinc-500">you replied:</p>
                    <pre className="whitespace-pre-wrap rounded bg-black/30 light:bg-black/5 p-2 text-zinc-300">
                      {pair.user ?? "(no reply — turn ended)"}
                    </pre>
                  </>
                );
              } catch {
                return <p className="text-zinc-500">context unavailable</p>;
              }
            })()}
            <button
              className="mt-3 rounded bg-attn-400 px-3 py-1 font-medium text-zinc-950 hover:bg-attn-300"
              onClick={() => setContext(null)}
            >
              Close
            </button>
          </div>
        </div>
      )}
      </div>
      {/* Pinned footer: never scrolls away. Hidden entirely when gitBranch is
          unresolved (not a repo, or not loaded yet). Passive by default — a
          branch pill, not a block — and discloses the commit UI only on
          click, so a dirty repo doesn't permanently eat footer space. */}
      {gitBranch !== "" && (
        <div className="flex shrink-0 flex-col gap-1.5 border-t border-info-800/40 p-2">
          <button
            className="flex items-center gap-1.5 self-start rounded px-1.5 py-0.5 font-mono text-info-400/60 hover:bg-zinc-800 hover:text-info-300 disabled:hover:bg-transparent"
            disabled={!hasStageable}
            onClick={() => setFooterOpen((o) => !o)}
            title={hasStageable ? "commit + push + PR" : "no changes"}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" className="shrink-0 text-zinc-500">
              <path
                fillRule="evenodd"
                d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"
              />
            </svg>
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${hasStageable ? "bg-attn-400" : "bg-zinc-700"}`} />
            {gitBranch}
            {hasStageable && <Chevron collapsed={!footerOpen} className="text-info-400/60" />}
          </button>
          {prUrl && (
            <p className="truncate text-info-300" title={prUrl}>
              PR opened: <span className="font-mono">{prUrl}</span>
            </p>
          )}
          {hasStageable && footerOpen && (
            <>
              <textarea
                className="h-14 w-full resize-none rounded bg-zinc-800 p-1.5 font-mono text-[10px] text-zinc-200 outline-none placeholder:text-zinc-600"
                placeholder={footerBusy === "generate" ? "generating message…" : "commit message"}
                value={commitMsg}
                onChange={(e) => setCommitMsg(e.target.value)}
              />
              {untrackedFiles.length > 0 && (
                <label
                  className="flex items-start gap-1.5 rounded border border-attn-900/50 bg-attn-950/30 p-1.5 text-attn-300"
                  title={untrackedFiles.join("\n")}
                >
                  <input
                    type="checkbox"
                    className="mt-0.5 shrink-0"
                    checked={includeUntracked}
                    onChange={(e) => setIncludeUntracked(e.target.checked)}
                  />
                  <span>
                    {untrackedFiles.length} new file{untrackedFiles.length === 1 ? "" : "s"} not staged (
                    <span className="font-mono">{untrackedFiles[0]}</span>
                    {untrackedFiles.length > 1 && ` +${untrackedFiles.length - 1} more`}) — include in this commit?
                  </span>
                </label>
              )}
              {footerError && <p className="text-danger-400">{footerError}</p>}
              <div className="flex gap-1.5">
                <button
                  className="flex-1 rounded bg-info-900/40 px-2 py-1 font-medium text-info-200 hover:bg-info-900/70 disabled:opacity-40"
                  disabled={!commitMsg.trim() || footerBusy !== null}
                  onClick={() => void commitAndPush("branch")}
                >
                  {footerBusy === "commit" && "committing…"}
                  {footerBusy === "pr" && "opening PR…"}
                  {footerBusy === null &&
                    (gitBranch === "main" ? "commit + push (new branch) + PR" : "commit + push + PR")}
                </button>
                {/* Direct-to-main is the one path with no PR step (nothing
                    to PR against), kept as a distinct, confirm-gated,
                    danger-styled action rather than folded into the button
                    above. */}
                {gitBranch === "main" && (
                  <button
                    className="rounded border border-danger-900/60 bg-zinc-950 px-2 py-1 font-medium text-danger-200 hover:bg-danger-950 disabled:opacity-40"
                    disabled={!commitMsg.trim() || footerBusy !== null}
                    onClick={() => void commitAndPush("main")}
                  >
                    {footerBusy === "commit" ? "…" : "→ main"}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}
      {/* Attribution: always rendered, unlike the footer above, which hides
          outside a git repo. ponytail: plain text — a clickable link would
          mean wiring plugin-opener for one line of chrome. */}
      <div className="shrink-0 border-t border-zinc-800/60 px-2 py-1 text-right text-[9px] text-zinc-600">
        built by Super Logic AI
      </div>
    </div>
  );
}
