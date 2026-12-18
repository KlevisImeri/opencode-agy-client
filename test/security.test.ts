import { describe, expect, test } from "bun:test";
import http from "node:http";
import path from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { isPathInsideRoot, isSensitiveRelativePath, isSensitiveResource, scrubSecrets } from "../src/security.mjs";
import { deriveSafeShellSavePattern, isUnsafeWorkspacePath } from "../src/session-permissions.js";
import { requestPinnedTarget, resolvePinnedTarget } from "../src/code-mode-mcp.mjs";

const lowerAlnum = (minLength: number, maxLength: number) =>
  gen.string({ charset: "alphanumeric", minLength, maxLength }).map((value) => value.toLowerCase());

const benignFragment = gen.constantFrom("alpha ", " beta", "gamma: ", " value=", "delta.", "", " \n");

const secretsAndText = gen
  .tuple(
    gen.array(lowerAlnum(1, 4), { minLength: 1, maxLength: 4 }),
    gen.array(benignFragment, { minLength: 1, maxLength: 3 }),
  )
  .map(([bases, fragments]) => {
    const secrets: string[] = [];
    for (const base of bases) {
      secrets.push(`sec_${base}`);
      secrets.push(`sec_${base}${base[0] ?? ""}`);
      if (base.length > 1) secrets.push(`sec_${base.slice(0, 2)}`);
      if (base.length > 2) secrets.push(`sec_${base.slice(0, base.length - 1)}`);
    }
    let text = "";
    for (let index = 0; index < secrets.length; index += 1) {
      text += `${fragments[index % fragments.length] ?? ""}${secrets[index]}`;
    }
    text += fragments[fragments.length - 1] ?? "";
    return { secrets, text };
  });

propTest(
  "scrubSecrets removes all provided secrets and is idempotent",
  property(secretsAndText, ({ secrets, text }) => {
    const out = scrubSecrets(text, secrets);
    for (const secret of secrets) {
      expect(out).not.toContain(secret);
    }
    expect(scrubSecrets(out, secrets)).toBe(out);
  }),
);

const token = lowerAlnum(8, 12);
const upperToken = lowerAlnum(16, 16).map((value) => value.toUpperCase());

const credentialCase = gen
  .tuple(
    gen.tuple(token, upperToken).flatMap(([value, upper]) =>
      gen.oneOf(
        gen.constant({ payload: value, text: `https://user:${value}@example.com/p` }),
        gen.constant({ payload: value, text: `Bearer ${value}` }),
        gen.constant({ payload: value, text: `ghp_${value}` }),
        gen.constant({ payload: upper, text: `AKIA${upper}` }),
        gen.constant({ payload: value, text: `AIza${value}` }),
        gen.constant({ payload: value, text: `password=${value}` }),
      ),
    ),
    gen.constantFrom("", "note ", "auth ", "see "),
    gen.constantFrom("", " done", " end"),
  )
  .map(([credential, prefix, suffix]) => ({
    payload: credential.payload,
    text: `${prefix}${credential.text}${suffix}`,
  }));

propTest(
  "scrubSecrets redacts common credential shapes",
  property(credentialCase, ({ payload, text }) => {
    const out = scrubSecrets(text);
    expect(out).not.toContain(payload);
    expect(out).toContain("[REDACTED]");
    expect(scrubSecrets(out)).toBe(out);
  }),
);

test("scrubSecrets redacts username-only URL userinfo and credential query parameters", () => {
  expect(scrubSecrets("https://tok3nValue123@example.com/path")).toBe("https://[REDACTED]@example.com/path");
  expect(scrubSecrets("https://user:pass@example.com/path")).toBe("https://[REDACTED]:[REDACTED]@example.com/path");
  expect(scrubSecrets("https://api.example.com/v1?key=SECRET&sig=ABC&jwt=XYZ&page=2")).toBe(
    "https://api.example.com/v1?key=[REDACTED]&sig=[REDACTED]&jwt=[REDACTED]&page=2",
  );
  expect(scrubSecrets("key=value auth=true")).toBe("key=value auth=true");
});

