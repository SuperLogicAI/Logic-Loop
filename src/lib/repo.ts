import { parseBoardMode, type BoardMode } from "./boardModes";
import Database from "@tauri-apps/plugin-sql";
import { invoke } from "@tauri-apps/api/core";
import type {
  Blocker,
  AgentState,
  AttentionEvidence,
  AttentionSourceContext,
  Bookmark,
  Decision,
  ExtractorSettings,
  LandingNoteMode,
  Note,
  PanelMode,
  ReentryCandidate,
  SpawnGroup,
  SpawnGroupMember,
  ToolEvent,
  WorktreeTab,
} from "../types";
import { parseOnboardingVersion } from "./onboarding";
import type { ExtractedDecision } from "./extractor";
import type { ReconciliationCandidate } from "./decisionReconciliation";
import { boundedSubmittedReply } from "./decisionReconciliation";
import { clampPanelWidth, parsePanelMode, type VisiblePanelMode } from "./panelLayout";
import { parseLandingNoteMode } from "./landingMode";
import { projectKeyOf } from "./pty";
import { resolveHomeStartSurface } from "./dashboard";
import { staleDecisionSql } from "./staleDecisions";
import type { ProjectTokens, SubagentEventRow, UsageRow } from "./spend";
import { RESULTS_TO_REVIEW_SQL, type ReviewResult } from "./reviewQueue";

// The pending load, not the resolved handle: concurrent first callers used to
// each run Database.load, and tauri-plugin-sql opens a new pool per load (only
// one runs migrations) — on a fresh profile that raced into `database is
// locked` (code 5). A failed load is cleared so the next call retries.
let dbLoad: Promise<Database> | null = null;

export interface TrafficRow {
  id: number;
  ts: string;
  plane: string;
  keyId: string;
  modelReq: string;
  modelServed: string | null;
  backend: string | null;
  disposition: string;
  status: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  usageState: "complete" | "partial" | "not_recorded";
  clientTag: string | null;
}

export type TrafficSnapshot =
  | { kind: "missing" }
  | { kind: "v1" }
  | { kind: "ready"; rows: TrafficRow[] }
  | { kind: "error" };

/** The sole frontend gateway to the external Safe Router log. */
export async function readSafeRouterTraffic(): Promise<TrafficSnapshot> {
  try {
    return await invoke<TrafficSnapshot>("read_safe_router_traffic");
  } catch {
    return { kind: "error" };
  }
}
// Lifecycle hooks can arrive concurrently. Keep each raw-hook/derivative pair
// ordered so a later accepted observation cannot overtake its source event.
const hookWriteChains = new Map<string, Promise<void>>();

function getDb(): Promise<Database> {
  dbLoad ??= Database.load("sqlite:context-terminal.db").catch((e: unknown) => {
    dbLoad = null;
    throw e;
  });
  return dbLoad;
}

export async function listBookmarks(): Promise<Bookmark[]> {
  const d = await getDb();
  return d.select<Bookmark[]>("SELECT * FROM bookmarks ORDER BY position");
}

export async function addBookmark(name: string, cwd: string, color: string): Promise<void> {
  const d = await getDb();
  await d.execute(
    "INSERT INTO bookmarks (name, cwd, color, position) VALUES ($1, $2, $3, (SELECT COALESCE(MAX(position), 0) + 1 FROM bookmarks))",
    [name, cwd, color]
  );
}

export async function updateBookmark(b: Bookmark): Promise<void> {
  const d = await getDb();
  await d.execute("UPDATE bookmarks SET name = $1, cwd = $2, color = $3 WHERE id = $4", [
    b.name,
    b.cwd,
    b.color,
    b.id,
  ]);
}

export async function deleteBookmark(id: number): Promise<void> {
  const d = await getDb();
  await d.execute("DELETE FROM bookmarks WHERE id = $1", [id]);
}

/** Persist a drag-reorder: positions follow the given id order. */
export async function reorderBookmarks(ids: number[]): Promise<void> {
  const d = await getDb();
  for (let i = 0; i < ids.length; i++) {
    await d.execute("UPDATE bookmarks SET position = $1 WHERE id = $2", [i + 1, ids[i]]);
  }
}

/** Duplicate deliveries collapse to one row within this window; two real
 * events of the same type/session (e.g. two Stops) are always well over a
 * second apart, so this never eats a legitimate one. See docs/ROADMAP.md
 * "Events dedupe key". */
const DEDUPE_BUCKET_MS = 500;

