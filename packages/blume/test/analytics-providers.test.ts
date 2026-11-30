import { describe, expect, it } from "bun:test";

import {
  NOTRA_SCRIPT_PLUS_RELEASE as SDK_SCRIPT_PLUS_RELEASE,
  NOTRA_SCRIPT_RELEASE as SDK_SCRIPT_RELEASE,
  notraScript,
} from "@usenotra/sdk/script";
import type { NotraScriptOptions } from "@usenotra/sdk/script";

import {
  AMPLITUDE_DEFAULT_INIT,
  AMPLITUDE_SCRIPT_ORIGIN,
} from "../src/analytics/amplitude.ts";
import { CLEARBIT_TAG_ORIGIN } from "../src/analytics/clearbit.ts";
import { CLICS_SCRIPT_SRC } from "../src/analytics/clics.ts";
import { DATABUDDY_SCRIPT_SRC } from "../src/analytics/databuddy.ts";
import { FATHOM_SCRIPT_SRC } from "../src/analytics/fathom.ts";
import { GOOGLE_TAG_SRC } from "../src/analytics/google-analytics.ts";
import type { HeadScript } from "../src/analytics/head.ts";
import { analyticsHead } from "../src/analytics/head.ts";
import { HIGHTOUCH_DEFAULT_HOST } from "../src/analytics/hightouch.ts";
import { HOTJAR_DEFAULT_VERSION } from "../src/analytics/hotjar.ts";
import {
  adobe,
  amplitude,
  clarity,
  clearbit,
  clics,
  databuddy,
  fathom,
  googleAnalytics,
  googleTagManager,
  heap,
  hightouch,
  hotjar,
  logrocket,
  mixpanel,
  notra,
  oneDollarStats,
  pirsch,
  plausible,
  segment,
} from "../src/analytics/index.ts";
import { LOGROCKET_SCRIPT_SRC } from "../src/analytics/logrocket.ts";
import { MIXPANEL_REGION_HOSTS } from "../src/analytics/mixpanel.ts";
import type { NotraOptions } from "../src/analytics/notra.ts";
import {
  NOTRA_COLLECT_URL,
  NOTRA_SCRIPT_ORIGIN,
  NOTRA_SCRIPT_PLUS_RELEASE,
  NOTRA_SCRIPT_RELEASE,
  notraOptionsSchema,
} from "../src/analytics/notra.ts";
import { ONE_DOLLAR_STATS_SCRIPT_SRC } from "../src/analytics/one-dollar-stats.ts";
import { PIRSCH_SCRIPT_SRC } from "../src/analytics/pirsch.ts";
import { PLAUSIBLE_QUEUE } from "../src/analytics/plausible.ts";
import { analyticsConfigSchema } from "../src/analytics/schema.ts";
import { SEGMENT_DEFAULT_CDN } from "../src/analytics/segment.ts";
import { blumeConfigSchema } from "../src/core/schema.ts";

// Every provider adapter with the smallest valid call, in the order the docs
// list them.
const all = () => [
  adobe({ url: "https://assets.adobedtm.com/x/launch-y.min.js" }),
  amplitude({ key: "amp" }),
  clarity({ id: "abc123" }),
  clearbit({ key: "pk_1a1882" }),
  clics({ projectId: "project-id" }),
  databuddy({ clientId: "client" }),
  fathom({ site: "YSVMSDAY" }),
  googleAnalytics({ id: "G-XXXX" }),
  googleTagManager({ id: "GTM-XXXX" }),
  heap({ id: "1234567890" }),
  hightouch({ key: "wk" }),
  hotjar({ id: 1234 }),
  logrocket({ id: "org/app" }),
  mixpanel({ token: "tok" }),
  notra({ webKey: "nwk.abc" }),
  oneDollarStats(),
  pirsch({ code: "code" }),
  plausible({ domain: "docs.example.com" }),
  segment({ key: "wk" }),
];

/** The script tags `analyticsHead` emits for one adapter. */
const scripts = (adapter: ReturnType<typeof all>[number]): HeadScript[] =>
  analyticsHead([adapter]).map((node) => {
    if (node.type !== "script") {
      throw new Error("expected a script node");
    }

    return { attributes: node.attributes, content: node.content };
  });

/** The attributes on the one tag `notra()` emits. */
const notraAttributes = (options: NotraOptions): HeadScript["attributes"] => {
  const [tag] = scripts(notra(options));

  if (!tag) {
    throw new Error("expected a notra tag");
  }

  return tag.attributes;
};

