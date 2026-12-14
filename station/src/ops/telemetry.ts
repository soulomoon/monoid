/// Home directories (this user's and anyone's) in a path or stack, as ~.
export function scrubPaths(text: string, home: string): string {
  const own = home !== "" && home !== "/" ? text.split(home).join("~") : text;
  return (
    own
      // Windows' first (its drive with it): C:\Users\x, C:/Users/x, and as JSON escapes it (C:\\Users\\x).
      .replace(/[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[^\\/\s:'"()]+/g, "~")
      .replace(/\/(?:Users|home)\/([^/\s:'"()]+)/g, "~")
  );
}

/// An error message without the text it quoted.
export function scrubMessage(text: string, home: string): string {
  const chars = [...scrubPaths(text, home)];
  const pairs: Record<string, string> = { '"': '"', "'": "'", "`": "`", "“": "”", "「": "」" };
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    const close = pairs[chars[i]!];
    if (close !== undefined) {
      const end = chars.indexOf(close, i + 1);
      if (end >= 0) {
        out += `${chars[i]}…${close}`;
        i = end;
        continue;
      }
    }
    out += chars[i];
  }
  return out;
}