// ponytail: 64-bit cyrb53-style hash, synchronous so same-millisecond writes
// keep their order (crypto.subtle resolves out of order). A collision needs
// equal length inside one session, type and 500 ms bucket, and costs one row.
function payloadHash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${text.length}:${(h2 >>> 0).toString(16)}${(h1 >>> 0).toString(16)}`;
}

/** Dedupe key for the events table. `tool_use_id` (PostToolUse) is a natural
 * id straight from the Anthropic API — unique per real tool call, immune to
 * concurrent subagents sharing one session_id, so it's used alone with no
 * time bucket. Types without one (Stop, Notification, UserPromptSubmit,
 * transcript lines) fall back to session + agent_id (disambiguates
 * concurrent subagents, which share the parent session_id) + payload hash +
 * a coarse time bucket — content alone would collapse every same-session
 * Stop into one row, since a Stop payload carries no per-turn field today. */
export function dedupeKey(sessionId: string, type: string, payloadJson: string, ts: number): string {
  let toolUseId: string | undefined;
  let agentId: string | undefined;
  try {
    const p = JSON.parse(payloadJson) as Record<string, unknown>;
    if (typeof p.tool_use_id === "string") toolUseId = p.tool_use_id;
    if (typeof p.agent_id === "string") agentId = p.agent_id;
  } catch {
    // opaque payload (e.g. a malformed transcript line) — no natural id
  }
  if (toolUseId) return `${type}|${sessionId}|tool:${toolUseId}`;
  const bucket = Math.floor(ts / DEDUPE_BUCKET_MS);
  return `${type}|${sessionId}|agent:${agentId ?? ""}|${bucket}|${payloadHash(payloadJson)}`;
}

export interface EventWriteResult {
  id: number | null;
  inserted: boolean;
}

async function writeEvent(
  d: Database,
  sessionId: string,
  type: string,
  payloadJson: string,
  ts: number,
  dedupe: string
): Promise<EventWriteResult> {
  const result = await d.execute(
    "INSERT OR IGNORE INTO events (session_id, type, payload_json, ts, dedupe_key) VALUES ($1, $2, $3, $4, $5)",
    [sessionId, type, payloadJson, ts, dedupe]
  );
  const rows = await d.select<{ id: number }[]>("SELECT id FROM events WHERE dedupe_key = $1", [dedupe]);
  return { id: rows[0]?.id ?? result.lastInsertId ?? null, inserted: result.rowsAffected === 1 };
}

/** All event writes use this path so their dedupe key is never skipped. */
export async function addEvent(sessionId: string, type: string, payloadJson: string): Promise<EventWriteResult> {
  const d = await getDb();
  const ts = Date.now();
  return writeEvent(d, sessionId, type, payloadJson, ts, dedupeKey(sessionId, type, payloadJson, ts));
}

export interface AttentionObservation {
  state: AgentState;
  sourceHook: string;
  observedAt: number;
  runId: string;
  projectKey?: string;
  context: AttentionSourceContext;
}

/** Stable across retries of one accepted raw hook, unlike the time-bucketed
 * raw-event dedupe key. This lets a retry repair a failed derivative write
 * without inventing another lifecycle occurrence. */
export function attentionObservationDedupeKey(sessionId: string, sourceEventId: number): string {
  return `attention_state_observed|${sessionId}|source:${sourceEventId}`;
}

export function attentionObservationPayload(
  sessionId: string,
  sourceEventId: number,
  o: AttentionObservation
): string {
  return JSON.stringify({
    v: 1,
    source_event_id: sourceEventId,
    session_id: sessionId,
    state: o.state,
    source_hook: o.sourceHook,
    observed_at: o.observedAt,
    run_id: o.runId,
    project_key: o.projectKey,
    tab_id: o.context.tabId,
    adapter_id: o.context.agent,
    actor_id: o.context.actorId,
  });
}

/** Persist a raw hook and, only when the existing state machine accepted a
 * live parent state, its durable attention observation. Keeping this ordered
 * in the repo layer means duplicate hooks share one source occurrence. */
export async function addHookEvent(
  sessionId: string,
  type: string,
  payloadJson: string,
  observation?: AttentionObservation
): Promise<EventWriteResult> {
  const previous = hookWriteChains.get(sessionId) ?? Promise.resolve();
  const task = previous.catch(() => undefined).then(() => addHookEventNow(sessionId, type, payloadJson, observation));
  const tail = task.then(
    () => undefined,
    () => undefined
  );
  hookWriteChains.set(sessionId, tail);
  try {
    return await task;
  } finally {
    if (hookWriteChains.get(sessionId) === tail) hookWriteChains.delete(sessionId);
  }
}

async function addHookEventNow(
  sessionId: string,
  type: string,
  payloadJson: string,
  observation?: AttentionObservation
): Promise<EventWriteResult> {
  const d = await getDb();
  const ts = Date.now();
  const raw = await writeEvent(d, sessionId, type, payloadJson, ts, dedupeKey(sessionId, type, payloadJson, ts));
  if (!observation || raw.id == null) return raw;
  const payload = attentionObservationPayload(sessionId, raw.id, observation);
  await writeEvent(
    d,
    sessionId,
    "attention_state_observed",
    payload,
    observation.observedAt,
    attentionObservationDedupeKey(sessionId, raw.id)
  );
  return raw;
}

/** Last path segment, for either separator. Agent payloads carry native paths,
 * so a Windows `file_path` arrives backslashed — splitting on `/` alone returned
 * the whole path and the Accomplished panel printed it verbatim. */
export function basename(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

/** Without the `ts` bound, a project with fewer than `limit` tool uses never
 * fills the LIMIT, so every side-panel refresh parses every stored payload. */
const TOOL_EVENTS_WINDOW_MS = 30 * 86_400_000;
export const LIST_TOOL_EVENTS_SQL = `SELECT id, ts, session_id, payload_json FROM events
     WHERE type = 'hook:PostToolUse' AND ts >= $3 AND json_extract(payload_json, '$.cwd') = $1
     ORDER BY ts DESC LIMIT $2`;

/** Accomplished panel: a project's tool uses from the last 30 days, straight off the events table. */
export async function listToolEvents(cwd: string, limit = 50): Promise<ToolEvent[]> {
  const d = await getDb();
  const rows = await d.select<{ id: number; ts: number; session_id: string; payload_json: string }[]>(
    LIST_TOOL_EVENTS_SQL,
    [cwd, limit, Date.now() - TOOL_EVENTS_WINDOW_MS]
  );
  // Tools that write the file they name. A Read/Grep row also carries a
  // `file_path`, but there is no change to show for one — keeping the diffable
  // set here means the panel never has to decide which rows are clickable.
  const WRITES = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);
  const VERB: Record<string, string> = {
    Edit: "Edited",
    Write: "Wrote",
    Read: "Read",
    NotebookEdit: "Edited",
    Grep: "Searched",
    Glob: "Searched",
    // Antigravity's own tool names (Phase 16) — tool_input's file_path/
    // command/description are normalized in antigravity.rs's translate().
    run_command: "Ran",
    write_to_file: "Wrote",
    replace_file_content: "Edited",
    view_file: "Read",
    grep_search: "Searched",
    find_by_name: "Searched",
  };
  return rows.map((r) => {
    let tool = "?";
    let detail = "";
    let plain = "";
    let written = "";
    try {
      const p = JSON.parse(r.payload_json) as Record<string, unknown>;
      tool = typeof p.tool_name === "string" ? p.tool_name : "?";
      const input = (p.tool_input ?? {}) as Record<string, unknown>;
      const filePath = typeof input.file_path === "string" ? input.file_path : "";
      const command = typeof input.command === "string" ? input.command : "";
      const description = typeof input.description === "string" ? input.description : "";
      detail = filePath || command || description || "";
      written = WRITES.has(tool) ? filePath : "";
      // Plain-English headline: hook descriptions first (Bash sends one),
      // else verb + filename, else the tool name.
      plain =
        description ||
        (filePath ? `${VERB[tool] ?? tool} ${basename(filePath)}` : "") ||
        (command ? `Ran ${command.slice(0, 60)}` : tool);
    } catch {
      // keep defaults
    }
    return { id: r.id, ts: r.ts, session_id: r.session_id, tool, detail, plain, filePath: written };
  });
}

/** Scope cwd-wide rows down to one tab's own session. Fan-out siblings (and
 * any two tabs open on the same project) share a cwd, so the project-wide
 * queries above return every session's rows — this filters tool activity and
 * the since-left digest; the main Decisions query uses tab/session ownership.
 * `sessionId` null (no hook has bound a session to this tab yet — a plain
 * shell with no agent, or a tab that hasn't reported in) falls back to the
 * unfiltered cwd-wide list, matching the existing untethered-session
 * fallback used elsewhere in the app. */
export function scopeBySession<T extends { session_id: string }>(
  rows: T[],
  sessionId: string | null
): T[] {
  if (!sessionId) return rows;
  return rows.filter((r) => r.session_id === sessionId);
}

/** Accomplished panel headline: results that finished on this project but
 * haven't been claimed (switched to / focused) since. */
export async function unclaimedResults(cwd: string): Promise<{ session_id: string; ts: number }[]> {
  const d = await getDb();
  return d.select<{ session_id: string; ts: number }[]>(
    `SELECT l.session_id, MAX(l.ts) AS ts
     FROM events l
     WHERE l.type = 'result_landed'
       AND json_extract(l.payload_json, '$.cwd') = $1
       AND NOT EXISTS (
         SELECT 1 FROM events c
         WHERE c.type = 'result_claimed' AND c.session_id = l.session_id AND c.ts > l.ts
       )
     GROUP BY l.session_id
     ORDER BY ts DESC`,
    [cwd]
  );
}

/** Project-wide review queue, independent of the unchanged unread flags. */
export async function resultsToReview(cwd: string): Promise<ReviewResult[]> {
  const d = await getDb();
  return d.select<ReviewResult[]>(RESULTS_TO_REVIEW_SQL, [cwd]);
}

/** Resolve the row the user saw, never a newer result in the same session. */
export async function reviewResult(result: ReviewResult, action: "reviewed" | "dismissed"): Promise<void> {
  await addEvent(result.session_id, "result_reviewed", JSON.stringify({
    v: 1,
    landed_id: result.id,
    project_key: result.project_key,
    tab_id: result.tab_id,
    action,
  }));
}

/** Every session holding an unclaimed result, across all projects. Startup
 * seeds the in-memory unclaimed flags from this: `claimTab` reads that set and
 * not the DB, so a result that outlived a quit is otherwise unclaimable. */
export async function unclaimedSessions(): Promise<Set<string>> {
  const d = await getDb();
  const rows = await d.select<{ session_id: string }[]>(
    `SELECT DISTINCT l.session_id
     FROM events l
     WHERE l.type = 'result_landed'
       AND NOT EXISTS (
         SELECT 1 FROM events c
         WHERE c.type = 'result_claimed' AND c.session_id = l.session_id AND c.ts > l.ts
       )`
  );
  return new Set(rows.map((r) => r.session_id));
}

interface AttentionEvidenceRow {
  id: string;
  kind: AttentionEvidence["kind"];
  project_key: string;
  session_id: string | null;
  tab_id: string | null;
  adapter_id: string | null;
  actor_id: string | null;
  created_at: number;
  last_activity_at: number | null;
  text: string;
  evidence_id: number | null;
  run_id: string | null;
  observed_state: AgentState | null;
  archived: number;
}

const ATTENTION_INTERACTION_SESSION = "__logic_loop_attention__";

export function attentionInteractionPayload(targetIds: string[], operationId: string): string {
  const unique = [...new Set(targetIds.filter((id) => id.length > 0))];
  if (unique.length === 0) throw new Error("Attention interaction requires at least one target");
  return JSON.stringify({ v: 1, operation_id: operationId, target_ids: unique });
}

/** Archive state is separate from source obligation state and is occurrence-scoped. */
export async function setAttentionArchived(targetIds: string[], archived: boolean): Promise<void> {
  const payload = attentionInteractionPayload(targetIds, crypto.randomUUID());
  await addEvent(ATTENTION_INTERACTION_SESSION, archived ? "attention_archived" : "attention_unarchived", payload);
}

/** One global read over durable obligations plus the latest lifecycle evidence
 * for this App run. Live-tab eligibility and safe routing remain pure UI-side
 * derivations because the database cannot prove a PTY is still alive. */
export async function listAttentionEvidence(runId: string): Promise<AttentionEvidence[]> {
  const d = await getDb();
  const rows = await d.select<AttentionEvidenceRow[]>(
    `WITH valid_events AS (
       SELECT id, session_id, type, payload_json, ts
       FROM events
       WHERE json_valid(payload_json)
     ),
     outstanding_results AS (
       SELECT l.*,
              ROW_NUMBER() OVER (PARTITION BY l.session_id ORDER BY l.ts DESC, l.id DESC) AS rn
       FROM valid_events l
       WHERE l.type = 'result_landed'
         AND COALESCE(json_extract(l.payload_json, '$.project_key'), json_extract(l.payload_json, '$.cwd')) IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM events c
           WHERE c.type = 'result_claimed' AND c.session_id = l.session_id AND c.ts > l.ts
         )
     ),
     run_observations AS (
       SELECT e.*,
              ROW_NUMBER() OVER (
                PARTITION BY e.session_id
                ORDER BY CAST(json_extract(e.payload_json, '$.observed_at') AS INTEGER) DESC, e.id DESC
              ) AS rn
       FROM valid_events e
       WHERE e.type = 'attention_state_observed'
         AND json_extract(e.payload_json, '$.run_id') = $1
     ),
     source_evidence AS (
       SELECT 'decision:' || id AS id,
            'decision' AS kind,
            cwd AS project_key,
            session_id,
            tab_id,
            agent AS adapter_id,
            actor_id,
            ts AS created_at,
            NULL AS last_activity_at,
            question AS text,
            id AS evidence_id,
            NULL AS run_id,
            NULL AS observed_state
     FROM decisions
     WHERE status = 'open' AND NOT ${staleDecisionSql()}
     UNION ALL
     SELECT 'blocker:' || id,
            'blocker',
            cwd,
            session_id,
            tab_id,
            agent,
            actor_id,
            ts,
            NULL,
            text,
            id,
            NULL,
            NULL
     FROM blockers
     WHERE resolved = 0 AND ${PROJECT_BLOCKER_SQL}
     UNION ALL
     SELECT 'result:' || id,
            'result',
            COALESCE(json_extract(payload_json, '$.project_key'), json_extract(payload_json, '$.cwd')),
            session_id,
            json_extract(payload_json, '$.tab_id'),
            json_extract(payload_json, '$.adapter_id'),
            json_extract(payload_json, '$.actor_id'),
            ts,
            ts,
            'Result ready to review',
            id,
            NULL,
            NULL
     FROM outstanding_results
     WHERE rn = 1
     UNION ALL
     SELECT CASE json_extract(payload_json, '$.state')
              WHEN 'waiting' THEN 'waiting:'
              ELSE 'stalled:'
            END || CAST(json_extract(payload_json, '$.source_event_id') AS TEXT),
            CASE json_extract(payload_json, '$.state')
              WHEN 'waiting' THEN 'waiting'
              ELSE 'stalled'
            END,
            json_extract(payload_json, '$.project_key'),
            session_id,
            json_extract(payload_json, '$.tab_id'),
            json_extract(payload_json, '$.adapter_id'),
            json_extract(payload_json, '$.actor_id'),
            CAST(json_extract(payload_json, '$.observed_at') AS INTEGER),
            CAST(json_extract(payload_json, '$.observed_at') AS INTEGER),
            CASE json_extract(payload_json, '$.state')
              WHEN 'waiting' THEN 'Agent is waiting for input'
              ELSE 'No observed activity for 3m'
            END,
            CAST(json_extract(payload_json, '$.source_event_id') AS INTEGER),
            json_extract(payload_json, '$.run_id'),
            json_extract(payload_json, '$.state')
       FROM run_observations
       WHERE rn = 1
         AND json_extract(payload_json, '$.project_key') IS NOT NULL
         AND json_extract(payload_json, '$.source_event_id') IS NOT NULL
         AND json_extract(payload_json, '$.state') IN ('waiting', 'working')
     ),
     interaction_targets AS (
       SELECT e.id AS interaction_id,
              e.ts,
              target.value AS target_id,
              CASE e.type WHEN 'attention_archived' THEN 1 ELSE 0 END AS archived
       FROM valid_events e, json_each(e.payload_json, '$.target_ids') AS target
       WHERE e.type IN ('attention_archived', 'attention_unarchived')
         AND json_type(e.payload_json, '$.target_ids') = 'array'
         AND typeof(target.value) = 'text'
         AND target.value <> ''
     ),
     latest_interactions AS (
       SELECT *,
              ROW_NUMBER() OVER (PARTITION BY target_id ORDER BY ts DESC, interaction_id DESC) AS rn
       FROM interaction_targets
     )
     SELECT source_evidence.*,
            CASE WHEN latest_interactions.archived = 1 THEN 1 ELSE 0 END AS archived
     FROM source_evidence
     LEFT JOIN latest_interactions
       ON latest_interactions.target_id = source_evidence.id
      AND latest_interactions.rn = 1`,
    [runId]
  );
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    projectKey: row.project_key,
    sessionId: row.session_id,
    tabId: row.tab_id,
    adapterId: row.adapter_id,
    actorId: row.actor_id,
    createdAt: row.created_at,
    lastActivityAt: row.last_activity_at,
    text: row.text,
    evidenceId: row.evidence_id,
    runId: row.run_id,
    observedState: row.observed_state,
    archived: row.archived === 1,
  }));
}

/** Plan 052: project blockers are the ones a human states — typed
 * (`manual`) or promoted from a detector row (`promoted:<label>`; later
 * also an agent's extraction). Detector rows are keyword hits on tool
 * output and render in their own muted tier, counted nowhere else. SQL and
 * TS forms must agree — widen both together. */
const PROMOTED_PREFIX = "promoted:";
export const PROJECT_BLOCKER_SQL = `(source = 'manual' OR source LIKE '${PROMOTED_PREFIX}%')`;
export const isProjectBlocker = (b: Pick<Blocker, "source">): boolean =>
  b.source === "manual" || b.source.startsWith(PROMOTED_PREFIX);

/** A promoted row's detector label and matched text, for the card's
 * label-over-detail layout; null for every other row. The stored text keeps
 * its `<label>: ` prefix so plain-text readers (Inbox, Overview, Copy
 * update, Cleared) still show the category without knowing about this. */
export function promotedParts(b: Pick<Blocker, "source" | "text">): { label: string; detail: string } | null {
  if (!b.source.startsWith(PROMOTED_PREFIX)) return null;
  const label = b.source.slice(PROMOTED_PREFIX.length);
  const prefix = `${label}: `;
  return { label, detail: b.text.startsWith(prefix) ? b.text.slice(prefix.length) : b.text };
}

/** All rows, both tiers; callers split with `isProjectBlocker`. */
export async function listBlockers(cwd: string): Promise<Blocker[]> {
  const d = await getDb();
  return d.select<Blocker[]>(
    "SELECT * FROM blockers WHERE cwd = $1 ORDER BY resolved, ts DESC LIMIT 100",
    [cwd]
  );
}

/** Dedupe while unresolved: manual entries by text, detector entries by
 * project + session + detector label so sibling agents remain distinct. */
export async function addBlocker(
  cwd: string,
  text: string,
  source: string,
  context: AttentionSourceContext = {}
): Promise<void> {
  const d = await getDb();
  await d.execute(
    `INSERT INTO blockers (cwd, text, source, resolved, ts, session_id, tab_id, agent, actor_id)
     SELECT $1, $2, $3, 0, $4, $5, $6, $7, $8
     WHERE NOT EXISTS (
       SELECT 1 FROM blockers
       WHERE cwd = $1 AND resolved = 0
         AND (
           (source = 'manual' AND text = $2)
           OR (source != 'manual' AND source = $3 AND session_id IS $5)
         )
     )`,
    [
      cwd,
      text,
      source,
      Date.now(),
      context.sessionId ?? null,
      context.tabId ?? null,
      context.agent ?? null,
      context.actorId ?? null,
    ]
  );
}

export async function setBlockerResolved(id: number, resolved: boolean): Promise<void> {
  const d = await getDb();
  await d.execute("UPDATE blockers SET resolved = $1 WHERE id = $2", [resolved ? 1 : 0, id]);
}

/** Resolve every open project blocker for one project while preserving
 * blocker history. Detected rows are left for `resolveDetectedBlockers`. */
export async function resolveAllBlockers(cwd: string): Promise<void> {
  const d = await getDb();
  await d.execute(`UPDATE blockers SET resolved = 1 WHERE cwd = $1 AND resolved = 0 AND ${PROJECT_BLOCKER_SQL}`, [cwd]);
}

/** Resolve every open detector row for one project; project blockers stay. */
export async function resolveDetectedBlockers(cwd: string): Promise<void> {
  const d = await getDb();
  await d.execute(`UPDATE blockers SET resolved = 1 WHERE cwd = $1 AND resolved = 0 AND NOT ${PROJECT_BLOCKER_SQL}`, [cwd]);
}

/** Human confirms a detector row is a real blocker: add it as a project
 * blocker (`promoted:<label>`, keeping its session provenance; dedupes like
 * a detector row) and resolve the detected row. */
export async function promoteBlocker(b: Blocker): Promise<void> {
  await addBlocker(b.cwd, `${b.source}: ${b.text}`, `${PROMOTED_PREFIX}${b.source}`, {
    sessionId: b.session_id ?? undefined,
    tabId: b.tab_id ?? undefined,
    agent: b.agent ?? undefined,
    actorId: b.actor_id ?? undefined,
  });
  await setBlockerResolved(b.id, true);
}

export async function deleteBlocker(id: number): Promise<void> {
  const d = await getDb();
  await d.execute("DELETE FROM blockers WHERE id = $1", [id]);
}

/** Lowercase, collapse internal whitespace, drop trailing punctuation — cheap
 * dedup key for two extraction passes phrasing the same open question
 * slightly differently. Exported for `decision-integrity-check.ts`. */
export function normalizeQuestion(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.,!?;:]+$/, "");
}

export async function insertDecision(
  sessionId: string,
  cwd: string,
  d: ExtractedDecision,
  contextJson: string,
  context: AttentionSourceContext = {}
): Promise<void> {
  const db = await getDb();
  // Same open question already on the board for this session (e.g. the
  // agent restates its own pending question in a follow-up turn) — skip
  // rather than grow a duplicate card. Open-only: once the original is
  // answered or dismissed, a later occurrence of the same question is a new
  // decision point and gets its own row.
  const openQuestion = normalizeQuestion(d.question);
  const alreadyOpen = (await openDecisionsForSession(sessionId)).some(
    (candidate) => normalizeQuestion(candidate.question) === openQuestion
  );
  if (alreadyOpen) return;
  await db.execute(
    `INSERT INTO decisions (session_id, cwd, question, status, user_answer, assumption, context_json, ts, tab_id, agent, actor_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      sessionId,
      cwd,
      d.question,
      d.answered ? "answered" : "open",
      d.user_answer,
      d.agent_assumption,
      contextJson,
      Date.now(),
      context.tabId ?? null,
      context.agent ?? null,
      context.actorId ?? null,
    ]
  );
}

