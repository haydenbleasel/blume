import { describe, expect, it } from "bun:test";

import {
  AGENT_MARKER,
  askInDialog,
  buildUiSdkTools,
  CONFIRM_TEMPLATE,
  createUiSdkAllow,
  startUiSdkAgent,
} from "../src/components/islands/ui-sdk-agent.ts";
import type {
  AskPerson,
  UiSdkAgent,
  UiSdkAgentModule,
  UiSdkAgentOptions,
  UiSdkAgentStep,
  UiSdkAgentTool,
  UiSdkAllow,
  UiSdkConfirmMode,
} from "../src/components/islands/ui-sdk-agent.ts";
import type {
  ModelContext,
  ModelContextTool,
  WebMcpJsonValue,
  WebMcpRegistration,
  WebMcpResult,
} from "../src/components/islands/webmcp.ts";

const press: UiSdkAgentStep = {
  action: "press",
  args: [],
  component: "button",
  label: "Save",
  ref: "c1",
};

const guarded: UiSdkAgentStep = {
  ...press,
  confirm: "Deletes the project",
  label: "Delete project",
  ref: "c2",
};

const live = (): AbortSignal => new AbortController().signal;

/** An `ask`, and the steps it was asked about. */
interface Asking {
  ask: AskPerson;
  asked: UiSdkAgentStep[];
}

/** An `ask` that answers `answer` and records each step it was asked about. */
const asking = (answer: () => boolean | Promise<boolean>): Asking => {
  const asked: UiSdkAgentStep[] = [];

  return {
    ask: async (step) => {
      asked.push(step);

      return await answer();
    },
    asked,
  };
};

const decide = (
  allow: UiSdkAllow,
  step: UiSdkAgentStep
): boolean | Promise<boolean> => allow(step, { signal: live() });

// ---------------------------------------------------------------------------
// allow
// ---------------------------------------------------------------------------

describe("createUiSdkAllow", () => {
  it("lets a step without a confirm mark run, without asking", () => {
    const { ask, asked } = asking(() => Promise.resolve(false));

    for (const mode of ["dialog", "deny"] as const) {
      expect(decide(createUiSdkAllow(mode, ask), press)).toBe(true);
      // A query that opens a closed tab to read it is a step too.
      expect(
        decide(createUiSdkAllow(mode, ask), {
          action: "setValue",
          args: ["password"],
          component: "tabs",
          ref: "c3",
        })
      ).toBe(true);
    }

    expect(asked).toEqual([]);
  });

  it("runs a confirm step when the person allows it", async () => {
    const { ask, asked } = asking(() => Promise.resolve(true));

    expect(await decide(createUiSdkAllow("dialog", ask), guarded)).toBe(true);
    expect(asked).toEqual([guarded]);
  });

  it("refuses a confirm step when the person denies or dismisses it", async () => {
    const { ask } = asking(() => Promise.resolve(false));

    expect(await decide(createUiSdkAllow("dialog", ask), guarded)).toBe(false);
  });

  it("refuses when asking fails", async () => {
    const failing = asking(() => Promise.reject(new Error("no dialog")));

    expect(await decide(createUiSdkAllow("dialog", failing.ask), guarded)).toBe(
      false
    );
  });

  it("refuses confirm steps outright under deny, and under any unknown mode", () => {
    const { ask, asked } = asking(() => Promise.resolve(true));

    expect(decide(createUiSdkAllow("deny", ask), guarded)).toBe(false);
    // A mode Blume doesn't know, as a hand-edited loader could pass.
    const stray: UiSdkConfirmMode = JSON.parse('"allow"');
    expect(decide(createUiSdkAllow(stray, ask), guarded)).toBe(false);
    expect(asked).toEqual([]);
  });

  it("treats an empty confirm sentence as a mark that needs the person", async () => {
    const { ask, asked } = asking(() => Promise.resolve(false));
    const blank = { ...guarded, confirm: "" };

    expect(await decide(createUiSdkAllow("dialog", ask), blank)).toBe(false);
    expect(asked).toEqual([blank]);
  });

  it("never says yes to a confirm step unless the person did", async () => {
    // The policy pin (shadscan's ui-sdk-allow-checks-confirm): whatever the
    // mode and whatever else the step holds, a step with `confirm` is
    // allowed only when `ask` resolved exactly true.
    const answers = [false, true] as const;
    const modes = ["dialog", "deny"] as const;

    const steps: UiSdkAgentStep[] = [
      guarded,
      { ...guarded, action: "setValue", args: ["Atlas"], component: "input" },
      { ...guarded, label: undefined },
      { ...guarded, confirm: "Charges $20; Deletes the project" },
    ];

    const cases = modes.flatMap((mode) =>
      answers.flatMap((said) => steps.map((step) => ({ mode, said, step })))
    );

    const outcomes = await Promise.all(
      cases.map(async ({ mode, said, step }) => {
        const { ask, asked } = asking(() => said);
        const allowed = await decide(createUiSdkAllow(mode, ask), step);

        return { allowed, asked: asked.length, mode, said };
      })
    );

    expect(outcomes.length).toBe(16);

    for (const { allowed, asked, mode, said } of outcomes) {
      expect(allowed).toBe(mode === "dialog" && said);
      expect(asked).toBe(mode === "dialog" ? 1 : 0);
    }
  });
});

