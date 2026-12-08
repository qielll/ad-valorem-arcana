// Bot Telegram Ad Valorem — Edge Function Supabase (Deno).
//
// Webhook Telegram -> fungsi ini -> tabel yang sama dengan aplikasi web, memakai
// service role key (melewati RLS, seperti yang sudah diantisipasi migrasi `init`).
// Alur pencatatan meniru persis formulir Transaction di web (src/lists.jsx urutan
// kolomnya, src/lib/api.js validasinya):
//   Nama -> Kategori (opsional, non-sistem) -> Sumber (account non-sistem / fund)
//   -> Status (Done/Planned) -> Tanggal -> Nominal -> Konfirmasi -> Simpan.
// Transaksi dari bot TIDAK membuat baris ledger otomatis — sama seperti simpan
// transaksi di web (entri ledger adalah alur terpisah).
// Alur alokasi (/allocate, alias /alokasi) meniru saveAllocation di web:
//   Periode -> Fund -> Nominal -> Konfirmasi -> Simpan,
// dengan upsert satu alokasi per fund per periode — mengalokasikan ulang
// fund+periode yang sama MENGGANTI nominal lama, persis seperti web.
// Alur bayar ledger (/pay, alias /bayar) meniru payLedger di web:
//   Ledger -> Nominal -> Fund pembayar -> Konfirmasi -> Simpan,
// dengan dua tulis berurutan (insert transaksi pembayaran ber-ledger_id,
// lalu naikkan repaid_amount) dan rollback bila tulis kedua gagal.
// Alur bayar Operational (/operasional, alias /ops) meniru
// repayOperationalSettlement di web (PR #10):
//   Settlement -> Nominal -> Konfirmasi -> Simpan,
// tanpa pilihan pembayar — pembayarannya selalu dari akun
// "Operational Reconcile Cash" (Outcome, tanpa bank, tanpa fund),
// dan selain ledger, settlement-nya juga ikut diperbarui.
// Kelebihan bayar (di atas sisa utang) dicatat terpisah sebagai
// transaksi Excess dari akun "Operational Reconcile Excess"
// (Income, tanpa bank, feeds Pocket Funds) — tanpa ledger_id,
// jadi tidak dihitung sebagai Pay dan tidak double-count.
//
// Keamanan (fungsi ini pada dasarnya memegang akses tulis penuh ke database):
//   1. verify_jwt harus MATI untuk fungsi ini (Telegram tidak bisa mengirim JWT
//      Supabase) — deploy dengan `--no-verify-jwt`.
//   2. Header rahasia webhook Telegram (X-Telegram-Bot-Api-Secret-Token) diperiksa.
//   3. Hanya satu user Telegram yang diizinkan (TELEGRAM_ALLOWED_USER_ID).
//
// Secrets yang dibutuhkan (supabase secrets set ...):
//   TELEGRAM_BOT_TOKEN        token dari @BotFather
//   TELEGRAM_ALLOWED_USER_ID  ID numerik user Telegram pemilik (lihat @userinfobot)
//   TELEGRAM_WEBHOOK_SECRET   string acak buatan sendiri, dipakai juga saat setWebhook
// SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY tersedia otomatis di runtime Edge Function.

import { createClient } from "jsr:@supabase/supabase-js@2";
import {
  allocSummaryLines,
  fmtDateId,
  formatRupiah,
  parseAmountId,
  parseDateId,
  parsePeriodId,
  opsSummaryLines,
  paySummaryLines,
  periodLabel,
  periodMonthName,
  periodOfISO,
  periodYear,
  shiftPeriod,
  summaryLines,
  todayISOJakarta,
  type AllocDraft,
  type OpsDraft,
  type PayDraft,
  type TxDraft,
} from "./logic.ts";

const BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const ALLOWED_USER_ID = Number(Deno.env.get("TELEGRAM_ALLOWED_USER_ID") ?? "0");
const WEBHOOK_SECRET = Deno.env.get("TELEGRAM_WEBHOOK_SECRET") ?? "";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL") ?? "",
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  { auth: { persistSession: false } },
);

// Sesi percakapan kedaluwarsa setelah 2 jam tidak aktif.
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;

type Step =
  | "name" | "category" | "source" | "status" | "date" | "amount" | "confirm" | "saving"
  | "alloc_period" | "alloc_fund" | "alloc_amount" | "alloc_confirm" | "alloc_saving"
  | "pay_ledger" | "pay_amount" | "pay_fund" | "pay_confirm" | "pay_saving"
  | "ops_settlement" | "ops_amount" | "ops_confirm" | "ops_saving";

interface Session {
  step: Step;
  draft: TxDraft;
  // Draf alokasi/pembayaran hanya ada selama alurnya masing-masing; disimpan
  // bersarang di kolom `draft` (jsonb) telegram_session: "__alloc" / "__pay" / "__ops".
  alloc?: AllocDraft;
  pay?: PayDraft;
  ops?: OpsDraft;
}

/* ---------------- Telegram API ---------------- */

interface TgButton {
  text: string;
  callback_data: string;
}
type TgKeyboard = { inline_keyboard: TgButton[][] };

async function tg(method: string, payload: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.ok) {
    console.error(`Telegram ${method} gagal:`, JSON.stringify(body));
  }
  return body;
}

const send = (chatId: number, text: string, keyboard?: TgKeyboard) =>
  tg("sendMessage", {
    chat_id: chatId,
    text,
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });

const answerCallback = (id: string, text?: string) =>
  tg("answerCallbackQuery", { callback_query_id: id, ...(text ? { text } : {}) });

const cancelButton: TgKeyboard = {
  inline_keyboard: [[{ text: "❌ Cancel", callback_data: "flow:cancel" }]],
};

const menuKeyboard: TgKeyboard = {
  inline_keyboard: [
    [{ text: "➕ Add Transaction", callback_data: "menu:catat" }],
    [{ text: "📊 Allocate Funds", callback_data: "menu:alokasi" }],
    [{ text: "💳 Pay Ledger", callback_data: "menu:pay" }],
    [{ text: "💵 Pay Operational", callback_data: "menu:ops" }],
    [{ text: "💰 View Balances", callback_data: "menu:saldo" }],
    [{ text: "📋 Planned Transactions", callback_data: "menu:planned" }],
  ],
};

/* ---------------- Sesi (tabel telegram_session) ---------------- */

async function getSession(chatId: number): Promise<Session | null> {
  const { data, error } = await supabase
    .from("telegram_session")
    .select("step, draft, updated_at")
    .eq("chat_id", chatId)
    .maybeSingle();
  if (error) {
    console.error("getSession:", error.message);
    return null;
  }
  if (!data) return null;
  if (Date.now() - new Date(data.updated_at as string).getTime() > SESSION_TTL_MS) {
    await clearSession(chatId);
    return null;
  }
  const raw = (data.draft ?? {}) as Record<string, unknown>;
  const { __alloc, __pay, __ops, ...txDraft } = raw;
  return {
    step: data.step as Step,
    draft: txDraft as TxDraft,
    alloc: (__alloc as AllocDraft) ?? undefined,
    pay: (__pay as PayDraft) ?? undefined,
    ops: (__ops as OpsDraft) ?? undefined,
  };
}

async function setSession(chatId: number, userId: number, session: Session): Promise<void> {
  const { error } = await supabase.from("telegram_session").upsert({
    chat_id: chatId,
    user_id: userId,
    step: session.step,
    draft: {
      ...session.draft,
      ...(session.alloc ? { __alloc: session.alloc } : {}),
      ...(session.pay ? { __pay: session.pay } : {}),
      ...(session.ops ? { __ops: session.ops } : {}),
    },
    updated_at: new Date().toISOString(),
  });
  if (error) console.error("setSession:", error.message);
}

async function clearSession(chatId: number): Promise<void> {
  const { error } = await supabase.from("telegram_session").delete().eq("chat_id", chatId);
  if (error) console.error("clearSession:", error.message);
}

/* ---------------- Data referensi (sama seperti pilihan di web) ---------------- */

async function categoryKeyboard(): Promise<TgKeyboard> {
  const { data, error } = await supabase
    .from("category")
    .select("id, name")
    .eq("is_system", false)
    .order("created_at", { ascending: true });
  if (error) throw new Error(error.message);
  const rows: TgButton[][] = (data ?? []).map((c) => [
    { text: c.name as string, callback_data: `cat:${c.id}` },
  ]);
  rows.push([{ text: "⏭️ No category", callback_data: "cat:none" }]);
  rows.push([{ text: "❌ Cancel", callback_data: "flow:cancel" }]);
  return { inline_keyboard: rows };
}

