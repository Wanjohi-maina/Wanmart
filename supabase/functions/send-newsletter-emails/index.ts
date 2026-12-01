import { createClient } from "@supabase/supabase-js";

const RESEND_URL = "https://api.resend.com/emails";
const BATCH_SIZE = 10;
const MAX_ATTEMPTS = 6;
const PAUSE_MS = 600;

type Client = ReturnType<typeof createClient>;

type Row = {
  id: number;
  subscriber_id: number;
  kind: string;
  attempts: number;
};

type Config = {
  resendKey: string;
  fromAddress: string;
  fromName: string;
  replyTo: string | null;
  siteUrl: string;
  testTo: string | null;
};

type SendResult =
  | { ok: true }
  | { ok: false; status: number; message: string };

type Outcome = {
  result: "sent" | "retry" | "failed" | "skipped";
  error?: string;
  stop?: boolean;
};

function loadConfig(): { config: Config | null; missing: string[] } {
  const get = (name: string) => (Deno.env.get(name) ?? "").trim();

  const missing = ["RESEND_API_KEY", "EMAIL_FROM_ADDRESS", "SITE_URL"].filter(
    (name) => get(name) === "",
  );

  if (missing.length > 0) return { config: null, missing };

  return {
    missing,
    config: {
      resendKey: get("RESEND_API_KEY"),
      fromAddress: get("EMAIL_FROM_ADDRESS"),
      fromName: get("EMAIL_FROM_NAME") || "Wanmart",
      replyTo: get("EMAIL_REPLY_TO") || null,
      siteUrl: get("SITE_URL").replace(/\/+$/, ""),
      testTo: get("EMAIL_TEST_RECIPIENT") || null,
    },
  };
}

