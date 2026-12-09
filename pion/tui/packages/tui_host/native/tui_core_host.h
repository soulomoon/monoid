#ifndef TUI_CORE_HOST_H
#define TUI_CORE_HOST_H

#include <stdint.h>

typedef struct TuiCoreMessage TuiCoreMessage;

/* Call on the UI thread. An empty path selects the TUI's default directory. */
int64_t tui_core_host_init(const char *data_dir, int64_t len);
const char *tui_core_host_data_dir(void);
int64_t tui_core_host_wake_fd(void);
TuiCoreMessage *tui_core_host_drain(void);
const char *tui_core_message_json(const TuiCoreMessage *message);
int64_t tui_core_message_json_len(const TuiCoreMessage *message);
const void *tui_core_message_bytes(const TuiCoreMessage *message);
int64_t tui_core_message_bytes_len(const TuiCoreMessage *message);
void tui_core_message_free(TuiCoreMessage *message);

/* Stops and joins the core before closing the pipe. */
void tui_core_host_shutdown(void);

/* Shared by the POSIX host and loopback listener. */
int tui_fd_prepare(int fd);

#endif
