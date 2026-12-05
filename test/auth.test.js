import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import test from "node:test";
import {
  exportJWK,
  generateKeyPair,
  SignJWT,
} from "jose";
import { createApp } from "../src/app.js";
import { API_JWT_AUDIENCE } from "../src/config/auth.js";

async function startJwtTestServer(
  t,
  audience = API_JWT_AUDIENCE,
  tokenIssuer,
  tokenKid,
) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.use = "sig";
  jwk.alg = "RS256";
  jwk.kid = "booknook-next-auth";

  const jwksServer = express();
  jwksServer.get("/api/auth/jwks", (_req, res) => {
    res.json({ keys: [jwk] });
  });
  const jwksListener = jwksServer.listen(0, "127.0.0.1");
  await once(jwksListener, "listening");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        jwksListener.close((error) => (error ? reject(error) : resolve()));
      }),
  );

  const issuer = `http://127.0.0.1:${jwksListener.address().port}`;
  const token = await new SignJWT({
    email: "reader@booknook.test",
    name: "BookNook Reader",
  })
    .setProtectedHeader({ alg: "RS256", kid: tokenKid ?? jwk.kid })
    .setSubject("reader-123")
    .setIssuer(tokenIssuer ?? issuer)
    .setAudience(audience)
    .setExpirationTime("5m")
    .sign(privateKey);

  const diagnostics = [];
  const logger = Object.fromEntries(
    ["error", "info", "warn"].map((level) => [
      level,
      (message, details) => diagnostics.push({ level, message, details }),
    ]),
  );
  const appServer = createApp("http://localhost:3000", {
    config: {
      betterAuthUrl: issuer,
    },
    logger,
  }).listen(0, "127.0.0.1");
  await once(appServer, "listening");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        appServer.close((error) => (error ? reject(error) : resolve()));
      }),
  );

  return {
    baseUrl: `http://127.0.0.1:${appServer.address().port}`,
    token,
    diagnostics,
  };
}

test("Express accepts only valid Next BetterAuth JWTs on protected profile API", async (t) => {
  const { baseUrl, token, diagnostics } = await startJwtTestServer(t);

  const unauthenticated = await fetch(`${baseUrl}/api/me`);
  assert.equal(unauthenticated.status, 401);

  const invalid = await fetch(`${baseUrl}/api/me`, {
    headers: { Authorization: "Bearer not-a-valid-token" },
  });
  assert.equal(invalid.status, 401);

  const valid = await fetch(`${baseUrl}/api/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(valid.status, 200);
  assert.equal((await valid.json()).user.id, "reader-123");

  const jwksFetch = diagnostics.find(({ message }) =>
    message.endsWith("jwks-fetch-completed"),
  );
  assert.equal(jwksFetch.details.status, 200);
  assert.equal(jwksFetch.details.keyCount, 1);
  assert.deepEqual(jwksFetch.details.algorithms, ["RS256"]);
});

test("Express JWT configuration uses the Next.js issuer and BookNook audience", () => {
  assert.equal(API_JWT_AUDIENCE, "booknook-api");
});

test("Express rejects a JWT with the wrong audience", async (t) => {
  const { baseUrl, token, diagnostics } = await startJwtTestServer(
    t,
    "different-audience",
  );
  const response = await fetch(`${baseUrl}/api/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 401);

  const rejection = diagnostics.find(({ message }) =>
    message.endsWith("jwt-verification-rejected"),
  );
  assert.equal(rejection.details.errorCode, "ERR_JWT_CLAIM_VALIDATION_FAILED");
  assert.equal(rejection.details.failedClaim, "aud");
  assert.equal(rejection.details.issuerMatches, true);
  assert.equal(rejection.details.audienceMatches, false);
  assert.equal(JSON.stringify(diagnostics).includes(token), false);
});

test("Express diagnostics identify a JWT issuer mismatch without logging claims", async (t) => {
  const { baseUrl, token, diagnostics } = await startJwtTestServer(
    t,
    API_JWT_AUDIENCE,
    "https://wrong-issuer.example",
  );
  const response = await fetch(`${baseUrl}/api/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 401);

  const rejection = diagnostics.find(({ message }) =>
    message.endsWith("jwt-verification-rejected"),
  );
  assert.equal(rejection.details.errorCode, "ERR_JWT_CLAIM_VALIDATION_FAILED");
  assert.equal(rejection.details.failedClaim, "iss");
  assert.equal(rejection.details.issuerMatches, false);
  assert.equal(rejection.details.audienceMatches, true);
  assert.equal(JSON.stringify(diagnostics).includes(token), false);
});

test("Express diagnostics identify a signing-key mismatch without logging key IDs", async (t) => {
  const mismatchedKid = "unpublished-test-key";
  const { baseUrl, token, diagnostics } = await startJwtTestServer(
    t,
    API_JWT_AUDIENCE,
    undefined,
    mismatchedKid,
  );
  const response = await fetch(`${baseUrl}/api/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 401);

  const rejection = diagnostics.find(({ message }) =>
    message.endsWith("jwt-verification-rejected"),
  );
  assert.equal(rejection.details.errorCode, "ERR_JWKS_NO_MATCHING_KEY");
  assert.equal(rejection.details.jwksKeyIdMatches, false);
  assert.equal(
    JSON.stringify(diagnostics).includes(mismatchedKid),
    false,
  );
  assert.equal(JSON.stringify(diagnostics).includes(token), false);
});