const caseMode = gen.constantFrom("lower", "upper", "mixed");
const caseMask = gen.array(gen.bool(), { minLength: 24, maxLength: 24 });

function applyCase(name: string, mode: "lower" | "upper" | "mixed", mask: readonly boolean[]): string {
  if (mode === "lower") return name.toLowerCase();
  if (mode === "upper") return name.toUpperCase();
  return [...name]
    .map((char, index) => (mask[index % mask.length] ? char.toUpperCase() : char.toLowerCase()))
    .join("");
}

const sensitivePath = gen
  .tuple(
    gen.array(gen.constantFrom("src", "app", "nested"), { minLength: 1, maxLength: 3 }),
    gen.constantFrom(
      ".env",
      ".env.local",
      ".ssh",
      "id_rsa",
      "credentials.json",
      "service-account.json",
      "secret.pem",
    ),
    caseMode,
    caseMask,
    gen.constantFrom("", ".", " ", ". ", ".."),
    gen.constantFrom("/", "\\"),
  )
  .map(([parents, name, mode, mask, trailing, separator]) => {
    const cased = applyCase(name, mode, mask);
    return [...parents, `${cased}${trailing}`].join(separator);
  });

const envTemplates = [".env.example", ".env.sample", ".env.template"];

propTest(
  "isSensitiveRelativePath blocks sensitive names across case, separators, and trailing dots or spaces",
  property(sensitivePath, (candidate) => {
    expect(isSensitiveRelativePath(candidate)).toBe(true);
    for (const template of envTemplates) {
      expect(isSensitiveRelativePath(`src/${template}`)).toBe(false);
    }
  }),
);

const safeSegments = gen.array(gen.constantFrom("a", "b", "dir1", "file.txt"), {
  minLength: 1,
  maxLength: 3,
});

propTest(
  "isPathInsideRoot accepts nested paths and rejects sibling escapes",
  property(safeSegments, (segments) => {
    const root = path.resolve("workspace-root");
    expect(isPathInsideRoot(root, path.join(root, ...segments))).toBe(true);
    const sibling = path.resolve(root, "..", "other-root", ...segments);
    expect(isPathInsideRoot(root, sibling)).toBe(false);
  }),
);

// --- Slice A #1: isSensitiveRelativePath colon segments, .gemini/config/skills exemption, .git, and extended credentials ---

const safeSkillSegment = gen.constantFrom("my-skill", "research", "docs_helper", "v2");
const safeSkillFile = gen.constantFrom("SKILL.md", "README.md", "notes.txt", "helper.ts");

const benignColonInput = gen.oneOf(
  gen.constantFrom("PATH", "HOME", "USERPROFILE", "NODE_ENV").map((v) => `$env:${v}`),
  gen.constantFrom("example.com/docs", "api.example.org/v1/items", "localhost:8080/health").map((u) => `https://${u}`),
  gen.constantFrom("work/file.txt", "repo/src/index.ts").map((p) => `--flag=C:\\${p.replaceAll("/", "\\")}`),
);

const sensitiveColonInput = gen.oneOf(
  gen.constantFrom("HEAD", "origin/main", "stash@{0}").flatMap((ref) =>
    gen.constantFrom(".env", ".env.local", "id_rsa", "credentials.json").map((name) => `${ref}:${name}`),
  ),
  gen.constantFrom(".env", ".env.prod", "credentials.json", "id_rsa", ".ssh").flatMap((name) =>
    gen.constantFrom("$DATA", "Zone.Identifier", "alt").map((stream) => `${name}::${stream}`),
  ),
);

const colonCase = gen.oneOf(
  benignColonInput.map((input) => ({ input, sensitiveWithoutColonBlock: false })),
  sensitiveColonInput.map((input) => ({ input, sensitiveWithoutColonBlock: true })),
);

