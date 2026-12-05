import { createHash } from "node:crypto";
import {
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  decodeProtectedHeader,
  jwtVerify,
} from "jose";

const knownAlgorithms = new Set([
  "EdDSA",
  "ES256",
  "ES384",
  "ES512",
  "HS256",
  "HS384",
  "HS512",
  "PS256",
  "PS384",
  "PS512",
  "RS256",
  "RS384",
  "RS512",
]);
const validatedClaims = new Set(["aud", "exp", "iat", "iss", "nbf", "sub"]);

function getErrorDetails(error) {
  const details = {
    errorName:
      error && typeof error.name === "string" ? error.name : "UnknownError",
    errorCode:
      error && typeof error.code === "string" ? error.code : "UNKNOWN",
  };
  if (error && typeof error.claim === "string") {
    details.failedClaim = validatedClaims.has(error.claim)
      ? error.claim
      : "other";
  }
  return details;
}

function fingerprint(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    return null;
  }
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function getKeySetMetadata(jwks) {
  const keySet = jwks.jwks();
  const keys = Array.isArray(keySet?.keys) ? keySet.keys : [];
  return {
    keyCount: keys.length,
    algorithms: [
      ...new Set(
        keys.map((key) =>
          knownAlgorithms.has(key.alg) ? key.alg : "unspecified-or-other",
        ),
      ),
    ],
    keyFingerprints: keys
      .map((key) => fingerprint(key.kid))
      .filter(Boolean),
  };
}

function getTokenDiagnostics(token, jwks, issuer, audience) {
  const details = {};
  let header;
  let payload;

  try {
    header = decodeProtectedHeader(token);
    details.tokenAlgorithm = knownAlgorithms.has(header.alg)
      ? header.alg
      : "unspecified-or-other";
    details.tokenKeyFingerprint = fingerprint(header.kid);
  } catch {
    details.tokenHeaderDecoded = false;
  }

  try {
    payload = decodeJwt(token);
    const tokenAudiences = Array.isArray(payload.aud)
      ? payload.aud
      : [payload.aud];
    const expectedAudiences = Array.isArray(audience) ? audience : [audience];
    details.issuerMatches = payload.iss === issuer;
    details.audienceMatches = expectedAudiences.some((expected) =>
      tokenAudiences.includes(expected),
    );
    details.remainingLifetimeSeconds =
      typeof payload.exp === "number"
        ? payload.exp - Math.floor(Date.now() / 1000)
        : null;
  } catch {
    details.tokenClaimsDecoded = false;
  }

  if (header) {
    try {
      const keys = jwks.jwks()?.keys ?? [];
      const matchingKey = keys.find(
        (key) => typeof header.kid === "string" && key.kid === header.kid,
      );
      details.jwksKeyIdMatches = Boolean(matchingKey);
      details.jwksAlgorithmMatches = matchingKey
        ? !matchingKey.alg || matchingKey.alg === header.alg
        : false;
    } catch {
      details.jwksKeySetAvailable = false;
    }
  }

  return details;
}

export function requireAuth({ jwksUrl, issuer, audience, logger = console }) {
  const jwksAddress = new URL(jwksUrl);
  const safeJwksUrl = `${jwksAddress.origin}${jwksAddress.pathname}`;
  const log = (level, event, details) => {
    logger[level](`[booknook-auth] ${event}`, details);
  };
  const jwks = createRemoteJWKSet(jwksAddress, {
    [customFetch]: async (input, init) => {
      const startedAt = Date.now();
      let response;
      try {
        response = await fetch(input, init);
      } catch (error) {
        log("error", "jwks-fetch-failed", {
          url: safeJwksUrl,
          ...getErrorDetails(error),
          durationMs: Date.now() - startedAt,
        });
        throw error;
      }

      let keyMetadata = { keySetDecoded: false };
      if (response.status === 200) {
        try {
          const keySet = await response.clone().json();
          const keys = Array.isArray(keySet?.keys) ? keySet.keys : [];
          keyMetadata = {
            keySetDecoded: true,
            keyCount: keys.length,
            algorithms: [
              ...new Set(
                keys.map((key) =>
                  knownAlgorithms.has(key.alg)
                    ? key.alg
                    : "unspecified-or-other",
                ),
              ),
            ],
            keyFingerprints: keys
              .map((key) => fingerprint(key.kid))
              .filter(Boolean),
          };
        } catch {
          keyMetadata = { keySetDecoded: false };
        }
      }

      log("info", "jwks-fetch-completed", {
        url: safeJwksUrl,
        status: response.status,
        durationMs: Date.now() - startedAt,
        ...keyMetadata,
      });
      return response;
    },
  });

  log("info", "jwt-verifier-configured", {
    jwksUrl: safeJwksUrl,
    issuer: new URL(issuer).origin,
    audience,
    jwksCacheMaxAgeMs: 600000,
    jwksCooldownMs: 30000,
  });

  return async (req, res, next) => {
    const authorization = req.get("authorization");
    const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];

    if (!token) {
      return res.status(401).json({ message: "Authentication is required." });
    }

    try {
      const { payload } = await jwtVerify(token, jwks, { issuer, audience });
      if (typeof payload.sub !== "string" || payload.sub.length === 0) {
        return res.status(401).json({ message: "The authentication token is invalid." });
      }

      req.auth = {
        userId: payload.sub,
        email: typeof payload.email === "string" ? payload.email : null,
        name: typeof payload.name === "string" ? payload.name : null,
        image: typeof payload.image === "string" ? payload.image : null,
      };
      return next();
    } catch (error) {
      log("warn", "jwt-verification-rejected", {
        ...getErrorDetails(error),
        expectedIssuer: new URL(issuer).origin,
        expectedAudience: audience,
        jwksUrl: safeJwksUrl,
        jwksCacheFresh: jwks.fresh,
        jwksCoolingDown: jwks.coolingDown,
        ...getKeySetMetadata(jwks),
        ...getTokenDiagnostics(token, jwks, issuer, audience),
      });
      return res.status(401).json({ message: "The authentication token is invalid or expired." });
    }
  };
}