// ---------------------------------------------------------------------------
// The dialog
// ---------------------------------------------------------------------------

interface FakeEvent {
  isTrusted?: boolean;
  preventDefault?: () => void;
}

type Listener = (event: FakeEvent) => void;

/** Listener lists a test fires by hand. */
const eventTarget = () => {
  const listeners = new Map<string, Listener[]>();

  return {
    addEventListener: (type: string, listener: Listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    fire: (type: string, event: FakeEvent = {}) => {
      for (const listener of listeners.get(type) ?? []) {
        listener(event);
      }
    },
    removeEventListener: (type: string, listener: Listener) => {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((entry) => entry !== listener)
      );
    },
  };
};

/** The page as the dialog reads it: what's focused, and where it appends. */
interface FakePage {
  activeElement: FakeElement | null;
  appended: FakeDialog[];
  body: { append: (node: FakeDialog) => void };
  querySelector: (selector: string) => FakeTemplate | null;
  template: FakeTemplate | null;
}

type FakeElement = ReturnType<typeof eventTarget> & {
  focus: () => void;
  textContent: string | null;
};

interface FakeDialog extends FakeElement {
  close: () => void;
  open: boolean;
  querySelector: (selector: string) => FakeElement | null;
  remove: () => void;
  removed: boolean;
  showModal: () => void;
}

/** A template whose content clones to `node`, a dialog or not. */
interface FakeTemplate {
  content: {
    firstElementChild: { cloneNode: () => FakeDialog | FakeElement | null };
  };
}

const fakePage = (): FakePage => {
  const page: FakePage = {
    activeElement: null,
    appended: [],
    body: { append: (node) => page.appended.push(node) },
    querySelector: (selector) =>
      selector === CONFIRM_TEMPLATE ? page.template : null,
    template: null,
  };

  return page;
};

const element = (page: FakePage, text: string | null = ""): FakeElement => {
  const node: FakeElement = {
    ...eventTarget(),
    focus: () => {
      page.activeElement = node;
    },
    textContent: text,
  };

  return node;
};

const dialogOf = (
  page: FakePage,
  parts: Record<string, FakeElement | null>
): FakeDialog => {
  const node: FakeDialog = {
    ...element(page),
    close: () => {
      if (node.open) {
        node.open = false;
        node.fire("close");
      }
    },
    open: false,
    querySelector: (selector) => parts[selector] ?? null,
    remove: () => {
      node.removed = true;
    },
    removed: false,
    showModal: () => {
      node.open = true;
    },
  };

  return node;
};

/** Serves `node` as the template's content, cloned as itself. */
const serve = (page: FakePage, node: FakeDialog | FakeElement | null): void => {
  page.template = { content: { firstElementChild: { cloneNode: () => node } } };
};

const asDocument = (page: FakePage): Document =>
  // SAFETY: askInDialog reads only `querySelector`, `activeElement` and
  // `body.append` off the page, and its parts' `textContent`, `focus` and
  // listeners, the dialog's `open`, `showModal`, `close` and `remove`, all
  // of which these fakes model.
  page as FakePage & Document;

interface Fixture {
  allow: FakeElement;
  control: FakeElement;
  deny: FakeElement;
  dialog: FakeDialog;
  page: FakePage;
  previous: FakeElement;
  sentence: FakeElement;
}

