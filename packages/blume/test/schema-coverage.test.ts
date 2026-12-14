import { describe, expect, it } from "bun:test";

import { anthropic, gateway, openai } from "../src/ai/ask.ts";
import {
  blumeConfigSchema,
  folderMetaSchema,
  pageMetaSchema,
} from "../src/core/schema.ts";

describe("theme.toggle", () => {
  it("shows the toggle unless a site turns it off", () => {
    expect(blumeConfigSchema.parse({}).theme.toggle).toBe(true);
    expect(
      blumeConfigSchema.parse({ theme: { mode: "dark", toggle: false } }).theme
    ).toMatchObject({ mode: "dark", toggle: false });
  });
});

describe("dateSchema normalization", () => {
  it("passes a string date through unchanged", () => {
    const meta = pageMetaSchema.parse({ date: "2026-01-01" });
    expect(meta.date).toBe("2026-01-01");
  });

  it("normalizes a Date (YAML-parsed) to an ISO string", () => {
    const when = new Date("2026-01-02T03:04:05.000Z");
    const meta = pageMetaSchema.parse({ lastModified: when });
    expect(meta.lastModified).toBe("2026-01-02T03:04:05.000Z");
  });
});

describe("authors frontmatter", () => {
  it("preserves a single string author", () => {
    const meta = pageMetaSchema.parse({ authors: "ada" });
    expect(meta.authors).toBe("ada");
  });

  it("preserves an array of author objects with extra fields", () => {
    const authors = [
      { name: "Ada Lovelace", twitter: "@ada", url: "https://ada.dev" },
    ];

    const meta = pageMetaSchema.parse({ authors });
    expect(meta.authors).toStrictEqual(authors);
  });

  it("still rejects an unknown top-level key", () => {
    expect(pageMetaSchema.safeParse({ unknownKey: 1 }).success).toBeFalsy();
  });
});

describe("sidebar.display frontmatter", () => {
  it("accepts each display mode", () => {
    for (const display of ["flat", "group", "page"] as const) {
      const meta = pageMetaSchema.parse({ sidebar: { display } });
      expect(meta.sidebar.display).toBe(display);
    }
  });

  it("leaves display unset by default", () => {
    expect(pageMetaSchema.parse({}).sidebar.display).toBeUndefined();
  });

  it("rejects an invalid display value", () => {
    const result = pageMetaSchema.safeParse({
      sidebar: { display: "pages" },
    });

    expect(result.success).toBeFalsy();
  });
});

describe("folder meta display", () => {
  it("accepts a display mode", () => {
    expect(folderMetaSchema.parse({ display: "page" }).display).toBe("page");
  });

  it("rejects an invalid display value", () => {
    expect(folderMetaSchema.safeParse({ display: "drawer" }).success).toBe(
      false
    );
  });
});

describe("banner", () => {
  it("keeps the supported content/link/dismissible fields", () => {
    const config = blumeConfigSchema.parse({
      banner: { content: "Beta", dismissible: true, id: "beta" },
    });

    expect(config.banner).toStrictEqual({
      content: "Beta",
      dismissible: true,
      id: "beta",
    });
  });

  it("rejects the removed color/type sub-fields", () => {
    expect(
      blumeConfigSchema.safeParse({
        banner: { color: { light: "#fff" }, content: "Beta" },
      }).success
    ).toBe(false);
    expect(
      blumeConfigSchema.safeParse({
        banner: { content: "Beta", type: "warning" },
      }).success
    ).toBe(false);
  });
});

describe("navigation.featured", () => {
  it("defaults to an empty list", () => {
    expect(blumeConfigSchema.parse({}).navigation.featured).toStrictEqual([]);
  });

  it("parses pinned links with an optional icon", () => {
    const config = blumeConfigSchema.parse({
      navigation: {
        featured: [
          {
            href: "https://blog.example.com",
            icon: "newspaper",
            label: "Blog",
          },
          { href: "/contact", label: "Contact" },
        ],
      },
    });

    expect(config.navigation.featured).toStrictEqual([
      { href: "https://blog.example.com", icon: "newspaper", label: "Blog" },
      { href: "/contact", label: "Contact" },
    ]);
  });

  it("rejects a featured link missing href or label, or with extra keys", () => {
    expect(
      blumeConfigSchema.safeParse({
        navigation: { featured: [{ label: "No href" }] },
      }).success
    ).toBe(false);
    expect(
      blumeConfigSchema.safeParse({
        navigation: {
          featured: [{ href: "/x", label: "X", target: "_blank" }],
        },
      }).success
    ).toBe(false);
  });
});