async function sourceKeyboard(): Promise<TgKeyboard> {
  const [acc, funds] = await Promise.all([
    supabase
      .from("account")
      .select("id, account_name")
      .eq("is_system", false)
      .order("created_at", { ascending: true }),
    supabase.from("fund").select("id, fund_name").order("created_at", { ascending: true }),
  ]);
  if (acc.error) throw new Error(acc.error.message);
  if (funds.error) throw new Error(funds.error.message);
  const rows: TgButton[][] = [];
  for (const f of funds.data ?? []) {
    rows.push([{ text: `🗂️ ${f.fund_name}`, callback_data: `src:fund:${f.id}` }]);
  }
  for (const a of acc.data ?? []) {
    rows.push([{ text: `🏦 ${a.account_name}`, callback_data: `src:acc:${a.id}` }]);
  }
  rows.push([{ text: "❌ Cancel", callback_data: "flow:cancel" }]);
  return { inline_keyboard: rows };
}

async function sourceName(kind: "fund" | "account", id: string): Promise<string | null> {
  const table = kind === "fund" ? "fund" : "account";
  const col = kind === "fund" ? "fund_name" : "account_name";
  const { data, error } = await supabase.from(table).select(col).eq("id", id).maybeSingle();
  if (error || !data) return null;
  return (data as unknown as Record<string, string>)[col] ?? null;
}

/* ---------------- Saldo ---------------- */

function fundBalanceOf(b: Record<string, number>): number {
  return (
    Number(b.opening_balance) + Number(b.allocated) - Number(b.spent) +
    Number(b.repaid) + Number(b.extra_in) - Number(b.extra_out)
  );
}

async function balancesText(): Promise<string> {
  const [banks, funds] = await Promise.all([
    supabase.from("bank_balance").select("bank, balance"),
    supabase.from("fund_balance").select("*"),
  ]);
  if (banks.error) throw new Error(banks.error.message);
  if (funds.error) throw new Error(funds.error.message);
  const bankMap = new Map((banks.data ?? []).map((b) => [b.bank as string, Number(b.balance)]));
  const lines = [
    "💰 Bank balances:",
    `• Spending: ${formatRupiah(bankMap.get("spending") ?? 0)}`,
    `• Savings: ${formatRupiah(bankMap.get("savings") ?? 0)}`,
    "",
    "🗂️ Fund balances:",
  ];
  for (const f of funds.data ?? []) {
    const rec = f as unknown as Record<string, number> & { fund_name: string };
    const balance = fundBalanceOf(rec);
    const free = balance - Number(rec.planned);
    lines.push(`• ${rec.fund_name}: ${formatRupiah(balance)} (free ${formatRupiah(free)})`);
  }
  return lines.join("\n");
}

async function fundBalanceText(fundId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from("fund_balance")
    .select("*")
    .eq("fund_id", fundId)
    .maybeSingle();
  if (error || !data) return null;
  const rec = data as unknown as Record<string, number> & { fund_name: string };
  const balance = fundBalanceOf(rec);
  const free = balance - Number(rec.planned);
  return `${rec.fund_name} balance now: ${formatRupiah(balance)} (free ${formatRupiah(free)})`;
}

/* ---------------- Planned transactions, by fund ----------------
   Read-only view: for the current period (today in Asia/Jakarta),
   list a fund's transactions split into Done (completed) and
   Not done yet (planned), so the user can see which plans are
   finished and which are still open. Account-sourced rows have no
   fund, so they are not shown here; Borrow:/Repay: rows are
   completed fund transactions, so they appear under Done. */

async function plannedFundKeyboard(): Promise<TgKeyboard> {
  const { data, error } = await supabase
    .from("fund")
    .select("id, fund_name")
    .order("created_at", { ascending: true });
  if (error) throw new Error(error.message);
  const rows: TgButton[][] = (data ?? []).map((f) => [
    { text: `🗂️ ${f.fund_name as string}`, callback_data: `plfund:${f.id}` },
  ]);
  rows.push([{ text: "🗂️ All funds", callback_data: "plfund:all" }]);
  rows.push([{ text: "❌ Cancel", callback_data: "flow:cancel" }]);
  return { inline_keyboard: rows };
}

async function plannedText(fundId: string | null): Promise<string> {
  const today = todayISOJakarta(0);
  const { month, year } = periodOfISO(today);
  const periode = await supabase
    .from("periode")
    .select("id")
    .eq("periode_month", month)
    .eq("periode_year", year)
    .maybeSingle();
  if (periode.error) throw new Error(periode.error.message);
  if (!periode.data) return `📋 No period ${periodLabel(month, year)} yet — nothing planned.`;

  let fundName = "All funds";
  if (fundId) {
    fundName = (await sourceName("fund", fundId)) ?? "Unknown fund";
  }

  let q = supabase
    .from("transaction")
    .select("transaction_name, amount, transaction_date, transaction_status, fund_id")
    .eq("periode_id", periode.data.id as string)
    .order("transaction_date", { ascending: true })
    .order("transaction_name", { ascending: true });
  if (fundId) q = q.eq("fund_id", fundId);
  else q = q.not("fund_id", "is", null);
  const { data, error } = await q;
  if (error) throw new Error(error.message);

  type Row = { transaction_name: string; amount: number; transaction_date: string; transaction_status: string; fund_id: string };
  const rows = (data ?? []) as unknown as Row[];
  const done = rows.filter((r) => r.transaction_status === "completed");
  const planned = rows.filter((r) => r.transaction_status === "planned");
  const sum = (rs: Row[]) => rs.reduce((s, r) => s + Number(r.amount), 0);
  const line = (r: Row) => `• ${fmtDateId(r.transaction_date)} — ${r.transaction_name}: ${formatRupiah(Number(r.amount))}`;

  const lines = [
    `📋 Planned — ${fundName} (${periodLabel(month, year)})`,
    "",
    `✅ Done (${done.length}, ${formatRupiah(sum(done))}):`,
    ...(done.length ? done.map(line) : ["• — none yet —"]),
    "",
    `🕓 Not done yet (${planned.length}, ${formatRupiah(sum(planned))}):`,
    ...(planned.length ? planned.map(line) : ["• — all done —"]),
  ];
  return lines.join("\n");
}

async function askPlannedFund(chatId: number): Promise<void> {
  await send(
    chatId,
    "📋 Planned transactions — which fund do you want to see?",
    await plannedFundKeyboard(),
  );
}

/* ---------------- Simpan transaksi (port dari saveTransaction di web) ---------------- */

async function ensurePeriodByMonthYear(month: string, year: number): Promise<string> {
  const found = await supabase
    .from("periode")
    .select("id")
    .eq("periode_month", month)
    .eq("periode_year", year)
    .limit(1)
    .maybeSingle();
  if (found.error) throw new Error(found.error.message);
  if (found.data) return found.data.id as string;
  const created = await supabase
    .from("periode")
    .insert({ periode_month: month, periode_year: year })
    .select("id")
    .single();
  if (created.error) throw new Error(created.error.message);
  return created.data.id as string;
}

async function ensurePeriodId(iso: string): Promise<string> {
  return ensurePeriodByMonthYear(periodMonthName(iso), periodYear(iso));
}

async function insertTransaction(d: TxDraft): Promise<string> {
  // Validasi yang sama dengan web: nama wajib, sumber wajib, nominal > 0, tanggal valid.
  if (!d.name?.trim()) throw new Error("The transaction name is empty.");
  if (!d.sourceId || !d.sourceKind) throw new Error("No source has been selected.");
  if (d.amount === undefined || !(d.amount > 0)) throw new Error("The amount must be greater than 0.");
  if (!d.date) throw new Error("The date has not been set.");

  const row = {
    transaction_name: d.name.trim(),
    category_id: d.categoryId ?? null,
    amount: d.amount,
    transaction_date: d.date,
    account_id: d.sourceKind === "account" ? d.sourceId : null,
    fund_id: d.sourceKind === "fund" ? d.sourceId : null,
    periode_id: await ensurePeriodId(d.date),
    transaction_status: d.status === "planned" ? "planned" : "completed",
    is_planned: d.status === "planned",
  };
  const { data, error } = await supabase.from("transaction").insert(row).select("id").single();
  if (error) throw new Error(error.message);
  return data.id as string;
}

/* ---------------- Alokasi (port dari saveAllocation di web) ---------------- */

async function findPeriodId(month: string, year: number): Promise<string | null> {
  const { data, error } = await supabase
    .from("periode")
    .select("id")
    .eq("periode_month", month)
    .eq("periode_year", year)
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data?.id as string) ?? null;
}

