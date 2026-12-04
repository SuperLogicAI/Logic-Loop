use base64::Engine;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

/// Runs `f` on tokio's blocking-thread pool instead of the calling thread.
/// Every plain `pub fn` Tauri command runs on the app's main/event-loop
/// thread (Tauri v2 default); one that shells out to `git`/`gh` or does
/// blocking file I/O was confirmed live (2026-09-12, a `sample` capture
/// during a real freeze) to beachball the whole app for the subprocess's
/// full wall-clock time — `git_untracked_files`'s `Command::output()` alone
/// accounted for ~31 of ~31 samples across a ~31s stall, on the exact
/// thread AppKit's window server watches for responsiveness. See CLAUDE.md's
/// "Extractor calls can freeze the whole app" landmine and
/// `plans/017-fix-extractor-freeze.md`. Mirrors `extractor.rs`'s
/// `run_extractor`/`run_extractor_blocking` split, generalized for reuse.
pub(crate) async fn spawn_blocking_or_default<T: Default + Send + 'static>(
    f: impl FnOnce() -> T + Send + 'static,
) -> T {
    tauri::async_runtime::spawn_blocking(f).await.unwrap_or_default()
}

/// Same as `spawn_blocking_or_default`, for commands whose body already
/// returns `Result<T, String>` — a spawn panic becomes an error string
/// carrying `label`, rather than silently defaulting.
pub(crate) async fn spawn_blocking_result<T: Send + 'static>(
    label: &'static str,
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    match tauri::async_runtime::spawn_blocking(f).await {
        Ok(result) => result,
        Err(e) => Err(format!("{label} task panicked: {e}")),
    }
}

pub struct PtySession {
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    // Not the writer itself — `pty_write` used to call `writer.write_all`
    // directly under this session's lock, so a stalled child (busy TUI
    // render, backed-up PTY buffer) blocked that syscall *while holding the
    // lock* pty_kill/pty_resize also need, i.e. the same freeze class Plan
    // 017 found for git commands on the main thread, just scoped to one
    // session instead of the whole app. Fix: a dedicated writer thread (spawned
    // once in pty_spawn) owns the real `Write` end and drains this channel
    // FIFO, so `write_all` never runs under `session`'s lock at all. Channel
    // is deliberately unbounded — ponytail: this is human/paste-bounded input,
    // not an adversarial data stream, so a bytes-capped backpressure scheme
    // buys nothing a plain queue doesn't already give for free; revisit only
    // if that assumption breaks (e.g. programmatic bulk pty_write).
    writer_tx: mpsc::Sender<Vec<u8>>,
}

// Per-session lock, not one map-wide lock: pty_write can block on the writer
// syscall when a child stalls reading its input (busy TUI render, backed-up
// PTY buffer). A single global mutex meant that block froze pty_resize/write/
// kill for every OTHER tab too — felt as mouse-pinwheel on tab switch since
// resize-on-fit needs the same lock. Found 2026-08-11 chasing a UI-freeze report.
#[derive(Default)]
pub struct PtyManager {
    sessions: Mutex<HashMap<u32, Arc<Mutex<PtySession>>>>,
    next_id: AtomicU32,
    /// Plan 045: which tethered PTYs are live and which Codex launches they host.
    pub launches: crate::launch::LaunchRegistry,
}

/// child.kill() alone can leave the shell alive (observed orphan zsh after
/// tab close) — SIGKILL the whole process group so the shell and anything it
/// spawned die together.
fn kill_session(s: &mut PtySession) {
    // Windows has no process groups to signal; child.kill() alone is what we
    // get until the Windows port wires up a Job Object (Phase 13).
    #[cfg(unix)]
    if let Some(pid) = s.child.process_id() {
        unsafe {
            libc::killpg(pid as i32, libc::SIGKILL);
        }
    }
    let _ = s.child.kill();
}

/// Kill, then reap on a thread of its own. portable-pty's `kill()` usually
/// reaps first (SIGHUP, then `try_wait` 5x over 200 ms); this covers a child
/// that outlives that grace. `wait` must never run on a command thread:
/// `pty_kill` is sync, and Plan 017 traced an app-wide freeze to blocking
/// calls there.
fn kill_and_reap(sessions: Vec<Arc<Mutex<PtySession>>>) {
    for s in &sessions {
        if let Ok(mut session) = s.lock() {
            kill_session(&mut session);
        }
    }
    std::thread::spawn(move || {
        for s in sessions {
            if let Ok(mut session) = s.lock() {
                let _ = session.child.wait();
            }
        }
    });
}