describe("seo.og.fonts", () => {
  it("accepts Google, pinned, and local file forms", () => {
    const result = blumeConfigSchema.safeParse({
      seo: {
        og: {
          fonts: [
            "Noto Sans JP",
            { name: "Inter", style: ["normal", "italic"], weight: "100..900" },
            { name: "Custom", src: "./fonts/custom.woff2", weight: 600 },
          ],
        },
      },
    });

    expect(result.success).toBeTrue();
  });

  it("rejects a local entry with a weight list or empty src", () => {
    expect(
      blumeConfigSchema.safeParse({
        seo: {
          og: {
            fonts: [{ name: "Custom", src: "./f.woff2", weight: [400, 700] }],
          },
        },
      }).success
    ).toBeFalsy();
    expect(
      blumeConfigSchema.safeParse({
        seo: { og: { fonts: [{ name: "Custom", src: "" }] } },
      }).success
    ).toBeFalsy();
  });
});

describe("pruned Mintlify-compat config fields", () => {
  it("rejects config fields that were removed", () => {
    for (const field of [
      "navbar",
      "contextual",
      "styling",
      "favicon",
      "icons",
    ]) {
      expect(
        blumeConfigSchema.safeParse({ [field]: {} }).success,
        `${field} should no longer be a valid config field`
      ).toBe(false);
    }
  });

  it("rejects removed nested config fields", () => {
    const cases = {
      navigation: { chromeVariants: [] },
      search: { prompt: "Ask" },
      theme: { backgroundDecoration: "grid" },
    };

    for (const [field, value] of Object.entries(cases)) {
      expect(
        blumeConfigSchema.safeParse({ [field]: value }).success,
        `${field} nested compat field should be rejected`
      ).toBe(false);
    }
  });
});

describe("pruned Mintlify-compat frontmatter keys", () => {
  it("rejects frontmatter keys that were removed", () => {
    for (const key of [
      "sidebarTitle",
      "tag",
      "public",
      "rss",
      "hideApiMarker",
      "hideFooterPagination",
      "groups",
      "keywords",
      "iconType",
    ]) {
      expect(
        pageMetaSchema.safeParse({ [key]: "x" }).success,
        `${key} should no longer be a valid frontmatter key`
      ).toBe(false);
    }
  });
});

describe("export config normalization", () => {
  it("expands the boolean shorthand to both formats", () => {
    expect(blumeConfigSchema.parse({ export: true }).export).toStrictEqual({
      epub: true,
      pdf: true,
    });
  });

  it("keeps an object form with per-format toggles", () => {
    expect(
      blumeConfigSchema.parse({ export: { epub: true } }).export
    ).toStrictEqual({ epub: true, pdf: false });
  });
});

