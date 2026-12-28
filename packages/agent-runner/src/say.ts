/** The language of the agent's person, as Nootion knows it; until then that of the computer. */
let language = "";
export const speak = (locale: string | undefined) => {
  if (locale) language = locale;
};

// A service started by the system often knows no language of its own.
const chinese = () => /^zh/i.test(language || process.env.LC_ALL || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale);

/** What people are told, in Chinese or English. */
export const say = (zh: string, en: string) => (chinese() ? zh : en);