/**
 * The tag `@usenotra/sdk` writes for the same options, spelled the way a
 * `HeadScript` spells it: a bare `data-hash`, and `crossorigin` in lowercase.
 */
const sdkNotraAttributes = (
  options: NotraOptions
): HeadScript["attributes"] => {
  const { crossOrigin, "data-hash": hash, ...rest } = notraScript(options);
  // Every other attribute as the SDK names it, so one it adds later shows up
  // as a difference.
  const attributes: HeadScript["attributes"] = {};

  for (const [name, value] of Object.entries(rest)) {
    if (value !== undefined) {
      attributes[name] = value;
    }
  }

  if (hash !== undefined) {
    attributes["data-hash"] = true;
  }

  if (crossOrigin !== undefined) {
    attributes.crossorigin = crossOrigin;
  }

  return attributes;
};

/** The `src` each `notra()` tag gets under `base`, in declared order. */
const notraSrcs = (base: string) =>
  analyticsHead(
    [
      notra({ src: "/notra.js", webKey: "nwk.abc" }),
      // Written with the base already.
      notra({ src: "/docs/notra.js", webKey: "nwk.abc" }),
      notra({ src: "https://cdn.example.com/notra.js", webKey: "nwk.abc" }),
    ],
    base
  ).map((node) => (node.type === "script" ? node.attributes.src : null));

/** Every branch of the tag: build, pin, fragment counting, and each way to self-host. */
const NOTRA_OPTION_CASES: NotraOptions[] = [
  { webKey: "nwk.abc" },
  { errors: true, webKey: "nwk.abc" },
  { hash: true, webKey: "nwk.abc" },
  { pinned: false, webKey: "nwk.abc" },
  { errors: true, pinned: false, webKey: "nwk.abc" },
  { integrity: "sha384-own", webKey: "nwk.abc" },
  { integrity: "sha384-own", pinned: false, webKey: "nwk.abc" },
  { api: "https://docs.example.com/collect", webKey: "nwk.abc" },
  { endpoint: "https://docs.example.com", webKey: "nwk.abc" },
  { endpoint: "https://docs.example.com//", errors: true, webKey: "nwk.abc" },
  { endpoint: "https://docs.example.com", pinned: false, webKey: "nwk.abc" },
  { api: "/collect", endpoint: "https://docs.example.com", webKey: "nwk.abc" },
  { src: "/notra.js", webKey: "nwk.abc" },
  { api: "/collect", src: "/notra.js", webKey: "nwk.abc" },
  {
    integrity: "sha384-own",
    src: "https://cdn.example.com/notra.js",
    webKey: "nwk.abc",
  },
  {
    endpoint: "https://docs.example.com",
    errors: true,
    pinned: false,
    src: "/notra.js",
    webKey: "nwk.abc",
  },
];