const esc = (value: unknown) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const validEmail = (value: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function renderConfirm(cfg: Config, url: string, testNote: string | null) {
  const site = esc(cfg.siteUrl);

  const banner = testNote
    ? `<tr><td style="padding:12px 24px 0"><div style="border-radius:8px;background:#fef3c7;padding:10px 12px;font-size:12px;color:#92400e">${esc(testNote)}</div></td></tr>`
    : "";

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Confirm your subscription</title>
</head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;color:#111827">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6">
<tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px">
<tr><td style="padding:24px 24px 0;font-size:20px;font-weight:700;color:#ea580c">${esc(cfg.fromName)}</td></tr>
${banner}
<tr><td style="padding:16px 24px 0">
<h1 style="margin:0 0 12px;font-size:22px;line-height:1.3;color:#111827">Confirm your subscription</h1>
<p style="margin:0 0 12px;font-size:15px;line-height:1.5;color:#374151">Please confirm that you want to receive updates on new arrivals and occasional offers from ${esc(cfg.fromName)}.</p>
<p style="margin:0 0 12px;font-size:15px;line-height:1.5;color:#374151">If you did not ask for this, just ignore this email. You will not be subscribed.</p>
</td></tr>
<tr><td align="center" style="padding:16px 24px 24px"><a href="${esc(url)}" style="display:inline-block;border-radius:999px;background:#ea580c;padding:12px 24px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none">Yes, subscribe me</a></td></tr>
<tr><td style="padding:16px 24px 24px;border-top:1px solid #f3f4f6;font-size:12px;line-height:1.6;color:#6b7280">See how we use your email in our <a href="${site}/privacy" style="color:#6b7280">privacy policy</a>.</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  const text = [
    ...(testNote ? [testNote, ""] : []),
    "Confirm your subscription",
    "",
    `Please confirm that you want to receive updates on new arrivals and occasional offers from ${cfg.fromName}.`,
    "",
    `Confirm: ${url}`,
    "",
    "If you did not ask for this, just ignore this email. You will not be subscribed.",
  ].join("\n");

  return { html, text };
}

async function sendEmail(
  cfg: Config,
  mail: { to: string; subject: string; html: string; text: string; key: string },
): Promise<SendResult> {
  try {
    const res = await fetch(RESEND_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.resendKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": mail.key,
      },
      body: JSON.stringify({
        from: `${cfg.fromName} <${cfg.fromAddress}>`,
        to: [mail.to],
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        ...(cfg.replyTo ? { reply_to: cfg.replyTo } : {}),
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (res.ok) return { ok: true };

    const body = await res.json().catch(() => null);

    return {
      ok: false,
      status: res.status,
      message: String(body?.message ?? `Resend returned ${res.status}`).slice(
        0,
        300,
      ),
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      message: (error instanceof Error ? error.message : "Network error").slice(
        0,
        300,
      ),
    };
  }
}

async function finish(
  supabase: Client,
  id: number,
  patch: Record<string, unknown>,
) {
  const { error } = await supabase
    .from("newsletter_outbox")
    .update(patch)
    .eq("id", id);

  if (error) console.error("Could not update outbox row", id, error.message);
}

function failurePatch(
  row: Row,
  status: number,
  message: string,
): Record<string, unknown> {
  const detail = status > 0 ? `${status}: ${message}` : message;

  // Rate or quota limit: try again in an hour, without counting an attempt.
  if (status === 429) {
    return {
      status: "pending",
      attempts: Math.max(0, row.attempts - 1),
      last_error: detail,
      next_attempt_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    };
  }

  if (status === 400 || status === 422 || row.attempts >= MAX_ATTEMPTS) {
    return { status: "failed", last_error: detail };
  }

  const minutes = [2, 5, 15, 30, 60][row.attempts - 1] ?? 60;

  return {
    status: "pending",
    last_error: detail,
    next_attempt_at: new Date(Date.now() + minutes * 60 * 1000).toISOString(),
  };
}

async function processRow(
  row: Row,
  cfg: Config,
  supabase: Client,
): Promise<Outcome> {
  const { data: payload, error: payloadError } = await supabase.rpc(
    "newsletter_email_payload",
    { p_id: row.subscriber_id },
  );

  if (payloadError) {
    await finish(supabase, row.id, failurePatch(row, 0, payloadError.message));
    return { result: "retry", error: payloadError.message };
  }

  const sub = payload as { email: string; token: string; status: string } | null;

  if (!sub) {
    await finish(supabase, row.id, {
      status: "skipped",
      last_error: "The subscriber no longer exists.",
    });
    return { result: "skipped", error: "The subscriber no longer exists." };
  }

  // They confirmed, or unsubscribed, before this was sent.
  if (sub.status !== "pending") {
    await finish(supabase, row.id, {
      status: "skipped",
      last_error: "No longer waiting for confirmation.",
    });
    return { result: "skipped" };
  }

  if (!validEmail(sub.email)) {
    await finish(supabase, row.id, {
      status: "skipped",
      last_error: "Not a valid email address.",
    });
    return { result: "skipped", error: "Not a valid email address." };
  }

  const url = `${cfg.siteUrl}/newsletter/confirm#t=${sub.token}`;
  const to = cfg.testTo ?? sub.email;
  const testNote = cfg.testTo
    ? `Test mode: in real use this email goes to ${sub.email}. Do not click the button unless it is your own address.`
    : null;
  const subject = cfg.testTo
    ? `[TEST for ${sub.email}] Confirm your subscription to ${cfg.fromName}`
    : `Confirm your subscription to ${cfg.fromName}`;

  const { html, text } = renderConfirm(cfg, url, testNote);

  const result = await sendEmail(cfg, {
    to,
    subject,
    html,
    text,
    key: `newsletter-${row.id}`,
  });

  if (result.ok) {
    await finish(supabase, row.id, {
      status: "sent",
      sent_at: new Date().toISOString(),
      last_error: null,
    });
    return { result: "sent" };
  }

  const patch = failurePatch(row, result.status, result.message);
  await finish(supabase, row.id, patch);

  return {
    result: patch.status === "failed" ? "failed" : "retry",
    error: `${result.status}: ${result.message}`,
    stop: result.status === 429,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return Response.json({ message: "Method not allowed." }, { status: 405 });
  }

  const adminSecret = Deno.env.get("QUERY_ADMIN_SECRET");

  if (!adminSecret || req.headers.get("x-admin-secret") !== adminSecret) {
    return Response.json({ message: "Forbidden." }, { status: 403 });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!supabaseUrl || !serviceRoleKey) {
    return Response.json({ message: "Not configured." }, { status: 500 });
  }

  const { config: cfg, missing } = loadConfig();

  if (!cfg) {
    return Response.json(
      { message: "Email is not configured.", missing },
      { status: 500 },
    );
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey);

  const { data: claimed, error: claimError } = await supabase.rpc(
    "claim_newsletter_emails",
    { p_limit: BATCH_SIZE },
  );

  if (claimError) {
    console.error("Could not read the outbox:", claimError.message);
    return Response.json(
      { message: "Could not read the outbox." },
      { status: 500 },
    );
  }

  const rows = (claimed ?? []) as Row[];

  const summary = {
    claimed: rows.length,
    sent: 0,
    retry: 0,
    failed: 0,
    skipped: 0,
    errors: [] as string[],
  };

  for (let i = 0; i < rows.length; i++) {
    const outcome = await processRow(rows[i], cfg, supabase);

    summary[outcome.result] += 1;

    if (outcome.error) {
      summary.errors.push(`#${rows[i].id}: ${outcome.error}`);
    }

    if (outcome.stop) break;

    if (i < rows.length - 1) await sleep(PAUSE_MS);
  }

  return Response.json(summary);
});