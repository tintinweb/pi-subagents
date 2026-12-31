import { Editor, KeybindingsManager, type OverlayOptions, setKeybindings, TUI_KEYBINDINGS, type TuiMode, type TuiMouseEvent, type TuiMouseEventResult, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentManager } from "../src/agent-manager.js";
import { registerAgents } from "../src/agent-types.js";
import type { AgentConfig, AgentRecord, ViewerMarkdownMode } from "../src/types.js";
import { type AgentActivity, getDisplayName } from "../src/ui/agent-widget.js";
import type { ViewerBackgroundAction } from "../src/ui/conversation-viewer.js";
import {
  FleetList,
  type FleetUICtx,
  type FleetWorkflow,
  formatFleetTokens,
  formatProgressBar,
} from "../src/ui/fleet-list.js";

// ---- Key sequences (see node_modules/@earendil-works/pi-tui/dist/keys.js) ----
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const ESC = "\x1b";
const ENTER = "\r";
// Kitty-protocol key-RELEASE for ↓ (event type 3) — listeners receive these too.
const DOWN_RELEASE = "\x1b[1;1:3B";

const theme = { fg: (c: string, s: string) => `<${c}>${s}</${c}>`, bold: (s: string) => `*${s}*` };

/** An agent that renders as a badge — no default agent configures a color. */
const BADGED_TYPE = "colored-reviewer";
const PURPLE_BACKGROUND = "\u001b[48;2;130;125;189m";
const BADGED_CONFIG: AgentConfig = {
  name: BADGED_TYPE,
  displayName: "Code Reviewer",
  color: "purple",
  description: "Reviews code",
  extensions: false,
  skills: false,
  systemPrompt: "Review code.",
  promptMode: "replace",
};

/**
 * Visible text of a rendered row: ANSI stripped, along with this theme's fake
 * `<color>` / `*bold*` markers — all three stand in for zero-width escapes.
 */