describe("provider adapter factories", () => {
  it("return serializable descriptors with public tokens and no runtime deps", () => {
    const adapters = all();
    // oxlint-disable-next-line unicorn/prefer-structured-clone
    expect(JSON.parse(JSON.stringify(adapters))).toEqual(adapters);
    expect(adapters.map((adapter) => adapter.kind)).toEqual([
      "adobe",
      "amplitude",
      "clarity",
      "clearbit",
      "clics",
      "databuddy",
      "fathom",
      "google-analytics",
      "google-tag-manager",
      "heap",
      "hightouch",
      "hotjar",
      "logrocket",
      "mixpanel",
      "notra",
      "one-dollar-stats",
      "pirsch",
      "plausible",
      "segment",
    ]);

    for (const adapter of adapters) {
      expect(adapter.runtimeDeps).toEqual([]);
      expect(adapter.requiredSecrets).toEqual([]);
    }
  });

  it("validate through the config schema, passthrough included", () => {
    const config = blumeConfigSchema.parse({
      analytics: [
        ...all(),
        amplitude({ key: "amp", serverZone: "EU" }),
        fathom({ site: "S", spa: "auto" }),
        mixpanel({ persistence: "localStorage", region: "eu", token: "t" }),
        databuddy({ clientId: "c", "track-web-vitals": "true" }),
        oneDollarStats({ hostname: "docs.example.com" }),
      ],
    });

    expect(config.analytics).toHaveLength(24);
    expect(config.analytics[19]?.options).toMatchObject({ serverZone: "EU" });
    expect(config.analytics[20]?.options).toMatchObject({ spa: "auto" });
    expect(config.analytics[21]?.options).toMatchObject({ region: "eu" });
    expect(config.analytics[22]?.options).toMatchObject({
      "track-web-vitals": "true",
    });
    expect(config.analytics[23]?.options).toMatchObject({
      hostname: "docs.example.com",
    });
  });

  it("reject an empty identifier on every adapter", () => {
    const empties = [
      adobe({ url: "" }),
      amplitude({ key: "" }),
      clarity({ id: "" }),
      clearbit({ key: "" }),
      clics({ projectId: "" }),
      databuddy({ clientId: "" }),
      fathom({ site: "" }),
      googleAnalytics({ id: "" }),
      googleTagManager({ id: "" }),
      heap({ id: "" }),
      hightouch({ key: "" }),
      logrocket({ id: "" }),
      mixpanel({ token: "" }),
      notra({ webKey: "" }),
      pirsch({ code: "" }),
      plausible({ domain: "" }),
      segment({ key: "" }),
    ];

    for (const adapter of empties) {
      const result = analyticsConfigSchema.safeParse([adapter]);
      expect(result.success, `${adapter.kind} should reject ""`).toBe(false);
    }
  });

  it("reject a non-string data attribute, a non-bare OneDollarStats hostname, an unknown region, and a fractional Hotjar id", () => {
    expect(
      analyticsConfigSchema.safeParse([
        { ...fathom({ site: "S" }), options: { site: "S", spa: true } },
      ]).success
    ).toBe(false);
    expect(
      analyticsConfigSchema.safeParse([
        {
          ...databuddy({ clientId: "c" }),
          options: { clientId: "c", "track-errors": true },
        },
      ]).success
    ).toBe(false);
    expect(
      analyticsConfigSchema.safeParse([
        { ...oneDollarStats(), options: { devmode: true } },
      ]).success
    ).toBe(false);

    for (const hostname of [
      "https://docs.example.com",
      "docs.example.com/guide",
      "docs.example.com?ref=x",
      "docs.example.com#top",
      "user@docs.example.com",
      "docs..example.com",
      "",
    ]) {
      expect(
        analyticsConfigSchema.safeParse([oneDollarStats({ hostname })]).success,
        `hostname ${JSON.stringify(hostname)} should be rejected`
      ).toBe(false);
    }

    for (const hostname of [
      "docs.example.com",
      "localhost:4321",
      "bücher.example",
    ]) {
      expect(
        analyticsConfigSchema.safeParse([oneDollarStats({ hostname })]).success,
        `hostname ${JSON.stringify(hostname)} should be accepted`
      ).toBe(true);
    }

    expect(
      analyticsConfigSchema.safeParse([
        { ...mixpanel({ token: "t" }), options: { region: "ap", token: "t" } },
      ]).success
    ).toBe(false);
    expect(analyticsConfigSchema.safeParse([hotjar({ id: 1.5 })]).success).toBe(
      false
    );
    expect(
      analyticsConfigSchema.safeParse([
        { ...hotjar({ id: 1 }), options: { id: 1, probe: 2 } },
      ]).success
    ).toBe(false);
  });
});

