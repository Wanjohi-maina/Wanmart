import { createClient } from "@supabase/supabase-js";

const RESEND_URL = "https://api.resend.com/emails";
const BATCH_SIZE = 10;
const MAX_ATTEMPTS = 6;
const PAUSE_MS = 600;

// Shown in refund emails. Keep this in step with the Terms page.
const REFUND_TIMING = "1 to 2 business days";

type Client = ReturnType<typeof createClient>;

type Row = {
  id: number;
  order_id: string;
  kind: string;
  recipient: string | null;
  attempts: number;
};

type Item = {
  product_name: string;
  quantity: number;
  unit_price: number;
  selected_color: string | null;
  selected_storage: string | null;
  selected_size: string | null;
};

type Order = {
  id: string;
  customer_name: string;
  email: string;
  phone: string;
  address: string;
  status: string;
  payment_method: string;
  payment_status: string;
  currency: string;
  subtotal: number;
  discount_total: number;
  delivery_fee: number;
  total: number;
  delivery_method: string | null;
  delivery_label: string | null;
  delivery_notes: string | null;
  refund_reference: string | null;
  dispatch: { reference: string | null; note: string | null } | null;
  items: Item[];
};

type Config = {
  resendKey: string;
  fromAddress: string;
  fromName: string;
  replyTo: string | null;
  siteUrl: string;
  adminAlert: string | null;
  testTo: string | null;
  supportPhone: string | null;
};

