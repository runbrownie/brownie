import { z } from "zod";

/** Leaf module: no imports from settings or the harness registry, so both can import it without a cycle. */
export const credentialKindSchema = z.enum(["oauth_token", "api_key", "chatgpt", "google"]);
export type CredentialKind = z.infer<typeof credentialKindSchema>;