async function findAllocation(
  periodeId: string,
  fundId: string,
): Promise<{ id: string; amount: number } | null> {
  const { data, error } = await supabase
    .from("allocation")
    .select("id, amount")
    .eq("periode_id", periodeId)
    .eq("fund_id", fundId)
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  return { id: data.id as string, amount: Number(data.amount) };
}

async function upsertAllocation(a: AllocDraft): Promise<string> {
  // Validasi yang sama dengan web: periode wajib, fund wajib, nominal angka >= 0.
  if (!a.periodMonth || !a.periodYear) throw new Error("The period has not been set.");
  if (!a.fundId) throw new Error("No fund has been selected.");
  if (a.amount === undefined || !(a.amount >= 0)) {
    throw new Error("The amount must be a number, 0 or more.");
  }
  const periodeId = await ensurePeriodByMonthYear(a.periodMonth, a.periodYear);
  const row = { periode_id: periodeId, fund_id: a.fundId, amount: a.amount };
  // Satu alokasi per fund per periode: mengalokasikan lagi berarti mengganti
  // nominalnya (upsert dengan onConflict yang sama seperti web).
  const { data, error } = await supabase
    .from("allocation")
    .upsert(row, { onConflict: "periode_id,fund_id" })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  return data.id as string;
}

/* ---------------- Alur percakapan ---------------- */

async function startFlow(chatId: number, userId: number): Promise<void> {
  await setSession(chatId, userId, { step: "name", draft: {} });
  await send(chatId, "➕ New transaction.\n\nWhat's the transaction name?\n(e.g. Lunch)", cancelButton);
}

async function askCategory(chatId: number, userId: number, draft: TxDraft): Promise<void> {
  await setSession(chatId, userId, { step: "category", draft });
  await send(chatId, "Choose a category:", await categoryKeyboard());
}

async function askSource(chatId: number, userId: number, draft: TxDraft): Promise<void> {
  await setSession(chatId, userId, { step: "source", draft });
  await send(chatId, "Where did the money come from? (a fund or an account)", await sourceKeyboard());
}

async function askStatus(chatId: number, userId: number, draft: TxDraft): Promise<void> {
  await setSession(chatId, userId, { step: "status", draft });
  await send(chatId, "Transaction status:", {
    inline_keyboard: [
      [{ text: "✅ Done — already happened", callback_data: "st:completed" }],
      [{ text: "🕓 Planned — not yet spent", callback_data: "st:planned" }],
      [{ text: "❌ Cancel", callback_data: "flow:cancel" }],
    ],
  });
}

async function askDate(chatId: number, userId: number, draft: TxDraft): Promise<void> {
  await setSession(chatId, userId, { step: "date", draft });
  await send(
    chatId,
    `Transaction date? Type a date (e.g. ${fmtDateId(todayISOJakarta())}, 21/11/2026, or 2026-11-21), or tap:`,
    {
      inline_keyboard: [
        [{ text: "📅 Today", callback_data: "dt:today" }],
        [{ text: "⏪ Yesterday", callback_data: "dt:yesterday" }],
        [{ text: "❌ Cancel", callback_data: "flow:cancel" }],
      ],
    },
  );
}

async function askAmount(chatId: number, userId: number, draft: TxDraft): Promise<void> {
  await setSession(chatId, userId, { step: "amount", draft });
  await send(chatId, "How much is the amount?\n(e.g. 25000, 25.000, 25rb, 1,5jt)", cancelButton);
}

async function askConfirm(chatId: number, userId: number, draft: TxDraft): Promise<void> {
  await setSession(chatId, userId, { step: "confirm", draft });
  await send(chatId, `Please check before saving:\n\n${summaryLines(draft).join("\n")}`, {
    inline_keyboard: [
      [{ text: "✅ Save", callback_data: "cf:save" }],
      [{ text: "❌ Cancel", callback_data: "cf:cancel" }],
    ],
  });
}

async function doSave(chatId: number, userId: number, session: Session): Promise<void> {
  // Kunci sesi lebih dulu supaya tap ganda / pengiriman ulang webhook tidak dobel.
  await setSession(chatId, userId, { step: "saving", draft: session.draft });
  try {
    const txId = await insertTransaction(session.draft);
    await clearSession(chatId);
    let text = `✅ Saved!\n\n${summaryLines(session.draft).join("\n")}`;
    if (session.draft.sourceKind === "fund" && session.draft.sourceId) {
      const bal = await fundBalanceText(session.draft.sourceId);
      if (bal) text += `\n\n${bal}`;
    }
    await send(chatId, text, {
      inline_keyboard: [
        [{ text: "↩️ Undo (delete this transaction)", callback_data: `undo:${txId}` }],
        [{ text: "➕ Add another", callback_data: "menu:catat" }],
        [{ text: "💰 View Balances", callback_data: "menu:saldo" }],
      ],
    });
  } catch (e) {
    // Gagal simpan: kembalikan ke langkah konfirmasi supaya bisa dicoba lagi.
    await setSession(chatId, userId, { step: "confirm", draft: session.draft });
    await send(chatId, `⚠️ Failed to save: ${e instanceof Error ? e.message : String(e)}\nYour draft is safe — tap Save to try again, or Cancel.`, {
      inline_keyboard: [
        [{ text: "✅ Save", callback_data: "cf:save" }],
        [{ text: "❌ Cancel", callback_data: "cf:cancel" }],
      ],
    });
  }
}

/* ---------------- Alur alokasi ---------------- */

async function fundKeyboard(prefix = "alf"): Promise<TgKeyboard> {
  const { data, error } = await supabase
    .from("fund")
    .select("id, fund_name")
    .order("created_at", { ascending: true });
  if (error) throw new Error(error.message);
  const rows: TgButton[][] = (data ?? []).map((f) => [
    { text: `🗂️ ${f.fund_name as string}`, callback_data: `${prefix}:${f.id}` },
  ]);
  rows.push([{ text: "❌ Cancel", callback_data: "flow:cancel" }]);
  return { inline_keyboard: rows };
}

async function startAllocFlow(chatId: number, userId: number): Promise<void> {
  const cur = periodOfISO(todayISOJakarta());
  const next = shiftPeriod(cur.month, cur.year, 1);
  await setSession(chatId, userId, { step: "alloc_period", draft: {}, alloc: {} });
  await send(
    chatId,
    "📊 New allocation — set how much money a fund gets for one period.\n\nWhich period? Tap a button, or type a period (e.g. January 2027 or 1/2027):",
    {
      inline_keyboard: [
        [{ text: `📅 This month — ${periodLabel(cur.month, cur.year)}`, callback_data: "alp:this" }],
        [{ text: `⏭️ Next month — ${periodLabel(next.month, next.year)}`, callback_data: "alp:next" }],
        [{ text: "❌ Cancel", callback_data: "flow:cancel" }],
      ],
    },
  );
}

async function askAllocFund(chatId: number, userId: number, alloc: AllocDraft): Promise<void> {
  await setSession(chatId, userId, { step: "alloc_fund", draft: {}, alloc });
  await send(
    chatId,
    `Period: ${periodLabel(alloc.periodMonth ?? "", alloc.periodYear ?? 0)}\n\nWhich fund gets the money?`,
    await fundKeyboard(),
  );
}

async function askAllocAmount(chatId: number, userId: number, alloc: AllocDraft): Promise<void> {
  // Cek alokasi yang sudah ada untuk fund+periode ini, supaya user diperingatkan
  // sebelum mengganti nominalnya (dan supaya Undo bisa memulihkannya).
  alloc.existingId = null;
  alloc.existingAmount = null;
  if (alloc.periodMonth && alloc.periodYear && alloc.fundId) {
    const periodeId = await findPeriodId(alloc.periodMonth, alloc.periodYear);
    if (periodeId) {
      const ex = await findAllocation(periodeId, alloc.fundId);
      if (ex) {
        alloc.existingId = ex.id;
        alloc.existingAmount = ex.amount;
      }
    }
  }
  await setSession(chatId, userId, { step: "alloc_amount", draft: {}, alloc });
  const note = alloc.existingAmount !== null && alloc.existingAmount !== undefined
    ? `\n\n⚠️ ${alloc.fundName} already has ${formatRupiah(alloc.existingAmount)} for this period — the new amount will REPLACE it.`
    : "";
  await send(
    chatId,
    `How much goes to ${alloc.fundName} for ${periodLabel(alloc.periodMonth ?? "", alloc.periodYear ?? 0)}?\n(e.g. 500000, 500.000, 500rb)${note}`,
    cancelButton,
  );
}

