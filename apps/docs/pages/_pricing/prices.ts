import { hostLogos } from "../_home/host-logos.ts";
// Prices for the /pricing page: what running Blume costs on your own host and
// model provider, beside Mintlify, the hosted platform the compare pages set
// Blume against. Every third-party number comes from that vendor's own page as
// of the dates below (listed in `sources`), so re-verify before editing. The
// calculator's math lives here too, and ships to the browser as source
// (`estimateSource`), so the rendered page and the sliders agree.

/** When the third-party prices were last verified. */
export const checked = "September 26, 2026";
export const mintlifyChecked = "December 17, 2026";

export const prices = {
  /** Tokens one assistant answer spends: the grounding excerpts, one search, one page read, and the reply. */
  answer: { inputTokens: 14_000, outputTokens: 1000 },
  cloudflare: {
    freeRequestsPerDay: 100_000,
    paidBase: 5,
    paidIncludedRequests: 10_000_000,
    paidPerMillion: 0.3,
  },
  mintlify: {
    creditsIncluded: 10_000,
    creditsPerAnswer: 25,
    creditsPerNarration: 50,
    freeEditors: 5,
    overagePerCredit: 0.01,
    packs: [
      { credits: 15_000, price: 145 },
      { credits: 40_000, price: 370 },
      { credits: 90_000, price: 800 },
    ],
    proAnnual: 450,
    proMonthly: 540,
    starterAnnual: 150,
    starterEditors: 10,
    starterMonthly: 180,
  },
  /** The assistant's model, at its Vercel AI Gateway list price in dollars per million tokens. */
  model: { id: "openai/gpt-6-luna", input: 0.1, output: 0.5 },
  /** Generated voices: a 1,000-word page is about 6,000 characters of prose. */
  narration: {
    charsPerPage: 6000,
    model: "openai/tts-1-hd",
    perMillionChars: 30,
  },
};

export type Prices = typeof prices;

export interface PricingInput {
  /** Assistant answers a month. */
  answers: number;
  editors: number;
  mcp: boolean;
  /** Pages whose narration is generated a month, new or changed. */
  narrated: number;
  /** Page views a month. */
  views: number;
}

export interface ReceiptLine {
  amount: string;
  label: string;
  note: string;
}

export interface Receipt {
  lines: ReceiptLine[];
  total: string;
  yearly: string;
}

export interface Estimate {
  blume: Receipt;
  /** One sentence on which bill is lower, and by how much a year. */
  difference: string;
  mintlify: Receipt;
}

const cents = (n: number): number => Math.round(n * 100) / 100;

const count = (n: number): string => n.toLocaleString("en-US");

const money = (n: number): string => {
  const whole = Number.isInteger(n) || n >= 1000;

  return `$${n.toLocaleString("en-US", {
    maximumFractionDigits: whole ? 0 : 2,
    minimumFractionDigits: whole ? 0 : 2,
  })}`;
};

interface Bill {
  lines: ReceiptLine[];
  total: number;
}

const receipt = (bill: Bill): Receipt => ({
  lines: bill.lines,
  total: money(bill.total),
  yearly: money(cents(bill.total * 12)),
});

/**
 * Choose the lowest eligible plan at annual rates. Reader-facing assistant
 * answers and narration both require Pro, regardless of editor count.
 */
const mintlifyBill = (input: PricingInput, p: Prices): Bill => {
  const m = p.mintlify;

  const hosting = {
    amount: "Included",
    label: "Hosting and search",
    note: input.mcp ? "MCP server included" : "",
  };

  const credits =
    input.answers * m.creditsPerAnswer + input.narrated * m.creditsPerNarration;

  if (input.editors <= m.starterEditors && credits === 0) {
    const free = input.editors <= m.freeEditors;
    const total = free ? 0 : m.starterAnnual;

    const plan = {
      amount: money(total),
      label: free ? "Free plan" : "Starter plan",
      note: free
        ? `Up to ${m.freeEditors} editors`
        : `Up to ${m.starterEditors} editors, billed annually (${money(m.starterMonthly)} month to month)`,
    };

    return { lines: [plan, hosting], total };
  }

  const extra = Math.max(0, credits - m.creditsIncluded);

  let cover = {
    cost: cents(extra * m.overagePerCredit),
    note: `${count(extra)} at $0.01 each`,
  };

  for (const pack of m.packs) {
    const rest = Math.max(0, extra - pack.credits);
    const cost = cents(pack.price + rest * m.overagePerCredit);

    if (cost < cover.cost) {
      const overage = rest > 0 ? ` + ${count(rest)} at $0.01` : "";
      cover = { cost, note: `${count(pack.credits)}-credit add-on${overage}` };
    }
  }

  const lines = [
    {
      amount: money(m.proAnnual),
      label: "Pro plan",
      note: `Unlimited editors, billed annually (${money(m.proMonthly)} month to month)`,
    },
  ];

  if (credits > 0) {
    const used = `${count(credits)} used, ${count(m.creditsIncluded)} included`;
    lines.push({
      amount: extra > 0 ? money(cover.cost) : "Included",
      label: "AI credits",
      note: extra > 0 ? `${used}; ${cover.note}` : used,
    });
  }

  lines.push(hosting);

  return { lines, total: cents(m.proAnnual + cover.cost) };
};