propTest(
  "isSensitiveRelativePath handles colon segments according to blockColonSegments option",
  property(colonCase, ({ input, sensitiveWithoutColonBlock }) => {
    expect(isSensitiveRelativePath(input, { blockColonSegments: false })).toBe(sensitiveWithoutColonBlock);
    expect(isSensitiveRelativePath(input, { blockColonSegments: true })).toBe(true);
  })
    .example([{ input: "$env:PATH", sensitiveWithoutColonBlock: false }])
    .example([{ input: "https://example.com/docs", sensitiveWithoutColonBlock: false }])
    .example([{ input: "--flag=C:\\work\\file.txt", sensitiveWithoutColonBlock: false }])
    .example([{ input: "HEAD:.env", sensitiveWithoutColonBlock: true }])
    .example([{ input: ".env::$DATA", sensitiveWithoutColonBlock: true }]),
);

const extraCredentialName = gen.oneOf(
  gen.constantFrom("prod", "staging", "dev").map((prefix) => `${prefix}.tfvars`),
  gen.constantFrom("terraform.tfstate", "terraform.tfstate.backup", "terraform.tfstate.1234"),
  gen.constantFrom("deploy", "server").map((prefix) => `${prefix}.ppk`),
  gen.constantFrom("AuthKey", "apple").map((prefix) => `${prefix}.p8`),
  gen.constantFrom("auth.json", ".htpasswd", ".pgpass", ".my.cnf"),
);

const extendedSensitivityCase = gen.oneOf(
  // Exempt: .gemini/config/skills/<safe>/<safe>
  gen
    .tuple(safeSkillSegment, safeSkillFile, gen.constantFrom("/", "\\"))
    .map(([skill, file, sep]) => ({
      candidate: [".gemini", "config", "skills", skill, file].join(sep),
      blockGitDir: true,
      expected: false,
    })),
  // Traversal cancels .gemini/config/skills exemption
  gen
    .tuple(safeSkillSegment, gen.constantFrom("settings.json", "notes.txt"), gen.constantFrom("/", "\\"))
    .map(([skill, file, sep]) => ({
      candidate: [".gemini", "config", "skills", skill, "..", "..", file].join(sep),
      blockGitDir: false,
      expected: true,
    })),
  // Non-skills path under .gemini is still blocked
  gen
    .tuple(gen.constantFrom("settings.json", "oauth.json", "config/other/file.txt"), gen.constantFrom("/", "\\"))
    .map(([rest, sep]) => ({
      candidate: `.gemini${sep}${rest.replaceAll("/", sep)}`,
      blockGitDir: false,
      expected: true,
    })),
  // .git/* blocked iff blockGitDir is true
  gen
    .tuple(gen.constantFrom("config", "HEAD", "hooks/pre-commit"), gen.bool(), gen.constantFrom("/", "\\"))
    .map(([file, blockGitDir, sep]) => ({
      candidate: ["repo", ".git", ...file.split("/")].join(sep),
      blockGitDir,
      expected: blockGitDir,
    })),
  // Extra credential files blocked regardless of case, separator, and trailing dots/spaces
  gen
    .tuple(
      gen.constantFrom("infra", "deploy/keys", "config"),
      extraCredentialName,
      caseMode,
      caseMask,
      gen.constantFrom("", ".", " ", ".."),
      gen.constantFrom("/", "\\"),
    )
    .map(([dir, name, mode, mask, trailing, sep]) => ({
      candidate: `${dir.replaceAll("/", sep)}${sep}${applyCase(name, mode, mask)}${trailing}`,
      blockGitDir: false,
      expected: true,
    })),
);

propTest(
  "isSensitiveRelativePath exempts safe .gemini/config/skills paths while blocking traversal, .git, and extended credential files",
  property(extendedSensitivityCase, ({ candidate, blockGitDir, expected }) => {
    expect(isSensitiveRelativePath(candidate, { blockGitDir })).toBe(expected);
  })
    .example([{ candidate: ".gemini/config/skills/my-skill/SKILL.md", blockGitDir: true, expected: false }])
    .example([{ candidate: ".gemini/config/skills/../../settings.json", blockGitDir: false, expected: true }])
    .example([{ candidate: ".git/config", blockGitDir: true, expected: true }])
    .example([{ candidate: ".git/config", blockGitDir: false, expected: false }])
    .example([{ candidate: "infra/prod.tfvars", blockGitDir: false, expected: true }])
    .example([{ candidate: "infra/terraform.tfstate.backup", blockGitDir: false, expected: true }])
    .example([{ candidate: "keys/deploy.ppk", blockGitDir: false, expected: true }])
    .example([{ candidate: "keys/AuthKey.p8", blockGitDir: false, expected: true }])
    .example([{ candidate: "config/auth.json", blockGitDir: false, expected: true }])
    .example([{ candidate: "web/.htpasswd", blockGitDir: false, expected: true }])
    .example([{ candidate: "db/.pgpass", blockGitDir: false, expected: true }])
    .example([{ candidate: "db/.my.cnf", blockGitDir: false, expected: true }]),
);

