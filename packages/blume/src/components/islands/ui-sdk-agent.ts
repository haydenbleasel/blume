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
 * Asks the person about a step. Resolves true only on their explicit yes,
 * and false when they say no, dismiss it, or `signal` aborts first.
 */
export type AskPerson = (
  step: UiSdkAgentStep,
  signal: AbortSignal
) => Promise<boolean>;

/**
 * Blume's `allow`, the default policy for agents on a page. A step without
 * `step.confirm` runs: reading, and changes no author marked. A step with it
 * runs only when the person says yes in the dialog, and never under
 * `"deny"`, or any mode Blume doesn't know. It always reads `step.confirm`
 * before it says yes, so it can't answer for the person.
 */
export const createUiSdkAllow =
  (mode: UiSdkConfirmMode, ask: AskPerson): UiSdkAllow =>
  (step, { signal }) => {
    if (step.confirm === undefined) {
      return true;
    }

    if (mode !== "dialog") {
      return false;
    }

    return ask(step, signal)
      .then((answer) => answer === true)
      .catch(() => false);
  };

// ---------------------------------------------------------------------------
// The confirm dialog
// ---------------------------------------------------------------------------

/**
 * The dialog's markup, which `WebMcp.astro` renders in the reader's language
 * on every page of a site whose agents ask the reader.
 */
export const CONFIRM_TEMPLATE = "template[data-blume-agent-confirm]";

const isDialog = (node: Node | null | undefined): node is HTMLDialogElement =>
  node !== null && node !== undefined && "showModal" in node;

const isFocusable = (element: Element | null): element is HTMLElement =>
  element !== null && "focus" in element;

/**
 * Asks in a native modal `<dialog>` cloned from the page's template: the
 * mark's sentence and the control it's on, with Deny focused first, so a
 * stray Enter refuses. Allow counts only for the reader's own click or key
 * press (`isTrusted`), never a script's. Deny, Escape, closing it, or
 * `signal` aborting (the step timing out, the reader leaving the page) all
 * refuse. Focus goes back where it was. Without the template, it refuses.
 */
export const askInDialog =
  (doc: Document): AskPerson =>
  (step, signal) => {
    const dialog = doc
      .querySelector<HTMLTemplateElement>(CONFIRM_TEMPLATE)
      ?.content.firstElementChild?.cloneNode(true);

    if (!isDialog(dialog) || signal.aborted) {
      return Promise.resolve(false);
    }

    const allow = dialog.querySelector("[data-blume-agent-allow]");
    const deny = dialog.querySelector<HTMLElement>("[data-blume-agent-deny]");
    const sentence = dialog.querySelector("[data-blume-agent-sentence]");
    const control = dialog.querySelector("[data-blume-agent-control]");

    if (!(allow && deny)) {
      return Promise.resolve(false);
    }

    if (sentence) {
      sentence.textContent = step.confirm ?? "";
    }

    if (control) {
      const label = step.label ?? step.ref;
      control.textContent = (control.textContent ?? "").replace(
        "{label}",
        () => label
      );
    }

    const previous = doc.activeElement;

    // oxlint-disable-next-line promise/avoid-new -- adapt the dialog's events to one answer
    return new Promise((resolve) => {
      let settled = false;

      const finish = (answer: boolean): void => {
        if (settled) {
          return;
        }

        settled = true;
        signal.removeEventListener("abort", refuse);

        if (dialog.open) {
          dialog.close();
        }

        dialog.remove();

        if (isFocusable(previous)) {
          previous.focus();
        }

        resolve(answer);
      };

      const refuse = (): void => finish(false);

      allow.addEventListener("click", (event) => {
        if (event.isTrusted) {
          finish(true);
        }
      });
      deny.addEventListener("click", refuse);
      // Escape: refuse, and close it here rather than leave it to the browser.
      dialog.addEventListener("cancel", (event) => {
        event.preventDefault();
        refuse();
      });
      dialog.addEventListener("close", refuse);
      signal.addEventListener("abort", refuse, { once: true });

      doc.body.append(dialog);
      dialog.showModal();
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

const call = (
  agent: UiSdkAgent,
  name: string,
  input: ToolInput,
  signal: AbortSignal | undefined
): Promise<UiSdkAnswer> => {
  if (name === "snapshot") {
    return Promise.resolve(agent.snapshot());
  }

  // SAFETY: the agent's input goes to UI SDK as the agent sent it. UI SDK
  // checks the shape of every `act` and `query` call before a step runs, and
  // answers a malformed one with an error, so nothing acts on it unchecked.
  return name === "act"
    ? agent.act(
        input as UiSdkActInput & ToolInput,
        signal ? { signal } : undefined
      )
    : agent.query(input as UiSdkQueryInput & ToolInput);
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
): ModelContextTool[] =>
  agentTools.flatMap((tool) =>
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
                const value = await call(
                  agent,
                  tool.name,
                  input,
                  options?.signal
                );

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
  const ask = options.ask ?? askInDialog(document);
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