async function askAllocConfirm(chatId: number, userId: number, alloc: AllocDraft): Promise<void> {
  await setSession(chatId, userId, { step: "alloc_confirm", draft: {}, alloc });
  await send(chatId, `Please check before saving:\n\n${allocSummaryLines(alloc).join("\n")}`, {
    inline_keyboard: [
      [{ text: "✅ Save", callback_data: "acf:save" }],
      [{ text: "❌ Cancel", callback_data: "flow:cancel" }],
    ],
  });
}

async function doAllocSave(chatId: number, userId: number, session: Session): Promise<void> {
  // Kunci sesi lebih dulu, sama seperti simpan transaksi.
  await setSession(chatId, userId, { step: "alloc_saving", draft: {}, alloc: session.alloc });
  const alloc = session.alloc ?? {};
  try {
    const id = await upsertAllocation(alloc);
    await clearSession(chatId);
    let text = `✅ Allocation saved!\n\n${allocSummaryLines(alloc).join("\n")}`;
    if (alloc.fundId) {
      const bal = await fundBalanceText(alloc.fundId);
      if (bal) text += `\n\n${bal}`;
    }
    const replaced = alloc.existingId !== null && alloc.existingId !== undefined &&
      alloc.existingAmount !== null && alloc.existingAmount !== undefined;
    await send(chatId, text, {
      inline_keyboard: [
        [{
          text: replaced
            ? "↩️ Undo (restore the previous amount)"
            : "↩️ Undo (delete this allocation)",
          callback_data: replaced ? `aundo:${id}:${alloc.existingAmount}` : `aundo:${id}:new`,
        }],
        [{ text: "📊 Allocate another", callback_data: "menu:alokasi" }],
        [{ text: "💰 View Balances", callback_data: "menu:saldo" }],
      ],
    });
  } catch (e) {
    await setSession(chatId, userId, { step: "alloc_confirm", draft: {}, alloc });
    await send(
      chatId,
      `⚠️ Failed to save: ${e instanceof Error ? e.message : String(e)}\nYour draft is safe — tap Save to try again, or Cancel.`,
      {
        inline_keyboard: [
          [{ text: "✅ Save", callback_data: "acf:save" }],
          [{ text: "❌ Cancel", callback_data: "flow:cancel" }],
        ],
      },
    );
  }
}

/* ---------------- Alur bayar ledger (port dari payLedger di web) ---------------- */

interface OpenLedger {
  id: string;
  name: string;
  total: number;
  paid: number;
}

async function openLedgers(): Promise<OpenLedger[]> {
  const { data, error } = await supabase
    .from("ledger")
    .select("id, repaid_amount, transaction:transaction_id(transaction_name, amount)")
    .order("created_at", { ascending: false });
  if (error) throw new Error(error.message);
  const out: OpenLedger[] = [];
  for (const l of data ?? []) {
    const rec = l as unknown as {
      id: string;
      repaid_amount: number;
      transaction: { transaction_name: string; amount: number } | null;
    };
    if (!rec.transaction) continue;
    const total = Number(rec.transaction.amount);
    const paid = Number(rec.repaid_amount);
    if (total - paid > 0) {
      out.push({ id: rec.id, name: rec.transaction.transaction_name, total, paid });
    }
  }
  return out;
}

async function ledgerCategoryId(): Promise<string> {
  // Kategori sistem "Ledger" (sama seperti ensureCategoryId di web).
  const found = await supabase
    .from("category")
    .select("id")
    .eq("name", "Ledger")
    .limit(1)
    .maybeSingle();
  if (found.error) throw new Error(found.error.message);
  if (found.data) return found.data.id as string;
  const created = await supabase
    .from("category")
    .insert({ name: "Ledger", is_system: true })
    .select("id")
    .single();
  if (created.error) throw new Error(created.error.message);
  return created.data.id as string;
}

async function startPayFlow(chatId: number, userId: number): Promise<void> {
  const open = await openLedgers();
  if (!open.length) {
    await send(chatId, "🎉 No unpaid ledgers — everything is paid off.", menuKeyboard);
    return;
  }
  await setSession(chatId, userId, { step: "pay_ledger", draft: {}, pay: {} });
  const rows: TgButton[][] = open.map((l) => [{
    text: `${l.name} — unpaid ${formatRupiah(l.total - l.paid)}`,
    callback_data: `pl:${l.id}`,
  }]);
  rows.push([{ text: "❌ Cancel", callback_data: "flow:cancel" }]);
  await send(chatId, "💳 Pay a ledger.\n\nWhich debt do you want to pay?", { inline_keyboard: rows });
}

async function askPayAmount(chatId: number, userId: number, pay: PayDraft): Promise<void> {
  await setSession(chatId, userId, { step: "pay_amount", draft: {}, pay });
  const unpaid = (pay.total ?? 0) - (pay.paid ?? 0);
  await send(
    chatId,
    `Paying: ${pay.ledgerName}\nUnpaid: ${formatRupiah(unpaid)}\n\nHow much do you want to pay?\n(e.g. 100000, 100.000, 100rb)`,
    cancelButton,
  );
}

async function askPayFund(chatId: number, userId: number, pay: PayDraft): Promise<void> {
  await setSession(chatId, userId, { step: "pay_fund", draft: {}, pay });
  await send(chatId, "Which fund pays for it?", await fundKeyboard("plf"));
}

async function askPayConfirm(chatId: number, userId: number, pay: PayDraft): Promise<void> {
  await setSession(chatId, userId, { step: "pay_confirm", draft: {}, pay });
  await send(chatId, `Please check before saving:\n\n${paySummaryLines(pay).join("\n")}`, {
    inline_keyboard: [
      [{ text: "✅ Save", callback_data: "pcf:save" }],
      [{ text: "❌ Cancel", callback_data: "flow:cancel" }],
    ],
  });
}

async function doPaySave(chatId: number, userId: number, session: Session): Promise<void> {
  // Kunci sesi lebih dulu, sama seperti simpan transaksi.
  await setSession(chatId, userId, { step: "pay_saving", draft: {}, pay: session.pay });
  const pay = session.pay ?? {};
  try {
    if (!pay.ledgerId || !pay.fundId || !pay.amount) throw new Error("The payment draft is incomplete.");
    // Baca ulang angka ledger dari database supaya guard-nya akurat.
    const fresh = await supabase
      .from("ledger")
      .select("id, repaid_amount, transaction:transaction_id(transaction_name, amount)")
      .eq("id", pay.ledgerId)
      .maybeSingle();
    if (fresh.error) throw new Error(fresh.error.message);
    const frec = fresh.data as unknown as {
      repaid_amount: number;
      transaction: { transaction_name: string; amount: number } | null;
    } | null;
    if (!frec?.transaction) throw new Error("Ledger entry not found.");
    const total = Number(frec.transaction.amount);
    const paid = Number(frec.repaid_amount);
    if (!(pay.amount > 0)) throw new Error("The payment amount must be greater than 0.");
    if (paid + pay.amount > total) {
      throw new Error(`Payment exceeds the unpaid remainder (${formatRupiah(total - paid)} left).`);
    }
    const date = pay.date ?? todayISOJakarta();

    // Tulis 1 dari 2: transaksi pembayaran (fund-only, completed, ber-ledger_id).
    const t = await supabase
      .from("transaction")
      .insert({
        transaction_name: `Pay: ${frec.transaction.transaction_name}`,
        category_id: await ledgerCategoryId(),
        amount: pay.amount,
        transaction_date: date,
        transaction_status: "completed",
        is_planned: false,
        account_id: null,
        fund_id: pay.fundId,
        periode_id: await ensurePeriodId(date),
        ledger_id: pay.ledgerId,
      })
      .select("id")
      .single();
    if (t.error) throw new Error(t.error.message);
    const txId = t.data.id as string;

    // Tulis 2 dari 2: naikkan Paid di ledger; gagal -> hapus lagi transaksi di atas.
    const newPaid = paid + pay.amount;
    const upd = await supabase
      .from("ledger")
      .update({
        repaid_amount: newPaid,
        repayment_status: newPaid >= total ? "paid" : "partial",
      })
      .eq("id", pay.ledgerId);
    if (upd.error) {
      await supabase.from("transaction").delete().eq("id", txId);
      throw new Error(upd.error.message);
    }

    await clearSession(chatId);
    const remaining = total - newPaid;
    let text = `✅ Payment saved!\n\n${paySummaryLines({ ...pay, paid }).join("\n")}`;
    text += remaining > 0
      ? `\n\n${pay.ledgerName} still has ${formatRupiah(remaining)} unpaid.`
      : `\n\n🎉 ${pay.ledgerName} is fully paid off!`;
    if (pay.fundId) {
      const bal = await fundBalanceText(pay.fundId);
      if (bal) text += `\n\n${bal}`;
    }
    await send(chatId, text, {
      inline_keyboard: [
        [{ text: "↩️ Undo (reverse this payment)", callback_data: `pundo:${txId}:${pay.ledgerId}:${pay.amount}` }],
        [{ text: "💳 Pay another ledger", callback_data: "menu:pay" }],
        [{ text: "💰 View Balances", callback_data: "menu:saldo" }],
      ],
    });
  } catch (e) {
    await setSession(chatId, userId, { step: "pay_confirm", draft: {}, pay });
    await send(
      chatId,
      `⚠️ Failed to save: ${e instanceof Error ? e.message : String(e)}\nYour draft is safe — tap Save to try again, or Cancel.`,
      {
        inline_keyboard: [
          [{ text: "✅ Save", callback_data: "pcf:save" }],
          [{ text: "❌ Cancel", callback_data: "flow:cancel" }],
        ],
      },
    );
  }
}

