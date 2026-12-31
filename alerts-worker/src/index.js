// NEPSE-Quant 5-Minute Intraday Alerts Worker (Cloudflare Workers)
// =================================================================
// Wakes every 5 minutes Mon-Fri during NEPSE trading hours (11:00-15:15 NPT),
// calls Cloud Run's secret-protected POST /api/alerts/intraday-check, deduplicates
// against Cloudflare KV, enforces a priority-aware daily cap (urgent alerts bypass),
// and sends bundled Telegram alerts — marking keys sent ONLY after confirmed delivery.

const NPT_OFFSET_MS = (5 * 60 + 45) * 60 * 1000;
const FILING_DEDUP_TTL_SEC = 30 * 24 * 60 * 60; // 30 days (no date in filing key)
const MOVE_DEDUP_TTL_SEC = 48 * 60 * 60;       // 48 hours
const COUNT_TTL_SEC = 48 * 60 * 60;

function getNptWindow(now = new Date()) {
  const npt = new Date(now.getTime() + NPT_OFFSET_MS);
  const year = npt.getUTCFullYear();
  const month = String(npt.getUTCMonth() + 1).padStart(2, "0");
  const day = String(npt.getUTCDate()).padStart(2, "0");
  const dow = npt.getUTCDay(); // 1=Mon .. 5=Fri
  const hour = npt.getUTCHours();
  const minute = npt.getUTCMinutes();
  const mins = hour * 60 + minute;
  return {
    date: `${year}-${month}-${day}`,
    timeLabel: `${String(hour % 12 || 12)}:${String(minute).padStart(2, "0")} ${hour >= 12 ? "PM" : "AM"} NPT`,
    inMarketWindow: dow >= 1 && dow <= 5 && mins >= 11 * 60 && mins <= 15 * 60 + 15,
  };
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatIntradayHtml(triggers, timeLabel, siteUrl = "https://n-quant.cloud.run") {
  const hasUrgent = triggers.some(t => t.priority === "urgent");
  const header = hasUrgent
    ? `<b>NEPSEQuant URGENT · ${escapeHtml(timeLabel)}</b>`
    : `<b>NEPSEQuant Live · ${escapeHtml(timeLabel)}</b>`;
  const lines = [header, ""];
  for (const t of triggers) {
    const tag = t.priority === "urgent" ? "[URGENT] " : "";
    lines.push(`• ${tag}<b>${escapeHtml(t.headline)}</b>`);
    if (t.detail) lines.push(`  ${escapeHtml(t.detail)}`);
    if (t.url) lines.push(`  ${escapeHtml(t.url)}`);
  }
  if (!triggers.some(t => t.url && t.url.startsWith(siteUrl))) {
    lines.push("", escapeHtml(siteUrl));
  }
  return lines.join("\n");
}

function selectTriggersWithPriority(freshTriggers, routineSentToday, maxDailyRoutine = 6) {
  const urgent = [];
  const routine = [];
  for (const t of freshTriggers) {
    if (t.priority === "urgent") urgent.push(t);
    else routine.push(t);
  }
  const remainingRoutine = Math.max(0, maxDailyRoutine - routineSentToday);
  const keptRoutine = routine.slice(0, remainingRoutine);
  const droppedRoutineCount = routine.length - keptRoutine.length;
  return {
    selected: [...urgent, ...keptRoutine],
    selectedRoutineCount: keptRoutine.length,
    droppedRoutineCount,
  };
}

async function sendTelegram(botToken, chatId, htmlText, fetchImpl = fetch) {
  const url = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: String(chatId),
      text: htmlText,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok || !body?.ok) {
    return { ok: false, error: body?.description || `Telegram HTTP ${res.status}` };
  }
  return { ok: true, messageId: body.result?.message_id ?? null };
}

