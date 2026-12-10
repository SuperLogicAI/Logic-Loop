import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { homeDir } from "@tauri-apps/api/path";
import { ask, message } from "@tauri-apps/plugin-dialog";
import {
  bindSession,
  sessionLaunchDecision,
  computeProvenance,
  deriveClock,
  mergeTabIdentity,
  onAdapterWarning,
  onHookEvent,
  onStatusline,
  onUsageRecords,
  onUsageThread,
  onTailerFailed,
  onTranscriptLine,
  seedUnclaimedTabs,
  sessionBindingLocation,
  shouldFlagUnclaimed,
  shouldNotify,
  sourceContextForHook,
  isTerminalResult,
  isSubagentHook,
  isSubagentLifecycle,
  stateForHook,
} from "./lib/ingest";
import { detectBlockers, detectorTextFor, detectorTextForTranscript } from "./lib/detectors";
import { trimForStorage } from "./lib/payloadTrim";
import * as decisions from "./lib/decisions";
import { decisionReplyTab } from "./lib/decisionRouting";
import { initNotifications, notify, requestNotifications } from "./lib/notify";
import { adapterIdForHook, type AdapterId } from "./lib/onboarding";
import { IdeaBoard } from "./components/IdeaBoard";
import { ContextMeter } from "./components/ContextMeter";
import { SubagentChip } from "./components/SubagentChip";
import { SpendChip } from "./components/SpendMeter";
import type { UsageThread } from "./lib/spend";
import { claudeContext, codexContext, type ContextUsage } from "./lib/contextMeter";
import { SidebarControls } from "./components/SidebarControls";
import { SidePanel } from "./components/SidePanel";
import { setAgentsWorking } from "./components/StorageControls";
import type { CodexMeterData, CodexMeterSnapshot } from "./components/CodexUsageBlock";
import { LandingNoteModal } from "./components/LandingNoteModal";
import { FanOutModal } from "./components/FanOutModal";
import { IsolateLoopModal } from "./components/IsolateLoopModal";
import { AttentionInbox } from "./components/AttentionInbox";
import { FeatureTour, TOUR_VERSION } from "./components/FeatureTour";
import { ModelTraffic } from "./components/ModelTraffic";
import type { ClaudeStatuslineSnapshot, Decision } from "./types";
import { ptyWrite } from "./lib/pty";
import { TabBar } from "./components/TabBar";
import { AgentStatusBar } from "./components/AgentStatusBar";
import { BookmarksBar } from "./components/BookmarksBar";
import { Terminal } from "./components/Terminal";
import {
  buildAttentionItems,
  partitionAttentionItems,
  type AttentionTabSnapshot,
} from "./lib/attention";
import {
  canonicalizeCwd,
  getLastInputTs,
  gitWorktreeAdd,
  gitWorktreeRemove,
  projectKeyOf,
  ptyKill,
  ptyKillAll,
  ptySpawn,
  restartSpawnCwd,
  resumeCwdOrPick,
  resumeNeedsFolder,
} from "./lib/pty";
import { sanitizeSlug } from "./lib/worktree";
import { isEditableShortcutTarget } from "./lib/shortcuts";
import * as repo from "./lib/repo";
import {
  togglePanelHidden,
  togglePanelMode,
  type VisiblePanelMode,
} from "./lib/panelLayout";
import type {
  AppSurface,
  AttentionEvidence,
  AttentionSourceContext,
  Bookmark,
  FanOutRollup,
  LandingNoteMode,
  PanelMode,
  SpawnGroup,
  SpawnGroupMember,
  Tab,
} from "./types";
import { PALETTE } from "./types";
import { landingDepartureAction } from "./lib/landingMode";
import {
  departedTabIds,
  effectiveVisibleTerminalIds,
  selectIntoSplit,
  splitContains,
  type SplitOrientation,
  visibleTerminalIds,
  type SplitPaneIds,
} from "./lib/splitView";
import { HomeDashboard } from "./components/HomeDashboard";
import { ProjectOverview } from "./components/ProjectOverview";
import { CopyUpdateModal, type CopyUpdateData } from "./components/CopyUpdateModal";
import { DashboardErrorBoundary } from "./components/DashboardErrorBoundary";
import { ThemeToggle } from "./components/ThemeToggle";
import {
  isLockInActive,
  shouldExpireTimedLockIn,
  TIMED_LOCK_IN_MS,
  visibleDockBadgeCount,
  type LockInMode,
} from "./lib/lockIn";