interface Hosting {
  amount: number;
  note: string;
}

/**
 * Cloudflare, where static files are free. The assistant or MCP server makes
 * it a server build, whose Worker answers page views too, so those count
 * against the free plan's daily requests.
 */
const cloudflareHosting = (input: PricingInput, p: Prices): Hosting => {
  const c = p.cloudflare;
  const requests = input.views + input.answers;

  if (!(input.mcp || input.answers > 0)) {
    return { amount: 0, note: "Static files, with unlimited requests" };
  }

  if (requests <= c.freeRequestsPerDay * 30) {
    return {
      amount: 0,
      note: "Workers free plan, up to 100,000 requests a day",
    };
  }

  const over = Math.max(0, requests - c.paidIncludedRequests);

  return {
    amount: cents(c.paidBase + (over / 1_000_000) * c.paidPerMillion),
    note: "Workers Paid: 10 million requests, then $0.30 a million",
  };
};

/** Blume's bill: the host, plus what the model provider charges for the assistant and generated narration. */
const blumeBill = (input: PricingInput, p: Prices): Bill => {
  const hosting = cloudflareHosting(input, p);
  const editors = `${count(input.editors)} ${input.editors === 1 ? "editor" : "editors"}`;

  const lines = [
    { amount: "$0", label: "Blume", note: `MIT license, ${editors} in Git` },
    {
      amount: money(hosting.amount),
      label: "Hosting on Cloudflare",
      note: hosting.note,
    },
  ];

  let total = hosting.amount;

  if (input.answers > 0) {
    const perThousand =
      (p.answer.inputTokens * p.model.input +
        p.answer.outputTokens * p.model.output) /
      1000;

    const cost = cents((input.answers * perThousand) / 1000);
    total += cost;
    lines.push({
      amount: money(cost),
      label: "Assistant",
      note: `${count(input.answers)} answers on ${p.model.id}, about ${money(cents(perThousand))} per 1,000`,
    });
  }

  if (input.narrated > 0) {
    const n = p.narration;

    const cost = cents(
      (input.narrated * n.charsPerPage * n.perMillionChars) / 1_000_000
    );

    total += cost;
    lines.push({
      amount: money(cost),
      label: "Narration",
      note: `${count(input.narrated)} pages on ${n.model}, or $0 with browser voices`,
    });
  }

  lines.push({
    amount: "$0",
    label: input.mcp ? "Search and MCP server" : "Search",
    note: "Built into your site",
  });

  return { lines, total: cents(total) };
};

/** Both monthly bills for one team, itemized, and the yearly difference. */
export const estimate = (input: PricingInput, p: Prices): Estimate => {
  const blume = blumeBill(input, p);
  const mintlify = mintlifyBill(input, p);
  const gap = money(cents(Math.abs(mintlify.total - blume.total) * 12));
  let difference = "The same price: at this size, both are free.";

  if (blume.total < mintlify.total) {
    difference = `Blume costs ${gap} less a year.`;
  } else if (blume.total > mintlify.total) {
    difference = `Mintlify costs ${gap} less a year.`;
  }

  return {
    blume: receipt(blume),
    difference,
    mintlify: receipt(mintlify),
  };
};

/**
 * `estimate` and every function it calls, as source for the calculator's
 * inline script, so the page and the browser run one implementation. Each is
 * inlined as `toString()` gives it, so keep their bodies free of comments and
 * of anything but their arguments, built-ins, and each other.
 */
export const estimateSource = Object.entries({
  blumeBill,
  cents,
  cloudflareHosting,
  count,
  estimate,
  mintlifyBill,
  money,
  receipt,
})
  .map(([name, fn]) => `const ${name}=${fn.toString()};`)
  .join("");

/** The inputs a slider sets: the numeric ones. */
export type FieldKey = "answers" | "editors" | "narrated" | "views";

export interface Field {
  key: FieldKey;
  label: string;
  steps: number[];
}

