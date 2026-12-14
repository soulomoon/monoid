// Keep lexical path rules available to workers without loading the process and filesystem services.
import { win32 } from "node:path";
import type { Platform } from "./index.ts";

export const unixPaths: Platform["paths"] = {
  separator: "/",
  sep: "/",
  /// files.rs `clean` on Unix: the path absolute (a leading `/`), `.` and `..` worked out lexically.
  clean(path) {
    const out: string[] = [];
    for (const part of path.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") out.pop();
      else out.push(part);
    }
    return `/${out.join("/")}`;
  },
  key: (path) => path,
  within: (path, dir) => dir === "/" || path === dir || path.startsWith(`${dir}/`),
  isRootName: () => false,
  rooted: (path) => path.startsWith("/"),
  join: (base, given) => (given.startsWith("/") || base === "" ? given : base.endsWith("/") ? base + given : `${base}/${given}`),
  relativeIn(root, path) {
    // Path::strip_prefix: whole components of the root.
    if (path === root) return "";
    const prefix = root.endsWith("/") ? root : `${root}/`;
    return path.startsWith(prefix) ? path.slice(prefix.length) : null;
  },
  isDrivePath: () => false,
};

export const windowsPaths: Platform["paths"] = {
  separator: /[\\/]/,
  sep: "\\",
  // One with no drive is on the current one, and nothing given is the drive's root.
  clean: (path) => win32.resolve(path === "" ? "\\" : path),
  key: (path) => path.toLowerCase(),
  within(path, dir) {
    const [p, d] = [windowsPaths.key(path), windowsPaths.key(dir)];
    return p === d || p.startsWith(/[\\/]$/.test(d) ? d : `${d}\\`);
  },
  isRootName: (part) => /^[A-Za-z]:$/.test(part),
  rooted: (path) => path.startsWith("/") || win32.isAbsolute(path) || path.includes(":"),
  join: (base, given) => (win32.isAbsolute(given) || base === "" ? given : /[\\/]$/.test(base) ? base + given : `${base}\\${given}`),
  relativeIn(root, path) {
    // Whole components, as Windows compares them (case aside, either separator).
    const within = win32.relative(root, path);
    return within.startsWith("..") || win32.isAbsolute(within) ? null : within;
  },
  isDrivePath: (text) => /^[A-Za-z]:[\\/]/.test(text),
};

export const platformPaths = process.platform === "win32" ? windowsPaths : unixPaths;