function plain(row: string): string {
  return row.replace(/\u001b\[[0-9;]*m/g, "").replace(/<\/?[a-zA-Z]+>|\*/g, "");
}

/** A no-op session so a record is "openable" by default (the list hides session-less agents). */
const FAKE_SESSION = { subscribe: () => () => {}, messages: [] };

function makeRecord(over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: "a1",
    type: "general-purpose",
    description: "Sleep then report 1",
    status: "running",
    toolUses: 0,
    startedAt: Date.now(),
    session: FAKE_SESSION as any,
    lifetimeUsage: { input: 13100, output: 0, cacheWrite: 0 },
    ownUsage: { input: 13100, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    ...over,
  } as AgentRecord;
}

/** Fake manager exposing only what FleetList touches. */
function fakeManager(agents: AgentRecord[]): AgentManager {
  return {
    listAgents: () => agents,
    abort: () => true,
    steer: vi.fn(() => true),
  } as unknown as AgentManager;
}

interface Harness {
  fleet: FleetList;
  ui: FleetUICtx;
  manager: AgentManager;
  /** Replace the workflow runs the list sees, and re-render. */
  setWorkflows: (list: FleetWorkflow[]) => void;
  /** Ids the list asked the extension to open, in order. */
  openedWorkflows: () => string[];
  /** Settle the workflow dialog the list last opened; flushes the close microtask. */
  closeWorkflowDialog: () => Promise<void>;
  /** Notices the fleet pushed through `ui.notify`, as `level: message`. */
  notices: () => string[];
  /** The overlay component (a real ConversationViewer) once one is opened. */
  overlayComponent: () => { handleInput(data: string): void } | undefined;
  /** Overlay options resolved after the custom factory runs. */
  overlayOptions: () => OverlayOptions | undefined;
  /** Feed a key to the registered input handler; returns the consume result. */
  press: (data: string) => { consume?: boolean } | undefined;
  /** Render the currently-registered below-editor widget at the given width. */
  render: (width?: number) => string[];
  /** Send a mouse event to the widget at the given line (render first, so the line map exists). */
  mouse: (type: TuiMouseEvent["type"], y: number, button?: TuiMouseEvent["button"]) => TuiMouseEventResult | undefined;
  setEditorText: (t: string) => void;
  /** Whether an overlay has been opened. */
  overlayOpened: () => boolean;
  /** Whether the most recently opened overlay's `done` was invoked (closed). */
  overlayClosed: () => boolean;
  /** Simulate the viewer closing itself (Esc → done); flushes the close microtask. */
  closeOverlay: () => Promise<void>;
  /** The fake `tui` handed to the widget factory; tests set `focusedComponent` on it. */
  widgetTui: { requestRender(): void; focusedComponent?: unknown };
}

function makeWorkflow(over: Partial<FleetWorkflow> = {}): FleetWorkflow {
  return {
    id: "wf_abc123",
    name: "audit-src",
    status: "running",
    doneCount: 1,
    totalCount: 3,
    phase: "",
    startedAt: Date.now() - 32_000,
    tokens: 26_400,
    ...over,
  };
}

function harness(
  agents: AgentRecord[],
  opts: {
    tuiMode?: TuiMode;
    viewerMarkdown?: () => ViewerMarkdownMode;
    onViewerMarkdown?: (mode: ViewerMarkdownMode) => void;
    backgroundAction?: (record: AgentRecord, notify: (message: string) => void) => ViewerBackgroundAction;
  } = {},
): Harness {
  const notices: string[] = [];
  let inputHandler: ((data: string) => { consume?: boolean } | undefined) | undefined;
  let widgetFactory: ((tui: any, theme: any) => {
    render(w: number): string[];
    handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  }) | undefined;
  let editorText = "";
  let opened = false;
  let closed = false;
  let overlayDone: ((r: undefined) => void) | undefined;
  let overlayComponent: { handleInput(data: string): void } | undefined;
  let overlayOptions: OverlayOptions | undefined;
  const fakeTui = { mode: opts.tuiMode ?? "regular", handleMouse: () => undefined, requestRender: () => {}, terminal: { columns: 120, rows: 40 } };

  const ui: FleetUICtx = {
    setWidget: (_key, content) => { widgetFactory = content as any; },
    onTerminalInput: (h) => { inputHandler = h; return () => { inputHandler = undefined; }; },
    getEditorText: () => editorText,
    notify: (message, level) => { notices.push(`${level}: ${message}`); },
    custom: ((factory: any, options?: { overlayOptions?: OverlayOptions | (() => OverlayOptions) }) => {
      opened = true;
      return new Promise<undefined>((resolve) => {
        const done = (r: undefined) => { closed = true; overlayDone = undefined; resolve(r); };
        overlayDone = done;
        // Construct the overlay component so the controller wires viewerClose,
        // and keep it so tests can drive the real ConversationViewer's input.
        overlayComponent = factory(fakeTui, theme, undefined, done);
        overlayOptions = typeof options?.overlayOptions === "function" ? options.overlayOptions() : options?.overlayOptions;
      });
    }) as FleetUICtx["custom"],
  };

  const manager = fakeManager(agents);
  const fleet = new FleetList(manager, new Map(), undefined, opts.viewerMarkdown, opts.onViewerMarkdown, undefined, opts.backgroundAction);
  fleet.setUICtx(ui);
  let workflows: FleetWorkflow[] = [];
  const openedWorkflows: string[] = [];
  let closeWorkflowDialog: (() => void) | undefined;
  fleet.setWorkflowSource(() => workflows, id => {
    openedWorkflows.push(id);
    // The real opener hands back the dialog's promise, so the list can put the
    // cursor back when it closes. Held open here until a test resolves it.
    return new Promise<void>(resolve => { closeWorkflowDialog = () => resolve(); });
  });
  fleet.update();

  return {
    fleet,
    setWorkflows: (list: FleetWorkflow[]) => { workflows = list; fleet.update(); },
    openedWorkflows: () => openedWorkflows,
    closeWorkflowDialog: async () => { closeWorkflowDialog?.(); await Promise.resolve(); },
    ui,
    manager,
    notices: () => notices,
    overlayComponent: () => overlayComponent,
    overlayOptions: () => overlayOptions,
    press: (data) => inputHandler?.(data),
    render: (width = 120) => (widgetFactory ? widgetFactory(fakeTui, theme).render(width) : []),
    mouse: (type, y, button = "left") => widgetFactory?.(fakeTui, theme).handleMouse?.({
      type, button, x: 4, y, screenX: 4, screenY: 30 + y, width: 120, height: 10, shift: false, alt: false, ctrl: false,
    }),
    setEditorText: (t) => { editorText = t; },
    overlayOpened: () => opened,
    overlayClosed: () => closed,
    closeOverlay: async () => { overlayDone?.(undefined); await Promise.resolve(); },
    widgetTui: fakeTui,
  };
}

describe("formatFleetTokens", () => {
  it("prefixes a down-arrow and uses plural 'tokens'", () => {
    expect(formatFleetTokens(13_100)).toBe("↓ 13.1k tokens");
    expect(formatFleetTokens(950)).toBe("↓ 950 tokens");
    expect(formatFleetTokens(1_200_000)).toBe("↓ 1.2M tokens");
  });
});

describe("FleetList navigation", () => {
  it("does not register a widget when there are no agents", () => {
    const h = harness([]);
    expect(h.render()).toEqual([]);
  });


  it("activates on ↓ at an empty prompt, consuming the key", () => {
    const h = harness([makeRecord()]);
    const res = h.press(DOWN);
    expect(res).toEqual({ consume: true });
    // main selected, list active → nav hint shown
    expect(h.render().some(l => l.includes("enter view"))).toBe(true);
  });

  it("also activates on ← (matches the '← for agents' hint)", () => {
    const h = harness([makeRecord()]);
    expect(h.press(LEFT)).toEqual({ consume: true });
  });

  it("does NOT activate when the prompt is non-empty (typing is preserved)", () => {
    const h = harness([makeRecord()]);
    h.setEditorText("hello");
    expect(h.press(DOWN)).toBeUndefined();
  });

  it("ignores key-release events so one tap moves exactly one row", () => {
    const h = harness([
      makeRecord({ id: "a1", description: "one" }),
      makeRecord({ id: "a2", description: "two" }),
    ]);
    h.press(DOWN);          // activate → selection on main (idx 0)
    h.press(DOWN_RELEASE);  // release half of the SAME tap — must be a no-op
    expect(h.render().find(l => l.includes("main"))).toContain("❯");
    h.press(DOWN);          // a real second tap → first agent
    h.press(DOWN_RELEASE);
    expect(h.render().find(l => l.includes("one"))).toContain("❯");
    expect(h.render().find(l => l.includes("two"))).not.toContain("❯");
  });

  it("renders the whole selected row in the theme's primary text color (#230)", () => {
    const h = harness([
      makeRecord({ id: "a1", description: "one" }),
      makeRecord({ id: "a2", description: "two" }),
    ]);
    h.press(DOWN); // activate → main
    h.press(DOWN); // → a1
    const selected = h.render().find(l => l.includes("one"))!;
    // The cursor keeps accent color; row content uses primary text color.
    expect(selected).toContain("<accent>❯</accent>");
    expect(selected).toContain("<text>one</text>");
    expect(selected).toMatch(/<text>\d+s · ↓ [\d.]+k? tokens<\/text>/);
    // Agent display name rendered with the text token too (this type has no badge).
    expect(selected).toContain(`<text>${getDisplayName("general-purpose")}</text>`);
    // Inactive rows keep the muted/dim treatment.
    const unselected = h.render().find(l => l.includes("two"))!;
    expect(unselected).toContain("<dim>○</dim>");
    expect(unselected).not.toContain("❯");
    expect(unselected).toMatch(/<dim>\d+s · ↓ [\d.]+k? tokens<\/dim>/);
    expect(unselected).not.toContain("<text>");
  });

  it("keeps a color badge on the selected row, bolded, without shifting it (#230)", () => {
    registerAgents(new Map([[BADGED_TYPE, BADGED_CONFIG]]));
    try {
      const h = harness([
        makeRecord({ id: "a1", type: BADGED_TYPE, description: "one" }),
        makeRecord({ id: "a2", type: BADGED_TYPE, description: "two" }),
      ]);
      h.press(DOWN); // activate → main
      const before = h.render().find(l => l.includes("one"))!;
      expect(before).toContain(`${PURPLE_BACKGROUND}`);
      expect(before).toContain(` ${BADGED_CONFIG.displayName} `);

      h.press(DOWN); // → a1
      const selected = h.render().find(l => l.includes("one"))!;
      // Selection bolds the badge rather than repainting it (Claude Code's FleetView) …
      expect(selected).toContain(PURPLE_BACKGROUND);
      expect(selected).toContain(`* ${BADGED_CONFIG.displayName} *`);
      expect(selected).not.toContain(`<text>${BADGED_CONFIG.displayName}`);
      // … so the description stays in the same column as when unselected.
      expect(plain(selected).indexOf("one")).toBe(plain(before).indexOf("one"));
    } finally {
      registerAgents(new Map());
    }
  });

  it("moves selection down/up and clamps at the ends", () => {
    const agents = [
      makeRecord({ id: "a1", description: "one" }),
      makeRecord({ id: "a2", description: "two" }),
    ];
    const h = harness(agents);
    h.press(DOWN); // activate → index 0 (main)
    h.press(DOWN); // → 1 (a1)
    expect(h.render().find(l => l.includes("one"))).toContain("❯");
    h.press(DOWN); // → 2 (a2)
    h.press(DOWN); // clamp at 2
    expect(h.render().find(l => l.includes("two"))).toContain("❯");
    expect(h.render().find(l => l.includes("one"))).not.toContain("❯");
  });

  it("↑ above 'main' deactivates (returns to the prompt)", () => {
    const h = harness([makeRecord()]);
    h.press(DOWN); // activate, index 0
    expect(h.press(UP)).toEqual({ consume: true });
    // back to inactive hint
    expect(h.render().some(l => l.includes("← for agents"))).toBe(true);
  });

  it("Esc deactivates", () => {
    const h = harness([makeRecord()]);
    h.press(DOWN);
    expect(h.press(ESC)).toEqual({ consume: true });
    expect(h.render().some(l => l.includes("← for agents"))).toBe(true);
  });

  it("passes non-nav keys through and cancels navigation", () => {
    const h = harness([makeRecord()]);
    h.press(DOWN);
    expect(h.press(RIGHT)).toBeUndefined();
    expect(h.render().some(l => l.includes("← for agents"))).toBe(true);
  });

  it("ignores all input while disabled and hides the widget", () => {
    const h = harness([makeRecord()]);
    h.fleet.setEnabled(false);
    expect(h.press(DOWN)).toBeUndefined();
    expect(h.render()).toEqual([]);
  });

  it("re-arms the refresh timer when the list is re-shown (toggle off→on)", () => {
    vi.useFakeTimers();
    try {
      const agents = [makeRecord({ id: "a1" })];
      const listAgents = vi.fn(() => agents);
      const manager = { listAgents, abort: () => true } as unknown as AgentManager;
      const fleet = new FleetList(manager, new Map());
      fleet.setUICtx({
        setWidget: () => {}, onTerminalInput: () => () => {}, getEditorText: () => "",
        notify: () => {}, custom: (() => new Promise<undefined>(() => {})) as FleetUICtx["custom"],
      });
      fleet.update();          // shows list, arms the timer
      fleet.setEnabled(false); // hides, clears the timer
      fleet.setEnabled(true);  // re-shows — must re-arm the timer
      const before = listAgents.mock.calls.length;
      vi.advanceTimersByTime(250); // a tick should fire and re-read the roster
      expect(listAgents.mock.calls.length).toBeGreaterThan(before);
      fleet.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("FleetList custom tui.select.* keybindings (#521)", () => {
  const CTRL_N = "\x0e";
  const CTRL_P = "\x10";

  /** The `❯` row's text, or undefined while the list is not navigating. */
  const cursorRow = (h: Harness): string | undefined => h.render().find(l => l.includes("❯"));

  function twoAgents(): Harness {
    return harness([
      makeRecord({ id: "a1", description: "one" }),
      makeRecord({ id: "a2", description: "two" }),
    ]);
  }

  afterEach(() => setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS)));

  it("activates and moves with the configured up/down keys", () => {
    setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.select.up": ["up", "ctrl+p"],
      "tui.select.down": ["down", "ctrl+n"],
    }));
    const h = twoAgents();
    expect(h.press(CTRL_N)).toEqual({ consume: true }); // activate → main
    expect(cursorRow(h)).toContain("main");
    expect(h.press(CTRL_N)).toEqual({ consume: true });
    expect(cursorRow(h)).toContain("one");
    h.press(DOWN); // the arrows stay bound beside them
    expect(cursorRow(h)).toContain("two");
    expect(h.press(CTRL_P)).toEqual({ consume: true });
    expect(cursorRow(h)).toContain("one");
    h.press(UP);
    expect(h.press(CTRL_P)).toEqual({ consume: true }); // above main → back to the prompt
    expect(cursorRow(h)).toBeUndefined();
  });

  it("leaves ctrl+n/ctrl+p to the editor when they are not bound", () => {
    const h = twoAgents();
    expect(h.press(CTRL_N)).toBeUndefined();
    h.press(DOWN);
    expect(h.press(CTRL_P)).toBeUndefined();
    expect(cursorRow(h)).toBeUndefined();
  });

  it("keeps Enter as Enter when ctrl+m is bound, since both arrive as \\r", () => {
    setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.down": ["down", "ctrl+m"] }));
    const h = twoAgents();
    expect(h.press(ENTER)).toBeUndefined(); // the prompt's own Enter, not an activation
    h.press(DOWN);
    h.press("\x1b[109;5u"); // ctrl+m under the kitty protocol, where it is distinct
    expect(cursorRow(h)).toContain("one");
    expect(h.press(ENTER)).toEqual({ consume: true });
    expect(h.overlayOpened()).toBe(true);
  });

  it("moves on \\n when ctrl+j is bound to down, and still opens on Enter", () => {
    setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.down": ["down", "ctrl+j"] }));
    const h = twoAgents();
    // ctrl+j without the kitty protocol; pi-tui also reads it as Enter, but
    // the direction is checked first, as in its SelectList.
    expect(h.press("\n")).toEqual({ consume: true }); // activate → main
    expect(h.press("\n")).toEqual({ consume: true });
    expect(cursorRow(h)).toContain("one");
    expect(h.overlayOpened()).toBe(false);
    expect(h.press(ENTER)).toEqual({ consume: true });
    expect(h.overlayOpened()).toBe(true);
  });

  it("does not move on the arrows when up/down are bound without them", () => {
    setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.up": "ctrl+p", "tui.select.down": "ctrl+n" }));
    const h = twoAgents();
    expect(h.press(DOWN)).toBeUndefined(); // does not enter the list either
    for (const arrow of [DOWN, UP]) {
      h.press(CTRL_N);
      h.press(CTRL_N);
      expect(cursorRow(h)).toContain("one");
      expect(h.press(arrow)).toBeUndefined(); // any unbound key goes back to the prompt
      expect(cursorRow(h)).toBeUndefined();
    }
  });

  it("does not activate on a bound key that types text, but moves with it once active", () => {
    setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.down": ["down", "j"] }));
    const h = twoAgents();
    expect(h.press("j")).toBeUndefined();
    expect(h.press("\x1b[106u")).toBeUndefined(); // the same key under the kitty protocol
    h.press(DOWN);
    expect(h.press("j")).toEqual({ consume: true });
    expect(cursorRow(h)).toContain("one");
  });
});

describe("FleetList vs other focused components (#123)", () => {
  // pi dispatches terminal input to extension listeners BEFORE the focused
  // component (pi-tui TUI.handleInput), and ctx.ui.select/confirm/input swap
  // the prompt editor out of the editor container while getEditorText() still
  // reads the detached (empty) editor. So while another component owns the
  // keyboard — another extension's selector (rpiv-ask-user-question), pi's own
  // menus, our /agents settings — the list must not consume its keys.

  /** A minimal real Editor — what pi focuses at the prompt (CustomEditor extends it). */
  function realEditor(): Editor {
    const fakeTui = { requestRender: () => {} };
    const theme = { borderColor: (s: string) => s, selectList: {} };
    return new Editor(fakeTui as any, theme as any);
  }

  /** Hand the fleet list its `tui` (happens on first widget render in pi) with the given focus. */
  function focusInHarness(h: Harness, focused: unknown): void {
    h.widgetTui.focusedComponent = focused;
    h.render();
  }

  it("does not steal ↓ from a focused selector (activation)", () => {
    const h = harness([makeRecord()]);
    focusInHarness(h, { kind: "selector" }); // e.g. ExtensionSelectorComponent
    expect(h.press(DOWN)).toBeUndefined(); // must flow through to the selector
  });

  it("does not steal navigation keys from a selector opened while the list was active", () => {
    const h = harness([makeRecord()]);
    focusInHarness(h, realEditor());
    expect(h.press(DOWN)).toEqual({ consume: true }); // activate at the prompt
    focusInHarness(h, { kind: "selector" });          // a dialog takes focus
    expect(h.press(DOWN)).toBeUndefined();
    expect(h.press(ENTER)).toBeUndefined();
    expect(h.press(ESC)).toBeUndefined();
    // and the list dropped back to its inactive hint
    expect(h.render().some(l => l.includes("← for agents"))).toBe(true);
  });

  it("still activates when the prompt editor has focus", () => {
    const h = harness([makeRecord()]);
    focusInHarness(h, realEditor());
    expect(h.press(DOWN)).toEqual({ consume: true });
  });

  it("activates under another extension's editor that is not an Editor subclass (#374)", () => {
    // ui.setEditorComponent accepts any EditorComponent; pi-voice-stt's
    // VoiceEditorWrapper implements the interface without extending Editor.
    const h = harness([makeRecord()]);
    focusInHarness(h, {
      render: () => [], invalidate: () => {}, handleInput: () => {},
      getText: () => "", setText: () => {},
    });
    expect(h.press(DOWN)).toEqual({ consume: true });
  });

  it("does not steal ↓ from a selector that handles input but holds no text (#374)", () => {
    const h = harness([makeRecord()]);
    focusInHarness(h, { render: () => [], invalidate: () => {}, handleInput: () => {} });
    expect(h.press(DOWN)).toBeUndefined();
  });

  it("assumes the editor when focus is unknowable (no tui yet / nothing focused)", () => {
    const h = harness([makeRecord()]);
    // No render yet → the list has never seen a tui: activation must still work.
    expect(h.press(DOWN)).toEqual({ consume: true });
  });
});

describe("FleetList rendering", () => {
  it("renders main + agent rows with markers, type, description and right-aligned stats", () => {
    const h = harness([makeRecord({ description: "Sleep then report 1" })]);
    const lines = h.render(120);
    // hint + blank + main + one agent + blank
    expect(lines[0]).toContain("← for agents");
    const mainLine = lines.find(l => l.includes("main"))!;
    expect(mainLine).toContain("●"); // main is the view in front
    expect(mainLine).not.toContain("❯"); // no cursor until the list is entered
    const agentLine = lines.find(l => l.includes("Sleep then report 1"))!;
    expect(agentLine).toContain("○");
    expect(agentLine).not.toContain("❯");
    expect(agentLine).toContain(getDisplayName("general-purpose"));
    expect(agentLine).toContain("↓ 13.1k tokens");
    expect(agentLine).toMatch(/\d+s · ↓/); // "<seconds>s · ↓ ..." (timing-agnostic)
  });

  it("orders agents earliest-launched first (top)", () => {
    const agents = [
      makeRecord({ id: "new", description: "newest", startedAt: 2000 }),
      makeRecord({ id: "old", description: "oldest", startedAt: 1000 }),
    ];
    const lines = harness(agents).render();
    const oldIdx = lines.findIndex(l => l.includes("oldest"));
    const newIdx = lines.findIndex(l => l.includes("newest"));
    expect(oldIdx).toBeGreaterThanOrEqual(0);
    expect(oldIdx).toBeLessThan(newIdx); // earliest sits above the later one
  });

  it("hides agents that have no session yet (pending)", () => {
    const agents = [
      makeRecord({ id: "live", description: "running one" }),
      makeRecord({ id: "pending", description: "queued one", status: "queued", session: undefined }),
    ];
    const lines = harness(agents).render();
    expect(lines.some(l => l.includes("running one"))).toBe(true);
    expect(lines.some(l => l.includes("queued one"))).toBe(false);
  });

  it("collapses overflow into a '↓ N more' indicator", () => {
    const agents = Array.from({ length: 8 }, (_, i) =>
      makeRecord({ id: `a${i}`, description: `report ${i}` }));
    const h = harness(agents);
    const lines = h.render(120);
    // 8 agents, cap 5 visible → "↓ 3 more"
    expect(lines.some(l => l.includes("↓ 3 more"))).toBe(true);
  });

  it("ends with a blank spacer so the last row clears pi's footer (#351)", () => {
    const one = harness([makeRecord({ description: "only agent" })]).render(120);
    expect(one.at(-1)).toBe("");
    expect(one.at(-2)).toContain("only agent");

    const many = harness(Array.from({ length: 8 }, (_, i) =>
      makeRecord({ id: `a${i}`, description: `report ${i}` }))).render(120);
    expect(many.at(-1)).toBe("");
    expect(many.at(-2)).toContain("↓ 3 more");
  });

  it("never emits a line wider than the terminal (guards wrap-induced flicker)", () => {
    const agents = Array.from({ length: 8 }, (_, i) =>
      makeRecord({ id: `a${i}`, description: `a very long agent description number ${i} that keeps going` }));
    const h = harness(agents);
    for (const w of [4, 8, 12, 20, 40, 80, 200]) {
      for (const line of h.render(w)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(w);
      }
    }
  });

  it("windows the visible agents so the selection stays on screen", () => {
    const agents = Array.from({ length: 8 }, (_, i) =>
      makeRecord({ id: `a${i}`, description: `report ${i}` }));
    const h = harness(agents);
    h.press(DOWN); // activate (main)
    // step down to the last agent (8 agents → roster index 8)
    for (let i = 0; i < 8; i++) h.press(DOWN);
    const lines = h.render(120);
    expect(lines.find(l => l.includes("report 7"))).toContain("❯");
    expect(lines.some(l => l.includes("↑"))).toBe(true); // hidden-above indicator
  });
});

describe("FleetList nested agents", () => {
  /** Visible rows of a render, each trimmed of the stats column. */
  function rows(h: Harness): string[] {
    return h.render(200).map(plain).filter(l => /○|●/.test(l)).map(l => l.replace(/\s{2,}\d[\ddhms]* · .*$/, ""));
  }

  it("indents nested children under their parent, siblings earliest-launched first", () => {
    const h = harness([
      makeRecord({ id: "top", description: "parent", startedAt: 1000 }),
      makeRecord({ id: "late", description: "late child", parentAgentId: "top", startedAt: 3000 }),
      makeRecord({ id: "early", description: "early child", parentAgentId: "top", startedAt: 2000 }),
      makeRecord({ id: "other", description: "second top", startedAt: 4000 }),
    ]);
    const agent = getDisplayName("general-purpose");
    expect(rows(h)).toEqual([
      "  ● main",
      `  ○ ${agent}  parent`,
      `  ├ ○ ${agent}  early child`,
      `  └ ○ ${agent}  late child`,
      `  ○ ${agent}  second top`,
    ]);
  });

  it("continues the rail under a non-last child and leaves it blank under the last", () => {
    const h = harness([
      makeRecord({ id: "top", description: "parent", startedAt: 1000 }),
      makeRecord({ id: "c1", description: "first", parentAgentId: "top", startedAt: 2000 }),
      makeRecord({ id: "g1", description: "grandchild a", parentAgentId: "c1", startedAt: 3000 }),
      makeRecord({ id: "c2", description: "second", parentAgentId: "top", startedAt: 4000 }),
      makeRecord({ id: "g2", description: "grandchild b", parentAgentId: "c2", startedAt: 5000 }),
    ]);
    const agent = getDisplayName("general-purpose");
    expect(rows(h).slice(1)).toEqual([
      `  ○ ${agent}  parent`,
      `  ├ ○ ${agent}  first`,
      `  │ └ ○ ${agent}  grandchild a`,
      `  └ ○ ${agent}  second`,
      `    └ ○ ${agent}  grandchild b`,
    ]);
  });

  it("keeps a viewed child listed after its parent would have dropped out", () => {
    // A parent settling stops its children, so both finish together; the child
    // a reader is viewing stays listed, and so must the row it hangs from.
    const done = Date.now() - 60_000;
    const agents = [
      makeRecord({ id: "top", description: "parent", startedAt: 1000 }),
      makeRecord({ id: "kid", description: "the child", parentAgentId: "top", startedAt: 2000 }),
    ];
    const h = harness(agents);
    h.press(DOWN);
    h.press(DOWN);
    h.press(DOWN);
    h.press(ENTER); // view the child
    agents[0] = { ...agents[0], status: "completed", completedAt: done } as AgentRecord;
    agents[1] = { ...agents[1], status: "completed", completedAt: done } as AgentRecord;
    const rendered = h.render(200).map(plain).join("\n");
    expect(rendered).toContain("parent");
    expect(rendered).toContain("the child");
  });

  it("drops a child whose parent is not listed", () => {
    const h = harness([
      makeRecord({ id: "gone", description: "finished parent", status: "completed", completedAt: Date.now() - 60_000 }),
      makeRecord({ id: "orphan", description: "orphan child", parentAgentId: "gone" }),
      makeRecord({ id: "live", description: "live agent" }),
    ]);
    const rendered = h.render().map(plain).join("\n");
    expect(rendered).toContain("live agent");
    expect(rendered).not.toContain("orphan child");
  });

  it("keeps a workflow's agents and their children out of the agent rows", () => {
    const h = harness([
      makeRecord({ id: "a1", description: "mine" }),
      makeRecord({ id: "w1", description: "workflow agent", workflowId: "wf_abc123" }),
      makeRecord({ id: "w1c", description: "workflow grandchild", parentAgentId: "w1" }),
    ]);
    const rendered = h.render().map(plain).join("\n");
    expect(rendered).toContain("mine");
    expect(rendered).not.toContain("workflow agent");
    expect(rendered).not.toContain("workflow grandchild");
  });

  it("navigates into a child row and opens the child's own conversation", () => {
    const child = makeRecord({ id: "kid", description: "the child", parentAgentId: "top", startedAt: 2000 });
    const h = harness([makeRecord({ id: "top", description: "parent", startedAt: 1000 }), child]);
    h.press(DOWN); // main
    h.press(DOWN); // parent
    h.press(DOWN); // child
    expect(h.render(200).find(l => l.includes("the child"))).toContain("❯");
    h.press(ENTER);
    expect(h.overlayOpened()).toBe(true);
    h.overlayComponent()!.handleInput("\r");
    for (const ch of "hi") h.overlayComponent()!.handleInput(ch);
    h.overlayComponent()!.handleInput("\r");
    expect(h.manager.steer).toHaveBeenCalledWith("kid", "hi");
  });

  it("shows each agent's own usage, not the total that folds in its children", () => {
    const h = harness([
      makeRecord({
        id: "top", description: "parent", startedAt: 1000,
        lifetimeUsage: { input: 500_000, output: 0, cacheWrite: 0 },
        ownUsage: { input: 163_400, output: 0, cacheWrite: 0 },
      }),
      makeRecord({
        id: "kid", description: "child", parentAgentId: "top", startedAt: 2000,
        lifetimeUsage: { input: 336_600, output: 0, cacheWrite: 0 },
        ownUsage: { input: 336_600, output: 0, cacheWrite: 0 },
      }),
    ]);
    const lines = h.render(200).map(plain);
    expect(lines.find(l => l.includes("parent"))).toContain("↓ 163.4k tokens");
    expect(lines.find(l => l.includes("child"))).toContain("↓ 336.6k tokens");
  });

  // A nested spawn inserts its row under the parent, mid-list. The cursor must
  // stay on the agent it was on, or Enter opens (and steers, and stops) another.
  it("keeps the cursor on its agent when a child row is inserted above it", () => {
    const now = Date.now();
    const agents = [
      makeRecord({ id: "A", description: "parent A", startedAt: now - 5000 }),
      makeRecord({ id: "A1", description: "child one", parentAgentId: "A", startedAt: now - 4000 }),
      makeRecord({ id: "B", description: "agent B", startedAt: now - 3000 }),
    ];
    const h = harness(agents);
    h.press(DOWN); // activate on main
    h.press(DOWN); h.press(DOWN); h.press(DOWN); // A, A1, B
    const cursorRow = () => h.render(200).map(plain).find(l => l.startsWith("❯"));
    expect(cursorRow()).toContain("agent B");

    agents.push(makeRecord({ id: "A2", description: "child two", parentAgentId: "A", startedAt: now - 1000 }));
    h.fleet.update();
    expect(cursorRow()).toContain("agent B");

    h.press(ENTER);
    expect((h.fleet as unknown as { viewingAgentId?: string }).viewingAgentId).toBe("B");
  });

  // The roster can change between ticks; a key pressed before the next
  // update() must still act on the agent the cursor was on.
  it("opens the cursor's agent even when the insert lands between ticks", () => {
    const now = Date.now();
    const agents = [
      makeRecord({ id: "A", description: "parent A", startedAt: now - 5000 }),
      makeRecord({ id: "B", description: "agent B", startedAt: now - 3000 }),
    ];
    const h = harness(agents);
    h.press(DOWN); h.press(DOWN); h.press(DOWN); // main, A, B
    agents.push(makeRecord({ id: "A1", description: "child", parentAgentId: "A", startedAt: now - 1000 }));
    h.press(ENTER); // no update() since the insert
    expect((h.fleet as unknown as { viewingAgentId?: string }).viewingAgentId).toBe("B");
  });

  // When the agent under the cursor leaves the list, the cursor stays at its
  // position (clamped), as it did before: the next row takes the slot.
  it("leaves the cursor in place when its own agent drops out", () => {
    const now = Date.now();
    const agents = [
      makeRecord({ id: "A", description: "agent A", startedAt: now - 5000 }),
      makeRecord({ id: "B", description: "agent B", startedAt: now - 4000 }),
      makeRecord({ id: "C", description: "agent C", startedAt: now - 3000 }),
    ];
    const h = harness(agents);
    h.press(DOWN); h.press(DOWN); h.press(DOWN); // main, A, B
    agents.splice(1, 1); // B gone
    h.fleet.update();
    expect(h.render(200).map(plain).find(l => l.startsWith("❯"))).toContain("agent C");
  });
});

describe("FleetList markers", () => {
  it("keeps the codebase's ●/○ circles, never ⏺/◯ (#122, #155)", () => {
    // `◯` renders oversized in many terminal fonts; #155 moved FleetView off
    // the Claude Code glyphs onto the pair the rest of the UI uses.
    const h = harness([
      makeRecord({ id: "top", description: "parent", startedAt: 1000 }),
      makeRecord({ id: "kid", description: "child", parentAgentId: "top", startedAt: 2000 }),
    ]);
    h.press(DOWN);
    h.press(DOWN);
    const rendered = h.render(200).join("\n");
    expect(rendered).toContain("●");
    expect(rendered).toContain("○");
    expect(rendered).not.toMatch(/[⏺◯]/);
  });

  it("marks the open overlay's agent as the view in front, and main otherwise", async () => {
    const h = harness([
      makeRecord({ id: "a1", description: "one" }),
      makeRecord({ id: "a2", description: "two" }),
    ]);
    h.press(DOWN);
    h.press(DOWN);
    h.press(ENTER); // open a1
    const open = h.render(200).map(plain);
    expect(open.find(l => l.includes("one"))).toContain("●");
    expect(open.find(l => l.includes("main"))).toContain("○");
    expect(open.find(l => l.includes("two"))).toContain("○");
    await h.closeOverlay();
    const closed = h.render(200).map(plain);
    expect(closed.find(l => l.includes("main"))).toContain("●");
    expect(closed.find(l => l.includes("one"))).toContain("○");
  });
});

describe("FleetList mouse", () => {
  /** Line index of the row containing `text` in the latest render. */
  function lineOf(h: Harness, text: string): number {
    return h.render().findIndex(l => plain(l).includes(text));
  }

  it("moves the ❯ cursor to the hovered row, and clears it off the rows", () => {
    const h = harness([
      makeRecord({ id: "a1", description: "one" }),
      makeRecord({ id: "a2", description: "two" }),
    ]);
    expect(h.mouse("move", lineOf(h, "two"))).toEqual({ handled: true, render: true });
    expect(h.render().find(l => l.includes("two"))).toContain("❯");
    expect(h.render().find(l => l.includes("one"))).not.toContain("❯");
    // Same row again: nothing to redraw.
    expect(h.mouse("move", lineOf(h, "two"))).toBeUndefined();
    // The hint line is not a row.
    expect(h.mouse("move", 0)).toEqual({ handled: true, render: true });
    expect(h.render().some(l => l.includes("❯"))).toBe(false);
  });

  it("clears the hover cursor on a key", () => {
    const h = harness([makeRecord({ id: "a1", description: "one" })]);
    h.mouse("move", lineOf(h, "one"));
    h.setEditorText("x");
    h.press("x");
    expect(h.render().some(l => l.includes("❯"))).toBe(false);
  });

  it("moves the keyboard selection when hovering while the list is active", () => {
    const h = harness([
      makeRecord({ id: "a1", description: "one" }),
      makeRecord({ id: "a2", description: "two" }),
    ]);
    h.press(DOWN); // active on main
    h.mouse("move", lineOf(h, "two"));
    h.press(ENTER);
    expect(h.overlayOpened()).toBe(true);
    h.overlayComponent()!.handleInput("\r");
    for (const ch of "go") h.overlayComponent()!.handleInput(ch);
    h.overlayComponent()!.handleInput("\r");
    expect(h.manager.steer).toHaveBeenCalledWith("a2", "go");
  });

  it("does not scroll the window under a pointer hovering a scrolled list", () => {
    // Moving the selection re-windows the list; if hover moved it, hovering the
    // top visible row would jump the window back to the top and shift every
    // row under the pointer.
    const agents = Array.from({ length: 8 }, (_, i) =>
      makeRecord({ id: `a${i}`, description: `report ${i}` }));
    const h = harness(agents);
    h.press(DOWN);
    for (let i = 0; i < 8; i++) h.press(DOWN); // on report 7, window scrolled
    const line = lineOf(h, "report 3"); // top visible row
    h.mouse("move", line);
    expect(h.render().some(l => l.includes("↑ 3 more"))).toBe(true);
    expect(plain(h.render()[line])).toContain("report 3");
    expect(h.render()[line]).toContain("❯");
  });

  it("acts on the hovered row when a key follows a hover", () => {
    const h = harness([
      makeRecord({ id: "a1", description: "one" }),
      makeRecord({ id: "a2", description: "two" }),
      makeRecord({ id: "a3", description: "three" }),
    ]);
    h.press(DOWN); // active on main
    h.mouse("move", lineOf(h, "one"));
    h.press(DOWN); // continues from the hovered row
    expect(h.render().find(l => l.includes("two"))).toContain("❯");
  });

  it("claims a left press on a row so the click comes back, and ignores other buttons", () => {
    const h = harness([makeRecord({ id: "a1", description: "one" })]);
    expect(h.mouse("press", lineOf(h, "one"))).toEqual({ handled: true });
    expect(h.mouse("press", lineOf(h, "one"), "right")).toBeUndefined();
    expect(h.mouse("press", 0)).toBeUndefined();
  });

  it("opens the clicked agent's conversation", () => {
    const h = harness([
      makeRecord({ id: "a1", description: "one" }),
      makeRecord({ id: "a2", description: "two" }),
    ]);
    h.mouse("click", lineOf(h, "two"));
    expect(h.overlayOpened()).toBe(true);
    h.overlayComponent()!.handleInput("\r");
    for (const ch of "hey") h.overlayComponent()!.handleInput(ch);
    h.overlayComponent()!.handleInput("\r");
    expect(h.manager.steer).toHaveBeenCalledWith("a2", "hey");
  });

  it("opens nothing on a click on main", () => {
    const h = harness([makeRecord({ id: "a1", description: "one" })]);
    h.mouse("click", lineOf(h, "main"));
    expect(h.overlayOpened()).toBe(false);
  });

  it("maps a click to the right agent when the list is scrolled", () => {
    const agents = Array.from({ length: 8 }, (_, i) =>
      makeRecord({ id: `a${i}`, description: `report ${i}` }));
    const h = harness(agents);
    h.press(DOWN);
    for (let i = 0; i < 8; i++) h.press(DOWN); // on report 7: "↑ 3 more" shifts every row down
    expect(h.render().some(l => l.includes("↑ 3 more"))).toBe(true);
    h.mouse("click", lineOf(h, "report 5"));
    h.overlayComponent()!.handleInput("\r");
    for (const ch of "ok") h.overlayComponent()!.handleInput(ch);
    h.overlayComponent()!.handleInput("\r");
    expect(h.manager.steer).toHaveBeenCalledWith("a5", "ok");
  });

  it("ignores the mouse while an overlay is open", () => {
    const h = harness([
      makeRecord({ id: "a1", description: "one" }),
      makeRecord({ id: "a2", description: "two" }),
    ]);
    h.mouse("click", lineOf(h, "one"));
    expect(h.mouse("move", lineOf(h, "two"))).toBeUndefined();
    expect(h.mouse("press", lineOf(h, "two"))).toBeUndefined();
    expect(h.mouse("click", lineOf(h, "two"))).toBeUndefined();
  });

  it("ignores the mouse while another component has focus", () => {
    const h = harness([makeRecord({ id: "a1", description: "one" })]);
    h.widgetTui.focusedComponent = { kind: "selector" };
    expect(h.mouse("move", lineOf(h, "one"))).toBeUndefined();
    expect(h.mouse("click", lineOf(h, "one"))).toBeUndefined();
    expect(h.overlayOpened()).toBe(false);
  });
});

describe("FleetList overlay lifecycle", () => {
  it.each<{ mode: TuiMode; expected: OverlayOptions }>([
    { mode: "regular", expected: { anchor: "center", width: "90%", maxHeight: "70%" } },
    { mode: "fullscreen", expected: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 } },
  ])("opens the agent viewer with options for the active $mode TUI", async ({ mode, expected }) => {
    const h = harness([makeRecord()], { tuiMode: mode });
    try {
      h.press(DOWN); // activate (main)
      h.press(DOWN); // select the agent
      h.press(ENTER);

      expect(h.overlayOptions()).toEqual(expected);
    } finally {
      await h.closeOverlay();
      h.fleet.dispose();
    }
  });

  it("Enter on 'main' just deactivates (no overlay)", () => {
    const h = harness([makeRecord()]);
    h.press(DOWN); // active, index 0 (main)
    h.press(ENTER);
    expect(h.overlayOpened()).toBe(false); // never opened an overlay
    expect(h.render().some(l => l.includes("← for agents"))).toBe(true);
  });

  it("keeps the cursor on the viewed agent after closing, even if the list reordered", async () => {
    const fakeSession = { subscribe: () => () => {}, messages: [] };
    const agents = [
      makeRecord({ id: "a1", description: "one", session: fakeSession as any }),
      makeRecord({ id: "a2", description: "two", session: fakeSession as any }),
      makeRecord({ id: "a3", description: "three", session: fakeSession as any }),
    ];
    const h = harness(agents);
    h.press(DOWN); // activate (main, idx 0)
    h.press(DOWN); // a1 (idx 1)
    h.press(DOWN); // a2 (idx 2)
    h.press(ENTER); // open a2
    // a1 finishes and drops out while viewing → a2 shifts from idx 2 to idx 1.
    agents.splice(0, 1);
    await h.closeOverlay();
    // Selection follows a2 ("two") to its new position, not whatever is at idx 2 now.
    expect(h.render().find(l => l.includes("two"))).toContain("❯");
    expect(h.render().find(l => l.includes("three"))).not.toContain("❯");
  });

  it("wires the viewer's b to the extension's action for that row, notifying through the session UI", () => {
    const agents = [makeRecord({ id: "live", description: "the one" })];
    const backgroundAction = vi.fn((record: AgentRecord, notify: (message: string) => void) => ({
      available: () => true,
      send: () => notify(`sent ${record.id}`),
    }));
    const h = harness(agents, { backgroundAction });
    h.press(DOWN);  // activate (main)
    h.press(DOWN);  // → the agent
    h.press(ENTER); // open the conversation viewer

    expect(backgroundAction).toHaveBeenCalledWith(agents[0], expect.any(Function));
    h.overlayComponent()!.handleInput("b");
    expect(h.notices()).toEqual(["info: sent live"]);
  });

  it("offers no b when the extension supplies no action", () => {
    const agents = [makeRecord({ id: "live", description: "the one" })];
    const h = harness(agents);
    h.press(DOWN);
    h.press(DOWN);
    h.press(ENTER);

    expect(() => h.overlayComponent()!.handleInput("b")).not.toThrow();
    expect(h.notices()).toEqual([]);
  });

  it("wires the viewer's steer composer to manager.steer with the agent id", () => {
    const agents = [makeRecord({ id: "live", description: "the one" })];
    const h = harness(agents);
    h.press(DOWN);  // activate (main)
    h.press(DOWN);  // → the agent
    h.press(ENTER); // open the conversation viewer

    const viewer = h.overlayComponent();
    expect(viewer).toBeDefined();
    viewer!.handleInput("\r");                       // Enter → open composer
    for (const ch of "go left") viewer!.handleInput(ch);
    viewer!.handleInput("\r");                       // Enter → send

    expect(h.manager.steer).toHaveBeenCalledWith("live", "go left");
  });

  it("hands the viewer the user's markdown setting, and persists a mode chosen with m", () => {
    const persisted: ViewerMarkdownMode[] = [];
    const h = harness([makeRecord({ id: "live", description: "the one" })], {
      viewerMarkdown: () => "all",
      onViewerMarkdown: (mode) => persisted.push(mode),
    });
    h.press(DOWN);  // activate (main)
    h.press(DOWN);  // → the agent
    h.press(ENTER); // open the conversation viewer

    h.overlayComponent()!.handleInput("m");

    // "all" → "off" proves the cycle started from the *setting*; the viewer's own
    // fallback would have started at "assistant" and landed on "all". A recorded
    // value at all proves the persist hook is wired, as it is from /agents.
    expect(persisted).toEqual(["off"]);
  });

  it("does NOT auto-close when the viewed agent finishes (final output stays readable)", () => {
    const agents = [makeRecord({ id: "live", description: "the one" })];
    const h = harness(agents);
    h.press(DOWN); // active (main)
    h.press(DOWN); // → the agent
    h.press(ENTER); // opens overlay
    expect(h.overlayOpened()).toBe(true);
    // The agent finishes, well past the linger window...
    agents[0] = makeRecord({ id: "live", description: "the one", status: "completed", completedAt: Date.now() - 60_000 });
    h.fleet.onAgentFinished("live");
    expect(h.overlayClosed()).toBe(false);                          // viewer stays open
    expect(h.render().some(l => l.includes("the one"))).toBe(true); // and stays listed while viewed
  });

  it("lingers a finished agent in the list, then drops it after the window", () => {
    const recent = makeRecord({ id: "r", description: "recent done", status: "completed", completedAt: Date.now() });
    expect(harness([recent]).render().some(l => l.includes("recent done"))).toBe(true);
    const old = makeRecord({ id: "o", description: "old done", status: "completed", completedAt: Date.now() - 60_000 });
    expect(harness([old]).render().some(l => l.includes("old done"))).toBe(false);
  });
});

