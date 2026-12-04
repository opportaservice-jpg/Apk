// Fonction : admin-push
// Rôle : enregistrer / supprimer l'abonnement push d'un administrateur
//        et envoyer une notification de test.
// Déploiement : supabase functions deploy admin-push --no-verify-jwt
// Secrets requis : VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT

import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const VAPID_PUBLIC_KEY = Deno.env.get("VAPID_PUBLIC_KEY")!;
const VAPID_PRIVATE_KEY = Deno.env.get("VAPID_PRIVATE_KEY")!;
const VAPID_SUBJECT = Deno.env.get("VAPID_SUBJECT") ?? "mailto:admin@example.com";

webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

const db = createClient(SUPABASE_URL, SERVICE_KEY);

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

// Vérifie le jeton administrateur via votre fonction existante admin-session.
async function getAdmin(token: string) {
  const response = await fetch(`${SUPABASE_URL}/functions/v1/admin-session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: "validate" }),
  });
  const data = await response.json().catch(() => ({}));
  return data?.valid && data?.admin ? data.admin : null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ success: false, error: "Méthode non autorisée." }, 405);

  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return json({ success: false, error: "Session invalide." }, 401);

  const admin = await getAdmin(token);
  if (!admin) return json({ success: false, error: "Session administrateur invalide." }, 401);

  const body = await req.json().catch(() => ({}));
  const adminId = String(admin.id);

  switch (body.action) {
    case "public_key":
      return json({ success: true, public_key: VAPID_PUBLIC_KEY });

    case "subscribe": {
      const sub = body.subscription;
      if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
        return json({ success: false, error: "Abonnement invalide." }, 400);
      }
      const { error } = await db.from("admin_push_subscriptions").upsert(
        {
          admin_id: adminId,
          endpoint: sub.endpoint,
          p256dh: sub.keys.p256dh,
          auth: sub.keys.auth,
          user_agent: String(body.user_agent ?? "").slice(0, 300),
          last_seen_at: new Date().toISOString(),
        },
        { onConflict: "endpoint" },
      );
      if (error) return json({ success: false, error: "Enregistrement impossible." }, 500);
      return json({ success: true });
    }

    case "unsubscribe": {
      if (!body.endpoint) return json({ success: false, error: "Abonnement introuvable." }, 400);
      await db.from("admin_push_subscriptions")
        .delete().eq("endpoint", body.endpoint).eq("admin_id", adminId);
      return json({ success: true });
    }

    case "test": {
      const { data: subs } = await db.from("admin_push_subscriptions")
        .select("*").eq("admin_id", adminId);
      if (!subs?.length) {
        return json({ success: false, error: "Aucun téléphone enregistré pour ce compte." }, 404);
      }
      const payload = JSON.stringify({
        title: "electrodigital",
        body: "Les notifications fonctionnent correctement.",
        url: "/panel.html",
        tag: "test",
      });
      let sent = 0;
      await Promise.allSettled(subs.map(async (s) => {
        try {
          await webpush.sendNotification(
            { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
            payload,
          );
          sent++;
        } catch (error) {
          const code = (error as { statusCode?: number }).statusCode;
          if (code === 404 || code === 410) {
            await db.from("admin_push_subscriptions").delete().eq("id", s.id);
          }
        }
      }));
      if (!sent) return json({ success: false, error: "Envoi impossible. Réactivez les notifications." }, 502);
      return json({ success: true, sent });
    }

    default:
      return json({ success: false, error: "Action inconnue." }, 400);
  }
});
