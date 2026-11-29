/**
 * Interactive Telegram Bot Alerts & Remote Quick-Actions (Feature #10, `v2.158`).
 *
 * Sends instant formatted Telegram alerts on buys, sells, TP/SL, settlements, and Trailing Equity Lock,
 * with inline interactive buttons (`[💰 Saldo & PnL]`, `[⏸ Solo Cerrar]`, `[▶️ Operar Normal]`) that the user
 * can tap directly from their phone's Telegram chat!
 */

const TELEGRAM_API_BASE = "https://api.telegram.org";

function escapeHtmlTg(s: string): string {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function buildTelegramInteractiveKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "💰 Saldo y PnL Hoy", callback_data: "kqp_status" },
        { text: "⏸ Solo Cerrar", callback_data: "kqp_close_only" },
        { text: "▶️ Reanudar", callback_data: "kqp_resume" },
      ],
    ],
  };
}

export async function sendTelegramMessage(params: {
  botToken: string;
  chatId: string;
  htmlText: string;
  withButtons?: boolean;
  timeoutMs?: number;
}): Promise<{ ok: boolean; error?: string }> {
  const token = String(params.botToken || "").trim();
  const chatId = String(params.chatId || "").trim();
  if (!token || !chatId) {
    return { ok: false, error: "Falta Bot Token o Chat ID de Telegram." };
  }
  if (process.env.NODE_ENV === "test" && !(globalThis as any).__ALLOW_TELEGRAM_TEST_FETCH) {
    return { ok: true };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), params.timeoutMs ?? 4_500);
  try {
    const body: Record<string, any> = {
      chat_id: chatId,
      text: params.htmlText,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    };
    if (params.withButtons !== false) {
      body.reply_markup = buildTelegramInteractiveKeyboard();
    }
    const r = await fetch(`${TELEGRAM_API_BASE}/bot${encodeURIComponent(token)}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok || !j?.ok) {
      return { ok: false, error: String(j?.description || `Telegram HTTP ${r.status}`) };
    }
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  } finally {
    clearTimeout(timer);
  }
}

export function formatTelegramTradeHtml(params: {
  mode: string;
  ticker: string;
  side: string;
  contracts: number;
  priceCents: number;
  pnlUsd: number;
  reason?: string;
}): string {
  const sideUp = String(params.side || "").toUpperCase();
  const isClose =
    sideUp.includes("TP") ||
    sideUp.includes("SL") ||
    sideUp.includes("BE") ||
    sideUp.includes("TRAIL") ||
    sideUp.includes("THETA") ||
    sideUp.includes("TIME_STOP") ||
    sideUp.includes("HARVEST") ||
    sideUp.includes("CLOSE") ||
    sideUp.includes("SELL") ||
    sideUp.includes("SETTLE") ||
    params.pnlUsd !== 0;
  const icon = !isClose ? "🟦" : params.pnlUsd > 0 ? "🟢" : params.pnlUsd < 0 ? "🔴" : "⚪";
  const header = !isClose
    ? `${icon} <b>NUEVA ENTRADA (${escapeHtmlTg(params.mode.toUpperCase())})</b>`
    : `${icon} <b>CIERRE / LIQUIDACIÓN (${escapeHtmlTg(params.mode.toUpperCase())})</b>`;
  const notional = ((params.contracts * params.priceCents) / 100).toFixed(2);
  const pnlLine = isClose
    ? `\n💵 PnL Neto: <b>${params.pnlUsd >= 0 ? "+" : ""}$${params.pnlUsd.toFixed(2)} USD</b>`
    : `\n💵 Inversión: <b>$${notional} USD</b>`;
  const reasonLine = params.reason ? `\n📌 <i>${escapeHtmlTg(params.reason.slice(0, 220))}</i>` : "";
  return `${header}\n📊 <code>${escapeHtmlTg(params.ticker)}</code> · <b>${params.contracts}× ${escapeHtmlTg(sideUp)} @ ${params.priceCents}¢</b>${pnlLine}${reasonLine}`;
}

const lastUpdateOffsetByToken = new Map<string, number>();

export interface TelegramBotActionContext {
  userId: number;
  botToken: string;
  authorizedChatId: string;
  getStatusSummaryHtml: () => Promise<string> | string;
  setCloseOnly: (closeOnly: boolean) => string;
}

/**
 * Polls Telegram `getUpdates` (short non-blocking poll) for configured users and processes
 * `/saldo`, `/status`, `/pausar`, `/reanudar` or inline button callbacks strictly from `authorizedChatId`.
 */
export async function processTelegramUpdatesOnce(ctx: TelegramBotActionContext): Promise<number> {
  const token = String(ctx.botToken || "").trim();
  const authChat = String(ctx.authorizedChatId || "").trim();
  if (!token || !authChat) return 0;

  const offset = (lastUpdateOffsetByToken.get(token) || 0) + 1;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3_500);
  let handled = 0;

  try {
    const url = `${TELEGRAM_API_BASE}/bot${encodeURIComponent(token)}/getUpdates?offset=${offset}&limit=10&timeout=0`;
    const r = await fetch(url, { signal: ctrl.signal });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok || !j?.ok || !Array.isArray(j.result)) return 0;

    for (const upd of j.result) {
      const updId = Number(upd?.update_id || 0);
      if (updId > (lastUpdateOffsetByToken.get(token) || 0)) {
        lastUpdateOffsetByToken.set(token, updId);
      }

      const cb = upd?.callback_query;
      const msg = upd?.message;
      const incomingChatId = String(cb?.message?.chat?.id ?? msg?.chat?.id ?? "").trim();
      if (!incomingChatId || incomingChatId !== authChat) {
        continue;
      }

      const cmdRaw = String(cb?.data || msg?.text || "").trim().toLowerCase();
      let replyHtml = "";

      if (
        cmdRaw === "kqp_status" ||
        cmdRaw.startsWith("/status") ||
        cmdRaw.startsWith("/saldo") ||
        cmdRaw.startsWith("/start")
      ) {
        replyHtml = await ctx.getStatusSummaryHtml();
      } else if (cmdRaw === "kqp_close_only" || cmdRaw.startsWith("/pausar") || cmdRaw.startsWith("/pause")) {
        replyHtml = ctx.setCloseOnly(true);
      } else if (cmdRaw === "kqp_resume" || cmdRaw.startsWith("/reanudar") || cmdRaw.startsWith("/resume")) {
        replyHtml = ctx.setCloseOnly(false);
      }

      if (cb?.id) {
        fetch(`${TELEGRAM_API_BASE}/bot${encodeURIComponent(token)}/answerCallbackQuery`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callback_query_id: cb.id }),
        }).catch(() => {});
      }

      if (replyHtml) {
        handled++;
        await sendTelegramMessage({
          botToken: token,
          chatId: authChat,
          htmlText: replyHtml,
          withButtons: true,
        });
      }
    }
  } catch {
    // Ignore transient network hiccups during background Telegram poll
  } finally {
    clearTimeout(timer);
  }
  return handled;
}