/** The calculator's sliders: each position is one step, so the scales can grow unevenly. */
export const fields: Field[] = [
  {
    key: "editors",
    label: "Editors",
    steps: [1, 2, 3, 5, 8, 10, 15, 20, 30, 50, 100],
  },
  {
    key: "views",
    label: "Page views a month",
    steps: [
      5000, 10_000, 25_000, 50_000, 100_000, 250_000, 500_000, 1_000_000,
      2_500_000, 5_000_000, 10_000_000,
    ],
  },
  {
    key: "answers",
    label: "Assistant answers a month",
    steps: [0, 100, 250, 500, 1000, 2500, 5000, 10_000, 25_000],
  },
  {
    key: "narrated",
    label: "Pages narrated a month",
    steps: [0, 10, 25, 50, 100, 250, 500],
  },
];

/** Starting points for the calculator; the middle one is what the page renders. */
export const presets: {
  id: string;
  input: PricingInput;
  label: string;
}[] = [
  {
    id: "open-source",
    input: {
      answers: 0,
      editors: 3,
      mcp: true,
      narrated: 0,
      views: 25_000,
    },
    label: "Open-source project",
  },
  {
    id: "startup",
    input: {
      answers: 1000,
      editors: 10,
      mcp: true,
      narrated: 25,
      views: 100_000,
    },
    label: "Startup",
  },
  {
    id: "growing",
    input: {
      answers: 10_000,
      editors: 30,
      mcp: true,
      narrated: 100,
      views: 1_000_000,
    },
    label: "Growing company",
  },
];

/** The pages each price was checked against. */
export const sources = [
  { href: "https://www.mintlify.com/pricing", label: "Mintlify pricing" },
  {
    href: "https://www.mintlify.com/docs/credits",
    label: "Mintlify AI credits",
  },
  {
    href: "https://developers.cloudflare.com/workers/platform/pricing/",
    label: "Cloudflare Workers",
  },
  { href: "https://vercel.com/pricing", label: "Vercel" },
  { href: "https://www.netlify.com/pricing/", label: "Netlify" },
  {
    href: "https://docs.github.com/en/pages/getting-started-with-github-pages/about-github-pages",
    label: "GitHub Pages",
  },
  {
    href: "https://vercel.com/ai-gateway/models",
    label: "Vercel AI Gateway models",
  },
];

const { mintlify } = prices;
export const mintlifyPlans = `Free for up to ${mintlify.freeEditors} editors. With annual billing, Starter costs ${money(mintlify.starterAnnual)} a month for up to ${mintlify.starterEditors} editors and Pro costs ${money(mintlify.proAnnual)} a month for unlimited editors.`;

/**
 * Feature by feature: what each costs on Blume, then on Mintlify. Strings may
 * mark code spans with backticks (rendered by `inlineCode`).
 */
export const costs: { blume: string; label: string; them: string }[] = [
  {
    blume: "One plan with everything, free under the MIT license",
    label: "Plans",
    them: `${mintlifyPlans} Monthly billing costs ${money(mintlify.starterMonthly)} for Starter or ${money(mintlify.proMonthly)} for Pro. Enterprise pricing is available on request.`,
  },
  {
    blume: "Unlimited: anyone with access to your repo",
    label: "Editors",
    them: `${mintlify.freeEditors} on Free, ${mintlify.starterEditors} on Starter, unlimited on Pro and Enterprise`,
  },
  {
    blume:
      "$0 as static files on Cloudflare or GitHub Pages; otherwise your host's price",
    label: "Hosting and custom domain",
    them: "Included on every plan",
  },
  {
    blume:
      "$0: a local index built into the site, or a hosted provider by adapter",
    label: "Search",
    them: "Included",
  },
  {
    blume:
      "$0 on Cloudflare Workers' free plan, up to 100,000 requests a day; $5 a month for 10 million",
    label: "MCP server",
    them: "Included on every plan",
  },
  {
    blume:
      "Your provider's token price for the model you choose: about $1.90 per 1,000 answers on `openai/gpt-6-luna`",
    label: "AI assistant",
    them: "Pro and up: 25 credits an answer ($0.25 at overage), so 10,000 monthly credits cover 400 answers; questions it can't answer are free",
  },
  {
    blume:
      "$0 with browser voices; generated voices cost about $0.18 for a 1,000-word page on `openai/tts-1-hd`, and a rebuild pays only for changed sentences",
    label: "Narration",
    them: "Pro and Enterprise charge 50 credits ($0.50 at overage) each time Mintlify generates a page's audio",
  },
  {
    blume:
      "`blume validate` and `blume audit` run in CI for $0; `blume translate` and the update-docs skill run on your coding agent's plan",
    label: "Docs maintenance",
    them: "Automations: 250 credits ($2.50 at overage) for each run that changes your docs",
  },
  {
    blume:
      "Nothing to buy: your provider bills what you use, and rate limiting caps each reader",
    label: "More AI usage",
    them: "Add-ons of 15,000 credits for $145, 40,000 for $370, or 90,000 for $800 a month; overage at $0.01 a credit, off by default",
  },
  {
    blume:
      "Your host's access protection, such as Cloudflare Access or Vercel Deployment Protection",
    label: "Private docs",
    them: "Reader authentication on every plan; SSO, SCIM, and RBAC on Enterprise",
  },
  {
    blume: "Your own provider by adapter; Cloudflare Web Analytics is free",
    label: "Analytics",
    them: "A built-in dashboard",
  },
];

