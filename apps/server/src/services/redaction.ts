import { eq } from "drizzle-orm";
import safeRegex from "safe-regex2";
import { db, sqlClient } from "../db.js";
import { redactionRules } from "../schema.js";
import { archiveCredentialPattern } from "./archive-credentials.js";

type Replacement = string | ((match: string, ...groups: string[]) => string);
type RedactionPattern = readonly [RegExp, Replacement];

export type CompiledCustomRedactionRule = {
  pattern: RegExp;
  replacement: string;
};

export type RedactionResult = {
  text: string;
  replacements: number;
};

export type SequenceRedactionResult = {
  texts: string[];
  replacements: number;
};

export type SecurityRuleTemplate = {
  name: string;
  pattern: string;
  replacement: string;
};

export const SECURITY_RULE_PACK: readonly SecurityRuleTemplate[] = [
  {
    name: "密码与密钥赋值",
    pattern:
      String.raw`(?:password|passwd|pwd|passphrase|密码|口令|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)\s*(?::|=|is|是|为)\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;，；&#]+)`,
    replacement: "[SECRET_ASSIGNMENT]",
  },
  {
    name: "Authorization 请求头",
    pattern: String.raw`authorization\s*:\s*[^\r\n]+`,
    replacement: "[AUTHORIZATION]",
  },
  {
    name: "数据库连接地址",
    pattern:
      String.raw`(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?|mssql):\/\/[^\s"'<>]+`,
    replacement: "[DATABASE_URL]",
  },
  {
    name: "SSH/SFTP 登录命令",
    pattern:
      String.raw`(?:ssh|sftp)\s+[^\r\n@]{0,300}@[A-Za-z0-9.:[\]-]+[^\r\n]{0,300}`,
    replacement: "[SSH_LOGIN]",
  },
  {
    name: "主机端口与账号密码",
    pattern:
      String.raw`(?:[0-9.]{7,15}|[A-Za-z0-9.-]{1,253}):[0-9]{2,5}\s+[A-Za-z0-9._-]{1,64}\/[^\s\r\n]{3,200}`,
    replacement: "[SSH_LOGIN]",
  },
  {
    name: "私钥块",
    pattern:
      String.raw`-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]{1,200000}?-----END (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----`,
    replacement: "[PRIVATE_KEY]",
  },
  {
    name: "常见平台访问令牌",
    pattern:
      String.raw`(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255}|AKIA[A-Z0-9]{16}|ASIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{10,255}|AIza[0-9A-Za-z_-]{30,})`,
    replacement: "[ACCESS_TOKEN]",
  },
] as const;

