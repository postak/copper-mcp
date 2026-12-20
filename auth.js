import { OAuth2Client } from "google-auth-library";
import { randomBytes, randomUUID } from "node:crypto";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTokenError,
  TemporarilyUnavailableError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { b64url, decrypt, deriveKey, encrypt, escapeHtml, safeEqual, signJwt, verifyJwt } from "./utils.js";

// Redirect URIs of Claude's own OAuth callback. The code can only reach Claude,
// which binds it to the user's own session, so no extra consent page is needed.
const TRUSTED_REDIRECT_URIS = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const ACCESS_TOKEN_TTL = 3600; // 1 hour
const REFRESH_TOKEN_TTL = 30 * 24 * 3600; // 30 days
const PENDING_AUTH_TTL_MS = 10 * 60 * 1000;
const PENDING_CODE_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_ENTRIES = 1000;
const MAX_CLIENT_ID_LENGTH = 4096;
const MAX_CLIENT_NAME_LENGTH = 100;

export const OAUTH_COOKIE_NAME = "copper_oauth_flow";

export const CONSENT_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'";

function isLoopbackRedirect(url) {
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

function parseCookies(header) {
  const cookies = {};
  for (const part of (header ?? "").split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    cookies[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return cookies;
}

function sendText(res, status, message) {
  res.status(status).type("text/plain").send(message);
}

/**
 * @param {object} options
 * @param {string} options.serverUrl
 * @param {string} options.googleClientId
 * @param {string} options.googleClientSecret
 * @param {string} options.jwtSecret
 * @param {string[]} [options.extraRedirectUris] Exact redirect URIs allowed besides Claude's callbacks and loopback.
 * @param {string[]} [options.allowedDomains] Google Workspace domains (hd claim) users must belong to. Empty: no check.
 * @param {number} [options.maxSessionDays] Absolute session lifetime; refresh stops working after it.
 */
export function createGoogleOAuthProvider({
  serverUrl,
  googleClientId,
  googleClientSecret,
  jwtSecret,
  extraRedirectUris = [],
  allowedDomains = [],
  maxSessionDays = 30,
}) {
  const callbackUrl = new URL("/google/callback", serverUrl).href;
  const secureCookie = new URL(serverUrl).protocol === "https:";
  const maxSessionSeconds = maxSessionDays * 24 * 3600;
  const allowedRedirectUris = new Set([...TRUSTED_REDIRECT_URIS, ...extraRedirectUris]);
  const domains = new Set(allowedDomains.map((d) => d.trim().toLowerCase()).filter(Boolean));

  const clientKey = deriveKey(jwtSecret, "client-id");
  const clientSecretKey = deriveKey(jwtSecret, "client-secret");
  const tokenKey = deriveKey(jwtSecret, "token");
  const encryptionKey = deriveKey(jwtSecret, "google-refresh-token");

  const pendingAuth = new Map();  // flowId  → {clientId, clientName, redirectUri, state, codeChallenge, nonce, consented, expiresAt}
  const pendingCodes = new Map(); // authCode → {email, clientId, redirectUri, codeChallenge, googleRefreshToken, expiresAt}
  // Best-effort, per-instance record of used or revoked token ids. Revocation that holds
  // across instances comes from revoking the Google refresh token (checked on every refresh).
  const revokedJtis = new Map();  // jti → expiry (unix seconds)

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of pendingAuth) if (v.expiresAt < now) pendingAuth.delete(k);
    for (const [k, v] of pendingCodes) if (v.expiresAt < now) pendingCodes.delete(k);
    const nowSec = Math.floor(now / 1000);
    for (const [k, exp] of revokedJtis) if (exp < nowSec) revokedJtis.delete(k);
  }, 60 * 1000);
  cleanup.unref();

  const newGoogleClient = () => new OAuth2Client(googleClientId, googleClientSecret, callbackUrl);

  function isAllowedRedirectUri(uri) {
    if (allowedRedirectUris.has(uri)) return true;
    try {
      return isLoopbackRedirect(new URL(uri));
    } catch {
      return false;
    }
  }

  function deriveClientSecret(clientId) {
    return b64url(deriveKey(clientSecretKey, clientId));
  }

  // Client records are not kept in memory: the client_id is a signed copy of the
  // registered metadata, so it survives restarts and scale-out on Cloud Run and
  // cannot be forged or invented by a caller.
  function decodeClientId(clientId) {
    if (typeof clientId !== "string" || clientId.length > MAX_CLIENT_ID_LENGTH) return undefined;
    // A Claude connector configured by hand (for example a Team connector) can send the
    // Google OAuth client ID as its client_id. Accept it as a public client limited to
    // Claude's own callbacks, so the code can only ever reach Claude.
    if (clientId === googleClientId) {
      return {
        client_id: clientId,
        redirect_uris: [...TRUSTED_REDIRECT_URIS],
        client_name: "Claude",
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      };
    }
    let payload;
    try {
      payload = verifyJwt(clientId, clientKey);
    } catch {
      return undefined;
    }
    if (payload.type !== "client" || !Array.isArray(payload.redirect_uris)) return undefined;
    // Re-check against the current allowlist, in case it has been narrowed since registration.
    if (!payload.redirect_uris.every(isAllowedRedirectUri)) return undefined;

    const isPublic = payload.auth === "none";
    return {
      client_id: clientId,
      client_id_issued_at: payload.iat,
      redirect_uris: payload.redirect_uris,
      client_name: payload.name,
      token_endpoint_auth_method: payload.auth,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...(isPublic ? {} : {
        client_secret: deriveClientSecret(clientId),
        client_secret_expires_at: payload.sexp ?? 0,
      }),
    };
  }

  function issueTokens({ email, clientId, authTime, googleRefreshToken }) {
    const now = Math.floor(Date.now() / 1000);
    const common = { sub: email, iss: serverUrl, aud: serverUrl, iat: now, client_id: clientId, scopes: [] };
    const tokens = {
      access_token: signJwt({ ...common, jti: randomUUID(), exp: now + ACCESS_TOKEN_TTL, type: "access" }, tokenKey),
      token_type: "bearer",
      expires_in: ACCESS_TOKEN_TTL,
    };
    const sessionEnd = authTime + maxSessionSeconds;
    // Without a Google refresh token the user cannot be re-validated, so no refresh token is issued.
    if (googleRefreshToken && sessionEnd > now) {
      tokens.refresh_token = signJwt({
        ...common,
        jti: randomUUID(),
        exp: Math.min(now + REFRESH_TOKEN_TTL, sessionEnd),
        auth_time: authTime,
        grt: encrypt(googleRefreshToken, encryptionKey),
        type: "refresh",
      }, tokenKey);
    }
    return tokens;
  }

  function verifyOwnToken(token, expectedType) {
    let payload;
    try {
      payload = verifyJwt(token, tokenKey);
    } catch {
      return undefined;
    }
    const now = Math.floor(Date.now() / 1000);
    if (payload.type !== expectedType) return undefined;
    if (payload.iss !== serverUrl || payload.aud !== serverUrl) return undefined;
    if (typeof payload.exp !== "number" || payload.exp < now) return undefined;
    if (!payload.jti || revokedJtis.has(payload.jti)) return undefined;
    return payload;
  }

  function redirectToGoogle(flowId, res) {
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("client_id", googleClientId);
    url.searchParams.set("redirect_uri", callbackUrl);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "openid email");
    url.searchParams.set("state", flowId);
    // Offline access gives a Google refresh token, used to re-check the user on every refresh.
    // prompt=consent makes Google return it every time and shows the user what is being granted.
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    // hd is only a hint for Google's account chooser; the hd claim is checked in the callback.
    // With several domains, "*" limits the chooser to Workspace accounts.
    if (domains.size > 0) url.searchParams.set("hd", domains.size === 1 ? [...domains][0] : "*");
    res.redirect(url.toString());
  }

  function renderConsentPage(res, flowId, pending) {
    const redirectHost = new URL(pending.redirectUri).host;
    const name = pending.clientName ? escapeHtml(pending.clientName) : "An unnamed application";
    res.status(200)
      .set("Content-Security-Policy", CONSENT_PAGE_CSP)
      .set("Cache-Control", "no-store")
      .type("html")
      .send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Authorize access to Copper CRM</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0b0f19; color: #f3f4f6; display: flex; justify-content: center; padding: 4rem 1rem; }
    main { max-width: 480px; background: #161c2d; border: 1px solid #2a3147; border-radius: 16px; padding: 2rem; }
    h1 { font-size: 1.4rem; margin-top: 0; }
    code { background: #0b0f19; padding: 0.1rem 0.35rem; border-radius: 4px; }
    .warn { color: #fbbf24; }
    .actions { display: flex; gap: 1rem; margin-top: 1.5rem; }
    button { flex: 1; padding: 0.75rem; border-radius: 8px; border: 1px solid #2a3147; font-size: 1rem; cursor: pointer; }
    .allow { background: #6366f1; color: #fff; border-color: #6366f1; }
    .deny { background: transparent; color: #f3f4f6; }
  </style>
</head>
<body>
  <main>
    <h1>Authorize access to Copper CRM</h1>
    <p><strong>${name}</strong> (name given by the application, not verified) asks for access to Copper CRM with your account.</p>
    <p>After you sign in, the authorization is sent to <code>${escapeHtml(redirectHost)}</code>.</p>
    <p class="warn">Allow only if you started this connection yourself and you trust this application. It will be able to read and change CRM data.</p>
    <form method="POST" action="/oauth/consent">
      <input type="hidden" name="flow" value="${escapeHtml(flowId)}">
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny">Cancel</button>
        <button class="allow" type="submit" name="decision" value="allow">Allow</button>
      </div>
    </form>
  </main>
</body>
</html>`);
  }

  // Returns the pending flow if the request comes from the browser that started it.
  function takeBoundFlow(req, flowId) {
    const pending = typeof flowId === "string" ? pendingAuth.get(flowId) : undefined;
    if (!pending || pending.expiresAt < Date.now()) return undefined;
    const nonce = parseCookies(req.headers.cookie)[OAUTH_COOKIE_NAME];
    if (!nonce || !safeEqual(nonce, pending.nonce)) return undefined;
    return pending;
  }

  return {
    get clientsStore() {
      return {
        getClient: async (clientId) => decodeClientId(clientId),

        registerClient: async (client) => {
          const redirectUris = client.redirect_uris ?? [];
          const rejected = redirectUris.filter((uri) => !isAllowedRedirectUri(uri));
          if (redirectUris.length === 0 || rejected.length > 0) {
            throw new InvalidClientMetadataError(
              `redirect_uri not allowed: ${rejected.join(", ") || "(none given)"}. ` +
              "Allowed: Claude's callback URLs, http loopback addresses, and COPPER_ALLOWED_REDIRECT_URIS.",
            );
          }
          const auth = client.token_endpoint_auth_method ?? "client_secret_post";
          const iat = Math.floor(Date.now() / 1000);
          const clientId = signJwt({
            type: "client",
            redirect_uris: redirectUris,
            name: client.client_name?.slice(0, MAX_CLIENT_NAME_LENGTH),
            auth,
            iat,
            ...(auth === "none" ? {} : { sexp: client.client_secret_expires_at ?? 0 }),
          }, clientKey);
          const registered = decodeClientId(clientId);
          return { ...client, ...registered };
        },
      };
    },

    async authorize(client, params, res) {
      // The SDK already checked that redirectUri is one of the client's registered URIs.
      if (!isAllowedRedirectUri(params.redirectUri)) {
        throw new InvalidRequestError("redirect_uri not allowed");
      }
      if (pendingAuth.size >= MAX_PENDING_ENTRIES) {
        throw new TemporarilyUnavailableError("Too many sign-ins in progress, please retry later");
      }

      const flowId = randomUUID();
      const nonce = b64url(randomBytes(32));
      const pending = {
        clientId: client.client_id,
        clientName: client.client_name,
        redirectUri: params.redirectUri,
        state: params.state,
        codeChallenge: params.codeChallenge,
        nonce,
        consented: TRUSTED_REDIRECT_URIS.has(params.redirectUri),
        expiresAt: Date.now() + PENDING_AUTH_TTL_MS,
      };
      pendingAuth.set(flowId, pending);

      // Binds the flow to this browser: the consent POST and the Google callback must carry it.
      res.cookie(OAUTH_COOKIE_NAME, nonce, {
        httpOnly: true,
        secure: secureCookie,
        sameSite: "lax",
        path: "/",
        maxAge: PENDING_AUTH_TTL_MS,
      });

      if (pending.consented) {
        redirectToGoogle(flowId, res);
      } else {
        renderConsentPage(res, flowId, pending);
      }
    },

    async handleConsent(req, res) {
      const { flow: flowId, decision } = req.body ?? {};
      const pending = takeBoundFlow(req, flowId);
      if (!pending) {
        sendText(res, 400, "Invalid or expired sign-in request. Please restart the sign-in from your application.");
        return;
      }
      if (decision !== "allow") {
        pendingAuth.delete(flowId);
        const url = new URL(pending.redirectUri);
        url.searchParams.set("error", "access_denied");
        url.searchParams.set("error_description", "The user denied the request");
        if (pending.state) url.searchParams.set("state", pending.state);
        res.redirect(url.toString());
        return;
      }
      pending.consented = true;
      redirectToGoogle(flowId, res);
    },

    async challengeForAuthorizationCode(client, authorizationCode) {
      const entry = pendingCodes.get(authorizationCode);
      if (!entry || entry.expiresAt < Date.now() || entry.clientId !== client.client_id) {
        throw new InvalidGrantError("Invalid or expired authorization code");
      }
      return entry.codeChallenge;
    },

    async exchangeAuthorizationCode(client, authorizationCode, _codeVerifier, redirectUri) {
      const entry = pendingCodes.get(authorizationCode);
      pendingCodes.delete(authorizationCode);
      if (!entry || entry.expiresAt < Date.now()) {
        throw new InvalidGrantError("Invalid or expired authorization code");
      }
      if (entry.clientId !== client.client_id) {
        throw new InvalidGrantError("Authorization code was issued to another client");
      }
      if (redirectUri !== undefined && redirectUri !== entry.redirectUri) {
        throw new InvalidGrantError("redirect_uri does not match the authorization request");
      }
      return issueTokens({
        email: entry.email,
        clientId: client.client_id,
        authTime: Math.floor(Date.now() / 1000),
        googleRefreshToken: entry.googleRefreshToken,
      });
    },

    async exchangeRefreshToken(client, refreshToken) {
      const payload = verifyOwnToken(refreshToken, "refresh");
      if (!payload) throw new InvalidGrantError("Invalid, expired or revoked refresh token");
      if (payload.client_id !== client.client_id) throw new InvalidGrantError("Refresh token was issued to another client");

      const now = Math.floor(Date.now() / 1000);
      if (typeof payload.auth_time !== "number" || payload.auth_time + maxSessionSeconds <= now) {
        throw new InvalidGrantError("Session has expired, please sign in again");
      }

      // Single use: the old refresh token stops working once it is exchanged.
      revokedJtis.set(payload.jti, payload.exp);

      // Re-validate the user with Google. This fails when the account is suspended or
      // deleted, or when the user or an admin revoked the app's access.
      let googleRefreshToken;
      try {
        googleRefreshToken = decrypt(payload.grt, encryptionKey);
        const google = newGoogleClient();
        google.setCredentials({ refresh_token: googleRefreshToken });
        await google.getAccessToken();
      } catch (err) {
        console.warn(`Refresh refused for ${payload.sub}: Google re-validation failed (${err.message})`);
        throw new InvalidGrantError("User could not be re-validated, please sign in again");
      }

      return issueTokens({
        email: payload.sub,
        clientId: client.client_id,
        authTime: payload.auth_time,
        googleRefreshToken,
      });
    },

    async revokeToken(client, { token }) {
      const payload = verifyOwnToken(token, "refresh") ?? verifyOwnToken(token, "access");
      // RFC 7009: invalid or foreign tokens are ignored without error.
      if (!payload || payload.client_id !== client.client_id) return;
      revokedJtis.set(payload.jti, payload.exp);
      if (payload.type === "refresh" && payload.grt) {
        try {
          await newGoogleClient().revokeToken(decrypt(payload.grt, encryptionKey));
        } catch (err) {
          console.warn(`Google token revocation failed: ${err.message}`);
        }
      }
    },

    async verifyAccessToken(token) {
      const payload = verifyOwnToken(token, "access");
      if (!payload) throw new InvalidTokenError("Invalid, expired or revoked access token");
      return {
        token,
        clientId: payload.client_id,
        scopes: payload.scopes ?? [],
        expiresAt: payload.exp,
        extra: { email: payload.sub },
      };
    },

    async handleGoogleCallback(req, res) {
      try {
        const { code, state: flowId, error } = req.query;

        if (error) {
          // Never reflect the query value: fixed text only.
          sendText(res, 400, "Google sign-in was cancelled or failed. Please restart the sign-in from your application.");
          return;
        }
        if (typeof code !== "string" || typeof flowId !== "string") {
          sendText(res, 400, "Missing code or state");
          return;
        }

        const pending = takeBoundFlow(req, flowId);
        if (!pending || !pending.consented) {
          sendText(res, 400, "Invalid or expired sign-in request. Please restart the sign-in from your application.");
          return;
        }
        pendingAuth.delete(flowId);
        res.clearCookie(OAUTH_COOKIE_NAME, { path: "/" });

        const google = newGoogleClient();
        const { tokens } = await google.getToken(code);
        const ticket = await google.verifyIdToken({ idToken: tokens.id_token, audience: googleClientId });
        const { email, email_verified: emailVerified, hd } = ticket.getPayload();

        if (!email || !emailVerified) {
          sendText(res, 403, "Your Google account has no verified email address.");
          return;
        }
        if (domains.size > 0 && !domains.has(String(hd ?? "").toLowerCase())) {
          sendText(res, 403, "This Google account is not allowed to use this server.");
          return;
        }
        if (pendingCodes.size >= MAX_PENDING_ENTRIES) {
          sendText(res, 503, "Too many sign-ins in progress, please retry later.");
          return;
        }

        const authCode = b64url(randomBytes(32));
        pendingCodes.set(authCode, {
          email,
          clientId: pending.clientId,
          redirectUri: pending.redirectUri,
          codeChallenge: pending.codeChallenge,
          googleRefreshToken: tokens.refresh_token,
          expiresAt: Date.now() + PENDING_CODE_TTL_MS,
        });

        const redirectUrl = new URL(pending.redirectUri);
        redirectUrl.searchParams.set("code", authCode);
        if (pending.state) redirectUrl.searchParams.set("state", pending.state);
        res.redirect(redirectUrl.toString());
      } catch (err) {
        console.error("Google callback error:", err);
        sendText(res, 500, "Authentication failed");
      }
    },
  };
}
