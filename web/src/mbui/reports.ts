// The core owns trace delivery and the reports preference. Keep an earlier browser opt-out
// effective until the person turns reporting back on. The host never needs an account ID.
const key = "stillfail:reporting";
// Comma's look as the prefs last said it, kept so the next load's first frame is made in it.
const commaLookKey = "stillfail:comma_look";

export function webReports(storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null) {
  // A nonnegative answer registers the host setter even before the first opt-out.
  let preference = 1;
  try {
    if (storage?.getItem(key) === "0") preference = 0;
    storage?.removeItem("stillfail:reports_account");
  } catch { /* Storage can be unavailable in private browsing. */ }

  return {
    tell(what: string, _a: string, _b: string, n: number): number {
      switch (what) {
        case "hello":
        case "bar_switch_ready":
          return 1;
        case "reporting":
          return preference;
        case "set_reporting":
          preference = n === 0 ? 0 : 1;
          try {
            if (preference === 0) storage?.setItem(key, "0");
            else storage?.removeItem(key);
          } catch { /* The core also saves the preference. */ }
          return 0;
        case "comma_look":
          try {
            return storage?.getItem(commaLookKey) === "1" ? 1 : 0;
          } catch {
            return 0;
          }
        case "set_comma_look":
          try {
            if (n === 0) storage?.removeItem(commaLookKey);
            else storage?.setItem(commaLookKey, "1");
          } catch { /* The prefs still say it once the core answers. */ }
          return 1;
        default:
          return 0;
      }
    },
  };
}

export function installWebReports(): void {
  let storage: Storage | null = null;
  try { storage = globalThis.localStorage; } catch { /* Browser policy. */ }
  (globalThis as { __mbreports?: ReturnType<typeof webReports> }).__mbreports = webReports(storage);
}
