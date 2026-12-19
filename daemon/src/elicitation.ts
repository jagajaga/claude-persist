// An MCP server's form (`elicitation/create`) put to the person as a question
// card, and the answers turned back into the content the form asked for.
//
// The same card AskUserQuestion draws, so every client already shows it: one
// question per field, its choices as options (an enum's titles, Yes/No for a
// boolean, a string's default), and "Other…" for typed answers. Claude chats
// (the SDK's onElicitation) and Codex chats (`mcpServer/elicitation/request`)
// both come here, so a form reads the same on either engine.

type Json = Record<string, unknown>;

/** A form's answers, as MCP carries them: strings, numbers, booleans, and lists of strings. */
export type FormContent = Record<string, string | number | boolean | string[]>;

/** One question of a card, as the question_request event carries it. */
export interface FormQuestion {
  question: string;
  header: string;
  multiSelect?: boolean;
  options: Array<{ label: string; description?: string }>;
}

/** How one field's answer is read back. */
interface Field {
  key: string;
  question: string;
  kind: 'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'multi';
  required: boolean;
  /** For enums: the label shown, to the value sent. */
  values?: Map<string, string>;
}

/** The card for a form, and how to read its answers back. */
export interface ElicitationForm {
  questions: FormQuestion[];
  fields: Field[];
}

/** Picked on an optional field the person leaves empty. */
export const SKIP = 'Skip';
const YES = 'Yes';
const NO = 'No';

function obj(v: unknown): Json | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** A header chip is short: Claude's are at most 12 characters. */
function chip(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > 12 ? `${t.slice(0, 11)}…` : t;
}

/** Enum choices: label to value, from `oneOf`/`anyOf` consts, `enumNames`, or the bare enum. */
function choices(schema: Json): Map<string, string> | undefined {
  const items = obj(schema.items);
  const consts = (Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(items?.anyOf) ? items!.anyOf : null) as unknown[] | null;
  if (consts) {
    const out = new Map<string, string>();
    for (const c of consts.map(obj)) {
      const value = typeof c?.const === 'string' ? c.const : undefined;
      if (value !== undefined) out.set(str(c?.title) ?? value, value);
    }
    return out.size ? out : undefined;
  }
  const values = (Array.isArray(schema.enum) ? schema.enum : Array.isArray(items?.enum) ? items!.enum : null) as unknown[] | null;
  if (!values) return undefined;
  const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
  const out = new Map<string, string>();
  values.forEach((v, i) => {
    if (typeof v === 'string') out.set(str(names[i]) ?? v, v);
  });
  return out.size ? out : undefined;
}

/**
 * The question card for a form. Null when the schema has no fields (a plain
 * "may I?", asked as a permission instead) or is not a form at all.
 */
export function elicitationForm(message: string, serverName: string, requestedSchema: unknown): ElicitationForm | null {
  const schema = obj(requestedSchema);
  const properties = obj(schema?.properties);
  if (!properties || Object.keys(properties).length === 0) return null;
  const required = new Set((Array.isArray(schema!.required) ? schema!.required : []).filter((r): r is string => typeof r === 'string'));
  const questions: FormQuestion[] = [];
  const fields: Field[] = [];
  const asked = new Set<string>();
  const entries = Object.entries(properties).filter(([, s]) => obj(s));
  entries.forEach(([key, raw], i) => {
    const s = obj(raw)!;
    const title = str(s.title) ?? key;
    const description = str(s.description);
    const isRequired = required.has(key);
    const values = choices(s);
    const kind: Field['kind'] =
      s.type === 'array' ? 'multi' : values ? 'enum' : s.type === 'boolean' ? 'boolean' : s.type === 'integer' ? 'integer' : s.type === 'number' ? 'number' : 'string';
    // The form's own words go above its first field; every field says what it is.
    let question = `${description && description !== title ? `${title}: ${description}` : title}${isRequired ? '' : ' (optional)'}`;
    if (i === 0 && message.trim()) question = `${message.trim()}\n\n${question}`;
    // Answers come back keyed by the question, so no two may read the same.
    while (asked.has(question)) question = `${question} [${key}]`;
    asked.add(question);
    const options: FormQuestion['options'] = [];
    const def = s.default;
    if (kind === 'boolean') {
      options.push({ label: YES, ...(def === true ? { description: 'default' } : {}) }, { label: NO, ...(def === false ? { description: 'default' } : {}) });
    } else if (values) {
      const defaults = new Set(Array.isArray(def) ? def : [def]);
      for (const [label, value] of values) options.push({ label, ...(defaults.has(value) ? { description: 'default' } : {}) });
    } else if (def !== undefined && def !== null && (typeof def === 'string' || typeof def === 'number')) {
      options.push({ label: String(def), description: 'default' });
    }
    if (!isRequired) options.push({ label: SKIP, description: 'Leave this empty' });
    questions.push({ question, header: chip(i === 0 ? serverName || title : title), ...(kind === 'multi' ? { multiSelect: true } : {}), options });
    fields.push({ key, question, kind, required: isRequired, ...(values ? { values } : {}) });
  });
  return { questions, fields };
}

/**
 * The form's content from the card's answers, each typed as its schema asks.
 * `missing` names a required field left empty or answered with something its
 * type cannot hold; such a form is not sent.
 */
export function elicitationContent(form: ElicitationForm, answers: Record<string, string>): { content: FormContent; missing: string[] } {
  const content: FormContent = {};
  const missing: string[] = [];
  for (const f of form.fields) {
    const raw = answers[f.question]?.trim();
    if (!raw || raw === SKIP) {
      if (f.required) missing.push(f.key);
      continue;
    }
    let value: string | number | boolean | string[] | undefined;
    switch (f.kind) {
      case 'boolean':
        value = /^(yes|y|true|1|on)$/i.test(raw) ? true : /^(no|n|false|0|off)$/i.test(raw) ? false : undefined;
        break;
      case 'number':
      case 'integer': {
        const n = Number(raw.replace(/,/g, ''));
        value = Number.isFinite(n) && (f.kind === 'number' || Number.isInteger(n)) ? n : undefined;
        break;
      }
      case 'enum':
        value = f.values?.get(raw) ?? raw;
        break;
      case 'multi':
        // The card joins several picks with ", ".
        value = raw
          .split(', ')
          .map((p) => p.trim())
          .filter((p) => p && p !== SKIP)
          .map((p) => f.values?.get(p) ?? p);
        break;
      default:
        value = raw;
    }
    if (value === undefined) {
      if (f.required) missing.push(f.key);
      continue;
    }
    content[f.key] = value;
  }
  return { content, missing };
}

/** A sign-in page an MCP server asks the person to open (url mode), as a one-question card. */
export function elicitationUrlQuestion(message: string, serverName: string, url: string): FormQuestion {
  return {
    question: `${message.trim() ? `${message.trim()}\n\n` : ''}Open ${url}`,
    header: chip(serverName || 'MCP'),
    options: [{ label: 'Opened it', description: 'Done in the browser' }],
  };
}
