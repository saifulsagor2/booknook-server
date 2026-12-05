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

async function startJwtTestServer(t, audience = API_JWT_AUDIENCE) {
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
    .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
    .setSubject("reader-123")
    .setIssuer(issuer)
    .setAudience(audience)
    .setExpirationTime("5m")
    .sign(privateKey);

  const appServer = createApp("http://localhost:3000", {
    config: {
      betterAuthUrl: issuer,
    },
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
  };
}

test("Express accepts only valid Next BetterAuth JWTs on protected profile API", async (t) => {
  const { baseUrl, token } = await startJwtTestServer(t);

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
});

test("Express JWT configuration uses the Next.js issuer and BookNook audience", () => {
  assert.equal(API_JWT_AUDIENCE, "booknook-api");
});

test("Express rejects a JWT with the wrong audience", async (t) => {
  const { baseUrl, token } = await startJwtTestServer(t, "different-audience");
  const response = await fetch(`${baseUrl}/api/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 401);
});