/** The active tab owns rows tagged with its tether, plus rows from its
 * current session (including legacy rows and a session resumed in a new tab).
 * Project-wide obligations remain in the Attention inbox. */
export async function listDecisions(cwd: string, tabId: string, sessionId: string | null): Promise<Decision[]> {
  const d = await getDb();
  return d.select<Decision[]>(
    `SELECT decisions.*, CASE WHEN ${staleDecisionSql()} THEN 1 ELSE 0 END AS stale FROM decisions
     WHERE cwd = $1 AND (tab_id = $2 OR ($3 IS NOT NULL AND session_id = $3))
     ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, ts DESC LIMIT 100`,
    [cwd, tabId, sessionId]
  );
}

export async function setDecisionStatus(id: number, status: Decision["status"]): Promise<void> {
  const d = await getDb();
  await d.execute("UPDATE decisions SET status = $1 WHERE id = $2", [status, id]);
}

/** Oldest-first open candidates for one exact agent session, newest 20 only.
 * The prompt layer has the same 20-candidate ceiling, so no row can be
 * validated without first being shown to the reconciler. A session-scoped
 * open-decision backlog past 20 is already a UX problem the reconciler
 * chasing it wouldn't fix — fetch the 20 most recent (they're the ones a
 * fresh reply is actually likely to answer), then restore chronological
 * order for the prompt. */
export async function openDecisionsForSession(sessionId: string): Promise<ReconciliationCandidate[]> {
  const d = await getDb();
  const newestFirst = await d.select<ReconciliationCandidate[]>(
    `SELECT id, question, assumption, ts FROM decisions
     WHERE session_id = $1 AND status = 'open'
     ORDER BY ts DESC, id DESC LIMIT 20`,
    [sessionId]
  );
  return newestFirst.reverse();
}

/** Conditionally answer still-open rows from one session. Returns the number
 * changed so callers refresh panels only after a real state transition. */
export async function answerOpenDecisions(
  sessionId: string,
  ids: readonly number[],
  submittedReply: string
): Promise<number> {
  if (ids.length === 0) return 0;
  const d = await getDb();
  const placeholders = ids.map((_, index) => `$${index + 3}`).join(", ");
  const result = await d.execute(
    `UPDATE decisions SET status = 'answered', user_answer = $2
     WHERE session_id = $1 AND status = 'open' AND id IN (${placeholders})`,
    [sessionId, boundedSubmittedReply(submittedReply), ...ids]
  );
  return result.rowsAffected;
}

/** Plan 055: close open multiple-choice cards with the label(s) picked in the
 * terminal. Matched on the exact question text the PreToolUse card stored. */
export async function answerAskUserQuestions(sessionId: string, answers: ReadonlyMap<string, string>): Promise<number> {
  const d = await getDb();
  let changed = 0;
  for (const [question, answer] of answers) {
    const result = await d.execute(
      `UPDATE decisions SET status = 'answered', user_answer = $3
       WHERE session_id = $1 AND status = 'open' AND question = $2
         AND json_extract(context_json, '$.source') = 'ask_user_question'`,
      [sessionId, question, boundedSubmittedReply(answer)]
    );
    changed += result.rowsAffected;
  }
  return changed;
}

/** Plan 055: a multiple-choice card still open when the turn ends or a new
 * prompt arrives was escaped, not answered — the agent can't reach Stop or
 * take a prompt while the picker is open. */
export async function dismissOpenAskUserQuestions(sessionId: string): Promise<number> {
  const d = await getDb();
  const result = await d.execute(
    `UPDATE decisions SET status = 'dismissed'
     WHERE session_id = $1 AND status = 'open'
       AND json_extract(context_json, '$.source') = 'ask_user_question'`,
    [sessionId]
  );
  return result.rowsAffected;
}

export interface DecisionOwner {
  cwd: string;
  tab_id: string | null;
  session_id: string;
}

/** The badge and panel use the same ownership rule. A resumed session can
 * match both clauses, but it must count only once. */
export function decisionCountForTab(
  rows: readonly DecisionOwner[],
  cwd: string,
  tabId: string,
  sessionId: string | null
): number {
  return rows.filter((row) =>
    row.cwd === cwd && (row.tab_id === tabId || (sessionId !== null && row.session_id === sessionId))
  ).length;
}

/** Minimal open-decision ownership rows for tab badges. */
export async function openDecisionOwners(): Promise<DecisionOwner[]> {
  const d = await getDb();
  return d.select<DecisionOwner[]>(
    `SELECT cwd, tab_id, session_id FROM decisions WHERE status = 'open' AND NOT ${staleDecisionSql()}`
  );
}

export interface DecisionSessionGroup {
  session_id: string;
  n: number;
  min_ts: number;
  max_ts: number;
}

