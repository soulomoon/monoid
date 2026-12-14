# Pure Pion Station rollout gate (G2)

Run both checks on an isolated Linux machine before you add a second station.
Use the same machine class and toolchain for both revisions.
Use Node 24, Python 3, a C11 compiler (`cc`), glibc, curl, and a mounted procfs.
Install the station dependencies and the pinned compiler as described in the station host build instructions.

1. Run the two package tests. The station host CI jobs also run these tests.

   ```sh
   export LIBRARY_PATH="$(node scripts/native.ts path shell-station linux-x64)"
   export STILLFAIL_CLI="$(node scripts/native.ts file cli linux-x64)"
   pionc test --json --package host_mesh --package host_sessions --filter steady pion/station-host
   ```

2. Run the process tests. The command first builds and runs `snapshot_time_test.c` in a private temporary
   directory. It checks the 20 ms cache boundary, coarse timestamps, missing change times and Windows
   FILETIME conversion. If compilation or any check fails, the station measurements do not start.
   Keep the host SHA-256, samples, and test output for each revision.

   ```sh
   sh scripts/side.sh pion-steady
   ```

A missing prerequisite, skipped test, or failed check blocks expansion. The scheduled side run does not include this gate.
The tests use private station directories and loopback connections. The handover test signals its own launcher.

## What to check

- The patrol uses the runner ID, including its suffix. Check the deadline with two, one, and zero active turns.
  After the account releases the runner, the patrol must collect it.
- Before the first matching sync reply, the host must keep the workspace private and send no memory CAS.
  The first write uses the item sequence (7). The workspace head is 11. A stale reply cannot open a new connection.
- Give the target 76 accounts. For 36 borrowed subscriptions, create synthetic project history in
  `.claude.json` files (6,000,000 bytes total) with distinct email addresses and no credentials.
  Check that all 76 profiles and all 36 borrowed email addresses appear before and after the load.
- Test 8,978 incoming directories with all records present and with two missing records.
  Observe a fresh last-sweep.json after startup and report the initial scan separately.
  After the first query, 20 more queries and 10 idle seconds must cause zero directory opens.
  The config file must average less than one open per second. Idle CPU must stay below 5% of one core.
  The whole process gives an upper bound for the sessions actor. Inotify counts opens, including reads from the page cache.
  The test repairs one record without a change to the parent directory timestamp.
- After warmup, sample the host once a second for 60 seconds.
  Eight readers request overviews. A writer changes the environment. Four devices must receive distinct updates.
  Keep 8,978 directories with two missing records for this test.
  Every 250 ms, send eight overview reads, one write, two remote MCP calls and two fresh TCP requests
  (health and preview). In each of six 10-second windows, require 90% of each count and a new mark on each device.
- In parallel, send seven more GET requests to the target HTTP door at `/health` every 125 ms.
  Use fresh connections. Count only HTTP 200 responses with the complete expected body.
  Each 10-second window must contain at least 500 such responses (at least 3,000 in 60 seconds).
  Exclude the warmup, late responses and all traffic from the mixed workload.
- Check the resource budgets over the same run.
  For each metric, take the median of the slopes between samples at least 15 seconds apart.
  Check the peak increase from the first sample separately.

  | Metric | Growth per minute | Peak increase |
  | --- | ---: | ---: |
  | VmRSS | < 8 MiB | < 32 MiB |
  | VmData | < 8 MiB | < 64 MiB |
  | Threads | < 2 | < 16 |

- Hand over two live Codex turns on one app-server. Repeat after the profile changes runtime.
  The launcher must report exit code 0 for the retiring PID. Require one sessions settle measurement
  below 2,000 ms and no 20-second shutdown warning.
  Each turn must end once on its original process. The steer must name the original thread and turn.
  Work for a new profile must go to a different process.

The steady handover cases exercise the shared Codex process and a profile change
during live turns. The separate [all-runtimes handover test](../e2e/all-runtimes-handover.test.ts)
checks process continuity and delivery for each runtime across Node → Pion → Pion → Node.
Run both suites when changing handover.

The MCP and Comma worker tests exercise admission and shutdown separately.
Submitting to a pool never waits for a free slot. A worker sending to a full
Plane inbox needs the Plane to consume or close it. Shutdown closes the Plane
before joining the workers. Once admitted, peer asks check for cancellation
while waiting for replies. A roster lookup has its own five-second timeout.
