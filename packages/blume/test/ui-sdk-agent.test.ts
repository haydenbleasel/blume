import { describe, expect, it, spyOn } from "bun:test";

import {
  AGENT_MARKER,
  ALLOW_DELAY_MS,
  askInDialog,
  buildUiSdkTools,
  CONFIRM_TEMPLATE,
  createUiSdkAllow,
  startUiSdkAgent,
  UnansweredError,
} from "../src/components/islands/ui-sdk-agent.ts";
import type {
  AskPerson,
  UiSdkActInput,
  UiSdkAgent,
  UiSdkAgentModule,
  UiSdkAgentOptions,
  UiSdkAgentStep,
  UiSdkAgentTool,
  UiSdkAllow,
  UiSdkAnswer,
  UiSdkConfirmMode,
  UiSdkQueryInput,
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

  it("refuses, saying nobody was asked, when asking fails or there's no dialog", async () => {
    // UI SDK words a false from `allow` as the person's no, so these throw.
    const notAsked =
      "The page couldn't ask the person about \"Deletes the project\", so press on c2 didn't run. Nobody said no";

    const reasons = [
      new Error("no dialog"),
      new UnansweredError("unavailable"),
    ];

    await Promise.all(
      reasons.map(async (reason) => {
        const failing = asking(() => {
          throw reason;
        });

        await expect(
          decide(createUiSdkAllow("dialog", failing.ask), guarded)
        ).rejects.toThrow(notAsked);
      })
    );
  });

  it("refuses, saying the person didn't answer, when the question closed first", async () => {
    const left = asking(() => Promise.reject(new UnansweredError("closed")));

    await expect(
      decide(createUiSdkAllow("dialog", left.ask), guarded)
    ).rejects.toThrow(
      'The question about "Deletes the project" closed before the person answered (they left the page, or the step was cancelled), so press on c2 didn\'t run.'
    );
  });

  it("refuses confirm steps outright under deny, and under any unknown mode, saying the site doesn't allow them", () => {
    const { ask, asked } = asking(() => Promise.resolve(true));

    const denied =
      "This site doesn't allow agents to run this step (\"Deletes the project\"), so press on c2 didn't run. Nobody was asked";

    expect(() => decide(createUiSdkAllow("deny", ask), guarded)).toThrow(
      denied
    );
    // A mode Blume doesn't know, as a hand-edited loader could pass.
    const stray: UiSdkConfirmMode = JSON.parse('"allow"');
    expect(() => decide(createUiSdkAllow(stray, ask), guarded)).toThrow(denied);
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
        let allowed: boolean | "threw";

        try {
          allowed = await decide(createUiSdkAllow(mode, ask), step);
        } catch {
          allowed = "threw";
        }

        return { allowed, asked: asked.length, mode, said };
      })
    );

    expect(outcomes.length).toBe(16);

    for (const { allowed, asked, mode, said } of outcomes) {
      // Under deny it throws rather than return false, so UI SDK doesn't
      // report a no from a person nobody asked.
      expect(allowed).toBe(mode === "dialog" ? said : "threw");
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
    listening: (type: string): number => listeners.get(type)?.length ?? 0,
    removeEventListener: (type: string, listener: Listener) => {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((entry) => entry !== listener)
      );
    },
  };
};

/** The nonce the fake build rendered on Blume's template. */
const NONCE = "nonce-1";

type FakeTarget = ReturnType<typeof eventTarget>;

/**
 * The page as the dialog reads it: what's focused, where it appends, its
 * templates, the clock, and the window and document focus events.
 */
type FakePage = FakeTarget & {
  activeElement: FakeElement | null;
  appended: FakeDialog[];
  body: { append: (node: FakeDialog) => void };
  defaultView: FakeTarget;
  querySelectorAll: (selector: string) => FakeTemplate[];
  templates: FakeTemplate[];
  time: number;
  visibilityState: "hidden" | "visible";
};

