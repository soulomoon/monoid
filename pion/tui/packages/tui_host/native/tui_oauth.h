#ifndef TUI_OAUTH_H
#define TUI_OAUTH_H

#include <stdint.h>

/* All calls run on the UI thread. Poll the current fd and use the deadline
 * as the maximum wait while an HTTP request is being read. */
int64_t tui_oauth_listen(void);
int64_t tui_oauth_fd(void);
int64_t tui_oauth_timeout_ms(void);
const char *tui_oauth_read(void);
void tui_oauth_reject(void);
void tui_oauth_finish(int64_t ok);
void tui_oauth_close(void);

#endif
