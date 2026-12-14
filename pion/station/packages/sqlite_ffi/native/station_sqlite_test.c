// Unit tests for `station_sqlite.c` (plain -DNDEBUG, ASan+UBSan, TSan).
// Uses self-contained mock `sqlite3_*` symbols so `c-shims` runs with zero external library
// dependencies while thoroughly exercising handle tables, generation UAF guards,
// `stq_stmt_readonly`, `stq_bind_parameter_count`, `stq_reset` vs `stq_clear_bindings`,
// and concurrent table access.

#include "station_sqlite.h"

#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define REQUIRE(cond)                                                            \
    do {                                                                         \
        if (!(cond)) {                                                           \
            fprintf(stderr, "station_sqlite_test FAIL at %s:%d: %s\n", __FILE__, \
                    __LINE__, #cond);                                            \
            exit(1);                                                             \
        }                                                                        \
    } while (0)

struct sqlite3 {
    int flags;
    int busy_timeout;
    int changes;
    int autocommit;
    int progress_every;
    int (*progress)(void *);
    void *progress_arg;
    int (*busy)(void *, int);
    void *busy_arg;
    int cache_misses;
    int errcode;
};

struct sqlite3_stmt {
    int readonly;
    int param_count;
    int bound_mask;
    int reset_count;
    int clear_count;
    int vm_steps;
    struct sqlite3 *db;
    int pragma_busy; // `PRAGMA busy_timeout`: one row, the connection's busy timeout
};

typedef struct sqlite3 sqlite3;
typedef struct sqlite3_stmt sqlite3_stmt;

// The connection the mock opened last.
static sqlite3 *g_last_opened;

int sqlite3_open_v2(const char *filename, sqlite3 **db, int flags, const char *vfs) {
    (void)vfs;
    if (filename == NULL || strcmp(filename, "fail_open") == 0) {
        *db = NULL;
        return 14; // SQLITE_CANTOPEN
    }
    sqlite3 *conn = (sqlite3 *)calloc(1, sizeof(sqlite3));
    if (conn == NULL) {
        return 7; // SQLITE_NOMEM
    }
    conn->flags = flags;
    conn->autocommit = 1;
    *db = conn;
    __atomic_store_n(&g_last_opened, conn, __ATOMIC_RELAXED);
    return 0;
}

void sqlite3_progress_handler(sqlite3 *db, int n, int (*cb)(void *), void *arg) {
    db->progress_every = n;
    db->progress = n > 0 ? cb : NULL;
    db->progress_arg = n > 0 ? arg : NULL;
}

int sqlite3_db_status(sqlite3 *db, int op, int *cur, int *hiwtr, int resetFlg) {
    (void)resetFlg;
    *cur = op == 8 ? db->cache_misses : 0;
    *hiwtr = 0;
    return 0;
}

// Runs the VM `steps` steps as SQLite would, its progress handler looked at every `progress_every`: the step it was
// interrupted at, or -1.
static int run_steps(sqlite3 *db, int steps) {
    for (int i = 1; i <= steps; i++) {
        if (db->progress != NULL && db->progress_every > 0 && i % db->progress_every == 0 && db->progress(db->progress_arg)) {
            return i;
        }
    }
    return -1;
}

// A backup as SQLite's: refused while `dst` has a transaction open; otherwise each page in one step.
struct sqlite3_backup {
    sqlite3 *dst;
    sqlite3 *src;
    int rc;
};
typedef struct sqlite3_backup sqlite3_backup;
static int g_backups_done;

sqlite3_backup *sqlite3_backup_init(sqlite3 *dst, const char *dst_name, sqlite3 *src, const char *src_name) {
    if (dst == NULL || src == NULL || strcmp(dst_name, "main") != 0 || strcmp(src_name, "main") != 0 || !dst->autocommit) {
        return NULL;
    }
    sqlite3_backup *b = (sqlite3_backup *)calloc(1, sizeof(sqlite3_backup));
    REQUIRE(b != NULL);
    b->dst = dst;
    b->src = src;
    return b;
}

int sqlite3_backup_step(sqlite3_backup *b, int pages) {
    b->rc = pages < 0 && b->src->autocommit ? 101 : 5; // SQLITE_DONE, else SQLITE_BUSY
    return b->rc;
}

int sqlite3_backup_finish(sqlite3_backup *b) {
    int rc = b->rc == 101 ? 0 : b->rc;
    if (rc == 0) {
        g_backups_done++;
    }
    free(b);
    return rc;
}

int sqlite3_close_v2(sqlite3 *db) {
    free(db);
    return 0;
}

int sqlite3_busy_timeout(sqlite3 *db, int ms) {
    if (db != NULL) {
        db->busy_timeout = ms;
        db->busy = NULL;
        db->busy_arg = NULL;
    }
    return 0;
}

int sqlite3_busy_handler(sqlite3 *db, int (*cb)(void *, int), void *arg) {
    db->busy = cb;
    db->busy_arg = arg;
    db->busy_timeout = -1;
    return 0;
}

int sqlite3_exec(sqlite3 *db, const char *sql, void *callback, void *arg, char **errmsg) {
    (void)callback;
    (void)arg;
    (void)errmsg;
    if (db == NULL || sql == NULL) {
        return 21;
    }
    return 0;
}

int sqlite3_errcode(sqlite3 *db) {
    return db != NULL ? db->errcode : 0;
}

const char *sqlite3_errmsg(sqlite3 *db) {
    return db != NULL ? "mock errmsg" : "out of memory";
}

const char *sqlite3_errstr(int rc) {
    return rc == 14 ? "unable to open database file" : "mock errstr";
}

int sqlite3_changes(sqlite3 *db) {
    return db != NULL ? db->changes : 0;
}

int64_t sqlite3_total_changes64(sqlite3 *db) {
    return db != NULL ? (int64_t)db->changes : 0;
}

int sqlite3_get_autocommit(sqlite3 *db) {
    return db != NULL ? db->autocommit : 1;
}

int sqlite3_wal_checkpoint_v2(sqlite3 *db, const char *zDb, int eMode, int *pnLog, int *pnCkpt) {
    (void)db;
    (void)zDb;
    (void)eMode;
    if (pnLog != NULL) *pnLog = 0;
    if (pnCkpt != NULL) *pnCkpt = 0;
    return 0;
}

int sqlite3_prepare_v2(sqlite3 *db, const char *sql, int bytes, sqlite3_stmt **stmt, const char **tail) {
    (void)tail;
    if (sql != NULL && bytes < 0) {
        bytes = (int)strlen(sql); // as SQLite reads -1: to its NUL
    }
    if (sql == NULL || bytes <= 0) {
        *stmt = NULL;
        return 1;
    }
    sqlite3_stmt *s = (sqlite3_stmt *)calloc(1, sizeof(sqlite3_stmt));
    if (s == NULL) {
        return 7;
    }
    s->readonly = (bytes >= 6 && memcmp(sql, "SELECT", 6) == 0) ? 1 : 0;
    int qmarks = 0;
    for (int i = 0; i < bytes; i++) {
        if (sql[i] == '?') {
            qmarks++;
        }
    }
    s->param_count = qmarks;
    s->db = db;
    s->pragma_busy = sql != NULL && strcmp(sql, "PRAGMA busy_timeout") == 0;
    *stmt = s;
    return 0;
}

int sqlite3_finalize(sqlite3_stmt *stmt) {
    free(stmt);
    return 0;
}

int sqlite3_reset(sqlite3_stmt *stmt) {
    if (stmt == NULL) return 21;
    stmt->reset_count++;
    return 0;
}

int sqlite3_clear_bindings(sqlite3_stmt *stmt) {
    if (stmt == NULL) return 21;
    stmt->bound_mask = 0;
    stmt->clear_count++;
    return 0;
}

int sqlite3_step(sqlite3_stmt *stmt) {
    if (stmt == NULL) return 21;
    stmt->vm_steps++;
    if (stmt->pragma_busy && stmt->vm_steps == 1) return 100; // SQLITE_ROW
    return 101; // SQLITE_DONE
}

int sqlite3_stmt_readonly(sqlite3_stmt *stmt) {
    return stmt != NULL ? stmt->readonly : 0;
}

int sqlite3_stmt_status(sqlite3_stmt *stmt, int op, int resetFlg) {
    if (stmt == NULL) return 0;
    int val = (op == 4) ? stmt->vm_steps : 0;
    if (resetFlg && op == 4) {
        stmt->vm_steps = 0;
    }
    return val;
}

int sqlite3_bind_parameter_count(sqlite3_stmt *stmt) {
    return stmt != NULL ? stmt->param_count : 0;
}

int sqlite3_bind_null(sqlite3_stmt *stmt, int i) {
    if (stmt == NULL || i < 1 || i > 30) return 21;
    stmt->bound_mask |= (1 << i);
    return 0;
}

int sqlite3_bind_int64(sqlite3_stmt *stmt, int i, int64_t v) {
    (void)v;
    return sqlite3_bind_null(stmt, i);
}

int sqlite3_bind_double(sqlite3_stmt *stmt, int i, double v) {
    (void)v;
    return sqlite3_bind_null(stmt, i);
}

int sqlite3_bind_text(sqlite3_stmt *stmt, int i, const char *v, int n, void (*destructor)(void *)) {
    (void)v;
    (void)n;
    (void)destructor;
    return sqlite3_bind_null(stmt, i);
}

int sqlite3_bind_blob(sqlite3_stmt *stmt, int i, const void *v, int n, void (*destructor)(void *)) {
    (void)v;
    (void)n;
    (void)destructor;
    return sqlite3_bind_null(stmt, i);
}

int sqlite3_column_count(sqlite3_stmt *stmt) {
    (void)stmt;
    return 0;
}

const char *sqlite3_column_name(sqlite3_stmt *stmt, int i) {
    (void)stmt;
    (void)i;
    return "";
}

int sqlite3_column_type(sqlite3_stmt *stmt, int i) {
    (void)stmt;
    (void)i;
    return 5;
}

int64_t sqlite3_column_int64(sqlite3_stmt *stmt, int i) {
    (void)i;
    return stmt != NULL && stmt->pragma_busy ? stmt->db->busy_timeout : 0;
}

double sqlite3_column_double(sqlite3_stmt *stmt, int i) {
    (void)stmt;
    (void)i;
    return 0.0;
}

const unsigned char *sqlite3_column_text(sqlite3_stmt *stmt, int i) {
    (void)stmt;
    (void)i;
    return (const unsigned char *)"";
}

const void *sqlite3_column_blob(sqlite3_stmt *stmt, int i) {
    (void)stmt;
    (void)i;
    return "";
}

int sqlite3_column_bytes(sqlite3_stmt *stmt, int i) {
    (void)stmt;
    (void)i;
    return 0;
}

static void *worker_thread(void *arg) {
    int id = *(int *)arg;
    for (int iter = 0; iter < 50; iter++) {
        int64_t db = stq_open("ok.db", 2 | 64 | 32768, 250);
        REQUIRE(db > 0);
        int32_t rc = 0;
        const char *sql = (id % 2 == 0) ? "SELECT ? + ? + ?" : "INSERT INTO t VALUES (?, ?)";
        int64_t st = stq_prepare(db, sql, (int32_t)strlen(sql), &rc);
        REQUIRE(st > 0 && rc == 0);
        REQUIRE(stq_stmt_readonly(st) == (id % 2 == 0 ? 1 : 0));
        REQUIRE(stq_bind_parameter_count(st) == (id % 2 == 0 ? 3 : 2));
        REQUIRE(stq_reset(st) == 0);
        REQUIRE(stq_clear_bindings(st) == 0);
        REQUIRE(stq_finalize(st) == 0);
        REQUIRE(stq_stmt_readonly(st) == 0);
        REQUIRE(stq_bind_parameter_count(st) == 0);
        REQUIRE(stq_close(db) == 0);
    }
    return NULL;
}

// The two races of the unlocked lookups (the head of station_sqlite.c): a handle closed by its holder and looked up
// again while another thread takes its slot (`stale_churn`), and a live handle stepped, bound and read while other
// threads open, prepare, finalize and close beside it (`held_live`). Under TSan neither may report; in any build a
// stale handle never reaches what took its slot.
#define CHURN_ROUNDS 2000
static int g_held_done = 0;

static void *stale_churn(void *arg) {
    int id = *(int *)arg;
    for (int i = 0; i < CHURN_ROUNDS; i++) {
        int64_t db = stq_open("churn.db", 2 | 64 | 32768, 0);
        REQUIRE(db > 0);
        int32_t rc = 0;
        const char *sql = "SELECT ? + ? + ?";
        int64_t st = stq_prepare(db, sql, (int32_t)strlen(sql), &rc);
        REQUIRE(st > 0 && rc == 0);
        REQUIRE(stq_bind_int64(st, 1, (int64_t)(id * CHURN_ROUNDS + i)) == 0);
        REQUIRE(stq_bind_parameter_count(st) == 3);
        REQUIRE(stq_reset(st) == 0);
        REQUIRE(stq_finalize(st) == 0);
        REQUIRE(stq_close(db) == 0);
        // (its slots free now, maybe taken by another thread this moment: the stale handles reach nothing)
        REQUIRE(stq_bind_int64(st, 1, 1) == 21);
        REQUIRE(stq_bind_parameter_count(st) == 0);
        REQUIRE(stq_stmt_readonly(st) == 0);
        REQUIRE(stq_column_int64(st, 0) == 0);
        REQUIRE(stq_changes(db) == 0);
        REQUIRE(stq_meter_entry(db, 1, (const uint8_t *)"x", 1) == -1);
        REQUIRE(stq_finalize(st) == 21);
        REQUIRE(stq_close(db) == 21);
    }
    return NULL;
}

static void *held_live(void *arg) {
    (void)arg;
    int64_t db = stq_open("held.db", 2 | 64 | 32768, 0);
    REQUIRE(db > 0);
    int32_t rc = 0;
    const char *sql = "SELECT ? + ?";
    int64_t st = stq_prepare(db, sql, (int32_t)strlen(sql), &rc);
    REQUIRE(st > 0 && rc == 0);
    while (!__atomic_load_n(&g_held_done, __ATOMIC_ACQUIRE)) {
        REQUIRE(stq_bind_int64(st, 1, 7) == 0);
        REQUIRE(stq_bind_parameter_count(st) == 2);
        REQUIRE(stq_stmt_readonly(st) == 1);
        REQUIRE(stq_reset(st) == 0);
        REQUIRE(stq_autocommit(db) == 1);
    }
    REQUIRE(stq_finalize(st) == 0);
    REQUIRE(stq_close(db) == 0);
    return NULL;
}

// The one holder thread a handle has (the head of station_sqlite.c), which this layer cannot type: every build of this
// test notes each slot's thread (`-DSTQ_OWNER_CHECK`) and another thread's use of a handle is caught.
void stq_test_on_owner_violation(void (*on)(int64_t));
static int64_t g_owner_caught = 0;
static void owner_caught(int64_t h) {
    (void)h;
    __atomic_add_fetch(&g_owner_caught, 1, __ATOMIC_RELAXED);
}

typedef struct {
    int64_t db;
    int64_t st;
    int64_t st2;
} owner_handles_t;

static void *off_owner(void *arg) {
    owner_handles_t *hs = (owner_handles_t *)arg;
    (void)stq_stmt_readonly(hs->st);
    (void)stq_bind_int64(hs->st, 1, 1);
    (void)stq_changes(hs->db);
    (void)stq_finalize(hs->st2);
    return NULL;
}

static void test_owner_thread(void) {
    stq_test_on_owner_violation(owner_caught);
    int64_t db = stq_open("owner.db", 2 | 64 | 32768, 0);
    REQUIRE(db > 0);
    int32_t rc = 0;
    const char *sql = "SELECT ? + ?";
    int64_t st = stq_prepare(db, sql, (int32_t)strlen(sql), &rc);
    int64_t st2 = stq_prepare(db, sql, (int32_t)strlen(sql), &rc);
    REQUIRE(st > 0 && st2 > 0 && rc == 0);
    // (its own thread: never caught)
    REQUIRE(stq_stmt_readonly(st) == 1 && stq_changes(db) == 0);
    REQUIRE(__atomic_load_n(&g_owner_caught, __ATOMIC_RELAXED) == 0);
    owner_handles_t hs = {db, st, st2};
    pthread_t other;
    REQUIRE(pthread_create(&other, NULL, off_owner, &hs) == 0);
    REQUIRE(pthread_join(other, NULL) == 0);
    // (each of the four calls from the other thread caught: a statement read, bound, its connection read, one finalized)
    REQUIRE(__atomic_load_n(&g_owner_caught, __ATOMIC_RELAXED) == 4);
    REQUIRE(stq_finalize(st) == 0);
    REQUIRE(stq_close(db) == 0);
    REQUIRE(__atomic_load_n(&g_owner_caught, __ATOMIC_RELAXED) == 4);
    stq_test_on_owner_violation(NULL);
}

static void test_unlocked_lookups(void) {
    // (one slot closed and taken again: the old handle is refused, the new one works)
    int64_t a = stq_open("reuse.db", 2 | 64 | 32768, 0);
    REQUIRE(a > 0);
    REQUIRE(stq_close(a) == 0);
    int64_t b = stq_open("reuse.db", 2 | 64 | 32768, 0);
    REQUIRE(b > 0 && (b & 0xFFFF) == (a & 0xFFFF) && b != a);
    REQUIRE(stq_budget_arm(a, 1, -1, 0) == 21 && stq_budget_arm(b, 1, -1, 0) == 0 && stq_budget_disarm(b) == 0);
    REQUIRE(stq_close(a) == 21 && stq_close(b) == 0);
    int64_t before_dbs = stq_table_use(0), before_stmts = stq_table_use(2);
    pthread_t held;
    REQUIRE(pthread_create(&held, NULL, held_live, NULL) == 0);
    pthread_t threads[4];
    int ids[4] = {0, 1, 2, 3};
    for (int i = 0; i < 4; i++) {
        REQUIRE(pthread_create(&threads[i], NULL, stale_churn, &ids[i]) == 0);
    }
    for (int i = 0; i < 4; i++) {
        REQUIRE(pthread_join(threads[i], NULL) == 0);
    }
    __atomic_store_n(&g_held_done, 1, __ATOMIC_RELEASE);
    REQUIRE(pthread_join(held, NULL) == 0);
    REQUIRE(stq_table_use(0) == before_dbs && stq_table_use(2) == before_stmts);
    REQUIRE(stq_table_use(1) >= 2 && stq_table_use(3) >= 2);
}

static void test_budgets(void) {
    int64_t db = stq_open("budget.db", 2 | 64 | 32768, 0);
    REQUIRE(db > 0);
    sqlite3 *conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    REQUIRE(conn != NULL && conn->progress == NULL);
    // No budget armed: no handler, nothing interrupted.
    REQUIRE(run_steps(conn, 100000) == -1);
    // Steps: 100, looked at every 12 (an eighth of it): interrupted at the first look past 100.
    REQUIRE(stq_budget_arm(db, 100, -1, 0) == 0);
    REQUIRE(conn->progress != NULL && conn->progress_every == 12);
    REQUIRE(run_steps(conn, 100000) == 108);
    REQUIRE(stq_budget_by(db) == 1);
    REQUIRE(stq_budget_steps(db) == 108);
    REQUIRE(stq_budget_disarm(db) == 1);
    REQUIRE(conn->progress == NULL);
    // A deadline already passed: the first look.
    REQUIRE(stq_budget_arm(db, -1, 0, 0) == 0);
    REQUIRE(conn->progress_every == 1000);
    REQUIRE(run_steps(conn, 100000) == 1000);
    REQUIRE(stq_budget_disarm(db) == 2);
    // Giving way: not while nothing waits, at the first look once something does.
    static int64_t waiting = 0;
    stq_set_waiting(&waiting);
    REQUIRE(stq_budget_arm(db, -1, -1, 1) == 0);
    REQUIRE(run_steps(conn, 5000) == -1);
    __atomic_store_n(&waiting, 1, __ATOMIC_RELEASE);
    REQUIRE(run_steps(conn, 5000) == 1000);
    REQUIRE(stq_budget_disarm(db) == 3);
    REQUIRE(stq_waiting_now() == 1);
    // A budget that did not run out says so.
    REQUIRE(stq_budget_arm(db, 1000000, 60000, 0) == 0);
    REQUIRE(run_steps(conn, 5000) == -1);
    REQUIRE(stq_budget_disarm(db) == 0);
    stq_set_waiting(NULL);
    REQUIRE(stq_waiting_now() == 0);
    // A budget of time bounds waiting on another's lock: given up at once past its deadline (by ms), the connection's
    // own busy timeout put back as it is let go of; one of steps alone leaves the busy timeout as it is.
    int64_t waits = stq_open("busy.db", 2 | 64 | 32768, 250);
    sqlite3 *wconn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    REQUIRE(waits > 0 && wconn->busy_timeout == 250);
    REQUIRE(stq_budget_arm(waits, -1, 0, 0) == 0);
    REQUIRE(wconn->busy != NULL && wconn->busy(wconn->busy_arg, 0) == 0);
    REQUIRE(stq_budget_disarm(waits) == 2);
    REQUIRE(wconn->busy == NULL && wconn->busy_timeout == 250);
    REQUIRE(stq_budget_arm(waits, -1, 60000, 0) == 0);
    REQUIRE(wconn->busy(wconn->busy_arg, 0) == 1);
    REQUIRE(stq_budget_disarm(waits) == 0);
    REQUIRE(stq_budget_arm(waits, 100, -1, 0) == 0);
    REQUIRE(wconn->busy == NULL && wconn->busy_timeout == 250);
    REQUIRE(stq_budget_disarm(waits) == 0);
    // (a busy timeout set since the open, as `PRAGMA busy_timeout` sets it: the one put back)
    wconn->busy_timeout = 400;
    REQUIRE(stq_budget_arm(waits, -1, 0, 0) == 0);
    REQUIRE(stq_budget_disarm(waits) == 0);
    REQUIRE(wconn->busy == NULL && wconn->busy_timeout == 400);
    REQUIRE(stq_close(waits) == 0);
    conn->cache_misses = 7;
    REQUIRE(stq_cache_misses(db) == 7);
    // The meter: a fingerprint's entry, statements counted to it (the connection's cache misses from its open: the
    // first statement's too), the sums taken (the table and its last statements emptied, a generation begun: an entry
    // looked up before is stale, looked up again), one connection's last statements, and a closed connection's sums
    // kept for the next take.
    int32_t prc = 0;
    int64_t st = stq_prepare(db, "SELECT 1", 8, &prc);
    REQUIRE(st > 0);
    int32_t e1 = stq_meter_entry(db, 0x1234, (const uint8_t *)"SELECT \"q\" ?", 13);
    REQUIRE(e1 == 0 && stq_meter_entry(db, 0x1234, (const uint8_t *)"x", 1) == 0);
    int64_t noted0 = stq_meter_noted(db);
    REQUIRE(noted0 >= 0);
    REQUIRE(stq_meter_note(st, db, e1, 40, 1000, 0) >= 0);
    conn->cache_misses = 9;
    REQUIRE(stq_meter_note(st, db, e1, 60, 2000, 1) >= 0);
    int64_t len = 0;
    char *j = (char *)stq_meter_turn(db, 1500, 3, &len);
    REQUIRE(strstr(j, "\"calls\":1") && strstr(j, "\"us\":60") && strstr(j, "\"lost\":false"));
    stq_free(j);
    // The last statements by count (`stq_meter_noted` before and after): the newest one, both, and more than were kept.
    REQUIRE(stq_meter_noted(db) == noted0 + 2);
    j = (char *)stq_meter_last(db, 1, 3, &len);
    REQUIRE(strstr(j, "\"calls\":1") && strstr(j, "\"us\":60") && strstr(j, "\"lost\":false"));
    stq_free(j);
    j = (char *)stq_meter_last(db, 2, 3, &len);
    REQUIRE(strstr(j, "\"calls\":2") && strstr(j, "\"us\":100") && strstr(j, "\"lost\":false"));
    stq_free(j);
    j = (char *)stq_meter_last(db, 0, 3, &len);
    REQUIRE(strstr(j, "\"top\":[]") && strstr(j, "\"lost\":false"));
    stq_free(j);
    j = (char *)stq_meter_last(db, 1025, 3, &len);
    REQUIRE(strstr(j, "\"lost\":true"));
    stq_free(j);
    j = (char *)stq_meter_take(1, &len);
    REQUIRE(j != NULL && strstr(j, "\"fp\":\"0000000000001234\"") && strstr(j, "\"text\":\"SELECT \\\"q\\\" ?\"") && strstr(j, "\"calls\":2") && strstr(j, "\"us\":100") && strstr(j, "\"preempted\":1") && strstr(j, "\"misses\":9"));
    stq_free(j);
    j = (char *)stq_meter_take(1, &len);
    REQUIRE(strstr(j, "\"entries\":[]") != NULL);
    stq_free(j);
    j = (char *)stq_meter_turn(db, 0, 3, &len);
    REQUIRE(strstr(j, "\"top\":[]") != NULL);
    stq_free(j);
    // (taken: the statements named by count before it are no longer kept, the count left be)
    REQUIRE(stq_meter_noted(db) == noted0 + 2);
    j = (char *)stq_meter_last(db, 1, 3, &len);
    REQUIRE(strstr(j, "\"top\":[]") && strstr(j, "\"lost\":true"));
    stq_free(j);
    REQUIRE(stq_meter_note(st, db, e1, 5, 3000, 0) == -2);
    int32_t e2 = stq_meter_entry(db, 0x1234, (const uint8_t *)"SELECT \"q\" ?", 13);
    REQUIRE(e2 != e1 && e2 >= 0);
    REQUIRE(stq_meter_note(st, db, e2, 5, 3000, 0) >= 0);
    // A table full and never taken: it spills (its sums to `other`, the last statements keeping their own
    // fingerprints), and the fingerprint past it has an entry of its own at once.
    for (int64_t h = 0; h < 511; h++) {
        REQUIRE(stq_meter_entry(db, 0x5000 + h, (const uint8_t *)"f", 1) >= 0);
    }
    int32_t past = stq_meter_entry(db, 0x9999, (const uint8_t *)"new", 3);
    REQUIRE(past % 1024 == 0 && past / 1024 != e2 / 1024);
    REQUIRE(stq_meter_note(st, db, e2, 5, 3100, 0) == -2);
    REQUIRE(stq_meter_note(st, db, past, 7, 3200, 0) >= 0);
    j = (char *)stq_meter_turn(db, 2900, 3, &len);
    REQUIRE(strstr(j, "\"fp\":\"0000000000009999\"") && strstr(j, "\"text\":\"new\"") && strstr(j, "\"fp\":\"0000000000001234\"") && strstr(j, "\"text\":\"SELECT \\\"q\\\" ?\""));
    stq_free(j);
    j = (char *)stq_meter_take(1, &len);
    REQUIRE(strstr(j, "\"fp\":\"0000000000009999\"") && strstr(j, "\"other\":{\"calls\":1,"));
    stq_free(j);
    e2 = stq_meter_entry(db, 0x1234, (const uint8_t *)"SELECT \"q\" ?", 13);
    REQUIRE(stq_meter_note(st, db, e2, 5, 3000, 0) >= 0);
    REQUIRE(stq_finalize(st) == 0);
    REQUIRE(stq_meter_note(st, db, e2, 5, 3000, 0) == -1);
    // Closed: its budget and handle gone; a stale handle arms nothing; its sums kept for the next take.
    REQUIRE(stq_close(db) == 0);
    j = (char *)stq_meter_take(1, &len);
    REQUIRE(strstr(j, "\"calls\":1") && strstr(j, "\"us\":5"));
    stq_free(j);
    REQUIRE(stq_meter_entry(db, 1, (const uint8_t *)"x", 1) == -1);
    REQUIRE(stq_budget_arm(db, 1, -1, 0) == 21);
    REQUIRE(stq_budget_disarm(db) == 0);
    REQUIRE(stq_cache_misses(db) == 0);
}

// A stop word (`stq_stop_on`): looked at as a budget is, armed or not, every statement and every wait for a lock given
// up once it is said; a budget armed and let go of since leaves it watched, and the busy timeout it read kept.
static void test_stop_word(void) {
    static int64_t word = 0;
    int64_t db = stq_open("stop.db", 2 | 64 | 32768, 250);
    sqlite3 *conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    REQUIRE(db > 0 && conn->busy_timeout == 250 && conn->progress == NULL);
    REQUIRE(stq_stop_on(db, &word) == 0);
    REQUIRE(conn->progress != NULL && conn->progress_every == 1000 && conn->busy != NULL);
    // Not said: nothing given up; a wait for a lock waits as the busy timeout would.
    REQUIRE(run_steps(conn, 5000) == -1);
    REQUIRE(conn->busy(conn->busy_arg, 0) == 1);
    // Said (as by another thread): the running statement at its next look, a wait at once.
    stq_word_store(&word, 1);
    REQUIRE(stq_word_load(&word) == 1);
    REQUIRE(run_steps(conn, 100000) == 1000);
    REQUIRE(stq_budget_by(db) == 4);
    REQUIRE(conn->busy(conn->busy_arg, 0) == 0);
    // A budget armed and let go of: its own runs out as before, the word watched again after it, said or not.
    stq_word_store(&word, 0);
    REQUIRE(stq_budget_arm(db, 100, -1, 0) == 0);
    REQUIRE(run_steps(conn, 100000) == 108);
    REQUIRE(stq_budget_disarm(db) == 1);
    REQUIRE(conn->progress != NULL && conn->progress_every == 1000 && conn->busy != NULL);
    REQUIRE(run_steps(conn, 5000) == -1);
    // (said while a budget of time is armed: given up by the word, the budget saying why)
    REQUIRE(stq_budget_arm(db, -1, 60000, 0) == 0);
    stq_word_store(&word, 1);
    REQUIRE(run_steps(conn, 100000) == 1000);
    REQUIRE(conn->busy(conn->busy_arg, 0) == 0);
    REQUIRE(stq_budget_disarm(db) == 4);
    // (the busy timeout the word read kept through a budget of time: a wait not given up still waits)
    stq_word_store(&word, 0);
    REQUIRE(conn->busy != NULL && conn->busy(conn->busy_arg, 0) == 1);
    // No word: the connection as it was, its own busy timeout back.
    REQUIRE(stq_stop_on(db, NULL) == 0);
    REQUIRE(conn->progress == NULL && conn->busy == NULL && conn->busy_timeout == 250);
    REQUIRE(run_steps(conn, 100000) == -1);
    // Closed: a stale handle takes no word.
    REQUIRE(stq_close(db) == 0);
    REQUIRE(stq_stop_on(db, &word) == 21);
}

int main(void) {
    test_budgets();
    test_stop_word();
    test_unlocked_lookups();
    test_owner_thread();
    // 1. Open failure returns negative rc; errstr works.
    int64_t bad_db = stq_open("fail_open", 2 | 64 | 32768, 250);
    REQUIRE(bad_db == -14);
    int64_t elen = 0;
    void *estr = stq_errstr(14, &elen);
    REQUIRE(estr != NULL && elen > 0);
    stq_free(estr);

    // 2. Valid open, prepare SELECT (readonly=1, params=2) and INSERT (readonly=0, params=3).
    int64_t db = stq_open("test.db", 2 | 64 | 32768, 250);
    REQUIRE(db > 0);

    int32_t rc = 0;
    const char *sel_sql = "SELECT a, b FROM t WHERE x = ? AND y = ?";
    int64_t sel = stq_prepare(db, sel_sql, (int32_t)strlen(sel_sql), &rc);
    REQUIRE(sel > 0 && rc == 0);
    REQUIRE(stq_stmt_readonly(sel) == 1);
    REQUIRE(stq_bind_parameter_count(sel) == 2);

    const char *ins_sql = "INSERT INTO t VALUES (?, ?, ?)";
    int64_t ins = stq_prepare(db, ins_sql, (int32_t)strlen(ins_sql), &rc);
    REQUIRE(ins > 0 && rc == 0);
    REQUIRE(stq_stmt_readonly(ins) == 0);
    REQUIRE(stq_bind_parameter_count(ins) == 3);

    // 3. Finalize invalidates handles; post-finalize queries return 0 safely (no UAF).
    REQUIRE(stq_finalize(sel) == 0);
    REQUIRE(stq_finalize(sel) == 21); // SQLITE_MISUSE
    REQUIRE(stq_stmt_readonly(sel) == 0);
    REQUIRE(stq_bind_parameter_count(sel) == 0);

    REQUIRE(stq_finalize(ins) == 0);
    REQUIRE(stq_stmt_readonly(0) == 0);
    REQUIRE(stq_bind_parameter_count(0) == 0);
    REQUIRE(stq_stmt_readonly(-1) == 0);
    REQUIRE(stq_bind_parameter_count(-1) == 0);

    REQUIRE(stq_close(db) == 0);
    REQUIRE(stq_close(db) == 21);

    // 4. Multi-threaded handle table stress (TSan verification).
    pthread_t threads[4];
    int ids[4] = {0, 1, 2, 3};
    for (int i = 0; i < 4; i++) {
        REQUIRE(pthread_create(&threads[i], NULL, worker_thread, &ids[i]) == 0);
    }
    for (int i = 0; i < 4; i++) {
        REQUIRE(pthread_join(threads[i], NULL) == 0);
    }

    // 5. ECMAScript shortest-decimal double formatting (`stq_format_js_double`).
    struct {
        double v;
        const char *want;
    } fmt_cases[] = {
        {0.0, "0"},
        {-0.0, "0"},
        {1.0, "1"},
        {100.0, "100"},
        {1.5, "1.5"},
        {-1.5, "-1.5"},
        {0.00001, "0.00001"},
        {0.000001, "0.000001"},
        {1e-7, "1e-7"},
        {1.5e-7, "1.5e-7"},
        {1e20, "100000000000000000000"},
        {1e21, "1e+21"},
        {1.8531501765868567e21, "1.8531501765868567e+21"},
        {9007199254740992.0, "9007199254740992"},
        // Asymmetric rounding boundaries (powers of two where upper half-ULP is 2x lower).
        {5.960464477539063e-8, "5.960464477539063e-8"},   // 2^-24
        {-5.960464477539063e-8, "-5.960464477539063e-8"}, // -2^-24
        {2.9802322387695312e-8, "2.9802322387695312e-8"}, // 2^-25
        {2.220446049250313e-16, "2.220446049250313e-16"}, // 2^-52 (DBL_EPSILON)
        {1.1102230246251565e-16, "1.1102230246251565e-16"}, // 2^-53
        {2.2250738585072014e-308, "2.2250738585072014e-308"}, // 2^-1022 (DBL_MIN)
        {5e-324, "5e-324"},                               // 2^-1074 (DBL_TRUE_MIN)
    };
    for (size_t i = 0; i < sizeof(fmt_cases) / sizeof(fmt_cases[0]); i++) {
        int64_t flen = 0;
        char *fstr = (char *)stq_format_js_double(fmt_cases[i].v, &flen);
        REQUIRE(fstr != NULL);
        REQUIRE((size_t)flen == strlen(fmt_cases[i].want));
        REQUIRE(memcmp(fstr, fmt_cases[i].want, (size_t)flen) == 0);
        stq_free(fstr);
    }
    // Non-finite doubles -> "null".
    double zero_d = 0.0;
    double nonfinite[3] = {0.0 / zero_d, 1.0 / zero_d, -1.0 / zero_d};
    for (int i = 0; i < 3; i++) {
        int64_t flen = 0;
        char *fstr = (char *)stq_format_js_double(nonfinite[i], &flen);
        REQUIRE(fstr != NULL && flen == 4 && memcmp(fstr, "null", 4) == 0);
        stq_free(fstr);
    }

    // 6. Exhaustive equivalence verification of binary-search + fast-int stq_format_js_double
    //    against the original linear reference over powers of 2 (±1 ULP), realistic costs, and
    //    random IEEE-754 bit patterns.
    {
        uint64_t rng = 0x9e3779b97f4a7c15ULL;
        const int total_rand = 20000;
        for (int kind = 0; kind < 3; kind++) {
            int count = (kind == 0) ? 2098 * 3 : (kind == 1 ? 5000 : total_rand);
            for (int idx = 0; idx < count; idx++) {
                double v = 0.0;
                if (kind == 0) {
                    // Every power of 2 (subnormals + normals) and ±1 ULP around it.
                    int exp_idx = idx / 3;
                    int delta = (idx % 3) - 1;
                    uint64_t bits = 0;
                    if (exp_idx < 52) {
                        bits = 1ULL << exp_idx;
                    } else {
                        uint64_t e = (uint64_t)(exp_idx - 51);
                        if (e >= 2047ULL) {
                            continue;
                        }
                        bits = e << 52;
                    }
                    if (delta < 0 && bits > 0) {
                        bits -= 1ULL;
                    } else if (delta > 0 && bits < 0x7fefffffffffffffULL) {
                        bits += 1ULL;
                    }
                    if (idx & 1) {
                        bits |= (1ULL << 63);
                    }
                    memcpy(&v, &bits, sizeof(v));
                } else if (kind == 1) {
                    // Realistic token/cost doubles and integer boundaries.
                    rng ^= rng >> 12;
                    rng ^= rng << 25;
                    rng ^= rng >> 27;
                    uint64_t r = rng * 2685821657736338717ULL;
                    if (idx < 256) {
                        v = (double)((int64_t)(9007199254740991LL - idx));
                    } else if (idx < 512) {
                        v = -(double)((int64_t)(9007199254740991LL - (idx - 256)));
                    } else {
                        double tokens = (double)(r % 1000000000ULL);
                        double price = (double)((r >> 32) % 100ULL + 1ULL) * 0.25;
                        v = (tokens * price) / 1.0e6;
                    }
                } else {
                    rng ^= rng >> 12;
                    rng ^= rng << 25;
                    rng ^= rng >> 27;
                    uint64_t bits = rng * 2685821657736338717ULL;
                    memcpy(&v, &bits, sizeof(v));
                }
                int64_t got_len = 0;
                char *got = (char *)stq_format_js_double(v, &got_len);
                REQUIRE(got != NULL && got_len > 0 && got_len < 64);
                char got_z[64];
                memcpy(got_z, got, (size_t)got_len);
                got_z[got_len] = '\0';
                stq_free(got);

                if (v != v || (v - v) != 0.0) {
                    REQUIRE(strcmp(got_z, "null") == 0);
                } else if (v == 0.0) {
                    REQUIRE(strcmp(got_z, "0") == 0);
                } else {
                    // Must round-trip identically via strtod!
                    REQUIRE(strtod(got_z, NULL) == v);
                    // Verify shortest-precision match against linear reference for non-integers.
                    double ax = v < 0.0 ? -v : v;
                    if (!(ax <= 9007199254740991.0 && (double)(int64_t)ax == ax)) {
                        int ref_prec = -1;
                        for (int prec = 0; prec <= 16; prec++) {
                            char sci[64];
                            snprintf(sci, sizeof(sci), "%.*e", prec, ax);
                            if (strtod(sci, NULL) == ax) {
                                ref_prec = prec;
                                break;
                            }
                            char c0[32];
                            int ck = 0;
                            const char *p = sci;
                            while (*p != '\0' && *p != 'e' && *p != 'E') {
                                if (*p >= '0' && *p <= '9' && ck < 31) c0[ck++] = *p;
                                p++;
                            }
                            c0[ck] = '\0';
                            int cexp = (*p == 'e' || *p == 'E') ? atoi(p + 1) : 0;
                            char up[32];
                            memcpy(up, c0, (size_t)ck + 1);
                            int up_exp = cexp;
                            int carry = 1;
                            for (int j = ck - 1; j >= 0 && carry; j--) {
                                if (up[j] == '9') up[j] = '0';
                                else { up[j]++; carry = 0; }
                            }
                            if (carry) {
                                up[0] = '1';
                                for (int j = 1; j < ck; j++) up[j] = '0';
                                up_exp = cexp + 1;
                            }
                            char up_sci[64];
                            int up_p = 0;
                            up_sci[up_p++] = up[0];
                            if (ck > 1) {
                                up_sci[up_p++] = '.';
                                memcpy(up_sci + up_p, up + 1, (size_t)(ck - 1));
                                up_p += ck - 1;
                            }
                            snprintf(up_sci + up_p, sizeof(up_sci) - (size_t)up_p, "e%+03d", up_exp);
                            if (strtod(up_sci, NULL) == ax) {
                                ref_prec = prec;
                                break;
                            }
                            char dn[32];
                            memcpy(dn, c0, (size_t)ck + 1);
                            int dn_exp = cexp;
                            int all_zero = 1;
                            for (int j = 1; j < ck; j++) {
                                if (dn[j] != '0') { all_zero = 0; break; }
                            }
                            if (dn[0] == '1' && all_zero) {
                                for (int j = 0; j < ck; j++) dn[j] = '9';
                                dn_exp = cexp - 1;
                            } else {
                                int borrow = 1;
                                for (int j = ck - 1; j >= 0 && borrow; j--) {
                                    if (dn[j] == '0') dn[j] = '9';
                                    else { dn[j]--; borrow = 0; }
                                }
                            }
                            char dn_sci[64];
                            int dn_p = 0;
                            dn_sci[dn_p++] = dn[0];
                            if (ck > 1) {
                                dn_sci[dn_p++] = '.';
                                memcpy(dn_sci + dn_p, dn + 1, (size_t)(ck - 1));
                                dn_p += ck - 1;
                            }
                            snprintf(dn_sci + dn_p, sizeof(dn_sci) - (size_t)dn_p, "e%+03d", dn_exp);
                            if (strtod(dn_sci, NULL) == ax) {
                                ref_prec = prec;
                                break;
                            }
                        }
                        REQUIRE(ref_prec >= 0);
                        // Count significant digits in got_z (excluding sign, leading 0s, '.', exponent)
                        const char *q = got_z;
                        if (*q == '-') q++;
                        int sig = 0;
                        int seen_nz = 0;
                        int trailing_z = 0;
                        while (*q != '\0' && *q != 'e' && *q != 'E') {
                            if (*q >= '0' && *q <= '9') {
                                if (*q != '0') {
                                    seen_nz = 1;
                                    sig += trailing_z + 1;
                                    trailing_z = 0;
                                } else if (seen_nz) {
                                    trailing_z++;
                                }
                            }
                            q++;
                        }
                        REQUIRE(sig <= ref_prec + 1);
                    }
                }
            }
        }
    }

    // Verify stq_stmt_status count, reset, and invalid-handle safety.
    {
        int64_t sdb = stq_open(":memory:", 6, 0);
        REQUIRE(sdb > 0);
        int32_t prc = 0;
        const char *q = "SELECT 1";
        int64_t ss = stq_prepare(sdb, q, (int32_t)strlen(q), &prc);
        REQUIRE(ss > 0 && prc == 0);
        REQUIRE(stq_stmt_status(ss, 4, 0) == 0);
        REQUIRE(stq_step(ss) == 101);
        REQUIRE(stq_step(ss) == 101);
        REQUIRE(stq_stmt_status(ss, 4, 0) == 2);
        REQUIRE(stq_stmt_status(ss, 4, 1) == 2);
        REQUIRE(stq_stmt_status(ss, 4, 0) == 0);
        REQUIRE(stq_finalize(ss) == 0);
        REQUIRE(stq_stmt_status(ss, 4, 0) == 0);
        REQUIRE(stq_close(sdb) == 0);
    }

    // stq_backup: whole in one step; misuse on a bad, closed or same handle; SQLite's code where it refuses.
    {
        int64_t dst = stq_open("dst.db", 6, 0);
        sqlite3 *dst_conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
        int64_t src = stq_open(":memory:", 6, 0);
        sqlite3 *src_conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
        REQUIRE(dst > 0 && src > 0);
        REQUIRE(stq_backup(dst, src) == 0 && g_backups_done == 1);
        REQUIRE(stq_backup(dst, dst) == 21);
        REQUIRE(stq_backup(0, src) == 21 && stq_backup(dst, -1) == 21);
        dst_conn->autocommit = 0; // a transaction open on dst: refused at init
        dst_conn->errcode = 0;
        REQUIRE(stq_backup(dst, src) == 1);
        dst_conn->errcode = 8; // SQLITE_READONLY: exact errcode preserved
        REQUIRE(stq_backup(dst, src) == 8);
        dst_conn->errcode = 0;
        dst_conn->autocommit = 1;
        src_conn->autocommit = 0; // src writing: the step's code, not finish's
        REQUIRE(stq_backup(dst, src) == 5 && g_backups_done == 1);
        src_conn->autocommit = 1;
        REQUIRE(stq_close(src) == 0);
        REQUIRE(stq_backup(dst, src) == 21);
        REQUIRE(stq_close(dst) == 0);
    }

    printf("station_sqlite_test: ALL PASSED\n");
    return 0;
}