type Content = {
  subject: string;
  heading: string;
  lines: string[];
  showDelivery?: boolean;
  showDispatch?: boolean;
  showRefundRef?: boolean;
  forAdmin?: boolean;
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
      adminAlert: get("ADMIN_ALERT_EMAIL") || null,
      testTo: get("EMAIL_TEST_RECIPIENT") || null,
      supportPhone: get("SUPPORT_PHONE") || null,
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

const money = (amount: number, currency: string) =>
  `${currency} ${Number(amount).toLocaleString("en-US")}`;

const validEmail = (value: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const variantLabel = (item: Item) =>
  [item.selected_color, item.selected_storage, item.selected_size]
    .filter(Boolean)
    .join(" · ");

// What each email says. Edit the wording here.
function contentFor(kind: string, o: Order): Content | null {
  const ref = o.id.slice(0, 8);
  const total = money(o.total, o.currency);
  const cod = o.payment_method === "cash_on_delivery";

  switch (kind) {
    case "order_placed":
      return {
        subject: `We've received your order ${ref}`,
        heading: "Thanks for your order",
        lines: [
          "We've received your order and will start getting it ready.",
          `You will pay ${total} in cash when it is delivered. This includes the delivery fee.`,
        ],
        showDelivery: true,
      };

    case "payment_confirmed":
      return {
        subject: `Payment received for order ${ref}`,
        heading: "Payment received",
        lines: [
          `We've received your M-Pesa payment of ${total}.`,
          "We'll get your order ready and let you know when it is sent.",
        ],
        showDelivery: true,
      };

    case "payment_under_review":
      return {
        subject: `We received your payment for order ${ref}`,
        heading: "We received your payment",
        lines: [
          "Your payment arrived after your order had already expired, so our team is reviewing it before it can be processed.",
          "We will contact you using the phone number or email on the order. We will either complete your order, if the items are still available, or refund your payment in full to the same M-Pesa number.",
        ],
      };

    case "order_shipped":
      return {
        subject: `Your order ${ref} is on its way`,
        heading: "Your order is on its way",
        lines: [
          o.delivery_method === "matatu"
            ? "Your parcel has been handed to the SACCO and is on its way to your town."
            : "A courier is bringing your order to your address.",
          ...(cod
            ? [`Please have ${total} ready to pay in cash when it arrives.`]
            : []),
        ],
        showDelivery: true,
        showDispatch: true,
      };

    case "order_delivered":
      return {
        subject: `Your order ${ref} has been delivered`,
        heading: "Your order has been delivered",
        lines: [
          "Your order has been delivered. Thank you for shopping with us.",
          ...(cod ? [`We have recorded your cash payment of ${total}.`] : []),
          "If something is not right, please contact us. Our terms explain how returns work.",
        ],
      };

    case "refund_started":
      return {
        subject: `Your refund for order ${ref} is on its way`,
        heading: "Your refund is on its way",
        lines: [
          "Your order has been cancelled and we are processing your refund.",
          `We send refunds to the M-Pesa number used to pay. You can usually expect the money within ${REFUND_TIMING} after the refund has been approved and started.`,
        ],
      };

    case "refunded":
      return {
        subject: `Your order ${ref} has been refunded`,
        heading: "Your payment has been refunded",
        lines: ["We have sent your refund to the M-Pesa number used to pay."],
        showRefundRef: true,
      };

    case "order_cancelled":
      return {
        subject: `Your order ${ref} has been cancelled`,
        heading: "Your order has been cancelled",
        lines: [
          "Your Cash on Delivery order has been cancelled.",
          "If you were not expecting this, please contact us.",
        ],
      };

    case "admin_review_alert":
      return {
        subject: `Payment to review: order ${ref}`,
        heading: "A payment needs your decision",
        lines: [
          `${o.customer_name} (${o.phone}) paid ${total} for an order that had already been cancelled.`,
          "Open the Review page to complete the order or refund it.",
        ],
        showDelivery: true,
        forAdmin: true,
      };

    default:
      return null;
  }
}

function renderHtml(a: {
  content: Content;
  order: Order;
  ref: string;
  buttonUrl: string;
  buttonLabel: string;
  cfg: Config;
  testNote: string | null;
}): string {
  const { content, order: o, ref, buttonUrl, buttonLabel, cfg, testNote } = a;

  const tr = (label: string, value: string, bold = false) =>
    `<tr><td style="padding:4px 0;font-size:${bold ? 16 : 14}px;color:${bold ? "#111827" : "#6b7280"};${bold ? "font-weight:700;" : ""}">${esc(label)}</td><td align="right" style="padding:4px 0;font-size:${bold ? 16 : 14}px;color:#111827;${bold ? "font-weight:700;" : ""}">${esc(value)}</td></tr>`;

  const block = (title: string, lines: string[]) => {
    const body = lines
      .filter((line) => line.trim() !== "")
      .map((line) => `<div style="white-space:pre-line">${esc(line)}</div>`)
      .join("");

    if (body === "") return "";

    return `<div style="margin-top:20px"><div style="margin-bottom:6px;font-size:12px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:#6b7280">${esc(title)}</div><div style="font-size:14px;line-height:1.5;color:#111827">${body}</div></div>`;
  };

  const paragraphs = content.lines
    .map(
      (line) =>
        `<p style="margin:0 0 12px;font-size:15px;line-height:1.5;color:#374151">${esc(line)}</p>`,
    )
    .join("");

  const itemRows = o.items
    .map((item) => {
      const variant = variantLabel(item);

      return `<tr><td style="padding:8px 0;border-bottom:1px solid #f3f4f6;font-size:14px;color:#111827">${esc(item.product_name)}${variant ? `<br><span style="font-size:12px;color:#6b7280">${esc(variant)}</span>` : ""}<br><span style="font-size:12px;color:#6b7280">Qty ${esc(item.quantity)}</span></td><td align="right" style="padding:8px 0;border-bottom:1px solid #f3f4f6;font-size:14px;color:#111827;white-space:nowrap">${esc(money(item.unit_price * item.quantity, o.currency))}</td></tr>`;
    })
    .join("");

  const totals = [
    tr("Subtotal", money(o.subtotal, o.currency)),
    o.discount_total > 0
      ? tr("Discount", `- ${money(o.discount_total, o.currency)}`)
      : "",
    o.delivery_label
      ? tr(
          "Delivery",
          o.delivery_fee > 0 ? money(o.delivery_fee, o.currency) : "Free",
        )
      : "",
    tr("Total", money(o.total, o.currency), true),
  ].join("");

  const methodName =
    o.delivery_method === "matatu" ? "Matatu SACCO" : "Courier delivery";

  const deliveryBlock =
    content.showDelivery && o.delivery_label
      ? block("Delivery", [
          `${methodName}: ${o.delivery_label}`,
          o.address,
          o.delivery_notes ? `Notes: ${o.delivery_notes}` : "",
        ])
      : "";

  const dispatchBlock =
    content.showDispatch && o.dispatch
      ? block("Dispatch details", [
          o.dispatch.reference ?? "",
          o.dispatch.note ?? "",
        ])
      : "";

  const refundBlock =
    content.showRefundRef && o.refund_reference
      ? block("Refund reference", [o.refund_reference])
      : "";

  const testBanner = testNote
    ? `<tr><td style="padding:12px 24px 0"><div style="border-radius:8px;background:#fef3c7;padding:10px 12px;font-size:12px;color:#92400e">${esc(testNote)}</div></td></tr>`
    : "";

  const site = esc(cfg.siteUrl);

  const footer = content.forAdmin
    ? "This is an automatic alert from your shop."
    : `You are receiving this email because you placed an order at ${esc(cfg.fromName)}. ${cfg.replyTo ? "Questions? Just reply to this email." : ""}${cfg.supportPhone ? ` You can also call or WhatsApp ${esc(cfg.supportPhone)}.` : ""}<br><a href="${site}/terms" style="color:#6b7280">Terms</a> · <a href="${site}/privacy" style="color:#6b7280">Privacy</a> · <a href="${site}/contact" style="color:#6b7280">Contact us</a>`;

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(content.subject)}</title>
</head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;color:#111827">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6">
<tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px">
<tr><td style="padding:24px 24px 0;font-size:20px;font-weight:700;color:#ea580c">${esc(cfg.fromName)}</td></tr>
${testBanner}
<tr><td style="padding:16px 24px 0"><h1 style="margin:0 0 12px;font-size:22px;line-height:1.3;color:#111827">${esc(content.heading)}</h1>${paragraphs}</td></tr>
<tr><td style="padding:8px 24px 0">
<div style="margin-bottom:6px;font-size:12px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:#6b7280">Order ${esc(ref)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${itemRows}</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px">${totals}</table>
${deliveryBlock}${dispatchBlock}${refundBlock}
</td></tr>
<tr><td align="center" style="padding:24px"><a href="${esc(buttonUrl)}" style="display:inline-block;border-radius:999px;background:#ea580c;padding:12px 24px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none">${esc(buttonLabel)}</a></td></tr>
<tr><td style="padding:16px 24px 24px;border-top:1px solid #f3f4f6;font-size:12px;line-height:1.6;color:#6b7280">${footer}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

function renderText(a: {
  content: Content;
  order: Order;
  ref: string;
  buttonUrl: string;
  buttonLabel: string;
  cfg: Config;
  testNote: string | null;
}): string {
  const { content, order: o, ref, buttonUrl, buttonLabel, cfg, testNote } = a;
  const out: string[] = [];

  if (testNote) out.push(testNote, "");

  out.push(content.heading, "");
  for (const line of content.lines) out.push(line, "");

  out.push(`Order ${ref}`);
  for (const item of o.items) {
    const variant = variantLabel(item);
    out.push(
      `- ${item.product_name}${variant ? ` (${variant})` : ""} x ${item.quantity}: ${money(item.unit_price * item.quantity, o.currency)}`,
    );
  }

  out.push("", `Subtotal: ${money(o.subtotal, o.currency)}`);
  if (o.discount_total > 0) {
    out.push(`Discount: - ${money(o.discount_total, o.currency)}`);
  }
  if (o.delivery_label) {
    out.push(
      `Delivery: ${o.delivery_fee > 0 ? money(o.delivery_fee, o.currency) : "Free"}`,
    );
  }
  out.push(`Total: ${money(o.total, o.currency)}`);

  if (content.showDelivery && o.delivery_label) {
    out.push("", `Delivery: ${o.delivery_label}`, o.address);
    if (o.delivery_notes) out.push(`Notes: ${o.delivery_notes}`);
  }

  if (content.showDispatch && o.dispatch) {
    if (o.dispatch.reference) out.push("", `Dispatch: ${o.dispatch.reference}`);
    if (o.dispatch.note) out.push(o.dispatch.note);
  }

  if (content.showRefundRef && o.refund_reference) {
    out.push("", `Refund reference: ${o.refund_reference}`);
  }

  out.push("", `${buttonLabel}: ${buttonUrl}`, "");
  out.push(
    content.forAdmin
      ? "This is an automatic alert from your shop."
      : `You are receiving this email because you placed an order at ${cfg.fromName}.${cfg.supportPhone ? ` Call or WhatsApp ${cfg.supportPhone}.` : ""}`,
  );

  return out.join("\n");
}

async function sendEmail(
  cfg: Config,
  mail: {
    to: string;
    subject: string;
    html: string;
    text: string;
    key: string;
  },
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
    .from("email_outbox")
    .update(patch)
    .eq("id", id);

  if (error) console.error("Could not update outbox row", id, error.message);
}

// What to record when a send fails.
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

  // A rejected message will never work, and so does running out of attempts.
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
  const isAlert = row.kind === "admin_review_alert";
  const intended = isAlert ? cfg.adminAlert : row.recipient;

  if (!intended || !validEmail(intended)) {
    const reason = isAlert
      ? "ADMIN_ALERT_EMAIL is not set."
      : "The order has no valid email address.";

    await finish(supabase, row.id, { status: "skipped", last_error: reason });
    return { result: "skipped", error: reason };
  }

  const { data: payload, error: payloadError } = await supabase.rpc(
    "email_order_payload",
    { p_order_id: row.order_id },
  );

  if (payloadError) {
    await finish(supabase, row.id, failurePatch(row, 0, payloadError.message));
    return { result: "retry", error: payloadError.message };
  }

  if (!payload) {
    await finish(supabase, row.id, {
      status: "skipped",
      last_error: "The order no longer exists.",
    });
    return { result: "skipped", error: "The order no longer exists." };
  }

  const order = payload as unknown as Order;
  const content = contentFor(row.kind, order);

  if (!content) {
    await finish(supabase, row.id, {
      status: "skipped",
      last_error: `Unknown email type: ${row.kind}`,
    });
    return { result: "skipped", error: `Unknown email type: ${row.kind}` };
  }

  // Where the button goes.
  let buttonUrl: string;
  let buttonLabel: string;

  if (isAlert) {
    buttonUrl = `${cfg.siteUrl}/admin/review`;
    buttonLabel = "Open the Review page";
  } else {
    const { data: token, error: tokenError } = await supabase.rpc(
      "create_order_view_token",
      { p_order_id: row.order_id },
    );

    if (tokenError || typeof token !== "string") {
      const message = tokenError?.message ?? "Could not create the order link.";
      await finish(supabase, row.id, failurePatch(row, 0, message));
      return { result: "retry", error: message };
    }

    buttonUrl = `${cfg.siteUrl}/order-confirmation/${row.order_id}#t=${token}`;
    buttonLabel = "View your order";
  }

  const ref = order.id.slice(0, 8);
  const to = cfg.testTo ?? intended;
  const testNote = cfg.testTo
    ? `Test mode: in real use this email goes to ${intended}.`
    : null;
  const subject = cfg.testTo
    ? `[TEST for ${intended}] ${content.subject}`
    : content.subject;

  const args = { content, order, ref, buttonUrl, buttonLabel, cfg, testNote };

  const result = await sendEmail(cfg, {
    to,
    subject,
    html: renderHtml(args),
    text: renderText(args),
    key: `outbox-${row.id}`,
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
    // Stop the batch if Resend says we are over a limit.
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

  const body = await req.json().catch(() => ({}));

  // A quick check of the settings, without touching any orders.
  if (body?.test === true) {
    const to = cfg.testTo ?? cfg.adminAlert;

    if (!to) {
      return Response.json(
        { message: "Set EMAIL_TEST_RECIPIENT or ADMIN_ALERT_EMAIL first." },
        { status: 400 },
      );
    }

    const text = `This is a test email from ${cfg.fromName}. If you can read it, sending works.`;

    const result = await sendEmail(cfg, {
      to,
      subject: `${cfg.fromName} email test`,
      html: `<p style="font-family:Arial,Helvetica,sans-serif;font-size:15px">${esc(text)}</p>`,
      text,
      key: `test-${Date.now()}`,
    });

    return Response.json({
      ok: result.ok,
      testMode: cfg.testTo !== null,
      from: `${cfg.fromName} <${cfg.fromAddress}>`,
      to,
      result,
    });
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey);

  const { data: claimed, error: claimError } = await supabase.rpc(
    "claim_outbox_emails",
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
      summary.errors.push(`#${rows[i].id} ${rows[i].kind}: ${outcome.error}`);
    }

    if (outcome.stop) break;

    if (i < rows.length - 1) await sleep(PAUSE_MS);
  }

  return Response.json(summary);
});