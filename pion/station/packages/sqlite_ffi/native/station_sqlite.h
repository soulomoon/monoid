#ifndef PION_STATION_SQLITE_H
#define PION_STATION_SQLITE_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Direct C11 bridge over the `sqlite3_*` symbols exported by `libstillfail_shell.a`
// (bundled rusqlite), avoiding JSON serialization on hot SQLite paths.
// Handles are generation-checked indices into private C tables (never raw pointers)
// so double-close, double-finalize, and post-close calls fail safely without UAF.
// Threading contract: the internal handle-table mutex protects slot allocation/release
// only. Each SQLite connection handle and its prepared statement handles must be used
// serially by a single owner thread (matching SQLITE_OPEN_NO_MUTEX).

int64_t stq_open(const char *path, int32_t flags, int32_t busy_timeout_ms);
int32_t stq_close(int64_t db);
int64_t stq_table_use(int32_t what);
void *stq_errmsg(int64_t db, int64_t *out_len);
void *stq_errstr(int32_t rc, int64_t *out_len);
int32_t stq_exec(int64_t db, const char *sql);
int32_t stq_changes(int64_t db);
int64_t stq_total_changes(int64_t db);
int32_t stq_autocommit(int64_t db);
// Every page of `src`'s main database copied over `dst`'s in one step (`sqlite3_backup_*`, step -1): 0 once whole, else
// SQLite's code (`dst`'s errmsg says why; nothing of `dst` changed). Neither may have a transaction open, and no other
// thread may use either meanwhile (the single-owner contract, for both handles).
int32_t stq_backup(int64_t dst, int64_t src);
int32_t stq_wal_checkpoint(int64_t db, int32_t mode, int32_t *out_log, int32_t *out_ckpt);
int32_t stq_wal_checkpoint_hard(
    int64_t db,
    int32_t mode,
    int32_t temp_busy_ms,
    int32_t *out_log,
    int32_t *out_ckpt);

int64_t stq_prepare(int64_t db, const char *sql, int32_t sql_len, int32_t *out_rc);
int32_t stq_finalize(int64_t stmt);
int32_t stq_reset(int64_t stmt);
int32_t stq_clear_bindings(int64_t stmt);
int32_t stq_step(int64_t stmt);
// Single-owner thread contract: caller must serialize all calls on the same db/stmt handle.
int32_t stq_stmt_readonly(int64_t stmt);
int32_t stq_stmt_status(int64_t stmt, int32_t op, int32_t reset);
// Single-owner thread contract: caller must serialize all calls on the same db/stmt handle.
int32_t stq_bind_parameter_count(int64_t stmt);

// A budget on a connection (single owner thread, as the connection): at most `steps` VM steps (< 0: none), `ms`
// milliseconds from now (< 0: none), and (`give_way`) none while the process's waiting word is above 0. Checked by
// SQLite's progress handler, installed only while armed: a statement over it fails SQLITE_INTERRUPT. `disarm` says why
// it ran out (1 steps, 2 ms, 3 yield; 0 it did not); `steps` what it has seen (to within its look interval).
int32_t stq_budget_arm(int64_t db, int64_t steps, int64_t ms, int32_t give_way);
int32_t stq_budget_disarm(int64_t db);
int32_t stq_budget_by(int64_t db);
int64_t stq_budget_steps(int64_t db);
// A word that stops this connection (owner thread; NULL: none): while it is above 0 every statement fails
// SQLITE_INTERRUPT and every wait for another's lock gives up, armed or not (`disarm`/`by` say 4). The word is read
// atomically, written by any thread with `stq_word_store`, and lives as long as the connection.
int32_t stq_stop_on(int64_t db, const int64_t *word);
void stq_word_store(int64_t *word, int64_t v);
int64_t stq_word_load(const int64_t *word);
// Where the process counts what waits for it (an aligned 64-bit word read atomically, alive while any budget is).
void stq_set_waiting(const int64_t *word);
int32_t stq_waiting_now(void);
// A test's ceiling on every statement's steps outside a budget (0: none).
void stq_set_strict(int64_t steps);
int64_t stq_strict(void);
// The meter off (a benchmark's baseline alone).
void stq_set_meter_off(int32_t off);
int32_t stq_meter_off(void);
// The connection's page cache misses so far (`SQLITE_DBSTATUS_CACHE_MISS`).
int64_t stq_cache_misses(int64_t db);
// The meter, a table a connection (station_sqlite.c says how it is kept): a fingerprint's entry, a statement counted
// to it, the process's sums (JSON, `take` zeroes them), and one connection's last statements by fingerprint.
int32_t stq_meter_entry(int64_t db, int64_t hash, const uint8_t *text, int32_t len);
int64_t stq_meter_note(int64_t stmt, int64_t db, int32_t idx, int64_t us, int64_t ended_us, int32_t preempted);
int32_t stq_meter_note_exec(int64_t db, int32_t idx, int64_t steps, int64_t us, int64_t ended_us, int32_t preempted);
void *stq_meter_take(int32_t take, int64_t *out_len);
void *stq_meter_turn(int64_t db, int64_t since_us, int32_t most, int64_t *out_len);
void *stq_meter_last(int64_t db, int64_t n, int32_t most, int64_t *out_len);
int64_t stq_meter_noted(int64_t db);
// The calling thread's CPU time (ns), for a benchmark alone.
int64_t stq_thread_cpu_ns(void);

int32_t stq_bind_null(int64_t stmt, int32_t index);
int32_t stq_bind_int64(int64_t stmt, int32_t index, int64_t value);
int32_t stq_bind_double(int64_t stmt, int32_t index, double value);
int32_t stq_bind_text(int64_t stmt, int32_t index, const uint8_t *data, int32_t len);
int32_t stq_bind_blob(int64_t stmt, int32_t index, const uint8_t *data, int32_t len);

int32_t stq_column_count(int64_t stmt);
void *stq_column_name(int64_t stmt, int32_t index, int64_t *out_len);
int32_t stq_column_type(int64_t stmt, int32_t index);
int64_t stq_column_int64(int64_t stmt, int32_t index);
double stq_column_double(int64_t stmt, int32_t index);
void *stq_column_text(int64_t stmt, int32_t index, int64_t *out_len);
void *stq_column_blob(int64_t stmt, int32_t index, int64_t *out_len);

void *stq_format_js_double(double value, int64_t *out_len);
void stq_free(void *ptr);

#ifdef __cplusplus
}
#endif

#endif // PION_STATION_SQLITE_H
