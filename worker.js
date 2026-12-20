const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });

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
        verify_token_length: (env.WHATSAPP_VERIFY_TOKEN || "").length,
        visible_setting_names: Object.keys(env),
        assets_binding_configured: Boolean(env.ASSETS)
      });
    }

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

    if (url.pathname === "/webhook" && request.method === "POST") {
      let payload;
      try {
        payload = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }

      // Log only event metadata. Guest message content and phone numbers
      // must not be written to Worker logs.
      const entries = Array.isArray(payload?.entry) ? payload.entry : [];
      const changes = entries.flatMap(entry =>
        Array.isArray(entry?.changes) ? entry.changes : []
      );
      const messageCount = changes.reduce((total, change) =>
        total + (Array.isArray(change?.value?.messages)
          ? change.value.messages.length
          : 0), 0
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
