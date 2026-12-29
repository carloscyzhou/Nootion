/** Stands for what was taken out. */
const GONE = "[REDACTED]";
/** Longer than this isn't looked through: only its beginning is kept. */
const LOOKED_AT = 100_000;

// Everywhere at most so many characters: a long answer without spaces must not take long to look through.
const SECRET_NAME = String.raw`[\w-]{0,40}(?:token|secret|passw(?:or)?d|passphrase|pwd|api[_-]?key|private[_-]?key|access[_-]?key|credential|cookie|authorization)[\w-]{0,40}`;

const RULES: [RegExp, string][] = [
  // Colours of a terminal.
  [/\u001b\[[\d;]*[A-Za-z]/g, ""],
  [/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*-----|$)/g, GONE],
  // A link that signs someone in is a key by itself.
  [/(https?:\/\/[^\s/"'<>`\\]{1,200})\/[^\s"'<>`\\]{0,500}(?:oauth|authorize|signin|login|sso|device|magic|reset|invite|verify)[^\s"'<>`\\]*/gi, `$1/${GONE}`],
  [/([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/@"'<>]+@/gi, `$1${GONE}@`],
  [/([?&#](?:code|state|sig|signature|key|auth|session|[\w-]{0,40}(?:token|secret|code_challenge|api_key))=)[^&\s"'`<>]+/gi, `$1${GONE}`],
  [/\b((?:Bearer|Basic)\s+)[^\s"'`\\]+/gi, `$1${GONE}`],
  [/\b(nta_|nt_|sk-ant-|sk-proj-|sk-|cp_mcp_|gh[opsur]_|github_pat_|glpat-|npm_|xox[a-z]-|AKIA|ASIA|AIza|ya29\.)[A-Za-z0-9._/+-]{6,}/g, `$1${GONE}`],
  [/\beyJ[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?/g, GONE],
  [/\b((?:user|device|verification|one-time|login)[ _-]code\s*[:=]?\s+)[A-Z0-9]{3,}(?:-[A-Z0-9]{3,})?\b/gi, `$1${GONE}`],
  // --password x, -u name:password
  [new RegExp(String.raw`(--${SECRET_NAME}(?:\s+|=))(?!\[RED)("[^"\n]*"|'[^'\n]*'|[^\s"']+)`, "gi"), `$1${GONE}`],
  [/(\s(?:-u|--user)(?:\s+|=)["']?[^\s:"']+:)[^\s"']+/g, `$1${GONE}`],
  // NAME=x, name: x, "name": "x"
  [new RegExp(String.raw`((?<![\w-])${SECRET_NAME}\\?["']?\s*[:=]\s*)(?!["']?(?:Bearer |Basic )?\[RED)(\\?"(?:[^"\\\n]|\\.)*"?|'[^'\n]*'?|[^\s"',;}]+)`, "gi"), `$1${GONE}`],
];

/** A text without what may let someone in: keys, passwords, links to sign in. Rather a word too many than one too few. */
export const redactSecrets = (text: string): string => RULES.reduce((s, [what, by]) => s.replace(what, by), text.slice(0, LOOKED_AT));

const SECRET_FILE = /(?:^|[\s/"'=@])(?:\.env(?:\.[\w-]+)?|\.netrc|\.npmrc|\.pgpass|\.git-credentials|id_(?:rsa|ed25519|ecdsa)|auth\.json|[\w.-]*credentials?(?:\.[\w-]+)?|[\w.-]+\.(?:pem|p12|pfx|key))(?=$|[\s"';|&)<>])/i;
const SECRET_COMMAND = /(?:^|[\s;|&(])(?:printenv|env\s*(?:$|[|;&>])|security\s+find-|gh\s+auth\s+(?:token|status)|op\s+read|pass\s+show|vault\s+(?:read|kv))/i;
/** Whether what a tool answers is a secret as a whole, by the file or the command it was given. */
export const readsSecrets = (input: string): boolean => SECRET_FILE.test(input) || SECRET_COMMAND.test(input);

/** At most so many characters, cut in the middle: how it began and how it ended says most. */
export function middleCut(text: string, max: number): string {
  if (text.length <= max) return text;
  const [head, tail] = [Math.floor(max * 0.6), Math.floor(max * 0.4) - 5];
  return `${text.slice(0, head).trimEnd()}\n…\n${text.slice(text.length - tail).trimStart()}`;
}
