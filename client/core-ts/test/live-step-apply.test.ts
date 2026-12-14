import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyStep, type LiveView } from "../src/station/sync.ts";

function emptyView(): LiveView {
  return { steps: [], phase: null, rate: null, usage: null, loaded: true };
}

describe("applyStep zero-copy and immutable updates (F62)", () => {
  it("preserves array reference on no-op phase/end miss and replaces immutably on hit", () => {
    const view = emptyView();
    applyStep(view, { kind: "start", id: "m1", step: "thinking" }, 1000, 0);
    applyStep(view, { kind: "start", id: "s1", step: "tool", tool: "Read", subagent: true }, 1010, 0);
    applyStep(view, { kind: "start", id: "s2", step: "tool", tool: "Grep", subagent: true }, 1020, 0);
    assert.equal(view.steps.length, 3);

    // Single-pass repeated start preserves startedAt=1010.
    applyStep(view, { kind: "start", id: "s1", step: "tool", tool: "Read", subagent: true, input: "x" }, 1500, 0);
    assert.equal(view.steps.length, 3);
    assert.equal((view.steps[2] as { startedAt: number }).startedAt, 1010);

    // End miss must keep exact same view.steps reference (zero allocation).
    const beforeMiss = view.steps;
    applyStep(view, { kind: "end", id: "nonexistent" }, 1600, 5);
    assert.strictEqual(view.steps, beforeMiss);

    // End hit must allocate a new array without mutating the old snapshot.
    const beforeEnd = view.steps;
    applyStep(view, { kind: "end", id: "s2" }, 1700, 9);
    assert.notStrictEqual(view.steps, beforeEnd);
    assert.equal((beforeEnd[1] as { ended?: boolean }).ended, undefined);
    assert.equal((view.steps[1] as { ended?: boolean }).ended, true);
    assert.equal((view.steps[1] as { held?: number }).held, 9);

    // Phase with nothing to filter must keep exact same view.steps reference.
    const beforePhase = view.steps;
    applyStep(view, { kind: "phase", phase: "responding" }, 1800, 9);
    assert.strictEqual(view.steps, beforePhase);

    // Phase=working drops main thinking step m1, keeps subagents.
    applyStep(view, { kind: "phase", phase: "working" }, 1900, 9);
    assert.equal(view.steps.length, 2);
  });
});
