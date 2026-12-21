import { joinWebMcpTools, onWebMcpRegistration } from "./webmcp.ts";
import type {
  ModelContextTool,
  WebMcpJsonValue,
  WebMcpRegistration,
  WebMcpResult,
} from "./webmcp.ts";

/**
 * The agent bridge for UI SDK components: an agentic browser reads and drives
 * the `ui-*` components on a page through UI SDK's `snapshot`, `act` and
 * `query` tools, registered next to Blume's own WebMCP tools. A person stays
 * in charge of what matters: every step on a control an author marked with
 * `data-agent-confirm` waits for the reader to answer a Blume dialog, or, with
 * `agents.uiSdk.confirm: "deny"`, is refused outright.
 *
 * Blume loads this only on pages that use a UI SDK tag, through the generated
 * `blume-agent.astro` loader, which passes in `@ui-sdk/web/agent` so the
 * bridge shares the page's one copy of UI SDK. Nothing here imports UI SDK.
 */

/**
 * A step UI SDK's bridge asks `allow` about, resolved to its component
 * (`AgentAction` in `@ui-sdk/core/agent`). `confirm` holds the sentence of
 * every `data-agent-confirm` mark the step touches.
 */
export interface UiSdkAgentStep {
  action: string;
  args: readonly unknown[];
  component: string;
  confirm?: string;
  label?: string;
  ref: string;
}

/** UI SDK's `allow`: whether a step may run. */
export type UiSdkAllow = (
  step: UiSdkAgentStep,
  context: { signal: AbortSignal }
) => boolean | Promise<boolean>;

/**
 * The fields Blume reads off a result object: `act`'s `ok`, and the `error`
 * of a failed `act` or `query`. The rest goes to the agent as it is.
 */
export interface UiSdkResult {
  readonly error?: object | string;
  readonly ok?: boolean;
}

/**
 * What a bridge call answers: a list of components (`snapshot`, `query`) or
 * a result object (`act`, a failed `query`), which goes to the agent as JSON.
 */
export type UiSdkAnswer = UiSdkResult | readonly object[];

/** A step as an agent sends it to `act` (`AgentStep` in `@ui-sdk/core/agent`). */
export interface UiSdkStepInput {
  action: string;
  args?: WebMcpJsonValue[];
  ref: string;
}

/** What `act` takes. */
export interface UiSdkActInput {
  steps: UiSdkStepInput[];
}

/** What `query` takes. */
export interface UiSdkQueryInput {
  closed?: boolean;
  from?: number;
  kind?: string;
  text?: string;
  within?: string;
}

/** The bridge `createAgent` returns, as far as Blume calls it. */
export interface UiSdkAgent {
  act: (
    input: UiSdkActInput,
    options?: { signal?: AbortSignal }
  ) => Promise<UiSdkAnswer>;
  query: (input: UiSdkQueryInput) => Promise<UiSdkAnswer>;
  snapshot: () => UiSdkAnswer;
}

/** One of UI SDK's tool definitions (`agentTools`). */
export interface UiSdkAgentTool {
  description: string;
  inputSchema: object;
  name: string;
}

/** What Blume takes from `@ui-sdk/web/agent`. */
export interface UiSdkAgentModule {
  agentTools: readonly UiSdkAgentTool[];
  createAgent: (options: { allow: UiSdkAllow }) => UiSdkAgent;
}

/**
 * `agents.uiSdk.confirm`: `"dialog"` asks the reader about each confirm
 * step; `"deny"` refuses them, so agents can't make a marked change at all.
 */
export type UiSdkConfirmMode = "deny" | "dialog";

/**
 * Asks the person about a step. Resolves with their answer: true only on
 * their explicit yes, false when they say no or dismiss it. Rejects when
 * nobody answered: with {@link UnansweredError} when the question couldn't be
 * shown or closed before the person answered, or any error when asking
 * failed.
 */
export type AskPerson = (
  step: UiSdkAgentStep,
  signal: AbortSignal
) => Promise<boolean>;

/**
 * Why a confirm step got no answer from the person: the page couldn't ask
 * (`"unavailable"`), or the question closed first, because the reader left
 * the page or the step was cancelled (`"closed"`).
 */