/// Reap a shell that exited on its own (Plan 069 R1: the real zombie source;
/// a dead tab never released its PTY). Never signals: the shell exited by
/// choice, and `killpg` could take down what it left running. The lock is
/// held only per `try_wait`, so a command that cloned the session just before
/// its removal never waits behind this on the main thread.
// ponytail: gives up after ~5 s; a shell still alive past its PTY's EOF is
// dropped unreaped, as it was before.
fn reap_exited(session: &Mutex<PtySession>) {
    for _ in 0..50 {
        if let Ok(mut s) = session.lock() {
            // Ok(Some) = reaped now; Err = already reaped elsewhere.
            if !matches!(s.child.try_wait(), Ok(None)) {
                return;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

impl PtyManager {
    pub fn live_count(&self) -> usize {
        self.sessions.lock().map(|s| s.len()).unwrap_or(0)
    }

    pub fn kill_all(&self) {
        let drained: Vec<_> = match self.sessions.lock() {
            Ok(mut sessions) => sessions.drain().map(|(_, s)| s).collect(),
            Err(_) => return,
        };
        self.launches.close_all();
        kill_and_reap(drained);
    }
}

/// Expand `~`, then resolve to the real on-disk path. macOS is case-insensitive,
/// so `Desktop/Dev/x` and `Desktop/dev/x` open the same folder but are different
/// SQL keys — panels then split one project into several. Canonicalizing here
/// makes tab cwds agree with the cwd Claude Code hooks report.
/// Falls back to the expanded string when the path doesn't exist (bookmarks may
/// point at folders that are gone).
pub fn canon(p: &str) -> String {
    let expanded = match (p.strip_prefix("~"), crate::home::home()) {
        (Some(rest), Some(home)) => format!("{home}{rest}"),
        _ => p.to_string(),
    };
    std::fs::canonicalize(&expanded)
        .map(|c| c.to_string_lossy().into_owned())
        .unwrap_or(expanded)
}

#[tauri::command]
pub fn canonicalize_cwd(path: String) -> String {
    canon(&path)
}

/// Strict counterpart to `canon`/`canonicalize_cwd`, used only by the Setup
/// launch flow's folder picker. Every other caller (bookmarks, ghost-tab
/// restore, `openTab`'s general spawn path) intentionally keeps `canon`'s
/// silent fall-through — a bookmark pointing at a since-deleted folder must
/// keep working, not start erroring. A freshly-picked project folder has no
/// such excuse: a bad pick here should surface, not silently resolve to
/// whatever `pty_spawn` falls back to when `cwd` isn't a directory.
#[tauri::command]
pub fn validate_project_dir(path: String) -> Result<String, String> {
    let resolved = canon(&path);
    if std::path::Path::new(&resolved).is_dir() {
        Ok(resolved)
    } else {
        Err(format!("\"{path}\" is not a folder Logic Loop can open"))
    }
}

/// `pty_spawn`'s own cwd resolution: same silent-fallback shape as
/// `validate_project_dir`'s doc comment describes, plus a `strict` mode for
/// the same Setup launch flow — the folder was valid at pick time
/// (`validate_project_dir`) but a spawn happens later, on click, and can
/// race a `rm -rf` in between. `strict` is only ever true for that one
/// caller; every other `pty_spawn` caller passes `false` and keeps landing
/// wherever the shell's own default cwd is when the folder is gone.
fn resolve_spawn_cwd(cwd: Option<String>, strict: bool) -> Result<Option<String>, String> {
    let Some(c) = cwd.map(|c| canon(&c)) else { return Ok(None) };
    if std::path::Path::new(&c).is_dir() {
        Ok(Some(c))
    } else if strict {
        Err(format!("\"{c}\" is not a folder Logic Loop can open"))
    } else {
        Ok(None)
    }
}

/// Stable project key: the nearest enclosing git repo root, else the dir itself.
/// `cd src-tauri && claude` must file against the same project as `claude` from
/// the repo root — keyed on raw cwd they are two projects, and every panel then
/// shows a partial view. `.git` is checked with `exists` so worktrees and
/// submodules (where `.git` is a file, not a dir) resolve too.
/// The walk stops at `$HOME`: a dotfiles repo there would otherwise make every
/// non-repo directory collapse into one giant "project" — silent and total.
pub fn project_key(cwd: &str) -> String {
    let resolved = canon(cwd);
    let home = crate::home::home().map(|h| canon(&h)).unwrap_or_default();
    let mut dir = std::path::Path::new(&resolved);
    loop {
        if !home.is_empty() && dir.as_os_str() == home.as_str() {
            return resolved;
        }
        if dir.join(".git").exists() {
            return dir.to_string_lossy().into_owned();
        }
        match dir.parent() {
            Some(parent) => dir = parent,
            None => return resolved, // not in a repo: the dir is its own project
        }
    }
}

/// True when `cwd` has its own `.git` at or above it without crossing `$HOME`
/// to find one — the exact same walk/boundary as `project_key`, kept as a
/// separate bool-returning check because the git_* commands below need a
/// yes/no gate, not a key string. Found necessary 2026-09-12: a stray,
/// unintended `~/.git` (empty, no commits, origin unknown — not created by
/// this codebase, `git init` doesn't appear anywhere in it) meant `git -C
/// <cwd> ...` for a project with no `.git` of its own silently walked all the
/// way up to `$HOME` and operated on the user's entire home directory —
/// `git_untracked_files`'s `--untracked-files=all` enumerating every
/// untracked file under `~` is what actually produced the ~31s stall this
/// file's `spawn_blocking` fix (`plans/017-fix-extractor-freeze.md`) was
/// built to get off the main thread; without this guard, moving the same
/// call to a background thread would have simply moved a very slow
/// unintended operation there instead of removing it. `project_key` already
/// refuses to attribute a project to `$HOME`'s own repo for exactly this
/// reason — every git_* command must refuse to *run against* it too.
pub(crate) fn has_own_repo(cwd: &str) -> bool {
    let resolved = canon(cwd);
    let home = crate::home::home().map(|h| canon(&h)).unwrap_or_default();
    let mut dir = std::path::Path::new(&resolved);
    loop {
        if !home.is_empty() && dir.as_os_str() == home.as_str() {
            return false;
        }
        if dir.join(".git").exists() {
            return true;
        }
        match dir.parent() {
            Some(parent) => dir = parent,
            None => return false,
        }
    }
}

#[tauri::command]
pub fn project_key_of(path: String) -> String {
    project_key(&path)
}

/// A resume session id reaches a shell `-c` argument as a raw string
/// (`claude --resume <sid>; exec <shell> -l`) — anything outside this set
/// could break out into arbitrary shell execution. Session ids are UUIDs we
/// stored ourselves, so a reject here means something is wrong upstream, not
/// a hostile id to sanitize around.
fn valid_resume_id(sid: &str) -> bool {
    !sid.is_empty() && sid.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Closed set of resume commands, one per adapter that supports it. `agent`
/// is the same marker `ingest.rs` stamps from `X-Logic-Loop-Agent` (persisted
/// alongside the session binding — see `repo.ts`'s `upsertSessionBinding`).
/// Absent or unrecognized values fall back to Claude's syntax, matching the
/// pre-adapter behavior every existing binding already relies on. Never
/// accept an arbitrary command string here — `sid` is still the only
/// variable part, and `valid_resume_id` remains the shell-injection boundary
/// at the call site.
fn resume_command(agent: Option<&str>, sid: &str, shell: &str, codex_launch: &str) -> String {
    match agent {
        Some("codex") => format!("{codex_launch}codex --no-daemon resume {sid}; exec {shell} -l"),
        Some("antigravity") => format!("agy --conversation {sid}; exec {shell} -l"),
        Some("pi") => format!("pi --session {sid}; exec {shell} -l"),
        // `opencode`'s default (TUI) command accepts `-s <id>` directly,
        // unlike `run`'s non-interactive one-shot mode used for this
        // adapter's live spike (Plan 038 Part 2 Step 1) — confirmed via
        // `opencode --help`'s top-level options, not yet live-verified for
        // the interactive TUI path specifically (see docs/TESTING.md).
        Some("opencode") => format!("opencode -s {sid}; exec {shell} -l"),
        // Unlike codex/antigravity/pi, `dsh` is npx-first in practice (Plan
        // 027: no global install found on a real dev machine) — using a
        // bare `dsh` here would silently fall through to a plain shell for
        // most users. `npx --yes` is the invocation plans/027/028 proved
        // actually works with no global install.
        Some("deepseek") => format!(
            "npx --yes @deepseek-ai/dsh --profile logic-loop --resume {sid}; exec {shell} -l"
        ),
        _ => format!("claude --resume {sid}; exec {shell} -l"),
    }
}

/// Tab ids reach a shell command line inside the Codex launch prefix; they are
/// UUIDs we minted, so anything else just launches untracked.
fn valid_tab_id(tab_id: &str) -> bool {
    (1..=64).contains(&tab_id.len()) && tab_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// Setup (`codex --no-daemon`) and a fan-out `cmd` whose first word is `codex`.
fn is_codex_command(cmd: &str) -> bool {
    cmd.split_whitespace().next() == Some("codex")
}

/// Plan 045: register a launch for (`tab_id`, `pty`) in-process and return the
/// `LOGIC_LOOP_TAB_ID=<tab>:<launch> ` prefix for that one command. It is a
/// prefix, never `cmd.env`, so the shell that outlives Codex (and any Claude
/// run in it later) keeps the plain tether. Empty = untracked (fail open).
fn codex_launch_prefix(reg: &crate::launch::LaunchRegistry, tab_id: Option<&str>, pty: u32) -> String {
    let Some(tab) = tab_id.filter(|t| valid_tab_id(t)) else { return String::new() };
    match crate::launch::new_launch_id() {
        Some(id) if reg.register(tab, pty, &id) => format!("LOGIC_LOOP_TAB_ID={tab}:{id} "),
        _ => String::new(),
    }
}

/// Owns `writer` on a dedicated thread and drains `Vec<u8>` chunks off an
/// unbounded FIFO channel, calling `write_all` for each in receive order.
/// The returned sender is the only way callers touch the writer: sending
/// never blocks on the child's own I/O (that's the thread's problem alone),
/// and because there is exactly one draining thread, write order always
/// matches send order regardless of how many callers send concurrently.
/// The thread exits cleanly once every sender is dropped (channel
/// disconnects) or once a write errors (dead child/closed pty).
fn spawn_ordered_writer(mut writer: Box<dyn Write + Send>) -> mpsc::Sender<Vec<u8>> {
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        while let Ok(chunk) = rx.recv() {
            if writer.write_all(&chunk).is_err() {
                break;
            }
        }
    });
    tx
}

/// Plan 044: Codex 0.157 auto-starts a shared app-server daemon and runs hooks
/// in *its* environment, so a bare `codex` typed in a tab reports whichever
/// tab first started the daemon. zsh tabs route startup through these
/// app-owned files: each sources the user's own, then `.zshrc` hands ZDOTDIR
/// back (their `.zlogin` and child shells run as normal) and defines `codex`
/// to add `--no-daemon` once, so hooks inherit this tab's tether. No user
/// dotfile, PATH, or Codex config is touched.
const ZSH_FILES: [(&str, &str); 4] = [
    (
        ".zshenv",
        "# Logic Loop (Plan 044). A user .zshenv may move ZDOTDIR; keep that answer.\n\
         _ll_zd=$ZDOTDIR; ZDOTDIR=$LOGIC_LOOP_USER_ZDOTDIR\n\
         [[ -f $ZDOTDIR/.zshenv ]] && builtin source $ZDOTDIR/.zshenv\n\
         LOGIC_LOOP_USER_ZDOTDIR=$ZDOTDIR; ZDOTDIR=$_ll_zd; unset _ll_zd\n\
         # Plan 055: tab-only Claude hooks ride in as --settings while that file\n\
         # exists. Here, not .zshrc, so the `-c` resume shell has it too; a\n\
         # user's own `claude` function wins.\n\
         (( $+functions[claude] )) || function claude {\n\
           local _ll_s=$HOME/.context-terminal/claude-settings.json\n\
           if [[ -f $_ll_s ]] && (( ! ${@[(Ie)--settings]} )); then\n\
             command claude --settings $_ll_s \"$@\"\n\
           else\n\
             command claude \"$@\"\n\
           fi\n\
         }\n",
    ),
    (
        ".zprofile",
        "# Logic Loop (Plan 044)\n\
         _ll_zd=$ZDOTDIR; ZDOTDIR=$LOGIC_LOOP_USER_ZDOTDIR\n\
         [[ -f $ZDOTDIR/.zprofile ]] && builtin source $ZDOTDIR/.zprofile\n\
         ZDOTDIR=$_ll_zd; unset _ll_zd\n",
    ),
    (
        ".zshrc",
        concat!(
        "# Logic Loop (Plan 044). Repoint HISTFILE only if /etc/zshrc aimed it here.\n\
         _ll_zd=$ZDOTDIR; ZDOTDIR=$LOGIC_LOOP_USER_ZDOTDIR\n\
         [[ $HISTFILE == $_ll_zd/* ]] && HISTFILE=$ZDOTDIR/.zsh_history; unset _ll_zd\n\
         [[ -f $ZDOTDIR/.zshrc ]] && builtin source $ZDOTDIR/.zshrc\n\
         # A user's own `codex` alias or function wins (see docs/LANDMINES.md);\n\
         # `function` form so an alias can't mangle this definition.\n",
        // Plan 045: each run registers a launch for this tab's PTY and carries
        // it only into the Codex child as `<tab>:<launch>`. An id already in
        // the tether (Setup's typed command, registered by Rust) or an
        // untethered shell passes through. Any failure launches untracked.
        r#"(( $+functions[codex] )) || function codex {
  local -a _ll_a; (( ${@[(Ie)--no-daemon]} )) || _ll_a=(--no-daemon)
  local _ll_id= _ll_env=$HOME/.context-terminal/ingest.env
  [[ -n $LOGIC_LOOP_TAB_ID && $LOGIC_LOOP_TAB_ID != *:* && -n $LOGIC_LOOP_PTY_GEN ]] && _ll_id=$(uuidgen 2>/dev/null)
  if [[ -n $_ll_id ]] && ( . $_ll_env && curl -sf -m 1 -H "Authorization: Bearer $CT_TOKEN" --data-binary "{\"tab_id\":\"$LOGIC_LOOP_TAB_ID\",\"pty_gen\":\"$LOGIC_LOOP_PTY_GEN\",\"launch_id\":\"$_ll_id\"}" "http://127.0.0.1:$CT_PORT/launch" ) >/dev/null 2>&1; then
    { LOGIC_LOOP_TAB_ID=$LOGIC_LOOP_TAB_ID:$_ll_id command codex $_ll_a "$@" } always {
      ( . $_ll_env && curl -sf -m 1 -H "Authorization: Bearer $CT_TOKEN" --data-binary "{\"launch_id\":\"$_ll_id\"}" "http://127.0.0.1:$CT_PORT/launch/end" ) >/dev/null 2>&1
    }
  else
    command codex $_ll_a "$@"
  fi
}
# macOS resolves `Codex` to the CLI too, but zsh functions are case-sensitive.
# Route that spelling through the same launch registration and isolation.
(( $+functions[Codex] || $+aliases[Codex] )) || function Codex { codex "$@" }
"#
        ),
    ),
    (
        // Only reached by the non-interactive `-c` resume shell; interactive
        // shells read the user's own .zlogin once .zshrc restored ZDOTDIR.
        ".zlogin",
        "# Logic Loop (Plan 044)\n\
         _ll_zd=$ZDOTDIR; ZDOTDIR=$LOGIC_LOOP_USER_ZDOTDIR\n\
         [[ -f $ZDOTDIR/.zlogin ]] && builtin source $ZDOTDIR/.zlogin\n\
         ZDOTDIR=$_ll_zd; unset _ll_zd\n",
    ),
];

/// Writes the zsh integration under `<home>/.context-terminal/zsh`. None on
/// any failure: the tab then spawns a plain zsh (fail open, invariant #2).
fn write_zsh_integration(home: &std::path::Path) -> Option<std::path::PathBuf> {
    let dir = home.join(".context-terminal/zsh");
    std::fs::create_dir_all(&dir).ok()?;
    for (name, body) in ZSH_FILES {
        let path = dir.join(name);
        if std::fs::read_to_string(&path).ok().as_deref() == Some(body) {
            continue;
        }
        // tmp + rename: fan-out spawns several tabs at once, and no zsh may
        // source a half-written file.
        let tmp = dir.join(format!("{name}.{:?}.tmp", std::thread::current().id()));
        std::fs::write(&tmp, body).ok()?;
        std::fs::rename(&tmp, &path).ok()?;
    }
    Some(dir)
}

// Each param is a flat named field on the JS `invoke("pty_spawn", {...})`
// call site (Tauri's command convention) — bundling them into a struct would
// mean every caller nests its args under one key, an unrelated-to-this-phase
// rewrite of every existing pty_spawn call site.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn pty_spawn(
    app: AppHandle,
    state: State<'_, PtyManager>,
    cwd: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
    tab_id: Option<String>,
    resume_session: Option<String>,
    resume_agent: Option<String>,
    launch_cmd: Option<String>,
    // Setup's launch flow only (invariant carve-out documented on
    // `validate_project_dir`): a folder picked, then deleted before Start is
    // clicked, must surface an error instead of silently landing the new
    // session somewhere else. Every other caller (bookmarks, ghost-tab
    // restore, fan-out, `openTab`'s general path) omits this and keeps the
    // existing silent fallback — a bookmark pointing at a since-deleted
    // folder must keep working.
    strict_cwd: Option<bool>,
) -> Result<u32, String> {
    let cwd = resolve_spawn_cwd(cwd, strict_cwd.unwrap_or(false))?;
    // Plan 045: reserved before anything is built, so the shell can be told
    // its PTY id and launches can be registered against it before they run.
    // A failed spawn burns one id; ids only need to be unique.
    let id = state.next_id.fetch_add(1, Ordering::SeqCst);
    if let Some(tab_id) = &tab_id {
        state.launches.pty_opened(id, tab_id);
    }
    let spawn_failed = |e: String| {
        state.launches.pty_closed(id);
        e
    };

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: rows.unwrap_or(24),
            cols: cols.unwrap_or(80),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| spawn_failed(e.to_string()))?;

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let mut cmd = CommandBuilder::new(&shell);
    cmd.arg("-l");
    // Fail open (invariant #2): an invalid id is silently dropped rather than
    // failing the whole spawn — same UX shape as today's blank restart. A
    // `claude` that isn't on PATH, or a session that can't resume, still
    // falls through to an interactive shell via the trailing `exec`.
    if let Some(sid) = resume_session.filter(|s| valid_resume_id(s)) {
        let codex_launch = if resume_agent.as_deref() == Some("codex") {
            codex_launch_prefix(&state.launches, tab_id.as_deref(), id)
        } else {
            String::new()
        };
        cmd.arg("-c");
        cmd.arg(resume_command(resume_agent.as_deref(), &sid, &shell, &codex_launch));
    }
    cmd.env("TERM", "xterm-256color");
    // Tab tether: hooks inherit this and echo it back, so session→tab binding
    // is exact instead of guessed from cwd (two tabs on one repo bound wrong).
    if let Some(tab_id) = &tab_id {
        cmd.env("LOGIC_LOOP_TAB_ID", tab_id);
        // The zsh wrapper registers launches as (tab, PTY id).
        cmd.env("LOGIC_LOOP_PTY_GEN", id.to_string());
    }
    // ponytail: zsh only (macOS default); bash/fish tabs keep bare `codex` unbound.
    if std::path::Path::new(&shell).file_name().is_some_and(|n| n == "zsh") {
        if let Some(home) = crate::home::home() {
            if let Some(dir) = write_zsh_integration(std::path::Path::new(&home)) {
                let user_zdotdir = std::env::var("ZDOTDIR").ok().filter(|z| !z.is_empty()).unwrap_or(home);
                cmd.env("LOGIC_LOOP_USER_ZDOTDIR", user_zdotdir);
                cmd.env("ZDOTDIR", dir);
            }
        }
    }
    if let Some(cwd) = cwd {
        cmd.cwd(cwd);
    }

    let child = pair.slave.spawn_command(cmd).map_err(|e| spawn_failed(e.to_string()))?;
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader().map_err(|e| spawn_failed(e.to_string()))?;
    let writer = pair.master.take_writer().map_err(|e| spawn_failed(e.to_string()))?;
    let writer_tx = spawn_ordered_writer(writer);

    // Fan-out launch command (invariant #4, reworded 2026-08-15): written
    // once here, before the session is stored or the id is returned to JS —
    // spawn-time process configuration, not a write into an already-running
    // PTY. No Tauri command exists to repeat this after the fact, and none
    // should be added; that structural gap is the enforcement, not this
    // being called carefully. Fail open: a bad command just errors inside
    // the shell like a mistyped one would.
    if let Some(c) = launch_cmd.filter(|c| !c.is_empty()) {
        // Plan 045: a Codex launch carries its registered id; the zsh wrapper
        // sees the `:` and passes it through instead of adding a second one.
        let codex_launch = if is_codex_command(&c) {
            codex_launch_prefix(&state.launches, tab_id.as_deref(), id)
        } else {
            String::new()
        };
        let _ = writer_tx.send(format!("{codex_launch}{c}\n").into_bytes());
    }

    state.sessions.lock().map_err(|e| spawn_failed(e.to_string()))?.insert(
        id,
        Arc::new(Mutex::new(PtySession {
            master: pair.master,
            child,
            writer_tx,
        })),
    );

    // Reader thread: stream output as base64 chunks; on EOF emit exit event.
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let data = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                    let _ = app.emit(&format!("pty://output/{id}"), data);
                }
            }
        }
        let manager = app.state::<PtyManager>();
        manager.launches.pty_closed(id);
        // A killed session is already gone from the map; this is the one
        // that exited by itself.
        let exited = manager.sessions.lock().ok().and_then(|mut s| s.remove(&id));
        let _ = app.emit(&format!("pty://exit/{id}"), ());
        if let Some(session) = exited {
            reap_exited(&session);
        }
    });

    Ok(id)
}