// --- Slice A #2: scrubSecrets extended provider tokens, auth headers, and bounded PEM blocks ---

const longAlnum = lowerAlnum(16, 22);
const pemLabel = gen.constantFrom("PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY", "OPENSSH PRIVATE KEY");

const extendedCredentialCase = gen
  .tuple(
    gen.tuple(longAlnum, pemLabel).flatMap(([secret, label]) =>
      gen.oneOf(
        gen.constant({ payload: secret, text: `sk_live_${secret}`, headerPrefix: undefined as string | undefined }),
        gen.constant({ payload: secret, text: `sk_test_${secret}`, headerPrefix: undefined as string | undefined }),
        gen.constant({ payload: secret, text: `npm_${secret}`, headerPrefix: undefined as string | undefined }),
        gen.constant({ payload: secret, text: `hf_${secret}`, headerPrefix: undefined as string | undefined }),
        gen.constant({ payload: secret, text: `glpat-${secret}`, headerPrefix: undefined as string | undefined }),
        gen.constantFrom("Cookie", "Set-Cookie", "Proxy-Authorization").map((header) => ({
          payload: secret,
          text: `${header}: session=${secret}; HttpOnly`,
          headerPrefix: `${header}: [REDACTED]`,
        })),
        gen.constant({
          payload: secret,
          text: `-----BEGIN ${label}-----\nMIIE${secret}END\n-----END ${label}-----`,
          headerPrefix: undefined as string | undefined,
        }),
      ),
    ),
    gen.constantFrom("", "log ", "resp:\n"),
    gen.constantFrom("", "\nnext line"),
  )
  .map(([cred, prefix, suffix]) => ({
    payload: cred.payload,
    headerPrefix: cred.headerPrefix,
    text: `${prefix}${cred.text}${suffix}`,
  }));

propTest(
  "scrubSecrets redacts provider tokens, auth headers, and bounded PEM blocks idempotently",
  property(extendedCredentialCase, ({ payload, headerPrefix, text }) => {
    const out = scrubSecrets(text);
    expect(out).not.toContain(payload);
    expect(out).toContain("[REDACTED]");
    if (headerPrefix) {
      expect(out).toContain(headerPrefix);
    }
    expect(scrubSecrets(out)).toBe(out);
  })
    .example([
      {
        payload: "abcdefghijklmnop",
        headerPrefix: undefined,
        text: "key sk_live_abcdefghijklmnop",
      },
    ])
    .example([
      {
        payload: "1234567890abcdef",
        headerPrefix: undefined,
        text: "npm_1234567890abcdef",
      },
    ])
    .example([
      {
        payload: "hfsecret1234567890",
        headerPrefix: undefined,
        text: "hf_hfsecret1234567890",
      },
    ])
    .example([
      {
        payload: "glpatsecret123456",
        headerPrefix: undefined,
        text: "glpat-glpatsecret123456",
      },
    ])
    .example([
      {
        payload: "sessvalue12345678",
        headerPrefix: "Cookie: [REDACTED]",
        text: "Cookie: sid=sessvalue12345678\nnext",
      },
    ])
    .example([
      {
        payload: "pembodysecret1234",
        headerPrefix: undefined,
        text: "-----BEGIN PRIVATE KEY-----\npembodysecret1234\n-----END PRIVATE KEY-----",
      },
    ]),
);

// --- Slice A #3: deriveSafeShellSavePattern and isUnsafeWorkspacePath ---