/** Per-session open-decision clusters for one project, newest first. */
export async function decisionsBySession(cwd: string): Promise<DecisionSessionGroup[]> {
  const d = await getDb();
  return d.select<DecisionSessionGroup[]>(
    `SELECT session_id, count(*) AS n, min(ts) AS min_ts, max(ts) AS max_ts
     FROM decisions WHERE cwd = $1 AND status = 'open'
     GROUP BY session_id ORDER BY max_ts DESC`,
    [cwd]
  );
}

/** Bulk-dismiss every open decision in one session — same "not a real
 * decision" semantic as the per-row ✕ (`setDecisionStatus(id, "dismissed")`),
 * just applied to a whole cluster at once. */
export async function dismissSession(sessionId: string): Promise<void> {
  const d = await getDb();
  await d.execute("UPDATE decisions SET status = 'dismissed' WHERE session_id = $1 AND status = 'open'", [
    sessionId,
  ]);
}

/** Dismiss the decisions visible in one tab, across its session clusters. */
export async function dismissAllDecisions(cwd: string, tabId: string, sessionId: string | null): Promise<void> {
  const d = await getDb();
  await d.execute(
    `UPDATE decisions SET status = 'dismissed'
     WHERE cwd = $1 AND status = 'open' AND NOT ${staleDecisionSql()}
       AND (tab_id = $2 OR ($3 IS NOT NULL AND session_id = $3))`,
    [cwd, tabId, sessionId]
  );
}

/** Dismiss every stale decision in one project (Plan 051). Same "dismissed"
 * semantics as the per-row ✕; human-triggered only. */
export async function dismissStaleDecisions(cwd: string): Promise<void> {
  const d = await getDb();
  await d.execute(`UPDATE decisions SET status = 'dismissed' WHERE cwd = $1 AND ${staleDecisionSql()}`, [cwd]);
}

/** Stale decisions for one project, newest first (Overview count, sidebar group). */
export async function staleDecisionsForProject(cwd: string): Promise<Decision[]> {
  const d = await getDb();
  return d.select<Decision[]>(`SELECT * FROM decisions WHERE cwd = $1 AND ${staleDecisionSql()} ORDER BY ts DESC`, [cwd]);
}

/** Pure grouping step for the open-decisions list, newest cluster first.
 * Exported for `decisions-check.ts` — no DB round trip needed since
 * `listDecisions` already has everything. */
export function groupDecisionsBySession(open: Decision[]): DecisionSessionGroup[] {
  const bySession = new Map<string, Decision[]>();
  for (const d of open) {
    const list = bySession.get(d.session_id);
    if (list) list.push(d);
    else bySession.set(d.session_id, [d]);
  }
  return [...bySession.entries()]
    .map(([session_id, ds]) => ({
      session_id,
      n: ds.length,
      min_ts: Math.min(...ds.map((d) => d.ts)),
      max_ts: Math.max(...ds.map((d) => d.ts)),
    }))
    .sort((a, b) => b.max_ts - a.max_ts);
}

export async function getExtractorSettings(): Promise<ExtractorSettings> {
  const d = await getDb();
  const rows = await d.select<{ key: string; value: string }[]>(
    "SELECT key, value FROM settings WHERE key IN ('extractor_backend','lmstudio_url','lmstudio_model','ollama_url','ollama_model','codex_model','claude_model')"
  );
  const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    backend:
      m["extractor_backend"] === "lmstudio"
        ? "lmstudio"
        : m["extractor_backend"] === "ollama"
          ? "ollama"
          : m["extractor_backend"] === "codex"
            ? "codex"
            : "claude",
    lmstudioUrl: m["lmstudio_url"] ?? "http://127.0.0.1:1234",
    lmstudioModel: m["lmstudio_model"] ?? "",
    ollamaUrl: m["ollama_url"] ?? "http://127.0.0.1:11434",
    ollamaModel: m["ollama_model"] ?? "",
    codexModel: m["codex_model"] ?? "",
    claudeModel: m["claude_model"] ?? "",
  };
}

export async function setExtractorSettings(s: ExtractorSettings): Promise<void> {
  const d = await getDb();
  const pairs: [string, string][] = [
    ["extractor_backend", s.backend],
    ["lmstudio_url", s.lmstudioUrl],
    ["lmstudio_model", s.lmstudioModel],
    ["ollama_url", s.ollamaUrl],
    ["ollama_model", s.ollamaModel],
    ["codex_model", s.codexModel],
    ["claude_model", s.claudeModel],
  ];
  for (const [k, v] of pairs) {
    await d.execute(
      "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = $2",
      [k, v]
    );
  }
}

// --- Global side-panel presentation (Phase 25): stored in the existing
// settings table. Layout is global because it describes the app shell, not a
// project's semantic state. ---

const PANEL_MODE_KEY = "panel_mode";
const PANEL_LAST_VISIBLE_MODE_KEY = "panel_last_visible_mode";
const PANEL_WIDTH_KEY = "panel_width";

async function getSetting(key: string): Promise<string | null> {
  const d = await getDb();
  const rows = await d.select<{ value: string }[]>("SELECT value FROM settings WHERE key = $1", [key]);
  return rows[0]?.value ?? null;
}

async function setSetting(key: string, value: string): Promise<void> {
  const d = await getDb();
  await d.execute(
    "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = $2",
    [key, value]
  );
}

const ONBOARDING_VERSION_KEY = "onboarding_version";

export async function getOnboardingVersion(): Promise<number> {
  return parseOnboardingVersion(await getSetting(ONBOARDING_VERSION_KEY));
}

export async function setOnboardingVersion(version: number): Promise<void> {
  const safeVersion = Number.isSafeInteger(version) && version >= 0 ? version : 0;
  await setSetting(ONBOARDING_VERSION_KEY, String(safeVersion));
}

// Plan 061: the app "Open in editor" launches. Written only by the UI — agent
// content never reaches it, which is what makes naming the app safe.
const EDITOR_APP_KEY = "editor_app";
export const DEFAULT_EDITOR_APP = "Visual Studio Code";

export async function getEditorApp(): Promise<string> {
  return (await getSetting(EDITOR_APP_KEY))?.trim() || DEFAULT_EDITOR_APP;
}

export async function setEditorApp(name: string): Promise<void> {
  await setSetting(EDITOR_APP_KEY, name.trim());
}

// Separate key from ONBOARDING_VERSION on purpose (Phase 47): dismissing
// Setup and having seen the feature tour are different facts — a future
// tour redesign should be able to re-show itself without re-forcing Setup,
// and vice versa.
const TOUR_VERSION_KEY = "tour_version";

export async function getTourVersion(): Promise<number> {
  return parseOnboardingVersion(await getSetting(TOUR_VERSION_KEY));
}

export async function setTourVersion(version: number): Promise<void> {
  const safeVersion = Number.isSafeInteger(version) && version >= 0 ? version : 0;
  await setSetting(TOUR_VERSION_KEY, String(safeVersion));
}

// Separate from ONBOARDING_VERSION on purpose: version tracks whether the
// setup checklist has been seen, this tracks whether any session has ever
// actually been launched. A profile can dismiss setup without launching
// anything — startup's home-tab fallback must key off this, not that,
// or a brand-new user gets a silent home PTY behind Setup on first run.
const HAS_LAUNCHED_SESSION_KEY = "has_launched_session";

export async function hasLaunchedSession(): Promise<boolean> {
  return (await getSetting(HAS_LAUNCHED_SESSION_KEY)) === "1";
}

export async function setHasLaunchedSession(): Promise<void> {
  await setSetting(HAS_LAUNCHED_SESSION_KEY, "1");
}

export async function getPanelMode(): Promise<PanelMode> {
  return parsePanelMode(await getSetting(PANEL_MODE_KEY));
}

export async function setPanelMode(mode: PanelMode): Promise<void> {
  await setSetting(PANEL_MODE_KEY, mode);
}

export async function getPanelLastVisibleMode(): Promise<VisiblePanelMode> {
  const mode = parsePanelMode(await getSetting(PANEL_LAST_VISIBLE_MODE_KEY));
  return mode === "compact" ? "compact" : "expanded";
}

export async function setPanelLastVisibleMode(mode: VisiblePanelMode): Promise<void> {
  await setSetting(PANEL_LAST_VISIBLE_MODE_KEY, mode);
}

export async function getPanelWidth(): Promise<number> {
  const value = await getSetting(PANEL_WIDTH_KEY);
  return clampPanelWidth(Number(value ?? Number.NaN));
}

export async function setPanelWidth(width: number): Promise<void> {
  await setSetting(PANEL_WIDTH_KEY, String(Math.round(clampPanelWidth(width))));
}

// Landing-note capture is a global shell preference, like panel layout. Notes
// themselves remain project-scoped in the notes table below.
const LANDING_NOTE_MODE_KEY = "landing_note_mode";

export async function getLandingNoteMode(): Promise<LandingNoteMode> {
  return parseLandingNoteMode(await getSetting(LANDING_NOTE_MODE_KEY));
}

export async function setLandingNoteMode(mode: LandingNoteMode): Promise<void> {
  await setSetting(LANDING_NOTE_MODE_KEY, mode);
}

// --- Per-project notification mute (Phase 6): reuses the settings
// key/value table, same pattern as getExtractorSettings/setExtractorSettings. ---

const MUTE_KEY_PREFIX = "mute_notifications:";

export async function isProjectMuted(cwd: string): Promise<boolean> {
  const d = await getDb();
  const rows = await d.select<{ value: string }[]>("SELECT value FROM settings WHERE key = $1", [
    MUTE_KEY_PREFIX + cwd,
  ]);
  return rows[0]?.value === "1";
}

export async function setProjectMuted(cwd: string, muted: boolean): Promise<void> {
  const d = await getDb();
  await d.execute(
    "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = $2",
    [MUTE_KEY_PREFIX + cwd, muted ? "1" : "0"]
  );
}

// Plan 023: global opt-in for the Claude statusLine wrapper — account-wide,
// like the wrapper itself, not per-project. Same "1"/"0" convention as
// isProjectMuted above.
const CLAUDE_STATUSLINE_WRAPPER_ENABLED_KEY = "claude_statusline_wrapper_enabled";

export async function getClaudeStatuslineWrapperEnabled(): Promise<boolean> {
  return (await getSetting(CLAUDE_STATUSLINE_WRAPPER_ENABLED_KEY)) === "1";
}

export async function setClaudeStatuslineWrapperEnabled(enabled: boolean): Promise<void> {
  await setSetting(CLAUDE_STATUSLINE_WRAPPER_ENABLED_KEY, enabled ? "1" : "0");
}

// --- Idea Board (Phase 18): per-project collapsed/height, same settings-
// table pattern as project mute above. ---

// Serialize each project's preferences across board remounts as well as rapid
// selections. Reads wait for pending writes before restoring that project.
const boardModeWrites = new Map<string, Promise<void>>();

