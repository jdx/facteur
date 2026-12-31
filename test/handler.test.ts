import assert from "node:assert/strict";
import { test } from "node:test";
import { type Env, handle } from "../src/handler.ts";
import { MAX_HTML_BYTES, MAX_TEXT, MAX_TITLE, recipient } from "../src/mail.ts";
import { Verifier } from "../src/token.ts";
import { AUDIENCE, claims, createSigner } from "./github.ts";

const signer = await createSigner();
const stranger = await createSigner();

function setup(overrides: Partial<Env> = {}) {
  const sent: Parameters<Env["EMAIL"]["send"]>[0][] = [];
  const limited: string[] = [];
  const env: Env = {
    AUDIENCE,
    OWNER_IDS: "5, 7",
    REF: "refs/heads/main",
    MAIL_FROM: "facteur@ci.example.com",
    MAIL_TO: "you@example.com",
    EMAIL: { send: async (mail) => void sent.push(mail) },
    LIMITER: {
      limit: async ({ key }) => {
        limited.push(key);
        return { success: true };
      },
    },
    ...overrides,
  };
  const verifier = new Verifier(async () => [signer.jwk]);
  const post = (token: string, body: unknown = { title: "Docs failed", text: "Look at it." }) =>
    handle(
      new Request(`${AUDIENCE}/`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      env,
      verifier,
    );
  return { env, sent, limited, verifier, post };
}

test("sends a mail with the facts from the token first", async () => {
  const { post, sent, limited } = setup();
  const response = await post(await signer.sign());
  assert.equal(response.status, 200);
  assert.deepEqual(limited, ["42"]);
  assert.deepEqual(sent, [
    {
      from: { name: "facteur", email: "facteur@ci.example.com" },
      to: "you@example.com",
      subject: "[octo/hello] Docs failed",
      text: [
        "Repository: octo/hello",
        "Workflow: octo/hello/.github/workflows/notify.yml@refs/heads/main",
        "Event: workflow_run",
        "Run: https://github.com/octo/hello/actions/runs/1001/attempts/2",
        "",
        "----------------------------------------",
        "",
        "Look at it.",
        "",
      ].join("\n"),
    },
  ]);
});

test("sends HTML next to the text, with the escaped facts first", async () => {
  const { post, sent } = setup();
  const token = await signer.sign({
    ...claims(),
    workflow_ref: "octo/hello/.github/workflows/a<b>&c.yml@refs/heads/main",
  });
  const html = "<table><tr><td>12 😀</td></tr></table>";
  assert.equal((await post(token, { title: "Report", text: "12", html })).status, 200);
  assert.ok(sent[0]?.text.endsWith("\n\n12\n"));
  assert.equal(
    sent[0]?.html,
    [
      "<p>Repository: octo/hello<br>",
      "Workflow: octo/hello/.github/workflows/a&lt;b&gt;&amp;c.yml@refs/heads/main<br>",
      "Event: workflow_run<br>",
      "Run: https://github.com/octo/hello/actions/runs/1001/attempts/2</p>",
      "<hr>",
      html,
      "",
    ].join("\n"),
  );
});

test("takes the longest HTML and text together", async () => {
  const { post, sent } = setup();
  const body = { title: "Report", text: "😀".repeat(MAX_TEXT), html: '"'.repeat(MAX_HTML_BYTES) };
  assert.equal((await post(await signer.sign(), body)).status, 200);
  assert.ok(sent[0]?.html?.includes(body.html));
});

test("counts the HTML in bytes", async () => {
  const { post, sent } = setup();
  const html = "é".repeat(MAX_HTML_BYTES / 2);
  assert.equal((await post(await signer.sign(), { title: "Report", text: "", html })).status, 200);
  assert.ok(sent[0]?.html?.includes(html));
});

test("the caller can't choose sender, recipient or repository", async () => {
  const { post, sent } = setup();
  await post(await signer.sign(), {
    title: "x",
    text: "",
    to: "other@example.org",
    from: "boss@example.com",
    repository: "octo/other",
  });
  assert.equal(sent[0]?.to, "you@example.com");
  assert.equal(sent[0]?.from.email, "facteur@ci.example.com");
  assert.equal(sent[0]?.subject, "[octo/hello] x");
});

test("writes to an address for each repository", async () => {
  const { post, sent } = setup({ MAIL_TO: "{repo}@ci.example.com" });
  await post(await signer.sign());
  assert.equal(sent[0]?.to, "hello@ci.example.com");

  const to = (repository: string) =>
    recipient("{repo}@ci.example.com", { repository } as Parameters<typeof recipient>[1]);
  assert.equal(to("octo/expr.rs"), "expr-rs@ci.example.com");
  assert.equal(to("octo/.github"), "github@ci.example.com");
  assert.equal(to("octo/Mixed_Case-1"), "mixed_case-1@ci.example.com");
  assert.equal(to("octo/a@example.org,b"), "a-example-org-b@ci.example.com");
  assert.equal(to("octo/..."), "unnamed@ci.example.com");
  assert.equal(to(`octo/${"x".repeat(100)}`), `${"x".repeat(64)}@ci.example.com`);
});

const now = Math.floor(Date.now() / 1000);
const refusals: [string, number, object][] = [
  ["another issuer", 401, { iss: "https://example.org" }],
  ["another audience", 401, { aud: "https://github.com/octo" }],
  ["a list of audiences", 401, { aud: [AUDIENCE] }],
  ["an expired token", 401, { exp: now - 60 }],
  ["a token without expiry", 401, { exp: undefined }],
  ["a token from the future", 401, { nbf: now + 300 }],
  ["another owner", 403, { repository_owner_id: "8" }],
  ["an owner whose ID only contains an allowed one", 403, { repository_owner_id: "77" }],
  ["another branch", 403, { ref: "refs/heads/feature" }],
  ["a tag with the branch's name", 403, { ref: "refs/tags/main" }],
  ["a pull request", 403, { ref: "refs/pull/1/merge", event_name: "pull_request" }],
  ["pull_request_target on main", 403, { event_name: "pull_request_target" }],
  ["issue_comment on main", 403, { event_name: "issue_comment" }],
  ["a token without a run", 401, { run_id: undefined }],
];
for (const [name, status, change] of refusals) {
  test(`refuses ${name}`, async () => {
    const { post, sent, limited } = setup();
    const response = await post(await signer.sign({ ...claims(), ...change }));
    assert.equal(response.status, status);
    assert.deepEqual([sent, limited], [[], []]);
  });
}

test("refuses tokens that GitHub didn't sign", async () => {
  const { post, sent } = setup();
  const good = await signer.sign();
  const [head, , signature] = good.split(".");
  const payload = Buffer.from(JSON.stringify({ ...claims(), repository: "octo/x" }));
  const none = Buffer.from(JSON.stringify({ alg: "none", kid: "test-key" })).toString("base64url");
  for (const token of [
    await stranger.sign(),
    `${head}.${payload.toString("base64url")}.${signature}`,
    `${none}.${good.split(".")[1]}.`,
    await signer.sign(claims(), { alg: "HS256", kid: "test-key" }),
    await signer.sign(claims(), { alg: "RS256", kid: "other" }),
    "a.b.c",
    "%.%.%",
    "nonsense",
  ]) {
    assert.equal((await post(token)).status, 401, token.slice(0, 40));
  }
  assert.deepEqual(sent, []);
});

test("refuses requests without a token, other methods and other paths", async () => {
  const { env, verifier } = setup();
  const status = async (path: string, init?: RequestInit) =>
    (await handle(new Request(AUDIENCE + path, init), env, verifier)).status;
  assert.equal(await status("/", { method: "POST" }), 401);
  assert.equal(await status("/"), 405);
  assert.equal(await status("/other", { method: "POST" }), 404);
});

test("refuses bodies it can't use", async () => {
  const { post, sent } = setup();
  const token = await signer.sign();
  for (const body of [
    "{",
    "null",
    { text: "no title" },
    { title: " ", text: "" },
    { title: "no text" },
    { title: 1, text: "" },
    { title: "large", text: "x".repeat(600_000) },
    { title: "html", text: "", html: 1 },
    { title: "html", text: "", html: null },
    { title: "html", text: "", html: "x".repeat(MAX_HTML_BYTES + 1) },
    { title: "html", text: "", html: "é".repeat(MAX_HTML_BYTES / 2 + 1) },
  ]) {
    assert.equal((await post(token, body)).status, 400);
  }
  assert.deepEqual(sent, []);
});

test("cuts what is too long and keeps the title on one line", async () => {
  const { post, sent } = setup();
  await post(await signer.sign(), {
    title: `a\r\nBcc: b@example.org\u2028\u202e${"😀".repeat(200)}`,
    text: "y".repeat(MAX_TEXT + 1),
  });
  const { subject, text } = sent[0]!;
  assert.match(subject, /^\[octo\/hello\] a Bcc: b@example\.org 😀+…$/u);
  assert.equal([...subject].length, "[octo/hello] ".length + MAX_TITLE);
  assert.ok(text.endsWith("y…\n"));
});

test("stops a repository that sends too much", async () => {
  const { post, sent } = setup({ LIMITER: { limit: async () => ({ success: false }) } });
  const response = await post(await signer.sign());
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "60");
  assert.deepEqual(sent, []);
});

