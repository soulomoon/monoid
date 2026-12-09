# still.fail Station on L4ES

Run `sh station/l4es/mk-stillfail-station.sh <image-root>` while staging the L4ES sandbox image, before packing the root filesystem. The overlay installs and enables `station.service`, which starts after L4ES mounts persistent storage at `/var/lib/stillfail`. The image needs systemd, curl, and the station installer's Linux dependencies. It downloads the station release on first boot, then the station updates itself on the persistent volume.

Attach a Monoid station enrollment token as the launch secret `STILLFAIL_ENROLL_TOKEN`. L4ES presents it as `/run/sbx/secrets/STILLFAIL_ENROLL_TOKEN`. The installer and both station engines support enrollment from the secret file path. Use a Cloud installer and station release that both support `--token-file`. `STILLFAIL_ORIGIN` selects the Cloud installer to download. On subsequent boots the station reuses its persisted identity, home and data.

## Create the sandbox

Use a persistent volume named by `L4ES_VOLUME` in the L4ES workspace. Configure its guest mount path as `/var/lib/stillfail`. Set `L4ES_ORIGIN` to the service origin, `L4ES_WORKSPACE` to the workspace slug, and `L4ES_IMAGE` to the published image with the Station overlay. Use a signed-in L4ES cookie jar in `L4ES_COOKIE_JAR` and a file containing the Monoid enrollment token in `MONOID_ENROLL_TOKEN_FILE`.

```sh
jq -n --arg image "$L4ES_IMAGE" --arg volume "$L4ES_VOLUME" \
  --rawfile enroll "$MONOID_ENROLL_TOKEN_FILE" '
    {
      name: "stillfail-station",
      image: $image,
      volume: $volume,
      semi_persistent: true,
      keep: true,
      start: true,
      secrets: { STILLFAIL_ENROLL_TOKEN: ($enroll | sub("[\\r\\n]+$"; "")) },
      required_secrets: []
    }
  ' | curl --fail-with-body --cookie "$L4ES_COOKIE_JAR" \
    -H "Origin: $L4ES_ORIGIN" -H 'Content-Type: application/json' \
    --data-binary @- "$L4ES_ORIGIN/api/workspaces/$L4ES_WORKSPACE/sandboxes"
```

Keep `required_secrets: []` explicit. If omitted, L4ES records the submitted secret as required for later starts. The wake endpoint then returns `422 needs_secrets` after the Station goes to sleep. The empty list lets subsequent wakes reuse the enrollment on the persistent volume.

L4ES provides `SBX_WORKSPACE_ID` and `SBX_SANDBOX_ID` via `/etc/sbx/env`. The station advertises these IDs as its wake handle over its outbound Hub connection. A deployment may override it using `STILLFAIL_HUB_WAKE_HANDLE` or `STILLFAIL_HUB_WAKE_HANDLE_FILE`. Both overrides take the same `<org_id>:<sandbox_id>` form. A sleep exit (42) stops the service and requests a clean guest poweroff.

Enable Hub for the Monoid workspace and bind an L4ES organization in Workspace Settings. Give Hub the Cloud wake endpoint and the independent Hub wake token shown in Admin Console. The L4ES organization token belongs in Workspace Settings and can be revoked in L4ES. Once the workspace is unbound, Cloud stops forwarding wakes with its token.