describe("FleetList cost display", () => {
  const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };

  function row(showCost: boolean, cost: number, activity?: Map<string, AgentActivity>): string {
    const record = makeRecord({ ownUsage: { input: 13100, output: 0, cacheWrite: 0, cost } });
    const fleet = new FleetList(fakeManager([record]), activity ?? new Map(), () => showCost);
    let factory: any;
    fleet.setUICtx({
      setWidget: (_k: string, c: any) => { factory = c; },
      onTerminalInput: () => () => {},
      getEditorText: () => "",
      notify: () => {},
      custom: (() => new Promise(() => {})) as any,
    } as any);
    fleet.update();
    return factory({ requestRender: () => {}, terminal: { columns: 120, rows: 40 } }, theme).render(120).join("\n");
  }

  it("appends the cost after the token count when enabled", () => {
    const out = row(true, 0.0042);
    expect(out).toContain("13.1k tokens");
    expect(out).toContain("~$0.0042");
  });

  it("shows no cost when disabled, and none for an unpriced model", () => {
    expect(row(false, 0.0042)).not.toContain("$");
    expect(row(true, 0)).not.toContain("$");
  });

  it("reads the record, so the figures do not change when the agent finishes", () => {
    // Spend used to come from the live activity tracker while an agent ran and
    // from its record once the tracker was deleted. The two disagree: only the
    // record carries a nested child's spend (nested-tools folds it into every
    // ancestor), so the number jumped upward at completion.
    // The stale shape on purpose: an activity entry carrying figures of its own
    // is what the old fallback preferred, so a row that still renders the
    // record's numbers proves the tracker is no longer consulted for spend.
    const tracked = new Map<string, AgentActivity>([["a1", {
      activeTools: new Map(), toolUses: 0, responseText: "", turnCount: 1,
      lifetimeUsage: { input: 1, output: 1, cacheWrite: 0, cost: 0.9 },
    } as unknown as AgentActivity]]);

    expect(row(true, 0.0042, tracked)).toBe(row(true, 0.0042));
  });
});