describe("narration config normalization", () => {
  it("is off by default", () => {
    expect(blumeConfigSchema.parse({}).narration).toStrictEqual({
      enabled: false,
      provider: null,
    });
  });

  it("reads with browser voices for the boolean shorthand", () => {
    expect(
      blumeConfigSchema.parse({ narration: true }).narration
    ).toStrictEqual({ enabled: true, provider: null });
  });

  it("fills in the speech defaults on a gateway() provider", () => {
    const { narration } = blumeConfigSchema.parse({
      narration: { provider: gateway() },
    });

    expect(narration.enabled).toBe(true);
    expect(narration.provider?.options).toStrictEqual({
      apiKeyEnv: "AI_GATEWAY_API_KEY",
      model: "openai/tts-1-hd",
      voice: "alloy",
    });
    expect(narration.provider?.requiredSecrets).toStrictEqual([
      "AI_GATEWAY_API_KEY",
    ]);
  });

  it("reads openai() for a speech endpoint, which needs no key with a baseUrl", () => {
    const { provider } = blumeConfigSchema.parse({
      narration: {
        provider: openai({
          baseUrl: "http://localhost:8880/v1",
          model: "kokoro",
        }),
      },
    }).narration;

    // No `apiKeyEnv` default: OPENAI_API_KEY is for OpenAI, not this server.
    expect(provider).toStrictEqual({
      kind: "openai",
      options: {
        baseUrl: "http://localhost:8880/v1",
        model: "kokoro",
        voice: "alloy",
      },
      requiredSecrets: [],
      // Speech goes through OpenAI's own provider, whatever the endpoint.
      runtimeDeps: ["@ai-sdk/openai"],
    });

    const hosted = blumeConfigSchema.parse({
      narration: { provider: openai({ model: "gpt-4o-mini-tts" }) },
    }).narration.provider;

    expect(hosted?.options.apiKeyEnv).toBe("OPENAI_API_KEY");
    expect(hosted?.requiredSecrets).toStrictEqual(["OPENAI_API_KEY"]);
    expect(hosted?.runtimeDeps).toStrictEqual(["@ai-sdk/openai"]);

    const named = blumeConfigSchema.parse({
      narration: {
        provider: openai({
          apiKeyEnv: "LITELLM_API_KEY",
          baseUrl: "http://litellm.internal/v1",
          model: "tts",
        }),
      },
    }).narration.provider;

    expect(named?.requiredSecrets).toStrictEqual(["LITELLM_API_KEY"]);
  });

  it("rejects the assistant's reasoning option on a narration provider", () => {
    expect(
      blumeConfigSchema.safeParse({
        narration: { provider: gateway({ reasoning: "low" }) },
      }).success
    ).toBe(false);
    expect(
      blumeConfigSchema.safeParse({
        narration: { provider: openai({ model: "tts-1", reasoning: "low" }) },
      }).success
    ).toBe(false);
  });

  it("rejects credentials in an openai() baseUrl, which fetch refuses", () => {
    const result = blumeConfigSchema.safeParse({
      narration: {
        provider: openai({
          baseUrl: "https://docs:hunter2@tts.example.com/v1",
          model: "kokoro",
        }),
      },
    });

    expect(result.error?.issues[0]?.message).toBe(
      "Credentials don't go in the baseUrl: name the env var holding the key in apiKeyEnv."
    );
    expect(result.error?.issues[0]?.path).toEqual([
      "narration",
      "provider",
      "options",
      "baseUrl",
    ]);

    // A URL that doesn't parse fails as one, not with a thrown TypeError.
    const invalid = blumeConfigSchema.safeParse({
      narration: {
        provider: openai({ baseUrl: "not a url", model: "kokoro" }),
      },
    });

    expect(invalid.success).toBe(false);
  });

  it("rejects openai()'s name, which speech models don't read", () => {
    expect(
      blumeConfigSchema.safeParse({
        narration: { provider: openai({ model: "tts-1", name: "tts" }) },
      }).success
    ).toBe(false);
  });

  it("rejects providers without speech models", () => {
    expect(
      blumeConfigSchema.safeParse({
        narration: { provider: anthropic({ model: "claude-sonnet-5" }) },
      }).success
    ).toBe(false);
  });

  it("rejects narration's voice option on the assistant", () => {
    expect(
      blumeConfigSchema.safeParse({
        ai: {
          assistant: { enabled: true, provider: gateway({ voice: "alloy" }) },
        },
      }).success
    ).toBe(false);
    expect(
      blumeConfigSchema.safeParse({
        ai: {
          assistant: {
            enabled: true,
            provider: openai({ model: "gpt-5.5", voice: "alloy" }),
          },
        },
      }).success
    ).toBe(false);
  });

  it("lets a page opt out in frontmatter", () => {
    expect(pageMetaSchema.parse({}).narration).toBe(true);
    expect(pageMetaSchema.parse({ narration: false }).narration).toBe(false);
  });
});

describe("examples config normalization", () => {
  it("defaults to the examples directory with no css", () => {
    expect(blumeConfigSchema.parse({}).examples).toStrictEqual({
      source: "examples",
    });
  });

  it("expands the string shorthand to { source }", () => {
    expect(
      blumeConfigSchema.parse({ examples: "registry/**/examples/*" }).examples
    ).toStrictEqual({ source: "registry/**/examples/*" });
  });

  it("keeps the object form and defaults source", () => {
    expect(
      blumeConfigSchema.parse({ examples: { css: "examples/theme.css" } })
        .examples
    ).toStrictEqual({ css: "examples/theme.css", source: "examples" });
  });
});

