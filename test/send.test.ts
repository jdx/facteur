// Runs send.sh against a stand-in for GitHub and the Worker's real handler.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { after, test } from "node:test";
import { type Env, handle } from "../src/handler.ts";
import { Verifier } from "../src/token.ts";
import { claims, createSigner } from "./github.ts";

const signer = await createSigner();
const verifier = new Verifier(async () => [signer.jwk]);
const sent: { subject: string; text: string }[] = [];
let failures = 0;
let lastToken = "";
let url = "";

const server = createServer(async (req, res) => {
  const target = new URL(req.url ?? "/", url);
  if (target.pathname === "/token") {
    assert.equal(req.headers.authorization, "Bearer request-token");
    lastToken = await signer.sign({ ...claims(), aud: target.searchParams.get("audience") });
    res.end(JSON.stringify({ value: lastToken }));
    return;
  }
  const body = await text(req);
  if (failures > 0) {
    failures--;
    res.writeHead(503).end();
    return;
  }
  const env: Env = {
    AUDIENCE: url,
    OWNER_IDS: "7",
    REF: "refs/heads/main",
    MAIL_FROM: "facteur@ci.example.com",
    MAIL_TO: "you@example.com",
    EMAIL: { send: async (mail) => void sent.push(mail) },
    LIMITER: { limit: async () => ({ success: true }) },
  };
  const headers = { Authorization: req.headers.authorization ?? "" };
  const response = await handle(new Request(target, { method: "POST", headers, body }), env, verifier);
  res.writeHead(response.status).end(await response.text());
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => server.close());

async function run(env: Record<string, string>) {
  const child = spawn("bash", ["send.sh"], {
    env: {
      PATH: process.env.PATH,
      FACTEUR_URL: url,
      FACTEUR_TITLE: "Title",
      FACTEUR_TEXT: "",
      FACTEUR_RETRY_DELAY: "1",
      ACTIONS_ID_TOKEN_REQUEST_URL: `${url}/token?x=1`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
      ...env,
    },
  });
  const [out, err, [code]] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    once(child, "close"),
  ]);
  return { code, out, err };
}

test("delivers title and text unchanged, and masks the token", async () => {
  sent.length = 0;
  const tricky = `it's "quoted" $(touch /tmp/never) \`x\`\n<b>two</b> 😀`;
  const { code, out, err } = await run({ FACTEUR_TITLE: "A \"title\" $HOME", FACTEUR_TEXT: tricky });
  assert.equal(code, 0, err);
  assert.equal(sent[0]?.subject, '[octo/hello] A "title" $HOME');
  assert.ok(sent[0]?.text.endsWith(`\n\n${tricky}\n`));
  assert.equal(out.split("\n").filter((line) => line.includes(lastToken)).length, 1);
  assert.ok(out.includes(`::add-mask::${lastToken}`));
});

test("cuts a very long text instead of failing", async () => {
  sent.length = 0;
  const { code, err } = await run({ FACTEUR_TEXT: "😀".repeat(20_000) });
  assert.equal(code, 0, err);
  assert.ok(sent[0]?.text.endsWith("😀…\n"));
});

test("tries again when the Worker is down for a moment", async () => {
  sent.length = 0;
  failures = 1;
  const { code, err } = await run({});
  assert.equal(code, 0, err);
  assert.equal(sent.length, 1);
});

test("fails when the mail wasn't accepted", async () => {
  failures = 10;
  assert.notEqual((await run({})).code, 0);
  failures = 0;
});

test("says which permission is missing", async () => {
  const { code, out } = await run({ ACTIONS_ID_TOKEN_REQUEST_URL: "" });
  assert.equal(code, 1);
  assert.match(out, /id-token: write/);
});
