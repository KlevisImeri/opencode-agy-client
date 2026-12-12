import type { AcpElicitationRequestParams, AcpPermissionRequestParams } from "./acp-client.js";
import { scrubSecrets } from "./binary.js";

export interface ResolvedQuestionItem {
  readonly question: string;
  readonly answers: readonly string[];
}

const FORM_ALLOWED_STRING_FORMATS = new Set(["email", "uri", "date", "date-time"]);

export interface FoldedOtherMeta {
  readonly otherKey: string;
  readonly optionValues: ReadonlySet<string>;
  readonly multi: boolean;
}

function extractSchemaOptions(schema: Record<string, unknown> | undefined): Array<{ value: string; label: string; description?: string }> {
  if (!schema || typeof schema !== "object") return [];
  const rawChoices = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : undefined;
  if (rawChoices) {
    const out: Array<{ value: string; label: string; description?: string }> = [];
    for (const choice of rawChoices) {
      if (!choice || typeof choice !== "object") continue;
      const val = (choice as any).const;
      if (val === undefined || val === null) continue;
      const value = String(val);
      const label = typeof (choice as any).title === "string" && (choice as any).title.trim() ? (choice as any).title.trim() : value;
      const description = typeof (choice as any).description === "string" && (choice as any).description.trim() ? (choice as any).description.trim() : undefined;
      out.push({ value, label, ...(description ? { description } : {}) });
    }
    return out;
  }
  if (Array.isArray(schema.enum)) {
    return schema.enum.filter((v) => v !== undefined && v !== null).map((v) => ({ value: String(v), label: String(v) }));
  }
  return [];
}

