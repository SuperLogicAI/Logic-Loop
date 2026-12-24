//! Execute the frontend's actual repo SQL against SQLite fixtures. No JS
//! database shim or additional runtime dependency; sqlx is already in use.
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePool};
use sqlx::{Connection, Row, SqliteConnection};

fn repo_sql(name: &str, quote: char) -> String {
    let repo = include_str!("../../src/lib/repo.ts");
    let marker = format!("export const {name} = {quote}");
    let tail = repo.split_once(&marker).expect("repo SQL constant moved").1;
    tail.split_once(quote).expect("SQL literal end missing").0.to_string()
}

#[test]
fn project_work_log_uses_session_ownership_and_bounds() {
    tauri::async_runtime::block_on(async {
        let mut db = SqliteConnection::connect("sqlite::memory:").await.unwrap();
        sqlx::raw_sql("CREATE TABLE session_bindings (session_id TEXT PRIMARY KEY, project_key TEXT, tab_tether TEXT, agent TEXT);
          CREATE TABLE events (id INTEGER PRIMARY KEY, session_id TEXT, ts INTEGER, type TEXT, payload_json TEXT);
          CREATE INDEX idx_events_session ON events(session_id, ts);
          INSERT INTO session_bindings VALUES ('old','/p','shared','codex'), ('new','/p','shared','codex'),
            ('rebound','/p','new-tether','claude'), ('other','/other','shared','codex');
          INSERT INTO events VALUES
            (1,'old',11,'hook:UserPromptSubmit','{\"tab_id\":\"shared\"}'),
            (2,'new',12,'hook:UserPromptSubmit','{\"tab_id\":\"shared\"}'),
            (3,'rebound',13,'transcript','{\"tab_id\":\"old-tether\"}'),
            (4,'rebound',14,'transcript','{}'),
            (5,'other',15,'transcript','{\"tab_id\":\"shared\"}'),
            (6,'old',10,'transcript','{}'),
            (7,'old',21,'transcript','{}'),
            (8,'old',20,'hook:PostToolUse','{}'),
            (9,'old',16,'attention_state_observed','{}');")
            .execute(&mut db).await.unwrap();
        let sql = repo_sql("PROJECT_WORK_LOG_SQL", '`');
        let rows = sqlx::query(&sql).bind("/p").bind(10_i64).bind(20_i64).fetch_all(&mut db).await.unwrap();
        let ids: Vec<i64> = rows.iter().map(|row| row.get("id")).collect();
        assert_eq!(ids, vec![1, 2, 3, 4, 8]);
        assert_eq!(rows[0].get::<String, _>("session_id"), "old");
        assert_eq!(rows[1].get::<String, _>("session_id"), "new");
        assert!(sqlx::query(&sql).bind("/missing").bind(0_i64).bind(99_i64).fetch_all(&mut db).await.unwrap().is_empty());
    });
}

#[test]
fn project_decisions_match_source_open_count_without_a_silent_cap() {
    tauri::async_runtime::block_on(async {
        let mut db = SqliteConnection::connect("sqlite::memory:").await.unwrap();
        sqlx::raw_sql("CREATE TABLE decisions (id INTEGER PRIMARY KEY, cwd TEXT, status TEXT, ts INTEGER);
          CREATE TABLE attention_occurrences (decision_id INTEGER, archived INTEGER);
          INSERT INTO decisions VALUES (101,'/other','open',999), (102,'/p','answered',999), (103,'/p','dismissed',999);
          INSERT INTO attention_occurrences VALUES (1,1);")
          .execute(&mut db).await.unwrap();
        let sql = repo_sql("OPEN_PROJECT_DECISIONS_SQL", '"');
        for n in 1..=61_i64 {
            sqlx::query("INSERT INTO decisions VALUES ($1,'/p','open',$1)").bind(n).execute(&mut db).await.unwrap();
            if n == 33 || n == 61 {
                let rows = sqlx::query(&sql).bind("/p").fetch_all(&mut db).await.unwrap();
                assert_eq!(rows.len(), n as usize);
                assert!(rows.iter().any(|row| row.get::<i64, _>("id") == 1), "Inbox archival does not close a source decision");
            }
        }
    });
}

#[test]
fn hot_event_reads_use_their_indexes() {
    tauri::async_runtime::block_on(async {
        let repo = include_str!("../../src/lib/repo.ts");
        let valid_events = repo
            .split_once("WITH valid_events AS (").expect("valid_events moved").1
            .split_once("outstanding_results AS").expect("outstanding_results moved").0
            .trim_end()
            .trim_end_matches("),");
        let events_since = repo
            .split_once("`SELECT id, ts, type, payload_json FROM events").expect("eventsSince moved").1
            .split_once('`').expect("eventsSince end missing").0;
        let mut db = SqliteConnection::connect("sqlite::memory:").await.unwrap();
        sqlx::raw_sql("CREATE TABLE events (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
            payload_json TEXT NOT NULL, ts INTEGER NOT NULL, dedupe_key TEXT);
          CREATE INDEX idx_events_session ON events(session_id, ts);")
          .execute(&mut db).await.unwrap();
        sqlx::raw_sql(crate::EVENTS_TYPE_INDEX_SQL).execute(&mut db).await.unwrap();
        sqlx::raw_sql(crate::EVENTS_TS_INDEX_SQL).execute(&mut db).await.unwrap();
        let sql = format!(
            "EXPLAIN QUERY PLAN WITH valid_events AS ({valid_events})
             SELECT id FROM valid_events WHERE type = 'attention_state_observed'"
        );
        let plan = sqlx::query(&sql).fetch_all(&mut db).await.unwrap();
        assert!(
            plan.iter().any(|row| row.get::<String, _>("detail").contains("idx_events_type_ts")),
            "Attention reads fell back to a table scan"
        );
        let sql = format!("EXPLAIN QUERY PLAN SELECT id, ts, type, payload_json FROM events{events_since}");
        let plan = sqlx::query(&sql).bind(0_i64).bind("tab").bind("session").fetch_all(&mut db).await.unwrap();
        assert!(
            plan.iter().any(|row| row.get::<String, _>("detail").contains("idx_events_ts")),
            "eventsSince fell back to a table scan"
        );
    });
}

#[test]
fn transcript_cleanup_spares_other_rows_and_vacuums_through_a_pool() {
    tauri::async_runtime::block_on(async {
        let dir = std::env::temp_dir().join(format!("logic-loop-cleanup-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let options = SqliteConnectOptions::new()
            .filename(dir.join("cleanup.db"))
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal);
        let pool = SqlitePool::connect_with(options).await.unwrap();
        sqlx::raw_sql("CREATE TABLE events (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
            payload_json TEXT NOT NULL, ts INTEGER NOT NULL, dedupe_key TEXT);")
          .execute(&pool).await.unwrap();
        let payload = "x".repeat(32 * 1024);
        for id in 1..=200_i64 {
            sqlx::query("INSERT INTO events VALUES ($1, 's', 'transcript', $2, $1, NULL)")
                .bind(id).bind(&payload).execute(&pool).await.unwrap();
        }
        sqlx::query("INSERT INTO events VALUES (500, 's', 'hook:Stop', '{}', 500, NULL)").execute(&pool).await.unwrap();
        // An idle second connection must not stop VACUUM.
        let idle = pool.acquire().await.unwrap();

        let delete = repo_sql("DELETE_TRANSCRIPT_ROWS_SQL", '"');
        let ids = serde_json::to_string(&(1..=199).chain([500]).collect::<Vec<i64>>()).unwrap();
        sqlx::query(&delete).bind(ids).execute(&pool).await.unwrap();
        let left: Vec<i64> = sqlx::query_scalar("SELECT id FROM events ORDER BY id").fetch_all(&pool).await.unwrap();
        assert_eq!(left, [200, 500], "cleanup deleted a row it must keep");

        let pages = "SELECT page_count FROM pragma_page_count()";
        let before: i64 = sqlx::query_scalar(pages).fetch_one(&pool).await.unwrap();
        sqlx::query("VACUUM").execute(&pool).await.unwrap();
        sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)").execute(&pool).await.unwrap();
        let after: i64 = sqlx::query_scalar(pages).fetch_one(&pool).await.unwrap();
        assert!(after < before / 10, "VACUUM didn't shrink the file: {before} to {after} pages");

        drop(idle);
        pool.close().await;
        // Best effort: Windows can still hold the database file for a moment
        // after the pool closes, and that must not fail the test.
        std::fs::remove_dir_all(&dir).ok();
    });
}

#[test]
fn tool_events_read_is_bounded_by_time() {
    tauri::async_runtime::block_on(async {
        let mut db = SqliteConnection::connect("sqlite::memory:").await.unwrap();
        sqlx::raw_sql("CREATE TABLE events (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
            payload_json TEXT NOT NULL, ts INTEGER NOT NULL, dedupe_key TEXT);
          INSERT INTO events (id, session_id, type, payload_json, ts) VALUES
            (1,'s','hook:PostToolUse','{\"cwd\":\"/p\"}',99),
            (2,'s','hook:PostToolUse','{\"cwd\":\"/p\"}',100),
            (3,'s','hook:PostToolUse','{\"cwd\":\"/other\"}',101),
            (4,'s','hook:Stop','{\"cwd\":\"/p\"}',102),
            (5,'s','hook:PostToolUse','{\"cwd\":\"/p\"}',103),
            (6,'s','hook:PostToolUse','{\"cwd\":\"/p\"}',104);")
          .execute(&mut db).await.unwrap();
        sqlx::raw_sql(crate::EVENTS_TYPE_INDEX_SQL).execute(&mut db).await.unwrap();
        sqlx::raw_sql(crate::EVENTS_TS_INDEX_SQL).execute(&mut db).await.unwrap();
        let sql = repo_sql("LIST_TOOL_EVENTS_SQL", '`');
        for (limit, expected) in [(50_i64, vec![6_i64, 5, 2]), (2, vec![6, 5])] {
            let rows = sqlx::query(&sql).bind("/p").bind(limit).bind(100_i64).fetch_all(&mut db).await.unwrap();
            let ids: Vec<i64> = rows.iter().map(|row| row.get("id")).collect();
            assert_eq!(ids, expected);
        }
        // The bound must limit the index range, not just filter rows already read.
        let plan = sqlx::query(&format!("EXPLAIN QUERY PLAN {sql}"))
            .bind("/p").bind(50_i64).bind(100_i64).fetch_all(&mut db).await.unwrap();
        assert!(
            plan.iter().any(|row| row.get::<String, _>("detail").contains("idx_events_type_ts (type=? AND ts>?)")),
            "listToolEvents no longer seeks by type and time"
        );
    });
}

#[test]
fn project_tokens_count_each_response_once_per_project() {
    tauri::async_runtime::block_on(async {
        let mut db = SqliteConnection::connect("sqlite::memory:").await.unwrap();
        sqlx::raw_sql("CREATE TABLE usage_records (id INTEGER PRIMARY KEY, agent TEXT, root_session_id TEXT, thread_id TEXT,
            response_id TEXT, tab_id TEXT, project_key TEXT, source_ts INTEGER, source_path TEXT, source_offset INTEGER,
            input INTEGER, cache_read INTEGER, cache_write INTEGER, output INTEGER);
          INSERT INTO usage_records VALUES
            (1,'claude','s1','s1','r1','t','/p',10,'a',0, 100,70,20,1),
            (2,'claude','s1','s1','r1','t','/p',10,'a',9, 100,70,20,5),
            (3,'claude','s1','agent-x','r2','t','/p',11,'b',0, 30,0,0,2),
            (4,'codex','s2','s2','r1',NULL,'/p',12,'c',0, 8,3,0,4),
            (5,'claude','s3','s3','r3','t','/p/sub',5,'d',0, 1000,0,0,1000),
            (6,'claude','s4','s4','r4','t',NULL,1,'e',0, 1000,0,0,1000);")
          .execute(&mut db).await.unwrap();
        let sql = repo_sql("PROJECT_TOKENS_SQL", '`');
        let row = |r: &sqlx::sqlite::SqliteRow| {
            let n = |c: &str| r.get::<i64, _>(c);
            (r.get::<String, _>("project_key"), [n("sessions"), n("since"), n("fresh"), n("cache_read"), n("cache_write"), n("output")])
        };
        let one = sqlx::query(&sql).bind("/p").fetch_all(&mut db).await.unwrap();
        let expected = ("/p".to_string(), [2, 10, 45, 73, 20, 11]);
        assert_eq!(one.iter().map(row).collect::<Vec<_>>(), vec![expected.clone()]);
        let mut all: Vec<_> = sqlx::query(&sql).bind(None::<String>).fetch_all(&mut db).await.unwrap().iter().map(row).collect();
        all.sort();
        assert_eq!(all, vec![expected, ("/p/sub".to_string(), [1, 5, 1000, 0, 0, 1000])]);
        assert!(sqlx::query(&sql).bind("/none").fetch_all(&mut db).await.unwrap().is_empty());
    });
}