/* ---------------- Bayar settlement Operational (port dari repayOperationalSettlement di web, PR #10) ---------------- */

const OPERATIONAL_REPAY_ACCOUNT = "Operational Reconcile Cash";
const OPERATIONAL_EXCESS_ACCOUNT = "Operational Reconcile Excess";

interface OpenSettlement {
  id: string;
  ledgerId: string | null;
  name: string;
  borrowed: number;
  paid: number;
}

async function openOperationalSettlements(): Promise<OpenSettlement[]> {
  const { data, error } = await supabase
    .from("operational_settlement")
    .select("id, borrowed_amount, repaid_amount, ledger_id, transaction:transaction_id(transaction_name)")
    .order("created_at", { ascending: false });
  if (error) throw new Error(error.message);
  const out: OpenSettlement[] = [];
  for (const s of data ?? []) {
    const rec = s as unknown as {
      id: string;
      borrowed_amount: number;
      repaid_amount: number;
      ledger_id: string | null;
      transaction: { transaction_name: string } | null;
    };
    if (!rec.transaction) continue;
    // Hanya settlement dengan ledger (dibuat setelah PR #6); settlement
    // lama tanpa ledger dibayar lewat web, seperti di sana.
    if (!rec.ledger_id) continue;
    const borrowed = Number(rec.borrowed_amount);
    const paid = Number(rec.repaid_amount);
    if (borrowed - paid > 0) {
      out.push({ id: rec.id, ledgerId: rec.ledger_id, name: rec.transaction.transaction_name, borrowed, paid });
    }
  }
  return out;
}

async function resolveOperationalRepayAccount(): Promise<{ id: string }> {
  const found = await supabase
    .from("account")
    .select("id, account_type, bank, feeds_fund_id")
    .eq("account_name", OPERATIONAL_REPAY_ACCOUNT)
    .maybeSingle();
  if (found.error) throw new Error(found.error.message);
  if (!found.data) throw new Error("Operational Reconcile Cash account not found (add it on the Accounts list).");
  const rec = found.data as unknown as {
    id: string;
    account_type: string;
    bank: string | null;
    feeds_fund_id: string | null;
  };
  if (rec.account_type !== "outcome") {
    throw new Error("Operational Reconcile Cash must be Outcome, not Income — change it on the Accounts list.");
  }
  if (rec.bank) {
    throw new Error("Operational Reconcile Cash must have no bank (cash) — clear Bank on the Accounts list.");
  }
  if (rec.feeds_fund_id) {
    throw new Error("Operational Reconcile Cash must not feed a fund — clear Feeds Fund on the Accounts list.");
  }
  return { id: rec.id as string };
}

async function resolveOperationalExcessAccount(): Promise<{ id: string }> {
  const fund = await supabase
    .from("fund")
    .select("id")
    .eq("fund_name", "Pocket Funds")
    .maybeSingle();
  if (fund.error) throw new Error(fund.error.message);
  if (!fund.data) throw new Error("Pocket Funds not found.");
  const pocketId = fund.data.id as string;
  const found = await supabase
    .from("account")
    .select("id, account_type, bank, feeds_fund_id")
    .eq("account_name", OPERATIONAL_EXCESS_ACCOUNT)
    .maybeSingle();
  if (found.error) throw new Error(found.error.message);
  if (!found.data) {
    throw new Error("Operational Reconcile Excess account not found (add it on the Accounts list: Income, no bank, feeds Pocket Funds).");
  }
  const rec = found.data as unknown as {
    id: string;
    account_type: string;
    bank: string | null;
    feeds_fund_id: string | null;
  };
  if (rec.account_type !== "income") {
    throw new Error("Operational Reconcile Excess must be Income, not Outcome — change it on the Accounts list.");
  }
  if (rec.bank) {
    throw new Error("Operational Reconcile Excess must have no bank (cash) — clear Bank on the Accounts list.");
  }
  if (rec.feeds_fund_id !== pocketId) {
    throw new Error("Operational Reconcile Excess must feed Pocket Funds — set Feeds Fund to Pocket Funds on the Accounts list.");
  }
  return { id: rec.id as string };
}

async function startOpsFlow(chatId: number, userId: number): Promise<void> {
  const open = await openOperationalSettlements();
  if (!open.length) {
    await send(chatId, "🎉 No unpaid Operational settlements — everything is reconciled.", menuKeyboard);
    return;
  }
  await setSession(chatId, userId, { step: "ops_settlement", draft: {}, ops: {} });
  const rows: TgButton[][] = open.map((s) => [{
    text: `${s.name} — unpaid ${formatRupiah(s.borrowed - s.paid)}`,
    callback_data: `ops:${s.id}`,
  }]);
  rows.push([{ text: "❌ Cancel", callback_data: "flow:cancel" }]);
  await send(chatId, "💵 Pay an Operational settlement.\n\nWhich day do you want to pay?", { inline_keyboard: rows });
}

async function askOpsAmount(chatId: number, userId: number, ops: OpsDraft): Promise<void> {
  await setSession(chatId, userId, { step: "ops_amount", draft: {}, ops });
  const unpaid = (ops.borrowed ?? 0) - (ops.paid ?? 0);
  await send(
    chatId,
    `Paying: ${ops.settlementName}\nUnpaid: ${formatRupiah(unpaid)}\nPaid from: Operational Reconcile Cash (automatic)\n\nHow much do you want to pay?\n(e.g. 18500, 18.500, 18,5rb)`,
    cancelButton,
  );
}

async function askOpsConfirm(chatId: number, userId: number, ops: OpsDraft): Promise<void> {
  await setSession(chatId, userId, { step: "ops_confirm", draft: {}, ops });
  await send(chatId, `Please check before saving:\n\n${opsSummaryLines(ops).join("\n")}`, {
    inline_keyboard: [
      [{ text: "✅ Save", callback_data: "ocf:save" }],
      [{ text: "❌ Cancel", callback_data: "flow:cancel" }],
    ],
  });
}

