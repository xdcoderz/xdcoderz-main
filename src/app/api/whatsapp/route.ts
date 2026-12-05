import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const runtime = "nodejs";

type MetaStatus = {
  id?: string;
  status?: string;
  timestamp?: string;
  errors?: { code?: number }[];
};

type MetaEntry = {
  id?: string;
  changes?: {
    field?: string;
    value?: {
      metadata?: { phone_number_id?: string };
      statuses?: MetaStatus[];
    };
  }[];
};

function reply(body: string, status: number) {
  return new Response(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}

export function GET(request: Request) {
  const expectedToken = process.env.WHATSAPP_VERIFY_TOKEN;
  if (!expectedToken) return reply("Verification unavailable", 503);

  const params = new URL(request.url).searchParams;
  const challenge = params.get("hub.challenge");
  const token = params.get("hub.verify_token");
  if (params.get("hub.mode") !== "subscribe" || !challenge || !token) {
    return reply("Invalid verification request", 400);
  }

  const suppliedHash = createHash("sha256").update(token).digest();
  const expectedHash = createHash("sha256").update(expectedToken).digest();
  if (!timingSafeEqual(suppliedHash, expectedHash)) return reply("Forbidden", 403);

  return reply(challenge, 200);
}

function readDeliveryUpdates(entries: MetaEntry[]) {
  const updates = [];
  for (const entry of entries) {
    for (const change of entry?.changes ?? []) {
      if (change?.field !== "messages" || !Array.isArray(change.value?.statuses)) continue;

      for (const status of change.value.statuses) {
        if (typeof status?.id !== "string" || typeof status.status !== "string") continue;

        updates.push({
          messageId: status.id,
          status: status.status,
          timestamp: status.timestamp,
          phoneNumberId: change.value.metadata?.phone_number_id,
          whatsappBusinessAccountId: entry.id,
          errorCodes: Array.isArray(status.errors) ? status.errors.map(error => error?.code) : [],
        });
      }
    }
  }
  return updates;
}

export async function POST(request: Request) {
  const appSecret = process.env.WHATSAPP_APP_SECRET;
  if (!appSecret) return reply("Delivery unavailable", 503);

  const signature = request.headers.get("X-Hub-Signature-256");
  const match = /^sha256=([a-f\d]{64})$/i.exec(signature ?? "");
  if (!match) return reply("Forbidden", 403);

  let rawBody: Buffer;
  try {
    rawBody = Buffer.from(await request.arrayBuffer());
  } catch {
    return reply("Invalid request body", 400);
  }

  const suppliedHash = Buffer.from(match[1], "hex");
  const expectedHash = createHmac("sha256", appSecret).update(rawBody).digest();
  if (!timingSafeEqual(suppliedHash, expectedHash)) return reply("Forbidden", 403);

  let updates;
  try {
    const payload = JSON.parse(rawBody.toString("utf8"));
    if (payload?.object !== "whatsapp_business_account" || !Array.isArray(payload.entry)) {
      return reply("Invalid event envelope", 400);
    }
    updates = readDeliveryUpdates(payload.entry);
  } catch {
    return reply("Invalid event envelope", 400);
  }

  if (updates.length === 0) return reply("OK", 200);

  const destination = process.env.WHATSAPP_STATUS_URL;
  const forwardingToken = process.env.WHATSAPP_STATUS_TOKEN;
  if (!destination || !forwardingToken) return reply("Delivery unavailable", 503);

  try {
    const url = new URL(destination);
    if (url.protocol !== "https:") return reply("Delivery unavailable", 503);

    const upstream = await fetch(url, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${forwardingToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ updates }),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    return upstream.ok ? reply("OK", 200) : reply("Delivery unavailable", 503);
  } catch {
    return reply("Delivery unavailable", 503);
  }
}
