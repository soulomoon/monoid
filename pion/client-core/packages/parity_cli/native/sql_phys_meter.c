/* Physical SQLite write-amplification meter for `parity_cli` (`perf.physicalWriteGate`).
 * Opens a real file-backed SQLite connection with the same PRAGMAs as `client/shell/src/sql.rs`
 * and exposes `SQLITE_DBSTATUS_CACHE_WRITE` (`dirty_pages`) and `sqlite3_commit_hook` (`commits`). */

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct sqlite3 sqlite3;
typedef struct sqlite3_stmt sqlite3_stmt;

extern int sqlite3_open_v2(const char *filename, sqlite3 **db, int flags, const char *vfs);
extern int sqlite3_close_v2(sqlite3 *db);
extern int sqlite3_busy_timeout(sqlite3 *db, int ms);
extern int sqlite3_exec(sqlite3 *db, const char *sql, void *cb, void *arg, char **errmsg);
extern const char *sqlite3_errmsg(sqlite3 *db);
extern int sqlite3_changes(sqlite3 *db);
extern int sqlite3_get_autocommit(sqlite3 *db);
extern int sqlite3_db_status(sqlite3 *db, int op, int *cur, int *hiwtr, int reset_flg);
extern void *sqlite3_commit_hook(sqlite3 *db, int (*cb)(void *), void *arg);
extern int sqlite3_prepare_v2(sqlite3 *db, const char *sql, int nbyte, sqlite3_stmt **stmt, const char **tail);
extern int sqlite3_finalize(sqlite3_stmt *stmt);
extern int sqlite3_reset(sqlite3_stmt *stmt);
extern int sqlite3_clear_bindings(sqlite3_stmt *stmt);
extern int sqlite3_step(sqlite3_stmt *stmt);
extern int sqlite3_bind_null(sqlite3_stmt *stmt, int idx);
extern int sqlite3_bind_int64(sqlite3_stmt *stmt, int idx, int64_t val);
extern int sqlite3_bind_double(sqlite3_stmt *stmt, int idx, double val);
extern int sqlite3_bind_text(sqlite3_stmt *stmt, int idx, const char *val, int n, void (*dtor)(void *));
extern int sqlite3_bind_blob(sqlite3_stmt *stmt, int idx, const void *val, int n, void (*dtor)(void *));
extern int sqlite3_column_count(sqlite3_stmt *stmt);
extern int sqlite3_column_type(sqlite3_stmt *stmt, int idx);
extern int64_t sqlite3_column_int64(sqlite3_stmt *stmt, int idx);
extern double sqlite3_column_double(sqlite3_stmt *stmt, int idx);
extern const unsigned char *sqlite3_column_text(sqlite3_stmt *stmt, int idx);
extern const void *sqlite3_column_blob(sqlite3_stmt *stmt, int idx);
extern int sqlite3_column_bytes(sqlite3_stmt *stmt, int idx);

#define PHYS_OPEN_RW_CREATE_NOMUTEX (2 | 4 | 32768)
#define PHYS_DBSTATUS_CACHE_MISS 8
#define PHYS_DBSTATUS_CACHE_WRITE 9
#define PHYS_SQLITE_TRANSIENT ((void (*)(void *))-1)

typedef struct {
  sqlite3 *db;
  int64_t commits;
  int64_t base_cache_write;
  int64_t base_cache_miss;
} phys_db_t;

static int phys_on_commit(void *ctx) {
  int64_t *commits = (int64_t *)ctx;
  if (commits != NULL) {
    *commits += 1;
  }
  return 0;
}

static int64_t phys_db_status_cur(sqlite3 *db, int op) {
  int cur = 0;
  int hi = 0;
  if (db == NULL) {
    return 0;
  }
  sqlite3_db_status(db, op, &cur, &hi, 0);
  return (int64_t)cur;
}

