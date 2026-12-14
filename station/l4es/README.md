# Monoid Station on L4ES

A serverless station is a station Monoid runs for a workspace in the L4ES workspace its owner or admin connected
(Workspace Settings › L4ES Compute, cloud `src/l4es.ts`). **New serverless station** adds this directory's system image
to that L4ES workspace as its custom image `monoid-station` (L4ES DESIGN §27; replaced when a newer one is published),
then creates a sandbox of it with a persistent volume of its own mounted at `/var/lib/stillfail` and the station's
one-time enrollment as its first boot's secret `STILLFAIL_ENROLL_TOKEN`; deleting it deletes the sandbox and the
volume. Nobody builds an image, makes a volume or pastes a token.

This directory is the image's one source: Monoid builds and publishes it, L4ES only runs it.

- `monoid-station.service` and `monoid-station-start`: start after L4ES's `sbx-persist` mounts the volume, install the
  station from the cloud named by `STILLFAIL_ORIGIN` (the cloud passes its own origin in the sandbox's env, which the
  unit reads from `/etc/sbx/env`) on first boot, enroll from the secret file, and reuse the persisted identity on every
  later boot. The guest lives only while the station runs or is about to start again: when the unit ends for good (exit
  42, the station went to sleep, which Hub wakes through the cloud; 2, no station to start: uninstalled, or no identity
  on the volume and no enrollment secret; or five starts in ten minutes that did not stay up) the guest powers off. A
  first boot that never enrolled cannot be woken after that: delete the station and make it again.
- `mk-image.sh` (its shared steps in `scripts/l4es-image.sh`, which still.fail's relay and TCP entry images in `cloud/l4es/` use too): L4ES's standard x86_64 image, pinned by its published sha256 (systemd, OpenSSH, sudo, curl, fuse3 and
  the pinned juicefs volumes need), with the overlay above, repacked as EROFS with a dm-verity tree and compressed.
  Raise the pin in `scripts/l4es-image.sh` to take a newer base. `.github/workflows/monoid-station-image.yml` runs it on main when this
  directory changes and puts the result in the releases bucket (`scripts/l4es-image-put.ts`): the image under its
  content address, then `l4es/monoid-station.json`, which the cloud reads as a station is made.

What the station itself owns stays in the station's code: it advertises the `SBX_WORKSPACE_ID` and `SBX_SANDBOX_ID`
that L4ES writes to `/etc/sbx/env` as its wake handle over its outbound Hub connection (`STILLFAIL_HUB_WAKE_HANDLE` or
`STILLFAIL_HUB_WAKE_HANDLE_FILE` override it), and the cloud wakes the sandbox its serverless-station record names.