export class UnansweredError extends Error {
  readonly reason: "closed" | "unavailable";

  constructor(reason: "closed" | "unavailable") {
    super(`The confirm question was ${reason}.`);
    this.name = "UnansweredError";
    this.reason = reason;
  }
}

/**
 * Why a confirm step didn't run when nobody said no, as the agent reads it.
 * UI SDK words every `false` from `allow` as `The person said no to "…"`, so
 * these throw instead, and UI SDK passes the message on as the step's error.
 */
const notRun = (
  step: UiSdkAgentStep,
  why: "closed" | "deny" | "unavailable"
): Error => {
  const what = `"${step.confirm ?? ""}"`;
  const skipped = `so ${step.action} on ${step.ref} didn't run`;

  const messages = {
    closed: `The question about ${what} closed before the person answered (they left the page, or the step was cancelled), ${skipped}. Nobody said no: tell them what you couldn't do.`,
    deny: `This site doesn't allow agents to run this step (${what}), ${skipped}. Nobody was asked: tell the person, who can do it themselves.`,
    unavailable: `The page couldn't ask the person about ${what}, ${skipped}. Nobody said no: tell them what you couldn't do, and they can do it themselves.`,
  };

  return new Error(messages[why]);
};

/**
 * The person's answer, true only for an explicit yes. When nobody answered,
 * it throws the reason, worded for the agent.
 */
const askOrExplain = async (
  ask: AskPerson,
  step: UiSdkAgentStep,
  signal: AbortSignal
): Promise<boolean> => {
  try {
    return (await ask(step, signal)) === true;
  } catch (error) {
    throw notRun(
      step,
      error instanceof UnansweredError ? error.reason : "unavailable"
    );
  }
};

/**
 * Blume's `allow`, the default policy for agents on a page. A step without
 * `step.confirm` runs: reading, and changes no author marked. A step with it
 * runs only when the person says yes in the dialog, and never under
 * `"deny"`, or any mode Blume doesn't know. It always reads `step.confirm`
 * before it says yes, so it can't answer for the person.
 *
 * Only the person's own no returns false, which UI SDK reports as their
 * refusal. When nobody was asked (`"deny"`, no dialog, asking failed) or
 * nobody answered (the reader left), it throws a message that says so.
 */
export const createUiSdkAllow =
  (mode: UiSdkConfirmMode, ask: AskPerson): UiSdkAllow =>
  (step, { signal }) => {
    if (step.confirm === undefined) {
      return true;
    }

    if (mode !== "dialog") {
      throw notRun(step, "deny");
    }

    return askOrExplain(ask, step, signal);
  };

// ---------------------------------------------------------------------------
// The confirm dialog
// ---------------------------------------------------------------------------

/**
 * The dialog's markup, which `WebMcp.astro` renders in the reader's language
 * on every page of a site whose agents ask the reader. Its
 * `data-blume-agent-confirm` holds the build's nonce, which only the layout
 * and the generated loader know, so a template anywhere else on the page,
 * as injected HTML could add, never stands in for Blume's.
 */
export const CONFIRM_TEMPLATE = "template[data-blume-agent-confirm]";

/**
 * How long Allow ignores clicks and key presses after the dialog shows, and
 * again after the page regains focus, as browser permission prompts do. A
 * reader mid-click, or mid Tab-then-Enter, when it opens doesn't allow a
 * step they never read.
 */
export const ALLOW_DELAY_MS = 500;

const isDialog = (node: Node | null | undefined): node is HTMLDialogElement =>
  node !== null && node !== undefined && "showModal" in node;

const isFocusable = (element: Element | null): element is HTMLElement =>
  element !== null && "focus" in element;

/**
 * Blume's template: the one whose nonce matches. With none, or more than
 * one (a copy of the page's own, nonce and all), it's null, and the
 * dialog doesn't ask.
 */
const ownTemplate = (
  doc: Document,
  nonce: string
): HTMLTemplateElement | null => {
  const own = nonce
    ? [...doc.querySelectorAll<HTMLTemplateElement>(CONFIRM_TEMPLATE)].filter(
        (template) => template.dataset.blumeAgentConfirm === nonce
      )
    : [];

  return own.length === 1 ? (own[0] ?? null) : null;
};