describe("provider adapter heads", () => {
  it("adobe: the async Launch embed", () => {
    expect(
      scripts(adobe({ url: "https://assets.adobedtm.com/x/launch-y.min.js" }))
    ).toEqual([
      {
        attributes: {
          async: true,
          src: "https://assets.adobedtm.com/x/launch-y.min.js",
        },
        content: null,
      },
    ]);
  });

  it("amplitude: the keyed SDK bundle and an init call with the snippet's defaults under passthrough", () => {
    const [sdk, init] = scripts(amplitude({ autocapture: false, key: "a/b" }));
    expect(sdk).toEqual({
      attributes: { src: `${AMPLITUDE_SCRIPT_ORIGIN}a%2Fb.js` },
      content: null,
    });
    expect(init?.content).toBe(
      `window.amplitude.init("a/b",${JSON.stringify({ ...AMPLITUDE_DEFAULT_INIT, autocapture: false })});`
    );
  });

  it("clarity: the tracking code with the project id", () => {
    const [tag] = scripts(clarity({ id: "abc 123" }));
    expect(tag?.attributes).toEqual({});
    expect(tag?.content).toContain('"https://www.clarity.ms/tag/"+i');
    expect(tag?.content).toContain('"clarity","script","abc%20123")');
  });

  it("clearbit: the keyed tag with its referrer policy", () => {
    expect(scripts(clearbit({ key: "pk_1a1882" }))).toEqual([
      {
        attributes: {
          referrerpolicy: "strict-origin-when-cross-origin",
          src: `${CLEARBIT_TAG_ORIGIN}pk_1a1882/tags.js`,
        },
        content: null,
      },
    ]);
  });

  it("clics: emits the documented tracker tag and presence-only flags", () => {
    expect(scripts(clics({ projectId: "project-id" }))).toEqual([
      {
        attributes: {
          "data-project-id": "project-id",
          defer: true,
          src: CLICS_SCRIPT_SRC,
        },
        content: null,
      },
    ]);

    const [tag] = scripts(
      clics({
        allowLocalhost: true,
        disableOutboundLinks: true,
        projectId: "project-id",
      })
    );

    expect(tag?.attributes["data-allow-localhost"]).toBe(true);
    expect(tag?.attributes["data-disable-outbound-links"]).toBe(true);

    const [disabled] = scripts(
      clics({
        allowLocalhost: false,
        disableOutboundLinks: false,
        projectId: "project-id",
      })
    );

    expect(disabled?.attributes["data-allow-localhost"]).toBeUndefined();
    expect(disabled?.attributes["data-disable-outbound-links"]).toBeUndefined();
    expect(
      analyticsConfigSchema.safeParse([
        {
          ...clics({ projectId: "project-id" }),
          options: { allowLocalhost: "yes", projectId: "project-id" },
        },
      ]).success
    ).toBe(false);
  });

  it("fathom: tracks history changes by default, unless spa is set", () => {
    const [tag] = scripts(fathom({ site: "YSVMSDAY" }));
    expect(tag?.attributes["data-spa"]).toBe("auto");
    const [pinned] = scripts(fathom({ site: "YSVMSDAY", spa: "history" }));
    expect(pinned?.attributes["data-spa"]).toBe("history");
  });

  it("fathom: the deferred tag with data-site and passthrough data attributes", () => {
    expect(
      scripts(fathom({ "honor-dnt": "true", site: "YSVMSDAY", spa: "auto" }))
    ).toEqual([
      {
        attributes: {
          "data-honor-dnt": "true",
          "data-site": "YSVMSDAY",
          "data-spa": "auto",
          defer: true,
          src: FATHOM_SCRIPT_SRC,
        },
        content: null,
      },
    ]);
  });

  it("google-analytics: the async loader and the bare config call", () => {
    const [loader, boot] = scripts(googleAnalytics({ id: "G-X Y" }));
    expect(loader).toEqual({
      attributes: { async: true, src: `${GOOGLE_TAG_SRC}?id=G-X%20Y` },
      content: null,
    });
    expect(boot?.content).toBe(
      'window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag("js",new Date());gtag("config","G-X Y");'
    );
  });

  it("google-analytics: passthrough parameters ride on the config call", () => {
    const [, boot] = scripts(
      googleAnalytics({ id: "G-X", send_page_view: false })
    );

    expect(boot?.content).toContain(
      'gtag("config","G-X",{"send_page_view":false});'
    );
  });

  it("google-tag-manager: the container snippet with the default and a custom data layer", () => {
    const [tag] = scripts(googleTagManager({ id: "GTM-X" }));
    expect(tag?.content).toContain(
      '(window,document,"script","dataLayer","GTM-X");'
    );
    expect(tag?.content).toContain(
      '"https://www.googletagmanager.com/gtm.js?id="+i+dl'
    );

    const [custom] = scripts(
      googleTagManager({ dataLayer: "dl", id: "GTM-X" })
    );

    expect(custom?.content).toContain('"script","dl","GTM-X");');
    // The layer is kept so `track()` pushes where the container reads.
    expect(custom?.content).toContain("w[l]=w[l]||[];w.__blumeGtmLayer=w[l];");
  });

  it("heap: the loader and heap.load, bare or with the passthrough config", () => {
    const [bare] = scripts(heap({ id: "123" }));
    expect(bare?.content).toContain('heap-"+e+".js');
    expect(bare?.content).toEndWith('heap.load("123");');
    const [configured] = scripts(heap({ id: "123", secureCookie: true }));
    expect(configured?.content).toEndWith(
      'heap.load("123",{"secureCookie":true});'
    );
  });

  it("hightouch: the loader with the default host, a custom host, and SPA pageviews", () => {
    const [tag] = scripts(hightouch({ key: "wk" }));
    expect(tag?.content).toContain(
      `e.load("wk",{"apiHost":"${HIGHTOUCH_DEFAULT_HOST}"}),e.page()`
    );
    expect(tag?.content).toContain("htevents.page();");
    expect(tag?.content).toContain("__blumeHightouchPath");

    const [custom] = scripts(
      hightouch({ host: "eu.example", key: "wk", probe: 1 })
    );

    expect(custom?.content).toContain(
      'e.load("wk",{"apiHost":"eu.example","probe":1})'
    );
  });

  it("hotjar: the tracking code with the id and the default or given version", () => {
    const [tag] = scripts(hotjar({ id: 1234 }));
    expect(tag?.content).toContain(
      `h._hjSettings={hjid:1234,hjsv:${HOTJAR_DEFAULT_VERSION}};`
    );
    const [versioned] = scripts(hotjar({ id: 1234, version: 7 }));
    expect(versioned?.content).toContain("{hjid:1234,hjsv:7}");
  });

  it("logrocket: the SDK and the guarded init, bare or with passthrough options", () => {
    const [sdk, init] = scripts(logrocket({ id: "org/app" }));
    expect(sdk).toEqual({
      attributes: { crossorigin: "anonymous", src: LOGROCKET_SCRIPT_SRC },
      content: null,
    });
    expect(init?.content).toBe(
      'window.LogRocket&&window.LogRocket.init("org/app");'
    );
    const [, configured] = scripts(logrocket({ id: "org/app", release: "1" }));
    expect(configured?.content).toBe(
      'window.LogRocket&&window.LogRocket.init("org/app",{"release":"1"});'
    );
  });

  it("mixpanel: the loader and init with the US host by default, SPA pageviews on, and the region mapped", () => {
    const [us] = scripts(mixpanel({ token: "t" }));
    expect(us?.content).toContain("window.mixpanel=b");
    expect(us?.content).toEndWith(
      `mixpanel.init("t",{"track_pageview":"url-with-path-and-query-string","api_host":"${MIXPANEL_REGION_HOSTS.us}"});`
    );
    const [eu] = scripts(mixpanel({ region: "eu", token: "t" }));
    expect(eu?.content).toContain(`"api_host":"${MIXPANEL_REGION_HOSTS.eu}"`);

    const [india] = scripts(
      mixpanel({ region: "in", token: "t", track_pageview: true })
    );

    expect(india?.content).toEndWith(
      `mixpanel.init("t",{"track_pageview":true,"api_host":"${MIXPANEL_REGION_HOSTS.in}"});`
    );

    const [raw] = scripts(
      mixpanel({ api_host: "https://mp.example.com", token: "t" })
    );

    expect(raw?.content).toContain('"api_host":"https://mp.example.com"');
  });

  it("databuddy: the async tag with data-client-id and passthrough data attributes", () => {
    expect(
      scripts(databuddy({ clientId: "abc", "track-web-vitals": "true" }))
    ).toEqual([
      {
        attributes: {
          async: true,
          crossorigin: "anonymous",
          "data-client-id": "abc",
          "data-track-web-vitals": "true",
          src: DATABUDDY_SCRIPT_SRC,
        },
        content: null,
      },
    ]);
  });

  it("one-dollar-stats: the deferred tag with passthrough data attributes", () => {
    expect(scripts(oneDollarStats())).toEqual([
      {
        attributes: { defer: true, src: ONE_DOLLAR_STATS_SCRIPT_SRC },
        content: null,
      },
    ]);
    expect(
      scripts(oneDollarStats({ autocollect: "false", hostname: "d.example" }))
    ).toEqual([
      {
        attributes: {
          "data-autocollect": "false",
          "data-hostname": "d.example",
          defer: true,
          src: ONE_DOLLAR_STATS_SCRIPT_SRC,
        },
        content: null,
      },
    ]);
  });

  it('one-dollar-stats: leaves data-hash-routing off for "false", since presence turns it on', () => {
    expect(scripts(oneDollarStats({ "hash-routing": "false" }))).toEqual([
      {
        attributes: { defer: true, src: ONE_DOLLAR_STATS_SCRIPT_SRC },
        content: null,
      },
    ]);
    expect(scripts(oneDollarStats({ "hash-routing": "true" }))).toEqual([
      {
        attributes: {
          "data-hash-routing": "true",
          defer: true,
          src: ONE_DOLLAR_STATS_SCRIPT_SRC,
        },
        content: null,
      },
    ]);
  });

  it("notra: the pinned deferred tag with its integrity hash, data-key, and beacon", () => {
    expect(scripts(notra({ webKey: "nwk.abc" }))).toEqual([
      {
        attributes: {
          crossorigin: "anonymous",
          "data-api": NOTRA_COLLECT_URL,
          "data-key": "nwk.abc",
          defer: true,
          integrity: NOTRA_SCRIPT_RELEASE.integrity,
          src: `${NOTRA_SCRIPT_ORIGIN}/${NOTRA_SCRIPT_RELEASE.file}`,
        },
        content: null,
      },
    ]);
  });

  it("notra: the errors build, fragment page views, and the unpinned file", () => {
    expect(
      notraAttributes({ errors: true, hash: true, webKey: "nwk.abc" })
    ).toMatchObject({
      "data-hash": true,
      integrity: NOTRA_SCRIPT_PLUS_RELEASE.integrity,
      src: `${NOTRA_SCRIPT_ORIGIN}/${NOTRA_SCRIPT_PLUS_RELEASE.file}`,
    });
    // Unpinned, the tag has no hash to check, so it carries no `crossorigin`.
    expect(notraAttributes({ pinned: false, webKey: "nwk.abc" })).toEqual({
      "data-api": NOTRA_COLLECT_URL,
      "data-key": "nwk.abc",
      defer: true,
      src: `${NOTRA_SCRIPT_ORIGIN}/notra.js`,
    });
  });

  it("notra: an endpoint serves the pinned file under /api/ and takes the beacon", () => {
    // No `data-api`: notra.js posts to /api/collect on the script's origin.
    expect(
      notraAttributes({
        endpoint: "https://docs.example.com/",
        webKey: "nwk.abc",
      })
    ).toEqual({
      crossorigin: "anonymous",
      "data-key": "nwk.abc",
      defer: true,
      integrity: NOTRA_SCRIPT_RELEASE.integrity,
      src: `https://docs.example.com/api/${NOTRA_SCRIPT_RELEASE.file}`,
    });
    expect(
      notraAttributes({
        endpoint: "https://docs.example.com",
        errors: true,
        pinned: false,
        webKey: "nwk.abc",
      }).src
    ).toBe("https://docs.example.com/api/notra.plus.js");
  });

  it("notra: a self-hosted src sends no data-api unless api names one", () => {
    expect(notraAttributes({ src: "/notra.js", webKey: "nwk.abc" })).toEqual({
      "data-key": "nwk.abc",
      defer: true,
      src: "/notra.js",
    });
    expect(
      notraAttributes({
        api: NOTRA_COLLECT_URL,
        integrity: "sha384-own",
        src: "/notra.js",
        webKey: "nwk.abc",
      })
    ).toEqual({
      crossorigin: "anonymous",
      "data-api": NOTRA_COLLECT_URL,
      "data-key": "nwk.abc",
      defer: true,
      integrity: "sha384-own",
      src: "/notra.js",
    });
  });

  it("notra: a root-relative src is served under the deployment base", () => {
    expect(notraSrcs("/docs/")).toEqual([
      "/docs/notra.js",
      "/docs/notra.js",
      "https://cdn.example.com/notra.js",
    ]);
    expect(notraSrcs("/")[0]).toBe("/notra.js");
  });

  it("notra: pins the builds @usenotra/sdk pins and writes the tag it writes", () => {
    // An SDK update that moves the pin fails here: copy the new file names
    // and hashes into `src/analytics/notra.ts`.
    expect(NOTRA_SCRIPT_RELEASE).toEqual(SDK_SCRIPT_RELEASE);
    expect(NOTRA_SCRIPT_PLUS_RELEASE).toEqual(SDK_SCRIPT_PLUS_RELEASE);

    for (const options of NOTRA_OPTION_CASES) {
      expect(notraAttributes(options), JSON.stringify(options)).toEqual(
        sdkNotraAttributes(options)
      );
    }
  });

  it("notra: takes exactly the options @usenotra/sdk takes", () => {
    // Typed by the SDK's option names, so one it adds or renames fails
    // typecheck here, and the schema has to take the same names to pass.
    const names: Record<keyof NotraScriptOptions, true> = {
      api: true,
      endpoint: true,
      errors: true,
      hash: true,
      integrity: true,
      pinned: true,
      src: true,
      webKey: true,
    };

    expect(Object.keys(notraOptionsSchema.shape).toSorted()).toEqual(
      Object.keys(names).toSorted()
    );
  });

  it("notra: reject a key that isn't a public web key, and an unknown option", () => {
    const message = analyticsConfigSchema.safeParse([
      notra({ webKey: "secret" }),
    ]).error?.issues[0]?.message;

    expect(message).toContain('starts with "nwk."');
    expect(
      analyticsConfigSchema.safeParse([
        {
          ...notra({ webKey: "nwk.abc" }),
          options: { key: "nwk.abc", webKey: "nwk.abc" },
        },
      ]).success
    ).toBe(false);
  });

  it("pirsch: the deferred tag with its id, data-code, and passthrough data attributes", () => {
    expect(scripts(pirsch({ code: "abc", dev: "1" }))).toEqual([
      {
        attributes: {
          "data-code": "abc",
          "data-dev": "1",
          defer: true,
          id: "pianjs",
          src: PIRSCH_SCRIPT_SRC,
        },
        content: null,
      },
    ]);
  });

  it("plausible: the deferred tag from Plausible Cloud or a self-hosted origin", () => {
    expect(
      scripts(plausible({ api: "/api/event", domain: "docs.example.com" }))
    ).toEqual([
      {
        attributes: {
          "data-api": "/api/event",
          "data-domain": "docs.example.com",
          defer: true,
          src: "https://plausible.io/js/script.js",
        },
        content: null,
      },
      // The queue stub, so a `track()` before the script lands is replayed.
      { attributes: {}, content: PLAUSIBLE_QUEUE },
    ]);

    const [hosted] = scripts(
      plausible({ domain: "d", host: "https://plausible.example.com/" })
    );

    expect(hosted?.attributes.src).toBe(
      "https://plausible.example.com/js/script.js"
    );
  });

  it("segment: the snippet with the write key, SPA pageviews, and the default CDN", () => {
    const [tag] = scripts(segment({ key: "wk" }));
    expect(tag?.content).toContain('analytics._writeKey="wk";');
    expect(tag?.content).toContain(
      `t.src="${SEGMENT_DEFAULT_CDN}/analytics.js/v1/"+encodeURIComponent(key)+"/analytics.min.js"`
    );
    expect(tag?.content).not.toContain("analytics._cdn=");
    expect(tag?.content).toContain('analytics.load("wk");analytics.page();');
    expect(tag?.content).toContain("__blumeSegmentPath");
    expect(tag?.content).toContain("analytics.page();}");
  });

  it("segment: a custom CDN is used for the script and told to the library, and load options pass through", () => {
    const [tag] = scripts(
      segment({
        cdn: "https://cdn.example.com/",
        integrations: { All: false },
        key: "wk",
      })
    );

    expect(tag?.content).toContain(
      't.src="https://cdn.example.com/analytics.js/v1/"'
    );
    expect(tag?.content).toContain('analytics._cdn="https://cdn.example.com";');
    expect(tag?.content).toContain(
      'analytics.load("wk",{"integrations":{"All":false}});'
    );
  });

  it("escape < in every inline identifier so an option can't close the script", () => {
    const hostile = "</script>";

    const inline = [
      amplitude({ key: hostile }),
      clarity({ id: hostile }),
      googleAnalytics({ id: hostile }),
      googleTagManager({ id: hostile }),
      heap({ id: hostile }),
      hightouch({ key: hostile }),
      logrocket({ id: hostile }),
      mixpanel({ token: hostile }),
      segment({ key: hostile }),
    ];

    for (const adapter of inline) {
      for (const tag of scripts(adapter)) {
        expect(tag.content ?? "", adapter.kind).not.toContain("</script>");
      }
    }
  });

  it("keep a two-tag provider's tags together, in declared order", () => {
    const nodes = analyticsHead([
      plausible({ domain: "d" }),
      googleAnalytics({ id: "G-X" }),
      pirsch({ code: "c" }),
    ]);

    expect(
      nodes.map((node) =>
        node.type === "script" ? (node.attributes.src ?? "inline") : node.type
      )
    ).toEqual([
      "https://plausible.io/js/script.js",
      "inline",
      `${GOOGLE_TAG_SRC}?id=G-X`,
      "inline",
      PIRSCH_SCRIPT_SRC,
    ]);
  });
});