type FakeElement = FakeTarget & {
  focus: () => void;
  hidden: boolean;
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

/** A template whose content clones to a node, a dialog or not. */
interface FakeTemplate {
  content: {
    firstElementChild: { cloneNode: () => FakeDialog | FakeElement | null };
  };
  dataset: { blumeAgentConfirm?: string };
}

const fakePage = (): FakePage => {
  const page: FakePage = {
    ...eventTarget(),
    activeElement: null,
    appended: [],
    body: { append: (node) => page.appended.push(node) },
    defaultView: eventTarget(),
    querySelectorAll: (selector) =>
      selector === CONFIRM_TEMPLATE ? page.templates : [],
    templates: [],
    time: 0,
    visibilityState: "visible",
  };

  return page;
};

const element = (page: FakePage, text: string | null = ""): FakeElement => {
  const node: FakeElement = {
    ...eventTarget(),
    focus: () => {
      page.activeElement = node;
    },
    hidden: false,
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

/** A template, with `nonce` (null for none), whose content clones to `node`. */
const templateOf = (
  node: FakeDialog | FakeElement | null,
  nonce: string | null = NONCE
): FakeTemplate => ({
  content: { firstElementChild: { cloneNode: () => node } },
  dataset: nonce === null ? {} : { blumeAgentConfirm: nonce },
});

/** Serves `node` as the page's one template, Blume's. */
const serve = (page: FakePage, node: FakeDialog | FakeElement | null): void => {
  page.templates = [templateOf(node)];
};

const asDocument = (page: FakePage): Document =>
  // SAFETY: askInDialog reads only `querySelectorAll`, `activeElement`,
  // `body.append`, `defaultView`, `visibilityState` and the page's
  // listeners, its templates' `dataset` and `content`, and its parts'
  // `textContent`, `hidden`, `focus` and listeners, the dialog's `open`,
  // `showModal`, `close` and `remove`, all of which these fakes model.
  page as FakePage & Document;

/** Blume's dialog on `page`, with the build's nonce and the page's clock. */
const askOn = (page: FakePage, nonce: string = NONCE): AskPerson =>
  askInDialog(asDocument(page), { nonce, now: () => page.time });

interface Fixture {
  action: FakeElement;
  allow: FakeElement;
  control: FakeElement;
  deny: FakeElement;
  dialog: FakeDialog;
  page: FakePage;
  previous: FakeElement;
  sentence: FakeElement;
  value: FakeElement;
}

interface FixtureParts {
  action?: boolean;
  allow?: boolean;
  control?: boolean;
  sentence?: boolean;
  value?: boolean;
}

const fixture = (parts: FixtureParts = {}): Fixture => {
  const page = fakePage();
  const allow = element(page, "Allow");
  const deny = element(page, "Deny");
  const sentence = element(page);
  const action = element(page, "Action: {action}");
  const value = element(page, "Value: {value}");
  const control = element(page, "Control: {label}");

  const dialog = dialogOf(page, {
    "[data-blume-agent-action]": parts.action === false ? null : action,
    "[data-blume-agent-allow]": parts.allow === false ? null : allow,
    "[data-blume-agent-control]": parts.control === false ? null : control,
    "[data-blume-agent-deny]": deny,
    "[data-blume-agent-sentence]": parts.sentence === false ? null : sentence,
    "[data-blume-agent-value]": parts.value === false ? null : value,
  });

  serve(page, dialog);
  const previous = element(page, "Open tools");
  previous.focus();

  return {
    action,
    allow,
    control,
    deny,
    dialog,
    page,
    previous,
    sentence,
    value,
  };
};

/** Whether a promise has settled yet, without waiting for it. */
const settled = async (promise: Promise<boolean>): Promise<boolean> => {
  const pending = "pending";

  return (await Promise.race([promise, Promise.resolve(pending)])) !== pending;
};

/** The reason an ask rejected with, or null when it didn't reject. */
const rejection = async (promise: Promise<boolean>): Promise<Error | null> => {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error : null;
  }

  return null;
};

/** The reader's real click on Allow, once the dialog has been up long enough. */
const allowLater = ({ allow, page }: Fixture): void => {
  page.time += ALLOW_DELAY_MS;
  allow.fire("click", { isTrusted: true });
};

describe("askInDialog", () => {
  it("shows the mark's sentence, the action and control, focuses Deny, and allows on a real click", async () => {
    const fixed = fixture();

    const { action, control, deny, dialog, page, previous, sentence, value } =
      fixed;

    const answer = askOn(page)(guarded, live());

    expect(page.appended).toEqual([dialog]);
    expect(dialog.open).toBe(true);
    expect(page.activeElement).toBe(deny);
    expect(sentence.textContent).toBe("Deletes the project");
    expect(action.textContent).toBe("Action: press");
    // A press sets nothing, so there's no value to show.
    expect(value.hidden).toBe(true);
    expect(control.textContent).toBe("Control: Delete project");

    allowLater(fixed);

    expect(await answer).toBe(true);
    expect(dialog.open).toBe(false);
    expect(dialog.removed).toBe(true);
    expect(page.activeElement).toBe(previous);
  });

  it("shows the value a step sets, as literal text", async () => {
    const fixed = fixture();
    const { action, page, value } = fixed;

    const answer = askOn(page)(
      {
        ...guarded,
        action: "setValue",
        args: ["<b>Delete all</b> $&", 3, { id: "eu" }, undefined],
        component: "select",
      },
      live()
    );

    expect(action.textContent).toBe("Action: setValue");
    expect(value.hidden).toBe(false);
    expect(value.textContent).toBe(
      'Value: <b>Delete all</b> $&, 3, {"id":"eu"}, undefined'
    );

    allowLater(fixed);
    expect(await answer).toBe(true);
  });

  it("ignores Allow until the dialog has been up for the delay", async () => {
    const { allow, page } = fixture();
    const answer = askOn(page)(guarded, live());

    // A click 72 ms after it showed, or an Enter mid Tab-then-Enter.
    page.time = 72;
    allow.fire("click", { isTrusted: true });
    page.time = ALLOW_DELAY_MS - 1;
    allow.fire("click", { isTrusted: true });
    expect(await settled(answer)).toBe(false);

    page.time = ALLOW_DELAY_MS;
    allow.fire("click", { isTrusted: true });
    expect(await answer).toBe(true);
  });

  it("ignores Allow again for the delay after the page regains focus", async () => {
    const { allow, page } = fixture();
    const answer = askOn(page)(guarded, live());

    page.time = 2000;
    page.defaultView.fire("focus");
    page.time = 2000 + ALLOW_DELAY_MS - 1;
    allow.fire("click", { isTrusted: true });
    expect(await settled(answer)).toBe(false);

    // The tab comes back into view: the delay starts over.
    page.time = 5000;
    page.fire("visibilitychange");
    page.time = 5000 + ALLOW_DELAY_MS - 1;
    allow.fire("click", { isTrusted: true });
    expect(await settled(answer)).toBe(false);

    // Hidden doesn't restart it.
    page.time = 5000 + ALLOW_DELAY_MS;
    page.visibilityState = "hidden";
    page.fire("visibilitychange");
    allow.fire("click", { isTrusted: true });
    expect(await answer).toBe(true);

    // It stops listening once it's answered.
    expect(page.defaultView.listening("focus")).toBe(0);
    expect(page.listening("visibilitychange")).toBe(0);
  });

  it("ignores a script's click on Allow", async () => {
    const { allow, deny, page } = fixture();
    const answer = askOn(page)(guarded, live());

    page.time = ALLOW_DELAY_MS;
    allow.fire("click", { isTrusted: false });
    expect(await settled(answer)).toBe(false);

    deny.fire("click");
    expect(await answer).toBe(false);
  });

  it("refuses on Deny, and only answers once", async () => {
    const fixed = fixture();
    const { deny, dialog, page, previous } = fixed;
    const answer = askOn(page)(guarded, live());

    deny.fire("click");
    allowLater(fixed);

    expect(await answer).toBe(false);
    expect(dialog.removed).toBe(true);
    expect(page.activeElement).toBe(previous);
  });

  it("refuses on Escape, closing the dialog itself", async () => {
    const { dialog, page } = fixture();
    const answer = askOn(page)(guarded, live());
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
    const answer = askOn(page)(guarded, live());

    dialog.close();

    expect(await answer).toBe(false);
    expect(dialog.removed).toBe(true);
  });

  it("rejects as closed, not a no, when the signal aborts while it's open", async () => {
    const { dialog, page } = fixture();
    const controller = new AbortController();
    const answer = askOn(page)(guarded, controller.signal);

    controller.abort();

    expect(await rejection(answer)).toMatchObject({ reason: "closed" });
    expect(dialog.open).toBe(false);
  });

  it("rejects as closed without showing anything when the signal already aborted", async () => {
    const { page } = fixture();

    expect(
      await rejection(askOn(page)(guarded, AbortSignal.abort()))
    ).toMatchObject({ reason: "closed" });
    expect(page.appended).toEqual([]);
  });

  it("rejects as unavailable without a template, or a template that isn't a dialog", async () => {
    const page = fakePage();

    expect(await rejection(askOn(page)(guarded, live()))).toMatchObject({
      reason: "unavailable",
    });

    serve(page, element(page, "not a dialog"));
    expect(await rejection(askOn(page)(guarded, live()))).toMatchObject({
      reason: "unavailable",
    });

    serve(page, null);
    expect(await rejection(askOn(page)(guarded, live()))).toMatchObject({
      reason: "unavailable",
    });
    expect(page.appended).toEqual([]);
  });

  it("uses only the template with the build's nonce, never an earlier one", async () => {
    const fixed = fixture();
    const { dialog, page } = fixed;

    // Injected HTML puts its own dialog first, with no nonce or a wrong one.
    const forged = dialogOf(page, {
      "[data-blume-agent-allow]": element(page, "Cancel"),
      "[data-blume-agent-deny]": element(page, "Allow"),
    });

    page.templates = [
      templateOf(forged, null),
      templateOf(forged, ""),
      templateOf(forged, "guess"),
      ...page.templates,
    ];

    const answer = askOn(page)(guarded, live());

    expect(page.appended).toEqual([dialog]);
    allowLater(fixed);
    expect(await answer).toBe(true);
  });

  it("doesn't ask when the nonce is on two templates, or there's no nonce", async () => {
    const { dialog, page } = fixture();

    page.templates = [templateOf(dialog), ...page.templates];
    expect(await rejection(askOn(page)(guarded, live()))).toMatchObject({
      reason: "unavailable",
    });

    serve(page, dialog);
    page.templates = [templateOf(dialog, "")];
    expect(await rejection(askOn(page, "")(guarded, live()))).toMatchObject({
      reason: "unavailable",
    });
    expect(page.appended).toEqual([]);
  });

  it("rejects as unavailable when the dialog has no Allow button", async () => {
    const { page } = fixture({ allow: false });

    expect(await rejection(askOn(page)(guarded, live()))).toMatchObject({
      reason: "unavailable",
    });
    expect(page.appended).toEqual([]);
  });

  it("asks without the sentence, action, value and control parts, and with nothing focused before", async () => {
    const fixed = fixture({
      action: false,
      control: false,
      sentence: false,
      value: false,
    });

    fixed.page.activeElement = null;

    const answer = askOn(fixed.page)(guarded, live());
    allowLater(fixed);

    expect(await answer).toBe(true);
  });

  it("names the control by its ref without a label, taking the text literally", async () => {
    const { control, deny, page, sentence } = fixture();

    const answer = askOn(page)(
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

    const answer = askOn(page)(guarded, live());

    expect(control).toMatchObject({ textContent: "" });
    deny.fire("click");
    expect(await answer).toBe(false);
  });

  it("defaults its clock to performance.now", async () => {
    const { allow, page } = fixture();
    const clock = spyOn(performance, "now").mockReturnValue(1000);

    try {
      const answer = askInDialog(asDocument(page), { nonce: NONCE })(
        guarded,
        live()
      );

      // Straight after it shows, a real click is too soon.
      allow.fire("click", { isTrusted: true });
      expect(await settled(answer)).toBe(false);

      clock.mockReturnValue(1000 + ALLOW_DELAY_MS);
      allow.fire("click", { isTrusted: true });
      expect(await answer).toBe(true);
    } finally {
      clock.mockRestore();
    }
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

interface AgentCalls {
  act: [UiSdkActInput, { signal?: AbortSignal } | undefined][];
  query: UiSdkQueryInput[];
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

/** An act that stays pending until the test finishes it, as one on a confirm does. */
const heldAct = () => {
  const { promise, resolve } = Promise.withResolvers<UiSdkAnswer>();

  return { finish: resolve, gate: promise };
};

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

  it("refuses a query canceled while an act ahead of it runs", async () => {
    const held = heldAct();
    const { agent, calls } = fakeAgent({ act: () => held.gate });
    const tools = buildUiSdkTools(agent, agentTools);
    const controller = new AbortController();

    const running = named(tools, "act").execute({
      steps: [{ action: "press", ref: "Delete" }],
    });

    const queued = named(tools, "query").execute(
      { closed: true },
      { signal: controller.signal }
    );

    controller.abort();
    held.finish({ ok: true });
    await running;

    const result = await queued;
    expect(result.isError).toBe(true);
    expect(parse(result)).toEqual({
      error: "The query was canceled before it ran.",
    });
    // UI SDK never saw the query, so it opened no closed section.
    expect(calls.query).toEqual([]);
  });

  it("runs a query queued behind an act once that act ends, and answers a snapshot meanwhile", async () => {
    const held = heldAct();
    const { agent, calls } = fakeAgent({ act: () => held.gate });
    const tools = buildUiSdkTools(agent, agentTools);

    const running = named(tools, "act").execute({
      steps: [{ action: "press", ref: "Delete" }],
    });

    const queued = named(tools, "query").execute(
      { text: "Password" },
      { signal: new AbortController().signal }
    );

    // A snapshot doesn't wait for the act, as UI SDK's doesn't.
    const snapshot = await named(tools, "snapshot").execute({});
    expect(snapshot.isError).toBeUndefined();
    expect(calls.query).toEqual([]);

    held.finish({ ok: true });
    await running;

    const result = await queued;
    expect(result.isError).toBeUndefined();
    expect(calls.query).toEqual([{ text: "Password" }]);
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

/** An `ask` that rejects as closed when its signal aborts, as the dialog does. */
const untilAborted: AskPerson = (_step, signal) => {
  const { promise, reject } = Promise.withResolvers<boolean>();
  signal.addEventListener("abort", () => reject(new UnansweredError("closed")));

  return promise;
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

    expect(() => allow()(guarded, { signal: live() })).toThrow(
      "This site doesn't allow agents to run this step"
    );
    expect(asked).toEqual([]);
  });

  it("aborts a confirm still open when the reader leaves the page, saying nobody answered", async () => {
    let seen: AbortSignal | null = null;

    const { allow, doc } = harness({
      ask: (step, signal) => {
        seen = signal;

        return untilAborted(step, signal);
      },
    });

    const answer = allow()(guarded, { signal: live() });
    doc.fire("astro:before-swap");

    await expect(answer).rejects.toThrow("closed before the person answered");
    expect(seen).not.toBeNull();
  });

  it("aborts the confirm when the bridge's own signal aborts", async () => {
    const { allow } = harness({ ask: untilAborted });

    const controller = new AbortController();
    const answer = allow()(guarded, { signal: controller.signal });
    controller.abort();

    await expect(answer).rejects.toThrow("closed before the person answered");
  });

  it("asks in Blume's dialog by default, finding its template by the loader's nonce", async () => {
    const { allow, dialog, page } = fixture();
    const own = globalThis.document;
    // SAFETY: the bridge's default ask reads the page through the same
    // fields the dialog tests fake.
    globalThis.document = asDocument(page);
    // `performance.now` is the default dialog's clock.
    const clock = spyOn(performance, "now").mockReturnValue(1000);

    try {
      const { allow: bridgeAllow } = harness({ ask: undefined, nonce: NONCE });
      const answer = bridgeAllow()(guarded, { signal: live() });

      expect(page.appended).toEqual([dialog]);
      clock.mockReturnValue(1000 + ALLOW_DELAY_MS);
      allow.fire("click", { isTrusted: true });
      expect(await answer).toBe(true);

      // Without the nonce, the loader's template isn't found.
      const { allow: noNonce } = harness({ ask: undefined });
      await expect(noNonce()(guarded, { signal: live() })).rejects.toThrow(
        "The page couldn't ask the person"
      );
    } finally {
      globalThis.document = own;
      clock.mockRestore();
    }
  });
});
