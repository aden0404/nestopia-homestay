const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });

// Compare two strings without leaking where they differ.
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Check Meta's X-Hub-Signature-256 header against the raw request body.
async function isValidMetaSignature(rawBody, header, appSecret) {
  if (!header || !header.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  const expected =
    "sha256=" +
    [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
  return safeEqual(expected, header.trim().toLowerCase());
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Safe deployment diagnostics. Never return secret values.
    if (url.pathname === "/health" && request.method === "GET") {
      return json({
        service: "NESTOPIA HOMESTAY",
        worker: "nestopia-homestay",
        webhook_route: "/webhook",
        verify_token_configured: Boolean(env.WHATSAPP_VERIFY_TOKEN),
        app_secret_configured: Boolean(env.WHATSAPP_APP_SECRET),
        assets_binding_configured: Boolean(env.ASSETS)
      });
    }

    // Meta calls this once to confirm you own the webhook.
    if (url.pathname === "/webhook" && request.method === "GET") {
      const mode = url.searchParams.get("hub.mode");
      const token = url.searchParams.get("hub.verify_token");
      const challenge = url.searchParams.get("hub.challenge");

      if (
        mode === "subscribe" &&
        env.WHATSAPP_VERIFY_TOKEN &&
        token === env.WHATSAPP_VERIFY_TOKEN &&
        challenge !== null
      ) {
        return new Response(challenge, {
          status: 200,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store"
          }
        });
      }

      return new Response("Webhook verification failed", {
        status: 403,
        headers: { "content-type": "text/plain; charset=utf-8" }
      });
    }

    // Meta sends real events here. Only accept requests signed by Meta.
    if (url.pathname === "/webhook" && request.method === "POST") {
      if (!env.WHATSAPP_APP_SECRET) {
        // Fail closed: without the secret we cannot tell real from fake.
        return json({ error: "Webhook not configured" }, 503);
      }

      const rawBody = await request.text();
      const valid = await isValidMetaSignature(
        rawBody,
        request.headers.get("x-hub-signature-256"),
        env.WHATSAPP_APP_SECRET
      );
      if (!valid) return json({ error: "Invalid signature" }, 401);

      let payload;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }

      // Log only event metadata. Guest message content and phone numbers
      // must not be written to Worker logs.
      const entries = Array.isArray(payload?.entry) ? payload.entry : [];
      const changes = entries.flatMap(entry =>
        Array.isArray(entry?.changes) ? entry.changes : []
      );
      const messageCount = changes.reduce(
        (total, change) =>
          total +
          (Array.isArray(change?.value?.messages)
            ? change.value.messages.length
            : 0),
        0
      );

      console.log("WhatsApp webhook received", {
        object: payload?.object || "unknown",
        entries: entries.length,
        changes: changes.length,
        message_count: messageCount
      });

      return json({ received: true });
    }

    if (url.pathname === "/webhook") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { allow: "GET, POST" }
      });
    }

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("NESTOPIA HOMESTAY", { status: 200 });
  }
};