describe("FleetList model display", () => {
  const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };

  const SONNET: AgentRecord["invocation"] = { modelName: "sonnet 4.6", modelId: "anthropic/claude-sonnet-4-6", thinking: "high" };

  /** A fleet over one record (or `records`), with `showModel` read live from `state.on`. */
  function mount(state: { on: boolean }, invocation: AgentRecord["invocation"] = SONNET, records = [makeRecord({ invocation })]) {
    // showModel is the last positional arg; the middle args take their defaults.
    const fleet = new FleetList(fakeManager(records), new Map(), () => false, undefined, undefined, undefined, undefined, () => state.on);
    let factory: any;
    fleet.setUICtx({
      setWidget: (_k: string, c: any) => { factory = c; },
      onTerminalInput: () => () => {},
      getEditorText: () => "",
      notify: () => {},
      custom: (() => new Promise(() => {})) as any,
    } as any);
    return {
      fleet,
      render: (width = 120): string => {
        fleet.update();
        return factory({ requestRender: () => {}, terminal: { columns: width, rows: 40 } }, theme).render(width).join("\n");
      },
    };
  }

  it("names the model and bare thinking level after the description when enabled", () => {
    const out = mount({ on: true }).render();
    // Bare level, not "thinking: high" — the label is dropped on this surface,
    // matching the widget's running row.
    expect(out).toContain("Sleep then report 1 · sonnet 4.6 · high");
    expect(out).not.toContain("thinking:");
    // On the left, ahead of the right-aligned stats.
    expect(out.indexOf("sonnet 4.6")).toBeLessThan(out.indexOf("token"));
    // The short label, never the canonical id.
    expect(out).not.toContain("anthropic/claude-sonnet-4-6");
  });

  it("shows no model or thinking level when disabled", () => {
    const out = mount({ on: false }).render();
    expect(out).not.toContain("sonnet 4.6");
    expect(out).not.toContain("high");
  });

  it("keeps the (asked X) annotations", () => {
    const out = mount({ on: true }, {
      modelName: "haiku 4.5", requestedModel: "opus", thinking: "high", requestedThinking: "max",
    }).render();
    expect(out).toContain("haiku 4.5 (asked opus) · high (asked max)");
  });

  it("cuts the model, not the agent name or stats, on a narrow terminal", () => {
    const out = mount({ on: true }, {
      modelName: "haiku 4.5", requestedModel: "opus", thinking: "high", requestedThinking: "max",
    }).render(60);
    expect(out).toContain("Agent  Sleep then report 1");
    expect(out).toContain("13.1k tokens");
    expect(out).not.toContain("(asked max)");
  });

  it("names each nested row's own model after its tree prefix and description", () => {
    const now = Date.now();
    const records = [
      makeRecord({ id: "top", description: "parent", startedAt: now - 2000, invocation: SONNET }),
      makeRecord({ id: "kid", description: "child", parentAgentId: "top", startedAt: now - 1000, invocation: { modelName: "haiku 4.5", thinking: "low" } }),
    ];
    const agent = getDisplayName("general-purpose");
    const wide = plain(mount({ on: true }, undefined, records).render());
    expect(wide).toContain(`○ ${agent}  parent · sonnet 4.6 · high`);
    expect(wide).toContain(`  └ ○ ${agent}  child · haiku 4.5 · low`);
    // Narrow: the indented child loses its model, never its rail or name.
    const narrow = plain(mount({ on: true }, undefined, records).render(48));
    expect(narrow).toContain(`  └ ○ ${agent}  child`);
    expect(narrow).not.toContain("haiku 4.5 · low");
  });

  it("picks up a live toggle on the next update", () => {
    const state = { on: false };
    const { render } = mount(state);
    expect(render()).not.toContain("sonnet 4.6");
    state.on = true;
    expect(render()).toContain("sonnet 4.6 · high");
  });
});