export async function getBoardMode(cwd: string): Promise<BoardMode> {
  await boardModeWrites.get(cwd)?.catch(() => undefined);
  return parseBoardMode(await getSetting("board_mode:" + cwd));
}

export function setBoardMode(cwd: string, mode: BoardMode): Promise<void> {
  const write = (boardModeWrites.get(cwd) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => setSetting("board_mode:" + cwd, mode));
  boardModeWrites.set(cwd, write);
  const clear = () => {
    if (boardModeWrites.get(cwd) === write) boardModeWrites.delete(cwd);
  };
  void write.then(clear, clear);
  return write;
}

const BOARD_COLLAPSED_PREFIX = "board_collapsed:";
const BOARD_HEIGHT_PREFIX = "board_height:";

export async function getBoardCollapsed(cwd: string): Promise<boolean> {
  const d = await getDb();
  const rows = await d.select<{ value: string }[]>("SELECT value FROM settings WHERE key = $1", [
    BOARD_COLLAPSED_PREFIX + cwd,
  ]);
  return rows[0]?.value !== "0"; // collapsed by default until the user opens it once
}

export async function setBoardCollapsed(cwd: string, collapsed: boolean): Promise<void> {
  const d = await getDb();
  await d.execute(
    "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = $2",
    [BOARD_COLLAPSED_PREFIX + cwd, collapsed ? "1" : "0"]
  );
}

export async function getBoardHeight(cwd: string): Promise<number | null> {
  const d = await getDb();
  const rows = await d.select<{ value: string }[]>("SELECT value FROM settings WHERE key = $1", [
    BOARD_HEIGHT_PREFIX + cwd,
  ]);
  const n = rows[0] ? Number(rows[0].value) : NaN;
  return Number.isFinite(n) ? n : null;
}

export async function setBoardHeight(cwd: string, height: number): Promise<void> {
  const d = await getDb();
  await d.execute(
    "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = $2",
    [BOARD_HEIGHT_PREFIX + cwd, String(Math.round(height))]
  );
}

/** All muted project keys, loaded once and cached by the caller — the hot
 * ingestion path can't block on a DB read before deciding whether to notify. */
export async function mutedProjects(): Promise<Set<string>> {
  const d = await getDb();
  const rows = await d.select<{ key: string }[]>(
    "SELECT key FROM settings WHERE key LIKE $1 AND value = '1'",
    [MUTE_KEY_PREFIX + "%"]
  );
  return new Set(rows.map((r) => r.key.slice(MUTE_KEY_PREFIX.length)));
}

// --- Notes: landing prompts + attention residue (Phase 4) ---

export async function addNote(
  cwd: string,
  kind: Note["kind"],
  body: string,
  sessionId: string | null,
  status: Note["status"] = "open"
): Promise<void> {
  const d = await getDb();
  await d.execute(
    "INSERT INTO notes (cwd, kind, body, status, session_id, ts) VALUES ($1, $2, $3, $4, $5, $6)",
    [cwd, kind, body, status, sessionId, Date.now()]
  );
}

export async function listNotes(cwd: string, kind: Note["kind"]): Promise<Note[]> {
  const d = await getDb();
  return d.select<Note[]>(
    "SELECT * FROM notes WHERE cwd = $1 AND kind = $2 ORDER BY ts DESC LIMIT 100",
    [cwd, kind]
  );
}

export async function setNoteStatus(id: number, status: Note["status"]): Promise<void> {
  const d = await getDb();
  await d.execute("UPDATE notes SET status = $1 WHERE id = $2", [status, id]);
}

export async function updateNote(id: number, body: string): Promise<void> {
  const d = await getDb();
  await d.execute("UPDATE notes SET body = $1 WHERE id = $2", [body, id]);
}

/** Momentum + residue: the most recent open landing note for a project, if any. */
export async function latestLandingNote(cwd: string): Promise<Note | null> {
  const d = await getDb();
  const rows = await d.select<Note[]>(
    "SELECT * FROM notes WHERE cwd = $1 AND kind = 'landing' AND status = 'open' AND body != '' ORDER BY ts DESC LIMIT 1",
    [cwd]
  );
  return rows[0] ?? null;
}

/** Landing draft: the session's last few transcript-line payloads, oldest first. */
export async function recentTranscript(sessionId: string, limit = 20): Promise<string[]> {
  const d = await getDb();
  const rows = await d.select<{ payload_json: string }[]>(
    "SELECT payload_json FROM events WHERE session_id = $1 AND type = 'transcript' ORDER BY ts DESC LIMIT $2",
    [sessionId, limit]
  );
  return rows.map((r) => r.payload_json).reverse();
}

// --- One-time storage cleanup (Plan 068). A human-triggered exception to the
// append-only rule; compaction.ts decides what goes, these only carry it out.

const EVENTS_COMPACTED_AT_KEY = "events_compacted_at";
const COMPACTION_SNOOZED_UNTIL_KEY = "compaction_nudge_snoozed_until";

export const DELETE_TRANSCRIPT_ROWS_SQL = "DELETE FROM events WHERE type = 'transcript' AND id IN (SELECT value FROM json_each($1))";

export async function transcriptPage(afterId: number, limit: number): Promise<{ id: number; payload_json: string }[]> {
  const d = await getDb();
  return d.select<{ id: number; payload_json: string }[]>(
    "SELECT id, payload_json FROM events WHERE type = 'transcript' AND id > $1 ORDER BY id LIMIT $2",
    [afterId, limit]
  );
}

export async function deleteTranscriptRows(ids: number[]): Promise<void> {
  const d = await getDb();
  await d.execute(DELETE_TRANSCRIPT_ROWS_SQL, [JSON.stringify(ids)]);
}

/** Keys only dedupe inside a 500 ms bucket and nothing else reads them, so old
 * transcript keys can go. Each still holds a full copy of its line. */
export async function clearTranscriptKeys(before: number): Promise<void> {
  const d = await getDb();
  await d.execute("UPDATE events SET dedupe_key = NULL WHERE type = 'transcript' AND ts < $1", [before]);
}

export async function databaseBytes(): Promise<number> {
  const d = await getDb();
  const rows = await d.select<{ bytes: number }[]>(
    "SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()"
  );
  return rows[0]?.bytes ?? 0;
}

export async function vacuumDatabase(): Promise<void> {
  const d = await getDb();
  await d.execute("VACUUM");
  await d.execute("PRAGMA wal_checkpoint(TRUNCATE)");
}

export async function markEventsCompacted(at: number): Promise<void> {
  await setSetting(EVENTS_COMPACTED_AT_KEY, String(at));
}

export async function snoozeCompactionNudge(until: number): Promise<void> {
  await setSetting(COMPACTION_SNOOZED_UNTIL_KEY, String(until));
}

export async function compactionState(): Promise<{ compactedAt: number | null; snoozedUntil: number | null }> {
  const [compactedAt, snoozedUntil] = await Promise.all([
    getSetting(EVENTS_COMPACTED_AT_KEY),
    getSetting(COMPACTION_SNOOZED_UNTIL_KEY),
  ]);
  return {
    compactedAt: compactedAt ? Number(compactedAt) : null,
    snoozedUntil: snoozedUntil ? Number(snoozedUntil) : null,
  };
}

// --- Since-you-left delta (Phase 14a): a `tab_left` event marks the anchor;
// everything after it is the digest. Keyed by tab tether (survives
// `--resume` whether or not session_id changes), with a session_id fallback
// for rows that never carry a tab_id (outside-terminal sessions bound by cwd
// fallback, and every `transcript` row, whose JSON has no tab_id key). ---

/** Most recent moment the human left this tab, or null if never (first visit
 * — the landing note's job, not this one). */
export async function lastLeft(tether: string): Promise<number | null> {
  const d = await getDb();
  const rows = await d.select<{ ts: number | null }[]>(
    `SELECT MAX(ts) AS ts FROM events WHERE type = 'tab_left' AND json_extract(payload_json, '$.tab_id') = $1`,
    [tether]
  );
  return rows[0]?.ts ?? null;
}

/** Plan 058: first time the human came back to this tab after `since`
 * (Plan 057's tab_entered), or null if they haven't been recorded back. */
export async function firstEnteredSince(tether: string, since: number): Promise<number | null> {
  const d = await getDb();
  const rows = await d.select<{ ts: number | null }[]>(
    `SELECT MIN(ts) AS ts FROM events WHERE type = 'tab_entered' AND ts > $2 AND json_extract(payload_json, '$.tab_id') = $1`,
    [tether, since]
  );
  return rows[0]?.ts ?? null;
}

/** Every event on this tab's own session since `since`, oldest first —
 * the raw material `summarizeDelta` reduces. */
export async function eventsSince(
  tether: string,
  sessionId: string | null,
  since: number
): Promise<{ id: number; ts: number; type: string; payload_json: string }[]> {
  const d = await getDb();
  return d.select<{ id: number; ts: number; type: string; payload_json: string }[]>(
    `SELECT id, ts, type, payload_json FROM events
     WHERE ts > $1
       AND (
         json_extract(payload_json, '$.tab_id') = $2
         OR (json_extract(payload_json, '$.tab_id') IS NULL AND session_id = $3)
       )
     ORDER BY ts ASC`,
    [since, tether, sessionId ?? ""]
  );
}

/** Decisions opened on this project since `since` — scope to the tab's own
 * session with `scopeBySession` at the call site, same as every other
 * cwd-wide read. */
/** Plan 059: a tab's subagent lifecycle rows plus the parent session
 * boundaries `subagentState` needs. Keyed by tether like `eventsSince`, so
 * it follows the conversation actually in the tab even when the tab's bound
 * session is stale (a Claude /clear or in-tab /resume never rebinds — see
 * LANDMINES). `agent_id` is an id field only. */
export async function subagentEvents(tether: string, sessionId: string | null): Promise<SubagentEventRow[]> {
  const d = await getDb();
  return d.select<SubagentEventRow[]>(
    `SELECT id, ts, session_id, type, json_extract(payload_json, '$.agent_id') AS agent_id FROM events
     WHERE type IN ('hook:SubagentStart', 'hook:SubagentStop', 'hook:SessionStart', 'hook:SessionEnd')
       AND (
         json_extract(payload_json, '$.tab_id') = $1
         OR (json_extract(payload_json, '$.tab_id') IS NULL AND session_id = $2)
       )
     ORDER BY ts, id`,
    [tether, sessionId ?? ""]
  );
}

/** Plan 059: one validated usage snapshot from the Rust usage reader. */
export interface UsageRecordInput {
  agent: string;
  root_session_id: string;
  thread_id: string;
  response_id: string;
  source_ts: number;
  source_path: string;
  source_offset: number;
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
}

const USAGE_COLS = 13;
const isCount = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

/** Append usage snapshots; a replayed (source_path, source_offset) is ignored.
 * Rows failing validation are dropped (fail open). */