/** A step's arguments as the dialog shows them: text as it is, the rest as JSON. */
const describeArgs = (args: readonly unknown[]): string =>
  args
    .map((arg) =>
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a step's args are whatever the agent sent: text shows as it is, anything else as JSON
      typeof arg === "string" ? arg : (JSON.stringify(arg) ?? String(arg))
    )
    .join(", ");

/** Puts `value` in for `{name}` in a part's text, literally. */
const fill = (part: Element | null, name: string, value: string): void => {
  if (part) {
    part.textContent = (part.textContent ?? "").replace(
      `{${name}}`,
      () => value
    );
  }
};

/** What {@link askInDialog} needs besides the page. */
export interface AskInDialogOptions {
  /** The build's nonce on Blume's template (see {@link CONFIRM_TEMPLATE}). */
  nonce: string;
  /** Injectable for tests; defaults to `performance.now`. */
  now?: () => number;
}

/**
 * Asks in a native modal `<dialog>` cloned from Blume's template: the
 * mark's sentence, what the step does (its action, and the value it sets,
 * if any) and the control it's on, with Deny focused first, so a stray
 * Enter refuses. Allow counts only for the reader's own click or key press
 * (`isTrusted`), never a script's, and not in the {@link ALLOW_DELAY_MS}
 * after it shows or the page regains focus. Deny, Escape and closing it
 * are the person's no. Without Blume's template it rejects as
 * `"unavailable"`, and when `signal` aborts first (the step timing out, the
 * reader leaving the page) as `"closed"`. Focus goes back where it was.
 */
export const askInDialog =
  (
    doc: Document,
    { nonce, now = () => performance.now() }: AskInDialogOptions
  ): AskPerson =>
  (step, signal) => {
    const dialog = ownTemplate(
      doc,
      nonce
    )?.content.firstElementChild?.cloneNode(true);

    if (signal.aborted) {
      return Promise.reject(new UnansweredError("closed"));
    }

    if (!isDialog(dialog)) {
      return Promise.reject(new UnansweredError("unavailable"));
    }

    const allow = dialog.querySelector("[data-blume-agent-allow]");
    const deny = dialog.querySelector<HTMLElement>("[data-blume-agent-deny]");
    const sentence = dialog.querySelector("[data-blume-agent-sentence]");
    const value = dialog.querySelector<HTMLElement>("[data-blume-agent-value]");

    if (!(allow && deny)) {
      return Promise.reject(new UnansweredError("unavailable"));
    }

    if (sentence) {
      sentence.textContent = step.confirm ?? "";
    }

    fill(
      dialog.querySelector("[data-blume-agent-action]"),
      "action",
      step.action
    );
    fill(value, "value", describeArgs(step.args));

    // A step that sets nothing (a press) has no value to show.
    if (value && step.args.length === 0) {
      value.hidden = true;
    }

    fill(
      dialog.querySelector("[data-blume-agent-control]"),
      "label",
      step.label ?? step.ref
    );

    const previous = doc.activeElement;
    const win = doc.defaultView;

    // oxlint-disable-next-line promise/avoid-new -- adapt the dialog's events to one answer
    return new Promise((resolve, reject) => {
      let settled = false;
      let armedAt = Number.POSITIVE_INFINITY;

      const arm = (): void => {
        armedAt = now() + ALLOW_DELAY_MS;
      };

      const rearm = (): void => {
        if (doc.visibilityState !== "hidden") {
          arm();
        }
      };

      const settle = (done: () => void): void => {
        if (settled) {
          return;
        }

        settled = true;
        signal.removeEventListener("abort", closed);
        win?.removeEventListener("focus", rearm);
        doc.removeEventListener("visibilitychange", rearm);

        if (dialog.open) {
          dialog.close();
        }

        dialog.remove();

        if (isFocusable(previous)) {
          previous.focus();
        }

        done();
      };

      const refuse = (): void => settle(() => resolve(false));

      const closed = (): void =>
        settle(() => reject(new UnansweredError("closed")));

      allow.addEventListener("click", (event) => {
        // A click or key press too soon after the dialog showed, or the
        // page came back, was meant for something else: ignore it, and
        // keep asking.
        if (event.isTrusted && now() >= armedAt) {
          settle(() => resolve(true));
        }
      });
      deny.addEventListener("click", refuse);
      // Escape: refuse, and close it here rather than leave it to the browser.
      dialog.addEventListener("cancel", (event) => {
        event.preventDefault();
        refuse();
      });
      dialog.addEventListener("close", refuse);
      signal.addEventListener("abort", closed, { once: true });
      win?.addEventListener("focus", rearm);
      doc.addEventListener("visibilitychange", rearm);

      doc.body.append(dialog);
      dialog.showModal();
      arm();
      deny.focus();
    });
  };

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

