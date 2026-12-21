// Supabase Edge Function: send-family-push
// Standalone Deno implementation (zero external npm dependencies; Web Crypto API + fetch only)

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

interface PushRequestPayload {
  family_key?: string;
  sender_device_id?: string;
  target_role?: string;
  title?: string;
  body?: string;
  data?: Record<string, unknown>;
}

interface DeviceTokenRow {
  device_id?: string;
  fcm_token?: string;
  role?: string;
}

interface FirebaseServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

function jsonResponse(payload: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlEncodeString(str: string): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(str));
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const normalized = pem.replace(/\\n/g, "\n");
  const base64Body = normalized
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(base64Body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function getFirebaseAccessToken(sa: FirebaseServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claimSet = {
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  };

  const encodedHeader = base64UrlEncodeString(JSON.stringify(header));
  const encodedClaims = base64UrlEncodeString(JSON.stringify(claimSet));
  const unsignedJwt = `${encodedHeader}.${encodedClaims}`;

  const keyData = pemToArrayBuffer(sa.private_key);
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    keyData,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signatureBuffer = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    new TextEncoder().encode(unsignedJwt),
  );
  const encodedSignature = base64UrlEncodeBytes(new Uint8Array(signatureBuffer));
  const signedJwt = `${unsignedJwt}.${encodedSignature}`;

  const tokenResp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: signedJwt,
    }),
  });

  if (!tokenResp.ok) {
    const errText = await tokenResp.text().catch(() => "");
    throw new Error(`OAuth2 token exchange failed (${tokenResp.status}): ${errText.slice(0, 200)}`);
  }

  const tokenJson = await tokenResp.json() as { access_token?: string };
  if (!tokenJson.access_token) {
    throw new Error("OAuth2 response did not contain access_token");
  }
  return tokenJson.access_token;
}

function sanitizeFcmData(raw?: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    out[String(k)] = typeof v === "string" ? v : JSON.stringify(v);
  }
  return out;
}

function isStaleTokenError(status: number, bodyText: string): boolean {
  if (status === 404) return true;
  if (!bodyText) return false;
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: {
        status?: string;
        message?: string;
        details?: Array<{ errorCode?: string }>;
      };
    };
    const errStatus = String(parsed?.error?.status || "").toUpperCase();
    if (errStatus === "NOT_FOUND" || errStatus === "UNREGISTERED") return true;
    const details = parsed?.error?.details;
    if (Array.isArray(details)) {
      for (const d of details) {
        const code = String(d?.errorCode || "").toUpperCase();
        if (code === "UNREGISTERED" || code === "NOT_FOUND") return true;
      }
    }
  } catch {
    // Fallback to substring check
  }
  const upper = bodyText.toUpperCase();
  return upper.includes("UNREGISTERED") || upper.includes("NOT_FOUND");
}

async function deleteStaleToken(
  supabaseUrl: string,
  serviceRoleKey: string,
  familyKey: string,
  fcmToken: string,
): Promise<void> {
  const url =
    `${supabaseUrl}/rest/v1/device_tokens?family_key=eq.${encodeURIComponent(familyKey)}` +
    `&fcm_token=eq.${encodeURIComponent(fcmToken)}`;
  await fetch(url, {
    method: "DELETE",
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
    },
  }).catch(() => {});
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { status: 200, headers: CORS_HEADERS });
  }

  if (req.method !== "POST") {
    return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
  }

  try {
    let payload: PushRequestPayload;
    try {
      payload = await req.json() as PushRequestPayload;
    } catch {
      return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const familyKey = String(payload?.family_key || "").trim();
    const senderDeviceId = String(payload?.sender_device_id || "").trim();
    const targetRole = String(payload?.target_role || "").trim();
    const title = String(payload?.title || "").trim();
    const body = String(payload?.body || "").trim();
    const fcmData = sanitizeFcmData(payload?.data);

    if (!familyKey || !title || !body) {
      return jsonResponse(
        { ok: false, error: "Missing required fields: family_key, title, body" },
        400,
      );
    }

    const supabaseUrl = (Deno.env.get("SUPABASE_URL") || "").trim().replace(/\/+$/, "");
    const serviceRoleKey = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "").trim();
    const firebaseSaRaw = (Deno.env.get("FIREBASE_SERVICE_ACCOUNT_JSON") || "").trim();

    if (!supabaseUrl || !serviceRoleKey || !firebaseSaRaw) {
      return jsonResponse(
        { ok: false, error: "Missing required server environment secrets" },
        500,
      );
    }

    let serviceAccount: FirebaseServiceAccount;
    try {
      serviceAccount = JSON.parse(firebaseSaRaw) as FirebaseServiceAccount;
    } catch {
      return jsonResponse({ ok: false, error: "Invalid FIREBASE_SERVICE_ACCOUNT_JSON" }, 500);
    }

    if (!serviceAccount.project_id || !serviceAccount.client_email || !serviceAccount.private_key) {
      return jsonResponse(
        { ok: false, error: "Incomplete Firebase service account JSON" },
        500,
      );
    }

    // 1. Query target device tokens in Supabase
    const queryParams = [
      `select=device_id,fcm_token,role`,
      `family_key=eq.${encodeURIComponent(familyKey)}`,
    ];
    if (senderDeviceId) {
      queryParams.push(`device_id=neq.${encodeURIComponent(senderDeviceId)}`);
    }
    if (targetRole) {
      queryParams.push(`role=eq.${encodeURIComponent(targetRole)}`);
    }

    const tokensUrl = `${supabaseUrl}/rest/v1/device_tokens?${queryParams.join("&")}`;
    const tokensResp = await fetch(tokensUrl, {
      method: "GET",
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        Accept: "application/json",
      },
    });

    if (!tokensResp.ok) {
      const errText = await tokensResp.text().catch(() => "");
      return jsonResponse(
        { ok: false, error: `Failed to fetch device_tokens (${tokensResp.status}): ${errText.slice(0, 160)}` },
        500,
      );
    }

    const rows = await tokensResp.json() as DeviceTokenRow[];
    const uniqueTokens = Array.from(
      new Set(
        (Array.isArray(rows) ? rows : [])
          .map((r) => String(r?.fcm_token || "").trim())
          .filter((t) => t.length > 0),
      ),
    );

    if (uniqueTokens.length === 0) {
      return jsonResponse({ ok: true, sent: 0 });
    }

    // 2. Mint Google OAuth2 access_token for FCM HTTP v1
    const accessToken = await getFirebaseAccessToken(serviceAccount);
    const fcmEndpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(serviceAccount.project_id)}/messages:send`;

    // 3. Deliver push notification to each recipient token
    let sent = 0;
    let failed = 0;

    await Promise.all(
      uniqueTokens.map(async (token) => {
        const messageBody = {
          message: {
            token,
            notification: {
              title,
              body,
            },
            android: {
              priority: "high",
              notification: {
                channel_id: "masroufi_family_v2",
                sound: "masroufi_bip",
              },
            },
            data: fcmData,
          },
        };

        try {
          const fcmResp = await fetch(fcmEndpoint, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(messageBody),
          });

          if (fcmResp.ok) {
            sent++;
            return;
          }

          failed++;
          const errText = await fcmResp.text().catch(() => "");
          if (isStaleTokenError(fcmResp.status, errText)) {
            await deleteStaleToken(supabaseUrl, serviceRoleKey, familyKey, token);
          }
        } catch {
          failed++;
        }
      }),
    );

    return jsonResponse({ ok: true, sent, failed });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return jsonResponse({ ok: false, error: message }, 500);
  }
});
