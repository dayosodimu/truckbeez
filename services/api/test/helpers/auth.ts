/**
 * A fake token issuer for BR-82 tests: a fresh key pair per run (no keys in the repo,
 * non-negotiable #3), a local JWKS, and a helper to mint access tokens.
 */
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";

export const TEST_ISSUER = "https://auth.test.truckbeez.invalid/";
export const TEST_AUDIENCE = "truckbeez-driver-app";
export const TEST_JWKS_URL = "https://auth.test.truckbeez.invalid/.well-known/jwks.json";

/** AUTH_* values for loadConfig. Public values, not secrets. */
export const authEnv = () => ({ AUTH_ISSUER: TEST_ISSUER, AUTH_AUDIENCE: TEST_AUDIENCE, AUTH_JWKS_URL: TEST_JWKS_URL });

export interface FakeIssuer {
  keys: ReturnType<typeof createLocalJWKSet>;
  /** Signs a token; override claims or the header algorithm to build bad tokens. */
  token(claims?: JWTPayload & { sub?: string }, options?: { expiresIn?: string | number; issuer?: string; audience?: string }): Promise<string>;
  /** A token signed by a different key that the issuer's JWKS doesn't contain. */
  foreignToken(sub?: string): Promise<string>;
}

export async function fakeIssuer(): Promise<FakeIssuer> {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "ES256", use: "sig" };
  const keys = createLocalJWKSet({ keys: [jwk] });
  const other = await generateKeyPair("ES256");

  const sign = (key: CryptoKey, claims: JWTPayload, opts: { expiresIn?: string | number; issuer?: string; audience?: string }) => {
    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: "ES256", kid: "test-key" })
      .setIssuedAt()
      .setIssuer(opts.issuer ?? TEST_ISSUER)
      .setAudience(opts.audience ?? TEST_AUDIENCE);
    if (opts.expiresIn !== undefined) jwt.setExpirationTime(opts.expiresIn);
    return jwt.sign(key);
  };

  return {
    keys,
    token: (claims = { sub: "driver-1" }, opts = {}) => sign(privateKey, claims, { expiresIn: "15m", ...opts }),
    foreignToken: (sub = "driver-1") => sign(other.privateKey, { sub }, { expiresIn: "15m" }),
  };
}