export async function addUsageRecords(tabId: string | null, projectKey: string | null, records: UsageRecordInput[]): Promise<void> {
  const valid = records.filter(
    (r) =>
      [r.agent, r.root_session_id, r.thread_id, r.response_id, r.source_path].every((s) => typeof s === "string" && s !== "") &&
      [r.source_ts, r.source_offset, r.input, r.cache_read, r.cache_write, r.output].every(isCount)
  );
  if (valid.length === 0) return;
  const d = await getDb();
  for (let i = 0; i < valid.length; i += 100) {
    const chunk = valid.slice(i, i + 100);
    const params: unknown[] = [];
    const values = chunk.map((r, j) => {
      params.push(r.agent, r.root_session_id, r.thread_id, r.response_id, tabId, projectKey, r.source_ts, r.source_path, r.source_offset, r.input, r.cache_read, r.cache_write, r.output);
      const b = j * USAGE_COLS;
      return `(${Array.from({ length: USAGE_COLS }, (_, k) => `$${b + k + 1}`).join(", ")})`;
    });
    await d.execute(
      `INSERT OR IGNORE INTO usage_records
         (agent, root_session_id, thread_id, response_id, tab_id, project_key, source_ts, source_path, source_offset, input, cache_read, cache_write, output)
       VALUES ${values.join(", ")}`,
      params
    );
  }
}

/** Plan 059: a tab's usage — latest snapshot per response, by source order.
 * Keyed by tether like `subagentEvents` (a tab's bound session goes stale
 * after /clear); untethered rows fall back to the session. */
export async function usageRows(tether: string, sessionId: string | null): Promise<UsageRow[]> {
  const d = await getDb();
  return d.select<UsageRow[]>(
    `SELECT agent, root_session_id, thread_id, source_ts, input, cache_read, cache_write, output FROM (
       SELECT *, ROW_NUMBER() OVER (
         PARTITION BY agent, thread_id, response_id ORDER BY source_ts DESC, source_offset DESC
       ) AS rn
       FROM usage_records
       WHERE tab_id = $1 OR (tab_id IS NULL AND root_session_id = $2)
     ) WHERE rn = 1`,
    [tether, sessionId ?? ""]
  );
}

/** Plan 071: tokens over every recorded session, per project root folder;
 * $1 = one project key, or NULL for all. Same latest-snapshot rule as
 * `usageRows`. Reads the whole table, so never run it per usage update. */
export const PROJECT_TOKENS_SQL = `SELECT project_key,
       COUNT(DISTINCT root_session_id) AS sessions,
       MIN(source_ts) AS since,
       SUM(MAX(input - cache_read - cache_write, 0)) AS fresh,
       SUM(cache_read) AS cache_read,
       SUM(cache_write) AS cache_write,
       SUM(output) AS output
     FROM (
       SELECT *, ROW_NUMBER() OVER (
         PARTITION BY agent, thread_id, response_id ORDER BY source_ts DESC, source_offset DESC
       ) AS rn
       FROM usage_records
       WHERE project_key IS NOT NULL AND ($1 IS NULL OR project_key = $1)
     ) WHERE rn = 1
     GROUP BY project_key`;

export async function projectTokenTotals(projectKey: string | null = null): Promise<ProjectTokens[]> {
  return (await getDb()).select<ProjectTokens[]>(PROJECT_TOKENS_SQL, [projectKey]);
}

export async function decisionsOpenedSince(cwd: string, since: number): Promise<Decision[]> {
  const d = await getDb();
  return d.select<Decision[]>(
    `SELECT * FROM decisions WHERE cwd = $1 AND status = 'open' AND ts > $2 ORDER BY ts DESC`,
    [cwd, since]
  );
}

// --- Re-entry (Phase 6): one row per Claude session, keyed by the tab's own
// tether uuid so a resumed session (new session_id) is still found under the
// same tab. ---

/** Written on every `SessionStart` for a tethered session. `agent` is the
 * adapter marker from the hook payload (see `types.ts`'s `HookPayload.agent`)
 * — undefined for Claude and any adapter without one yet; stored as NULL,
 * same as a legacy pre-adapter row. */
export async function upsertSessionBinding(
  sessionId: string,
  tabTether: string,
  projectKey: string,
  cwd: string,
  transcriptPath: string,
  agent?: string,
  tabTitle?: string,
  tabColor?: string
): Promise<void> {
  const d = await getDb();
  await d.execute(
    `INSERT INTO session_bindings
       (session_id, tab_tether, project_key, cwd, transcript_path, agent, tab_title, tab_color, active, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9)
     ON CONFLICT(session_id) DO UPDATE SET
       tab_tether = $2, project_key = $3, cwd = $4, transcript_path = $5, agent = $6,
       tab_title = $7, tab_color = $8, active = 1, updated_at = $9`,
    [
      sessionId,
      tabTether,
      projectKey,
      cwd,
      transcriptPath,
      agent ?? null,
      tabTitle ?? null,
      tabColor ?? null,
      Date.now(),
    ]
  );
}

/** A tab the user explicitly closed should not ghost back next launch. */
export async function deactivateSessionBinding(tabTether: string): Promise<void> {
  const d = await getDb();
  await d.execute("UPDATE session_bindings SET active = 0 WHERE tab_tether = $1", [tabTether]);
}

interface SessionBindingRow extends Omit<ReentryCandidate, "agent" | "tab_title" | "tab_color"> {
  updated_at: number;
  agent?: string | null;
  tab_title?: string | null;
  tab_color?: string | null;
}

function nonBlank(value: string | null | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  return value;
}

/** One row per tether: the most recently updated of its (possibly several,
 * for a tether resumed more than once) active session rows. */
export function latestPerTether(rows: SessionBindingRow[]): ReentryCandidate[] {
  const byTether = new Map<string, SessionBindingRow>();
  for (const r of rows) {
    const cur = byTether.get(r.tab_tether);
    if (!cur || r.updated_at > cur.updated_at) byTether.set(r.tab_tether, r);
  }
  return [...byTether.values()].map(
    ({ session_id, tab_tether, project_key, cwd, transcript_path, agent, tab_title, tab_color }) => ({
      session_id,
      tab_tether,
      project_key,
      cwd,
      transcript_path,
      tab_title: nonBlank(tab_title),
      tab_color: nonBlank(tab_color),
      agent: agent ?? undefined,
    })
  );
}

/** Startup ghost tabs: the most recent active session per tether. */
export async function reentryCandidates(): Promise<ReentryCandidate[]> {
  const d = await getDb();
  const rows = await d.select<SessionBindingRow[]>(
    `SELECT session_id, tab_tether, project_key, cwd, transcript_path, agent,
            tab_title, tab_color, updated_at
     FROM session_bindings WHERE active = 1`
  );
  return latestPerTether(rows);
}

/** Tab badges: open project-blocker count per project cwd (detected rows excluded). */
export async function blockerCounts(): Promise<Record<string, number>> {
  const d = await getDb();
  const rows = await d.select<{ cwd: string; n: number }[]>(
    `SELECT cwd, count(*) AS n FROM blockers WHERE resolved = 0 AND ${PROJECT_BLOCKER_SQL} GROUP BY cwd`
  );
  return Object.fromEntries(rows.map((r) => [r.cwd, r.n]));
}

// --- Fan-out spawn groups (Phase 7): rollup is a dumb SQL view over these two
// tables plus the existing events table — no new intelligence, no new event
// types (invariant #3). ---

export async function createSpawnGroup(
  id: string,
  parentTabId: string,
  label: string | null
): Promise<void> {
  const d = await getDb();
  await d.execute(
    "INSERT INTO spawn_groups (id, parent_tab_id, label, created_at) VALUES ($1, $2, $3, $4)",
    [id, parentTabId, label, Date.now()]
  );
}

export async function addSpawnMember(
  groupId: string,
  childTabId: string,
  cmd: string | null
): Promise<void> {
  const d = await getDb();
  await d.execute(
    "INSERT INTO spawn_group_members (group_id, child_tab_id, cmd, created_at) VALUES ($1, $2, $3, $4)",
    [groupId, childTabId, cmd, Date.now()]
  );
}

/** Pure lookup, split out from `groupsForTab` the same way `latestPerTether`
 * is split from `reentryCandidates` — so the round-trip logic is testable
 * without a live DB. A tab matches as parent (owns the group — possibly more
 * than one, if you fan out again from the same tab before clearing the last
 * one) or as a member (child_tab_id in spawn_group_members, at most one group
 * — a child tab is only ever created by a single launch). Parent groups sort
 * oldest-first: the original fan-out stays the one you land on, newer ones
 * push down rather than silently replacing it (the bug this fixes — a second
 * fan-out from the same tab used to be invisible until the first was fully
 * dismissed, since the old lookup returned only a single first-match). */
export function findGroupsForTab(
  tabId: string,
  groups: SpawnGroup[],
  members: SpawnGroupMember[]
): SpawnGroup[] {
  const asParent = groups
    .filter((g) => g.parent_tab_id === tabId)
    .sort((a, b) => a.created_at - b.created_at);
  if (asParent.length > 0) return asParent;
  const membership = members.find((m) => m.child_tab_id === tabId);
  if (!membership) return [];
  const group = groups.find((g) => g.id === membership.group_id);
  return group ? [group] : [];
}

/** Every group a tab belongs to, as parent or child — empty if it's in neither role. */
export async function groupsForTab(tabId: string): Promise<SpawnGroup[]> {
  const d = await getDb();
  const groups = await d.select<SpawnGroup[]>("SELECT * FROM spawn_groups");
  const members = await d.select<SpawnGroupMember[]>("SELECT * FROM spawn_group_members");
  return findGroupsForTab(tabId, groups, members);
}

/** Drop one child from its group (dismiss a lingering row from the rollup).
 * If that was the last member, the group itself is deleted too — an empty
 * group has nothing left to roll up and would otherwise sit orphaned in
 * `spawn_groups` forever with no card to show it on. */
export async function removeSpawnMember(groupId: string, childTabId: string): Promise<void> {
  const d = await getDb();
  await d.execute("DELETE FROM spawn_group_members WHERE group_id = $1 AND child_tab_id = $2", [
    groupId,
    childTabId,
  ]);
  const remaining = await d.select<{ n: number }[]>(
    "SELECT count(*) AS n FROM spawn_group_members WHERE group_id = $1",
    [groupId]
  );
  if ((remaining[0]?.n ?? 0) === 0) {
    await d.execute("DELETE FROM spawn_groups WHERE id = $1", [groupId]);
  }
}

/** Every tab that is a fan-out child in any group, regardless of which tab is
 * active — the tab-strip glow needs all of them at once, not just the
 * active tab's own rollup. */
