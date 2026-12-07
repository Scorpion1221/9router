import { AI_PROVIDERS } from "@/shared/constants/providers";
import { hasDeadRefreshToken } from "open-sse/services/oauthCredentialManager.js";

export function usesAwsCredentialForm(provider) {
  return AI_PROVIDERS[provider]?.credentialForm === "aws";
}

export function toProviderConnectionResponse(connection) {
  const { apiKey, accessToken, refreshToken, idToken, ...rest } = connection;
  // The dead-token stamp only counts while it matches the current refresh token, which
  // never leaves the server; send the verdict instead so the dashboard can flag the login.
  let safe = hasDeadRefreshToken(connection) ? { ...rest, refreshTokenDead: true } : rest;

  // Per-connection OAuth client secret (Antigravity Enterprise) stays on the server.
  if (safe.providerSpecificData?.clientSecret !== undefined) {
    const { clientSecret, ...psd } = safe.providerSpecificData;
    safe = { ...safe, providerSpecificData: psd };
  }

  if (!connection.providerSpecificData) {
    return safe;
  }

  // Credentials that live inside providerSpecificData must never reach the client.
  const { sessionToken, opendesignControlKey, ...providerSpecificData } = safe.providerSpecificData || {};
  if (!usesAwsCredentialForm(connection.provider) && opendesignControlKey === undefined) {
    return safe;
  }

  return { ...safe, providerSpecificData };
}