test("doesn't show the address when sending fails", async () => {
  const send = async () => {
    throw new Error("you@example.com is not allowed");
  };
  const { post } = setup({ EMAIL: { send } });
  const response = await post(await signer.sign());
  assert.equal(response.status, 502);
  assert.doesNotMatch(await response.text(), /you@/);
});

test("keeps GitHub's keys, and looks for new ones at most once a minute", async () => {
  const policy = { audience: AUDIENCE, ownerIds: new Set(["7"]), ref: "refs/heads/main" };
  const next = await createSigner("next");
  let keys = [signer.jwk];
  let fetched = 0;
  const verifier = new Verifier(async () => (fetched++, keys));
  const start = Date.now();
  await verifier.verify(await signer.sign(), policy, start);
  await verifier.verify(await signer.sign(), policy, start + 1000);
  assert.equal(fetched, 1);
  keys = [next.jwk];
  await assert.rejects(verifier.verify(await next.sign(), policy, start + 2000), /unknown/);
  assert.equal(fetched, 1);
  await verifier.verify(await next.sign(), policy, start + 61_000);
  assert.equal(fetched, 2);
});

test("asks for another try when GitHub's keys can't be read", async () => {
  const { env } = setup();
  const verifier = new Verifier(async () => {
    throw new Error("down");
  });
  const request = new Request(`${AUDIENCE}/`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await signer.sign()}` },
  });
  assert.equal((await handle(request, env, verifier)).status, 503);
});
