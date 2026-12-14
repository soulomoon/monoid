// What the console's build resolves itself (vite.config.ts, admin-build.ts), its types said here.

// The console's words, one language's a module (admin-build.ts `stillfail-admin-words`).
declare module "virtual:admin-words/*" {
  const words: Record<string, string | { one?: string; other: string }>;
  export default words;
}