async function doOpsSave(chatId: number, userId: number, session: Session): Promise<void> {
  await setSession(chatId, userId, { step: "ops_saving", draft: {}, ops: session.ops });
  const ops = session.ops ?? {};
  try {
    if (!ops.settlementId || !ops.ledgerId || !ops.amount) {
      throw new Error("The payment draft is incomplete.");
    }
    const account = await resolveOperationalRepayAccount();
    // Baca ulang settlement & ledger supaya guard-nya akurat.
    const fresh = await supabase
      .from("operational_settlement")
      .select("id, borrowed_amount, repaid_amount, ledger_id, transaction:transaction_id(transaction_name)")
      .eq("id", ops.settlementId)
      .maybeSingle();
    if (fresh.error) throw new Error(fresh.error.message);
    const frec = fresh.data as unknown as {
      borrowed_amount: number;
      repaid_amount: number;
      ledger_id: string | null;
      transaction: { transaction_name: string } | null;
    } | null;
    if (!frec?.transaction || !frec.ledger_id) throw new Error("Operational settlement not found.");
    const borrowed = Number(frec.borrowed_amount);
    const paid = Number(frec.repaid_amount);
    if (!(ops.amount > 0)) throw new Error("The payment amount must be greater than 0.");
    // Overpayment is allowed: only the unpaid part repays the borrow;
    // the rest is excess cash to Pocket Funds (see below).
    const unpaid = borrowed - paid;
    if (unpaid <= 0) throw new Error("This settlement is already fully repaid.");
    const payAmount = Math.min(ops.amount, unpaid);
    const excess = ops.amount - payAmount;
    const excessAccount = excess > 0 ? await resolveOperationalExcessAccount() : null;
    const led = await supabase
      .from("ledger")
      .select("id, repaid_amount, transaction:transaction_id(amount)")
      .eq("id", frec.ledger_id)
      .maybeSingle();
    if (led.error) throw new Error(led.error.message);
    const lrec = led.data as unknown as {
      repaid_amount: number;
      transaction: { amount: number } | null;
    } | null;
    if (!lrec?.transaction) throw new Error("Ledger entry not found.");
    const total = Number(lrec.transaction.amount);
    const ledgerPaid = Number(lrec.repaid_amount);
    if (ledgerPaid + payAmount > total) {
      throw new Error(`Payment exceeds the ledger remainder (${formatRupiah(total - ledgerPaid)} left).`);
    }
    const date = ops.date ?? todayISOJakarta();

    // Tulis 0 dari 4 (bila ada kelebihan): transaksi excess ke Pocket
    // Funds — tanpa ledger_id, supaya tidak dihitung sebagai Pay.
    let excessTxId: string | null = null;
    if (excessAccount) {
      const ex = await supabase
        .from("transaction")
        .insert({
          transaction_name: `Excess: Borrow: ${frec.transaction.transaction_name}`,
          category_id: await ledgerCategoryId(),
          amount: excess,
          transaction_date: date,
          transaction_status: "completed",
          is_planned: false,
          account_id: excessAccount.id,
          fund_id: null,
          periode_id: await ensurePeriodId(date),
          ledger_id: null,
        })
        .select("id")
        .single();
      if (ex.error) throw new Error(ex.error.message);
      excessTxId = ex.data.id as string;
    }

    // Tulis 1 dari 4: transaksi pembayaran (account cash, completed, ber-ledger_id).
    const t = await supabase
      .from("transaction")
      .insert({
        transaction_name: `Pay: Borrow: ${frec.transaction.transaction_name}`,
        category_id: await ledgerCategoryId(),
        amount: payAmount,
        transaction_date: date,
        transaction_status: "completed",
        is_planned: false,
        account_id: account.id,
        fund_id: null,
        periode_id: await ensurePeriodId(date),
        ledger_id: frec.ledger_id,
      })
      .select("id")
      .single();
    if (t.error) {
      if (excessTxId) await supabase.from("transaction").delete().eq("id", excessTxId);
      throw new Error(t.error.message);
    }
    const txId = t.data.id as string;

    // Tulis 2 dari 4: naikkan Paid di ledger; gagal -> hapus lagi transaksi di atas.
    const newLedgerPaid = ledgerPaid + payAmount;
    const updLedger = await supabase
      .from("ledger")
      .update({
        repaid_amount: newLedgerPaid,
        repayment_status: newLedgerPaid >= total ? "paid" : "partial",
      })
      .eq("id", frec.ledger_id);
    if (updLedger.error) {
      await supabase.from("transaction").delete().eq("id", txId);
      if (excessTxId) await supabase.from("transaction").delete().eq("id", excessTxId);
      throw new Error(updLedger.error.message);
    }

    // Tulis 3 dari 4: naikkan Paid di settlement; gagal -> kembalikan ledger & hapus transaksi.
    const newPaid = paid + payAmount;
    const updSet = await supabase
      .from("operational_settlement")
      .update({
        repaid_amount: newPaid,
        repayment_status: newPaid >= borrowed ? "paid" : "partial",
        status: newPaid >= borrowed ? "reconciled" : "partial",
      })
      .eq("id", ops.settlementId);
    if (updSet.error) {
      await supabase.from("ledger").update({
        repaid_amount: ledgerPaid,
        repayment_status: ledgerPaid >= total ? "paid" : ledgerPaid > 0 ? "partial" : "pending",
      }).eq("id", frec.ledger_id);
      await supabase.from("transaction").delete().eq("id", txId);
      if (excessTxId) await supabase.from("transaction").delete().eq("id", excessTxId);
      throw new Error(updSet.error.message);
    }

    await clearSession(chatId);
    const remaining = borrowed - newPaid;
    let text = `✅ Payment saved!\n\n${opsSummaryLines({ ...ops, paid, excess }).join("\n")}`;
    text += remaining > 0
      ? `\n\n${ops.settlementName} still has ${formatRupiah(remaining)} unpaid.`
      : `\n\n🎉 ${ops.settlementName} is fully reconciled!`;
    await send(chatId, text, {
      inline_keyboard: [
        [{ text: "↩️ Undo (reverse this payment)", callback_data: `opundo:${txId}:${frec.ledger_id}:${ops.settlementId}:${payAmount}:${excessTxId ?? "0"}:${excess}` }],
        [{ text: "💵 Pay another Operational day", callback_data: "menu:ops" }],
        [{ text: "💰 View Balances", callback_data: "menu:saldo" }],
      ],
    });
  } catch (e) {
    await setSession(chatId, userId, { step: "ops_confirm", draft: {}, ops });
    await send(
      chatId,
      `⚠️ Failed to save: ${e instanceof Error ? e.message : String(e)}\nYour draft is safe — tap Save to try again, or Cancel.`,
      {
        inline_keyboard: [
          [{ text: "✅ Save", callback_data: "ocf:save" }],
          [{ text: "❌ Cancel", callback_data: "flow:cancel" }],
        ],
      },
    );
  }
}

/* ---------------- Penanganan update Telegram ---------------- */

interface TgUser { id: number }
interface TgChat { id: number }
interface TgMessage { chat: TgChat; from?: TgUser; text?: string }
interface TgCallback { id: string; from: TgUser; message?: TgMessage; data?: string }
interface TgUpdate { message?: TgMessage; callback_query?: TgCallback }

function isAllowed(userId: number): boolean {
  return ALLOWED_USER_ID > 0 && userId === ALLOWED_USER_ID;
}

