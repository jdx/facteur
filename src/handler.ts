import { compose, readMessage, recipient } from "./mail.ts";
import { Refused, type Run, type Verifier } from "./token.ts";

export interface Env {
  AUDIENCE: string;
  OWNER_IDS: string;
  REF: string;
  MAIL_FROM: string;
  MAIL_TO: string;
  EMAIL: {
    send(mail: {
      from: { name: string; email: string };
      to: string;
      subject: string;
      text: string;
      html?: string;
    }): Promise<unknown>;
  };
  LIMITER: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

export async function handle(request: Request, env: Env, verifier: Verifier): Promise<Response> {
  if (new URL(request.url).pathname !== "/") return reply(404, "not found");
  if (request.method !== "POST") return reply(405, "use POST", { Allow: "POST" });

  const token = /^Bearer (\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!token) return reply(401, "no token");

  let run: Run;
  try {
    run = await verifier.verify(token, {
      audience: env.AUDIENCE,
      ownerIds: new Set(env.OWNER_IDS.split(",").map((id) => id.trim()).filter(Boolean)),
      ref: env.REF,
    });
  } catch (error) {
    if (error instanceof Refused) {
      console.warn("refused", error.message);
      return reply(error.status, error.message);
    }
    console.error("could not verify", String(error));
    return reply(503, "could not verify the token");
  }

  const { success } = await env.LIMITER.limit({ key: run.repositoryId });
  if (!success) {
    console.warn("too many mails", run.repository);
    return reply(429, "too many mails", { "Retry-After": "60" });
  }

  const message = await readMessage(request);
  if (typeof message === "string") return reply(400, message);

  try {
    await env.EMAIL.send({
      from: { name: "facteur", email: env.MAIL_FROM },
      to: recipient(env.MAIL_TO, run),
      ...compose(run, message),
    });
  } catch (error) {
    // Only in the Worker's log. The caller's log may be public, and
    // Cloudflare's message can name the address.
    console.error("could not send", run.url, String(error));
    return reply(502, "could not send the mail");
  }
  console.log("sent", run.url);
  return Response.json({ ok: true });
}

function reply(status: number, error: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error }, { status, headers });
}