export default function App() {
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [splitPaneIds, setSplitPaneIds] = useState<SplitPaneIds | null>(null);
  const [splitOrientation, setSplitOrientation] = useState<SplitOrientation>("horizontal");
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const splitPaneIdsRef = useRef(splitPaneIds);
  splitPaneIdsRef.current = splitPaneIds;
  // Plan 048: which app-level screen is showing. Only "workspace" shows a
  // live terminal pane — see effectiveVisibleTerminalIds below. Changing
  // surface never touches activeId/splitPaneIds, so returning to "workspace"
  // restores the same pane(s) with no PTY remount (architecture invariant).
  const [surface, setSurface] = useState<AppSurface>({ kind: "workspace" });
  const surfaceRef = useRef(surface);
  surfaceRef.current = surface;
  const openHome = useCallback(() => setSurface({ kind: "home" }), []);
  const returnToWorkspace = useCallback(() => setSurface({ kind: "workspace" }), []);
  const [homeStartSurface, setHomeStartSurface] = useState<"home" | "workspace" | null>(null);
  const changeHomeStartSurface = useCallback(async (next: "home" | "workspace") => {
    await repo.setHomeStartSurface(next);
    setHomeStartSurface(next);
  }, []);
  const [inboxBadgeEnabled, setInboxBadgeEnabled] = useState(true);
  const toggleInboxBadge = useCallback(() => {
    setInboxBadgeEnabled((prev) => {
      const next = !prev;
      void repo.setInboxBadgeEnabled(next).catch(() => undefined);
      return next;
    });
  }, []);
  const [copyUpdateData, setCopyUpdateData] = useState<CopyUpdateData | null>(null);
  const visibleTabIds = new Set(effectiveVisibleTerminalIds(surface, activeId, splitPaneIds));
  const visibleTabIdsRef = useRef(visibleTabIds);
  visibleTabIdsRef.current = visibleTabIds;
  const focusTab = useCallback((tabId: string) => {
    setSplitPaneIds((pair) => selectIntoSplit(pair, activeIdRef.current, tabId));
    setActiveId(tabId);
    // Every caller of focusTab is a human picking a specific tab to look at
    // (tab-bar click, ⌃Tab, Answer Now routing, Attention's "Open tab", a
    // fan-out member click) — always a return to the workspace, so this is
    // the one place that needs to know about it (invariant 4's reuse rule).
    setSurface({ kind: "workspace" });
  }, []);
  const didInit = useRef(false);
  // One browser process is one Attention observation run. Later inbox queries
  // use it to avoid reviving a historical working state after relaunch.
  const attentionRunIdRef = useRef(crypto.randomUUID());
  const [home, setHome] = useState("");
  const [panelMode, setPanelMode] = useState<PanelMode>("expanded");
  const panelModeRef = useRef<PanelMode>(panelMode);
  panelModeRef.current = panelMode;
  const [lastVisiblePanelMode, setLastVisiblePanelMode] = useState<VisiblePanelMode>("expanded");
  const lastVisiblePanelModeRef = useRef<VisiblePanelMode>(lastVisiblePanelMode);
  lastVisiblePanelModeRef.current = lastVisiblePanelMode;
  const panelLayoutTouchedRef = useRef(false);
  const [panelRefresh, setPanelRefresh] = useState(0);
  const [landingNoteMode, setLandingNoteMode] = useState<LandingNoteMode>("auto");
  const landingNoteModeRef = useRef<LandingNoteMode>(landingNoteMode);
  landingNoteModeRef.current = landingNoteMode;
  const landingNoteModeTouchedRef = useRef(false);
  const landingNoteModeReadyRef = useRef(false);
  const [lockInMode, setLockInMode] = useState<LockInMode>("off");
  const lockIn = isLockInActive(lockInMode);
  const lockInModeRef = useRef<LockInMode>(lockInMode);
  lockInModeRef.current = lockInMode;
  const lockInRef = useRef(lockIn);
  lockInRef.current = lockIn;
  const lockInTimerRef = useRef<number | null>(null);
  const lockInGenerationRef = useRef(0);
  const [attentionEvidence, setAttentionEvidence] = useState<AttentionEvidence[]>([]);
  const [attentionLoading, setAttentionLoading] = useState(true);
  const [attentionStale, setAttentionStale] = useState(false);
  const [attentionRefresh, setAttentionRefresh] = useState(0);
  const [attentionOpen, setAttentionOpen] = useState(false);
  const [trafficOpen, setTrafficOpen] = useState(false);
  const [tourOpen, setTourOpen] = useState(false);
  const attentionRefreshPendingRef = useRef(false);
  const scheduleAttentionRefresh = useCallback(() => {
    if (attentionRefreshPendingRef.current) return;
    attentionRefreshPendingRef.current = true;
    queueMicrotask(() => {
      attentionRefreshPendingRef.current = false;
      setAttentionRefresh((value) => value + 1);
    });
  }, []);
  const [blockerCountsByCwd, setBlockerCountsByCwd] = useState<Record<string, number>>({});
  const [unseenStops, setUnseenStops] = useState<Set<string>>(new Set());
  const unseenStopsRef = useRef(unseenStops);
  unseenStopsRef.current = unseenStops;
  // Clock on state (Phase 14b): a `now` tick drives the stalled/age display —
  // agentState never changes on its own, so nothing else would re-render
  // TabBar/SidePanel as a quiet tab's age grows.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setAgentsWorking(tabs.some((t) => t.status === "live" && t.agentState === "working"));
  }, [tabs]);
  // Stalled-edge nudge dedupe: fires once per turn (epoch), cleared on the
  // next UserPromptSubmit for that tab — not on the ring clearing, so a tool
  // call that un-stalls and re-stalls within the same turn doesn't re-notify.
  const nudgedStallRef = useRef(new Set<string>());
  // Sessions whose transcript file could not be opened — they emit hooks but no
  // transcript, so decisions never extract for them. Silent until surfaced.
  const [blindSessions, setBlindSessions] = useState<Record<string, string>>({});
  // Adapter setup warnings (e.g. foreign PostToolUse hook collision in older agy).
  const [adapterWarnings, setAdapterWarnings] = useState<Array<{ agent: string; reason: string }>>([]);
  // "extraction_failed" is transient (wrong URL, backend down, bad model) —
  // clear it as soon as a later extraction call for that backend actually
  // reaches it again, rather than leaving a stale banner up after the user
  // fixes their Sidebar LM settings. Other warning reasons (schema drift,
  // foreign hook) are structural and don't self-heal, so they're untouched.
  const clearExtractionFailedWarning = useCallback((agent: string) => {
    setAdapterWarnings((prev) => prev.filter((w) => !(w.agent === agent && w.reason === "extraction_failed")));
  }, []);
  const dismissAdapterWarning = useCallback((agent: string, reason: string) => {
    setAdapterWarnings((prev) => prev.filter((w) => !(w.agent === agent && w.reason === reason)));
  }, []);
  // Retry on the schema-drift banner: re-arm detection and hide the warning
  // optimistically. If the drift is real it just re-fires after another
  // SCHEMA_DRIFT_THRESHOLD unrecognized lines — this can't patch unknown CLI
  // output, only clear a possibly-stale/false trip so the user isn't stuck
  // staring at a warning from before the running build picked up a fix.
  const retrySchemaDriftWarning = useCallback((agent: string) => {
    decisions.resetSchemaDrift();
    setAdapterWarnings((prev) => prev.filter((w) => !(w.agent === agent && w.reason === "transcript_schema_unrecognized")));
  }, []);
  // Plan 023: latest mirrored Claude statusLine snapshot per session_id. Live
  // gauge state, never persisted to SQLite — overwritten on every rerun.
  const [claudeStatusline, setClaudeStatusline] = useState<Record<string, ClaudeStatuslineSnapshot>>({});
  // Plan 054: latest Codex token_count per session. Transient, never persisted.
  const [codexContextBySession, setCodexContextBySession] = useState<Record<string, ContextUsage>>({});
  const [codexMeterBySession, setCodexMeterBySession] = useState<Record<string, CodexMeterSnapshot>>({});
  const codexMeterInFlightRef = useRef(false);
  const codexPollRef = useRef<(() => void) | null>(null);
  const [observedAdapters, setObservedAdapters] = useState<Set<AdapterId>>(new Set());
  const [notificationsEnabled, setNotificationsEnabled] = useState(false);
  // True profile-first-run only (plan033): startup found no ghost tabs AND
  // this profile has never launched a session before. Forces Setup open
  // instead of the old unconditional home-tab spawn, and its own launch
  // section becomes the thing that opens the first tab.
  const [forceSetupOpen, setForceSetupOpen] = useState(false);

  const applyPanelLayout = useCallback(
    (next: { mode: PanelMode; lastVisible: VisiblePanelMode }) => {
      panelLayoutTouchedRef.current = true;
      panelModeRef.current = next.mode;
      lastVisiblePanelModeRef.current = next.lastVisible;
      setPanelMode(next.mode);
      setLastVisiblePanelMode(next.lastVisible);
      void Promise.all([
        repo.setPanelMode(next.mode),
        repo.setPanelLastVisibleMode(next.lastVisible),
      ]).catch(() => undefined);
    },
    []
  );

  const togglePanel = useCallback(() => {
    applyPanelLayout(togglePanelMode(panelModeRef.current, lastVisiblePanelModeRef.current));
  }, [applyPanelLayout]);

  const toggleHiddenPanel = useCallback(() => {
    applyPanelLayout(togglePanelHidden(panelModeRef.current, lastVisiblePanelModeRef.current));
  }, [applyPanelLayout]);

  const showPanelMode = useCallback(
    (mode: VisiblePanelMode) => applyPanelLayout({ mode, lastVisible: mode }),
    [applyPanelLayout]
  );

  const changeLandingNoteMode = useCallback(async (next: LandingNoteMode) => {
    const previous = landingNoteModeRef.current;
    if (next === previous) return;
    landingNoteModeTouchedRef.current = true;
    landingNoteModeReadyRef.current = true;
    landingNoteModeRef.current = next;
    setLandingNoteMode(next);
    try {
      await repo.setLandingNoteMode(next);
    } catch (error) {
      landingNoteModeRef.current = previous;
      setLandingNoteMode(previous);
      throw error;
    }
  }, []);

  const clearLockInTimer = useCallback(() => {
    if (lockInTimerRef.current === null) return;
    window.clearTimeout(lockInTimerRef.current);
    lockInTimerRef.current = null;
  }, []);

  const unlockLockIn = useCallback(() => {
    lockInGenerationRef.current += 1;
    clearLockInTimer();
    lockInModeRef.current = "off";
    lockInRef.current = false;
    setLockInMode("off");
  }, [clearLockInTimer]);

  const activateLockIn = useCallback(
    (mode: Exclude<LockInMode, "off">) => {
      lockInGenerationRef.current += 1;
      const generation = lockInGenerationRef.current;
      clearLockInTimer();
      lockInModeRef.current = mode;
      lockInRef.current = true;
      setLockInMode(mode);

      if (mode === "timed") {
        lockInTimerRef.current = window.setTimeout(() => {
          if (!shouldExpireTimedLockIn(lockInModeRef.current, lockInGenerationRef.current, generation)) return;
          lockInTimerRef.current = null;
          lockInModeRef.current = "off";
          lockInRef.current = false;
          setLockInMode("off");
        }, TIMED_LOCK_IN_MS);
      }
    },
    [clearLockInTimer]
  );

  useEffect(
    () => () => {
      lockInGenerationRef.current += 1;
      clearLockInTimer();
    },
    [clearLockInTimer]
  );

  // Nudges (Phase 6): muted project keys, cached so the hot ingestion path
  // never blocks on a DB read before deciding whether to notify.
  const mutedProjectsRef = useRef(new Set<string>());
  const refreshMutedProjects = useCallback(() => {
    void repo
      .mutedProjects()
      .then((s) => (mutedProjectsRef.current = s))
      .catch(() => undefined);
  }, []);

  // Landing-note ritual: agent activity per tab, and when we last prompted it.
  const tabActivityRef = useRef(new Map<string, number>()); // tab id -> last agent-activity ts
  const tabPromptRef = useRef(new Map<string, number>()); // tab id -> last landing-prompt ts
  const [landingPrompt, setLandingPrompt] = useState<{
    cwd: string;
    sessionId: string | null;
  } | null>(null);
  const landingPromptRef = useRef(landingPrompt);
  landingPromptRef.current = landingPrompt;
  // Fan-out spawns N children through the ordinary openTab path, which sets
  // activeId each time — the tab-switch effect below reads that as N rapid
  // human switches and offers a landing prompt for whatever was active before
  // the fan-out started (usually the parent, which had real activity). Not a
  // real "leaving this tab" moment; suppressed only for the duration of the
  // spawn loop, not for a genuine switch away from a fan-out child afterward.
  const suppressLandingRef = useRef(false);
  const prevActiveRef = useRef<string | null>(null);

  const expand = useCallback(
    (p: string) =>
      (p === "~" ? home : p.startsWith("~/") ? home + p.slice(1) : p).replace(/\/$/, ""),
    [home]
  );

  useEffect(() => {
    let cancelled = false;
    setAttentionLoading(true);
    void repo
      .listAttentionEvidence(attentionRunIdRef.current)
      .then((rows) => {
        if (cancelled) return;
        setAttentionEvidence(rows);
        setAttentionStale(false);
        setAttentionLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setAttentionStale(true);
        setAttentionLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [attentionRefresh]);

  const attentionItems = useMemo(() => {
    const attentionTabs: AttentionTabSnapshot[] = tabs.map((tab) => ({
      id: tab.id,
      cwd: expand(tab.cwd),
      sessionId: tab.sessionId,
      agent: tab.agent,
      status: tab.status,
    }));
    return buildAttentionItems(attentionEvidence, attentionTabs, attentionRunIdRef.current, now);
  }, [attentionEvidence, expand, now, tabs]);
  const attentionViews = useMemo(() => partitionAttentionItems(attentionItems), [attentionItems]);
  const setAttentionArchived = useCallback(
    async (targetIds: string[], archived: boolean) => {
      try {
        await repo.setAttentionArchived(targetIds, archived);
        scheduleAttentionRefresh();
      } catch (error) {
        setAttentionStale(true);
        throw error;
      }
    },
    [scheduleAttentionRefresh]
  );

  // Prompt a landing note when leaving a tab that had agent activity since the
  // last prompt. Debounced to one prompt per tab per 10 min (tab-flipping while
  // testing must not spam the ritual). Never stacks over an open modal.
  const maybePromptLanding = useCallback(
    (tab: Tab) => {
      // Do not surprise a stored-Manual user during the tiny startup window
      // before the preference read completes.
      if (!landingNoteModeReadyRef.current) return;
      const activity = tabActivityRef.current.get(tab.id);
      const lastPrompt = tabPromptRef.current.get(tab.id) ?? 0;
      const action = landingDepartureAction({
        mode: landingNoteModeRef.current,
        activity,
        lastPrompt,
        now: Date.now(),
        modalOpen: landingPromptRef.current !== null,
      });
      if (action === "consume") {
        tabActivityRef.current.delete(tab.id);
        return;
      }
      if (action !== "prompt") return;
      tabPromptRef.current.set(tab.id, Date.now());
      tabActivityRef.current.delete(tab.id);
      setLandingPrompt({
        cwd: expand(tab.cwd),
        sessionId: tab.sessionId ?? null,
      });
    },
    [expand]
  );

  const [openDecisionOwners, setOpenDecisionOwners] = useState<repo.DecisionOwner[]>([]);

  const refreshBlockerCounts = useCallback(() => {
    void repo.blockerCounts().then(setBlockerCountsByCwd).catch(() => undefined);
    scheduleAttentionRefresh();
  }, [scheduleAttentionRefresh]);

  const refreshDecisionCounts = useCallback(() => {
    void repo.openDecisionOwners().then(setOpenDecisionOwners).catch(() => undefined);
    setPanelRefresh((n) => n + 1);
    scheduleAttentionRefresh();
  }, [scheduleAttentionRefresh]);

  useEffect(() => {
    void homeDir().then((h) => setHome(h.replace(/\/$/, "")));
    refreshBlockerCounts();
    refreshDecisionCounts();
    void initNotifications().then(setNotificationsEnabled);
    refreshMutedProjects();
  }, [refreshBlockerCounts, refreshDecisionCounts, refreshMutedProjects]);

  const openTab = useCallback(async (opts?: { name?: string; cwd?: string; color?: string; cmd?: string; strictCwd?: boolean }) => {
    const spawnCwd = await canonicalizeCwd(opts?.cwd ?? "~").catch(() => opts?.cwd ?? "~");
    // tab.cwd is the project key every panel queries by, so it is the repo
    // root, not the spawn dir — otherwise a tab opened in src-tauri files
    // against a different project than one opened at the repo root.
    const cwd = await projectKeyOf(spawnCwd).catch(() => spawnCwd);
    // The tether must exist before the PTY does: hooks inherit it from the env.
    // Must be globally unique for the app's lifetime, not just this process —
    // session_bindings.tab_tether persists across relaunches, and a
    // per-process counter reset to 0 on every launch collided with itself:
    // "tab-6" alone had 12 different sessions bound to it over two days,
    // silently burying all but the most-recently-updated one in re-entry.
    const id = crypto.randomUUID();
    const ptyId = await ptySpawn(spawnCwd, 80, 24, id, undefined, opts?.cmd, undefined, opts?.strictCwd);
    const tab: Tab = {
      id,
      ptyId,
      title: opts?.name ?? "Terminal",
      cwd,
      color: opts?.color ?? PALETTE[7],
      status: "live",
    };
    setTabs((t) => [...t, tab]);
    focusTab(tab.id);
    // Marks this profile as past first-run — startup's ghost-restore effect
    // reads this to decide whether a no-project launch may fall back to a
    // home tab. Every spawn path funnels through here (invariant #4), so
    // marking it here alone covers Start, bookmarks, new-tab, fan-out, etc.
    void repo.setHasLaunchedSession().catch(() => undefined);
    return tab.id;
  }, [focusTab]);

  // Fallback for a first run that dismisses Setup without ever using its
  // launch section (Skip, or the ×): the old unconditional startup home tab
  // is deferred to here so it happens after Setup closes, never behind it,
  // and only if nothing was actually launched in the meantime.
  const openHomeTabIfNoneOpen = useCallback(() => {
    if (tabsRef.current.length === 0) void openTab();
  }, [openTab]);

  // Fires every time Setup closes, not just on first run — a no-op for a
  // profile that's already seen the current TOUR_VERSION (Phase 47).
  const handleSetupClose = useCallback(() => {
    if (homeStartSurface !== "home") openHomeTabIfNoneOpen();
    void repo
      .getTourVersion()
      .then((version) => {
        if (version < TOUR_VERSION) {
          showPanelMode("expanded");
          setTourOpen(true);
        }
      })
      .catch(() => undefined);
  }, [openHomeTabIfNoneOpen, showPanelMode, homeStartSurface]);

  const openTour = useCallback(() => {
    showPanelMode("expanded");
    setTourOpen(true);
  }, [showPanelMode]);

  const closeTour = useCallback(() => {
    setTourOpen(false);
    void repo.setTourVersion(TOUR_VERSION).catch(() => undefined);
  }, []);

  const toggleSplit = useCallback((orientation: SplitOrientation) => {
    if (splitPaneIdsRef.current) {
      if (splitOrientation === orientation) setSplitPaneIds(null);
      else setSplitOrientation(orientation);
      return;
    }
    setSplitOrientation(orientation);
    const source = tabsRef.current.find((tab) => tab.id === activeIdRef.current);
    if (!source) return;
    const sourceId = source.id;
    suppressLandingRef.current = true;
    void openTab({ cwd: expand(source.cwd) })
      .then((newId) => setSplitPaneIds([sourceId, newId]))
      .catch(() => {
        suppressLandingRef.current = false;
      });
  }, [expand, openTab, splitOrientation]);

  /** Fan out (Phase 7): spawn N child tabs under a new group, each via the
   * ordinary `openTab` path (invariant #4 — no second spawn code path, no
   * carve-out tether class). One bad item (unspawnable cwd/cmd) must not
   * block its siblings or leave the group half-formed silently — caught and
   * skipped per invariant #2. */
  const fanOut = useCallback(
    async (
      parentTabId: string,
      items: { name?: string; cwd: string; cmd?: string }[],
      label?: string
    ) => {
      const groupId = crypto.randomUUID();
      await repo.createSpawnGroup(groupId, parentTabId, label ?? null);
      suppressLandingRef.current = true;
      let anyOpened = false;
      for (const item of items) {
        try {
          const childId = await openTab({
            // No name field in the Fan-out modal's row form/paste JSON — every
            // child defaulted to the generic "Terminal" title, making rollup
            // rows indistinguishable. Same fallback ghost-tab titles already
            // use: last path segment of the cwd.
            name: item.name ?? item.cwd.split("/").filter(Boolean).pop() ?? item.cwd,
            cwd: item.cwd,
            color: PALETTE[7],
            cmd: item.cmd,
          });
          anyOpened = true;
          await repo.addSpawnMember(groupId, childId, item.cmd ?? null);
        } catch {
          // fail open — this child never got a tab; siblings still spawn.
        }
      }
      // If at least one child opened, activeId changed at least once — the
      // switch effect will consume the flag itself. If none did, no switch
      // ever happened to consume it, so clear it here or it leaks forever.
      if (!anyOpened) suppressLandingRef.current = false;
    },
    [openTab]
  );
  /** Isolate loop (Phase 9): spawn a tab bound to a fresh `git worktree`
   * instead of the current checkout — same "reuse openTab, no second spawn
   * path" shape as fan-out (invariant #4). Throws on any git failure so the
   * modal can show it inline and stay open; no tab is created on failure. */
  const isolateLoop = useCallback(
    async (fromTabId: string, opts: { branch: string; isNew: boolean }) => {
      const tab = tabsRef.current.find((t) => t.id === fromTabId);
      if (!tab) return;
      const repoCwd = expand(tab.cwd);
      const projectSlug = repoCwd.split("/").filter(Boolean).pop() ?? "project";
      const dirSlug = sanitizeSlug(opts.branch);
      if (!dirSlug) throw new Error("branch name sanitizes to an empty directory slug");
      const branch = opts.isNew ? `loop/${dirSlug}` : opts.branch;
      const worktreePath = `${home}/.context-terminal/worktrees/${projectSlug}/${dirSlug}`;
      await gitWorktreeAdd(repoCwd, worktreePath, branch, opts.isNew);
      suppressLandingRef.current = true;
      try {
        const childId = await openTab({ name: dirSlug, cwd: worktreePath });
        await repo.createWorktreeTab(childId, repoCwd, worktreePath, branch);
      } catch (e) {
        // openTab never switched activeId (or the switch effect hasn't run
        // yet) — nothing will consume the flag, so clear it ourselves.
        suppressLandingRef.current = false;
        throw e;
      }
    },
    [openTab, expand, home]
  );
  const [isolateLoopModalOpen, setIsolateLoopModalOpen] = useState(false);
  const [fanOutModalOpen, setFanOutModalOpen] = useState(false);
  const [fanOutRefresh, setFanOutRefresh] = useState(0);
  const [subagentRefresh, setSubagentRefresh] = useState(0); // Plan 059: badge re-read
  const [spendRefresh, setSpendRefresh] = useState(0); // Plan 059: usage rows re-read
  const [usageThreadMap, setUsageThreadMap] = useState<Record<string, UsageThread>>({});
  const usageThreads = useMemo(() => Object.values(usageThreadMap), [usageThreadMap]);
  const dismissSpawnMember = useCallback(async (groupId: string, childTabId: string) => {
    await repo.removeSpawnMember(groupId, childTabId).catch(() => undefined);
    setFanOutRefresh((n) => n + 1);
  }, []);

  // Tab-strip glow (all tabs, not just the active one) — same membership
  // data the rollup already tracks, just not scoped to `activeId`.
  const [fanOutChildIds, setFanOutChildIds] = useState<Set<string>>(new Set());
  const [fanOutParentIds, setFanOutParentIds] = useState<Set<string>>(new Set());
  const [worktreeTabIds, setWorktreeTabIds] = useState<Set<string>>(new Set());
  useEffect(() => {
    void repo
      .allFanOutChildTabIds()
      .then((ids) => setFanOutChildIds(new Set(ids)))
      .catch(() => undefined);
    void repo
      .allFanOutParentTabIds()
      .then((ids) => setFanOutParentIds(new Set(ids)))
      .catch(() => undefined);
    void repo
      .allWorktreeTabIds()
      .then((ids) => setWorktreeTabIds(new Set(ids)))
      .catch(() => undefined);
  }, [tabs.length, fanOutRefresh]);

  // Fan-out rollup (Phase 7): DB-backed group/membership for the active tab,
  // refreshed on tab switch — same pattern as SidePanel's own cwd-keyed
  // reload, not a continuous live subscription. "landed" is the only piece
  // that needs a DB round-trip (invariant #3: dumb SQL view); PTY liveness
  // and the unclaimed flag are read straight from live state below, so they
  // never go stale between switches.
  const [fanOutGroups, setFanOutGroups] = useState<
    { group: SpawnGroup; members: (SpawnGroupMember & { landed: boolean })[] }[]
  >([]);

  useEffect(() => {
    if (!activeId) {
      setFanOutGroups([]);
      return;
    }
    let cancelled = false;
    void repo
      .groupsForTab(activeId)
      .then(async (groups) => {
        const withMembers = await Promise.all(
          groups.map(async (group) => {
            const members = await repo.groupMembers(group.id);
            const withLanded = await Promise.all(
              members.map(async (m) => {
                const tab = tabsRef.current.find((t) => t.id === m.child_tab_id);
                const landed = tab?.sessionId
                  ? await repo.hasLandedResult(tab.sessionId).catch(() => false)
                  : false;
                return { ...m, landed };
              })
            );
            return { group, members: withLanded };
          })
        );
        if (!cancelled) setFanOutGroups(withMembers);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [activeId, fanOutRefresh]);

  const fanOutRollups: FanOutRollup[] = useMemo(() => {
    return fanOutGroups.map(({ group, members }) => {
    const parentTab = tabs.find((t) => t.id === group.parent_tab_id);
    return {
      groupId: group.id,
      label: group.label,
      isParent: group.parent_tab_id === activeId,
      parentTabId: group.parent_tab_id,
      parentTitle: parentTab?.title ?? group.parent_tab_id,
      members: members.map((m) => {
        const tab = tabs.find((t) => t.id === m.child_tab_id);
        // "done" needs its own signal, not `m.landed` alone: `result_landed`
        // only gets written when the Stop fires on a tab you're NOT watching
        // (Phase 6's unclaimed-result flag) — a child finished while its tab
        // was active never gets one. Live agentState covers that case (it's
        // set on every state-bearing hook regardless of focus); `m.landed`
        // stays as a fallback for a just-re-entered tab whose first hook
        // since resume hasn't landed yet.
        const done = !!tab && (tab.agentState === "idle" || m.landed);
        const status: FanOutRollup["members"][number]["status"] = !tab
          ? "gone"
          : tab.status === "dead"
            ? "dead"
            : unseenStops.has(tab.id)
              ? "flag"
              : done
                ? "done"
                : "running";
        return { childTabId: m.child_tab_id, title: tab?.title ?? m.child_tab_id, cmd: m.cmd, status };
      }),
    };
    });
  }, [fanOutGroups, tabs, unseenStops, activeId]);

  // Unclaimed results (Phase 6): a tab is claimed by becoming both the active
  // tab and the window having focus. Persisted so the Accomplished panel can
  // headline it and it survives a restart (unlike `unseenStops`, the in-memory
  // read model for the dock badge / TabBar glow).
  const claimTab = useCallback((tabId: string) => {
    if (!unseenStopsRef.current.has(tabId)) return; // nothing to claim — no event to persist
    const tab = tabsRef.current.find((t) => t.id === tabId);
    if (tab?.sessionId) {
      void repo
        .addEvent(
          tab.sessionId,
          "result_claimed",
          JSON.stringify({
            v: 1,
            project_key: expand(tab.cwd),
            tab_id: tab.id,
            adapter_id: tab.agent,
          })
        )
        .then(() => {
          setPanelRefresh((n) => n + 1);
          scheduleAttentionRefresh();
        })
        .catch(() => undefined);
    }
    setUnseenStops((s) => {
      if (!s.has(tabId)) return s;
      const next = new Set(s);
      next.delete(tabId);
      return next;
    });
  }, [expand, scheduleAttentionRefresh]);

  // Since-you-left anchor (Phase 14a): written whenever the human stops
  // looking at a tab that has a bound session — tab switch, window blur, tab
  // close. Never for a tab with no sessionId; nothing to delta against.
  // Plan 057 reuses the same writer for human time's tab_entered/tab_active.
  const markTabEvent = useCallback(
    (tab: Tab, type: "tab_left" | "tab_entered" | "tab_active") => {
      if (!tab.sessionId) return;
      void repo
        .addEvent(
          tab.sessionId,
          type,
          JSON.stringify({
            v: 1,
            cwd: expand(tab.cwd),
            project_key: expand(tab.cwd),
            tab_id: tab.id,
            adapter_id: tab.agent,
          })
        )
        .catch(() => undefined);
    },
    [expand]
  );
  const markTabLeft = useCallback((tab: Tab) => markTabEvent(tab, "tab_left"), [markTabEvent]);

  const finishCloseTab = useCallback((tabId: string) => {
    // Side effects outside the updater — StrictMode double-invokes updaters.
    const tab = tabsRef.current.find((t) => t.id === tabId);
    if (tab && tab.status === "live") void ptyKill(tab.ptyId);
    // An explicitly closed tab must not ghost back next launch — a tab that
    // died with the app (quit, crash) should.
    void repo.deactivateSessionBinding(tabId).catch(() => undefined);
    if (tab) markTabLeft(tab);
    // PTY dies now; the landing modal collects the note after the fact,
    // reading the (already-persisted) transcript for its draft.
    if (tab) maybePromptLanding(tab);
    // Closing counts as claiming — otherwise an unclaimed result on a tab
    // that's never switched to just stays flagged in the DB forever, since
    // nothing else ever calls claimTab for a tab that no longer exists.
    claimTab(tabId);
    tabActivityRef.current.delete(tabId);
    tabPromptRef.current.delete(tabId);
    const pair = splitPaneIdsRef.current;
    const survivingPaneId = pair?.[0] === tabId ? pair[1] : pair?.[1] === tabId ? pair[0] : null;
    if (survivingPaneId) setSplitPaneIds(null);
    setTabs((prev) => {
      const next = prev.filter((t) => t.id !== tabId);
      setActiveId((a) => {
        if (a !== tabId) return a;
        if (survivingPaneId && next.some((tab) => tab.id === survivingPaneId)) return survivingPaneId;
        const idx = prev.findIndex((t) => t.id === tabId);
        return next[Math.min(idx, next.length - 1)]?.id ?? null;
      });
      return next;
    });
  }, [maybePromptLanding, claimTab, markTabLeft]);

  /** Worktree-bound tabs (Phase 9) get a cleanup prompt before the ordinary
   * close path runs — native `ask()`, same dialog the quit guard already
   * uses. Either answer still closes the tab; only whether the worktree
   * directory is removed differs. A dirty tree needs an explicit second
   * confirm before force-removing (never silently). A worktree already gone
   * from disk (removed outside the app) fails open: treated as already
   * clean, the DB row is still dropped. */
  const closeTab = useCallback(
    (tabId: string) => {
      void repo
        .worktreeForTab(tabId)
        .then(async (wt) => {
          if (wt) {
            const remove = await ask(
              `Remove worktree at ${wt.worktree_path}? Branch ${wt.branch} is kept either way.`,
              { title: "Close worktree tab", kind: "info", okLabel: "Remove worktree", cancelLabel: "Keep" }
            );
            if (remove) {
              try {
                await gitWorktreeRemove(wt.repo_cwd, wt.worktree_path, false);
              } catch (e) {
                if (/dirty|modified or untracked|use --force/i.test(String(e))) {
                  const force = await ask(
                    `Worktree at ${wt.worktree_path} has uncommitted changes. Force remove? This discards them.`,
                    { title: "Uncommitted changes", kind: "warning", okLabel: "Force remove", cancelLabel: "Keep" }
                  );
                  if (force) await gitWorktreeRemove(wt.repo_cwd, wt.worktree_path, true).catch(() => undefined);
                }
                // else: benign failure (path already gone, etc.) — fail open
              }
            }
            await repo.deleteWorktreeTab(tabId).catch(() => undefined);
          }
          finishCloseTab(tabId);
        })
        .catch(() => finishCloseTab(tabId));
    },
    [finishCloseTab]
  );

  const markDead = useCallback((tabId: string) => {
    setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, status: "dead" as const } : t)));
  }, []);

  const restartingTabsRef = useRef(new Set<string>());
  const restartTab = useCallback(async (tabId: string, resumeSessionId?: string) => {
    const tab = tabsRef.current.find((t) => t.id === tabId);
    if (tab?.status !== "dead" || restartingTabsRef.current.has(tabId)) return;
    restartingTabsRef.current.add(tabId);
    try {
      const needsFolder = !!resumeSessionId && resumeNeedsFolder(tab.agent);
      const savedCwd = restartSpawnCwd(tab, resumeSessionId);
      const cwd = needsFolder ? await resumeCwdOrPick(savedCwd) : savedCwd;
      if (needsFolder && cwd === null) return;
      if (!tabsRef.current.some((t) => t.id === tabId)) return;
      // Keep the same tether so the resumed session's hooks find this tab.
      const ptyId = await ptySpawn(cwd, 80, 24, tab.id, resumeSessionId, undefined, tab.agent, needsFolder);
      if (!tabsRef.current.some((t) => t.id === tabId)) {
        await ptyKill(ptyId);
        return;
      }
      setTabs((prev) => prev.map((t) => t.id === tabId
        ? { ...t, ptyId, status: "live" as const, resumeCwd: needsFolder && cwd ? cwd : t.resumeCwd }
        : t
      ));
    } catch (error) {
      await message(String(error), { title: "Could not restart the terminal", kind: "error" });
    } finally {
      restartingTabsRef.current.delete(tabId);
    }
  }, []);

  const refreshBookmarks = useCallback(async () => {
    setBookmarks(await repo.listBookmarks());
  }, []);

  useEffect(() => {
    if (didInit.current) return; // StrictMode double-mount guard
    didInit.current = true;
    void refreshBookmarks();
    void Promise.all([repo.getPanelMode(), repo.getPanelLastVisibleMode()])
      .then(([mode, lastVisible]) => {
        if (panelLayoutTouchedRef.current) return;
        panelModeRef.current = mode;
        lastVisiblePanelModeRef.current = lastVisible;
        setPanelMode(mode);
        setLastVisiblePanelMode(lastVisible);
      })
      .catch(() => undefined);
    void repo
      .getLandingNoteMode()
      .then((mode) => {
        if (!landingNoteModeTouchedRef.current) {
          landingNoteModeRef.current = mode;
          setLandingNoteMode(mode);
        }
        landingNoteModeReadyRef.current = true;
      })
      .catch(() => {
        landingNoteModeReadyRef.current = true;
      });
    void repo.getInboxBadgeEnabled().then(setInboxBadgeEnabled).catch(() => undefined);
    // reap PTYs orphaned by a webview crash/reload, then start fresh
    void ptyKillAll().then(async () => {
      const startSurface = await repo.getHomeStartSurface().catch(() => "workspace" as const);
      setHomeStartSurface(startSurface);
      setSurface({ kind: startSurface });
      // Ghost tabs: sessions still active when the app last quit. Never
      // spawned (ptyId: -1) — the dead-tab overlay offers "Re-enter", which
      // is what actually opens the PTY, via the same resume path a mid-run
      // process death uses.
      const candidates = await repo.reentryCandidates().catch(() => []);
      if (candidates.length === 0) {
        // Returning users (this profile has launched before) keep the old
        // behavior: always land on a home tab. A true first run does not —
        // spawning one here would sit silently behind Setup, so instead
        // Setup's own launch section becomes the only way the first tab
        // gets created (see AgentStatusBar's onSetupClose fallback).
        const launchedBefore = await repo.hasLaunchedSession().catch(() => true);
        if (launchedBefore) {
          if (startSurface === "workspace") void openTab();
        } else setForceSetupOpen(true);
        return;
      }
      const ghosts: Tab[] = candidates.map((c) => ({
        id: c.tab_tether,
        ptyId: -1,
        title: c.tab_title ?? c.project_key.split("/").filter(Boolean).pop() ?? c.project_key,
        cwd: c.project_key,
        color: c.tab_color ?? PALETTE[7],
        status: "dead",
        sessionId: c.session_id,
        agent: c.agent,
        resumeCwd: c.cwd || undefined,
      }));
      // Seed the unclaimed flags before activating a tab: claimTab reads the
      // in-memory set, so a result that outlived the last quit is unclaimable
      // unless it is flagged before the activeId effect runs its claim. All
      // three setState calls batch into one commit, so the effect sees them.
      const unclaimed = await repo.unclaimedSessions().catch(() => new Set<string>());
      setUnseenStops(seedUnclaimedTabs(ghosts, unclaimed));
      setTabs(ghosts);
      setActiveId(ghosts[0].id);
    });
  }, [openTab, refreshBookmarks]);


  // Ingestion: bind hook events to tabs by cwd, persist to events table,
  // drive the per-tab agent state machine.
  const bindingsRef = useRef(new Map<string, string>()); // session_id -> tab id
  const sessionCwdRef = useRef(new Map<string, string>()); // session_id -> project cwd
  const sessionContextRef = useRef(new Map<string, AttentionSourceContext>()); // frozen source identity per session

  useEffect(() => {
    const bindings = bindingsRef.current;
    const sessionCwd = sessionCwdRef.current;
    const sessionContexts = sessionContextRef.current;

    // Detection lives here — the ingestion layer. Panels only read SQL.
    const runDetectors = (sessionId: string, text: string, context: AttentionSourceContext) => {
      const cwd = sessionCwd.get(sessionId);
      if (!cwd) return;
      for (const d of detectBlockers(text)) {
        const line = text.split("\n").find((l) => d.re.test(l))?.trim().slice(0, 120) ?? d.label;
        void repo
          .addBlocker(cwd, line, d.label, context)
          .then(() => {
            refreshBlockerCounts();
            setPanelRefresh((n) => n + 1);
          })
          .catch(() => undefined);
      }
    };

    let cancelled = false;
    const unlisteners: Array<() => void> = [];
    const track = (u: () => void) => {
      if (cancelled) u();
      else unlisteners.push(u);
    };
    void onHookEvent((p) => {
      // Onboarding confirmation is deliberately narrower than general hook
      // ingestion: only a tethered event proves this app launched the agent.
      if (p.tab_id) {
        const adapterId = adapterIdForHook(p.agent);
        if (adapterId) {
          setObservedAdapters((current) => {
            if (current.has(adapterId)) return current;
            const next = new Set(current);
            next.add(adapterId);
            return next;
          });
        }
      }
      // Plan 059: subagent lifecycle feeds the badge only. Persist and stop
      // here, before the parent mutations below (session cwd/context, tab
      // binding, landing-note activity, tab identity, notifications).
      if (isSubagentLifecycle(p)) {
        if (isSubagentHook(p)) {
          void repo
            .addHookEvent(p.session_id, `hook:${p.hook_event_name}`, JSON.stringify(p))
            .then(() => setSubagentRefresh((n) => n + 1))
            .catch(() => undefined); // fail open
        }
        return;
      }
      // Turn provenance (Phase 15): only UserPromptSubmit carries it, stamped
      // onto a clone before the row is written — payload_json is append-only,
      // this is the one chance to record it.
      const isPromptSubmit = p.hook_event_name === "UserPromptSubmit";
      const provenance = isPromptSubmit
        ? computeProvenance(p.tab_id, p.tab_id ? getLastInputTs(p.tab_id) : undefined, Date.now())
        : undefined;
      const payload = provenance ? { ...p, provenance } : p;
      // project_key (repo root, derived server-side) is the panel key; p.cwd is
      // the agent's literal dir and may be a subdir of it.
      const projectKey = p.project_key ?? p.cwd?.replace(/\/$/, "");
      if (projectKey) {
        sessionCwd.set(p.session_id, projectKey);
      }
      let tabId = bindings.get(p.session_id);
      if (tabId) {
        const owner = tabsRef.current.find((t) => t.id === tabId);
        if (!owner || owner.status !== "live" || (owner.sessionId && owner.sessionId !== p.session_id)) {
          bindings.delete(p.session_id);
          tabId = undefined;
        }
      }
      if (!tabId) {
        const match = bindSession(
          p,
          tabsRef.current.map((t) => ({ ...t, cwd: expand(t.cwd) })),
          {
            boundTabIds: new Set(bindings.values()),
            projectKey,
          }
        );
        if (match) {
          tabId = match;
          bindings.set(p.session_id, tabId);
        }
      }
      const sourceContext = sourceContextForHook(p, tabId, true);
      sessionContexts.set(p.session_id, sourceContext);
      // Re-entry write path: only tethered sessions (started by this app) are
      // ours to resume — an outside terminal's SessionStart carries no tab_id.
      // transcript_path is allowed to be absent (a Codex SessionStart can send
      // none) — stored as an empty-string sentinel; resume never reads this
      // column, only tail-worthiness (gated separately in ingest.rs) does.
      if (p.hook_event_name === "SessionStart" && p.tab_id) {
        const bindingTab = tabsRef.current.find((tab) => tab.id === p.tab_id);
        const location = sessionBindingLocation(
          p,
          projectKey,
          bindingTab
            ? { id: bindingTab.id, cwd: expand(bindingTab.cwd), status: bindingTab.status, sessionId: bindingTab.sessionId, launchId: bindingTab.launchId, agent: bindingTab.agent, sessionUntethered: bindingTab.sessionUntethered }
            : undefined
        );
        // Retire the old re-entry rows before persisting the replacement.
        const replacing = !!bindingTab && tabId === bindingTab.id && sessionLaunchDecision(p, bindingTab) === "replace";
        if (replacing) {
          // tabsRef syncs on render; the new session's first prompt can arrive
          // before that, and the owner check above would drop it.
          tabsRef.current = tabsRef.current.map((t) =>
            t.id === tabId ? { ...t, sessionId: p.session_id, sessionUntethered: false, launchId: p.launch_id } : t
          );
        }
        if (location) {
          // Same folder the binding stores, so a mid-run process death
          // re-enters where the session started, not the project root.
          // ponytail: SessionStart cwd only; a /clear after the agent cd'd
          // records the subfolder. Store the launch cwd if that bites.
          const resumeCwd = location.cwd;
          setTabs((prev) => prev.map((t) => (t.id === p.tab_id ? { ...t, resumeCwd } : t)));
          const tether = p.tab_id;
          void (replacing ? repo.deactivateSessionBinding(tether) : Promise.resolve())
            .then(() =>
              repo.upsertSessionBinding(
                p.session_id,
                tether,
                location.projectKey,
                location.cwd,
                p.transcript_path ?? "",
                p.agent,
                bindingTab?.title,
                bindingTab?.color
              )
            )
            .catch(() => undefined); // fail open, same as addEvent above
        }
      }
      if (p.hook_event_name === "Stop") {
        decisions.onStop(
          p.session_id,
          sessionCwd.get(p.session_id),
          refreshDecisionCounts,
          sourceContext,
          (agent, reason) => {
            setAdapterWarnings((prev) =>
              prev.some((w) => w.agent === agent && w.reason === reason) ? prev : [...prev, { agent, reason }]
            );
          },
          clearExtractionFailedWarning
        );
      }
      decisions.onAskUserQuestionHook(p, sessionCwd.get(p.session_id), sourceContext, refreshDecisionCounts);
      // A completed or interrupted turn is a real result worth flagging when
      // unseen; SessionEnd alone is session shutdown, not a new result — it
      // only closes the epoch (via stateForHook), it doesn't land one here.
      const terminalResult = isTerminalResult(p);
      // Failure-only (Plan 053): detectors see a failed shell command's error
      // text, never a successful command's output, which is just whatever the
      // agent read — quoted error strings in source or docs, not real failures.
      // File-edit tools are deliberately excluded (see detectorTextFor).
      const detectText = detectorTextFor(p);
      if (detectText) runDetectors(p.session_id, detectText, sourceContext);
      if (p.hook_event_name === "PostToolUse") {
        setPanelRefresh((n) => n + 1); // accomplished panel has a new row
      }

      if (!tabId) {
        void repo
          .addHookEvent(p.session_id, `hook:${p.hook_event_name}`, JSON.stringify(trimForStorage(payload)))
          .then(() => {
            if (isPromptSubmit) setPanelRefresh((n) => n + 1);
            scheduleAttentionRefresh();
          })
          .catch(() => undefined); // fail open: panel data loss must not break terminals
        return; // session from an outside terminal
      }
      tabActivityRef.current.set(tabId, Date.now()); // for the landing-note ritual
      // A new turn is a fresh epoch — let the next stall re-notify.
      if (p.hook_event_name === "UserPromptSubmit") nudgedStallRef.current.delete(tabId);

      const prevAgentState = tabsRef.current.find((t) => t.id === tabId)?.agentState;
      const state = stateForHook(p);
      const cwd = sessionCwd.get(p.session_id);
      void repo
        .addHookEvent(
          p.session_id,
          `hook:${p.hook_event_name}`,
          JSON.stringify(trimForStorage(payload)),
          state
            ? {
                state,
                sourceHook: p.hook_event_name,
                observedAt: Date.now(),
                runId: attentionRunIdRef.current,
                projectKey: cwd,
                context: sourceContext,
              }
            : undefined
        )
        .then(() => {
          if (isPromptSubmit) setPanelRefresh((n) => n + 1);
          scheduleAttentionRefresh();
        })
        .catch(() => undefined); // fail open: attention evidence never affects the terminal
      setTabs((prev) =>
        prev.map((t) =>
          t.id !== tabId ? t : mergeTabIdentity(t, p, cwd, state, isPromptSubmit, provenance, expand)
        )
      );
      // Fan-out rollup's "done"/"running" depends on live agentState, so it
      // needs a nudge on every state-bearing hook — not just tab switches —
      // or a card sitting on the parent tab never notices a child finish.
      if (state) setFanOutRefresh((n) => n + 1);

      const muted = cwd ? mutedProjectsRef.current.has(cwd) : false;
      const nudgeLabel = cwd ? (cwd.split("/").filter(Boolean).pop() ?? cwd) : "Logic Loop";
      // No fallback to activeIdRef.current: activeId is already included in
      // visibleTabIdsRef whenever a workspace pane is actually shown (Plan
      // 048), so a tab absent from that set is never "viewed" — including
      // when a non-workspace surface (Home) leaves it empty on purpose.
      const viewedId = () => visibleTabIdsRef.current.has(tabId) ? tabId : null;
      const canNotify = () => shouldNotify(tabId, viewedId(), document.hasFocus(), muted, lockInRef.current);

      // Waiting-edge only — a hook can re-fire (e.g. an idle reminder) while
      // already waiting, and that must not re-notify every time.
      if (state === "waiting" && prevAgentState !== "waiting" && canNotify()) {
        notify("Waiting for input", nudgeLabel);
      }

      // agent finished on a tab the human isn't looking at right now — either
      // a background tab (app focused, different tab active) or the whole app
      // backgrounded. Flagged until claimTab (tab switch / window focus).
      if (terminalResult && shouldFlagUnclaimed(tabId, viewedId(), document.hasFocus())) {
        const id = tabId;
        setUnseenStops((s) => new Set(s).add(id));
        // Without a cwd the row can never match unclaimedResults' cwd filter —
        // skip the write rather than persist an event nothing can read.
        if (cwd) {
          void repo
            .addEvent(
              p.session_id,
              "result_landed",
              JSON.stringify({
                v: 1,
                cwd,
                project_key: cwd,
                tab_id: sourceContext.tabId,
                adapter_id: sourceContext.agent,
                actor_id: sourceContext.actorId,
              })
            )
            .then(() => {
              setPanelRefresh((n) => n + 1);
              scheduleAttentionRefresh();
            })
            .catch(() => undefined);
        }
        if (canNotify()) notify("Finished", nudgeLabel);
      }
    }).then(track);

    void onTranscriptLine((p) => {
      // Plan 068: only lines a reader can use are stored. Everything below
      // reads the live line, so nothing else depends on the row.
      if (decisions.textFromTranscriptLine(p.line)) {
        void repo.addEvent(p.session_id, "transcript", p.line).catch(() => undefined);
      }
      const codexUsage = codexContext(p.line);
      if (codexUsage) setCodexContextBySession((prev) => ({ ...prev, [p.session_id]: codexUsage }));
      // Plan 053 revision 2: only Codex's structured failed CommandExecution
      // completion qualifies. Prose and successful output never reach detectors.
      const context = sessionContexts.get(p.session_id) ?? { sessionId: p.session_id };
      const detectText = detectorTextForTranscript(p.line, context.agent);
      if (detectText) runDetectors(p.session_id, detectText, context);
      decisions.onTranscript(
        p.session_id,
        sessionCwd.get(p.session_id),
        p.line,
        refreshDecisionCounts,
        sessionContexts.get(p.session_id) ?? { sessionId: p.session_id },
        (agent) => {
          setAdapterWarnings((prev) =>
            prev.some((w) => w.agent === agent && w.reason === "transcript_schema_unrecognized")
              ? prev
              : [...prev, { agent, reason: "transcript_schema_unrecognized" }]
          );
        },
        (agent, reason) => {
          setAdapterWarnings((prev) =>
            prev.some((w) => w.agent === agent && w.reason === reason) ? prev : [...prev, { agent, reason }]
          );
        },
        clearExtractionFailedWarning
      );
      // transcripts flowing again → clear any warning for this session
      setBlindSessions((s) => {
        if (!(p.session_id in s)) return s;
        const next = { ...s };
        delete next[p.session_id];
        return next;
      });
    }).then(track);

    void onTailerFailed((p) => {
      setBlindSessions((s) => (s[p.session_id] === p.path ? s : { ...s, [p.session_id]: p.path }));
    }).then(track);

    void onAdapterWarning((w) => {
      setAdapterWarnings((prev) => {
        if (prev.some((x) => x.agent === w.agent && x.reason === w.reason)) return prev;
        return [...prev, w];
      });
    }).then(track);

    return () => {
      cancelled = true;
      unlisteners.forEach((u) => u());
    };
  }, [expand, refreshBlockerCounts, refreshDecisionCounts, scheduleAttentionRefresh]);

  // Plan 059: usage-only reader → usage_records (via repo), coverage in
  // memory. Own listener (StrictMode-safe); never touches transcript or
  // hook ingestion. Backfill arrives in bursts, so re-reads are coalesced.
  useEffect(() => {
    let cancelled = false;
    const unlisteners: Array<() => void> = [];
    const keep = (u: () => void) => (cancelled ? u() : unlisteners.push(u));
    let timer: ReturnType<typeof setTimeout> | null = null;
    const bump = () => {
      if (timer || cancelled) return;
      timer = setTimeout(() => {
        timer = null;
        setSpendRefresh((n) => n + 1);
      }, 1000);
    };
    void onUsageRecords((p) => {
      if (cancelled) return;
      void repo.addUsageRecords(p.tab_id, p.project_key, p.records).then(bump).catch(() => undefined); // fail open
    }).then(keep);
    void onUsageThread((t) => {
      if (cancelled) return;
      setUsageThreadMap((prev) => ({ ...prev, [`${t.agent}:${t.thread_id}`]: t }));
      bump();
    }).then(keep);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      unlisteners.forEach((u) => u());
    };
  }, []);

  // Plan 023: live statusLine mirror. Self-contained listener (StrictMode-
  // safe cancelled+unlisten, same shape as the drag-drop effect below) —
  // deliberately not folded into the big hook-listener effect above, since
  // this is a distinct emit (`ingest://statusline`, never `ingest://hook`).
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void onStatusline((p) => {
      if (cancelled) return;
      setClaudeStatusline((prev) => ({ ...prev, [p.session_id]: { payload: p, receivedAt: Date.now() } }));
    }).then((u) => {
      if (cancelled) u();
      else unlisten = u;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // File drag-drop: the webview intercepts native drops (no DOM drop events),
  // so paste dropped paths into the active terminal — the human dragged them,
  // the app is not typing on its own.
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void getCurrentWebview().onDragDropEvent((ev) => {
      if (ev.payload.type !== "drop" || ev.payload.paths.length === 0) return;
      const tab = tabsRef.current.find((t) => t.id === activeIdRef.current && t.status === "live");
      if (!tab) return;
      const quoted = ev.payload.paths.map((p) => `'${p.replace(/'/g, `'\\''`)}'`).join(" ");
      void ptyWrite(tab.ptyId, quoted + " ");
    }).then((u) => {
      if (cancelled) u();
      else unlisten = u;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const reorderTabs = useCallback((srcId: string, dstId: string) => {
    if (srcId === dstId) return;
    setTabs((prev) => {
      const from = prev.findIndex((t) => t.id === srcId);
      const to = prev.findIndex((t) => t.id === dstId);
      if (from < 0 || to < 0) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  }, []);

  const reorderBookmarks = useCallback(
    (srcId: number, dstId: number) => {
      if (srcId === dstId) return;
      const ids = bookmarks.map((b) => b.id);
      const from = ids.indexOf(srcId);
      const to = ids.indexOf(dstId);
      if (from < 0 || to < 0) return;
      ids.splice(to, 0, ...ids.splice(from, 1));
      // optimistic: live hover-reorder fires per crossing, so don't make the
      // next move compute off a pre-refresh (stale) order
      setBookmarks(ids.map((id) => bookmarks.find((b) => b.id === id)!));
      void repo.reorderBookmarks(ids).then(refreshBookmarks);
    },
    [bookmarks, refreshBookmarks]
  );

  // Dock badge = agents waiting on the user + agents that finished unseen.
  // Refocusing claims every visible pane. Background tabs stay flagged until
  // the human switches to them, while both halves of a split count as viewed.
  useEffect(() => {
    const claim = () => {
      for (const id of visibleTabIdsRef.current) claimTab(id);
    };
    window.addEventListener("focus", claim);
    return () => window.removeEventListener("focus", claim);
  }, [claimTab]);
  const waitingCount = tabs.filter(
    (t) => t.status === "live" && (t.agentState === "waiting" || unseenStops.has(t.id))
  ).length;
  useEffect(() => {
    const visibleCount = visibleDockBadgeCount(waitingCount, lockIn);
    void getCurrentWindow().setBadgeCount(visibleCount > 0 ? visibleCount : undefined);
  }, [waitingCount, lockIn]);

  // Clock on state (Phase 14b): one interval, no per-tab timers. Also checks
  // every live tab for a fresh stall on each tick — a stall can start with no
  // hook firing (that's the whole point), so nothing else would ever notice.
  useEffect(() => {
    const id = setInterval(() => {
      const t = Date.now();
      setNow(t);
      for (const tab of tabsRef.current) {
        if (tab.status !== "live" || !deriveClock(tab, t).stalled) continue;
        if (nudgedStallRef.current.has(tab.id)) continue;
        nudgedStallRef.current.add(tab.id);
        const cwd = expand(tab.cwd);
        const muted = mutedProjectsRef.current.has(cwd);
        // Same no-fallback rule as the ingestion effect's viewedId() above.
        const viewedId = visibleTabIdsRef.current.has(tab.id) ? tab.id : null;
        if (shouldNotify(tab.id, viewedId, document.hasFocus(), muted, lockInRef.current)) {
          notify("Agent quiet 3m", cwd.split("/").filter(Boolean).pop() ?? cwd);
        }
      }
    }, 15000);
    return () => clearInterval(id);
  }, [expand]);

  // Quit guard: confirm when live PTYs would be terminated.
  useEffect(() => {
    const win = getCurrentWindow();
    const unlisten = win.onCloseRequested(async (event) => {
      const live = tabsRef.current.filter((t) => t.status === "live").length;
      if (live === 0) return;
      event.preventDefault();
      const ok = await ask(
        `${live} active session${live === 1 ? "" : "s"} will be terminated.`,
        { title: "Quit Logic Loop?", kind: "warning", okLabel: "Quit", cancelLabel: "Cancel" }
      );
      if (ok) void win.destroy();
    });
    return () => {
      void unlisten.then((u) => u());
    };
  }, []);

  // Keyboard shortcuts
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      // Text fields keep their own keys (Ctrl+K kill-line, ⌘B in rich text,
      // etc.); only the manual ⌘V paste below still applies to them.
      const target = e.target instanceof Element ? e.target : document.activeElement;
      if (isEditableShortcutTarget(target as HTMLElement | null) && !(mod && key === "v")) return;
      if (mod && key === "k") {
        e.preventDefault();
        setAttentionOpen((open) => !open);
      } else if (mod && key === "b") {
        e.preventDefault();
        if (e.shiftKey) toggleHiddenPanel();
        else togglePanel();
      } else if (mod && key === "t") {
        e.preventDefault();
        void openTab();
      } else if (mod && key === "w") {
        e.preventDefault();
        const id = activeIdRef.current;
        if (id) closeTab(id);
      } else if (mod && key === "v") {
        // The menu's Paste role was removed (it double-pasted into terminals),
        // so form inputs need a manual ⌘V. Terminals handle their own ⌘V via
        // xterm's custom key handler — skip its hidden helper textarea here.
        const el = document.activeElement;
        const isField =
          el instanceof HTMLInputElement ||
          (el instanceof HTMLTextAreaElement && !el.classList.contains("xterm-helper-textarea"));
        if (isField) {
          e.preventDefault();
          // pbpaste via Rust — navigator.clipboard triggers the macOS
          // "Paste" permission pill in WKWebView.
          void invoke<string>("clipboard_text")
            .then((t) => {
              if (!t) return;
              const field = el as HTMLInputElement | HTMLTextAreaElement;
              const start = field.selectionStart ?? field.value.length;
              const end = field.selectionEnd ?? start;
              const value = field.value.slice(0, start) + t + field.value.slice(end);
              // go through the native setter so React's controlled inputs see it
              const proto =
                field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
              Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(field, value);
              field.setSelectionRange(start + t.length, start + t.length);
              field.dispatchEvent(new Event("input", { bubbles: true }));
            })
            .catch(() => undefined);
        }
      } else if (e.ctrlKey && e.key === "Tab") {
        e.preventDefault();
        const ts = tabsRef.current;
        if (ts.length === 0) return;
        const current = activeIdRef.current;
        const idx = ts.findIndex((t) => t.id === current);
        const dir = e.shiftKey ? -1 : 1;
        const nextId = ts[(idx + dir + ts.length) % ts.length]?.id;
        if (nextId) focusTab(nextId);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [openTab, closeTab, focusTab, toggleHiddenPanel, togglePanel]);

  // On tab switch: offer the landing prompt for the tab we left, and claim
  // the tab switched to. A closed tab is gone here — closeTab already
  // handled it.
  useEffect(() => {
    const prevId = prevActiveRef.current;
    prevActiveRef.current = activeId;
    if (prevId && prevId !== activeId) {
      const prevTab = tabsRef.current.find((t) => t.id === prevId);
      const suppressed = suppressLandingRef.current;
      if (suppressed) suppressLandingRef.current = false;
      // tab_left is written by the visible-set effect below, not here: this
      // effect also fires for switches made while Home hides the terminals.
      if (prevTab && !splitContains(splitPaneIdsRef.current, prevId)) {
        // Consumed here, not on a timer/await elsewhere — clearing the flag
        // from the spawn call site raced this effect's async scheduling
        // (only fanOut's extra post-openTab await happened to hide it; a
        // single-await isolateLoop did not). The switch this flag was set
        // for is exactly the one this effect is handling right now, so
        // consuming it here is race-proof by construction.
        if (!suppressed) {
          maybePromptLanding(prevTab);
        }
      }
    }
    // Switching to a flagged tab while the window isn't focused (e.g. via a
    // background automation) must not silently claim it — same rule the
    // focus-listener follows. Also gated on the workspace surface: closing
    // the active tab while Home is open still fires this effect (activeId
    // moves to whatever tab is next), but nobody is looking at a terminal
    // right now, so nothing should be claimed.
    if (activeId && surfaceRef.current.kind === "workspace" && document.hasFocus()) claimTab(activeId);
  }, [activeId, expand, maybePromptLanding, claimTab]);

  // Surface transitions (Plan 048): entering Home/Project records tab_left
  // for whatever was visible a moment ago; returning to the workspace claims
  // whatever's visible now, if focused. Separate from the tab-switch effect
  // above because a Home -> workspace return can leave activeId unchanged
  // (no tab-change effect fires for that today) and because "just closed the
  // active tab while on Home" must go through that effect's own guard above,
  // not this one.
  const prevSurfaceKindRef = useRef(surface.kind);
  useEffect(() => {
    const prevKind = prevSurfaceKindRef.current;
    prevSurfaceKindRef.current = surface.kind;
    if (prevKind === surface.kind) return;
    if (prevKind !== "workspace" && surface.kind === "workspace" && document.hasFocus()) {
      for (const id of visibleTerminalIds(activeIdRef.current, splitPaneIdsRef.current)) {
        claimTab(id);
      }
    }
  }, [surface, claimTab]);

  // Since-you-left anchors (Phase 14a), visibility half: a tab is "left" when
  // it drops out of the effective visible set — tab switch, split change,
  // entering Home/Overview — and only then. Home -> Continue into another tab
  // anchors nothing: the hidden tab already left when Home opened. A closed
  // tab is already gone from tabsRef here; finishCloseTab anchored it.
  const visibleForAnchorsRef = useRef<string[]>([]);
  useEffect(() => {
    const next = effectiveVisibleTerminalIds(surface, activeId, splitPaneIds);
    const departed = departedTabIds(visibleForAnchorsRef.current, next);
    // Plan 057: arrivals start human time — only while someone is looking.
    const arrived = document.hasFocus() ? departedTabIds(next, visibleForAnchorsRef.current) : [];
    visibleForAnchorsRef.current = next;
    for (const id of departed) {
      const tab = tabsRef.current.find((t) => t.id === id);
      if (tab) markTabLeft(tab);
    }
    for (const id of arrived) {
      const tab = tabsRef.current.find((t) => t.id === id);
      if (tab) markTabEvent(tab, "tab_entered");
    }
  }, [surface, activeId, splitPaneIds, markTabLeft, markTabEvent]);

  // Since-you-left anchor, blur half: Cmd-Tabbing to another app leaves the
  // visible tabs without changing the visible set. On Home nothing is
  // visible, so nothing is anchored.
  useEffect(() => {
    const onBlur = () => {
      for (const id of visibleForAnchorsRef.current) {
        const tab = tabsRef.current.find((t) => t.id === id);
        if (tab) markTabLeft(tab);
      }
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [markTabLeft]);

  // Plan 057 human time: refocusing the window re-enters the visible tabs, and
  // any human input (presence only — never which key) heartbeats them, at most
  // once per tab per minute.
  const lastActiveRef = useRef(new Map<string, number>());
  useEffect(() => {
    const visibleTabs = () =>
      visibleForAnchorsRef.current.flatMap((id) => tabsRef.current.find((t) => t.id === id) ?? []);
    const onFocus = () => {
      for (const tab of visibleTabs()) markTabEvent(tab, "tab_entered");
    };
    const onInput = () => {
      if (!document.hasFocus()) return;
      const now = Date.now();
      for (const tab of visibleTabs()) {
        if (now - (lastActiveRef.current.get(tab.id) ?? 0) < 60_000) continue;
        lastActiveRef.current.set(tab.id, now);
        markTabEvent(tab, "tab_active");
      }
    };
    const inputs = ["keydown", "pointerdown", "wheel"] as const;
    window.addEventListener("focus", onFocus);
    for (const type of inputs) window.addEventListener(type, onInput, { capture: true, passive: true });
    return () => {
      window.removeEventListener("focus", onFocus);
      for (const type of inputs) window.removeEventListener(type, onInput, { capture: true });
    };
  }, [markTabEvent]);

  const activeTab = tabs.find((t) => t.id === activeId) ?? null;
  // Plan 054: Codex from rollout token_count; plain Claude (no adapter marker)
  // from the statusLine wrapper. Anything else shows no meter.
  const activeSid = activeTab?.sessionId ?? null;
  const activeContext = !activeSid
    ? null
    : activeTab?.agent === "codex"
      ? codexContextBySession[activeSid] ?? null
      : !activeTab?.agent
        ? claudeContext(claudeStatusline[activeSid]?.payload.context_window)
        : null;
  const codexMeterSession = panelMode === "expanded" && activeTab?.agent === "codex" ? activeTab.sessionId : null;
  useEffect(() => {
    if (!codexMeterSession) { codexPollRef.current = null; return; }
    let cancelled = false;
    setCodexMeterBySession((previous) => previous[codexMeterSession] ? previous : {
      ...previous,
      [codexMeterSession]: { sessionId: codexMeterSession, state: "loading", data: null, receivedAt: null },
    });
    const poll = () => {
      if (codexMeterInFlightRef.current || cancelled) return;
      codexMeterInFlightRef.current = true;
      void invoke<CodexMeterData>("codex_meter_read", { sessionId: codexMeterSession })
        .then((data) => {
          if (cancelled) return;
          setCodexMeterBySession((previous) => ({ ...previous, [codexMeterSession]: {
            sessionId: codexMeterSession, state: data.state, data, receivedAt: Date.now(),
          } }));
        })
        .catch((error) => {
          if (cancelled) return;
          setCodexMeterBySession((previous) => ({ ...previous, [codexMeterSession]: {
            sessionId: codexMeterSession, state: "error",
            data: previous[codexMeterSession]?.data ?? null,
            receivedAt: previous[codexMeterSession]?.receivedAt ?? null,
            error: String(error),
          } }));
        })
        .finally(() => {
          codexMeterInFlightRef.current = false;
          if (cancelled) codexPollRef.current?.();
        });
    };
    codexPollRef.current = poll;
    poll();
    const timer = window.setInterval(poll, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      if (codexPollRef.current === poll) codexPollRef.current = null;
    };
  }, [codexMeterSession]);

  const openAttentionTab = useCallback((tabId: string) => {
    const tab = tabsRef.current.find((candidate) => candidate.id === tabId && candidate.status === "live");
    if (!tab) return;
    setAttentionOpen(false);
    focusTab(tab.id);
  }, [focusTab]);

  // Human-triggered fresh session. Continue uses focusTab separately; a new
  // tab always goes through the ordinary spawn path and preserves project identity.
  const startProjectSession = useCallback(async (projectKey: string) => {
    const identity = await repo.projectIdentity(projectKey)
      .catch(() => ({ nickname: null, bookmarkName: null, bookmarkColor: null }));
    await openTab({
      cwd: projectKey,
      name: identity.nickname || identity.bookmarkName || undefined,
      color: identity.bookmarkColor || undefined,
    });
  }, [openTab]);

  const openOverview = useCallback((projectKey: string) => setSurface({ kind: "project", projectKey }), []);

  // Answer-now prefill: writes only a draft into the bound tab's terminal.
  // A structured submitted transcript reply is the sole automatic evidence
  // that can mark the decision answered.
  const answerNow = useCallback(
    (d: Decision) => {
      const tabId = bindingsRef.current.get(d.session_id);
      const tab = decisionReplyTab(tabsRef.current, d.session_id, tabId, activeIdRef.current);
      if (!tab) return;
      focusTab(tab.id);
      void ptyWrite(tab.ptyId, `Re: "${d.question}" — `);
    },
    [focusTab]
  );

  // Momentum's "↳ Ask" (Plan 043): prefill only, same discipline as
  // answerNow above. No focusTab/binding lookup needed — SidePanel already
  // describes the active tab, this can only ever be the tab already shown.
  const prefillActiveTab = useCallback(
    (text: string) => {
      if (!activeTab || activeTab.status !== "live") return;
      void ptyWrite(activeTab.ptyId, text);
    },
    [activeTab]
  );

  return (
    <div className="flex h-screen flex-col bg-zinc-900">
      {/* Custom titlebar (native one hidden via titleBarStyle: Overlay).
          Left padding clears the macOS traffic lights; drag region keeps
          move + double-click-to-zoom working. */}
      <div
        data-tauri-drag-region="deep"
        className="flex h-7 shrink-0 items-center gap-1.5 bg-zinc-900 pl-[78px]"
      >
        <img src="/loop.png" alt="" className="pointer-events-none h-4 w-4" />
        <span className="pointer-events-none text-xs font-semibold text-zinc-400">Logic Loop</span>
        <button
          type="button"
          data-tauri-drag-region="false"
          onClick={openTour}
          className="ml-auto rounded-full border border-zinc-800 px-3 py-0.5 text-[10px] text-zinc-500 hover:border-zinc-600 hover:bg-zinc-800 hover:text-zinc-200 focus-visible:outline-2 focus-visible:outline-focus-400"
        >
          Tour
        </button>
        <ThemeToggle />
      </div>
      <TabBar
        tabs={tabs}
        activeId={activeId}
        visibleIds={visibleTabIds}
        homeActive={surface.kind === "home"}
        onOpenHome={openHome}
        onSelect={focusTab}
        onClose={closeTab}
        onNew={() => void openTab()}
        onFanOut={() => activeTab && setFanOutModalOpen(true)}
        onIsolateLoop={() => activeTab && setIsolateLoopModalOpen(true)}
        onReorder={reorderTabs}
        blockerCount={(t) => blockerCountsByCwd[expand(t.cwd)] ?? 0}
        decisionCount={(t) => repo.decisionCountForTab(openDecisionOwners, expand(t.cwd), t.id, t.sessionId ?? null)}
        unclaimed={(t) => unseenStops.has(t.id)}
        isFanOutChild={(t) => fanOutChildIds.has(t.id)}
        isFanOutParent={(t) => fanOutParentIds.has(t.id)}
        isWorktreeBound={(t) => worktreeTabIds.has(t.id)}
        now={now}
        onRename={(id, title) => setTabs((prev) => prev.map((t) => (t.id === id ? { ...t, title } : t)))}
      />
      <BookmarksBar
        bookmarks={bookmarks}
        onOpen={(b) => void openTab({ name: b.name, cwd: b.cwd, color: b.color })}
        onAdd={async (name, cwd, color) => {
          const c = await canonicalizeCwd(cwd).catch(() => cwd);
          await repo.addBookmark(name, c, color);
          // A failed list refresh after a successful write is not a save
          // failure — BookmarksBar already reported success by this point.
          void refreshBookmarks().catch(() => undefined);
        }}
        onUpdate={async (b) => {
          await repo.updateBookmark(b);
          void refreshBookmarks().catch(() => undefined);
        }}
        onDelete={async (id) => {
          await repo.deleteBookmark(id);
          void refreshBookmarks().catch(() => undefined);
        }}
        onReorder={reorderBookmarks}
      />
      <div className="flex min-h-0 flex-1">
        {surface.kind === "workspace" && panelMode !== "hidden" && activeTab && (
          <SidePanel
            mode={panelMode}
            onModeChange={showPanelMode}
            lockIn={lockIn}
            cwd={expand(activeTab.cwd)}
            sessionId={activeTab.sessionId ?? null}
            tabTether={activeTab.id}
            agentState={activeTab.agentState}
            lastEventTs={activeTab.lastEventTs}
            now={now}
            accent={activeTab.color === PALETTE[7] ? null : activeTab.color}
            refreshKey={panelRefresh}
            blindPaths={Object.values(blindSessions)}
            adapterWarnings={adapterWarnings}
            onDismissAdapterWarning={dismissAdapterWarning}
            onRetrySchemaDriftWarning={retrySchemaDriftWarning}
            sessionBlind={!!(activeTab.sessionId && blindSessions[activeTab.sessionId])}
            agent={activeTab.agent}
            fanOut={fanOutRollups}
            onSelectTab={focusTab}
            reviewTabs={tabs.map((tab) => ({ ...tab, cwd: expand(tab.cwd) }))}
            onDismissMember={dismissSpawnMember}
            onBlockersChanged={refreshBlockerCounts}
            onDecisionsChanged={refreshDecisionCounts}
            onAttentionChanged={scheduleAttentionRefresh}
            onAnswerNow={answerNow}
            onSeedInput={prefillActiveTab}
            onMuteChanged={refreshMutedProjects}
            attentionCount={attentionViews.active.length}
            attentionLoading={attentionLoading}
            attentionStale={attentionStale}
            inboxBadgeEnabled={inboxBadgeEnabled}
            onOpenAttention={() => setAttentionOpen(true)}
            onOpenTraffic={() => setTrafficOpen(true)}
            landingNoteMode={landingNoteMode}
            onLandingNoteModeChange={changeLandingNoteMode}
            claudeStatusline={(activeTab.sessionId && claudeStatusline[activeTab.sessionId]) || null}
            codexMeter={activeTab.sessionId ? codexMeterBySession[activeTab.sessionId] ?? null : null}
          />
        )}
        <div className={`flex min-h-0 min-w-0 flex-1 flex-col ${surface.kind !== "workspace" ? "hidden" : ""}`}>
          <AgentStatusBar
            panelMode={panelMode}
            onTogglePanel={togglePanel}
            globalControls={(panelMode === "hidden" || !activeTab) ? <SidebarControls
              onOpenTraffic={() => setTrafficOpen(true)} onOpenAttention={() => setAttentionOpen(true)}
              attentionCount={attentionViews.active.length} attentionLoading={attentionLoading}
              attentionStale={attentionStale} inboxBadgeEnabled={inboxBadgeEnabled} lockIn={lockIn} /> : undefined}
            lockInMode={lockInMode}
            onLockIn={() => activateLockIn("indefinite")}
            onTimedLockIn={() => activateLockIn("timed")}
            onUnlock={unlockLockIn}
            splitActive={splitPaneIds !== null}
            splitOrientation={splitOrientation}
            canSplit={activeTab !== null}
            onToggleSplit={toggleSplit}
            observedAdapters={observedAdapters}
            notificationsEnabled={notificationsEnabled}
            onRequestNotifications={async () => {
              const enabled = await requestNotifications();
              setNotificationsEnabled(enabled);
              return enabled;
            }}
            forceOpen={forceSetupOpen}
            onForceOpenHandled={() => setForceSetupOpen(false)}
            onLaunch={(cwd, cmd, name) => openTab({ cwd, cmd, name, strictCwd: true })}
            onSetupClose={handleSetupClose}
          />
          <div className={`flex min-h-0 flex-1 ${splitPaneIds && splitOrientation === "vertical" ? "flex-col" : ""}`}>
            {tabs.map((tab) => {
              const paneOrder = splitPaneIds ? splitPaneIds.indexOf(tab.id) : tab.id === activeId ? 0 : -1;
              return (
                <Terminal
                  key={tab.id}
                  tab={tab}
                  visible={visibleTabIds.has(tab.id)}
                  focused={tab.id === activeId}
                  paneOrder={paneOrder}
                  splitOrientation={splitOrientation}
                  onFocus={focusTab}
                  onExit={markDead}
                  onRestart={(id, sid) => void restartTab(id, sid)}
                />
              );
            })}
          </div>
          {activeTab && (
            <IdeaBoard
              cwd={expand(activeTab.cwd)}
              trailing={
                <span className="ml-auto flex shrink-0 items-center gap-3">
                  <SubagentChip tabId={activeTab.id} sessionId={activeTab.sessionId} live={activeTab.status === "live"} refresh={subagentRefresh} />
                  <SpendChip tabId={activeTab.id} sessionId={activeTab.sessionId} refresh={spendRefresh} threads={usageThreads} />
                  {activeContext && <ContextMeter usage={activeContext} agent={activeTab.agent === "codex" ? "Codex" : "Claude"} />}
                </span>
              }
            />
          )}
        </div>
        {surface.kind !== "workspace" && (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <SidebarControls hideInbox={surface.kind === "home"} onOpenTraffic={() => setTrafficOpen(true)} onOpenAttention={() => setAttentionOpen(true)}
            attentionCount={attentionViews.active.length} attentionLoading={attentionLoading}
            attentionStale={attentionStale} inboxBadgeEnabled={inboxBadgeEnabled} lockIn={lockIn} />
          <DashboardErrorBoundary onReturnToWorkspace={returnToWorkspace}>
            {surface.kind === "home" && (
              <HomeDashboard
                tabs={tabs}
                subagentRefresh={subagentRefresh}
                spendRefresh={spendRefresh}
                usageThreads={usageThreads}
                expand={expand}
                activeTab={activeTab}
                openDecisionOwners={openDecisionOwners}
                onOpenOverview={openOverview}
                onContinue={focusTab}
                attentionCount={attentionViews.active.length}
                onOpenAttention={() => setAttentionOpen(true)}
                inboxBadgeEnabled={inboxBadgeEnabled}
                onToggleInboxBadge={toggleInboxBadge}
                startSurface={homeStartSurface}
                onChangeStartSurface={changeHomeStartSurface}
                onOpenSetup={() => setForceSetupOpen(true)}
                onOpenTour={openTour}
              />
            )}
            {surface.kind === "project" && (
              <ProjectOverview
                key={surface.projectKey}
                projectKey={surface.projectKey}
                tabs={tabs}
                expand={expand}
                now={now}
                onBack={openHome}
                onContinueTab={focusTab}
                onStartSession={startProjectSession}
                onOpenCopyUpdate={setCopyUpdateData}
                spendRefresh={spendRefresh}
                usageThreads={usageThreads}
              />
            )}
          </DashboardErrorBoundary>
          </div>
        )}
      </div>
      {copyUpdateData && <CopyUpdateModal data={copyUpdateData} onClose={() => setCopyUpdateData(null)} />}
      {landingPrompt && (
        <LandingNoteModal
          sessionId={landingPrompt.sessionId}
          onSave={(text) => {
            void repo
              .addNote(landingPrompt.cwd, "landing", text, landingPrompt.sessionId)
              .then(() => setPanelRefresh((n) => n + 1))
              .catch(() => undefined);
            setLandingPrompt(null);
          }}
          onSkip={() => {
            // skip is a first-class outcome — logged as a status='skipped' row
            void repo
              .addNote(landingPrompt.cwd, "landing", "", landingPrompt.sessionId, "skipped")
              .catch(() => undefined);
            setLandingPrompt(null);
          }}
        />
      )}
      {fanOutModalOpen && activeTab && (
        <FanOutModal
          parentCwd={expand(activeTab.cwd)}
          onLaunch={(items, label) => {
            setFanOutModalOpen(false);
            void fanOut(activeTab.id, items, label);
          }}
          onCancel={() => setFanOutModalOpen(false)}
        />
      )}
      {isolateLoopModalOpen && activeTab && (
        <IsolateLoopModal
          parentCwd={expand(activeTab.cwd)}
          onLaunch={async (opts) => {
            await isolateLoop(activeTab.id, opts);
            setIsolateLoopModalOpen(false);
          }}
          onCancel={() => setIsolateLoopModalOpen(false)}
        />
      )}
      {attentionOpen && (
        <AttentionInbox
          items={attentionItems}
          now={now}
          loading={attentionLoading}
          stale={attentionStale}
          onClose={() => setAttentionOpen(false)}
          onOpenTab={openAttentionTab}
          onSetArchived={setAttentionArchived}
        />
      )}
      {trafficOpen && <ModelTraffic onClose={() => setTrafficOpen(false)} />}
      {tourOpen && <FeatureTour onClose={closeTour} />}
    </div>
  );
}