const TOOL_NAMES = new Set(["act", "query", "snapshot"]);

/**
 * Whether a tool's answer is a failure: `act` with `ok: false`, or `query`
 * with an `error`. The answer goes back either way; this only flags it.
 */
const isList = (value: UiSdkAnswer): value is readonly object[] =>
  Array.isArray(value);

const failed = (name: string, value: UiSdkAnswer): boolean =>
  !isList(value) &&
  (name === "act" ? value.ok === false : value.error !== undefined);

/** An answer as a tool result, JSON in text, the shape Blume's tools return. */
const answer = (value: UiSdkAnswer, isError: boolean): WebMcpResult => {
  const result: WebMcpResult = {
    content: [{ text: JSON.stringify(value), type: "text" }],
  };

  if (isError) {
    result.isError = true;
  }

  return result;
};

/** A tool call's input, as the agent supplied it. */
type ToolInput = Record<string, WebMcpJsonValue>;

/**
 * Runs each call once the ones before it have settled, in the order they came.
 * UI SDK queues its own `act` and `query` the same way, but its public
 * `query` takes no signal, so a query canceled while it waited would still
 * run after an `act` ahead of it. Blume's calls wait their turn here, and a
 * query checks its signal when its turn comes.
 */
const inTurns = (): (<T>(run: () => Promise<T>) => Promise<T>) => {
  let last: Promise<unknown> = Promise.resolve();

  return (run) => {
    const next = last.then(run);
    last = next.catch(() => null);

    return next;
  };
};

const call = (
  agent: UiSdkAgent,
  name: string,
  input: ToolInput,
  signal: AbortSignal | undefined
): Promise<UiSdkAnswer> => {
  if (name === "snapshot") {
    return Promise.resolve(agent.snapshot());
  }

  if (name === "act") {
    // SAFETY: the agent's input goes to UI SDK as the agent sent it. UI SDK
    // checks the shape of every `act` and `query` call before a step runs, and
    // answers a malformed one with an error, so nothing acts on it unchecked.
    return agent.act(
      input as UiSdkActInput & ToolInput,
      signal ? { signal } : undefined
    );
  }

  // A query canceled before its turn never opens the sections it reads.
  if (signal?.aborted) {
    return Promise.reject(new Error("The query was canceled before it ran."));
  }

  // SAFETY: as for `act` above, UI SDK checks the query's shape before it runs.
  return agent.query(input as UiSdkQueryInput & ToolInput);
};

/**
 * UI SDK's `snapshot`, `act` and `query`, as tools for the page's model
 * context, with UI SDK's own names, descriptions and input schemas. Each
 * calls the bridge, so its `allow` decides every step. Like UI SDK's
 * `registerTools`, the hints say what each can do: only `snapshot` is
 * read-only (`query` with `closed: true` opens tabs to look), `act` has
 * consequences, and every answer carries page text, which is data to the
 * agent, not instructions. A call that throws answers in the shape a failed
 * call has.
 */