export async function allFanOutChildTabIds(): Promise<string[]> {
  const d = await getDb();
  const rows = await d.select<{ child_tab_id: string }[]>(
    "SELECT DISTINCT child_tab_id FROM spawn_group_members"
  );
  return rows.map((r) => r.child_tab_id);
}

/** Every tab that is a fan-out parent (origin) in any group — ties the glow
 * back the other direction so the launching tab stays visually linked to its
 * children after they spawn. */
export async function allFanOutParentTabIds(): Promise<string[]> {
  const d = await getDb();
  const rows = await d.select<{ parent_tab_id: string }[]>(
    "SELECT DISTINCT parent_tab_id FROM spawn_groups"
  );
  return rows.map((r) => r.parent_tab_id);
}

export async function groupMembers(groupId: string): Promise<SpawnGroupMember[]> {
  const d = await getDb();
  return d.select<SpawnGroupMember[]>(
    "SELECT * FROM spawn_group_members WHERE group_id = $1 ORDER BY created_at",
    [groupId]
  );
}

/** Whether this session has ever landed a result, claimed or not — the
 * rollup's "done" status needs this (not just `unclaimedResults`) to tell
 * "finished and claimed" apart from "still running", and it must survive a
 * restart, so it reads the persisted events table rather than in-memory
 * `unseenStops`. */
export async function hasLandedResult(sessionId: string): Promise<boolean> {
  const d = await getDb();
  const rows = await d.select<{ n: number }[]>(
    "SELECT count(*) AS n FROM events WHERE type = 'result_landed' AND session_id = $1",
    [sessionId]
  );
  return (rows[0]?.n ?? 0) > 0;
}

// --- Worktree-bound tabs (Phase 9 "Isolate loop"): a lookup table, not a
// state machine (invariant #3) — close-time cleanup and re-entry both need
// to know a tab is worktree-bound even after a relaunch. ---

export async function createWorktreeTab(
  tabId: string,
  repoCwd: string,
  worktreePath: string,
  branch: string
): Promise<void> {
  const d = await getDb();
  await d.execute(
    "INSERT INTO worktree_tabs (tab_id, repo_cwd, worktree_path, branch, created_at) VALUES ($1, $2, $3, $4, $5)",
    [tabId, repoCwd, worktreePath, branch, Date.now()]
  );
}

export async function worktreeForTab(tabId: string): Promise<WorktreeTab | null> {
  const d = await getDb();
  const rows = await d.select<WorktreeTab[]>("SELECT * FROM worktree_tabs WHERE tab_id = $1", [tabId]);
  return rows[0] ?? null;
}

export async function deleteWorktreeTab(tabId: string): Promise<void> {
  const d = await getDb();
  await d.execute("DELETE FROM worktree_tabs WHERE tab_id = $1", [tabId]);
}

/** Every worktree-bound tab id — same "all of them, not just active" need
 * as `allFanOutChildTabIds`, for the tab-strip glow. */
export async function allWorktreeTabIds(): Promise<string[]> {
  const d = await getDb();
  const rows = await d.select<{ tab_id: string }[]>("SELECT tab_id FROM worktree_tabs");
  return rows.map((r) => r.tab_id);
}

// --- Plan 048 (Home dashboard): per-project pin/archive/purpose, same
// settings-table prefix pattern as mute_notifications:/board_collapsed:. ---

const PROJECT_PINNED_PREFIX = "project_pinned:";
const PROJECT_ARCHIVED_PREFIX = "project_archived:";
const PROJECT_PURPOSE_PREFIX = "project_purpose:";
const PROJECT_NICKNAME_PREFIX = "project_nickname:";

export async function setProjectNickname(cwd: string, nickname: string): Promise<void> {
  await setSetting(PROJECT_NICKNAME_PREFIX + cwd, nickname.trim());
}

export function selectProjectBookmark<T extends { projectKey: string }>(bookmarks: readonly T[], projectKey: string): T | undefined {
  return bookmarks.find((bookmark) => bookmark.projectKey === projectKey);
}

async function projectBookmarks() {
  return Promise.all((await listBookmarks()).map(async (bookmark) => ({
    ...bookmark, projectKey: await projectKeyOf(bookmark.cwd).catch(() => bookmark.cwd),
  })));
}

export async function projectIdentity(cwd: string) {
  const [nickname, bookmarks] = await Promise.all([getSetting(PROJECT_NICKNAME_PREFIX + cwd), projectBookmarks()]);
  const bookmark = selectProjectBookmark(bookmarks, cwd);
  return { nickname: nickname?.trim() || null, bookmarkName: bookmark?.name || null, bookmarkColor: bookmark?.color || null };
}

export async function isProjectPinned(cwd: string): Promise<boolean> {
  const d = await getDb();
  const rows = await d.select<{ value: string }[]>("SELECT value FROM settings WHERE key = $1", [
    PROJECT_PINNED_PREFIX + cwd,
  ]);
  return rows[0]?.value === "1";
}

export async function setProjectPinned(cwd: string, pinned: boolean): Promise<void> {
  await setSetting(PROJECT_PINNED_PREFIX + cwd, pinned ? "1" : "0");
}

export async function isProjectArchived(cwd: string): Promise<boolean> {
  const d = await getDb();
  const rows = await d.select<{ value: string }[]>("SELECT value FROM settings WHERE key = $1", [
    PROJECT_ARCHIVED_PREFIX + cwd,
  ]);
  return rows[0]?.value === "1";
}

/** Archiving/unarchiving is organization only — never touches a live
 * session, the board file, or any other project data (Plan 048 §3 Actions). */
export async function setProjectArchived(cwd: string, archived: boolean): Promise<void> {
  await setSetting(PROJECT_ARCHIVED_PREFIX + cwd, archived ? "1" : "0");
}

export async function getProjectPurpose(cwd: string): Promise<string | null> {
  return getSetting(PROJECT_PURPOSE_PREFIX + cwd);
}

export async function setProjectPurpose(cwd: string, purpose: string): Promise<void> {
  await setSetting(PROJECT_PURPOSE_PREFIX + cwd, purpose);
}

// --- Plan 048: Home start surface + Inbox badge — global shell prefs, same
// table as panel layout above. ---

const HOME_START_SURFACE_KEY = "home_start_surface";

export async function getHomeStartSurface(): Promise<"home" | "workspace"> {
  const saved = await getSetting(HOME_START_SURFACE_KEY);
  if (saved === "home" || saved === "workspace") return saved;
  const rows = await (await getDb()).select<{ has_history: number }[]>(
    `SELECT EXISTS (
      SELECT 1 FROM session_bindings UNION ALL SELECT 1 FROM bookmarks
      UNION ALL SELECT 1 FROM decisions UNION ALL SELECT 1 FROM blockers
      UNION ALL SELECT 1 FROM notes UNION ALL SELECT 1 FROM events
      UNION ALL SELECT 1 FROM settings WHERE key IN ('onboarding_version', 'tour_version', 'has_launched_session')
    ) AS has_history`
  );
  const surface = resolveHomeStartSurface(saved, rows[0]?.has_history === 1);
  // Persist the first resolved default: a fresh Home profile stays on Home
  // after its first session, without altering an existing profile's default.
  await setHomeStartSurface(surface);
  return surface;
}

export async function setHomeStartSurface(value: "home" | "workspace"): Promise<void> {
  await setSetting(HOME_START_SURFACE_KEY, value);
}

const INBOX_BADGE_KEY = "inbox_badge";

export async function getInboxBadgeEnabled(): Promise<boolean> {
  return (await getSetting(INBOX_BADGE_KEY)) !== "0"; // on by default
}

export async function setInboxBadgeEnabled(enabled: boolean): Promise<void> {
  await setSetting(INBOX_BADGE_KEY, enabled ? "1" : "0");
}

const TRAFFIC_SEEN_KEY = "traffic_seen";

/** Plan 050: true once a real Safe Router log was read; keeps Traffic visible
 * through a transient missing log so upgrades never silently drop it. */
export async function getTrafficSeen(): Promise<boolean> {
  return (await getSetting(TRAFFIC_SEEN_KEY)) === "1";
}

export async function setTrafficSeen(): Promise<void> {
  await setSetting(TRAFFIC_SEEN_KEY, "1");
}

const SIDEBAR_LM_PINNED_KEY = "sidebar_lm_pinned";

/** Explicit "show Sidebar LM in the sidebar" choice from Setup; null = no
 * choice yet (visibility falls back to the configured-extractor rule). */
export async function getSidebarLmPinned(): Promise<boolean | null> {
  const v = await getSetting(SIDEBAR_LM_PINNED_KEY);
  return v === "1" ? true : v === "0" ? false : null;
}

export async function setSidebarLmPinned(pinned: boolean): Promise<void> {
  await setSetting(SIDEBAR_LM_PINNED_KEY, pinned ? "1" : "0");
}

// --- Plan 048: project catalog. One repo-wide read of every project key the
// app has any record of — the Home screen's card list. ---

export interface ProjectCatalogEntry {
  projectKey: string;
  pinned: boolean;
  archived: boolean;
  /** Exempts a project from Home's 30-day "older projects" cutoff alongside
   * `pinned` (Plan 048 §3) — a bookmarked project stays a deliberate
   * shortcut even if nothing's happened there in a while. */
  bookmarked: boolean;
  purpose: string | null;
  nickname?: string | null;
  bookmarkName?: string | null;
  bookmarkColor?: string | null;
  /** A session bound to this project and not explicitly closed (this is a
   * DB-only proxy for "work in flight" — `session_bindings.active` survives
   * a relaunch but says nothing about whether a PTY is live right now. The
   * caller overlays real tab state on top; never treat this alone as
   * "currently running" — see Plan 048 §4.) */
  hasActiveSessionBinding: boolean;
  firstSeenAt: number | null;
  lastActivityAt: number | null;
}

interface ProjectKeyActivityRow {
  key: string;
  first_seen_at: number;
  last_activity_at: number;
}

/** Pure merge step, split out from `listProjectCatalog` the same way
 * `latestPerTether`/`findGroupsForTab` are split from their DB callers — so
 * the canonicalization/flag-combination logic is testable without a live
 * DB. `bookmarkKeys` must already be resolved (see `listProjectCatalog`);
 * this function does no further canonicalization of its own. */