async function handleMessage(msg: TgMessage): Promise<void> {
  const chatId = msg.chat.id;
  const userId = msg.from?.id ?? 0;
  const text = (msg.text ?? "").trim();

  if (!isAllowed(userId)) {
    await send(
      chatId,
      `⛔ This bot is private, and your Telegram ID (${userId}) is not on the allowlist.`,
    );
    return;
  }

  // Perintah selalu tersedia, juga di tengah alur.
  if (text === "/start" || text === "/menu") {
    await send(chatId, "Hi! I'm the Ad Valorem recording bot. What would you like to do?", menuKeyboard);
    return;
  }
  if (text === "/catat" || text === "/add") return startFlow(chatId, userId);
  if (text === "/alokasi" || text === "/allocate") return startAllocFlow(chatId, userId);
  if (text === "/pay" || text === "/bayar") return startPayFlow(chatId, userId);
  if (text === "/operasional" || text === "/ops") return startOpsFlow(chatId, userId);
  if (text === "/saldo" || text === "/balance") {
    await send(chatId, await balancesText(), menuKeyboard);
    return;
  }
  if (text === "/rencana" || text === "/planned" || text === "/plan") {
    await askPlannedFund(chatId);
    return;
  }
  if (text === "/batal" || text === "/cancel") {
    await clearSession(chatId);
    await send(chatId, "Flow cancelled.", menuKeyboard);
    return;
  }
  if (text === "/help") {
    await send(
      chatId,
      "Commands:\n/catat or /add — record a new transaction\n/alokasi or /allocate — set a fund's allocation for a period\n/pay or /bayar — pay a ledger debt from a fund\n/operasional or /ops — pay an Operational settlement from Operational Reconcile Cash (automatic)\n/saldo or /balance — view bank & fund balances\n/rencana or /planned — view planned vs done transactions, by fund\n/batal or /cancel — cancel the flow in progress\n\nFor amounts, formats like 25.000, 25rb, or 1,5jt are accepted. For dates, e.g. 21 Nov 2026, 21/11/2026, 2026-11-21.",
      menuKeyboard,
    );
    return;
  }

  const session = await getSession(chatId);
  if (!session) {
    await send(chatId, "No flow is running. Tap Add Transaction to start.", menuKeyboard);
    return;
  }

  switch (session.step) {
    case "name": {
      if (!text) {
        await send(chatId, "The name can't be empty. What's the transaction name?", cancelButton);
        return;
      }
      session.draft.name = text;
      await askCategory(chatId, userId, session.draft);
      return;
    }
    case "date": {
      const iso = parseDateId(text);
      if (!iso) {
        await send(chatId, "That date format isn't recognized. Examples: 21 Nov 2026, 21/11/2026, or 2026-11-21.", cancelButton);
        return;
      }
      session.draft.date = iso;
      await askAmount(chatId, userId, session.draft);
      return;
    }
    case "amount": {
      const amount = parseAmountId(text);
      if (amount === null || amount <= 0) {
        await send(chatId, "That amount isn't valid — it must be a number greater than 0. Examples: 25000, 25.000, 25rb, 1,5jt.", cancelButton);
        return;
      }
      session.draft.amount = amount;
      await askConfirm(chatId, userId, session.draft);
      return;
    }
    case "category":
    case "source":
    case "status": {
      await send(chatId, "Please tap one of the buttons above — or send /cancel to stop.", cancelButton);
      return;
    }
    case "confirm": {
      await send(chatId, "Tap ✅ Save to save, or ❌ Cancel.");
      return;
    }
    case "saving": {
      await send(chatId, "Saving, please wait…");
      return;
    }
    case "alloc_period": {
      const p = parsePeriodId(text);
      if (!p) {
        await send(chatId, "That period isn't recognized. Examples: December 2026, Des 2026, or 12/2026 — or tap one of the buttons above.", cancelButton);
        return;
      }
      session.alloc = { ...(session.alloc ?? {}), periodMonth: p.month, periodYear: p.year };
      await askAllocFund(chatId, userId, session.alloc);
      return;
    }
    case "alloc_amount": {
      const amount = parseAmountId(text);
      if (amount === null || amount < 0) {
        await send(chatId, "That amount isn't valid — it must be a number, 0 or more. Examples: 500000, 500.000, 500rb.", cancelButton);
        return;
      }
      session.alloc = { ...(session.alloc ?? {}), amount };
      await askAllocConfirm(chatId, userId, session.alloc);
      return;
    }
    case "alloc_fund": {
      await send(chatId, "Please tap one of the fund buttons above — or send /cancel to stop.", cancelButton);
      return;
    }
    case "alloc_confirm": {
      await send(chatId, "Tap ✅ Save to save, or ❌ Cancel.");
      return;
    }
    case "alloc_saving": {
      await send(chatId, "Saving, please wait…");
      return;
    }
    case "pay_amount": {
      const amount = parseAmountId(text);
      const unpaid = (session.pay?.total ?? 0) - (session.pay?.paid ?? 0);
      if (amount === null || amount <= 0) {
        await send(chatId, "That amount isn't valid — it must be a number greater than 0. Examples: 100000, 100.000, 100rb.", cancelButton);
        return;
      }
      if (amount > unpaid) {
        await send(chatId, `That exceeds the unpaid remainder of ${formatRupiah(unpaid)}. Enter a smaller amount.`, cancelButton);
        return;
      }
      session.pay = { ...(session.pay ?? {}), amount };
      await askPayFund(chatId, userId, session.pay);
      return;
    }
    case "pay_ledger":
    case "pay_fund": {
      await send(chatId, "Please tap one of the buttons above — or send /cancel to stop.", cancelButton);
      return;
    }
    case "pay_confirm": {
      await send(chatId, "Tap ✅ Save to save, or ❌ Cancel.");
      return;
    }
    case "pay_saving": {
      await send(chatId, "Saving, please wait…");
      return;
    }
    case "ops_amount": {
      const amount = parseAmountId(text);
      const unpaid = (session.ops?.borrowed ?? 0) - (session.ops?.paid ?? 0);
      if (amount === null || amount <= 0) {
        await send(chatId, "That amount isn't valid — it must be a number greater than 0. Examples: 18500, 18.500, 18,5rb.", cancelButton);
        return;
      }
      // Overpayment is allowed: the part above the unpaid remainder
      // goes to Pocket Funds as excess (shown on the confirm screen).
      const excess = Math.max(0, amount - unpaid);
      session.ops = { ...(session.ops ?? {}), amount, excess, date: todayISOJakarta() };
      await askOpsConfirm(chatId, userId, session.ops);
      return;
    }
    case "ops_settlement": {
      await send(chatId, "Please tap one of the settlement buttons above — or send /cancel to stop.", cancelButton);
      return;
    }
    case "ops_confirm": {
      await send(chatId, "Tap ✅ Save to save, or ❌ Cancel.");
      return;
    }
    case "ops_saving": {
      await send(chatId, "Saving, please wait…");
      return;
    }
  }
}

