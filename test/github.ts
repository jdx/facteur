// Stands in for GitHub: signs tokens with a key of its own.
const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

export const AUDIENCE = "https://facteur.example.com";

export const claims = () => {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: "https://token.actions.githubusercontent.com",
    aud: AUDIENCE as unknown,
    iat: now,
    nbf: now - 300,
    exp: now + 300,
    ref: "refs/heads/main",
    event_name: "workflow_run",
    repository: "octo/hello",
    repository_id: "42",
    repository_owner_id: "7",
    run_id: "1001",
    run_attempt: "2",
    workflow_ref: "octo/hello/.github/workflows/notify.yml@refs/heads/main",
  };
};

const base64url = (data: string | ArrayBuffer) =>
  Buffer.from(data as string).toString("base64url");

export async function createSigner(kid = "test-key") {
  const pair = (await crypto.subtle.generateKey(
    { ...algorithm, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = { ...((await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey), kid };
  const sign = async (payload: object = claims(), header: object = { alg: "RS256", kid }) => {
    const signed = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
    const bytes = new TextEncoder().encode(signed);
    const signature = await crypto.subtle.sign(algorithm, pair.privateKey, bytes);
    return `${signed}.${base64url(signature)}`;
  };
  return { jwk, sign };
}