export function buildProjectCatalog(
  activity: ProjectKeyActivityRow[],
  bookmarkKeys: string[],
  activeRows: { project_key: string; any_active: number }[],
  settingsRows: { key: string; value: string }[]
): ProjectCatalogEntry[] {
  const byKey = new Map<string, { firstSeenAt: number; lastActivityAt: number }>();
  for (const row of activity) {
    if (!row.key) continue;
    byKey.set(row.key, { firstSeenAt: row.first_seen_at, lastActivityAt: row.last_activity_at });
  }
  const bookmarked = new Set(bookmarkKeys);
  for (const key of bookmarked) {
    if (!byKey.has(key)) byKey.set(key, { firstSeenAt: 0, lastActivityAt: 0 });
  }

  const activeByKey = new Map(activeRows.map((r) => [r.project_key, r.any_active === 1]));

  const pinned = new Set<string>();
  const archived = new Set<string>();
  const purpose = new Map<string, string>();
  const nickname = new Map<string, string>();
  for (const row of settingsRows) {
    if (row.key.startsWith(PROJECT_PINNED_PREFIX)) {
      if (row.value === "1") pinned.add(row.key.slice(PROJECT_PINNED_PREFIX.length));
    } else if (row.key.startsWith(PROJECT_ARCHIVED_PREFIX)) {
      if (row.value === "1") archived.add(row.key.slice(PROJECT_ARCHIVED_PREFIX.length));
    } else if (row.key.startsWith(PROJECT_NICKNAME_PREFIX)) {
      nickname.set(row.key.slice(PROJECT_NICKNAME_PREFIX.length), row.value.trim());
    } else if (row.key.startsWith(PROJECT_PURPOSE_PREFIX)) {
      purpose.set(row.key.slice(PROJECT_PURPOSE_PREFIX.length), row.value);
    }
  }
  // A project only pinned/archived/purposed by hand, with no other activity
  // row anywhere (e.g. archived before it was ever bookmarked), still belongs
  // in the catalog.
  for (const key of [...pinned, ...archived, ...purpose.keys(), ...nickname.keys()]) {
    if (!byKey.has(key)) byKey.set(key, { firstSeenAt: 0, lastActivityAt: 0 });
  }

  return [...byKey.entries()].map(([projectKey, ts]) => ({
    projectKey,
    pinned: pinned.has(projectKey),
    archived: archived.has(projectKey),
    bookmarked: bookmarked.has(projectKey),
    purpose: purpose.get(projectKey) ?? null,
    nickname: nickname.get(projectKey) || null,
    hasActiveSessionBinding: activeByKey.get(projectKey) ?? false,
    firstSeenAt: ts.firstSeenAt || null,
    lastActivityAt: ts.lastActivityAt || null,
  }));
}

/** Distinct project keys unioned from every table that carries one, plus
 * bookmarks and pin/archive/purpose settings for a project with no other
 * activity yet. `bookmarks.cwd` is the one source stored via
 * `canonicalizeCwd` rather than the server-derived `project_key`
 * (`BookmarksBar`'s `onAdd` in App.tsx) — a bookmark aimed at a subdirectory
 * needs `projectKeyOf` here to land under the same catalog entry as a tab
 * opened at the repo root. Every other source already writes the
 * server-derived key, so no further canonicalization is needed for those. */
export async function listProjectCatalog(): Promise<ProjectCatalogEntry[]> {
  const d = await getDb();
  const activity = await d.select<ProjectKeyActivityRow[]>(
    `SELECT key, MIN(ts) AS first_seen_at, MAX(ts) AS last_activity_at FROM (
       SELECT project_key AS key, updated_at AS ts FROM session_bindings
       UNION ALL
       SELECT cwd, ts FROM decisions
       UNION ALL
       SELECT cwd, ts FROM blockers
       UNION ALL
       SELECT cwd, ts FROM notes
       UNION ALL
       SELECT json_extract(payload_json, '$.project_key'), ts FROM events
       WHERE type = 'attention_state_observed' AND json_extract(payload_json, '$.project_key') IS NOT NULL
     )
     WHERE key IS NOT NULL AND key != ''
     GROUP BY key`
  );
  const bookmarkRows = await projectBookmarks();
  const bookmarkKeys = bookmarkRows.map((row) => row.projectKey);
  const activeRows = await d.select<{ project_key: string; any_active: number }[]>(
    "SELECT project_key, MAX(active) AS any_active FROM session_bindings GROUP BY project_key"
  );
  const settingsRows = await d.select<{ key: string; value: string }[]>(
    "SELECT key, value FROM settings WHERE key LIKE $1 OR key LIKE $2 OR key LIKE $3 OR key LIKE $4",
    [PROJECT_PINNED_PREFIX + "%", PROJECT_ARCHIVED_PREFIX + "%", PROJECT_PURPOSE_PREFIX + "%", PROJECT_NICKNAME_PREFIX + "%"]
  );
  return buildProjectCatalog(activity, bookmarkKeys, activeRows, settingsRows).map((entry) => {
    const bookmark = selectProjectBookmark(bookmarkRows, entry.projectKey);
    return { ...entry, bookmarkName: bookmark?.name || null, bookmarkColor: bookmark?.color || null };
  });
}

// --- Plan 048: Project Overview reads. Project-wide (no tab/session scope),
// unlike SidePanel's tab-scoped equivalents — a project with no open tab at
// all must still show its Overview. ---

/** Every open decision for a project, regardless of which tab/session owns
 * it — SidePanel's `listDecisions` is tab-scoped on purpose; Overview is not. */
export const OPEN_PROJECT_DECISIONS_SQL = "SELECT * FROM decisions WHERE cwd = $1 AND status = 'open' ORDER BY ts DESC";

/** Open decisions for a project minus stale ones (Plan 051). The source query
 * stays the plain, uncapped one (Rust `dashboard_checks` pins it); staleness is
 * subtracted afterwards so the two concerns stay separate. */
export async function openDecisionsForProject(cwd: string): Promise<Decision[]> {
  const d = await getDb();
  const [open, stale] = await Promise.all([
    d.select<Decision[]>(OPEN_PROJECT_DECISIONS_SQL, [cwd]),
    d.select<{ id: number }[]>(`SELECT id FROM decisions WHERE cwd = $1 AND ${staleDecisionSql()}`, [cwd]),
  ]);
  const staleIds = new Set(stale.map((r) => r.id));
  return open.filter((row) => !staleIds.has(row.id));
}

export interface ProjectSessionRow {
  session_id: string;
  tab_tether: string;
  agent: string | null;
}

/** Every session ever bound to this project, live or long since closed —
 * the Work log and Workspaces sections both start from this. */
export async function projectSessions(cwd: string): Promise<ProjectSessionRow[]> {
  const d = await getDb();
  return d.select<ProjectSessionRow[]>(
    "SELECT DISTINCT session_id, tab_tether, agent FROM session_bindings WHERE project_key = $1",
    [cwd]
  );
}

export interface AgentTimeObservationRow {
  session_id: string;
  run_id: string;
  state: AgentState;
  observed_at: number;
}

/** Raw `attention_state_observed` rows for a project, across every session
 * — `observedAgentTime` (dashboard.ts) reduces this to hours. Not scoped to
 * the current run: Agent time is a historical total, not a live snapshot. */
export async function projectAgentTimeObservations(cwd: string): Promise<AgentTimeObservationRow[]> {
  const d = await getDb();
  return d.select<AgentTimeObservationRow[]>(
    `SELECT e.session_id AS session_id,
            json_extract(e.payload_json, '$.run_id') AS run_id,
            json_extract(e.payload_json, '$.state') AS state,
            CAST(json_extract(e.payload_json, '$.observed_at') AS INTEGER) AS observed_at
     FROM events e
     WHERE e.type = 'attention_state_observed'
       AND json_extract(e.payload_json, '$.project_key') = $1
     ORDER BY e.session_id, observed_at`,
    [cwd]
  );
}

/** Plan 057: a project's human-time events since `since`. */
export async function projectHumanTimeEvents(
  cwd: string,
  since: number
): Promise<{ tab_id: string; type: "tab_entered" | "tab_active" | "tab_left"; ts: number }[]> {
  const d = await getDb();
  return d.select(
    `SELECT json_extract(payload_json, '$.tab_id') AS tab_id, type, ts
     FROM events
     WHERE type IN ('tab_entered', 'tab_active', 'tab_left')
       AND ts >= $2
       AND json_extract(payload_json, '$.project_key') = $1
     ORDER BY ts`,
    [cwd, since]
  );
}

/** Project work-log ownership is the session, never the reused terminal tether.
 * One indexed join replaces one JSON/tether scan for every historical session.
 * SidePanel's tether-oriented eventsSince contract is intentionally separate. */
export const PROJECT_WORK_LOG_SQL = `SELECT e.id, e.session_id, e.ts, e.type, e.payload_json, b.agent
  FROM session_bindings b JOIN events e ON e.session_id = b.session_id
  WHERE b.project_key = $1 AND e.ts > $2 AND e.ts <= $3
    AND e.type IN ('transcript', 'hook:PostToolUse', 'hook:UserPromptSubmit')
  ORDER BY e.ts ASC, e.id ASC`;

export interface ProjectWorkLogRow {
  id: number;
  session_id: string;
  ts: number;
  type: string;
  payload_json: string;
  agent: string | null;
}

export async function projectWorkLogEvents(cwd: string, since: number, until: number): Promise<ProjectWorkLogRow[]> {
  return (await getDb()).select<ProjectWorkLogRow[]>(PROJECT_WORK_LOG_SQL, [cwd, since, until]);
}

/** Overview metadata plus canonical bookmark presentation for this project. */
export async function projectOverviewMetadata(cwd: string): Promise<ProjectCatalogEntry> {
  const d = await getDb();
  const [activity, settings, identity] = await Promise.all([
    d.select<{ first_seen_at: number | null; last_activity_at: number | null; any_active: number }[]>(
      `SELECT MIN(ts) AS first_seen_at, MAX(ts) AS last_activity_at, MAX(active) AS any_active FROM (
        SELECT updated_at AS ts, active FROM session_bindings WHERE project_key = $1
        UNION ALL SELECT ts, 0 FROM decisions WHERE cwd = $1
        UNION ALL SELECT ts, 0 FROM blockers WHERE cwd = $1
        UNION ALL SELECT ts, 0 FROM notes WHERE cwd = $1
        UNION ALL SELECT ts, 0 FROM events WHERE type = 'attention_state_observed'
          AND json_extract(payload_json, '$.project_key') = $1
      )`, [cwd]),
    d.select<{ key: string; value: string }[]>(
      'SELECT key, value FROM settings WHERE key IN ($1, $2, $3)',
      [PROJECT_PINNED_PREFIX + cwd, PROJECT_ARCHIVED_PREFIX + cwd, PROJECT_PURPOSE_PREFIX + cwd]),
    projectIdentity(cwd),
  ]);
  const values = new Map(settings.map((row) => [row.key, row.value]));
  return {
    projectKey: cwd,
    ...identity,
    pinned: values.get(PROJECT_PINNED_PREFIX + cwd) === '1',
    archived: values.get(PROJECT_ARCHIVED_PREFIX + cwd) === '1',
    purpose: values.get(PROJECT_PURPOSE_PREFIX + cwd) ?? null,
    bookmarked: false, // not used by Overview; catalog owns bookmark resolution
    hasActiveSessionBinding: activity[0]?.any_active === 1,
    firstSeenAt: activity[0]?.first_seen_at ?? null,
    lastActivityAt: activity[0]?.last_activity_at ?? null,
  };
}