/** Where a Blume site can run and what each host charges. */
export const hosts: {
  free: string;
  logo: { src: string; dark?: string };
  name: string;
  paid: string;
}[] = [
  {
    free: "Unlimited requests to static files, and 100,000 Worker requests a day for the assistant and MCP server",
    logo: hostLogos.cloudflare,
    name: "Cloudflare",
    paid: "Workers Paid: $5 a month for 10 million requests, then $0.30 a million",
  },
  {
    free: "Hobby, for personal and non-commercial projects",
    logo: hostLogos.vercel,
    name: "Vercel",
    paid: "Pro: $20 a month per developer seat, with $20 of usage included",
  },
  {
    free: "300 credits a month; a production deploy uses 15, and a GB of bandwidth 20",
    logo: hostLogos.netlify,
    name: "Netlify",
    paid: "Personal: $9 a month for 1,000 credits. Pro: $20 a month for 3,000",
  },
  {
    free: "Public repositories, static builds only, with a soft limit of 100 GB of bandwidth a month",
    logo: hostLogos.github,
    name: "GitHub Pages",
    paid: "Private repositories, on GitHub Pro, Team, or Enterprise",
  },
];

/** Questions answered at the foot of the page, also emitted as FAQPage JSON-LD. */
export const faq: { answer: string; question: string }[] = [
  {
    answer:
      "Yes. Blume is open source under the MIT license, with no paid tier, seats, or usage limits, and no account to sign up for. You pay only for your host and, if you turn on AI features, your model provider.",
    question: "Is Blume really free?",
  },
  {
    answer:
      "No. You deploy the output of `blume build` to Cloudflare, Vercel, Netlify, GitHub Pages, any static host, or a Node server. Optional features such as analytics and the assistant connect to the providers you configure.",
    question: "Is there a hosted version of Blume?",
  },
  {
    answer:
      "Not for most docs. A static build covers pages, search, llms.txt, Markdown mirrors, and Open Graph images. The assistant and the MCP server need a server build, which you get by naming your host's adapter in `blume.config.ts`.",
    question: "Do I need a server?",
  },
  {
    answer:
      "Your model provider's token price. Each answer sends the most relevant pages of your docs to the model, which comes to about $1.90 per 1,000 answers on `openai/gpt-6-luna`. A larger model costs more per answer, and you choose which one. Rate limiting is on by default, at 30 questions per reader every 10 minutes, which stops one script from running up the bill. It limits each address, not your total spend, so add the assistant's bot check to stop a script that spreads its requests across many addresses.",
    question: "What does the assistant cost to run?",
  },
  {
    answer:
      "A browser editor, a hosted analytics dashboard, and a vendor to call. With Blume, pages live in your Git repo, analytics go to the provider you choose, and support is GitHub issues. Someone on your team owns the deploy and upgrades the `blume` package.",
    question: "What do I give up by not paying for a platform?",
  },
  {
    answer:
      "[Sponsor the project on GitHub](https://github.com/sponsors/haydenbleasel), report issues, or send a pull request. Blume stays free either way.",
    question: "How can I support Blume?",
  },
];

/** Where sponsorships go: the maintainer's GitHub Sponsors page. */
export const sponsorUrl = "https://github.com/sponsors/haydenbleasel";

/**
 * The GitHub Sponsors tiers, as that page lists them as of `checked`, so
 * re-verify there before editing. Every tier but the first is monthly.
 */
export const sponsorTiers: { perk: string; price: string }[] = [
  { perk: "Choose your own amount, monthly or one-time", price: "Any amount" },
  { perk: "A Sponsor badge on your GitHub profile", price: "$5" },
  { perk: "Your logo or name in the project's README", price: "$25" },
  { perk: "Your logo or name on the project's website", price: "$100" },
  { perk: "Your logo or name on every project website", price: "$250" },
  { perk: "Help and support in your company's chat", price: "$1,000" },
];
