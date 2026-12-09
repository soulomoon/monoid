# host_connects

Flat vertical Actor package for station connects (Slack, Feishu, group IM, Comma),
Browser / `sign_in` MCP tools + Farview process lifecycle, Drive chunked transfers
and directory watching, Screens enumeration, and member PTY Terminals.

## Rules

- Keep protocol wire types split across `proto/*/src/schema.pion` with
  `// @json(...)` annotations so every generated `schema_codec_gen.pion` stays
  `<= 800` lines and passes `pion/tools/codecgen` `check`.
- Never depend on `pion/station-main/`.
- Fatal auth errors (`invalid_auth`, `token_revoked`, `account_inactive`,
  `not_authed`, Feishu auth codes) stop reconnect immediately (`StoppedAuth`)
  and fire the stop-reconnect callback rather than looping.
- Slack download requests only attach the bot Bearer token to verified HTTPS
  Slack hosts (`slack.com`, `*.slack.com`, `*.slack-edge.com`) or the exact
  configured base origin.
- Drive resolves logical root IDs exclusively through `DriveRootRegistry`
  (pinned `dirfd`, never trusting raw paths from requests), enforces caller/grant
  permissions, reserves unique canonical target paths across the whole batch
  before any mutation, refuses implicit `replace`, and never releases source on
  premature EOF.
- The drive's routes and the transfers into it (`drive_http*.pion`, `drive_transfer_*.pion`, `drive_peer.pion`) check
  every path as the member asking reads it (`resolve_drive_target`: a pinned root, links not leading out, the station's
  data never) at each step, a transfer's too, and keep Node's formats on disk (`drive-grant.key`, `drive-transfers/`),
  which a handover between the engines takes up as it is.
- The browser actor owns browser startup and CDP operations independently of the connects registry. On cancellation it refuses queued requests before joining its processes.
- Profile sign-ins open a separate Chrome context. Only the opening workspace can list or view its page. The
  page saves its cookies and passkeys to the profile home before its context is disposed.
- Chrome opens at most one station-owned process. On launcher handover it leaves the live browser running. The next host checks the process, its private profile and DevTools identity, then reconciles inherited contexts and vault grants before exposing them. The agents’ browser door admits an unarchived session and gates DevTools target, context and cookie commands to it. Never hand an agent the station browser’s upstream address.
- Farview honors the station's `browser.farview`, `engine` and `sessions`, and stores the chat's choice in Node's
  `browser/farview/<chat>/engine`. The pinned release is checked before extraction and published by rename. The host
  gets `FV_STATE_DIR`, `FV_PROFILE_DIR`, `FV_TAB_ID` and a loopback bind; `host.json` must match the child before the
  tool reports its agent port. The browser actor listens on each live tab's frame port for page-open and close events.
  Its popup gets the same profile and the opener's window identity. The browser actor adopts live tabs by their
  original screen IDs at handover after checking each process’s executable identity and directory. The live host’s
  `FV_TAB_ID` identifies its window within the profile. A page-opened window may have a different ID from its screen.
  Archive and tab replacement use the same check before stopping a detached host. Keep the record if its process
  cannot be identified or stopped.
- Shared screen lists and events carry a browser's site. Only a view that opened the tab gets its address, up to 2048
  UTF-16 units. Chrome installs a chat tab’s virtual passkey authenticator before its first script. A breakpoint in an
  isolated world lets the station restore it before scripts run in a new top-level document. The chat’s tabs share its keys.
- Chrome and Farview transcode their JPEG pictures with the macOS Helper or FFmpeg. FFmpeg receives complete Matroska
  blocks so the first or last static picture does not wait for a later JPEG. A keyframe request keeps working on a static tab.
  Before capture opens, the browser view samples the member's current mesh path. Node's startup rate sets both
  the encoder and pacer. The member's bitrate setting remains the ceiling for later adaptation.
- Browser-mode vault grants install state only in the approved chat and sites. `<data>/browser/contexts.json` keeps grant metadata.
  On restart the vault rechecks each kept grant before browser access. Expiry may write back refreshed state only to the
  original item under its original authority. Revocation, failed cleanup, and ambiguous state suppress writeback.
- Screen views share one control registry with the desktop MCP tools. Read-only views never inject input. A view releases its held pointer buttons and keys before leaving or changing to watch only.
- A desktop clipboard is watched only while its member drives. Private clips use frame 9 only with `privateClip`.
  Ending or giving up control discards any queued clip. The system audio queue holds at most one packet per view.
- The macOS permissions overview reads a cache. The Helper's authenticated watch refreshes the cache when the Helper comes back or reports a grant change. A request for an older overview refreshes on that thread and tells members through their existing overview stream.
- Simulator listings, screen events, and MCP share geometry read from CoreSimulator device types. Device cases use only the local Xcode DeviceKit PDF assets. The station sends composed PNGs without copying the source PDFs into its data directory or release.
- Android screens follow ready USB, explicitly connected network and emulator devices through the machine's adb, with automatic mDNS connections disabled. Use the bundled scrcpy server and a per-view forward over loopback. Only an emulator can be closed through the member door. Only its current driver can change or read media volume through the view.
- Windows screen-service setup runs the bundled installer on a dedicated worker. It binds installation to the station's Windows user and asks through UAC when the user is a limited administrator. Agents' computer control never uses the LocalSystem service.
- Interactive member PTY sessions are served via `serve_terminal_duplex` (taking
  an already-authenticated `TerminalViewer` and duplex fd, entering a cancellable
  `Reactor` before the first byte for async PTY stdout push and idle cancel).

## Checks

```sh
PIONC=$(sh pion/station/scripts/ensure-pionc.sh --print-path)
for p in connects_proto group_proto comma_proto browser_proto signin_proto drive_io_proto drive_transfer_proto screens_proto terminals_proto; do
  PIONC="$PIONC" "$PIONC" run -p codecgen pion/tools/codecgen -- check --pkg "pion/station-host/host_connects/proto/$p" --out "pion/station-host/host_connects/proto/$p/src/schema_codec_gen.pion"
done
"$PIONC" fmt --check pion/station-host/host_connects
"$PIONC" fmt --check pion/station-host/host_connects/tests
"$PIONC" check --json pion/station-host/host_connects
"$PIONC" check --json pion/station-host/host_connects/tests
"$PIONC" test --json pion/station-host/host_connects
"$PIONC" run pion/station-host/host_connects/tests
PIONC="$PIONC" node pion/station-host/host_connects/tests/node_interop.mjs
```
