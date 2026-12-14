/// Single source of truth for device-global and transport-only topics exempt from `(account, workspace)` `authGen`.
/// Note: `downloads` is NOT device-global (it carries station/path/filename user data).
export const DEVICE_GLOBAL_TOPICS = [
  "releases",
  "fonts",
  "changelog",
  "prefs",
  "doing",
  "adbShare",
  // Transport link/reachability state written directly by StationsSync (not user data):
  "link",
  "connection",
  "way",
  "net",
] as const;

export const DEVICE_GLOBAL_TOPIC_SET: ReadonlySet<string> = new Set<string>(DEVICE_GLOBAL_TOPICS);