/* ------------------------------------------------------------------------- *
 * Workflow runs
 * ------------------------------------------------------------------------- */

describe("FleetList workflow rows", () => {
  it("renders identically with no workflow source and an empty one", () => {
    // The contract: a session without workflows behaves exactly as it did
    // before they existed. Asserted as an equality rather than an absence, so
    // a future change to the roster cannot quietly alter the agents-only path.
    const withNone = harness([makeRecord({ id: "a1", description: "one" })]);
    const before = withNone.render().join("\n");
    expect(before).not.toContain("workflow");

    const withEmpty = harness([makeRecord({ id: "a1", description: "one" })]);
    withEmpty.setWorkflows([]);
    expect(withEmpty.render().join("\n")).toBe(before);
  });

  it("navigates agents exactly as before when no run is present", () => {
    const h = harness([
      makeRecord({ id: "a1", description: "one" }),
      makeRecord({ id: "a2", description: "two" }),
    ]);
    h.setWorkflows([]);

    expect(h.press(DOWN)?.consume).toBe(true);
    h.press(DOWN);
    h.press(DOWN);
    h.press(ENTER);

    // The second agent, not a run and not `main`.
    expect(h.overlayOpened()).toBe(true);
    expect(h.openedWorkflows()).toEqual([]);
  });

  it("clears the widget when the last run and the last agent both go", () => {
    const h = harness([]);
    h.setWorkflows([makeWorkflow()]);
    expect(h.render().length).toBeGreaterThan(0);

    h.setWorkflows([]);
    expect(h.render()).toEqual([]);
  });

  it("lists a run above the agents, with its counts and stats", () => {
    const h = harness([makeRecord({ id: "a1", description: "one" })]);
    h.setWorkflows([makeWorkflow()]);

    // Wide enough that the test theme's `<tag>` markup, which counts toward
    // the width, does not truncate the row.
    const rows = h.render(200).map(plain).filter(row => row.trim() !== "");
    const run = rows.find(row => row.includes("audit-src"))!;
    const agent = rows.findIndex(row => row.includes("one"));
    // Labelled like an agent's type; 1/3 of 20 cells rounds to 7, and the count
    // follows the bar rather than heading the flush-right stats.
    expect(run).toContain(`○ workflow  audit-src  ${"▰".repeat(7)}${"▱".repeat(13)} 1/3 agents `);
    expect(run).not.toContain("1/3 · ");
    expect(run).toContain("26.4k tokens");
    // A run owns most of the agents under it, so the container comes first.
    expect(rows.findIndex(row => row.includes("audit-src"))).toBeLessThan(agent);
  });

  it("names the active phases after the count", () => {
    const h = harness([]);
    h.setWorkflows([makeWorkflow({ phase: "Reviewing (2/3)" })]);
    const run = h.render(200).map(plain).find(row => row.includes("audit-src"))!;
    expect(run).toContain("1/3 agents · Reviewing (2/3) ");
  });

  it("fills the bar completely on a finished single-agent run", () => {
    const h = harness([]);
    h.setWorkflows([makeWorkflow({ doneCount: 1, totalCount: 1 })]);
    const out = h.render(200).map(plain).join("\n");
    expect(out).toContain("▰".repeat(20));
    expect(out).not.toContain("▱");
    expect(out).toContain(`${"▰".repeat(20)} 1/1 agents `);
  });


  it("formatProgressBar scales done/total into 20 cells", () => {
    const cells = (done: number, total: number) => {
      const bar = formatProgressBar(done, total);
      return [bar.filled.length, bar.empty.length];
    };
    expect(cells(0, 9)).toEqual([0, 20]);
    expect(cells(8, 9)).toEqual([18, 2]);
    expect(cells(9, 9)).toEqual([20, 0]);
    // No agents scheduled yet: all empty, not NaN cells.
    expect(cells(0, 0)).toEqual([0, 20]);
    // A count that overshoots never draws past the bar.
    expect(cells(12, 9)).toEqual([20, 0]);
  });

  it("hides the run's own agents — the run is the row that represents them", () => {
    // A 40-agent fan-out would otherwise push every other agent off the list,
    // and each child is already reachable inside the workflow dialog.
    const h = harness([
      makeRecord({ id: "a1", description: "mine" }),
      makeRecord({ id: "w1", description: "the workflow's", workflowId: "wf_abc123" }),
    ]);
    h.setWorkflows([makeWorkflow()]);

    const rendered = h.render().map(plain).join("\n");
    expect(rendered).toContain("mine");
    expect(rendered).toContain("audit-src");
    expect(rendered).not.toContain("the workflow's");
  });

  it("moves into the list when the only row is a run", () => {
    // The regression this guards: activation counted agents, so a session
    // running nothing but a workflow rendered the row and then refused to
    // move into it.
    const h = harness([]);
    h.setWorkflows([makeWorkflow({ id: "wf_only" })]);

    // The first ↓ moves focus into the list and lands on `main`, as it always
    // has; the second reaches the only other row.
    expect(h.press(DOWN)?.consume, "↓ at an empty prompt has somewhere to go").toBe(true);
    h.press(DOWN);
    h.press(ENTER);

    expect(h.openedWorkflows()).toEqual(["wf_only"]);
  });

  it("still does nothing at an empty prompt with no rows at all", () => {
    const h = harness([]);
    expect(h.press(DOWN)?.consume).toBeFalsy();
  });

  it("opens the selected run rather than a conversation viewer", () => {
    const h = harness([makeRecord({ id: "a1", description: "one" })]);
    h.setWorkflows([makeWorkflow({ id: "wf_pick" })]);

    h.press(LEFT);
    h.press(DOWN);
    h.press(ENTER);

    expect(h.openedWorkflows()).toEqual(["wf_pick"]);
    // The workflow dialog owns its own overlay; the list must not open one.
    expect(h.overlayOpened()).toBe(false);
  });

  const NOW = Date.now();

  /** Open the second of two runs, leaving the inspector up. */
  function openSecondRun() {
    const h = harness([makeRecord({ id: "a1", description: "one" })]);
    h.setWorkflows([
      makeWorkflow({ id: "wf_a", name: "audit-src", startedAt: NOW - 30_000 }),
      makeWorkflow({ id: "wf_b", name: "review-changes", startedAt: NOW - 20_000 }),
    ]);
    h.render();
    h.press(LEFT);
    h.press(DOWN);
    h.press(DOWN);
    expect(h.openedWorkflows()).toEqual([]);
    h.press(ENTER);
    expect(h.openedWorkflows()).toEqual(["wf_b"]);
    return h;
  }

  it("keeps its hands off the keyboard while the inspector is up", () => {
    // The list only stays out of an overlay's keys when it knows one is open.
    // Focus alone is not enough: `editorHasFocus` reads unknowable focus as
    // the editor's, which is exactly the state a fresh overlay leaves behind,
    // and the list would then eat the arrow keys the dialog is waiting for.
    const h = openSecondRun();

    expect(h.press(DOWN)?.consume, "the dialog's keys are not the list's").toBeFalsy();
    expect(h.press(ENTER)?.consume).toBeFalsy();
    // And nothing moved behind it — one ENTER opened one run.
    expect(h.openedWorkflows()).toEqual(["wf_b"]);
  });

  it("comes back to the same run when the inspector closes", async () => {
    // Runs settle and start while the dialog is open, so the row the reader
    // came from is not reliably where it was. The agent path re-finds its row
    // by id for the same reason; a run has to be findable the same way.
    const h = openSecondRun();

    h.setWorkflows([
      makeWorkflow({ id: "wf_a", name: "audit-src", startedAt: NOW - 30_000 }),
      makeWorkflow({ id: "wf_new", name: "started-meanwhile", startedAt: NOW - 25_000 }),
      makeWorkflow({ id: "wf_b", name: "review-changes", startedAt: NOW - 20_000 }),
    ]);
    await h.closeWorkflowDialog();

    // Wide: the fake theme's markup tags count as visible text.
    expect(h.render(200).find(l => l.includes("review-changes"))).toContain("❯");
    expect(h.render(200).find(l => l.includes("started-meanwhile"))).not.toContain("❯");
  });

  it("still opens an agent's viewer when the selection is past the runs", () => {
    const h = harness([makeRecord({ id: "a1", description: "one" })]);
    h.setWorkflows([makeWorkflow()]);

    h.press(LEFT);
    h.press(DOWN);
    h.press(DOWN);
    h.press(ENTER);

    expect(h.openedWorkflows()).toEqual([]);
    expect(h.overlayOpened()).toBe(true);
  });

  it("drops a settled run once it stops lingering, and keeps a live one", () => {
    const h = harness([]);
    h.setWorkflows([
      makeWorkflow({ id: "wf_old", name: "old", status: "completed", completedAt: Date.now() - 60 * 60_000 }),
      makeWorkflow({ id: "wf_now", name: "now" }),
    ]);

    const rendered = h.render().map(plain).join("\n");
    expect(rendered).toContain("now");
    expect(rendered).not.toContain("old");
  });

  it("freezes a finished run's clock the way an agent's is frozen", () => {
    const h = harness([]);
    // Inside FINISHED_LINGER_MS, or the row would be gone before it could be read.
    const completedAt = Date.now() - 1_000;
    h.setWorkflows([makeWorkflow({ status: "completed", startedAt: completedAt - 763_000, completedAt })]);

    // The compact list form, as on an agent row.
    expect(h.render().map(plain).join("\n")).toContain("12m43s");
  });
});