describe("code block themes", () => {
  it("rejects empty custom themes and malformed theme fields", () => {
    for (const theme of [
      {},
      { settings: {} },
      { colors: [], tokenColors: [] },
      { colors: {}, tokenColors: {} },
      // Neither a theme name nor a theme object.
      42,
      ["github-dark"],
    ]) {
      const result = blumeConfigSchema.safeParse({
        markdown: { code: { theme: { dark: theme } } },
      });

      expect(result.success, JSON.stringify(theme)).toBe(false);

      if (!result.success) {
        expect(result.error.issues[0]).toMatchObject({
          message: "Expected a Shiki theme name or custom theme object",
          path: ["markdown", "code", "theme", "dark"],
        });
      }
    }
  });

  it("accepts the settings (TextMate), tokenColors (VS Code), and colors-only theme forms", () => {
    for (const theme of [
      // The shape createCssVariablesTheme() and Shiki-normalized themes use.
      {
        name: "css-variables",
        settings: [{ scope: ["keyword"], settings: { foreground: "#abcdef" } }],
        type: "dark",
      },
      { tokenColors: [] },
      { colors: { "editor.background": "#010203" }, tokenColors: [] },
      // Colors-only: no token rules — Shiki renders from editor fg/bg alone.
      { colors: { "editor.background": "#010203" }, type: "dark" },
      { colors: {} },
    ]) {
      const result = blumeConfigSchema.safeParse({
        markdown: { code: { theme: { dark: theme } } },
      });

      expect(result.success, JSON.stringify(theme)).toBe(true);
    }
  });
});

describe("toc heading-range refinement", () => {
  it("rejects a minHeadingLevel above the maxHeadingLevel", () => {
    const result = blumeConfigSchema.safeParse({
      toc: { maxHeadingLevel: 2, minHeadingLevel: 4 },
    });

    expect(result.success).toBe(false);
  });

  it("rejects an explicit min above the default max", () => {
    // maxHeadingLevel defaults to 3, so min 5 would match no headings and
    // silently render an empty TOC on every page.
    expect(
      blumeConfigSchema.safeParse({ toc: { minHeadingLevel: 5 } }).success
    ).toBe(false);
  });

  it("accepts an equal min and max", () => {
    expect(
      blumeConfigSchema.parse({
        toc: { maxHeadingLevel: 2, minHeadingLevel: 2 },
      }).toc
    ).toStrictEqual({ enabled: true, maxLevel: 2, minLevel: 2 });
  });
});

describe("dateFormat config", () => {
  it("defaults to the long form", () => {
    expect(blumeConfigSchema.parse({}).dateFormat).toStrictEqual({
      dateStyle: "long",
    });
  });

  it("accepts a dateStyle preset", () => {
    expect(
      blumeConfigSchema.parse({ dateFormat: { dateStyle: "medium" } })
        .dateFormat
    ).toStrictEqual({ dateStyle: "medium" });
  });

  it("accepts a numeric component house style", () => {
    const config = blumeConfigSchema.parse({
      dateFormat: { day: "2-digit", month: "2-digit", year: "numeric" },
    });

    expect(config.dateFormat).toStrictEqual({
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
  });

  it("accepts a custom time zone", () => {
    expect(
      blumeConfigSchema.parse({
        dateFormat: { dateStyle: "short", timeZone: "Asia/Tokyo" },
      }).dateFormat
    ).toStrictEqual({ dateStyle: "short", timeZone: "Asia/Tokyo" });
  });

  it("rejects dateStyle combined with component fields", () => {
    expect(
      blumeConfigSchema.safeParse({
        dateFormat: { dateStyle: "long", year: "numeric" },
      }).success
    ).toBe(false);
  });

  it("rejects unknown keys", () => {
    expect(
      blumeConfigSchema.safeParse({ dateFormat: { style: "long" } }).success
    ).toBe(false);
  });
});

const scriptAdapter = (options: { content?: string; src?: string }) => ({
  kind: "script",
  options,
  requiredSecrets: [],
  runtimeDeps: [],
});

describe("analytics script refinement", () => {
  it("accepts a script that sets exactly one of src or content", () => {
    const config = blumeConfigSchema.parse({
      analytics: [scriptAdapter({ src: "https://x.test/a.js" })],
    });

    expect(config.analytics[0]?.options).toEqual({
      src: "https://x.test/a.js",
    });
  });

  it("rejects a script that sets both src and content", () => {
    expect(
      blumeConfigSchema.safeParse({
        analytics: [
          scriptAdapter({ content: "x", src: "https://x.test/a.js" }),
        ],
      }).success
    ).toBeFalsy();
  });
});