const securityPatterns: readonly RedactionPattern[] = [
  [archiveCredentialPattern, "[ACCESS_TOKEN]"],
  [
    /((?:["']?)(?:password|passwd|pwd|passphrase|密码|口令|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)(?:["']?)\s*(?::|=|is|是|为)\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;，；&#]+)/gi,
    (_match, prefix) => `${prefix}[REDACTED]`,
  ],
  [
    /((?:--)(?:password|passwd|passphrase|api-key|token|secret|client-secret|access-token)(?:=|\s+))(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
    (_match, prefix) => `${prefix}[REDACTED]`,
  ],
  [/(authorization\s*:\s*)[^\r\n]+/gi, (_match, prefix) => `${prefix}[REDACTED]`],
  [
    /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?|mssql):\/\/[^\s"'<>]+/gi,
    "[DATABASE_URL]",
  ],
  [
    /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^@\s/]+@[^\s"'<>]+/gi,
    "[AUTHENTICATED_URL]",
  ],
  [
    /(?<![\w.-])[A-Za-z0-9.-]+:\d{2,5}\s+(?:[A-Za-z0-9._-]{1,64})\/[^\s\r\n]{3,}/g,
    "[SSH_LOGIN]",
  ],
  [
    /\b(?:ssh|sftp)[ \t]+[^\r\n]*/gi,
    match => /@[A-Za-z0-9.:[\]-]/.test(match) ? "[SSH_LOGIN]" : match,
  ],
  [
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255}|AKIA[A-Z0-9]{16}|ASIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{10,255}|AIza[0-9A-Za-z_-]{30,})\b/g,
    "[ACCESS_TOKEN]",
  ],
  [/\b(?:sk|api|key|token)[-_][A-Za-z0-9_-]{16,}\b/gi, "[API_KEY]"],
];

const privateKeyBeginPattern =
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/i;
const privateKeyEndPattern =
  /-----END (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/i;

const cloudPrivacyPatterns: readonly RedactionPattern[] = [
  [/(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g, "[PHONE]"],
  [/(?<![A-Z0-9._%+-])[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[EMAIL]"],
  [/(?<!\d)\d{17}[\dXx](?!\d)/g, "[CN_ID]"],
  [/(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g, "[CARD_NUMBER]"],
  [/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])/g, "[IP_ADDRESS]"],
  [
    /(?<![@\w-])(?:[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\.)+[a-z]{2,63}(?::\d{2,5})?(?![\w-])/gi,
    "[DOMAIN]",
  ],
];

function applyPatterns(
  input: string,
  patterns: readonly RedactionPattern[],
): RedactionResult {
  let text = input;
  let replacements = 0;
  for (const [pattern, replacement] of patterns) {
    pattern.lastIndex = 0;
    text = text.replace(pattern, (...args: unknown[]) => {
      const match = String(args[0] ?? "");
      const next = typeof replacement === "string" ? replacement : replacement(match, ...args.slice(1, -2).map(String));
      if (next !== match) replacements += 1;
      return next;
    });
  }
  return { text, replacements };
}

function applyCustomRules(
  input: string,
  rules: readonly CompiledCustomRedactionRule[],
): RedactionResult {
  let text = input;
  let replacements = 0;
  for (const rule of rules) {
    rule.pattern.lastIndex = 0;
    text = text.replace(rule.pattern, () => {
      replacements += 1;
      return rule.replacement;
    });
  }
  return { text, replacements };
}

export function validateCustomRedactionPattern(pattern: string): void {
  if (!safeRegex(pattern)) throw new Error("Regular expression is too complex");
  new RegExp(pattern, "giu");
}

export function compileCustomRedactionRules(
  rules: ReadonlyArray<{ pattern: string; replacement: string; enabled?: boolean }>,
): CompiledCustomRedactionRule[] {
  const compiled: CompiledCustomRedactionRule[] = [];
  for (const rule of rules) {
    if (rule.enabled === false) continue;
    try {
      validateCustomRedactionPattern(rule.pattern);
      compiled.push({
        pattern: new RegExp(rule.pattern, "giu"),
        replacement: rule.replacement,
      });
    } catch {
      // Ignore invalid legacy rules rather than breaking capture or analysis.
    }
  }
  return compiled;
}

export async function loadEnabledCustomRedactionRules(): Promise<
  CompiledCustomRedactionRule[]
> {
  const read = async () => compileCustomRedactionRules(await db.select().from(redactionRules).where(eq(redactionRules.enabled, true)));
  if (!listening) return read();
  if (!cached || Date.now() >= cached.expires) {
    const pending = read();
    cached = { pending, expires: Date.now() + 30_000 };
    pending.catch(() => { if (cached?.pending === pending) invalidateRedactionRules(); });
  }
  return cached.pending;
}

let listening = false;
let cached: { pending: Promise<CompiledCustomRedactionRule[]>; expires: number } | undefined;
export function invalidateRedactionRules() { cached = undefined; }

export async function listenForRedactionChanges() {
  await sqlClient.listen("archive_redaction_rules_changed", invalidateRedactionRules, invalidateRedactionRules);
  listening = true;
}

// Match bounded runs and join contiguous offsets. Even a token longer than
// the regex window is masked in its entirety. No three greedy groups can
// backtrack against each other on a long transcript line.
function redactTokens(input: string): RedactionResult {
  if (!input.includes(".")) return { text: input, replacements: 0 };
  const pieces: string[] = [];
  const fields: Array<{ start: number; end: number }> = [];
  let copied = 0;
  let replacements = 0;
  const accept = (start: number, end: number) => {
    const last = fields.at(-1);
    if (last && (last.end + 1 !== start || input[last.end] !== ".")) fields.length = 0;
    fields.push({ start, end });
    if (fields.length < 3) return;
    const header = fields[0]!;
    const payload = fields[1]!;
    const signature = fields[2]!;
    if (header.end - header.start >= 20 && payload.end - payload.start >= 10 && signature.end - signature.start >= 10) {
      pieces.push(input.slice(copied, header.start), "[TOKEN]");
      copied = end;
      replacements++;
      fields.length = 0;
    } else fields.shift();
  };
  let start = -1;
  let end = -1;
  for (const run of input.matchAll(/[A-Za-z0-9_-]{1,8192}/g)) {
    if (run.index !== end) {
      if (start >= 0) accept(start, end);
      start = run.index;
    }
    end = run.index + run[0].length;
  }
  if (start >= 0) accept(start, end);
  return { text: replacements ? pieces.join("") + input.slice(copied) : input, replacements };
}

function redactBody(input: string, customRules: readonly CompiledCustomRedactionRule[]): RedactionResult {
  const builtin = applyPatterns(input, securityPatterns);
  const tokens = redactTokens(builtin.text);
  const custom = applyCustomRules(tokens.text, customRules);
  return { text: custom.text, replacements: builtin.replacements + tokens.replacements + custom.replacements };
}

export function redactSensitiveTextForStorage(
  input: string,
  customRules: readonly CompiledCustomRedactionRule[] = [],
): RedactionResult {
  const result = redactSensitiveTextSequenceForStorage([input], customRules);
  return { text: result.texts[0]!, replacements: result.replacements };
}

export function redactSensitiveTextSequenceForStorage(
  inputs: readonly string[],
  customRules: readonly CompiledCustomRedactionRule[] = [],
  state?: { inside: boolean },
): SequenceRedactionResult {
  const texts: string[] = [];
  let replacements = 0;
  let insideFragmentedPrivateKey = state?.inside ?? false;

  for (const input of inputs) {
    let remaining = input;
    let safe = "";
    while (remaining.length) {
      if (!insideFragmentedPrivateKey) {
        const begin = privateKeyBeginPattern.exec(remaining);
        if (!begin) break;
        safe += remaining.slice(0, begin.index);
        remaining = remaining.slice(begin.index + begin[0].length);
        insideFragmentedPrivateKey = true;
      }
      safe += "[PRIVATE_KEY]";
      replacements++;
      const end = privateKeyEndPattern.exec(remaining);
      if (!end) { remaining = ""; break; }
      remaining = remaining.slice(end.index + end[0].length);
      insideFragmentedPrivateKey = false;
    }
    const redacted = redactBody(safe + remaining, customRules);
    texts.push(redacted.text);
    replacements += redacted.replacements;
  }

  if (state) state.inside = insideFragmentedPrivateKey;
  return { texts, replacements };
}

export function redactSensitiveUrlForStorage(
  input: string,
  customRules: readonly CompiledCustomRedactionRule[] = [],
): RedactionResult {
  let text = input;
  let replacements = 0;
  try {
    const parsed = new URL(input);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      replacements += 1;
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (/(?:password|passwd|secret|token|api[_-]?key|credential|signature)/i.test(key)) {
        parsed.searchParams.set(key, "[REDACTED]");
        replacements += 1;
      }
    }
    text = parsed.toString();
  } catch {
    // Non-URL legacy values still pass through the text redactor below.
  }
  const redacted = redactSensitiveTextForStorage(text, customRules);
  const totalReplacements = replacements + redacted.replacements;
  if (totalReplacements > 0) {
    try {
      new URL(redacted.text);
    } catch {
      return { text: "https://redacted.invalid/", replacements: totalReplacements };
    }
  }
  return { text: redacted.text, replacements: totalReplacements };
}

export async function redactForStorage(input: string, customRules?: readonly CompiledCustomRedactionRule[]): Promise<RedactionResult> {
  return redactSensitiveTextForStorage(input, customRules ?? await loadEnabledCustomRedactionRules());
}

function redactCloudPrivacy(text: string, links?: ReadonlySet<string>): RedactionResult {
  if (!links?.size) return applyPatterns(text, cloudPrivacyPatterns);
  // Exempt only the exact relative targets emitted for this response. A UUID
  // in a title or pasted URL gets no blanket exception. Security and custom
  // rules still see the entire document, including links, across boundaries.
  const parts = text.split(/(?<=\]\()(\/conversations\/[0-9a-f-]{36}(?:#message-\d+)?)(?=\))/g);
  let replacements = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (i % 2 === 1 && links.has(part)) continue;
    const result = applyPatterns(part, cloudPrivacyPatterns);
    parts[i] = result.text;
    replacements += result.replacements;
  }
  return { text: parts.join(""), replacements };
}

export async function redactForCloud(
  input: string,
  customRules?: readonly CompiledCustomRedactionRule[],
  projectContextLinks?: ReadonlySet<string>,
): Promise<RedactionResult> {
  const secure = redactSensitiveTextForStorage(input);
  const privateText = redactCloudPrivacy(secure.text, projectContextLinks);
  const custom = applyCustomRules(
    privateText.text,
    customRules ?? await loadEnabledCustomRedactionRules(),
  );
  return {
    text: custom.text,
    replacements:
      secure.replacements + privateText.replacements + custom.replacements,
  };
}