const workspaceRoot = path.resolve("workspace-root");
const safeRelativeArg = gen.constantFrom("src/index.ts", "README.md", "test/security.test.ts", "package.json");
const shellVarName = gen.constantFrom("HOME", "FOO", "API_URL", "PATH");

const unsafeShellCommand = gen.oneOf(
  // Unquoted and double-quoted expansions
  shellVarName.flatMap((v) =>
    gen.constantFrom(
      `git status $${v}`,
      `git status "$${v}"`,
      `git status \${${v}}`,
      `git status "\${${v}}"`,
      `git status $(echo ${v})`,
      `git status "$(echo ${v})"`,
    ),
  ),
  // Backticks (unquoted, double-quoted, single-quoted)
  gen.constantFrom("git status `whoami`", 'git status "`whoami`"', "git status '`whoami`'"),
  // Compound operators and redirections
  gen.constantFrom("&&", "||", ";", "|", ">", ">>", "<").map((op) => `git status ${op} echo ok`),
  // Newlines
  gen.constantFrom("git status\nwhoami", "git status\r\nwhoami"),
  // Sensitive paths
  gen.constantFrom(".env", ".ssh/id_rsa", ".git/config", "config/credentials.json").map((p) => `cat ${p}`),
  // Parent traversal and outside-cwd paths
  gen.constantFrom(
    "cat ../outside.txt",
    "cat ~/notes.txt",
    "cat /etc/passwd",
    `cat ${path.resolve(workspaceRoot, "..", "other-project", "file.txt")}`,
  ),
);

propTest(
  "deriveSafeShellSavePattern returns undefined for expansions, compound ops, redirections, newlines, sensitive paths, and escapes",
  property(unsafeShellCommand, (command) => {
    expect(deriveSafeShellSavePattern(command, workspaceRoot)).toBeUndefined();
  })
    .example(['git status "$HOME"'])
    .example(["git status ${FOO}"])
    .example(["git status $(id)"])
    .example(["git status `id`"])
    .example(["git status && rm -rf ."])
    .example(["git status > out.txt"])
    .example(["git status\necho hi"])
    .example(["cat .env"])
    .example(["cat ../outside.txt"]),
);

const cleanShellCase = gen.oneOf(
  safeRelativeArg.map((arg) => ({ command: `cat ${arg}`, expected: "cat *" })),
  safeRelativeArg.map((arg) => ({ command: `cat ${path.join(workspaceRoot, arg)}`, expected: "cat *" })),
  gen.constantFrom("status", "diff", "log").flatMap((sub) =>
    gen.constantFrom("", " --stat", " src/index.ts").map((rest) => ({
      command: `git ${sub}${rest}`,
      expected: `git ${sub} *`,
    })),
  ),
  gen.constantFrom("typecheck", "build", "lint").map((script) => ({
    command: `npm run ${script}`,
    expected: `npm run ${script} *`,
  })),
  gen.constantFrom("list").map((sub) => ({
    command: `git worktree ${sub}`,
    expected: `git worktree ${sub} *`,
  })),
);

propTest(
  "deriveSafeShellSavePattern returns an arity-scoped pattern for clean workspace-contained commands",
  property(cleanShellCase, ({ command, expected }) => {
    expect(deriveSafeShellSavePattern(command, workspaceRoot)).toBe(expected);
  })
    .example([{ command: "git status", expected: "git status *" }])
    .example([{ command: "npm run typecheck", expected: "npm run typecheck *" }])
    .example([{ command: "cat src/index.ts", expected: "cat *" }]),
);

const workspacePathCase = gen.oneOf(
  safeRelativeArg.map((p) => ({ rawPath: p, expected: false })),
  safeRelativeArg.map((p) => ({ rawPath: path.join(workspaceRoot, p), expected: false })),
  gen.constantFrom("../outside.txt", "../../etc/passwd", "~/secret.txt").map((p) => ({ rawPath: p, expected: true })),
  safeRelativeArg.map((p) => ({ rawPath: path.resolve(workspaceRoot, "..", "other-root", p), expected: true })),
  gen
    .constantFrom(".env", ".git/config", ".ssh/id_rsa", "nested/credentials.json", "infra/prod.tfvars")
    .map((p) => ({ rawPath: p, expected: true })),
);

