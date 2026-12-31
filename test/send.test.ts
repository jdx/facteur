// Runs send.sh against a stand-in for GitHub and the Worker's real handler.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Env, handle } from "../src/handler.ts";
import { Verifier } from "../src/token.ts";
import { claims, createSigner } from "./github.ts";

const signer = await createSigner();
const verifier = new Verifier(async () => [signer.jwk]);
const sent: { subject: string; text: string; html?: string }[] = [];
let failures = 0;
let tokenFailures = 0;
let page = false;
let requests = 0;
let bodyLimit = Infinity;
let drops = 0;
let tokensAsked = 0;
let lastToken = "";
let url = "";

const server = createServer(async (req, res) => {
  const target = new URL(req.url ?? "/", url);
  if (target.pathname === "/token") {
    tokensAsked++;
    assert.equal(req.headers.authorization, "Bearer request-token");
    if (tokenFailures > 0) {
      tokenFailures--;
      res.writeHead(503).end('{"value":"not a token"}');
      return;
    }
    lastToken = await signer.sign({ ...claims(), aud: target.searchParams.get("audience") });
    res.end(JSON.stringify({ value: lastToken }));
    return;
  }
  const body = await text(req);
  requests++;
  if (drops > 0) {
    drops--;
    req.socket.destroy();
    return;
  }
  if (body.length > bodyLimit) {
    res.writeHead(400).end('{"error":"body is too large"}');
    return;
  }
  if (failures > 0) {
    failures--;
    res.writeHead(503).end('{"error":"down"}');
    return;
  }
  if (page) {
    res.end("<h1>Welcome</h1>");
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
const dir = await mkdtemp(join(tmpdir(), "facteur-"));
after(async () => {
  server.close();
  await rm(dir, { recursive: true });
});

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
  assert.ok(!err.includes(lastToken));
});

test("cuts a very long text instead of failing", async () => {
  sent.length = 0;
  const { code, err } = await run({ FACTEUR_TEXT: "😀".repeat(20_000) });
  assert.equal(code, 0, err);
  assert.ok(sent[0]?.text.endsWith("😀…\n"));
});

test("sends the HTML of a file unchanged", async () => {
  sent.length = 0;
  const file = join(dir, "a report.html");
  const html = `<p title="x">it's $HOME \\n 😀</p>\n`;
  await writeFile(file, html);
  const { code, out, err } = await run({ FACTEUR_TEXT: "plain", FACTEUR_HTML_FILE: file });
  assert.equal(code, 0, err);
  assert.ok(sent[0]?.text.endsWith("\n\nplain\n"));
  assert.ok(sent[0]?.html?.endsWith(`<hr>\n${html}\n`));
  assert.doesNotMatch(out, /::warning::/);
});

test("sends only the text when the HTML can't be used", async () => {
  const large = join(dir, "large.html");
  await writeFile(large, "x".repeat(100_001));
  for (const file of [large, join(dir, "missing.html"), dir]) {
    sent.length = 0;
    const { code, out, err } = await run({ FACTEUR_TEXT: "plain", FACTEUR_HTML_FILE: file });
    assert.equal(code, 0, err);
    assert.match(out, /::warning::/);
    assert.ok(sent[0]?.text.endsWith("\n\nplain\n"));
    assert.equal(sent[0]?.html, undefined);
  }
});

test("sends only the text when the Worker refuses the HTML", async () => {
  const file = join(dir, "refused.html");
  const cases = [
    // Six times as large in JSON, so over the limit of the body.
    { html: "\u001b".repeat(100_000), limit: Infinity },
    // A Worker from before HTML.
    { html: "x".repeat(70_000), limit: 64 * 1024 },
  ];
  for (const { html, limit } of cases) {
    sent.length = 0;
    requests = 0;
    bodyLimit = limit;
    await writeFile(file, html);
    const { code, out, err } = await run({ FACTEUR_TEXT: "plain", FACTEUR_HTML_FILE: file });
    bodyLimit = Infinity;
    assert.equal(code, 0, err);
    assert.match(out, /body is too large[^]*::warning::/);
    assert.equal(requests, 2);
    assert.equal(sent.length, 1);
    assert.ok(sent[0]?.text.endsWith("\n\nplain\n"));
    assert.equal(sent[0]?.html, undefined);
  }
});

test("keeps the HTML when the Worker is down for a moment", async () => {
  sent.length = 0;
  failures = 1;
  const file = join(dir, "again.html");
  await writeFile(file, "<p>again</p>");
  const { code, err } = await run({ FACTEUR_TEXT: "plain", FACTEUR_HTML_FILE: file });
  assert.equal(code, 0, err);
  assert.equal(sent.length, 1);
  assert.match(sent[0]?.html ?? "", /again/);
});

test("keeps the HTML when the connection breaks", async () => {
  sent.length = 0;
  requests = 0;
  drops = 2;
  const file = join(dir, "dropped.html");
  await writeFile(file, "<p>dropped</p>");
  const { code, out, err } = await run({ FACTEUR_TEXT: "plain", FACTEUR_HTML_FILE: file });
  assert.equal(code, 0, err);
  assert.equal(requests, 3);
  assert.equal(sent.length, 1);
  assert.match(sent[0]?.html ?? "", /dropped/);
  assert.doesNotMatch(out, /::warning::/);
});

test("tries again when the Worker is down for a moment", async () => {
  sent.length = 0;
  failures = 1;
  const { code, err } = await run({});
  assert.equal(code, 0, err);
  assert.equal(sent.length, 1);
});

test("ignores the body of a failed answer when a later try works", async () => {
  sent.length = 0;
  tokenFailures = 1;
  failures = 1;
  const { code, out, err } = await run({});
  assert.equal(code, 0, err);
  assert.equal(sent.length, 1);
  assert.ok(!out.includes("not a token") && !out.includes("down"), out);
});

test("fails when the mail wasn't accepted", async () => {
  failures = 10;
  const { code, out } = await run({});
  assert.notEqual(code, 0);
  assert.match(out, /"down"/);
  failures = 0;
});

test("doesn't print the token when the Worker can't be reached", async () => {
  const { code, out, err } = await run({ FACTEUR_URL: "http://127.0.0.1:1" });
  assert.notEqual(code, 0);
  assert.equal(out.trim(), `::add-mask::${lastToken}`);
  assert.ok(!err.includes(lastToken));
});

test("fails when something else than the Worker answers", async () => {
  page = true;
  const { code, out } = await run({});
  page = false;
  assert.equal(code, 1);
  assert.match(out, /::error::/);
});

test("accepts a url with a slash at the end", async () => {
  sent.length = 0;
  const { code, err } = await run({ FACTEUR_URL: `${url}/` });
  assert.equal(code, 0, err);
  assert.equal(sent.length, 1);
});

test("asks for no token when the url isn't https", async () => {
  tokensAsked = 0;
  for (const other of ["http://facteur.example.com", "http://127.0.0.1:1@example.com", "example.com", ""]) {
    const { code, out } = await run({ FACTEUR_URL: other });
    assert.equal(code, 1);
    assert.match(out, /https/);
  }
  assert.equal(tokensAsked, 0);
});

test("says which permission is missing", async () => {
  const { code, out } = await run({ ACTIONS_ID_TOKEN_REQUEST_URL: "" });
  assert.equal(code, 1);
  assert.match(out, /id-token: write/);
});
