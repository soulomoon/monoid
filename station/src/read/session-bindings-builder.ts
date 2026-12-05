import type { BackfillOptions } from "./mb-reader.ts";
import { RequestedBuilder } from "./requested-builder.ts";

/// An old binding index is shared by readers while they need it, and stops when none do. Built by the reader's builder
/// (stillfail-pion; `binary`: the program, a test's own where it gives one).
export class SessionBindingsBuilder extends RequestedBuilder<string> {
  constructor(path: string, options: BackfillOptions = {}, binary?: string) {
    super(
      options,
      { binary, args: ["--builder", "session-bindings", "--db", path] },
      "scope",
      "session binding preparation",
    );
  }

  readyIndex(signal?: AbortSignal): Promise<void> { return this.ready(["all"], signal); }
}
