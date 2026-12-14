# Working in `pion/fullstack` (for agents)

The whole stack in one process: the app (`pion/app`'s packages, drawn by a `ui::Tester`) over the real core
(`sync::ClientCore` on real SQLite, `sqlite_shell`) over the station's own store and member reads (`station_store`,
`reader_serve::route_read`, `reader_data`, an index they wait on made by the builders' own steps), with a Hub speaking
`sync`'s own wire and a P2P link between them, all on one seeded `effect::Runtime`. A workspace of its own, so the
app's and the station's builds never take the other's packages.

- What the station reads is what its store and readers answer, and what the core does is `ClientCore`'s: never a
  stand-in of either. The host's member door (host_sessions) is an actor of its process, so the station's writes,
  `/events` and files are a thin door of the test's (`station_sim_test.pion`). Its answers and events are made by
  station_store's `member_writes.pion`, the construction the host uses, and framed as host_http's event log frames
  them. `contract_test.pion` holds them to that file's shapes, as host_sessions' `member_writes_contract_test.pion`
  holds the host's: a change to either side's answer or event fails one of them.
- What core_runtime does around the core is the test's to do as it does: the app's messages taken one at a time,
  and each turn's frame drained and the pages it touches told again by `sync`'s own tallies (`fs_drain`). A page
  open never learns what a station's events changed without it.
- A journey is judged on what the app draws and what the station kept, under `effect::for_seeds`. A fault is a knob
  the test sets (`DstHub`'s, `FsP2p`'s), never drawn. How late frames and answers come is the seed's (`FsJitter`, its
  own stream apart from the runtime's), so seeds settle at different moments, and a journey crossing a network fails
  where all its seeds settled alike. A socket's frames and the app's messages keep their order whatever the runtime
  runs first.
- Verify with `pionc fmt --check pion/fullstack` and `pionc test --release pion/fullstack` (`pion-ui.yml`'s
  `pion-app-realsize` runs the journeys four at a time through `ci_run_sharded_tests.py`, planned by
  `ci_plan_pion_ui.py`'s `fullstack`): a journey shares no file, port or global state with another, so they stay
  safe to run in parallel processes.