propTest(
  "isUnsafeWorkspacePath allows safe workspace-contained paths and blocks escapes or sensitive files",
  property(workspacePathCase, ({ rawPath, expected }) => {
    expect(isUnsafeWorkspacePath(rawPath, workspaceRoot)).toBe(expected);
  })
    .example([{ rawPath: "src/index.ts", expected: false }])
    .example([{ rawPath: "../outside.txt", expected: true }])
    .example([{ rawPath: ".git/config", expected: true }])
    .example([{ rawPath: ".env", expected: true }]),
);

// --- Slice B #1: isSensitiveResource detects credential query parameters in any position ---

const sensitiveQueryName = gen.constantFrom(
  "api_key",
  "apikey",
  "access_token",
  "refreshToken",
  "token",
  "secret",
  "client_secret",
  "password",
  "signature",
  "X-Amz-Credential",
);
const benignQueryName = gen.constantFrom("page", "q", "limit", "cursor", "sort", "lang", "monkey");
const queryPosition = gen.constantFrom("first", "second");

const sensitiveQueryUrl = gen
  .tuple(sensitiveQueryName, queryPosition, gen.bool())
  .map(([name, position, secure]) => {
    const query = position === "first" ? `${name}=abc123&page=2` : `page=2&${name}=abc123`;
    return `${secure ? "https" : "http"}://api.example.com/v1/items?${query}`;
  });

const benignQueryUrl = gen
  .tuple(benignQueryName, queryPosition)
  .map(([name, position]) => {
    const query = position === "first" ? `${name}=abc123&page=2` : `page=2&${name}=abc123`;
    return `https://api.example.com/v1/items?${query}`;
  });

propTest(
  "isSensitiveResource flags credential query parameters regardless of position in the query string",
  property(sensitiveQueryUrl, (url) => {
    expect(isSensitiveResource(url)).toBe(true);
  })
    .example(["https://api.example.com/data?api_key=sk_123&access_token=abc"])
    .example(["https://api.example.com/data?page=2&access_token=abc"])
    .example(["https://api.example.com/data?token=abc"])
    .example(["https://api.example.com/data?X-Amz-Signature=deadbeef"]),
);

propTest(
  "isSensitiveResource allows ordinary query parameters",
  property(benignQueryUrl, (url) => {
    expect(isSensitiveResource(url)).toBe(false);
  })
    .example(["https://api.example.com/data?page=2&q=bun"])
    .example(["https://api.example.com/data?monkey=banana"]),
);

// --- Slice B #2: scrubSecrets redacts quoted multi-word secret values ---

const secretPhrase = gen
  .tuple(lowerAlnum(3, 6), lowerAlnum(3, 6))
  .map(([first, second]) => `${first} ${second}`);

const quotedSecretCase = gen
  .tuple(
    gen.constantFrom("password", "secret", "token", "api_key", "client_secret"),
    gen.constantFrom('"', "'", "`"),
    secretPhrase,
    gen.constantFrom("json", "assignment", "yaml"),
  )
  .map(([name, quote, phrase, shape]) => {
    const text =
      shape === "json"
        ? `{"${name}": ${quote}${phrase}${quote}}`
        : shape === "assignment"
          ? `${name}=${quote}${phrase}${quote}`
          : `${name}: ${quote}${phrase}${quote},`;
    return { name, phrase, text };
  });

propTest(
  "scrubSecrets redacts the full quoted multi-word secret value",
  property(quotedSecretCase, ({ name, phrase, text }) => {
    const out = scrubSecrets(text);
    expect(out).not.toContain(phrase);
    const residue = out.replaceAll(name, "").replaceAll("[REDACTED]", "");
    for (const word of phrase.split(" ")) {
      expect(residue).not.toContain(word);
    }
    expect(out).toContain(`${name}=[REDACTED]`);
    expect(scrubSecrets(out)).toBe(out);
  })
    .example([{ name: "password", phrase: "my secret pass", text: '{"password": "my secret pass"}' }])
    .example([{ name: "secret", phrase: "two words", text: "secret='two words'" }])
    .example([{ name: "token", phrase: "alpha beta", text: "token: `alpha beta`," }]),
);

