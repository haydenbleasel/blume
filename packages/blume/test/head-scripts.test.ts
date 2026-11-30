import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  BANNER_INIT_SCRIPT,
  SCALAR_THEME_INIT_SCRIPT,
  THEME_INIT_SCRIPT,
} from "../src/components/layout/head-scripts.ts";

type Listener = (event: { newDocument: FakeDocument }) => void;

interface FakeDocument {
  currentScript: { dataset: { fixed?: string; mode?: string } } | null;
  documentElement: { dataset: { theme?: string } };
  addEventListener: (type: string, listener: Listener) => void;
  dispatch: (type: string, event: { newDocument: FakeDocument }) => void;
}

/** `fixed` stamps `data-fixed`, as the layouts do when `theme.toggle` is off. */
const fakeDocument = (mode?: string, fixed = false): FakeDocument => {
  const listeners = new Map<string, Listener[]>();

  return {
    addEventListener: (type, listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    currentScript:
      mode === undefined
        ? null
        : { dataset: fixed ? { fixed: "", mode } : { mode } },
    dispatch: (type, event) => {
      for (const listener of listeners.get(type) ?? []) {
        listener(event);
      }
    },
    documentElement: { dataset: {} },
  };
};

let runs = 0;

// The layouts inline the script as `<script is:inline>`, so it runs against
// the real DOM globals. Stand in the handful it touches, then execute it as a
// throwaway module — a fresh file per run, since module evaluation is cached.
/** A `localStorage` whose reads return `stored`, or throw when `blocked`. */
const fakeStorage = (stored: string | null, blocked = false) => ({
  getItem: () => {
    if (blocked) {
      // What Safari's "Block All Cookies" throws on any storage access.
      throw new Error("SecurityError: The operation is insecure.");
    }

    return stored;
  },
});

/** `window`-level listeners (`beforeprint`/`afterprint`) the script registers. */
const windowListeners = new Map<string, (() => void)[]>();

const dispatchWindow = (type: string): void => {
  for (const listener of windowListeners.get(type) ?? []) {
    listener();
  }
};

const runThemeScript = async (input: {
  document: FakeDocument;
  stored: string | null;
  prefersDark: boolean;
  blocked?: boolean;
}) => {
  windowListeners.clear();
  Object.assign(globalThis, {
    addEventListener: (type: string, listener: () => void) => {
      windowListeners.set(type, [
        ...(windowListeners.get(type) ?? []),
        listener,
      ]);
    },
    document: input.document,
    localStorage: fakeStorage(input.stored, input.blocked),
    matchMedia: () => ({ matches: input.prefersDark }),
  });
  const dir = await mkdtemp(path.join(tmpdir(), "blume-head-scripts-"));
  runs += 1;
  const file = path.join(dir, `theme-${runs}.js`);
  await writeFile(file, THEME_INIT_SCRIPT);
  await import(file);
};

// Bun has a global `addEventListener` of its own; put it back after a stub.
const nativeAddEventListener = globalThis.addEventListener;

afterEach(() => {
  for (const name of ["document", "localStorage", "matchMedia"]) {
    Reflect.deleteProperty(globalThis, name);
  }

  globalThis.addEventListener = nativeAddEventListener;
});

describe("THEME_INIT_SCRIPT", () => {
  test("applies the stored theme before paint", async () => {
    const document = fakeDocument("light");
    await runThemeScript({ document, prefersDark: false, stored: "dark" });
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  test("falls back to the configured mode, then the OS setting", async () => {
    const configured = fakeDocument("dark");
    await runThemeScript({
      document: configured,
      prefersDark: false,
      stored: null,
    });
    expect(configured.documentElement.dataset.theme).toBe("dark");

    const system = fakeDocument();
    await runThemeScript({ document: system, prefersDark: true, stored: null });
    expect(system.documentElement.dataset.theme).toBe("dark");
  });

  test("ignores a stored theme when the toggle is off", async () => {
    // A reader who picked light before the site went dark-only stays dark,
    // including after a swap re-applies the theme.
    const document = fakeDocument("dark", true);
    await runThemeScript({ document, prefersDark: false, stored: "light" });
    expect(document.documentElement.dataset.theme).toBe("dark");
    Reflect.deleteProperty(document.documentElement.dataset, "theme");
    document.dispatch("astro:after-swap", { newDocument: fakeDocument() });
    expect(document.documentElement.dataset.theme).toBe("dark");

    // `system` without the toggle follows the OS, whatever was stored.
    const system = fakeDocument("system", true);
    await runThemeScript({
      document: system,
      prefersDark: false,
      stored: "dark",
    });
    expect(system.documentElement.dataset.theme).toBe("light");
  });

  test("carries the live theme onto the incoming document before the swap", async () => {
    // Astro's swapRootAttributes replaces <html>'s attributes with the incoming
    // document's, and its scroll restoration flushes styles before after-swap
    // fires — so the theme has to already be on the new root, or every
    // transition-colors element animates from the light palette.
    const document = fakeDocument("system");
    await runThemeScript({ document, prefersDark: true, stored: null });
    const incoming = fakeDocument();
    document.dispatch("astro:before-swap", { newDocument: incoming });
    expect(incoming.documentElement.dataset.theme).toBe("dark");
  });

  test("re-applies the theme after the swap resets the root", async () => {
    const document = fakeDocument("system");
    await runThemeScript({ document, prefersDark: false, stored: "dark" });
    Reflect.deleteProperty(document.documentElement.dataset, "theme");
    document.dispatch("astro:after-swap", { newDocument: fakeDocument() });
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  test("reads blocked storage as no preference and still follows swaps", async () => {
    const document = fakeDocument("system");
    await runThemeScript({
      blocked: true,
      document,
      prefersDark: false,
      stored: null,
    });
    // The read threw, yet the theme is applied and the listeners exist.
    expect(document.documentElement.dataset.theme).toBe("light");
    // The reader toggles to dark (the toggle can't persist it either); the
    // swap's stamp carries it over, and the re-apply keeps it for the visit.
    document.documentElement.dataset.theme = "dark";
    const incoming = fakeDocument();
    document.dispatch("astro:before-swap", { newDocument: incoming });
    expect(incoming.documentElement.dataset.theme).toBe("dark");
    document.dispatch("astro:after-swap", { newDocument: incoming });
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  test("prints a dark page in the light theme, then restores it", async () => {
    const document = fakeDocument("system");
    await runThemeScript({ document, prefersDark: false, stored: "dark" });
    dispatchWindow("beforeprint");
    expect(document.documentElement.dataset.theme).toBe("light");
    dispatchWindow("afterprint");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  test("leaves a light page alone around printing", async () => {
    const document = fakeDocument("system");
    await runThemeScript({ document, prefersDark: false, stored: "light" });
    dispatchWindow("beforeprint");
    expect(document.documentElement.dataset.theme).toBe("light");
    // A stray afterprint (no beforeprint switch) doesn't force a theme.
    dispatchWindow("afterprint");
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  test("leaves the incoming document alone when no theme is set yet", async () => {
    const document = fakeDocument("system");
    await runThemeScript({ document, prefersDark: false, stored: null });
    Reflect.deleteProperty(document.documentElement.dataset, "theme");
    const incoming = fakeDocument();
    document.dispatch("astro:before-swap", { newDocument: incoming });
    expect(incoming.documentElement.dataset.theme).toBeUndefined();
  });
});

interface ClassList {
  classes: Set<string>;
  toggle: (name: string, force: boolean) => void;
}

interface ScalarContainer {
  dataset: { configuration?: string };
}

interface ScalarDocument {
  documentElement: { dataset: { theme?: string } };
  body: { classList: ClassList };
  querySelectorAll: (selector: string) => ScalarContainer[];
}

type ThemeRoot = ScalarDocument["documentElement"];

interface Observation {
  target: ThemeRoot;
  options: { attributes: boolean; attributeFilter: string[] };
  fire: () => void;
}

const classList = (initial: string[]): ClassList => {
  const classes = new Set(initial);

  return {
    classes,
    toggle: (name, force) => {
      if (force) {
        classes.add(name);
      } else {
        classes.delete(name);
      }
    },
  };
};

const scalarDocument = (input: {
  theme: string;
  containers: ScalarContainer[];
}): ScalarDocument => ({
  body: { classList: classList(["light-mode"]) },
  documentElement: { dataset: { theme: input.theme } },
  querySelectorAll: (selector) =>
    selector === "[data-scalar-client]" ? input.containers : [],
});

// Same throwaway-module trick as the theme script, with a MutationObserver
// stand-in that records what it was asked to watch and lets a test fire it.
const runScalarThemeScript = async (
  document: ScalarDocument
): Promise<Observation[]> => {
  const observations: Observation[] = [];

  class FakeMutationObserver {
    private readonly handler: () => void;
    constructor(handler: () => void) {
      this.handler = handler;
    }
    observe(
      target: ThemeRoot,
      options: { attributes: boolean; attributeFilter: string[] }
    ) {
      observations.push({ fire: () => this.handler(), options, target });
    }
  }

  Object.assign(globalThis, {
    MutationObserver: FakeMutationObserver,
    document,
  });
  const dir = await mkdtemp(path.join(tmpdir(), "blume-head-scripts-"));
  runs += 1;
  const file = path.join(dir, `scalar-theme-${runs}.js`);
  await writeFile(file, SCALAR_THEME_INIT_SCRIPT);
  await import(file);
  Reflect.deleteProperty(globalThis, "MutationObserver");

  return observations;
};

describe("SCALAR_THEME_INIT_SCRIPT", () => {
  test("pins Scalar's color mode to the page theme before it mounts", async () => {
    const container: ScalarContainer = {
      dataset: { configuration: '{"content":"openapi: 3.1.0"}' },
    };

    const document = scalarDocument({ containers: [container], theme: "dark" });
    const observations = await runScalarThemeScript(document);
    expect(JSON.parse(container.dataset.configuration ?? "")).toEqual({
      content: "openapi: 3.1.0",
      forceDarkModeState: "dark",
    });
    expect(observations).toHaveLength(1);
    expect(observations[0]?.target).toBe(document.documentElement);
    expect(observations[0]?.options).toEqual({
      attributeFilter: ["data-theme"],
      attributes: true,
    });
  });

  test("mirrors later toggles onto Scalar's body classes", async () => {
    const container: ScalarContainer = { dataset: { configuration: "{}" } };

    const document = scalarDocument({
      containers: [container],
      theme: "light",
    });

    const [observation] = await runScalarThemeScript(document);
    expect(JSON.parse(container.dataset.configuration ?? "")).toEqual({
      forceDarkModeState: "light",
    });

    document.documentElement.dataset.theme = "dark";
    observation?.fire();
    expect([...document.body.classList.classes]).toEqual(["dark-mode"]);

    document.documentElement.dataset.theme = "light";
    observation?.fire();
    expect([...document.body.classList.classes]).toEqual(["light-mode"]);
  });

  test("treats a missing configuration as empty and an unset theme as light", async () => {
    const container: ScalarContainer = { dataset: {} };
    const document = scalarDocument({ containers: [container], theme: "" });
    Reflect.deleteProperty(document.documentElement.dataset, "theme");
    await runScalarThemeScript(document);
    expect(JSON.parse(container.dataset.configuration ?? "")).toEqual({
      forceDarkModeState: "light",
    });
  });

  test("leaves a container the author already pinned to Scalar", async () => {
    // `scalar` escape-hatch options win over Blume's derived config, so an
    // explicit color mode keeps Scalar's own toggle and persistence.
    const forced: ScalarContainer = {
      dataset: { configuration: '{"forceDarkModeState":"dark"}' },
    };

    const initial: ScalarContainer = {
      dataset: { configuration: '{"darkMode":true}' },
    };

    const broken: ScalarContainer = { dataset: { configuration: "{nope" } };

    const document = scalarDocument({
      containers: [forced, initial, broken],
      theme: "light",
    });

    const observations = await runScalarThemeScript(document);
    expect(forced.dataset.configuration).toBe('{"forceDarkModeState":"dark"}');
    expect(initial.dataset.configuration).toBe('{"darkMode":true}');
    expect(broken.dataset.configuration).toBe("{nope");
    expect(observations).toHaveLength(0);
  });
});

interface BannerRoot {
  attributes: Set<string>;
  hasAttribute: (name: string) => boolean;
  setAttribute: (name: string, value: string) => void;
}

type BannerListener = (event: {
  newDocument: { documentElement: BannerRoot };
}) => void;

interface BannerDocument {
  currentScript: { dataset: { key?: string } } | null;
  documentElement: BannerRoot;
  addEventListener: (type: string, listener: BannerListener) => void;
  dispatch: (type: string, root: BannerRoot) => void;
}

const bannerRoot = (): BannerRoot => {
  const attributes = new Set<string>();

  return {
    attributes,
    hasAttribute: (name) => attributes.has(name),
    setAttribute: (name) => {
      attributes.add(name);
    },
  };
};

const bannerDocument = (key?: string): BannerDocument => {
  const listeners = new Map<string, BannerListener[]>();

  return {
    addEventListener: (type, listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    currentScript: { dataset: key === undefined ? {} : { key } },
    dispatch: (type, root) => {
      for (const listener of listeners.get(type) ?? []) {
        listener({ newDocument: { documentElement: root } });
      }
    },
    documentElement: bannerRoot(),
  };
};

const HIDDEN = "data-blume-banner-hidden";

const runBannerScript = async (input: {
  document: BannerDocument;
  stored: string | null;
  blocked?: boolean;
}) => {
  Object.assign(globalThis, {
    document: input.document,
    localStorage: fakeStorage(input.stored, input.blocked),
  });
  const dir = await mkdtemp(path.join(tmpdir(), "blume-head-scripts-"));
  runs += 1;
  const file = path.join(dir, `banner-${runs}.js`);
  await writeFile(file, BANNER_INIT_SCRIPT);
  await import(file);
};

describe("BANNER_INIT_SCRIPT", () => {
  test("hides a banner dismissed on an earlier visit", async () => {
    const document = bannerDocument("launch");
    await runBannerScript({ document, stored: "1" });
    expect(document.documentElement.hasAttribute(HIDDEN)).toBe(true);
  });

  test("does nothing without a dismissal key", async () => {
    const document = bannerDocument();
    await runBannerScript({ document, stored: "1" });
    expect(document.documentElement.hasAttribute(HIDDEN)).toBe(false);
  });

  test("reads blocked storage as not dismissed, and keeps a dismissal across swaps", async () => {
    const document = bannerDocument("launch");
    await runBannerScript({ blocked: true, document, stored: null });
    expect(document.documentElement.hasAttribute(HIDDEN)).toBe(false);
    // Dismissed on this visit: the swap carries the marker onto the incoming
    // root, since storage can't remember it.
    document.documentElement.setAttribute(HIDDEN, "");
    const incoming = bannerRoot();
    document.dispatch("astro:before-swap", incoming);
    expect(incoming.hasAttribute(HIDDEN)).toBe(true);
  });

  test("leaves a shown banner shown across a swap, and re-reads storage after it", async () => {
    const document = bannerDocument("launch");
    await runBannerScript({ document, stored: null });
    const incoming = bannerRoot();
    document.dispatch("astro:before-swap", incoming);
    expect(incoming.hasAttribute(HIDDEN)).toBe(false);
    // Dismissed in another tab since: the after-swap re-read picks it up.
    globalThis.localStorage.getItem = () => "1";
    document.dispatch("astro:after-swap", incoming);
    expect(document.documentElement.hasAttribute(HIDDEN)).toBe(true);
  });
});