const fixture = (
  parts: { allow?: boolean; control?: boolean; sentence?: boolean } = {}
): Fixture => {
  const page = fakePage();
  const allow = element(page, "Allow");
  const deny = element(page, "Deny");
  const sentence = element(page);
  const control = element(page, "Control: {label}");

  const dialog = dialogOf(page, {
    "[data-blume-agent-allow]": parts.allow === false ? null : allow,
    "[data-blume-agent-control]": parts.control === false ? null : control,
    "[data-blume-agent-deny]": deny,
    "[data-blume-agent-sentence]": parts.sentence === false ? null : sentence,
  });

  serve(page, dialog);
  const previous = element(page, "Open tools");
  previous.focus();

  return { allow, control, deny, dialog, page, previous, sentence };
};

/** Whether a promise has settled yet, without waiting for it. */
const settled = async (promise: Promise<boolean>): Promise<boolean> => {
  const pending = "pending";

  return (await Promise.race([promise, Promise.resolve(pending)])) !== pending;
};

describe("askInDialog", () => {
  it("shows the mark's sentence and control, focuses Deny, and allows on a real click", async () => {
    const { allow, control, deny, dialog, page, previous, sentence } =
      fixture();

    const answer = askInDialog(asDocument(page))(guarded, live());

    expect(page.appended).toEqual([dialog]);
    expect(dialog.open).toBe(true);
    expect(page.activeElement).toBe(deny);
    expect(sentence.textContent).toBe("Deletes the project");
    expect(control.textContent).toBe("Control: Delete project");

    allow.fire("click", { isTrusted: true });

    expect(await answer).toBe(true);
    expect(dialog.open).toBe(false);
    expect(dialog.removed).toBe(true);
    expect(page.activeElement).toBe(previous);
  });

  it("ignores a script's click on Allow", async () => {
    const { allow, deny, page } = fixture();
    const answer = askInDialog(asDocument(page))(guarded, live());

    allow.fire("click", { isTrusted: false });
    expect(await settled(answer)).toBe(false);

    deny.fire("click");
    expect(await answer).toBe(false);
  });

  it("refuses on Deny, and only answers once", async () => {
    const { allow, deny, dialog, page, previous } = fixture();
    const answer = askInDialog(asDocument(page))(guarded, live());

    deny.fire("click");
    allow.fire("click", { isTrusted: true });

    expect(await answer).toBe(false);
    expect(dialog.removed).toBe(true);
    expect(page.activeElement).toBe(previous);
  });

  it("refuses on Escape, closing the dialog itself", async () => {
    const { dialog, page } = fixture();
    const answer = askInDialog(asDocument(page))(guarded, live());
    let prevented = false;

    dialog.fire("cancel", {
      preventDefault: () => {
        prevented = true;
      },
    });

    expect(await answer).toBe(false);
    expect(prevented).toBe(true);
    expect(dialog.open).toBe(false);
  });

  it("refuses when the dialog closes some other way", async () => {
    const { dialog, page } = fixture();
    const answer = askInDialog(asDocument(page))(guarded, live());

    dialog.close();

    expect(await answer).toBe(false);
    expect(dialog.removed).toBe(true);
  });

  it("refuses when the signal aborts while it's open", async () => {
    const { dialog, page } = fixture();
    const controller = new AbortController();
    const answer = askInDialog(asDocument(page))(guarded, controller.signal);

    controller.abort();

    expect(await answer).toBe(false);
    expect(dialog.open).toBe(false);
  });

  it("refuses without showing anything when the signal already aborted", async () => {
    const { page } = fixture();

    expect(
      await askInDialog(asDocument(page))(guarded, AbortSignal.abort())
    ).toBe(false);
    expect(page.appended).toEqual([]);
  });

  it("refuses without a template, or a template that isn't a dialog", async () => {
    const page = fakePage();

    expect(await askInDialog(asDocument(page))(guarded, live())).toBe(false);

    serve(page, element(page, "not a dialog"));
    expect(await askInDialog(asDocument(page))(guarded, live())).toBe(false);

    serve(page, null);
    expect(await askInDialog(asDocument(page))(guarded, live())).toBe(false);
    expect(page.appended).toEqual([]);
  });

  it("refuses when the dialog has no Allow button", async () => {
    const { page } = fixture({ allow: false });

    expect(await askInDialog(asDocument(page))(guarded, live())).toBe(false);
    expect(page.appended).toEqual([]);
  });

  it("asks without the sentence and control parts, and with nothing focused before", async () => {
    const { allow, page } = fixture({ control: false, sentence: false });
    page.activeElement = null;

    const answer = askInDialog(asDocument(page))(guarded, live());
    allow.fire("click", { isTrusted: true });

    expect(await answer).toBe(true);
  });

  it("names the control by its ref without a label, taking the text literally", async () => {
    const { control, deny, page, sentence } = fixture();

    const answer = askInDialog(asDocument(page))(
      { ...guarded, confirm: undefined, label: undefined, ref: "$& c9" },
      live()
    );

    expect(control.textContent).toBe("Control: $& c9");
    expect(sentence.textContent).toBe("");
    deny.fire("click");
    expect(await answer).toBe(false);
  });

  it("keeps an empty control text empty", async () => {
    const { control, deny, page } = fixture();
    control.textContent = null;

    const answer = askInDialog(asDocument(page))(guarded, live());

    expect(control).toMatchObject({ textContent: "" });
    deny.fire("click");
    expect(await answer).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

const agentTools: UiSdkAgentTool[] = [
  { description: "Runs steps.", inputSchema: { type: "object" }, name: "act" },
  { description: "Finds.", inputSchema: { type: "object" }, name: "query" },
  { description: "Lists.", inputSchema: { type: "object" }, name: "snapshot" },
  { description: "Not Blume's.", inputSchema: {}, name: "subscribe" },
];

type ToolInput = Record<string, WebMcpJsonValue>;

interface AgentCalls {
  act: [ToolInput, { signal?: AbortSignal } | undefined][];
  query: ToolInput[];
}

/** A bridge, and the calls it was given. */
interface FakeAgent {
  agent: UiSdkAgent;
  calls: AgentCalls;
}

const fakeAgent = (overrides: Partial<UiSdkAgent> = {}): FakeAgent => {
  const calls: AgentCalls = { act: [], query: [] };

  return {
    agent: {
      act: (input, options) => {
        calls.act.push([input, options]);

        return Promise.resolve({ ok: true, steps: [] });
      },
      query: (input) => {
        calls.query.push(input);

        return Promise.resolve([{ component: "tabs", ref: "c1" }]);
      },
      snapshot: () => [{ actions: ["press"], component: "button", ref: "c1" }],
      ...overrides,
    },
    calls,
  };
};

const named = (tools: ModelContextTool[], name: string): ModelContextTool => {
  const found = tools.find((tool) => tool.name === name);

  if (!found) {
    throw new Error(`no tool ${name}`);
  }

  return found;
};

const parse = (result: WebMcpResult): WebMcpJsonValue =>
  JSON.parse(result.content[0]?.text ?? "");

describe("buildUiSdkTools", () => {
  it("wraps snapshot, act and query with UI SDK's own definitions and hints", () => {
    const tools = buildUiSdkTools(fakeAgent().agent, agentTools);

    expect(tools.map((tool) => tool.name)).toEqual([
      "act",
      "query",
      "snapshot",
    ]);
    expect(named(tools, "act").description).toBe("Runs steps.");
    expect(named(tools, "act").inputSchema).toEqual({ type: "object" });
    expect(named(tools, "snapshot").annotations).toEqual({
      consequentialHint: false,
      openWorldHint: false,
      readOnlyHint: true,
      untrustedContentHint: true,
    });
    expect(named(tools, "act").annotations).toEqual({
      consequentialHint: true,
      openWorldHint: false,
      readOnlyHint: false,
      untrustedContentHint: true,
    });
    expect(named(tools, "query").annotations.readOnlyHint).toBe(false);
  });

  it("answers snapshot as JSON text", async () => {
    const tools = buildUiSdkTools(fakeAgent().agent, agentTools);
    const result = await named(tools, "snapshot").execute({});

    expect(result.isError).toBeUndefined();
    expect(parse(result)).toEqual([
      { actions: ["press"], component: "button", ref: "c1" },
    ]);
  });

  it("passes act its steps and the call's signal, and flags a failed act", async () => {
    const { agent, calls } = fakeAgent();
    const tools = buildUiSdkTools(agent, agentTools);
    const input = { steps: [{ action: "press", ref: "Save" }] };
    const { signal } = new AbortController();

    const ok = await named(tools, "act").execute(input, { signal });
    expect(ok.isError).toBeUndefined();
    await named(tools, "act").execute(input);
    expect(calls.act).toEqual([
      [input, { signal }],
      [input, undefined],
    ]);

    const refused = buildUiSdkTools(
      fakeAgent({
        act: () =>
          Promise.resolve({
            error: { message: 'The person said no to "Deletes".', step: 0 },
            ok: false,
          }),
      }).agent,
      agentTools
    );

    const result = await named(refused, "act").execute(input);
    expect(result.isError).toBe(true);
    expect(parse(result)).toEqual({
      error: { message: 'The person said no to "Deletes".', step: 0 },
      ok: false,
    });
  });

  it("passes query its input, and flags a query error", async () => {
    const { agent, calls } = fakeAgent();
    const tools = buildUiSdkTools(agent, agentTools);

    const found = await named(tools, "query").execute({ text: "Password" });
    expect(found.isError).toBeUndefined();
    expect(calls.query).toEqual([{ text: "Password" }]);

    const missing = buildUiSdkTools(
      fakeAgent({
        query: () => Promise.resolve({ error: 'Nothing is named "Region".' }),
      }).agent,
      agentTools
    );

    const result = await named(missing, "query").execute({ within: "Region" });
    expect(result.isError).toBe(true);
  });

  it("answers a call that throws in the shape a failed call has", async () => {
    const throwing = buildUiSdkTools(
      fakeAgent({
        act: () => Promise.reject(new Error("bridge broke")),
        query: () => Promise.reject(new Error("query broke")),
      }).agent,
      agentTools
    );

    const act = await named(throwing, "act").execute({ steps: [] });
    expect(act.isError).toBe(true);
    expect(parse(act)).toEqual({
      error: { message: "bridge broke", step: 0 },
      ok: false,
    });

    const query = await named(throwing, "query").execute({});
    expect(query.isError).toBe(true);
    expect(parse(query)).toEqual({ error: "query broke" });
  });
});

// ---------------------------------------------------------------------------
// The page lifecycle
// ---------------------------------------------------------------------------

/** Page events a test fires by hand. */
const pageEvents = () => {
  const listeners = new Map<string, (() => void)[]>();

  return {
    addEventListener: (type: string, listener: () => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    fire: (type: string) => {
      for (const listener of listeners.get(type) ?? []) {
        listener();
      }
    },
  };
};

type FakeEvents = ReturnType<typeof pageEvents>;

/** A page that has the agent marker while `marker` is set. */
type FakeAgentPage = FakeEvents & {
  marker: boolean;
  querySelector: (selector: string) => Element | null;
};

// SAFETY: the bridge only checks whether the marker is there.
const MARKER = {} as Element;

const agentPage = (marker: boolean): FakeAgentPage => {
  const page: FakeAgentPage = {
    ...pageEvents(),
    marker,
    querySelector: (selector) =>
      selector === AGENT_MARKER && page.marker ? MARKER : null,
  };

  return page;
};

interface Harness {
  allow: () => UiSdkAllow;
  doc: FakeAgentPage;
  /** Hands the bridge Blume's registration, as Blume's WebMCP script would. */
  register: (registration: WebMcpRegistration) => void;
  registered: string[];
  session: ReturnType<typeof startUiSdkAgent>;
  signals: AbortSignal[];
  win: FakeEvents;
}

const harness = (
  overrides: Partial<UiSdkAgentOptions> = {},
  { marker = true }: { marker?: boolean } = {}
): Harness => {
  const doc = agentPage(marker);
  const win = pageEvents();
  let allow: UiSdkAllow | null = null;
  let listener: ((registration: WebMcpRegistration) => void) | null = null;

  const module: UiSdkAgentModule = {
    agentTools,
    createAgent: (options) => {
      ({ allow } = options);

      return fakeAgent().agent;
    },
  };

  const session = startUiSdkAgent(module, {
    ask: () => Promise.resolve(true),
    confirm: "dialog",
    document: doc,
    whenRegistered: (heard) => {
      listener = heard;
    },
    window: win,
    ...overrides,
  });

  const registered: string[] = [];
  const signals: AbortSignal[] = [];

  return {
    allow: () => {
      if (!allow) {
        throw new Error("createAgent wasn't called");
      }

      return allow;
    },
    doc,
    register: (registration) => listener?.(registration),
    registered,
    session,
    signals,
    win,
  };
};

/** A registerTool context that records what's on it, in `harness` arrays. */
const recording = (
  registered: string[],
  signals: AbortSignal[]
): WebMcpRegistration => {
  const context: ModelContext = {
    registerTool: (tool, options) => {
      registered.push(tool.name);

      if (options) {
        signals.push(options.signal);
        options.signal.addEventListener("abort", () => {
          registered.splice(registered.indexOf(tool.name), 1);
        });
      }
    },
  };

  return { context, method: "registerTool", source: "document", tools: [] };
};

describe("startUiSdkAgent", () => {
  it("registers the tools once Blume's WebMCP is registered and the page has components", () => {
    const { register, registered, session, signals } = harness();

    // Before Blume registers, there's nothing to join.
    session.sync();
    expect(registered).toEqual([]);

    register(recording(registered, signals));
    expect(registered).toEqual(["act", "query", "snapshot"]);

    // Syncing again doesn't register twice.
    session.sync();
    expect(registered).toEqual(["act", "query", "snapshot"]);
  });

  it("doesn't register on a page without components", () => {
    const { register, registered, signals } = harness({}, { marker: false });

    register(recording(registered, signals));
    expect(registered).toEqual([]);
  });

  it("leaves before a page swap and comes back on the next page with components", () => {
    const { doc, register, registered, signals } = harness();
    register(recording(registered, signals));

    doc.fire("astro:before-swap");
    expect(registered).toEqual([]);
    expect(signals.every((signal) => signal.aborted)).toBe(true);

    // The next page has no components: the tools stay off.
    doc.marker = false;
    doc.fire("astro:page-load");
    expect(registered).toEqual([]);

    // A later page has them again.
    doc.fire("astro:before-swap");
    doc.marker = true;
    doc.fire("astro:page-load");
    expect(registered).toEqual(["act", "query", "snapshot"]);
  });

  it("leaves on pagehide and comes back on pageshow", () => {
    const { register, registered, signals, win } = harness();
    register(recording(registered, signals));

    win.fire("pagehide");
    expect(registered).toEqual([]);

    win.fire("pageshow");
    expect(registered).toEqual(["act", "query", "snapshot"]);
  });

  it("joins a provideContext registration and restores Blume's tools on leaving", () => {
    const provided: (readonly ModelContextTool[])[] = [];
    const { register, session } = harness();

    register({
      context: { provideContext: ({ tools }) => provided.push(tools) },
      method: "provideContext",
      source: "navigator",
      tools: [],
    });

    expect(provided.map((tools) => tools.map((tool) => tool.name))).toEqual([
      ["act", "query", "snapshot"],
    ]);

    session.leave();
    expect(provided.at(-1)).toEqual([]);
  });

  it("gives the bridge Blume's allow, asking the person about confirm steps", async () => {
    const asked: UiSdkAgentStep[] = [];

    const { allow } = harness({
      ask: (step) => {
        asked.push(step);

        return Promise.resolve(true);
      },
    });

    expect(allow()(press, { signal: live() })).toBe(true);
    expect(await allow()(guarded, { signal: live() })).toBe(true);
    expect(asked).toEqual([guarded]);
  });

  it("refuses confirm steps without asking under deny", () => {
    const asked: UiSdkAgentStep[] = [];

    const { allow } = harness({
      ask: (step) => {
        asked.push(step);

        return Promise.resolve(true);
      },
      confirm: "deny",
    });

    expect(allow()(guarded, { signal: live() })).toBe(false);
    expect(asked).toEqual([]);
  });

  it("aborts a confirm still open when the reader leaves the page", async () => {
    let seen: AbortSignal | null = null;

    const { allow, doc } = harness({
      ask: (_step, signal) => {
        seen = signal;
        const { promise, resolve } = Promise.withResolvers<boolean>();
        signal.addEventListener("abort", () => resolve(false));

        return promise;
      },
    });

    const answer = allow()(guarded, { signal: live() });
    doc.fire("astro:before-swap");

    expect(await answer).toBe(false);
    expect(seen).not.toBeNull();
  });

  it("aborts the confirm when the bridge's own signal aborts", async () => {
    const { allow } = harness({
      ask: (_step, signal) => {
        const { promise, resolve } = Promise.withResolvers<boolean>();
        signal.addEventListener("abort", () => resolve(false));

        return promise;
      },
    });

    const controller = new AbortController();
    const answer = allow()(guarded, { signal: controller.signal });
    controller.abort();

    expect(await answer).toBe(false);
  });
});