void *phys_sql_open(const char *path) {
  phys_db_t *p = (phys_db_t *)calloc(1, sizeof(phys_db_t));
  if (p == NULL) {
    return NULL;
  }
  if (sqlite3_open_v2(path, &p->db, PHYS_OPEN_RW_CREATE_NOMUTEX, NULL) != 0) {
    if (p->db != NULL) {
      sqlite3_close_v2(p->db);
    }
    free(p);
    return NULL;
  }
  sqlite3_busy_timeout(p->db, 5000);
  /* Match client/shell/src/sql.rs safety PRAGMAs. */
  sqlite3_exec(
      p->db,
      "PRAGMA journal_mode = WAL;"
      "PRAGMA synchronous = NORMAL;"
      "PRAGMA cache_size = -16384;"
      "PRAGMA wal_autocheckpoint = 4000;"
      "PRAGMA journal_size_limit = 33554432;"
      "PRAGMA temp_store = MEMORY;",
      NULL, NULL, NULL);
  sqlite3_commit_hook(p->db, phys_on_commit, &p->commits);
  p->commits = 0;
  p->base_cache_write = phys_db_status_cur(p->db, PHYS_DBSTATUS_CACHE_WRITE);
  p->base_cache_miss = phys_db_status_cur(p->db, PHYS_DBSTATUS_CACHE_MISS);
  return p;
}

void phys_sql_close(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL) {
    return;
  }
  if (p->db != NULL) {
    sqlite3_commit_hook(p->db, NULL, NULL);
    sqlite3_close_v2(p->db);
    p->db = NULL;
  }
  free(p);
}

void phys_sql_meter_reset(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->db == NULL) {
    return;
  }
  p->commits = 0;
  p->base_cache_write = phys_db_status_cur(p->db, PHYS_DBSTATUS_CACHE_WRITE);
  p->base_cache_miss = phys_db_status_cur(p->db, PHYS_DBSTATUS_CACHE_MISS);
}

int64_t phys_sql_dirty_pages(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->db == NULL) {
    return 0;
  }
  int64_t cur = phys_db_status_cur(p->db, PHYS_DBSTATUS_CACHE_WRITE);
  return cur >= p->base_cache_write ? (cur - p->base_cache_write) : 0;
}

int64_t phys_sql_cache_misses(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->db == NULL) {
    return 0;
  }
  int64_t cur = phys_db_status_cur(p->db, PHYS_DBSTATUS_CACHE_MISS);
  return cur >= p->base_cache_miss ? (cur - p->base_cache_miss) : 0;
}

int64_t phys_sql_commits(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL) {
    return 0;
  }
  return p->commits;
}

int phys_sql_exec(void *handle, const char *sql) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->db == NULL) {
    return 21;
  }
  return sqlite3_exec(p->db, sql, NULL, NULL, NULL);
}

int phys_sql_changes(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->db == NULL) {
    return 0;
  }
  return sqlite3_changes(p->db);
}

int phys_sql_autocommit(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->db == NULL) {
    return 1;
  }
  return sqlite3_get_autocommit(p->db);
}

void *phys_sql_errmsg(void *handle, int64_t *out_len) {
  phys_db_t *p = (phys_db_t *)handle;
  const char *msg = (p != NULL && p->db != NULL) ? sqlite3_errmsg(p->db) : "closed";
  if (msg == NULL) {
    msg = "";
  }
  size_t n = strlen(msg);
  char *copy = (char *)malloc(n + 1);
  if (copy == NULL) {
    if (out_len != NULL) {
      *out_len = 0;
    }
    return NULL;
  }
  memcpy(copy, msg, n + 1);
  if (out_len != NULL) {
    *out_len = (int64_t)n;
  }
  return copy;
}