/** Maps an ACP `elicitation/create` request into OpenCode `Form.CreatePayload` fields and companion `_other` folding metadata. */
export function mapElicitationToOpenCodeForm(params: AcpElicitationRequestParams): {
  readonly title: string;
  readonly fields: any[];
  readonly foldedOtherKeys: Map<string, FoldedOtherMeta>;
} {
  const title = typeof params.message === "string" && params.message.trim() ? params.message.trim() : "Antigravity Question";
  const schema = params.requestedSchema && typeof params.requestedSchema === "object" ? params.requestedSchema : {};
  const rawProps = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
    ? (schema.properties as Record<string, any>)
    : {};
  const requiredKeys = new Set<string>(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const propKeys = Object.keys(rawProps);
  const foldedOtherKeys = new Map<string, FoldedOtherMeta>();
  const skippedOtherKeys = new Set<string>();

  for (const key of propKeys) {
    const prop = rawProps[key];
    if (!prop || typeof prop !== "object") continue;
    const otherKey = `${key}_other`;
    const otherProp = rawProps[otherKey];
    if (!otherProp || typeof otherProp !== "object" || otherProp.type !== "string") continue;
    if (prop.type === "string") {
      const opts = extractSchemaOptions(prop);
      if (opts.length > 0) {
        foldedOtherKeys.set(key, { otherKey, optionValues: new Set(opts.map((o) => o.value)), multi: false });
        skippedOtherKeys.add(otherKey);
      }
    } else if (prop.type === "array" && prop.items && typeof prop.items === "object") {
      const opts = extractSchemaOptions(prop.items as Record<string, unknown>);
      if (opts.length > 0) {
        foldedOtherKeys.set(key, { otherKey, optionValues: new Set(opts.map((o) => o.value)), multi: true });
        skippedOtherKeys.add(otherKey);
      }
    }
  }

  const fields: any[] = [];
  for (const key of propKeys) {
    if (skippedOtherKeys.has(key)) continue;
    const prop = rawProps[key];
    if (!prop || typeof prop !== "object") continue;
    const fieldTitle = typeof prop.title === "string" && prop.title.trim() ? prop.title.trim() : key;
    const description = typeof prop.description === "string" && prop.description.trim() ? prop.description.trim() : undefined;
    const base: Record<string, unknown> = {
      key,
      title: fieldTitle,
      ...(description ? { description } : {}),
      ...(requiredKeys.has(key) ? { required: true } : {}),
    };

    if (prop.type === "array" && prop.items && typeof prop.items === "object") {
      const options = extractSchemaOptions(prop.items as Record<string, unknown>);
      if (options.length > 0) {
        const field: Record<string, unknown> = { ...base, type: "multiselect", options };
        if (foldedOtherKeys.has(key)) field.custom = true;
        if (typeof prop.minItems === "number") field.minItems = prop.minItems;
        if (typeof prop.maxItems === "number") field.maxItems = prop.maxItems;
        if (Array.isArray(prop.default)) field.default = prop.default.map(String);
        fields.push(field);
        continue;
      }
    }
    if (prop.type === "boolean") {
      const field: Record<string, unknown> = { ...base, type: "boolean" };
      if (typeof prop.default === "boolean") field.default = prop.default;
      fields.push(field);
      continue;
    }
    if (prop.type === "integer" || prop.type === "number") {
      const field: Record<string, unknown> = { ...base, type: prop.type };
      if (typeof prop.minimum === "number") field.minimum = prop.minimum;
      if (typeof prop.maximum === "number") field.maximum = prop.maximum;
      if (typeof prop.default === "number") field.default = prop.default;
      fields.push(field);
      continue;
    }
    const options = extractSchemaOptions(prop);
    const field: Record<string, unknown> = { ...base, type: "string" };
    if (options.length > 0) {
      field.options = options;
      if (foldedOtherKeys.has(key)) field.custom = true;
    } else {
      if (typeof prop.format === "string" && FORM_ALLOWED_STRING_FORMATS.has(prop.format)) field.format = prop.format;
      if (typeof prop.minLength === "number") field.minLength = prop.minLength;
      if (typeof prop.maxLength === "number") field.maxLength = prop.maxLength;
      if (typeof prop.pattern === "string") field.pattern = prop.pattern;
      if (typeof prop.placeholder === "string") field.placeholder = prop.placeholder;
    }
    if (typeof prop.default === "string") field.default = prop.default;
    fields.push(field);
  }

  if (fields.length === 0) fields.push({ key: "response", type: "string", title });
  return { title, fields, foldedOtherKeys };
}

/** Maps an OpenCode form answer back into ACP elicitation schema keys (splitting custom values into `*_other`). */
export function mapFormAnswerToElicitationContent(
  answer: Record<string, unknown>,
  foldedOtherKeys: ReadonlyMap<string, FoldedOtherMeta>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(answer ?? {})) {
    const fold = foldedOtherKeys.get(key);
    if (!fold) {
      out[key] = val;
      continue;
    }
    if (fold.multi && Array.isArray(val)) {
      const known: string[] = [];
      const custom: string[] = [];
      for (const item of val) {
        const str = String(item);
        if (fold.optionValues.has(str)) known.push(str);
        else if (str.trim()) custom.push(str);
      }
      if (known.length > 0) out[key] = known;
      if (custom.length > 0) out[fold.otherKey] = custom.join(", ");
    } else if (typeof val === "string") {
      if (fold.optionValues.has(val)) out[key] = val;
      else if (val.trim()) out[fold.otherKey] = val;
    } else if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

export function extractRawQuestionTexts(raw: unknown): string[] | undefined {
  const list = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).questions : undefined;
  if (!Array.isArray(list)) return undefined;
  const out: string[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const q = (item as Record<string, unknown>).question;
    if (typeof q === "string" && q.trim()) out.push(q.trim());
  }
  return out.length > 0 ? out : undefined;
}

/** Extracts displayable question/answer entries from OpenCode form fields and raw form answers. */
export function extractQuestionAnswersFromForm(fields: readonly any[], answer: Record<string, unknown>): ResolvedQuestionItem[] {
  const items: ResolvedQuestionItem[] = [];
  for (const field of fields) {
    if (!field || typeof field !== "object") continue;
    const key = typeof field.key === "string" ? field.key : "";
    if (!key) continue;
    const labelByValue = new Map<string, string>();
    if (Array.isArray(field.options)) {
      for (const opt of field.options) {
        if (!opt || typeof opt !== "object") continue;
        if (typeof opt.value === "string") {
          const label = typeof opt.label === "string" && opt.label.trim() ? opt.label.trim() : opt.value;
          labelByValue.set(opt.value, label);
        }
      }
    }
    const raw = answer?.[key];
    const answers: string[] = [];
    if (Array.isArray(raw)) {
      for (const v of raw) {
        const str = String(v).trim();
        if (str) answers.push(labelByValue.get(str) ?? str);
      }
    } else if (typeof raw === "string") {
      const str = raw.trim();
      if (str) answers.push(labelByValue.get(str) ?? str);
    } else if (typeof raw === "boolean" || typeof raw === "number") {
      answers.push(String(raw));
    }
    const question = typeof field.title === "string" && field.title.trim() ? field.title.trim() : key;
    items.push({ question, answers });
  }
  return items;
}

/** Formats answered questions into OpenCode's canonical question tool output string. */
export function formatQuestionToolOutput(items: readonly ResolvedQuestionItem[]): string {
  const pairs = items.map((item) => {
    const q = scrubSecrets(item.question).replace(/\s+/g, " ").trim();
    const a = item.answers.length > 0 ? scrubSecrets(item.answers.join(", ")).replace(/\s+/g, " ").trim() : "Unanswered";
    return `"${q}"="${a}"`;
  });
  return `User has answered your questions: ${pairs.join(", ")}.`;
}

/** Formats answered questions as a Markdown blockquote displayed below the completed question tool row. */
export function formatQuestionAnswersMarkdown(items: readonly ResolvedQuestionItem[]): string {
  if (items.length === 0) return "";
  const clean = (s: string) => scrubSecrets(s).replace(/\r?\n+/g, " ").trim();
  return items
    .map((item) => {
      const q = clean(item.question);
      const rawA = item.answers.length > 0 ? clean(item.answers.join(", ")) : "Unanswered";
      const a = rawA.replace(/\*/g, "\\*");
      return `> ${q}  \n> **${a}**`;
    })
    .join("\n>\n");
}

/** Returns true when an ACP permission request represents an interactive question/interaction prompt. */
export function isInteractionPermissionRequest(params: AcpPermissionRequestParams): boolean {
  const opts = params.options ?? [];
  if (opts.length === 0) return false;
  if (/^interaction_/i.test(String(params.toolCall?.toolCallId ?? ""))) return true;
  return opts.some((o) => /^interaction_/i.test(o.optionId));
}
