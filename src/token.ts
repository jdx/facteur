// Verifies the OIDC token that GitHub signs for a workflow run.
// https://docs.github.com/en/actions/reference/security/oidc

const ISSUER = "https://token.actions.githubusercontent.com";
const JWKS_URL = `${ISSUER}/.well-known/jwks`;
const KEYS_MAX_AGE_MS = 60 * 60 * 1000;
// A token with an unknown key makes us look for new keys, but not more often.
const KEYS_MIN_AGE_MS = 60 * 1000;
const CLOCK_SKEW_S = 30;

// `pull_request_target` is left out on purpose: it runs on the default branch,
// but for a change from outside.
const EVENTS = new Set(["push", "schedule", "workflow_dispatch", "workflow_run"]);

export interface Policy {
  audience: string;
  ownerIds: Set<string>;
  ref: string;
}

export interface Run {
  repository: string;
  repositoryId: string;
  workflowRef: string;
  event: string;
  url: string;
}

/** The token is not valid, or its run may not send. The message is for the caller. */
export class Refused extends Error {
  readonly status: 401 | 403;
  constructor(status: 401 | 403, message: string) {
    super(message);
    this.status = status;
  }
}

type Jwk = JsonWebKey & { kid?: string };
export type FetchKeys = () => Promise<Jwk[]>;

export async function fetchGitHubKeys(): Promise<Jwk[]> {
  const response = await fetch(JWKS_URL, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`GitHub's keys: HTTP ${response.status}`);
  const { keys } = (await response.json()) as { keys: Jwk[] };
  return keys;
}

export class Verifier {
  #fetchKeys: FetchKeys;
  #keys: Jwk[] = [];
  #fetchedAt = -Infinity;

  constructor(fetchKeys: FetchKeys = fetchGitHubKeys) {
    this.#fetchKeys = fetchKeys;
  }

  /** Throws `Refused` for a bad token, and any other error if GitHub's keys can't be read. */
  async verify(token: string, policy: Policy, now = Date.now()): Promise<Run> {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Refused(401, "malformed token");
    const [head, payload, signature] = parts as [string, string, string];
    const { alg, kid } = decodeJson(head);
    if (alg !== "RS256" || typeof kid !== "string") throw new Refused(401, "unsupported token");

    const jwk = await this.#key(kid, now);
    if (!jwk) throw new Refused(401, "unknown signing key");
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e } as JsonWebKey,
      algorithm,
      false,
      ["verify"],
    );
    const signed = new TextEncoder().encode(`${head}.${payload}`);
    if (!(await crypto.subtle.verify(algorithm, key, decode(signature), signed))) {
      throw new Refused(401, "bad signature");
    }
    return check(decodeJson(payload), policy, now / 1000);
  }

  async #key(kid: string, now: number): Promise<Jwk | undefined> {
    const find = () => this.#keys.find((key) => key.kid === kid && key.kty === "RSA");
    const age = now - this.#fetchedAt;
    if (age > KEYS_MAX_AGE_MS || (!find() && age > KEYS_MIN_AGE_MS)) {
      this.#keys = await this.#fetchKeys();
      this.#fetchedAt = now;
    }
    return find();
  }
}

function check(claims: Record<string, unknown>, policy: Policy, now: number): Run {
  if (claims.iss !== ISSUER) throw new Refused(401, "wrong issuer");
  if (claims.aud !== policy.audience) throw new Refused(401, "wrong audience");
  if (typeof claims.exp !== "number" || claims.exp <= now - CLOCK_SKEW_S) {
    throw new Refused(401, "expired token");
  }
  if (typeof claims.nbf !== "number" || claims.nbf > now + CLOCK_SKEW_S) {
    throw new Refused(401, "token is not valid yet");
  }

  // The ID, not the name: a name can be given up and taken by someone else.
  if (!policy.ownerIds.has(text(claims, "repository_owner_id"))) {
    throw new Refused(403, "this repository may not send");
  }
  if (claims.ref !== policy.ref) throw new Refused(403, `only runs on ${policy.ref} may send`);
  const event = text(claims, "event_name");
  if (!EVENTS.has(event)) throw new Refused(403, `${event} runs may not send`);

  const repository = text(claims, "repository");
  const attempt = text(claims, "run_attempt");
  return {
    repository,
    repositoryId: text(claims, "repository_id"),
    workflowRef: text(claims, "workflow_ref"),
    event,
    url: `https://github.com/${repository}/actions/runs/${text(claims, "run_id")}/attempts/${attempt}`,
  };
}

function text(claims: Record<string, unknown>, name: string): string {
  const value = claims[name];
  if (typeof value !== "string" || value === "") throw new Refused(401, `token has no ${name}`);
  return value;
}

function decode(part: string): Uint8Array<ArrayBuffer> {
  try {
    const binary = atob(part.replaceAll("-", "+").replaceAll("_", "/"));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    throw new Refused(401, "malformed token");
  }
}

function decodeJson(part: string): Record<string, unknown> {
  const bytes = decode(part);
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof value === "object" && value !== null) return value as Record<string, unknown>;
  } catch {
    // Reported below, like any other shape we don't expect.
  }
  throw new Refused(401, "malformed token");
}
