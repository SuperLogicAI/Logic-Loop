import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open as openFolderDialog } from "@tauri-apps/plugin-dialog";

// Turn provenance (Phase 15): module state, not React state, so a keystroke
// never triggers a re-render — typing latency is the one thing this must not
// touch. Keyed by tab id (== the LOGIC_LOOP_TAB_ID tether).
const lastInputTs = new Map<string, number>();

// A chunk that is *only* a bare CSI/SS3 escape sequence (arrow/home/end/
// pgup/pgdn/function keys) carries no typed content. Anything else —
// printable text, CR/LF, or a bracketed paste (which wraps real content in
// its own escape pair and so never matches this exactly) — counts as input.
const NAV_ONLY = /^\x1b(\[[0-9;]*[A-Za-z~]|O[A-Za-z])$/;

/** Called from Terminal.tsx's onData, before the chunk reaches the PTY. */
export function stampInput(tabId: string, data: string): void {
  if (NAV_ONLY.test(data)) return;
  lastInputTs.set(tabId, Date.now());
}

export function getLastInputTs(tabId: string): number | undefined {
  return lastInputTs.get(tabId);
}

export function ptySpawn(
  cwd: string | null,
  cols: number,
  rows: number,
  tabId?: string,
  resumeSession?: string,
  launchCmd?: string,
  resumeAgent?: string,
  // Setup and Claude/Codex re-entry require the chosen folder to exist at spawn.
  strictCwd?: boolean
): Promise<number> {
  return invoke<number>("pty_spawn", {
    cwd,
    cols,
    rows,
    tabId,
    resumeSession,
    launchCmd,
    resumeAgent,
    strictCwd,
  });
}

/** Where a restarted tab spawns: a resume goes back to the session's launch
 * folder; a plain restart, or a legacy tab with no recorded folder, uses the
 * tab's own cwd. `~` means "let the shell default", sent as null. */
export function restartSpawnCwd(
  tab: { cwd: string; resumeCwd?: string },
  resumeSessionId?: string
): string | null {
  const cwd = resumeSessionId && tab.resumeCwd ? tab.resumeCwd : tab.cwd;
  return cwd === "~" ? null : cwd;
}

/** Resolve `~` and case/symlinks to the real path. */
export function canonicalizeCwd(path: string): Promise<string> {
  return invoke<string>("canonicalize_cwd", { path });
}

/** Resolve an existing directory for Setup or Claude/Codex re-entry. */
export function validateProjectDir(path: string): Promise<string> {
  return invoke<string>("validate_project_dir", { path });
}

/** Agents whose Re-enter needs the project folder to exist. A Claude tab may
 * carry no agent marker. Other adapters keep the silent cwd fallback. */
export function resumeNeedsFolder(agent: string | undefined): boolean {
  return agent === undefined || agent === "claude" || agent === "codex";
}

/** A saved cwd must be replaced explicitly if the folder moved: Codex sends
 * no hooks from a missing folder, and Claude would resume in Home. */
export async function resumeCwdOrPick(savedCwd: string | null): Promise<string | null> {
  try {
    return await validateProjectDir(savedCwd ?? "~");
  } catch {
    const picked = await openFolderDialog({
      title: "Choose the project folder for this session",
      directory: true,
      multiple: false,
    });
    return typeof picked === "string" ? validateProjectDir(picked) : null;
  }
}

/** Nearest enclosing git repo root — the project key panels query by. */
export function projectKeyOf(path: string): Promise<string> {
  return invoke<string>("project_key_of", { path });
}

export function ptyWrite(id: number, data: string): Promise<void> {
  return invoke("pty_write", { id, data });
}

export function ptyResize(id: number, cols: number, rows: number): Promise<void> {
  return invoke("pty_resize", { id, cols, rows });
}

export function ptyKill(id: number): Promise<void> {
  return invoke("pty_kill", { id });
}

export function ptyLiveCount(): Promise<number> {
  return invoke<number>("pty_live_count");
}

export function ptyKillAll(): Promise<void> {
  return invoke("pty_kill_all");
}

export function gitBranches(cwd: string): Promise<string[]> {
  return invoke<string[]>("git_branches", { cwd });
}

export function gitWorktreeAdd(
  repoCwd: string,
  path: string,
  branch: string,
  newBranch: boolean
): Promise<void> {
  return invoke("git_worktree_add", { repoCwd, path, branch, newBranch });
}

export function gitWorktreeRemove(repoCwd: string, path: string, force: boolean): Promise<void> {
  return invoke("git_worktree_remove", { repoCwd, path, force });
}

export function gitCurrentBranch(cwd: string): Promise<string> {
  return invoke<string>("git_current_branch", { cwd });
}

export function gitHasChanges(cwd: string): Promise<boolean> {
  return invoke<boolean>("git_has_changes", { cwd });
}

export function gitAddU(cwd: string): Promise<void> {
  return invoke("git_add_u", { cwd });
}

export function gitUntrackedFiles(cwd: string): Promise<string[]> {
  return invoke<string[]>("git_untracked_files", { cwd });
}

export function gitAddAll(cwd: string): Promise<void> {
  return invoke("git_add_all", { cwd });
}

export function gitDiffCached(cwd: string): Promise<string> {
  return invoke<string>("git_diff_cached", { cwd });
}

export function gitDiffHead(cwd: string): Promise<string> {
  return invoke<string>("git_diff_head", { cwd });
}

export function gitNewFile(cwd: string, path: string): Promise<string> {
  return invoke<string>("git_new_file", { cwd, path });
}

export function gitCommit(cwd: string, message: string): Promise<void> {
  return invoke("git_commit", { cwd, message });
}

export function gitCreateBranch(cwd: string, branch: string): Promise<void> {
  return invoke("git_create_branch", { cwd, branch });
}

export function gitCheckout(cwd: string, branch: string): Promise<void> {
  return invoke("git_checkout", { cwd, branch });
}

export function gitPush(cwd: string, branch: string, setUpstream: boolean): Promise<void> {
  return invoke("git_push", { cwd, branch, setUpstream });
}

/** Returns the PR URL on success. Best-effort on top of an already-pushed
 * branch — a failure here (no `gh`, unauthenticated, PR exists) must not be
 * read as the commit/push having failed. */
export function gitPrCreate(cwd: string, title: string, body: string): Promise<string> {
  return invoke<string>("git_pr_create", { cwd, title, body });
}

export function onPtyOutput(id: number, cb: (data: Uint8Array) => void): Promise<UnlistenFn> {
  return listen<string>(`pty://output/${id}`, (e) => {
    const raw = atob(e.payload);
    const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
    cb(bytes);
  });
}

export function onPtyExit(id: number, cb: () => void): Promise<UnlistenFn> {
  return listen(`pty://exit/${id}`, () => cb());
}
