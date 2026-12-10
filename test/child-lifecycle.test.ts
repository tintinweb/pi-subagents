/**
 * #332 - children are announced on `pi.events` so a permission extension can register them
 * (and forward their `ask` prompts) before its own instance loads in `bindExtensions()`.
 */
import { describe, expect, it, vi } from "vitest";
import { announceChild } from "../src/child-lifecycle.js";

function setup(opts: { parent?: string; sessionId?: string | undefined } = {}) {
  const log: Array<[string, any]> = [];
  const pi = { events: { emit: vi.fn((c: string, d: any) => { log.push([c, d]); }) } } as any;
  const dispose = vi.fn();
  const session = { sessionId: "sessionId" in opts ? opts.sessionId : "child-1", dispose } as any;
  const a = announceChild(pi, session, "parent" in opts ? opts.parent : "root-1");
  return { pi, log, session, dispose, a };
}

describe("announceChild (#332)", () => {
  it("emits created with the parent session id", () => {
    const { log, a } = setup();
    a.created();
    expect(log).toEqual([["subagents:child:session-created", { sessionId: "child-1", parentSessionId: "root-1" }]]);
  });

  it("omits parentSessionId when unknown", () => {
    const { log, a } = setup({ parent: undefined });
    a.created();
    expect(log[0][1]).toEqual({ sessionId: "child-1" });
  });

  it("emits bound only after created", () => {
    const { log, a } = setup();
    a.bound();
    expect(log).toEqual([]);
    a.created();
    a.bound();
    expect(log.map(([c]) => c)).toEqual(["subagents:child:session-created", "subagents:child:bound"]);
  });

  it("emits disposed once, from session.dispose(), and still disposes", () => {
    const { log, session, dispose, a } = setup();
    a.created();
    a.bound();
    session.dispose();
    session.dispose();
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(log.filter(([c]) => c === "subagents:child:disposed")).toEqual([["subagents:child:disposed", { sessionId: "child-1" }]]);
  });

  it("does not emit disposed for a child that was never announced", () => {
    const { log, session } = setup();
    session.dispose();
    expect(log).toEqual([]);
  });

  it("does not emit bound after disposed (failed bind path)", () => {
    const { log, a } = setup();
    a.created();
    a.disposed();
    a.bound();
    expect(log.map(([c]) => c)).toEqual(["subagents:child:session-created", "subagents:child:disposed"]);
  });

  it("emits nothing without a session id", () => {
    const { log, a } = setup({ sessionId: undefined });
    a.created();
    a.bound();
    expect(log).toEqual([]);
  });

  it("a throwing listener cannot fail the spawn", () => {
    const { pi, a } = setup();
    pi.events.emit.mockImplementation(() => { throw new Error("boom"); });
    expect(() => { a.created(); a.bound(); a.disposed(); }).not.toThrow();
  });
});
