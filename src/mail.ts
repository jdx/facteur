import type { Run } from "./token.ts";

// Room for the longest text and HTML, with quotes and line breaks escaped.
export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_TITLE = 150;
export const MAX_TEXT = 10_000;
export const MAX_HTML_BYTES = 100_000;

export interface Message {
  title: string;
  text: string;
  html?: string;
}

/** Reads the request's body, or says what is wrong with it. */
export async function readMessage(request: Request): Promise<Message | string> {
  const raw = await readLimited(request);
  if (raw === undefined) return "body is too large";
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return "body is not JSON";
  }
  if (typeof body !== "object" || body === null) return "body is not an object";
  const { title, text, html } = body as Record<string, unknown>;
  if (typeof title !== "string" || title.trim() === "") return "title is missing";
  if (typeof text !== "string") return "text is missing";
  if (html === undefined) return { title, text };
  if (typeof html !== "string") return "html is not a string";
  // Not cut like the text, because half a page of HTML can be unreadable.
  if (new TextEncoder().encode(html).byteLength > MAX_HTML_BYTES) return "html is too long";
  return { title, text, html };
}

async function readLimited(request: Request): Promise<string | undefined> {
  const decoder = new TextDecoder();
  let size = 0;
  let result = "";
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return undefined;
    result += decoder.decode(chunk, { stream: true });
  }
  return result + decoder.decode();
}

/**
 * Fills the repository's name into an address such as `{repo}@ci.example.com`.
 * The name comes from the token. Whatever a mail address can't have in front
 * of the @ becomes a hyphen, so a name can never lead to another domain.
 */
export function recipient(pattern: string, run: Run): string {
  const name = run.repository.slice(run.repository.indexOf("/") + 1).toLowerCase();
  const local = name.replace(/[^a-z0-9_]+/g, "-").replace(/^-+|-+$/g, "");
  return pattern.replaceAll("{repo}", local.slice(0, 64) || "unnamed");
}

/**
 * What the token says comes first, so that the caller's text can't pass for it.
 * Too long parts are cut, because a shortened warning is better than none.
 */
export function compose(run: Run, message: Message): { subject: string; text: string; html?: string } {
  const title = cut(message.title.replace(/[\p{C}\p{Zl}\p{Zp}\s]+/gu, " ").trim(), MAX_TITLE);
  const facts = [
    `Repository: ${run.repository}`,
    `Workflow: ${run.workflowRef}`,
    `Event: ${run.event}`,
    `Run: ${run.url}`,
  ];
  return {
    subject: `[${run.repository}] ${title}`,
    text: `${facts.join("\n")}\n\n${"-".repeat(40)}\n\n${cut(message.text, MAX_TEXT)}\n`,
    ...(message.html === undefined
      ? {}
      : { html: `<p>${facts.map(escapeHtml).join("<br>\n")}</p>\n<hr>\n${message.html}\n` }),
  };
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function cut(value: string, max: number): string {
  const chars = [...value];
  return chars.length <= max ? value : `${chars.slice(0, max - 1).join("")}…`;
}
