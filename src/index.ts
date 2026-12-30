import { type Env, handle } from "./handler.ts";
import { Verifier } from "./token.ts";

const verifier = new Verifier();

export default {
  fetch: (request: Request, env: Env) => handle(request, env, verifier),
};
