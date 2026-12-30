/**
 * Sends the mail and push messages the database has queued (sv.outgoing).
 *
 * The database calls this whenever it queues something, and every minute while
 * anything is left. Only callers with the worker secret get in.
 *
 * Secrets: WORKER_SECRET, APP_URL, MAIL_FROM, SUPPORT_EMAIL
 *   mail:  SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS   or   RESEND_API_KEY
 *   push:  VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (mailto: or https:)
 */
import { createClient } from 'npm:@supabase/supabase-js@2';
import nodemailer from 'npm:nodemailer@7';
import webpush from 'npm:web-push@3';
import { templates } from './templates.gen.ts';

const env = (name: string) => Deno.env.get(name) ?? '';
const db = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });

async function rpc(name: string, args: Record<string, unknown>) {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(`${name}: ${error.message}`);
  return data;
}

// ── Mail ────────────────────────────────────────────────────────────────────

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Every value is escaped. */
function render(name: string, language: string, vars: Record<string, string>): string {
  return (templates[`${name}-${language}`] ?? templates[name])
    .replace(/\{\{#if\s+(\w+)\}\}([\s\S]*?)\{\{\/if\}\}/g, (_, k, body) => (vars[k] ? body : ''))
    .replace(/\{\{(\w+)\}\}/g, (all, k) => (vars[k] === undefined ? all : escapeHtml(vars[k])));
}

const SUBJECTS: Record<string, Record<string, string>> = {
  'invitation-email': {
    en: '{{name}} invited you to SeraVault', fr: '{{name}} vous a invité sur SeraVault',
    es: '{{name}} te ha invitado a SeraVault', de: '{{name}} hat Sie zu SeraVault eingeladen',
  },
  'contact-request-email': {
    en: '{{name}} wants to connect on SeraVault', fr: '{{name}} souhaite se connecter sur SeraVault',
    es: '{{name}} quiere conectarse en SeraVault', de: '{{name}} möchte sich auf SeraVault verbinden',
  },
  'email-verification': {
    en: 'Verify Your Email - SeraVault', fr: 'Vérifiez votre e-mail - SeraVault',
    es: 'Verifica tu correo electrónico - SeraVault', de: 'Verifizieren Sie Ihre E-Mail - SeraVault',
  },
};

let smtp: ReturnType<typeof nodemailer.createTransport> | undefined;

async function send(to: string, subject: string, html: string, replyTo?: string): Promise<void> {
  const from = env('MAIL_FROM');
  subject = subject.replace(/[\r\n]+/g, ' ');
  if (env('SMTP_HOST')) {
    const port = Number(env('SMTP_PORT') || 465);
    smtp ??= nodemailer.createTransport({
      host: env('SMTP_HOST'), port, secure: port === 465,
      auth: env('SMTP_USER') ? { user: env('SMTP_USER'), pass: env('SMTP_PASS') } : undefined,
    });
    await smtp.sendMail({ from, to, subject, html, replyTo });
  } else if (env('RESEND_API_KEY')) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env('RESEND_API_KEY')}` },
      body: JSON.stringify({ from, to, subject, html, reply_to: replyTo }),
    });
    if (!res.ok) throw new Error(`Resend answered ${res.status}`);
  } else {
    throw new Error('No mail service is configured (SMTP_HOST or RESEND_API_KEY)');
  }
}

async function sendMail(to: string, { template, language, vars }: any): Promise<void> {
  if (template === 'support') {
    if (!env('SUPPORT_EMAIL')) throw new Error('SUPPORT_EMAIL is not set');
    const line = (k: string, v: string) => `<p><strong>${k}:</strong> ${escapeHtml(v)}</p>`;
    await send(env('SUPPORT_EMAIL'), `[SeraVault Support] ${vars.subject}`,
      line('Name', vars.displayName) + line('Email', vars.email || 'none') + line('User ID', vars.userId)
      + line('Subject', vars.subject) + `<p>${escapeHtml(vars.message).replace(/\n/g, '<br>')}</p>`, vars.email || undefined);
    // Best effort: a failure here must not send the request to support twice.
    if (vars.email) {
      await send(vars.email, 'SeraVault Support - We received your message',
        `<p>Hi ${escapeHtml(vars.displayName)},</p><p>We received your message and will reply to this address.</p>`
        + line('Subject', vars.subject)).catch(e => console.warn('No confirmation sent:', e.message));
    }
    return;
  }
  const app = env('APP_URL').replace(/\/$/, '');
  const html = render(template, language, {
    ...vars,
    appUrl: app,
    supportEmail: env('SUPPORT_EMAIL'),
    hasMessage: vars.message ? 'yes' : '',
    inviteLink: `${app}/signup?invite=${vars.requestId}`,
    contactLink: `${app}/contacts?request=${vars.requestId}`,
    verificationLink: `${app}/verify-email?token=${vars.token}`,
  });
  const subjects = SUBJECTS[template];
  await send(to, (subjects[language] ?? subjects.en).replace('{{name}}', () => vars.fromUserDisplayName ?? ''), html);
}

// ── Push ────────────────────────────────────────────────────────────────────

// People supply these addresses, so only the browsers' push services are called.
const PUSH_HOSTS = ['fcm.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com',
  ...env('PUSH_ALLOWED_HOSTS').split(',').filter(Boolean)];
const isPushService = ({ hostname, protocol }: URL) =>
  protocol === 'https:' && PUSH_HOSTS.some(h => hostname === h || hostname.endsWith(`.${h}`));

/** Returns the subscriptions that no longer exist. */
async function sendPush(tokens: string[], payload: any): Promise<string[]> {
  if (!env('VAPID_PUBLIC_KEY')) return [];
  webpush.setVapidDetails(env('VAPID_SUBJECT') || env('APP_URL'), env('VAPID_PUBLIC_KEY'), env('VAPID_PRIVATE_KEY'));
  const tag = payload.conversationId ? `chat-${payload.conversationId}` : payload.notificationId;
  const body = JSON.stringify({ data: { ...payload, tag } });
  const dead: string[] = [];
  await Promise.all(tokens.map(async token => {
    try {
      const subscription = JSON.parse(atob(token.replace(/-/g, '+').replace(/_/g, '/')));
      if (!isPushService(new URL(subscription.endpoint))) throw Object.assign(new Error('Not a push service'), { statusCode: 410 });
      await webpush.sendNotification(subscription, body, { TTL: 24 * 3600, timeout: 10_000 });
    } catch (error: any) {
      // Gone, or never valid. Anything else may work next time.
      if ([404, 410].includes(error.statusCode) || error instanceof SyntaxError || error instanceof TypeError) dead.push(token);
      console.warn('A push message was not delivered:', error.statusCode ?? error.message);
    }
  }));
  return dead;
}

// ── Requests ────────────────────────────────────────────────────────────────

function sameSecret(a: string, b: string): boolean {
  const [x, y] = [a, b].map(s => new TextEncoder().encode(s));
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ (y[i % y.length] ?? 0);
  return diff === 0;
}

Deno.serve(async req => {
  const secret = env('WORKER_SECRET');
  if (secret.length < 24 || !sameSecret(req.headers.get('x-worker-secret') ?? '', secret)) {
    return new Response('Forbidden', { status: 403 });
  }
  const { setup } = await req.json().catch(() => ({}));
  if (setup) {
    await rpc('vault_worker_configure', { p_url: `${env('SUPABASE_URL')}/functions/v1/vault-worker`, p_secret: secret });
  }
  let sent = 0;
  for (let round = 0; round < 20; round++) {
    const messages = await rpc('vault_worker_take', { p_limit: 20 });
    if (!messages.length) break;
    await Promise.all(messages.map(async (m: any) => {
      let problem: string | null = null;
      let dead: string[] = [];
      try {
        if (m.kind === 'mail') await sendMail(m.recipient, m.payload);
        else dead = await sendPush(m.tokens ?? [], m.payload);
        sent++;
      } catch (error: any) {
        problem = String(error.message ?? error).slice(0, 500);
        console.error('Message not sent:', problem);
      }
      await rpc('vault_worker_done', { p_id: m.id, p_error: problem, p_dead_tokens: dead });
    }));
  }
  return Response.json({ sent });
});
