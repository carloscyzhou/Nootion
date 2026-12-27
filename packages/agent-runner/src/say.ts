const chinese = () => /^zh/i.test(process.env.LC_ALL || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale);

/** What the terminal is told, in Chinese or English. */
export const say = (zh: string, en: string) => (chinese() ? zh : en);