void *phys_sql_prepare(void *handle, const char *sql, int sql_len, int64_t *out_rc) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->db == NULL) {
    if (out_rc != NULL) {
      *out_rc = 21;
    }
    return NULL;
  }
  sqlite3_stmt *stmt = NULL;
  int rc = sqlite3_prepare_v2(p->db, sql, sql_len, &stmt, NULL);
  if (out_rc != NULL) {
    *out_rc = (int64_t)rc;
  }
  return stmt;
}

int phys_sql_finalize(void *stmt) {
  return stmt != NULL ? sqlite3_finalize((sqlite3_stmt *)stmt) : 0;
}

int phys_sql_reset(void *stmt) {
  return stmt != NULL ? sqlite3_reset((sqlite3_stmt *)stmt) : 0;
}

int phys_sql_clear_bindings(void *stmt) {
  return stmt != NULL ? sqlite3_clear_bindings((sqlite3_stmt *)stmt) : 0;
}

int phys_sql_step(void *stmt) {
  return stmt != NULL ? sqlite3_step((sqlite3_stmt *)stmt) : 21;
}

int phys_sql_bind_null(void *stmt, int idx) {
  return sqlite3_bind_null((sqlite3_stmt *)stmt, idx);
}

int phys_sql_bind_int64(void *stmt, int idx, int64_t val) {
  return sqlite3_bind_int64((sqlite3_stmt *)stmt, idx, val);
}

int phys_sql_bind_double(void *stmt, int idx, double val) {
  return sqlite3_bind_double((sqlite3_stmt *)stmt, idx, val);
}

int phys_sql_bind_text(void *stmt, int idx, const char *data, int len) {
  return sqlite3_bind_text((sqlite3_stmt *)stmt, idx, data, len, PHYS_SQLITE_TRANSIENT);
}

int phys_sql_bind_blob(void *stmt, int idx, const void *data, int len) {
  return sqlite3_bind_blob((sqlite3_stmt *)stmt, idx, data, len, PHYS_SQLITE_TRANSIENT);
}

int phys_sql_column_count(void *stmt) {
  return sqlite3_column_count((sqlite3_stmt *)stmt);
}

int phys_sql_column_type(void *stmt, int idx) {
  return sqlite3_column_type((sqlite3_stmt *)stmt, idx);
}

int64_t phys_sql_column_int64(void *stmt, int idx) {
  return sqlite3_column_int64((sqlite3_stmt *)stmt, idx);
}

double phys_sql_column_double(void *stmt, int idx) {
  return sqlite3_column_double((sqlite3_stmt *)stmt, idx);
}

void *phys_sql_column_text(void *stmt, int idx, int64_t *out_len) {
  const unsigned char *txt = sqlite3_column_text((sqlite3_stmt *)stmt, idx);
  int n = sqlite3_column_bytes((sqlite3_stmt *)stmt, idx);
  if (txt == NULL || n <= 0) {
    if (out_len != NULL) {
      *out_len = 0;
    }
    return NULL;
  }
  void *copy = malloc((size_t)n);
  if (copy == NULL) {
    if (out_len != NULL) {
      *out_len = 0;
    }
    return NULL;
  }
  memcpy(copy, txt, (size_t)n);
  if (out_len != NULL) {
    *out_len = (int64_t)n;
  }
  return copy;
}

void *phys_sql_column_blob(void *stmt, int idx, int64_t *out_len) {
  const void *blob = sqlite3_column_blob((sqlite3_stmt *)stmt, idx);
  int n = sqlite3_column_bytes((sqlite3_stmt *)stmt, idx);
  if (blob == NULL || n <= 0) {
    if (out_len != NULL) {
      *out_len = 0;
    }
    return NULL;
  }
  void *copy = malloc((size_t)n);
  if (copy == NULL) {
    if (out_len != NULL) {
      *out_len = 0;
    }
    return NULL;
  }
  memcpy(copy, blob, (size_t)n);
  if (out_len != NULL) {
    *out_len = (int64_t)n;
  }
  return copy;
}

void phys_sql_free(void *ptr) {
  free(ptr);
}
