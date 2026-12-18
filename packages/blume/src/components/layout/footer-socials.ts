import {
  siBluesky,
  siDiscord,
  siFacebook,
  siInstagram,
  siMedium,
  siReddit,
  siTelegram,
  siThreads,
  siYcombinator,
  siYoutube,
} from "simple-icons";

import type { FooterSocial } from "../../core/footer.ts";
import { GITHUB_PATH, GITHUB_VIEWBOX } from "../github-mark.ts";

/**
 * How a `footer.socials` platform is shown: its name, for the link's label,
 * and either a filled brand mark or a Lucide icon.
 */
export interface SocialIcon {
  label: string;
  /** A Lucide icon name, where simple-icons carries no mark for the brand. */
  icon?: string;
  /** A filled path. Simple Icons uses a 24×24 viewBox. */
  path?: string;
  viewBox?: string;
}

/**
 * Each platform's icon. Most marks come from Simple Icons. LinkedIn and
 * Slack had theirs removed there at the brands' request, so they take
 * Lucide's glyphs, as do the generic website and podcast links.
 */
export const SOCIAL_ICONS: Record<FooterSocial, SocialIcon> = {
  bluesky: { label: "Bluesky", path: siBluesky.path },
  discord: { label: "Discord", path: siDiscord.path },
  facebook: { label: "Facebook", path: siFacebook.path },
  github: { label: "GitHub", path: GITHUB_PATH, viewBox: GITHUB_VIEWBOX },
  "hacker-news": { label: "Hacker News", path: siYcombinator.path },
  instagram: { label: "Instagram", path: siInstagram.path },
  linkedin: { icon: "linkedin", label: "LinkedIn" },
  medium: { label: "Medium", path: siMedium.path },
  podcast: { icon: "podcast", label: "Podcast" },
  reddit: { label: "Reddit", path: siReddit.path },
  slack: { icon: "slack", label: "Slack" },
  telegram: { label: "Telegram", path: siTelegram.path },
  threads: { label: "Threads", path: siThreads.path },
  website: { icon: "globe", label: "Website" },
  // X’s logo from docs.x.com, in its original coordinate system.
  x: {
    label: "X",
    path: "M714.163 519.284L1160.89 0H1055.03L667.137 450.887L357.328 0H0L468.492 681.821L0 1226.37H105.866L515.491 750.218L842.672 1226.37H1200L714.137 519.284H714.163ZM569.165 687.828L521.697 619.934L144.011 79.6944H306.615L611.412 515.685L658.88 583.579L1055.08 1150.3H892.476L569.165 687.854V687.828Z",
    viewBox: "0 0 1200 1227",
  },
  youtube: { label: "YouTube", path: siYoutube.path },
};

/** A configured social link, with the icon it's shown by. */
export interface FooterSocialLink extends SocialIcon {
  href: string;
}

const isFooterSocial = (key: string): key is FooterSocial =>
  Object.hasOwn(SOCIAL_ICONS, key);

/** The site's repository, as the footer links it. */
export interface FooterRepoLink {
  href: string;
  /** Its accessible name, in the page's language ("GitHub repository"). */
  label: string;
}

/**
 * The footer's social links, in the order written, each with its icon. The
 * footer is the only place the site links its repository, so `repo` (from
 * `github` in the config) leads as the GitHub link, unless `socials.github`
 * names one itself.
 */
export const footerSocialLinks = (
  socials: Partial<Record<FooterSocial, string>>,
  repo?: FooterRepoLink | null
): FooterSocialLink[] => {
  const links = Object.entries(socials).flatMap(([platform, href]) =>
    isFooterSocial(platform) && href
      ? [{ ...SOCIAL_ICONS[platform], href }]
      : []
  );

  return repo && !socials.github
    ? [{ ...SOCIAL_ICONS.github, ...repo }, ...links]
    : links;
};