async function handleCallback(cb: TgCallback): Promise<void> {
  const chatId = cb.message?.chat.id;
  const userId = cb.from.id;
  const data = cb.data ?? "";
  if (!chatId) return;

  if (!isAllowed(userId)) {
    await answerCallback(cb.id, "Not authorized.");
    return;
  }
  await answerCallback(cb.id);

  if (data === "menu:catat") return startFlow(chatId, userId);
  if (data === "menu:alokasi") return startAllocFlow(chatId, userId);
  if (data === "menu:pay") return startPayFlow(chatId, userId);
  if (data === "menu:ops") return startOpsFlow(chatId, userId);
  if (data === "menu:saldo") {
    await send(chatId, await balancesText(), menuKeyboard);
    return;
  }
  if (data === "menu:planned") return askPlannedFund(chatId);
  if (data.startsWith("plfund:")) {
    const fundId = data.slice("plfund:".length);
    await send(chatId, await plannedText(fundId === "all" ? null : fundId), menuKeyboard);
    return;
  }
  if (data === "flow:cancel" || data === "cf:cancel") {
    await clearSession(chatId);
    await send(chatId, "Cancelled.", menuKeyboard);
    return;
  }
  if (data.startsWith("undo:")) {
    const txId = data.slice("undo:".length);
    const { error } = await supabase.from("transaction").delete().eq("id", txId);
    await send(
      chatId,
      error ? `⚠️ Failed to delete: ${error.message}` : "↩️ Transaction deleted (undo successful).",
      menuKeyboard,
    );
    return;
  }
  if (data.startsWith("aundo:")) {
    // "aundo:<id>:new" menghapus alokasi yang baru dibuat;
    // "aundo:<id>:<nominal>" memulihkan nominal sebelum penggantian.
    const [, allocId, prev] = data.split(":");
    const res = prev === "new"
      ? await supabase.from("allocation").delete().eq("id", allocId)
      : await supabase.from("allocation").update({ amount: Number(prev) }).eq("id", allocId);
    await send(
      chatId,
      res.error ? `⚠️ Failed to undo: ${res.error.message}` : "↩️ Allocation undone.",
      menuKeyboard,
    );
    return;
  }

  if (data.startsWith("opundo:")) {
    // Balikkan pembayaran Operational: turunkan Paid di ledger DAN di
    // settlement (keduanya adalah sumber kebenaran sisa utang), lalu hapus
    // transaksinya — plus transaksi excess bila ada (bentuk lama tanpa
    // excess tetap bisa di-undo: field excess kosong).
    const [, txId, ledgerId, settlementId, amountStr, excessTxId, excessStr] = data.split(":");
    const amount = Number(amountStr);
    const fresh = await supabase
      .from("ledger")
      .select("id, repaid_amount, transaction:transaction_id(amount)")
      .eq("id", ledgerId)
      .maybeSingle();
    const frec = fresh.data as unknown as {
      repaid_amount: number;
      transaction: { amount: number } | null;
    } | null;
    const set = await supabase
      .from("operational_settlement")
      .select("id, borrowed_amount, repaid_amount")
      .eq("id", settlementId)
      .maybeSingle();
    const srec = set.data as unknown as { borrowed_amount: number; repaid_amount: number } | null;
    if (fresh.error || !frec?.transaction || set.error || !srec) {
      await send(chatId, "⚠️ Failed to undo: ledger or settlement not found.", menuKeyboard);
      return;
    }
    const total = Number(frec.transaction.amount);
    const newLedgerPaid = Math.max(0, Number(frec.repaid_amount) - amount);
    const updLedger = await supabase
      .from("ledger")
      .update({
        repaid_amount: newLedgerPaid,
        repayment_status: newLedgerPaid >= total ? "paid" : newLedgerPaid > 0 ? "partial" : "pending",
      })
      .eq("id", ledgerId);
    if (updLedger.error) {
      await send(chatId, `⚠️ Failed to undo: ${updLedger.error.message}`, menuKeyboard);
      return;
    }
    const borrowed = Number(srec.borrowed_amount);
    const newSetPaid = Math.max(0, Number(srec.repaid_amount) - amount);
    const updSet = await supabase
      .from("operational_settlement")
      .update({
        repaid_amount: newSetPaid,
        repayment_status: newSetPaid >= borrowed ? "paid" : newSetPaid > 0 ? "partial" : "pending",
        status: newSetPaid >= borrowed ? "reconciled" : "partial",
      })
      .eq("id", settlementId);
    if (updSet.error) {
      await send(chatId, `⚠️ Failed to undo: ${updSet.error.message}`, menuKeyboard);
      return;
    }
    const del = await supabase.from("transaction").delete().eq("id", txId);
    let delExcessError: string | null = null;
    if (excessTxId && excessTxId !== "0") {
      const delEx = await supabase.from("transaction").delete().eq("id", excessTxId);
      if (delEx.error) delExcessError = delEx.error.message;
    }
    await send(
      chatId,
      del.error
        ? `⚠️ The ledger and settlement were restored, but deleting the payment transaction failed: ${del.error.message}`
        : delExcessError
          ? `⚠️ The ledger and settlement were restored, but deleting the excess transaction failed: ${delExcessError}`
          : "↩️ Operational payment reversed (ledger and settlement restored, transaction deleted).",
      menuKeyboard,
    );
    return;
  }

  if (data.startsWith("pundo:")) {
    // Balikkan pembayaran: turunkan Paid di ledger lebih dulu (angka ledger
    // adalah sumber kebenaran sisa utang), lalu hapus transaksinya.
    const [, txId, ledgerId, amountStr] = data.split(":");
    const amount = Number(amountStr);
    const fresh = await supabase
      .from("ledger")
      .select("id, repaid_amount, transaction:transaction_id(amount)")
      .eq("id", ledgerId)
      .maybeSingle();
    const frec = fresh.data as unknown as {
      repaid_amount: number;
      transaction: { amount: number } | null;
    } | null;
    if (fresh.error || !frec?.transaction) {
      await send(chatId, "⚠️ Failed to undo: ledger entry not found.", menuKeyboard);
      return;
    }
    const total = Number(frec.transaction.amount);
    const newPaid = Math.max(0, Number(frec.repaid_amount) - amount);
    const upd = await supabase
      .from("ledger")
      .update({
        repaid_amount: newPaid,
        repayment_status: newPaid >= total ? "paid" : newPaid > 0 ? "partial" : "pending",
      })
      .eq("id", ledgerId);
    if (upd.error) {
      await send(chatId, `⚠️ Failed to undo: ${upd.error.message}`, menuKeyboard);
      return;
    }
    const del = await supabase.from("transaction").delete().eq("id", txId);
    await send(
      chatId,
      del.error
        ? `⚠️ The ledger was restored, but deleting the payment transaction failed: ${del.error.message}`
        : "↩️ Payment reversed (ledger restored, transaction deleted).",
      menuKeyboard,
    );
    return;
  }

  const session = await getSession(chatId);
  if (!session) {
    await send(chatId, "The session has expired. Let's start over.", menuKeyboard);
    return;
  }

  if (data.startsWith("cat:") && session.step === "category") {
    const id = data.slice("cat:".length);
    if (id === "none") {
      session.draft.categoryId = null;
      session.draft.categoryName = null;
    } else {
      const { data: cat, error } = await supabase
        .from("category")
        .select("id, name")
        .eq("id", id)
        .maybeSingle();
      if (error || !cat) {
        await send(chatId, "Category not found. Try again.", await categoryKeyboard());
        return;
      }
      session.draft.categoryId = cat.id as string;
      session.draft.categoryName = cat.name as string;
    }
    await askSource(chatId, userId, session.draft);
    return;
  }

  if (data.startsWith("src:") && session.step === "source") {
    const [, kind, id] = data.split(":");
    if ((kind !== "fund" && kind !== "acc") || !id) return;
    const name = await sourceName(kind === "fund" ? "fund" : "account", id);
    if (!name) {
      await send(chatId, "Source not found. Try again.", await sourceKeyboard());
      return;
    }
    session.draft.sourceKind = kind === "fund" ? "fund" : "account";
    session.draft.sourceId = id;
    session.draft.sourceName = name;
    await askStatus(chatId, userId, session.draft);
    return;
  }

  if (data.startsWith("st:") && session.step === "status") {
    session.draft.status = data === "st:planned" ? "planned" : "completed";
    await askDate(chatId, userId, session.draft);
    return;
  }

  if (data.startsWith("dt:") && session.step === "date") {
    session.draft.date = data === "dt:yesterday" ? todayISOJakarta(-1) : todayISOJakarta(0);
    await askAmount(chatId, userId, session.draft);
    return;
  }

  if (data === "cf:save" && session.step === "confirm") {
    await doSave(chatId, userId, session);
    return;
  }

  if (data.startsWith("alp:") && session.step === "alloc_period") {
    const cur = periodOfISO(todayISOJakarta());
    const p = data === "alp:next" ? shiftPeriod(cur.month, cur.year, 1) : cur;
    session.alloc = { ...(session.alloc ?? {}), periodMonth: p.month, periodYear: p.year };
    await askAllocFund(chatId, userId, session.alloc);
    return;
  }

  if (data.startsWith("alf:") && session.step === "alloc_fund") {
    const id = data.slice("alf:".length);
    const name = await sourceName("fund", id);
    if (!name) {
      await send(chatId, "Fund not found. Try again.", await fundKeyboard());
      return;
    }
    session.alloc = { ...(session.alloc ?? {}), fundId: id, fundName: name };
    await askAllocAmount(chatId, userId, session.alloc);
    return;
  }

  if (data === "acf:save" && session.step === "alloc_confirm") {
    await doAllocSave(chatId, userId, session);
    return;
  }

  if (data.startsWith("pl:") && session.step === "pay_ledger") {
    const id = data.slice("pl:".length);
    const open = await openLedgers();
    const picked = open.find((l) => l.id === id);
    if (!picked) {
      await send(chatId, "That ledger is no longer unpaid. Let's start over.", menuKeyboard);
      await clearSession(chatId);
      return;
    }
    session.pay = {
      ledgerId: picked.id,
      ledgerName: picked.name,
      total: picked.total,
      paid: picked.paid,
    };
    await askPayAmount(chatId, userId, session.pay);
    return;
  }

  if (data.startsWith("plf:") && session.step === "pay_fund") {
    const id = data.slice("plf:".length);
    const name = await sourceName("fund", id);
    if (!name) {
      await send(chatId, "Fund not found. Try again.", await fundKeyboard("plf"));
      return;
    }
    session.pay = {
      ...(session.pay ?? {}),
      fundId: id,
      fundName: name,
      date: todayISOJakarta(),
    };
    await askPayConfirm(chatId, userId, session.pay);
    return;
  }

  if (data === "pcf:save" && session.step === "pay_confirm") {
    await doPaySave(chatId, userId, session);
    return;
  }

  if (data.startsWith("ops:") && session.step === "ops_settlement") {
    const id = data.slice("ops:".length);
    const open = await openOperationalSettlements();
    const picked = open.find((s) => s.id === id);
    if (!picked) {
      await send(chatId, "That settlement is no longer unpaid. Let's start over.", menuKeyboard);
      await clearSession(chatId);
      return;
    }
    session.ops = {
      settlementId: picked.id,
      ledgerId: picked.ledgerId ?? undefined,
      settlementName: picked.name,
      borrowed: picked.borrowed,
      paid: picked.paid,
    };
    await askOpsAmount(chatId, userId, session.ops);
    return;
  }

  if (data === "ocf:save" && session.step === "ops_confirm") {
    await doOpsSave(chatId, userId, session);
    return;
  }
}

/* ---------------- Entry point ---------------- */

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response("Ad Valorem Telegram bot — webhook is active.", { status: 200 });
  }
  if (!BOT_TOKEN || !ALLOWED_USER_ID) {
    console.error("Secrets TELEGRAM_BOT_TOKEN / TELEGRAM_ALLOWED_USER_ID belum di-set.");
    return new Response("Bot configuration is incomplete.", { status: 500 });
  }
  if (WEBHOOK_SECRET && req.headers.get("x-telegram-bot-api-secret-token") !== WEBHOOK_SECRET) {
    return new Response("Unauthorized", { status: 401 });
  }

  let update: TgUpdate;
  try {
    update = (await req.json()) as TgUpdate;
  } catch {
    return new Response("Bad request", { status: 400 });
  }

  try {
    if (update.callback_query) await handleCallback(update.callback_query);
    else if (update.message) await handleMessage(update.message);
  } catch (e) {
    // Tetap balas 200 supaya Telegram tidak mengulang pengiriman tanpa henti;
    // error dicatat di log fungsi.
    console.error("handleUpdate:", e);
  }
  return new Response("ok", { status: 200 });
});