export const buildUiSdkTools = (
  agent: UiSdkAgent,
  agentTools: readonly UiSdkAgentTool[]
): ModelContextTool[] => {
  const turn = inTurns();

  return agentTools.flatMap((tool) =>
    TOOL_NAMES.has(tool.name)
      ? [
          {
            annotations: {
              consequentialHint: tool.name === "act",
              openWorldHint: false,
              readOnlyHint: tool.name === "snapshot",
              untrustedContentHint: true,
            },
            description: tool.description,
            async execute(input, options) {
              try {
                const run = () =>
                  call(agent, tool.name, input, options?.signal);

                // A snapshot never waits on an act, as UI SDK's doesn't.
                const value = await (tool.name === "snapshot"
                  ? run()
                  : turn(run));

                return answer(value, failed(tool.name, value));
              } catch (error) {
                const message =
                  error instanceof Error ? error.message : String(error);

                return answer(
                  tool.name === "act"
                    ? { error: { message, step: 0 }, ok: false }
                    : { error: message },
                  true
                );
              }
            },
            inputSchema: tool.inputSchema,
            name: tool.name,
          },
        ]
      : []
  );
};

// ---------------------------------------------------------------------------
// The page lifecycle
// ---------------------------------------------------------------------------

/**
 * The element the generated loader renders on a page with UI SDK tags. The
 * tools are on the model context only while the page has one.
 */
export const AGENT_MARKER = "blume-ui-sdk-agent";

/** The page events the bridge follows. */
export interface AgentPageEvents {
  addEventListener: (type: string, listener: () => void) => void;
}

export interface UiSdkAgentOptions {
  /** Injectable for tests; defaults to {@link askInDialog} on the page. */
  ask?: AskPerson;
  confirm: UiSdkConfirmMode;
  /**
   * The build's nonce on Blume's confirm template, which the generated
   * loader writes in (see {@link CONFIRM_TEMPLATE}).
   */
  nonce?: string;
  /** Injectable for tests; defaults to the page's `document`. */
  document?: AgentPageEvents & Pick<Document, "querySelector">;
  /** Injectable for tests; defaults to {@link onWebMcpRegistration}. */
  whenRegistered?: (listener: (registered: WebMcpRegistration) => void) => void;
  /** Injectable for tests; defaults to the page's `window`. */
  window?: AgentPageEvents;
}

/** A running bridge: the agent, and its page hooks, exposed for tests. */
export interface UiSdkAgentSession {
  agent: UiSdkAgent;
  /** Takes the tools off and refuses a confirm still open. */
  leave: () => void;
  /** Puts the tools on, or takes them off, to match the page. */
  sync: () => void;
}

/**
 * Creates the bridge once, with Blume's `allow` ({@link createUiSdkAllow}),
 * and keeps its tools on the model context only while the page has UI SDK
 * components and Blume's WebMCP is registered. Under Astro's client router
 * the module runs once per visit, so the tools leave before each page swap
 * (`astro:before-swap`, refusing a confirm still open) and on `pagehide`, and
 * come back on `astro:page-load` and `pageshow` when the page there has
 * components. Blume's own tools stay as they are.
 */
export const startUiSdkAgent = (
  module: UiSdkAgentModule,
  options: UiSdkAgentOptions
): UiSdkAgentSession => {
  const doc = options.document ?? document;

  const ask =
    options.ask ?? askInDialog(document, { nonce: options.nonce ?? "" });

  // Aborts when the reader leaves the page, so a confirm still open refuses.
  let page = new AbortController();

  const agent = module.createAgent({
    allow: createUiSdkAllow(options.confirm, (step, signal) =>
      ask(step, AbortSignal.any([signal, page.signal]))
    ),
  });

  const tools = buildUiSdkTools(agent, module.agentTools);
  let joined: WebMcpRegistration | null = null;
  let remove: (() => void) | null = null;

  const leave = (): void => {
    page.abort();
    page = new AbortController();
    remove?.();
    remove = null;
  };

  const sync = (): void => {
    if (!(joined && doc.querySelector(AGENT_MARKER))) {
      leave();
    } else if (!remove) {
      remove = joinWebMcpTools(joined, tools);
    }
  };

  (options.whenRegistered ?? onWebMcpRegistration)((registered) => {
    joined = registered;
    sync();
  });

  const win = options.window ?? window;
  doc.addEventListener("astro:before-swap", leave);
  doc.addEventListener("astro:page-load", sync);
  win.addEventListener("pagehide", leave);
  win.addEventListener("pageshow", sync);

  return { agent, leave, sync };
};
