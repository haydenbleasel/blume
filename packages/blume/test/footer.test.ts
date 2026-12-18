import { describe, expect, it } from "bun:test";

import {
  footerSocialLinks,
  SOCIAL_ICONS,
} from "../src/components/layout/footer-socials.ts";
import { FOOTER_SOCIALS } from "../src/core/footer.ts";
import { blumeConfigSchema } from "../src/core/schema.ts";

/**
 * The site footer (`footer` in blume.config.ts): a row of links and social
 * profile icons, validated by the schema and rendered by `SiteFooter.astro`
 * from the links `footerSocialLinks` resolves.
 */

/** A footer link as written. */
interface LinkInput {
  href: string;
  label: string;
}

/** A footer as written, valid or not: a Mintlify-style column isn't. */
interface FooterInput {
  links?: (LinkInput | { items: LinkInput[]; label: string })[];
  socials?: Record<string, string>;
}

/** The config paths a footer fails validation at, with their messages. */
const footerIssues = (footer: FooterInput): string[] => {
  const result = blumeConfigSchema.safeParse({ footer });

  return result.success
    ? []
    : result.error.issues.map(
        (issue) => `${issue.path.join(".")}: ${issue.message}`
      );
};

describe("the footer config", () => {
  it("takes socials and a row of links, and leaves the footer off when unset", () => {
    const { footer } = blumeConfigSchema.parse({
      footer: {
        links: [
          { href: "/docs", label: "Docs" },
          {
            href: "https://acme.dev/blog",
            label: { en: "Blog", fr: "Blogue" },
          },
        ],
        socials: { github: "https://github.com/acme", x: "https://x.com/acme" },
      },
    });

    expect(footer?.links).toHaveLength(2);
    expect(blumeConfigSchema.parse({ footer: {} }).footer).toEqual({
      links: [],
      socials: {},
    });
    expect(blumeConfigSchema.parse({}).footer).toBeUndefined();
  });

  it("takes a copyright line, plain or per locale", () => {
    expect(
      blumeConfigSchema.parse({ footer: { copyright: "© 2026 Acme, Inc." } })
        .footer
    ).toEqual({ copyright: "© 2026 Acme, Inc.", links: [], socials: {} });
    expect(
      blumeConfigSchema.parse({
        footer: { copyright: { en: "© Acme", fr: "© Acme SA" } },
      }).footer?.copyright
    ).toEqual({ en: "© Acme", fr: "© Acme SA" });
    expect(
      blumeConfigSchema.safeParse({ footer: { copyright: {} } }).success
    ).toBe(false);
  });

  it("rejects an unknown platform, and a column of links", () => {
    expect(footerIssues({ socials: { twitter: "https://x.com/a" } })).toEqual([
      'footer.socials: Unrecognized key: "twitter"',
    ]);
    // Links are one row: a Mintlify-style column doesn't fit.
    expect(
      footerIssues({
        links: [{ items: [{ href: "/a", label: "A" }], label: "Product" }],
      })
    ).toContain('footer.links.0: Unrecognized key: "items"');
  });
});

describe(footerSocialLinks, () => {
  it("keeps the order written, each with its label and icon", () => {
    expect(
      // Built from entries: an object literal's keys would be sorted by the
      // formatter, and the order written is what's under test.
      footerSocialLinks(
        Object.fromEntries([
          ["x", "https://x.com/acme"],
          ["linkedin", "https://linkedin.com/company/acme"],
          ["github", "https://github.com/acme"],
        ])
      )
    ).toEqual([
      {
        href: "https://x.com/acme",
        label: "X",
        path: SOCIAL_ICONS.x.path,
        viewBox: "0 0 1200 1227",
      },
      {
        href: "https://linkedin.com/company/acme",
        icon: "linkedin",
        label: "LinkedIn",
      },
      {
        href: "https://github.com/acme",
        label: "GitHub",
        path: SOCIAL_ICONS.github.path,
        viewBox: "0 0 98 96",
      },
    ]);
  });

  it("leads with the site's repository, unless a GitHub link is set", () => {
    const repo = { href: "https://github.com/acme/docs", label: "Repository" };
    expect(footerSocialLinks({ x: "https://x.com/acme" }, repo)).toEqual([
      { ...repo, path: SOCIAL_ICONS.github.path, viewBox: "0 0 98 96" },
      {
        href: "https://x.com/acme",
        label: "X",
        path: SOCIAL_ICONS.x.path,
        viewBox: "0 0 1200 1227",
      },
    ]);
    expect(
      footerSocialLinks({ github: "https://github.com/acme" }, repo)
    ).toEqual([
      {
        href: "https://github.com/acme",
        label: "GitHub",
        path: SOCIAL_ICONS.github.path,
        viewBox: "0 0 98 96",
      },
    ]);
    expect(footerSocialLinks({}, null)).toEqual([]);
  });

  it("skips an empty URL", () => {
    expect(footerSocialLinks({ github: "" })).toEqual([]);
  });

  it("has an icon for every platform", () => {
    for (const platform of FOOTER_SOCIALS) {
      const icon = SOCIAL_ICONS[platform];
      expect(Boolean(icon.path ?? icon.icon)).toBe(true);
    }
  });
});
