# Professional terminal surfaces

`bind_page` maps the app's page variants. `open_surface` also accepts settings routes and the search, job, transfer, and inspection commands. The returned `PageBinding` selects a professional surface or a workbench page. Pass the workspace's online station addresses when opening workspace search.

A surface accepts input, a complete Core topic projection, or a Core answer. Use the request ticket to deliver the corresponding answer and its optional bytes to the originating surface. Drop the previous lease set when changing a page, search query, or Drive location. Detach it when the surface closes. Preserve Core's subscriptions for unchanged specs and discard late answers from released leases. Forward file editor results to `Drive::editor_saved` or `Settings::editor_saved` using the token supplied with the edit effect.

For a `RemoteTerminal`, deliver the stream's progress and optional bytes to `receive` with its view ID. Call `closed` when the stream ends. When the terminal enters passthrough, bypass the key decoder and forward the raw input. Send bytes from `SendTerminalInput` beside a `terminal.input` call using `view_id()`. Drain output with the host loop's per-dispatch byte budget. Resolve a pending standalone Esc through the host's existing key deadline. Apply the reset bytes before handling `LeaveTerminalPassthrough` and drawing the next full frame. For embedded rendering, use `render_dirty` with `dirty_rows` when drawing into a retained viewport, and `render` after clearing, moving, or resizing it.

The host also executes local editor, upload, download, clipboard, external-link, and terminal-preference effects. Supply the app origin for relative Core links and a terminal graphics capability when available.