async function runIntradayCycle(env, { now = new Date(), force = false, fetchImpl = fetch } = {}) {
  const npt = getNptWindow(now);
  if (!force && !npt.inMarketWindow) {
    console.log(JSON.stringify({ event: "skip_outside_hours", nptDate: npt.date, timeLabel: npt.timeLabel }));
    return { ok: true, skipped: "outside_hours" };
  }

  const backendUrl = String(env.BACKEND_URL || "https://n-quant.cloud.run").replace(/\/+$/, "");
  const secret = String(env.ALERTS_WEBHOOK_SECRET || "").trim();
  const botToken = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  const chatId = String(env.TELEGRAM_CHAT_ID || "").trim();
  const deliveryEnabled = Boolean(botToken && chatId);
  if (!secret) {
    console.error(JSON.stringify({ event: "misconfigured", hasSecret: false }));
    return { ok: false, error: "missing_webhook_secret" };
  }

  const kv = env.ALERTS_KV;
  const lastAnnRaw = kv ? await kv.get("last_ann_id") : null;
  const lastSeenAnnouncementId = lastAnnRaw && /^\d+$/.test(lastAnnRaw) ? Number(lastAnnRaw) : null;
  const watchlist = String(env.WATCHLIST_TICKERS || "").trim();

  const checkRes = await fetchImpl(`${backendUrl}/api/alerts/intraday-check`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Alert-Secret": secret,
    },
    body: JSON.stringify({
      lastSeenAnnouncementId,
      watchlist: watchlist ? watchlist.split(/[,\s]+/).filter(Boolean) : undefined,
    }),
    signal: AbortSignal.timeout(25_000),
  });

  if (!checkRes.ok) {
    const errText = await checkRes.text().catch(() => "");
    console.error(JSON.stringify({ event: "backend_error", status: checkRes.status, body: errText.slice(0, 200) }));
    return { ok: false, error: `backend_${checkRes.status}` };
  }

  const payload = await checkRes.json();
  const triggers = Array.isArray(payload.triggers) ? payload.triggers : [];

  // Deduplicate against KV (filings keyed by ID only; moves keyed by date+ticker+tier)
  const fresh = [];
  for (const t of triggers) {
    const key = `sent:${t.id}`;
    const already = kv ? await kv.get(key) : null;
    if (!already) fresh.push(t);
  }

  const countKey = `routine_count:${npt.date}`;
  const routineSentToday = kv ? Number((await kv.get(countKey)) || 0) : 0;
  const maxDailyRoutine = Math.max(1, Number(env.MAX_DAILY_ROUTINE || 6));
  const { selected, selectedRoutineCount, droppedRoutineCount } = selectTriggersWithPriority(
    fresh,
    routineSentToday,
    maxDailyRoutine
  );

  let sentMessageId = null;
  const mode = deliveryEnabled ? "live" : "shadow";
  if (selected.length > 0) {
    if (deliveryEnabled) {
      const htmlText = formatIntradayHtml(selected, payload.timeLabel || npt.timeLabel, backendUrl);
      const tg = await sendTelegram(botToken, chatId, htmlText, fetchImpl);
      if (!tg.ok) {
        // Do NOT mark alerts sent or advance watermark on failed delivery!
        console.error(JSON.stringify({ event: "telegram_failed", error: tg.error, attempted: selected.length }));
        return { ok: false, error: tg.error };
      }
      sentMessageId = tg.messageId;
    } else if (kv) {
      // Shadow mode: log what would have been sent for review until Telegram is connected
      const shadowKey = `shadow_log:${npt.date}`;
      const prevRaw = await kv.get(shadowKey);
      let prev = [];
      try { prev = prevRaw ? JSON.parse(prevRaw) : []; } catch { prev = []; }
      const entry = {
        at: now.toISOString(),
        timeLabel: payload.timeLabel || npt.timeLabel,
        triggers: selected,
      };
      await kv.put(shadowKey, JSON.stringify([...prev, entry].slice(-40)), { expirationTtl: 14 * 24 * 60 * 60 });
    }

    // Mark sent ONLY after confirmed delivery (or shadow log persistence)
    if (kv) {
      for (const t of selected) {
        const ttl = t.kind === "filing" ? FILING_DEDUP_TTL_SEC : MOVE_DEDUP_TTL_SEC;
        await kv.put(`sent:${t.id}`, "1", { expirationTtl: ttl });
      }
      if (selectedRoutineCount > 0) {
        await kv.put(countKey, String(routineSentToday + selectedRoutineCount), { expirationTtl: COUNT_TTL_SEC });
      }
    }
  }

  // Advance announcement watermark cleanly (seeds silently on first run, advances after delivery/shadow log)
  if (kv && Number.isFinite(payload.maxAnnouncementId) && payload.maxAnnouncementId > (lastSeenAnnouncementId || 0)) {
    await kv.put("last_ann_id", String(payload.maxAnnouncementId));
  }

  const summary = {
    event: "intraday_check_done",
    mode,
    nptDate: npt.date,
    marketOpenToday: Boolean(payload.marketOpenToday),
    quotesParsed: payload.quotesParsed || 0,
    announcementsParsed: payload.announcementsParsed || 0,
    watermarkSeeded: Boolean(payload.watermarkSeeded),
    sentCount: selected.length,
    droppedRoutineCount,
    sentMessageId,
    warnings: payload.warnings || [],
  };
  console.log(JSON.stringify(summary));
  return { ok: true, ...summary };
}

async function _constantTimeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a || ""))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b || ""))),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/health") {
      const deliveryEnabled = Boolean(String(env.TELEGRAM_BOT_TOKEN || "").trim() && String(env.TELEGRAM_CHAT_ID || "").trim());
      return Response.json({
        ok: true,
        service: "nepse-quant-alerts",
        mode: deliveryEnabled ? "live" : "shadow",
      });
    }
    if (request.method === "POST" && pathname === "/trigger") {
      const expected = String(env.ALERTS_WEBHOOK_SECRET || "").trim();
      const provided = String(request.headers.get("x-alert-secret") || "").trim();
      if (!expected || !provided || !(await _constantTimeEqual(expected, provided))) {
        return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
      }
      const res = await runIntradayCycle(env, { force: true });
      return Response.json(res, { status: res.ok ? 200 : 502 });
    }
    return new Response("Not Found", { status: 404 });
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runIntradayCycle(env));
  },
};

export { getNptWindow, formatIntradayHtml, selectTriggersWithPriority, runIntradayCycle };