/// Clone the session's Arc under the map lock, then drop it immediately —
/// I/O (write/resize/kill) happens against the per-session lock only, so one
/// stalled tab's blocking syscall can't freeze every other tab's commands.
fn get_session(state: &State<'_, PtyManager>, id: u32) -> Result<Arc<Mutex<PtySession>>, String> {
    state
        .sessions
        .lock()
        .map_err(|e| e.to_string())?
        .get(&id)
        .cloned()
        .ok_or_else(|| "no such session".to_string())
}

#[tauri::command]
pub fn pty_write(state: State<'_, PtyManager>, id: u32, data: String) -> Result<(), String> {
    let session = get_session(&state, id)?;
    let session = session.lock().map_err(|e| e.to_string())?;
    // Queues onto the writer thread; never calls write_all here, so a
    // stalled child can't block this (or any other tab's) command dispatch.
    session
        .writer_tx
        .send(data.into_bytes())
        .map_err(|_| "pty session writer closed".to_string())
}

#[tauri::command]
pub fn pty_resize(state: State<'_, PtyManager>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let session = get_session(&state, id)?;
    let session = session.lock().map_err(|e| e.to_string())?;
    session
        .master
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pty_kill(state: State<'_, PtyManager>, id: u32) -> Result<(), String> {
    state.launches.pty_closed(id);
    let removed = state.sessions.lock().map_err(|e| e.to_string())?.remove(&id);
    if let Some(session) = removed {
        kill_and_reap(vec![session]);
    }
    Ok(())
}

#[tauri::command]
pub fn pty_live_count(state: State<'_, PtyManager>) -> usize {
    state.live_count()
}

/// Frontend calls this on load: after a webview crash/reload the old tabs'
/// PTYs are unreachable — reap them all before spawning fresh ones.
#[tauri::command]
pub fn pty_kill_all(state: State<'_, PtyManager>) {
    state.kill_all();
}

#[derive(serde::Serialize)]
pub struct Commit {
    pub hash: String,
    pub ts: i64,
    pub subject: String,
}

/// Recent git commits for a project dir. Not ANSI parsing — plain
/// machine-format subprocess output. Empty vec if not a repo / no git.
#[tauri::command]
pub async fn git_log(cwd: String, limit: Option<u32>) -> Vec<Commit> {
    spawn_blocking_or_default(move || git_log_blocking(cwd, limit)).await
}

fn git_log_blocking(cwd: String, limit: Option<u32>) -> Vec<Commit> {
    if !has_own_repo(&cwd) {
        return vec![];
    }
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(&cwd)
        .arg("log")
        .arg(format!("-n{}", limit.unwrap_or(20)))
        .arg("--pretty=format:%h%x09%ct%x09%s")
        .output();
    let Ok(out) = out else { return vec![] };
    if !out.status.success() {
        return vec![];
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| {
            let mut parts = l.splitn(3, '\t');
            Some(Commit {
                hash: parts.next()?.to_string(),
                ts: parts.next()?.parse().ok()?,
                subject: parts.next()?.to_string(),
            })
        })
        .collect()
}

/// Local branch names only — no remotes, no fetch (first-cut existing-branch
/// picker, Phase 9). Empty vec if not a repo / no git, same fail-open shape
/// as `git_log`.
#[tauri::command]
pub async fn git_branches(cwd: String) -> Vec<String> {
    spawn_blocking_or_default(move || git_branches_blocking(cwd)).await
}

fn git_branches_blocking(cwd: String) -> Vec<String> {
    if !has_own_repo(&cwd) {
        return vec![];
    }
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(&cwd)
        .arg("branch")
        .arg("--format=%(refname:short)")
        .output();
    let Ok(out) = out else { return vec![] };
    if !out.status.success() {
        return vec![];
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| l.to_string())
        .collect()
}

/// `new_branch: true` creates `branch` from the repo's current HEAD at
/// `path`; `false` checks out an existing `branch` into the new worktree.
/// This is a foreground, user-triggered action (invariant #2's carve-out) —
/// failures surface git's real stderr rather than being swallowed.
#[tauri::command]
pub async fn git_worktree_add(
    repo_cwd: String,
    path: String,
    branch: String,
    new_branch: bool,
) -> Result<(), String> {
    spawn_blocking_result("git_worktree_add", move || {
        git_worktree_add_blocking(repo_cwd, path, branch, new_branch)
    })
    .await
}

fn git_worktree_add_blocking(repo_cwd: String, path: String, branch: String, new_branch: bool) -> Result<(), String> {
    if !has_own_repo(&repo_cwd) {
        return Err("not a git repository".into());
    }
    if let Some(parent) = std::path::Path::new(&path).parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C").arg(&repo_cwd).arg("worktree").arg("add");
    if new_branch {
        cmd.arg("-b").arg(&branch).arg(&path);
    } else {
        cmd.arg(&path).arg(&branch);
    }
    let out = cmd.output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// `force` only ever set by the caller after an explicit second confirm on a
/// dirty worktree — never defaulted true silently.
#[tauri::command]
pub async fn git_worktree_remove(repo_cwd: String, path: String, force: bool) -> Result<(), String> {
    spawn_blocking_result("git_worktree_remove", move || {
        git_worktree_remove_blocking(repo_cwd, path, force)
    })
    .await
}

fn git_worktree_remove_blocking(repo_cwd: String, path: String, force: bool) -> Result<(), String> {
    if !has_own_repo(&repo_cwd) {
        return Err("not a git repository".into());
    }
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C").arg(&repo_cwd).arg("worktree").arg("remove");
    if force {
        cmd.arg("--force");
    }
    cmd.arg(&path);
    let out = cmd.output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

#[tauri::command]
pub async fn git_current_branch(cwd: String) -> Result<String, String> {
    spawn_blocking_result("git_current_branch", move || git_current_branch_blocking(cwd)).await
}

fn git_current_branch_blocking(cwd: String) -> Result<String, String> {
    if !has_own_repo(&cwd) {
        return Err("not a git repository".into());
    }
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(&cwd)
        .arg("rev-parse")
        .arg("--abbrev-ref")
        .arg("HEAD")
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Tracked-file dirty check (staged or modified), no untracked files —
/// gates whether the Commit & Push footer is active at all.
#[tauri::command]
pub async fn git_has_changes(cwd: String) -> bool {
    spawn_blocking_or_default(move || git_has_changes_blocking(cwd)).await
}

fn git_has_changes_blocking(cwd: String) -> bool {
    if !has_own_repo(&cwd) {
        return false;
    }
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(&cwd)
        .arg("status")
        .arg("--porcelain")
        .arg("--untracked-files=no")
        .output();
    match out {
        Ok(o) if o.status.success() => !o.stdout.is_empty(),
        _ => false,
    }
}

#[tauri::command]
pub async fn git_add_u(cwd: String) -> Result<(), String> {
    spawn_blocking_result("git_add_u", move || git_add_u_blocking(cwd)).await
}

fn git_add_u_blocking(cwd: String) -> Result<(), String> {
    if !has_own_repo(&cwd) {
        return Err("not a git repository".into());
    }
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(&cwd)
        .arg("add")
        .arg("-u")
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// New files `git add -u` never stages — the Commit & Push footer surfaces
/// these so a commit doesn't silently ship a message describing a file it
/// never actually included (see CLAUDE.md landmines, 2026-08-27).
#[tauri::command]
pub async fn git_untracked_files(cwd: String) -> Vec<String> {
    spawn_blocking_or_default(move || git_untracked_files_blocking(cwd)).await
}

fn git_untracked_files_blocking(cwd: String) -> Vec<String> {
    if !has_own_repo(&cwd) {
        return Vec::new();
    }
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(&cwd)
        .arg("status")
        .arg("--porcelain")
        .arg("--untracked-files=all")
        .output();
    match out {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout)
            .lines()
            .filter_map(|l| l.strip_prefix("?? ").map(|s| s.trim().to_string()))
            .collect(),
        _ => Vec::new(),
    }
}

/// Opt-in counterpart to `git_add_u` — stages untracked files too. Only
/// called when the user has explicitly acknowledged the untracked-files
/// warning in the footer.
#[tauri::command]
pub async fn git_add_all(cwd: String) -> Result<(), String> {
    spawn_blocking_result("git_add_all", move || git_add_all_blocking(cwd)).await
}

fn git_add_all_blocking(cwd: String) -> Result<(), String> {
    if !has_own_repo(&cwd) {
        return Err("not a git repository".into());
    }
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(&cwd)
        .arg("add")
        .arg("-A")
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

#[tauri::command]
pub async fn git_diff_cached(cwd: String) -> String {
    spawn_blocking_or_default(move || git_diff_cached_blocking(cwd)).await
}

fn git_diff_cached_blocking(cwd: String) -> String {
    git_diff_blocking(&cwd, "--cached")
}

/// Plan 063: everything uncommitted (staged + unstaged) for the diff pop-out.
/// `""` in a repo with no commits yet — `pickDiff` then uses the staged diff.
#[tauri::command]
pub async fn git_diff_head(cwd: String) -> String {
    spawn_blocking_or_default(move || git_diff_blocking(&cwd, "HEAD")).await
}

fn git_diff_blocking(cwd: &str, against: &str) -> String {
    if !has_own_repo(cwd) {
        return String::new();
    }
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(cwd)
        .arg("diff")
        .arg(against)
        .output();
    match out {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).into_owned(),
        _ => String::new(),
    }
}

/// Plan 063: a new file's text for the diff pop-out, or `""`. `path` is
/// agent-reported, so it must resolve inside `cwd` (`resolve_inside`), and
/// git must call it untracked *and not ignored* — `.env`-style secrets an
/// agent wrote never reach the screen. Passed to git relative to the root
/// (no Windows `\\?\` prefix) with literal pathspecs (`:(glob)*` is a name).
#[tauri::command]
pub async fn git_new_file(cwd: String, path: String) -> String {
    spawn_blocking_or_default(move || git_new_file_blocking(&cwd, &path)).await
}

fn git_new_file_blocking(cwd: &str, path: &str) -> String {
    if !has_own_repo(cwd) {
        return String::new();
    }
    let (Ok(root), Ok(target)) = (std::fs::canonicalize(cwd), resolve_inside(cwd, Some(path))) else {
        return String::new();
    };
    let Ok(rel) = target.strip_prefix(&root) else {
        return String::new();
    };
    let untracked = std::process::Command::new("git")
        .arg("--literal-pathspecs")
        .arg("-C")
        .arg(&root)
        .args(["ls-files", "--others", "--exclude-standard", "--"])
        .arg(rel)
        .output()
        .is_ok_and(|o| o.status.success() && !o.stdout.is_empty());
    let small = std::fs::metadata(&target).is_ok_and(|m| m.len() <= crate::markdown::MAX_BYTES);
    if !untracked || !small {
        return String::new();
    }
    crate::markdown::read_text(&target).unwrap_or_default()
}

/// Plan 061: open a file, or the project folder when `path` is `None`, in the
/// user's editor. `path` comes off Accomplished rows, i.e. agent-reported and
/// untrusted: it must resolve (symlinks and `..` followed) to a regular file
/// inside `cwd`. Never the default handler — on macOS that executes
/// `.command`/`.app` targets — always the named editor app.
#[tauri::command]
pub async fn open_in_editor(
    app: AppHandle,
    cwd: String,
    path: Option<String>,
    editor: String,
) -> Result<(), String> {
    spawn_blocking_result("open_in_editor", move || {
        if editor.trim().is_empty() {
            return Err("no editor set".into());
        }
        let target = resolve_inside(&cwd, path.as_deref())?;
        launch_editor(&app, &editor, &target)
    })
    .await
}

pub(crate) fn resolve_inside(cwd: &str, path: Option<&str>) -> Result<std::path::PathBuf, String> {
    let root = std::fs::canonicalize(cwd).map_err(|e| format!("project folder: {e}"))?;
    let Some(path) = path else {
        return if root.is_dir() {
            Ok(root)
        } else {
            Err("project folder is not a directory".into())
        };
    };
    // join() with an absolute path replaces root, so both forms land here
    let target = std::fs::canonicalize(root.join(path)).map_err(|e| format!("{path}: {e}"))?;
    if !target.starts_with(&root) {
        return Err("outside this project".into());
    }
    if !target.is_file() {
        return Err("not a file".into());
    }
    Ok(target)
}

// `open -a` waits for its exit status, so a missing app surfaces as an error;
// the opener plugin spawns detached and would swallow it. argv only, no shell.
#[cfg(target_os = "macos")]
fn launch_editor(_app: &AppHandle, editor: &str, target: &std::path::Path) -> Result<(), String> {
    let out = std::process::Command::new("open")
        .arg("-a")
        .arg(editor)
        .arg(target)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

// ponytail: unverified until the Phase 13 Windows port (ROADMAP gap table).
#[cfg(not(target_os = "macos"))]
fn launch_editor(app: &AppHandle, editor: &str, target: &std::path::Path) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(target.to_string_lossy(), Some(editor))
        .map_err(|e| e.to_string())
}

/// Message reaches git as a real subprocess argument (`Command::arg`), never
/// through a shell string — no injection surface even though the content is
/// LLM-generated from repo data.
#[tauri::command]
pub async fn git_commit(cwd: String, message: String) -> Result<(), String> {
    spawn_blocking_result("git_commit", move || git_commit_blocking(cwd, message)).await
}

fn git_commit_blocking(cwd: String, message: String) -> Result<(), String> {
    if !has_own_repo(&cwd) {
        return Err("not a git repository".into());
    }
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(&cwd)
        .arg("commit")
        .arg("-m")
        .arg(&message)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Distinct from `git_worktree_add`'s `-b` — same underlying git flag, kept
/// as two commands so the two flows are never confused in review.
#[tauri::command]
pub async fn git_create_branch(cwd: String, branch: String) -> Result<(), String> {
    spawn_blocking_result("git_create_branch", move || git_create_branch_blocking(cwd, branch)).await
}

fn git_create_branch_blocking(cwd: String, branch: String) -> Result<(), String> {
    if !has_own_repo(&cwd) {
        return Err("not a git repository".into());
    }
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(&cwd)
        .arg("checkout")
        .arg("-b")
        .arg(&branch)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Checkout of an *existing* branch — the return half of the footer's
/// wip-branch flow, which checks out `git_create_branch`'s new branch
/// in-place in the tab's live working directory and must switch back
/// afterward rather than stranding the tab on the wip branch.
#[tauri::command]
pub async fn git_checkout(cwd: String, branch: String) -> Result<(), String> {
    spawn_blocking_result("git_checkout", move || git_checkout_blocking(cwd, branch)).await
}

fn git_checkout_blocking(cwd: String, branch: String) -> Result<(), String> {
    if !has_own_repo(&cwd) {
        return Err("not a git repository".into());
    }
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(&cwd)
        .arg("checkout")
        .arg(&branch)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Never a force-push — a rejected (diverged) push surfaces git's real error
/// to the caller, no auto-rebase/auto-pull/silent retry-with-force.
#[tauri::command]
pub async fn git_push(cwd: String, branch: String, set_upstream: bool) -> Result<(), String> {
    spawn_blocking_result("git_push", move || git_push_blocking(cwd, branch, set_upstream)).await
}

fn git_push_blocking(cwd: String, branch: String, set_upstream: bool) -> Result<(), String> {
    if !has_own_repo(&cwd) {
        return Err("not a git repository".into());
    }
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C").arg(&cwd).arg("push");
    if set_upstream {
        cmd.arg("-u").arg("origin").arg(&branch);
    } else {
        cmd.arg("origin").arg(&branch);
    }
    let out = cmd.output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// A GUI-launched app's PATH doesn't include Homebrew (`/opt/homebrew/bin`
/// on Apple Silicon, `/usr/local/bin` on Intel) — `gh` resolves fine from a
/// terminal but ENOENTs ("No such file or directory") when Logic Loop is
/// launched from Finder/Dock. Check the common install locations before
/// falling back to bare `"gh"` (still works if PATH happens to have it).
fn gh_binary() -> String {
    for candidate in ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"] {
        if std::path::Path::new(candidate).exists() {
            return candidate.to_string();
        }
    }
    "gh".to_string()
}

/// Best-effort on top of an already-succeeded push — gh has no `-C` flag
/// (unlike git), so the repo is selected via cwd. Any failure (gh missing,
/// unauthenticated, PR already exists) surfaces as an error string; the
/// caller must not treat it as undoing the commit/push that already landed.
#[tauri::command]
pub async fn git_pr_create(cwd: String, title: String, body: String) -> Result<String, String> {
    spawn_blocking_result("git_pr_create", move || git_pr_create_blocking(cwd, title, body)).await
}

fn git_pr_create_blocking(cwd: String, title: String, body: String) -> Result<String, String> {
    if !has_own_repo(&cwd) {
        return Err("not a git repository".into());
    }
    let out = std::process::Command::new(gh_binary())
        .current_dir(&cwd)
        .arg("pr")
        .arg("create")
        .arg("--title")
        .arg(&title)
        .arg("--body")
        .arg(&body)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        canon, codex_launch_prefix, has_own_repo, is_codex_command, project_key, resolve_inside, resolve_spawn_cwd,
        resume_command, spawn_ordered_writer, valid_resume_id, validate_project_dir, write_zsh_integration,
    };
    use crate::launch::{LaunchRegistry, Verdict};
    use std::io::Write;
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    /// A mock `Write` end for exercising `spawn_ordered_writer` without a
    /// real PTY/child process. `delay_first` simulates a stalled child on
    /// its first write; `fail_after` simulates a dead child by erroring on
    /// a given call index.
    struct RecordingWriter {
        buf: Arc<Mutex<Vec<u8>>>,
        calls: Arc<AtomicUsize>,
        delay_first: Option<Duration>,
        fail_after: Option<usize>,
    }

    impl Write for RecordingWriter {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            let n = self.calls.fetch_add(1, AtomicOrdering::SeqCst);
            if n == 0 {
                if let Some(d) = self.delay_first {
                    std::thread::sleep(d);
                }
            }
            if self.fail_after == Some(n) {
                return Err(std::io::Error::other("boom"));
            }
            self.buf.lock().unwrap().extend_from_slice(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn editor_fixture(name: &str) -> (std::path::PathBuf, std::path::PathBuf) {
        let base = std::env::temp_dir().join(format!("logic-loop-plan061-{name}-{}", std::process::id()));
        let root = base.join("project");
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("sub/a.md"), b"x").unwrap();
        std::fs::write(base.join("outside.md"), b"x").unwrap();
        (base, root)
    }

    #[test]
    fn resolve_inside_accepts_relative_absolute_and_project_root() {
        let (base, root) = editor_fixture("ok");
        let cwd = root.to_string_lossy().into_owned();
        let want_root = std::fs::canonicalize(&root).unwrap();
        let want = want_root.join("sub/a.md");
        let rel = resolve_inside(&cwd, Some("sub/a.md"));
        let abs = resolve_inside(&cwd, Some(&root.join("sub/a.md").to_string_lossy()));
        let none = resolve_inside(&cwd, None);
        std::fs::remove_dir_all(&base).ok();
        assert_eq!(rel.unwrap(), want);
        assert_eq!(abs.unwrap(), want);
        assert_eq!(none.unwrap(), want_root);
    }

    #[test]
    fn resolve_inside_rejects_escape_directory_and_missing() {
        let (base, root) = editor_fixture("bad");
        let cwd = root.to_string_lossy().into_owned();
        let escape = resolve_inside(&cwd, Some("../outside.md"));
        let outside_abs = resolve_inside(&cwd, Some(&base.join("outside.md").to_string_lossy()));
        let dir = resolve_inside(&cwd, Some("sub"));
        let missing = resolve_inside(&cwd, Some("nope.md"));
        std::fs::remove_dir_all(&base).ok();
        assert_eq!(escape.unwrap_err(), "outside this project");
        assert_eq!(outside_abs.unwrap_err(), "outside this project");
        assert_eq!(dir.unwrap_err(), "not a file");
        assert!(missing.is_err());
    }

    #[cfg(unix)]
    #[test]
    fn resolve_inside_rejects_symlink_pointing_outside() {
        let (base, root) = editor_fixture("link");
        std::os::unix::fs::symlink(base.join("outside.md"), root.join("link.md")).unwrap();
        let result = resolve_inside(&root.to_string_lossy(), Some("link.md"));
        std::fs::remove_dir_all(&base).ok();
        assert_eq!(result.unwrap_err(), "outside this project");
    }

    #[test]
    fn validate_project_dir_accepts_a_real_directory() {
        let dir = std::env::temp_dir();
        let resolved = validate_project_dir(dir.to_string_lossy().into_owned()).unwrap();
        assert_eq!(resolved, canon(&dir.to_string_lossy()));
    }

    #[test]
    fn validate_project_dir_rejects_a_missing_path() {
        let missing = std::env::temp_dir().join("logic-loop-plan033-does-not-exist");
        assert!(validate_project_dir(missing.to_string_lossy().into_owned()).is_err());
    }

    #[test]
    fn validate_project_dir_rejects_a_file() {
        let file = std::env::temp_dir().join("logic-loop-plan033-validate-file-test");
        std::fs::write(&file, b"x").unwrap();
        let result = validate_project_dir(file.to_string_lossy().into_owned());
        std::fs::remove_file(&file).ok();
        assert!(result.is_err());
    }

    #[test]
    fn resolve_spawn_cwd_non_strict_silently_drops_a_missing_dir() {
        // Every caller except Setup's launch flow (bookmarks, ghost-tab
        // restore, fan-out) — a since-deleted folder must still spawn a
        // fallback shell, not error.
        let missing = std::env::temp_dir().join("logic-loop-plan033-resolve-missing");
        assert_eq!(resolve_spawn_cwd(Some(missing.to_string_lossy().into_owned()), false), Ok(None));
    }

    #[test]
    fn resolve_spawn_cwd_strict_errors_on_a_missing_dir() {
        // Setup's launch flow: pick a valid folder, delete it, click Start —
        // this is the exact gap Finding 1 (docs/TESTING.md) filed.
        let missing = std::env::temp_dir().join("logic-loop-plan033-resolve-missing-strict");
        assert!(resolve_spawn_cwd(Some(missing.to_string_lossy().into_owned()), true).is_err());
    }

    #[test]
    fn resolve_spawn_cwd_accepts_a_real_directory_in_either_mode() {
        let dir = std::env::temp_dir().to_string_lossy().into_owned();
        let resolved = canon(&dir);
        assert_eq!(resolve_spawn_cwd(Some(dir.clone()), false), Ok(Some(resolved.clone())));
        assert_eq!(resolve_spawn_cwd(Some(dir), true), Ok(Some(resolved)));
    }

    #[test]
    fn resolve_spawn_cwd_passes_through_none() {
        assert_eq!(resolve_spawn_cwd(None, true), Ok(None));
        assert_eq!(resolve_spawn_cwd(None, false), Ok(None));
    }

    #[test]
    fn ordered_writer_preserves_send_order_across_chunks() {
        let buf = Arc::new(Mutex::new(Vec::new()));
        let writer = RecordingWriter {
            buf: buf.clone(),
            calls: Arc::new(AtomicUsize::new(0)),
            delay_first: None,
            fail_after: None,
        };
        let tx = spawn_ordered_writer(Box::new(writer));
        for chunk in ["a", "b", "c", "d", "e"] {
            tx.send(chunk.as_bytes().to_vec()).unwrap();
        }
        for _ in 0..100 {
            if buf.lock().unwrap().len() == 5 {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(*buf.lock().unwrap(), b"abcde", "chunks sent in order must be written in that same order");
    }

    #[test]
    fn ordered_writer_send_does_not_block_while_a_write_is_in_flight() {
        let buf = Arc::new(Mutex::new(Vec::new()));
        let writer = RecordingWriter {
            buf: buf.clone(),
            calls: Arc::new(AtomicUsize::new(0)),
            delay_first: Some(Duration::from_millis(300)),
            fail_after: None,
        };
        let tx = spawn_ordered_writer(Box::new(writer));
        tx.send(b"slow-first-write".to_vec()).unwrap();
        // Give the drain thread a moment to pick this up and start blocking
        // inside write_all before we measure the next send.
        std::thread::sleep(Duration::from_millis(30));
        let start = Instant::now();
        tx.send(b"second-tab-keystroke".to_vec()).unwrap();
        assert!(
            start.elapsed() < Duration::from_millis(100),
            "send must return immediately even while a prior write is stalled: took {:?}",
            start.elapsed()
        );
    }

    #[test]
    fn ordered_writer_thread_exits_after_a_write_error() {
        let buf = Arc::new(Mutex::new(Vec::new()));
        let writer = RecordingWriter {
            buf: buf.clone(),
            calls: Arc::new(AtomicUsize::new(0)),
            delay_first: None,
            fail_after: Some(0),
        };
        let tx = spawn_ordered_writer(Box::new(writer));
        tx.send(b"boom".to_vec()).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        assert!(
            tx.send(b"never written".to_vec()).is_err(),
            "the drain thread must exit (dropping its receiver) once a write fails, \
             so pty_kill is never left waiting on a wedged writer"
        );
        assert!(buf.lock().unwrap().is_empty(), "the failed write must not have appended data");
    }

    #[test]
    fn resume_command_selects_codex_syntax() {
        assert_eq!(
            resume_command(Some("codex"), "abc-123", "/bin/zsh", ""),
            "codex --no-daemon resume abc-123; exec /bin/zsh -l"
        );
    }

    #[test]
    fn resume_command_selects_antigravity_syntax() {
        assert_eq!(
            resume_command(Some("antigravity"), "abc-123", "/bin/zsh", ""),
            "agy --conversation abc-123; exec /bin/zsh -l"
        );
    }

    #[test]
    fn resume_command_selects_pi_syntax() {
        assert_eq!(
            resume_command(Some("pi"), "abc-123", "/bin/zsh", ""),
            "pi --session abc-123; exec /bin/zsh -l"
        );
    }

    #[test]
    fn resume_command_selects_opencode_syntax() {
        assert_eq!(
            resume_command(Some("opencode"), "abc-123", "/bin/zsh", ""),
            "opencode -s abc-123; exec /bin/zsh -l"
        );
    }

    #[test]
    fn resume_command_selects_deepseek_syntax() {
        assert_eq!(
            resume_command(Some("deepseek"), "abc-123", "/bin/zsh", ""),
            "npx --yes @deepseek-ai/dsh --profile logic-loop --resume abc-123; exec /bin/zsh -l"
        );
    }

    #[test]
    fn resume_command_defaults_to_claude_syntax() {
        assert_eq!(
            resume_command(None, "abc-123", "/bin/zsh", ""),
            "claude --resume abc-123; exec /bin/zsh -l"
        );
        assert_eq!(
            resume_command(Some("some-future-agent"), "abc-123", "/bin/zsh", ""),
            "claude --resume abc-123; exec /bin/zsh -l",
            "an unrecognized agent must not be guessed a command, and must not fall through to no resume at all"
        );
    }

    #[test]
    fn resume_id_rejects_shell_metacharacters() {
        // Real ids: a bare UUID.
        assert!(valid_resume_id("0089eaaf-19fa-41d2-8238-13269b9b3ca0"));
        assert!(valid_resume_id("abc123"));
        // Anything that could break out of the `-c` string.
        for bad in [";", "`", "$(", " ", "a;b", "a`b`", "a$(b)", "a b", "a\nb", ""] {
            assert!(!valid_resume_id(bad), "{bad:?} should be rejected");
        }
    }

    #[test]
    // Still gated after the home() helper: the case-fold assertion needs
    // `~/Library` to exist on a case-insensitive filesystem, and where it does
    // not both spellings fall through canon unchanged and compare unequal.
    // macOS-only, not unix in general — Linux is case-sensitive.
    #[cfg(target_os = "macos")]
    fn canon_resolves_case_and_tilde_to_one_key() {
        let _guard = crate::home::lock_env();
        let home = crate::home::home().unwrap();
        // `~` expands, and a case-variant spelling of an existing dir resolves to
        // the same string — that equality is what keeps a project from splitting
        // into several SQL keys.
        assert_eq!(canon("~"), canon(&home));
        assert_eq!(canon(&format!("{home}/Library")), canon(&format!("{home}/library")));
        // Nonexistent paths fall through expanded, never panic.
        assert_eq!(canon("~/definitely-not-a-real-dir-xyz"), format!("{home}/definitely-not-a-real-dir-xyz"));
    }

    #[test]
    fn project_key_collapses_subdirs_to_the_repo_root() {
        let tmp = std::env::temp_dir().join(format!("ll-pk-{}", std::process::id()));
        let sub = tmp.join("src-tauri/src");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(tmp.join(".git")).unwrap();

        let root = canon(tmp.to_str().unwrap());
        // The whole point: repo root and any depth of subdir are ONE key.
        assert_eq!(project_key(tmp.to_str().unwrap()), root);
        assert_eq!(project_key(sub.to_str().unwrap()), root);

        // A worktree/submodule `.git` is a file, not a dir — still a repo root.
        let wt = tmp.join("wt");
        std::fs::create_dir_all(wt.join("inner")).unwrap();
        std::fs::write(wt.join(".git"), "gitdir: /elsewhere\n").unwrap();
        assert_eq!(
            project_key(wt.join("inner").to_str().unwrap()),
            canon(wt.to_str().unwrap())
        );

        std::fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    // Still gated after the home() helper: on Windows `canonicalize` returns a
    // `\\?\` verbatim path for a home that exists but leaves the nonexistent
    // `~/...` case unprefixed, so the $HOME boundary this asserts is never
    // reached and the walk runs to the drive root instead. That is the path
    // half of the Windows port, not the env-var half.
    #[cfg(unix)]
    fn project_key_outside_a_repo_is_the_dir_itself() {
        let _guard = crate::home::lock_env();
        let home = crate::home::home().unwrap();
        // No `.git` anywhere up to `/` → the dir is its own project, no panic
        // and no walk off the end of the tree.
        let key = project_key("/tmp");
        assert!(!key.is_empty());
        // Nonexistent paths fall through canon and still resolve. This also
        // covers the $HOME boundary: the walk stops there rather than adopting
        // a dotfiles repo as the key for everything under home.
        assert_eq!(
            project_key("~/definitely-not-a-real-dir-xyz"),
            format!("{home}/definitely-not-a-real-dir-xyz")
        );
    }

    #[test]
    fn has_own_repo_refuses_a_home_directory_git_it_did_not_create() {
        // Regression test for the 2026-09-12 finding: an unrelated, unintended
        // `~/.git` (empty, no commits — not created by this codebase) meant
        // `git -C <cwd> ...` for a project with no `.git` of its own silently
        // walked up and operated on the whole home directory. A directory with
        // no `.git` anywhere between it and `$HOME` must report false, even
        // when `$HOME` itself has one.
        let _guard = crate::home::lock_env();
        let _restore_env = crate::home::EnvRestore::capture();

        let home = std::env::temp_dir()
            .join(format!("ll-horepo-home-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".git")).unwrap();
        std::env::set_var("HOME", &home);

        // Must live *inside* $HOME to actually exercise the boundary — a
        // scratch dir under /tmp would hit the filesystem root without ever
        // passing through $HOME, proving nothing about the crossing itself.
        let scratch = home.join(format!("ll-horepo-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&scratch);
        std::fs::create_dir_all(&scratch).unwrap();

        assert!(
            !has_own_repo(scratch.to_str().unwrap()),
            "a dir under $HOME, with $HOME's own .git but none of its own, must refuse"
        );

        std::fs::create_dir_all(scratch.join(".git")).unwrap();
        assert!(has_own_repo(scratch.to_str().unwrap()), "its own .git must be honored");

        std::fs::remove_dir_all(&scratch).unwrap();
        std::fs::remove_dir_all(&home).unwrap();
    }

    /// Plan 044: a real interactive zsh through the integration sources the
    /// user's files (including a ZDOTDIR moved by their .zshenv), hands
    /// ZDOTDIR back, and wraps `codex` with exactly one `--no-daemon`.
    #[test]
    fn zsh_integration_wraps_codex_once_and_keeps_user_startup() {
        if !std::path::Path::new("/bin/zsh").exists() {
            return;
        }
        let home = std::env::temp_dir().join(format!("ll-zsh-home-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let cfg = home.join("cfg");
        let bin = home.join("bin");
        std::fs::create_dir_all(&cfg).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(home.join(".zshenv"), "ZDOTDIR=$HOME/cfg\n").unwrap();
        std::fs::write(cfg.join(".zshrc"), "path=($HOME/bin $path)\nalias llmark='echo user-rc'\n").unwrap();
        let fake = bin.join("codex");
        std::fs::write(&fake, "#!/bin/sh\nprintf 'argv:'; printf '[%s]' \"$@\"; echo\n").unwrap();
        std::process::Command::new("chmod").arg("+x").arg(&fake).status().unwrap();
        let dir = write_zsh_integration(&home).expect("integration written");

        let out = std::process::Command::new("/bin/zsh")
            .args(["-l", "-i", "-c"])
            .arg("codex; Codex resume 'capitalized'; Codex --no-daemon resume 'a b'; codex --no-daemon resume 'a b'; llmark; echo zd:$ZDOTDIR; echo hf:$HISTFILE")
            .env_clear()
            .env("HOME", &home)
            .env("PATH", "/usr/bin:/bin")
            .env("ZDOTDIR", &dir)
            .env("LOGIC_LOOP_USER_ZDOTDIR", &home)
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        let lines: Vec<&str> = stdout.lines().collect();
        let cfg = cfg.to_str().unwrap();
        assert!(lines.contains(&"argv:[--no-daemon]"), "bare codex not wrapped: {stdout}");
        assert!(lines.contains(&"argv:[--no-daemon][resume][capitalized]"), "capitalized Codex bypassed isolation: {stdout}");
        assert!(lines.contains(&"argv:[--no-daemon][resume][a b]"), "flag duplicated or args lost: {stdout}");
        assert!(lines.contains(&"user-rc"), "user .zshrc alias missing: {stdout}");
        assert!(lines.contains(&format!("zd:{cfg}").as_str()), "ZDOTDIR not handed back: {stdout}");
        assert!(lines.contains(&format!("hf:{cfg}/.zsh_history").as_str()), "HISTFILE left in app dir: {stdout}");
        let _ = std::fs::remove_dir_all(&home);
    }

    /// Plan 055: `claude` gets `--settings <tab file>` only while that file
    /// exists, once, in both the interactive shell and the `-c` resume shell.
    #[test]
    fn zsh_integration_adds_tab_settings_to_claude_only_in_tab_mode() {
        if !std::path::Path::new("/bin/zsh").exists() {
            return;
        }
        let home = std::env::temp_dir().join(format!("ll-zsh-claude-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let bin = home.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(home.join(".zshrc"), "path=($HOME/bin $path)\n").unwrap();
        std::fs::write(home.join(".zshenv"), "path=($HOME/bin $path)\n").unwrap();
        let fake = bin.join("claude");
        std::fs::write(&fake, "#!/bin/sh\nprintf 'argv:'; printf '[%s]' \"$@\"; echo\n").unwrap();
        std::process::Command::new("chmod").arg("+x").arg(&fake).status().unwrap();
        let dir = write_zsh_integration(&home).expect("integration written");
        let run = |args: &[&str], script: &str| {
            let out = std::process::Command::new("/bin/zsh")
                .args(args)
                .arg(script)
                .env_clear()
                .env("HOME", &home)
                .env("PATH", "/usr/bin:/bin")
                .env("ZDOTDIR", &dir)
                .env("LOGIC_LOOP_USER_ZDOTDIR", &home)
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        let script = "claude --resume abc; claude --settings x.json";
        let global = run(&["-l", "-i", "-c"], script);
        assert!(global.contains("argv:[--resume][abc]\n"), "global mode must not add a flag: {global}");

        let tab_file = home.join(".context-terminal/claude-settings.json");
        std::fs::write(&tab_file, "{}\n").unwrap();
        let tab = tab_file.to_str().unwrap();
        for args in [&["-l", "-i", "-c"][..], &["-l", "-c"][..]] {
            let out = run(args, script);
            assert!(out.contains(&format!("argv:[--settings][{tab}][--resume][abc]\n")), "{args:?}: {out}");
            assert!(out.contains("argv:[--settings][x.json]\n"), "{args:?}: user's --settings kept alone: {out}");
        }
        let _ = std::fs::remove_dir_all(&home);
    }

    /// Plan 045: in-process registration for Setup/fan-out and re-entry.
    #[test]
    fn codex_launch_prefix_registers_for_live_tethered_pty_only() {
        let reg = LaunchRegistry::default();
        reg.pty_opened(4, "tab-a");
        let prefix = codex_launch_prefix(&reg, Some("tab-a"), 4);
        let id = prefix
            .strip_prefix("LOGIC_LOOP_TAB_ID=tab-a:")
            .and_then(|r| r.strip_suffix(' '))
            .expect("prefix shape");
        assert_eq!(reg.verdict("tab-a", id), Verdict::Current, "registered before the command runs");
        assert_eq!(codex_launch_prefix(&reg, None, 4), "", "untethered PTY: untracked");
        assert_eq!(codex_launch_prefix(&reg, Some("tab-a"), 5), "", "dead PTY: untracked");
        assert_eq!(codex_launch_prefix(&reg, Some("tab a;rm"), 4), "", "unsafe tab id never reaches the shell");
        assert_eq!(
            resume_command(Some("codex"), "abc-123", "/bin/zsh", &prefix),
            format!("LOGIC_LOOP_TAB_ID=tab-a:{id} codex --no-daemon resume abc-123; exec /bin/zsh -l")
        );
    }

    #[test]
    fn only_codex_launch_commands_get_a_launch() {
        assert!(is_codex_command("codex --no-daemon"));
        assert!(is_codex_command("  codex"));
        assert!(!is_codex_command("claude"));
        assert!(!is_codex_command("codexx"));
        assert!(!is_codex_command("echo codex"));
    }

    /// Plan 045: the zsh wrapper registers a launch, carries it only into the
    /// Codex child, retires it on exit, passes an already-registered tether
    /// through untouched, and launches untracked when the app is unreachable.
    #[test]
    fn zsh_wrapper_registers_passes_through_and_fails_open() {
        if !std::path::Path::new("/bin/zsh").exists() || !std::path::Path::new("/usr/bin/uuidgen").exists() {
            return;
        }
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen: Arc<Mutex<Vec<String>>> = Arc::default();
        let seen_srv = seen.clone();
        std::thread::spawn(move || {
            use std::io::Read;
            for mut conn in listener.incoming().flatten() {
                let mut buf = [0u8; 4096];
                let n = conn.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let line = req.lines().next().unwrap_or("").to_string();
                let body = req.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
                seen_srv.lock().unwrap().push(format!("{line} {body}"));
                let _ = conn.write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
            }
        });

        let home = std::env::temp_dir().join(format!("ll-zsh-launch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let bin = home.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(home.join(".context-terminal")).unwrap();
        std::fs::write(home.join(".zshrc"), "path=($HOME/bin $path)\n").unwrap();
        let fake = bin.join("codex");
        std::fs::write(&fake, "#!/bin/sh\necho \"tether:$LOGIC_LOOP_TAB_ID\"\n").unwrap();
        std::process::Command::new("chmod").arg("+x").arg(&fake).status().unwrap();
        let dir = write_zsh_integration(&home).expect("integration written");
        let run = |ct_port: u16| {
            std::fs::write(home.join(".context-terminal/ingest.env"), format!("CT_PORT={ct_port}\nCT_TOKEN=t\n")).unwrap();
            let out = std::process::Command::new("/bin/zsh")
                .args(["-l", "-i", "-c"])
                .arg("Codex; LOGIC_LOOP_TAB_ID=tab-a:preset1234 Codex; echo after:$LOGIC_LOOP_TAB_ID")
                .env_clear()
                .env("HOME", &home)
                .env("PATH", "/usr/bin:/bin")
                .env("ZDOTDIR", &dir)
                .env("LOGIC_LOOP_USER_ZDOTDIR", &home)
                .env("LOGIC_LOOP_TAB_ID", "tab-a")
                .env("LOGIC_LOOP_PTY_GEN", "5")
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).to_string()
        };

        let stdout = run(port);
        let lines: Vec<&str> = stdout.lines().collect();
        let launched = lines.iter().find_map(|l| l.strip_prefix("tether:tab-a:")).expect("launch id carried");
        assert_eq!(launched.len(), 36, "uuidgen id, single suffix: {stdout}");
        assert!(lines.contains(&"tether:tab-a:preset1234"), "registered tether not passed through: {stdout}");
        assert!(lines.contains(&"after:tab-a"), "launch id leaked into the shell: {stdout}");
        let reqs = seen.lock().unwrap().clone();
        assert_eq!(reqs.len(), 2, "one register + one end, none for passthrough: {reqs:?}");
        assert!(reqs[0].starts_with("POST /launch HTTP") && reqs[0].contains(r#""pty_gen":"5""#) && reqs[0].contains(launched));
        assert!(reqs[1].starts_with("POST /launch/end HTTP") && reqs[1].contains(launched));

        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let stdout = run(closed);
        assert!(stdout.lines().any(|l| l == "tether:tab-a"), "unreachable app must launch untracked: {stdout}");
        let _ = std::fs::remove_dir_all(&home);
    }

    /// Plan 063 fixture: a fresh repo under the system temp dir (never `$HOME`).
    /// Signing and the user's global hooks are off for this repo only.
    fn temp_repo(name: &str) -> (std::path::PathBuf, String) {
        let base = std::env::temp_dir().join(format!("logic-loop-plan063-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("repo");
        std::fs::create_dir_all(&root).unwrap();
        let pk = root.to_string_lossy().into_owned();
        git(&pk, &["init", "-q"]);
        (base, pk)
    }

    fn git(cwd: &str, args: &[&str]) {
        let ok = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
            .args(["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-C", cwd])
            .args(args)
            .status()
            .unwrap()
            .success();
        assert!(ok, "git {args:?}");
    }

    #[cfg(unix)]
    #[test]
    fn git_new_file_shows_only_untracked_unignored_files_inside_the_project() {
        use super::git_new_file_blocking as new_file;
        let _guard = crate::home::lock_env(); // HOME stable for has_own_repo
        let (base, pk) = temp_repo("new");
        let root = std::path::PathBuf::from(&pk);
        std::fs::write(root.join(".gitignore"), "secret.env\nx\\*\n").unwrap();
        std::fs::write(root.join("tracked.txt"), "t").unwrap();
        git(&pk, &["add", ".gitignore", "tracked.txt"]);
        std::fs::write(root.join("new.md"), "hello").unwrap();
        std::fs::write(root.join("secret.env"), "TOKEN=placeholder").unwrap();
        std::fs::write(base.join("outside.md"), "o").unwrap();
        std::os::unix::fs::symlink(base.join("outside.md"), root.join("link.md")).unwrap();
        std::fs::write(root.join("big.md"), vec![b'x'; crate::markdown::MAX_BYTES as usize + 1]).unwrap();
        // ignored file literally named `x*`; as a glob it would match untracked `xa.md`
        std::fs::write(root.join("x*"), "ignored").unwrap();
        std::fs::write(root.join("xa.md"), "a").unwrap();

        let got: Vec<String> =
            ["new.md", "tracked.txt", "secret.env", "link.md", "../outside.md", "big.md", "x*", "xa.md"]
                .iter()
                .map(|p| new_file(&pk, p))
                .collect();
        let _ = std::fs::remove_dir_all(&base);
        assert_eq!(got, ["hello", "", "", "", "", "", "", "a"]);
    }

    #[test]
    fn git_diff_head_is_empty_before_the_first_commit_then_shows_unstaged_edits() {
        use super::{git_diff_blocking, git_diff_cached_blocking};
        let _guard = crate::home::lock_env();
        let (base, pk) = temp_repo("head");
        let file = std::path::PathBuf::from(&pk).join("a.txt");
        std::fs::write(&file, "one\n").unwrap();
        git(&pk, &["add", "a.txt"]);
        let unborn_head = git_diff_blocking(&pk, "HEAD");
        let unborn_staged = git_diff_cached_blocking(pk.clone());
        git(&pk, &["commit", "-q", "-m", "init"]);
        std::fs::write(&file, "one\ntwo\n").unwrap(); // unstaged edit
        let head = git_diff_blocking(&pk, "HEAD");
        let staged = git_diff_cached_blocking(pk.clone());
        let _ = std::fs::remove_dir_all(&base);
        assert_eq!(unborn_head, "");
        assert!(unborn_staged.contains("+one"), "{unborn_staged}");
        assert!(head.contains("+two"), "{head}");
        assert_eq!(staged, "");
    }

    #[cfg(unix)]
    #[test]
    fn shell_that_exits_by_itself_is_reaped_not_left_a_zombie() {
        use super::{reap_exited, PtySession};
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        let pair = native_pty_system()
            .openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
            .unwrap();
        let child = pair.slave.spawn_command(CommandBuilder::new("/usr/bin/true")).unwrap();
        let pid = child.process_id().unwrap() as i32;
        let session = Mutex::new(PtySession { master: pair.master, child, writer_tx: std::sync::mpsc::channel().0 });
        reap_exited(&session);
        // A zombie still answers signal 0; a reaped pid does not. `session`
        // stays alive past the assert so nothing else can reap it first.
        assert_ne!(unsafe { libc::kill(pid, 0) }, 0, "exited shell left a zombie");
        drop(session);
    }
}
