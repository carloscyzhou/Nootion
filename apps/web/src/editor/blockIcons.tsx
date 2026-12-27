import type { ReactNode } from "react";

/**
 * The icons of blocks in menus: thin lines on a 20px square, without a box around them. The letters (text, headings)
 * are drawn here, the others are Lucide's, thinned by the menus (`nt-icons` in index.css).
 */
const Svg = ({ children }: { children: ReactNode }) => (
  <svg width={20} height={20} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {children}
  </svg>
);

const DIGITS = {
  1: "M14.4 11.1 16.2 9.9V15.5",
  2: "M14 11.3a1.75 1.75 0 1 1 3.2 1L14 15.5h3.5",
  3: "M14 9.9h3.3l-1.9 2.2a1.75 1.75 0 1 1-1.6 2.6",
} as const;

export const TextIcon = () => (
  <Svg>
    <path d="M4.5 6.6V4.5h11v2.1M10 4.5v11M7.9 15.5h4.2" />
  </Svg>
);

export const HeadingIcon = ({ level }: { level: 1 | 2 | 3 }) => (
  <Svg>
    <path d="M3 4.5v11M11 4.5v11M3 10h8" />
    <path d={DIGITS[level]} />
  </Svg>
);

/** A heading that folds: a small triangle before its letter. */
export const ToggleHeadingIcon = ({ level }: { level: 1 | 2 | 3 }) => (
  <Svg>
    <path d="M1.5 7.6 4.2 10l-2.7 2.4z" fill="currentColor" strokeWidth={1} />
    <path d="M6.4 5.5v9M11.8 5.5v9M6.4 10h5.4" />
    <path d={DIGITS[level]} />
  </Svg>
);

/** A folded block: the triangle, and lines. */
export const ToggleIcon = () => (
  <Svg>
    <path d="M3 4.2 6.2 6.5 3 8.8z" fill="currentColor" strokeWidth={1} />
    <path d="M9 6.5h8M9 10.5h8M9 14.5h5" />
  </Svg>
);