// --- Slice B #3: webfetch resolves once and connects to the validated address ---

describe("webfetch pinned transport", () => {
  test("resolvePinnedTarget rejects non-http schemes, local hosts, and private address literals", async () => {
    await expect(resolvePinnedTarget("file:///etc/passwd")).rejects.toThrow("http and https");
    await expect(resolvePinnedTarget("https://user:pass@example.com/")).rejects.toThrow("credentials");
    await expect(resolvePinnedTarget("http://localhost/")).rejects.toThrow("local or private host");
    await expect(resolvePinnedTarget("http://127.0.0.1/")).rejects.toThrow("private address");
    await expect(resolvePinnedTarget("http://[::1]/")).rejects.toThrow("private address");
    await expect(resolvePinnedTarget("http://169.254.169.254/latest/meta-data")).rejects.toThrow("private address");
    await expect(resolvePinnedTarget("http://93.184.216.34/")).resolves.toMatchObject({
      hostname: "93.184.216.34",
      address: "93.184.216.34",
      family: 4,
    });
  });

  test("requestPinnedTarget dials the validated address while keeping the Host header and path", async () => {
    const seen: Array<{ host: string | undefined; url: string | undefined }> = [];
    const server = http.createServer((req, res) => {
      seen.push({ host: req.headers.host, url: req.url });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pinned-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const target = {
        url: new URL(`http://pinned.example:${port}/probe?x=1`),
        hostname: "pinned.example",
        address: "127.0.0.1",
        family: 4 as const,
      };
      const response = await requestPinnedTarget(target, { "User-Agent": "code-test" }, new AbortController().signal);
      const chunks: Buffer[] = [];
      for await (const chunk of response) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks).toString("utf8")).toBe("pinned-ok");
      expect(seen).toEqual([{ host: `pinned.example:${port}`, url: "/probe?x=1" }]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("isSensitiveResource URL handling", () => {
  test("decodes encoded http(s) pathnames, falls back on bad escapes, and fails closed on malformed URLs", () => {
    expect(isSensitiveResource("https://example.com/docs/%2eenv")).toBe(true);
    expect(isSensitiveResource("http://example.com/%2essh/%69d_rsa")).toBe(true);
    expect(isSensitiveResource("https://example.com/docs/guide.md")).toBe(false);
    expect(isSensitiveResource("https://example.com/%ZZ/notes.txt")).toBe(false);
    expect(isSensitiveResource("http://[::1")).toBe(true);
    expect(isSensitiveResource("https://exa mple.com/")).toBe(true);
  });

  test("allows non-sensitive shell variable placeholders in the port slot of plain http(s) URLs", () => {
    expect(isSensitiveResource("http://127.0.0.1:$port")).toBe(false);
    expect(isSensitiveResource("http://127.0.0.1:$env:PORT/api/health")).toBe(false);
    expect(isSensitiveResource("http://localhost:${PORT}/status?ok=1")).toBe(false);
    expect(isSensitiveResource("http://127.0.0.1:%PORT%")).toBe(false);
    expect(isSensitiveResource("http://[::1]:$port/health")).toBe(false);
  });

  test("blocks credential, sensitive-variable, sensitive-query, and sensitive-path URLs with port placeholders", () => {
    expect(isSensitiveResource("http://127.0.0.1:$token")).toBe(true);
    expect(isSensitiveResource("http://127.0.0.1:$env:API_KEY")).toBe(true);
    expect(isSensitiveResource("http://user:pass@127.0.0.1:$port")).toBe(true);
    expect(isSensitiveResource("http://$user:$pass@127.0.0.1:$port")).toBe(true);
    expect(isSensitiveResource("http://$host:$port")).toBe(true);
    expect(isSensitiveResource("http://127.0.0.1:$port/.env")).toBe(true);
    expect(isSensitiveResource("http://127.0.0.1:$port/.git/config")).toBe(true);
    expect(isSensitiveResource("http://127.0.0.1:$port?token=abc")).toBe(true);
    expect(isSensitiveResource("http://127.0.0.1:$port?api_key=abc")).toBe(true);
  });
});
