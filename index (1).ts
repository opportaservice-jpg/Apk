// Fonction : notify-admins
// Rôle : reçoit un « Database Webhook » de Supabase et envoie une notification
//        push à tous les téléphones d'administrateurs enregistrés.
// Déploiement : supabase functions deploy notify-admins --no-verify-jwt
// Secrets requis : VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT, WEBHOOK_SECRET

import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const WEBHOOK_SECRET = Deno.env.get("WEBHOOK_SECRET")!;

webpush.setVapidDetails(
  Deno.env.get("VAPID_SUBJECT") ?? "mailto:admin@example.com",
  Deno.env.get("VAPID_PUBLIC_KEY")!,
  Deno.env.get("VAPID_PRIVATE_KEY")!,
);

const db = createClient(SUPABASE_URL, SERVICE_KEY);

type Note = { title: string; body: string; url: string; tag: string };

// Une règle par table surveillée : elle reçoit la nouvelle ligne
// et renvoie le texte de la notification (ou null pour ne rien envoyer).
const RULES: Record<string, (row: Record<string, unknown>) => Note | null> = {
  // Nouveau message d'un client dans la messagerie
  support_messages: (row) => {
    if (row.sender_type !== "user") return null;
    const text = String(row.message_text ?? "").trim();
    return {
      title: "Nouveau message client",
      body: text ? text.slice(0, 90) : "Un client vous a envoyé une image.",
      url: "/messages.html",
      tag: "support",
    };
  },

  // Nouvelle demande de retrait (table : electrodigital.withdrawals)
  withdrawals: (row) => {
    const amount = Number(row.requested_amount_xof);
    const body = Number.isFinite(amount) && amount > 0
      ? `Demande de ${new Intl.NumberFormat("fr-FR").format(amount)} XOF en attente de validation.`
      : "Une demande attend votre validation.";
    return {
      title: "Nouvelle demande de retrait",
      body,
      url: "/retraits.html",
      tag: "withdrawal",
    };
  },
};

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Méthode non autorisée", { status: 405 });
  if (req.headers.get("x-webhook-secret") !== WEBHOOK_SECRET) {
    return new Response("Non autorisé", { status: 401 });
  }

  const payload = await req.json().catch(() => null);
  if (!payload || payload.type !== "INSERT") return new Response("ignoré", { status: 200 });

  const rule = RULES[payload.table as string];
  const note = rule ? rule(payload.record ?? {}) : null;
  if (!note) return new Response("ignoré", { status: 200 });

  const { data: subs } = await db.from("admin_push_subscriptions").select("*");
  if (!subs?.length) return new Response("aucun abonné", { status: 200 });

  const message = JSON.stringify(note);
  let sent = 0;

  await Promise.allSettled(subs.map(async (s) => {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        message,
      );
      sent++;
    } catch (error) {
      const code = (error as { statusCode?: number }).statusCode;
      // Abonnement expiré ou supprimé : on le retire de la base.
      if (code === 404 || code === 410) {
        await db.from("admin_push_subscriptions").delete().eq("id", s.id);
      }
    }
  }));

  return new Response(JSON.stringify({ sent }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});
