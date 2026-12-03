// End-to-end: real Worker + Durable Object + D1 (local), fake Kalshi (verifies signatures), fake coach worker.
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import crypto from "node:crypto";
import { startMock } from "./mock-kalshi.mjs";

const KP = 8798, WP = 8799;
const root = new URL("../../", import.meta.url).pathname;
const persist = fs.mkdtempSync("/tmp/pb-e2e-");
const results = [];
const ok = (name, cond, extra = "") => { results.push([cond, name]); console.log((cond ? "PASS " : "FAIL ") + name + (cond ? "" : "  " + extra)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 45000, step = 700) { const t = Date.now(); for (;;) { try { const v = await fn(); if (v) return v; } catch {} if (Date.now() - t > ms) return null; await sleep(step); } }

const startedAt = Date.now();
const mock = await startMock(KP);
fs.writeFileSync(root + ".dev.vars", `DASHBOARD_PASSWORD=pw-test\nSESSION_SECRET=${crypto.randomBytes(24).toString("hex")}\nENCRYPTION_KEY=${crypto.randomBytes(32).toString("base64")}\n`);
execSync(`npx wrangler d1 migrations apply purple-bot-db --local --persist-to ${persist}`, { cwd: root, stdio: "ignore" });
const dev = spawn("npx", ["wrangler", "dev", "-c", "wrangler.jsonc", "-c", "test/e2e/coach/wrangler.jsonc", "--port", String(WP), "--persist-to", persist, "--var", `KALSHI_BASE:http://127.0.0.1:${KP}/trade-api/v2`, "--var", `KALSHI_WS:http://127.0.0.1:${KP}/trade-api/ws/v2`], { cwd: root, detached: true });
let devLog = ""; dev.stdout.on("data", (d) => (devLog += d)); dev.stderr.on("data", (d) => (devLog += d));
// kill the whole process group (npx -> wrangler -> workerd) so no stale server is left on the port for the next run
const cleanup = () => { try { process.kill(-dev.pid, "SIGKILL"); } catch {} try { dev.kill("SIGKILL"); } catch {} mock.close(); try { fs.unlinkSync(root + ".dev.vars"); } catch {} };
process.on("exit", cleanup);

const base = `http://127.0.0.1:${WP}`;
let cookie = "";
async function api(path, method = "GET", body, headers = {}) {
  const r = await fetch(base + "/api" + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(method !== "GET" ? { "Content-Type": "application/json", "X-PB": "1" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get("set-cookie"); if (sc && sc.startsWith("pb_session=") && !sc.includes("Max-Age=0")) cookie = sc.split(";")[0];
  let j = {}; try { j = await r.json(); } catch {} return { status: r.status, j };
}
const mockState = async () => (await fetch(`http://127.0.0.1:${KP}/_state`)).json();
const quote = (tickers, bid, ask, size) => fetch(`http://127.0.0.1:${KP}/_quote`, { method: "POST", body: JSON.stringify({ tickers, bid, ask, size }) });
const coachSeen = async () => (await fetch(`${base}/__coach`).catch(() => null)) ;

try {
  const ready = await waitFor(async () => (await fetch(base + "/")).status === 200, 90000, 1000);
  ok("worker starts locally", !!ready, devLog.slice(-600));

  // ---- A. sign-in + CSRF
  ok("API refuses when signed out", (await api("/settings")).status === 401);
  ok("wrong password rejected", (await api("/login", "POST", { password: "nope" })).status === 401);
  ok("right password signs in", (await api("/login", "POST", { password: "pw-test" })).status === 200 && !!cookie);
  const noHeader = await fetch(base + "/api/emergency", { method: "POST", headers: { Cookie: cookie } });
  ok("state-changing call without X-PB header is refused (CSRF)", noHeader.status === 403);

  // ---- B. Kalshi connection (signature verified by the fake exchange)
  const bad = await api("/kalshi/connect", "POST", { keyId: "wrong-id", pem: mock.pem });
  ok("wrong key id is rejected by Kalshi and NOT saved", bad.status === 400 && (await api("/settings")).j.kalshiConnected === false, JSON.stringify(bad.j));
  const good = await api("/kalshi/connect", "POST", { keyId: mock.KEY_ID, pem: mock.pem });
  ok("Ed25519 key connects; signature accepted by exchange; balance read", good.status === 200 && good.j.keyKind === "ed25519" && good.j.balance === 100, JSON.stringify(good.j));
  const st = (await api("/settings")).j;
  ok("settings never expose the private key", st.kalshiConnected && !JSON.stringify(st).includes("PRIVATE KEY"));
  await api("/settings", "POST", { notifyEmail: "owner@example.com" });

  // ---- C. bots start OFF, bad config rejected
  ok("invalid bot rejected (unknown asset)", (await api("/bots", "POST", { name: "x", config: { strategy: "crypto", assets: ["BTC", "NOPE"] } })).status === 500 || (await api("/bots", "POST", { name: "x", config: { strategy: "crypto", assets: ["BTC", "NOPE"] } })).status === 400);
  const cfg = { strategy: "crypto", assets: ["BTC", "SOL", "XRP"], agreeCount: 3, stopLossOn: true, stopLoss: 2.5, timeDelaySec: 0, minRemainingSec: 120, tradeAmount: 5, maxPositions: 1, maxTradesPerHour: 4 };
  const bot1 = (await api("/bots", "POST", { name: "Bot One", config: cfg })).j.id;
  ok("new bot is OFF", (await api("/bots")).j.find((b) => b.id === bot1).enabled === false);

  // settlement bot on ETH (its contract closes 75s after the mock started)
  // a bot that never trades: it only makes the engine watch DOGE, whose contract closes early, to test that results are saved for every contract
  await api("/bots", "POST", { name: "DOGE watcher (never started)", config: { strategy: "crypto", assets: ["DOGE"], agreeCount: 1, tradeAsset: "DOGE" } });
  const bots2 = (await api("/bots", "POST", { name: "ETH settle bot", config: { strategy: "crypto", assets: ["ETH"], agreeCount: 1, timeDelaySec: 0, minRemainingSec: 15, tradeAmount: 5, stopLossOn: false, takeProfitOn: false } })).j.id;
  const T = (s) => `KX${s}15M-T1`;
  await quote([T("BTC"), T("SOL"), T("XRP"), T("ETH")], 0.83, 0.85);
  await api("/live"); // dashboard heartbeat wakes the engine
  await sleep(6000);
  ok("OFF bots place no orders", (await mockState()).orders.length === 0);

  // ---- D. start ETH bot (settlement scenario) and bot1
  await api(`/bots/${bots2}/start`, "POST");
  const ethOrder = await waitFor(async () => (await mockState()).orders.find((o) => o.ticker === T("ETH")), 40000);
  ok("ETH bot entered: YES bought as IOC at the ask", !!ethOrder && ethOrder.side === "bid" && ethOrder.price === "0.8500" && ethOrder.time_in_force === "immediate_or_cancel" && ethOrder.reduce_only === false, JSON.stringify(ethOrder));

  await api(`/bots/${bot1}/start`, "POST");
  const o1 = await waitFor(async () => (await mockState()).orders.find((o) => o.ticker === T("BTC") || o.ticker === T("SOL") || o.ticker === T("XRP")), 40000);
  ok("bot1 entered after 3-of-3 agreement + 85% price", !!o1 && o1.side === "bid" && Number(o1.count) === 5, JSON.stringify(o1));
  const pos1 = (await api("/positions")).j.open.find((p) => p.bot_id === bot1);
  ok("position recorded with entry probability + extremes", !!pos1 && pos1.outcome === "yes" && Math.abs(pos1.avg_entry - 0.85) < 1e-9 && pos1.entry_prob > 0.83 && pos1.fav_max !== null);
  await sleep(14000);
  ok("max 1 position: no second order from bot1", (await mockState()).orders.filter((o) => o.reduce_only === false && [T("BTC"), T("SOL"), T("XRP")].includes(o.ticker)).length === 1);

  // ---- E. stop loss using actual fills + fees
  await quote([T("BTC"), T("SOL"), T("XRP")], 0.30, 0.32);
  const closed1 = await waitFor(async () => (await api("/positions")).j.closed.find((p) => p.bot_id === bot1), 45000);
  ok("stop loss closes the position", !!closed1 && closed1.close_reason === "stop_loss", JSON.stringify(closed1));
  const exitOrder = (await mockState()).orders.find((o) => o.reduce_only === true && o.ticker === (closed1?.ticker));
  ok("closing order is reduce-only IOC selling YES at the bid", !!exitOrder && exitOrder.side === "ask" && exitOrder.price === "0.3000" && exitOrder.time_in_force === "immediate_or_cancel", JSON.stringify(exitOrder));
  ok("realized P/L = proceeds - cost - both fees (-2.95)", !!closed1 && Math.abs(closed1.realized_pnl - -2.95) < 0.011 && closed1.result === "loss", JSON.stringify(closed1));

  // ---- F. Stop and Close All with a duplicate bot
  await quote([T("BTC"), T("SOL"), T("XRP")], 0.83, 0.85);
  const dup = (await api(`/bots/${bot1}/duplicate`, "POST")).j.id;
  ok("duplicate starts OFF", (await api("/bots")).j.find((b) => b.id === dup).enabled === false);
  await api(`/bots/${dup}/start`, "POST");
  const dpos = await waitFor(async () => (await api("/positions")).j.open.find((p) => p.bot_id === dup), 40000);
  ok("duplicate bot entered", !!dpos);
  const sc = await api(`/bots/${dup}/stop-close`, "POST");
  ok("Stop and Close All turns the bot OFF immediately", sc.status === 200 && (await api("/bots")).j.find((b) => b.id === dup).enabled === false);
  const dclosed = await waitFor(async () => (await api("/positions")).j.closed.find((p) => p.bot_id === dup), 40000);
  ok("…and closes its position (manual_close)", !!dclosed && dclosed.close_reason === "manual_close", JSON.stringify(dclosed));
  const nOrders = (await mockState()).orders.length; await sleep(8000);
  ok("a stopped bot places no further orders", (await mockState()).orders.length === nOrders);

  // ---- H. settlement of the ETH contract (held to expiry, no forced close)
  await sleep(Math.max(0, 158000 - (Date.now() - startedAt)));
  await fetch(`http://127.0.0.1:${KP}/_settle`, { method: "POST", body: JSON.stringify({ ticker: T("ETH"), result: "yes" }) });
  await fetch(`http://127.0.0.1:${KP}/_settle`, { method: "POST", body: JSON.stringify({ ticker: T("DOGE"), result: "no" }) });
  const dogeSaved = await waitFor(async () => (await api("/chart/periods?asset=DOGE")).j.find((x) => x.ticker === T("DOGE") && x.result === "no"), 90000);
  ok("the final result is saved for a contract the bot never traded (so early exits and backtests can use it)", !!dogeSaved, JSON.stringify((await api("/chart/periods?asset=DOGE")).j));
  const settled = await waitFor(async () => (await api("/positions")).j.closed.find((p) => p.bot_id === bots2), 90000);
  ok("ETH position held to expiry and settled as a win", !!settled && settled.close_reason === "settled" && settled.result === "win" && Math.abs(settled.realized_pnl - 0.65) < 0.011 && settled.exit_prob === 1, JSON.stringify(settled));
  // the money placed on each side of the ETH contract was recorded from the trade feed and saved when it ended (the AI reads it)
  const flowRow = await waitFor(async () => {
    try {
      const out = JSON.parse(execSync(`npx wrangler d1 execute purple-bot-db --local --persist-to ${persist} --json --command "SELECT ticker, yes_dollars, no_dollars, minutes FROM contract_flow"`, { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString());
      return (out[0]?.results ?? []).find((r) => r.ticker === T("ETH")) ?? null;
    } catch { return null; }
  }, 60000, 3000);
  ok("the contract's money totals (YES $6.47, NO $10.60 in the fake exchange's trades) were saved when it ended, minute by minute", !!flowRow && Math.abs(flowRow.yes_dollars - 6.47) < 0.011 && Math.abs(flowRow.no_dollars - 10.6) < 0.011 && JSON.parse(flowRow.minutes).length >= 2, JSON.stringify(flowRow));
  // settled contracts are counted into the history the edge rule learns from (once each)
  const calib = await waitFor(async () => { const r = (await api("/calibration?asset=ETH")).j; return r.contractsCounted >= 1 && r.rows?.length ? r : null; }, 90000, 3000);
  ok("a settled contract is counted into the edge history, with at least one price level", !!calib && calib.rows.reduce((t, x) => t + x.n, 0) >= 1, JSON.stringify(calib).slice(0, 300));

  // ---- G. emergency shutdown
  const dup2 = (await api(`/bots/${bot1}/duplicate`, "POST")).j.id;
  await api(`/bots/${dup2}/start`, "POST");
  await waitFor(async () => (await api("/positions")).j.open.find((p) => p.bot_id === dup2), 40000);
  const em = await api("/emergency", "POST");
  ok("emergency shutdown turns ALL bots off", em.status === 200 && (await api("/bots")).j.every((b) => !b.enabled));
  const eclosed = await waitFor(async () => (await api("/positions")).j.closed.find((p) => p.bot_id === dup2), 40000);
  ok("…and closes open positions (emergency)", !!eclosed && eclosed.close_reason === "emergency", JSON.stringify(eclosed));

  // ---- I. performance, logs, emails, AI, chat, backtest
  const perf = (await api("/performance")).j;
  ok("performance counts closed trades and extremes", perf.trades >= 4 && perf.byAsset.length >= 1 && perf.wins >= 1 && perf.losses >= 1, JSON.stringify(perf).slice(0, 300));
  const logs = (await api("/logs?limit=300")).j;
  ok("control events + orders are logged", logs.some((l) => l.kind === "control" && /START BOT/.test(l.message)) && logs.some((l) => l.kind === "order" && /ENTERED/.test(l.message)) && logs.some((l) => /EMERGENCY/.test(l.message)));
  ok("signal reasons recorded (why entered / skipped)", logs.some((l) => l.kind === "signal"));
  const ov = await api("/analyze", "POST");
  ok("daily overview (today so far) runs on demand, sends the day's measured data, and keeps the AI's real answer", ov.status === 200 && ov.j.ai === true && /^Overview for today so far/.test(ov.j.text) && /\[has:blockedBy,stopLossTakeProfitHindsight,reliability,byEntryHour,earlyExits,moneyFlow,rules\]/.test(ov.j.text), JSON.stringify(ov.j).slice(0, 300));
  const analyses = (await api("/analyses")).j;
  ok("the overview is saved and listed", analyses.length >= 1 && /MOCK AI ANSWER/.test(analyses[0].text));
  ok("the overview can't be spammed", (await api("/analyze", "POST")).status === 429);
  const hourlyBot = (await api("/bots", "POST", { name: "old hourly", config: { strategy: "crypto", notify: "hourly" } })).j.id;
  ok("a bot saved with the old 'hourly' email choice becomes 'daily'", (await api("/bots")).j.find((b) => b.id === hourlyBot).config.notify === "daily");
  const chat = await api("/chat", "POST", { message: "Why was the last trade a loss?", botId: bot1 });
  ok("AI chat answers via the coach worker and is saved", chat.status === 200 && chat.j.answer === "MOCK AI ANSWER" && (await api(`/chat/${chat.j.convId}`)).j.length === 2, JSON.stringify(chat.j));
  await api("/bots", "POST", { name: "Metals check (never started)", config: { strategy: "metals" } }); // a metals bot exists, so the skipped-because-they-disagreed estimate is built and sent
  const chatData = await api("/chat", "POST", { message: "ECHO_DATA what does the stop loss do?" });
  ok("chat receives the strategy data (hindsight, blocked reasons, entry hours) and the recent trades", chatData.status === 200 && /\[has:strategyStats,stopLossTakeProfitHindsight,blockedBy,byEntryHour,moneyFlow,recentTrades,modelReport,tradeFiles,latestDailyOverview,missedMetals,tradeSeries,rules,tradeDetail,botRules,tradeBotName\]/.test(chatData.j.answer) && Number((chatData.j.answer.match(/trades:(\d+)/) || [])[1]) >= 4, chatData.j.answer);
  await api(`/chat/${chatData.j.convId}`, "DELETE");
  const chatPrice = await api("/chat", "POST", { message: "ECHO_DATA which price levels are expensive?" });
  ok("a question about prices also gets the price-versus-probability table (other questions do not, to save AI usage)", chatPrice.status === 200 && /priceVsProbability/.test(chatPrice.j.answer), chatPrice.j.answer);
  await api(`/chat/${chatPrice.j.convId}`, "DELETE");
  const chatAll = await api("/chat", "POST", { message: "ECHO_DATA what happened today?" });
  const chatNamed = await api("/chat", "POST", { message: "ECHO_DATA what happened today on Bot One?" });
  ok("the AI is given every bot's rules in plain sentences, and each recent trade names its bot", /botRules/.test(chatAll.j.answer) && /tradeBotName/.test(chatAll.j.answer), chatAll.j.answer);
  ok("pasting a bot's name into a question focuses the AI on that bot only", /bots:1$/.test(chatNamed.j.answer) && !/bots:1$/.test(chatAll.j.answer), chatNamed.j.answer + " | " + chatAll.j.answer);
  await api(`/chat/${chatAll.j.convId}`, "DELETE");
  await api(`/chat/${chatNamed.j.convId}`, "DELETE");
  const chatFail = await api("/chat", "POST", { message: "FAIL_AI please", botId: bot1 });
  ok("the coach's apology reply is treated as a failure, not shown as an answer", chatFail.status === 200 && /couldn't reach the AI/.test(chatFail.j.answer) && !/having trouble connecting/.test(chatFail.j.answer), JSON.stringify(chatFail.j));
  await api(`/chat/${chatFail.j.convId}`, "DELETE");
  const del = await api(`/chat/${chat.j.convId}`, "DELETE");
  ok("conversation can be deleted", del.status === 200 && (await api("/chat")).j.length === 0);
  const bt = await api("/backtest", "POST", { botId: bot1, fromTs: Date.now() - 86400000, toTs: Date.now() + 3600000, variants: [{ label: "85%", overrides: { probThreshold: 0.85 } }] });
  ok("backtest runs on recorded data, saved separately, no live orders", bt.status === 200 && bt.j.reports.length === 2 && (await api("/backtests")).j.length === 1);
  const btBotName = (await api("/bots")).j.find((x) => x.id === bot1).name;
  const btChat = await api("/chat", "POST", { message: "ECHO_DATA I just upgraded your memory check again to see if you can compare back test versus live trades for " + btBotName });
  ok("the AI is given the backtest and the real trades of the same dates when the question says back test", btChat.status === 200 && String(btChat.j.answer).includes("backtestVsLive"), JSON.stringify(btChat.j));
  const filt = (await api(`/chart/periods?asset=BTC&bot=${bot1}`)).j;
  const btcRow = filt.find((x) => x.ticker === T("BTC"));
  ok("contract list says how the chosen bot did (trades, open trades, profit/loss) for the Winners / Losers / No trade filter", !!btcRow && btcRow.trades >= 1 && typeof btcRow.pnl === "number" && typeof btcRow.open_trades === "number", JSON.stringify(btcRow));
  ok("a bot that never traded shows no trades on that contract", (await api(`/chart/periods?asset=BTC&bot=${hourlyBot}`)).j.find((x) => x.ticker === T("BTC"))?.trades === 0);
  const markets = (await api("/chart/periods?asset=BTC")).j;
  const chart = markets.length ? (await api(`/chart?ticker=${encodeURIComponent(markets[0].ticker)}`)).j : null;
  ok("probability observations were saved to D1 and are chartable", !!chart && chart.points.length > 0 && chart.points.every((p) => p.yes > 0 && p.yes < 1), JSON.stringify(chart).slice(0, 200));

  // ---- K. quiet markets: no price messages for 45s, a bot started now must still enter
  await quote([T("BTC"), T("SOL"), T("XRP")], 0.83, 0.85);
  await fetch(`http://127.0.0.1:${KP}/_quiet`, { method: "POST", body: JSON.stringify({ on: true }) });
  for (let i = 0; i < 9; i++) { await api("/live"); await sleep(5000); } // keeps the engine awake; the exchange sends nothing
  const quietBot = (await api(`/bots/${bot1}/duplicate`, "POST")).j.id;
  await api(`/bots/${quietBot}/start`, "POST");
  const quietPos = await waitFor(async () => (await api("/positions")).j.open.find((p) => p.bot_id === quietBot), 40000);
  ok("quiet markets (no price updates for 45s) still enter once all criteria are met", !!quietPos);
  await api(`/bots/${quietBot}/stop-close`, "POST");
  await waitFor(async () => (await api("/positions")).j.closed.find((p) => p.bot_id === quietBot), 40000);
  await fetch(`http://127.0.0.1:${KP}/_quiet`, { method: "POST", body: JSON.stringify({ on: false }) });

  // ---- L. the chart note: why a bot took no trade on a contract
  await quote([T("BTC"), T("XRP")], 0.83, 0.85);
  await quote([T("SOL")], 0.30, 0.32); // SOL disagrees, so 3 of 3 can never agree
  const whyBot = (await api(`/bots/${bot1}/duplicate`, "POST")).j.id;
  await api(`/bots/${whyBot}/start`, "POST");
  const whyData = await waitFor(async () => { const r = (await api(`/chart?ticker=${encodeURIComponent(T("BTC"))}&bot=${whyBot}`)).j; return r.why && r.why.samples >= 3 ? r : null; }, 40000);
  ok("chart explains why no trade was taken (agreement)", !!whyData && whyData.why.top[0].code === "agreement" && /agree/.test(whyData.why.top[0].text) && whyData.why.top[0].pct >= 90, JSON.stringify(whyData?.why));
  const chk = (c, k) => c && c.find((x) => x.key === k);
  ok("the checklist shows the requirement that fails right now (assets do not agree) and the ones that pass", !!whyData && chk(whyData.checks, "agree")?.ok === false && chk(whyData.checks, "probMin")?.ok === true, JSON.stringify(whyData?.checks));
  // now let SOL agree: the bot enters, and the note keeps only what held it back BEFORE the entry
  await quote([T("SOL")], 0.83, 0.85);
  const whyPos = await waitFor(async () => (await api("/positions")).j.open.find((p) => p.bot_id === whyBot), 40000);
  ok("the bot entered as soon as the agreement held", !!whyPos);
  await sleep(12000);
  const after = (await api(`/chart?ticker=${encodeURIComponent(T("BTC"))}&bot=${whyBot}`)).j;
  ok("after entry, the note still explains the wait and does not fill up with 'position open' reasons", after.trades.length >= 1 && after.why.top[0].code === "agreement" && after.why.top.every((x) => x.code !== "risk" && x.code !== "ok"), JSON.stringify(after.why));
  ok("after the entry the checklist is frozen as it was at the entry (everything green, risk limits passed)", !!after.checks && after.checks.every((c) => c.ok === true), JSON.stringify(after.checks));
  // the chart's entry-minimum line: saved per contract from the setting in use while the contract ran
  const chartUrl = `/chart?ticker=${encodeURIComponent(T("BTC"))}&bot=${whyBot}`;
  const s1 = (await api(chartUrl)).j.settings;
  ok("chart reports the bot's probability minimum and Time Delay for the contract (80%, 0s)", !!s1 && Math.abs(s1.probMin - 0.8) < 1e-9 && s1.delaySec === 0, JSON.stringify(s1));
  await api(`/bots/${whyBot}`, "PUT", { name: "Bot One (copy)", config: { ...cfg, probThreshold: 0.82, timeDelaySec: 120 } });
  const s2 = await waitFor(async () => { const r = (await api(chartUrl)).j.settings; return r && Math.abs(r.probMin - 0.82) < 1e-9 && r.delaySec === 120 ? r : null; }, 30000);
  ok("changing the settings moves both lines on the contract they apply to (82%, 120s)", !!s2);
  ok("a bot that never ran on the contract has no line", (await api(`/chart?ticker=${encodeURIComponent(T("BTC"))}&bot=${hourlyBot}`)).j.settings === null);
  await api(`/bots/${whyBot}/stop-close`, "POST");
  await waitFor(async () => (await api("/positions")).j.closed.find((p) => p.bot_id === whyBot), 40000);
  ok("no note is returned when no bot is picked", (await api(`/chart?ticker=${encodeURIComponent(T("BTC"))}`)).j.why === null);
  await quote([T("BTC"), T("SOL"), T("XRP")], 0.83, 0.85);

  // ---- L2. order flow: money on each side as support for entering (user-chosen time frame and ratio)
  const flowBot = (await api(`/bots/${bot1}/duplicate`, "POST")).j.id;
  const flowSave = await api(`/bots/${flowBot}`, "PUT", { name: "Flow bot", config: { ...cfg, flowOn: true, flowWindowMin: 0, flowRatio: 3 } });
  ok("order flow settings save (on, whole contract, ratio 3)", flowSave.status === 200, JSON.stringify(flowSave.j).slice(0, 200));
  ok("a ratio under 1 is refused", (await api(`/bots/${flowBot}`, "PUT", { name: "Flow bot", config: { ...cfg, flowOn: true, flowRatio: 0.5 } })).status >= 400);
  await api(`/bots/${flowBot}/start`, "POST");
  const flowUrl = `/chart?ticker=${encodeURIComponent(T("BTC"))}&bot=${flowBot}`;
  const flowLine = (r) => r?.checks?.find((c) => c.key === "flow");
  // the contract already has $6.47 on YES and $10.60 on NO (the fake exchange's trade list): not enough support yet
  const flowRed = await waitFor(async () => { const r = (await api(flowUrl)).j; return flowLine(r)?.ok === false && /\$\d/.test(flowLine(r).text) ? r : null; }, 60000);
  ok("with too little money on YES the checklist shows the order-flow line red, with the dollars", !!flowRed && /\$6 on YES vs \$11 on NO/.test(flowLine(flowRed).text), JSON.stringify(flowLine(flowRed)));
  ok("and the bot has not traded", !(await api("/positions")).j.open.find((p) => p.bot_id === flowBot));
  // a big YES trade arrives on the live trade channel: the running total updates and the bot enters
  await fetch(`http://127.0.0.1:${KP}/_trade`, { method: "POST", body: JSON.stringify({ tickers: [T("BTC")], side: "yes", count: 150, yes: 0.85 }) });
  const flowPos = await waitFor(async () => (await api("/positions")).j.open.find((p) => p.bot_id === flowBot), 40000);
  ok("after a large YES trade the ratio is met and the bot enters", !!flowPos);
  await sleep(11000);
  const flowAfter = (await api(flowUrl)).j;
  ok("after entry the checklist is frozen with the order-flow line green", flowLine(flowAfter)?.ok === true, JSON.stringify(flowLine(flowAfter)));
  await api(`/bots/${flowBot}/stop-close`, "POST");
  await waitFor(async () => (await api("/positions")).j.closed.find((p) => p.bot_id === flowBot), 40000);
  await quote([T("BTC"), T("SOL"), T("XRP")], 0.83, 0.85);

  // ---- L3. no-trade window: a window around the current Eastern time blocks entries; the checklist says so
  const etNow = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date());
  const etMin = Number(etNow.find((p) => p.type === "hour").value) * 60 + Number(etNow.find((p) => p.type === "minute").value);
  const hhmm = (m) => { const x = ((m % 1440) + 1440) % 1440; return `${String(Math.floor(x / 60)).padStart(2, "0")}:${String(x % 60).padStart(2, "0")}`; };
  const winBot = (await api(`/bots/${bot1}/duplicate`, "POST")).j.id;
  const winSave = await api(`/bots/${winBot}`, "PUT", { name: "Window bot", config: { ...cfg, noTradeWindows: [{ start: hhmm(etMin - 90), end: hhmm(etMin + 90) }] } });
  ok("no-trade window settings save", winSave.status === 200 && (await api("/bots")).j.find((b) => b.id === winBot)?.config?.noTradeWindows?.length === 1, JSON.stringify(winSave.j).slice(0, 200));
  ok("a window with the same start and end is refused", (await api(`/bots/${winBot}`, "PUT", { name: "Window bot", config: { ...cfg, noTradeWindows: [{ start: "10:00", end: "10:00" }] } })).status >= 400);
  await api(`/bots/${winBot}/start`, "POST");
  const winChecks = await waitFor(async () => { const r = (await api(`/chart?ticker=${encodeURIComponent(T("BTC"))}&bot=${winBot}`)).j; const w = r.checks?.find((c) => c.key === "window"); return w && w.ok === false ? r : null; }, 60000);
  ok("inside a no-trade window the checklist shows it red and the bot takes no trade", !!winChecks && !(await api("/positions")).j.open.find((p) => p.bot_id === winBot), JSON.stringify(winChecks?.checks?.[0]));
  await api(`/bots/${winBot}/stop`, "POST");
  // low-probability side: saves with a range under 50%, is refused with a favorite-style range
  const lowSave = await api(`/bots/${winBot}`, "PUT", { name: "Low side bot", config: { ...cfg, betSide: "underdog", probThreshold: 0.03, probMax: 0.07 } });
  const lowBotCfg = (await api("/bots")).j.find((b) => b.id === winBot)?.config;
  ok("a bot can be saved to buy the low-probability side with a 3% to 7% range", lowSave.status === 200 && lowBotCfg?.betSide === "underdog" && Math.abs(lowBotCfg.probThreshold - 0.03) < 1e-9 && Math.abs(lowBotCfg.probMax - 0.07) < 1e-9, JSON.stringify(lowBotCfg));

  // ---- L4. edge rule: buys when the history behind the price says the price is wrong by enough, and shows its checklist
  const edgeBot = (await api(`/bots/${bot1}/duplicate`, "POST")).j.id;
  const edgeSave = await api(`/bots/${edgeBot}`, "PUT", { name: "Edge bot", config: { ...cfg, betSide: "either", probThreshold: 0, probMax: 1, assets: ["BTC"], tradeAsset: "BTC", agreeCount: 0, minEdge: 0.03, edgeMinSamples: 100 } });
  ok("an edge bot saves with a single asset", edgeSave.status === 200 && (await api("/bots")).j.find((b) => b.id === edgeBot)?.config?.minEdge === 0.03, JSON.stringify(edgeSave.j));
  const edgeUrl = `/chart?ticker=${encodeURIComponent(T("BTC"))}&bot=${edgeBot}`;
  await api(`/bots/${edgeBot}/start`, "POST");
  const noHistory = await waitFor(async () => { const r = (await api(edgeUrl)).j; const h = r.checks?.find((c) => c.key === "history"); return h && h.ok === false ? r : null; }, 60000);
  ok("with no history behind the price the edge bot does not trade and its checklist says how many contracts it has", !!noHistory && !(await api("/positions")).j.open.find((p) => p.bot_id === edgeBot), JSON.stringify(noHistory?.checks?.[2]));
  // 1,000 contracts priced like BTC now (84% YES, about an hour left) where 99% settled YES: the history says YES is under-priced
  execSync(`npx wrangler d1 execute purple-bot-db --local --persist-to ${persist} --command "INSERT OR REPLACE INTO calibration (asset, minute_left, bucket, n, yes_wins) VALUES ('BTC',14,33,500,495),('BTC',13,33,500,495)"`, { cwd: root, stdio: "ignore" });
  const edgePos = await waitFor(async () => (await api("/positions")).j.open.find((p) => p.bot_id === edgeBot), 120000, 3000);
  ok("once the history shows an edge, the edge bot buys YES", !!edgePos && edgePos.outcome === "yes", JSON.stringify(edgePos));
  await sleep(11000);
  const edgeAfter = (await api(edgeUrl)).j;
  ok("the edge bot's checklist at entry shows the history and the edge as passed", edgeAfter.checks?.find((c) => c.key === "history")?.ok === true && edgeAfter.checks?.find((c) => c.key === "edge")?.ok === true, JSON.stringify(edgeAfter.checks?.slice(0, 4)));
  await api(`/bots/${edgeBot}/stop-close`, "POST");
  await waitFor(async () => (await api("/positions")).j.closed.find((p) => p.bot_id === edgeBot), 40000);
  await quote([T("BTC"), T("SOL"), T("XRP")], 0.83, 0.85);

  // ---- L5. load past contracts from Kalshi's 1-minute history into the edge history (gold, then silver, then Bitcoin)
  const hStart = await api("/history/start", "POST", { days: 7 });
  ok("loading past contracts starts", hStart.status === 200 && hStart.j.ok === true, JSON.stringify(hStart.j));
  ok("a second load cannot start while one is running", (await api("/history/start", "POST", { days: 7 })).status === 409);
  const hDone = await waitFor(async () => { const r = (await api("/history")).j.job; return r && r.status !== "running" ? r : null; }, 240000, 4000);
  ok("the load finishes: 3 past contracts for each of gold, silver and Bitcoin were counted", !!hDone && hDone.status === "done" && hDone.counted === 9, JSON.stringify(hDone));
  const gold = (await api("/calibration?asset=GOLD")).j;
  ok("gold's history now holds those contracts: one count per minute (15 each) at the right price levels", gold.contractsCounted >= 3 && gold.rows.reduce((t, x) => t + x.n, 0) >= 45, JSON.stringify(gold).slice(0, 300));
  const again = await api("/history/start", "POST", { days: 7 });
  const againDone = await waitFor(async () => { const r = (await api("/history")).j.job; return r && r.status !== "running" ? r : null; }, 240000, 4000);
  ok("loading again counts nothing twice (all 9 are skipped as already known)", again.status === 200 && !!againDone && againDone.counted === 0 && againDone.skipped === 9, JSON.stringify(againDone));

  // ---- H2. time-of-day view
  const hrs = (await api("/hours?days=7")).j;
  ok("time-of-day view: 24 hours, counts every recorded contract and trade", hrs.hours?.length === 24 && hrs.contracts >= 1 && hrs.trades >= 4 && hrs.hours.reduce((s, x) => s + x.trades, 0) === hrs.trades, JSON.stringify(hrs).slice(0, 300));
  ok("time-of-day view can be limited to one asset", (await api("/hours?days=7&asset=ETH")).j.asset === "ETH");

  // ---- I2. account + per-bot profit/loss summaries
  const acctSum = (await api("/account")).j;
  const perfAll = (await api("/performance")).j;
  ok("account summary: all-time P/L and trade count match the performance numbers", acctSum.all.trades === perfAll.trades && Math.abs(acctSum.all.pnl - perfAll.pnl) < 0.011 && acctSum.limits.dailyLossLimit > 0, JSON.stringify(acctSum).slice(0, 300));
  const botSum = (await api(`/bots/${bot1}/summary`)).j;
  ok("per-bot summary returns that bot's own numbers and trades", botSum.bot?.id === bot1 && botSum.all.trades >= 1 && botSum.closed.every((p) => p.bot_id === bot1), JSON.stringify(botSum).slice(0, 300));
  const etToday = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const rToday = (await api(`/account?from=${etToday}&to=${etToday}`)).j;
  ok("a custom date range for today gives the same numbers as Today", !!rToday.range && rToday.range.trades === rToday.today.trades && Math.abs(rToday.range.pnl - rToday.today.pnl) < 0.011, JSON.stringify({ range: rToday.range, today: rToday.today }));
  const rWide = (await api("/account?from=2000-01-01&to=2100-01-01")).j;
  ok("a range covering every day gives the same numbers as All time", !!rWide.range && rWide.range.trades === rWide.all.trades && Math.abs(rWide.range.pnl - rWide.all.pnl) < 0.011);
  ok("a range in the past with no trades shows zero, and a From after the To is ignored", (await api("/account?from=2000-01-01&to=2000-01-31")).j.range?.trades === 0 && (await api(`/account?from=${etToday}&to=2000-01-01`)).j.range === null && (await api("/account")).j.range === null);
  const botRange = (await api(`/bots/${bot1}/summary?from=2000-01-01&to=2100-01-01`)).j;
  ok("a bot's own page takes the date range too (its own trades only)", !!botRange.range && botRange.range.trades === botSum.all.trades, JSON.stringify(botRange.range));
  const botsR = (await api("/bots?from=2000-01-01&to=2100-01-01")).j;
  ok("the bot list carries each bot's profit/loss for the chosen dates (none without dates)", botsR.length > 0 && botsR.every((b) => b.range && typeof b.range.pnl === "number") && (await api("/bots")).j.every((b) => b.range === null));
  const posBot = (await api(`/positions?limit=100&bot=${bot1}`)).j;
  ok("the positions list can be limited to one bot", posBot.closed.length > 0 && posBot.closed.every((p) => p.bot_id === bot1) && posBot.open.every((p) => p.bot_id === bot1));
  ok("the time-of-day trade numbers can be limited to one bot", (await api(`/hours?days=30&bot=${bot1}`)).j.trades === botSum.all.trades);
  const wkAll = (await api("/schedule")).j.week;
  ok("the weekly schedule lists each asset a bot trades, with the runs Kalshi had contracts open", Array.isArray(wkAll) && wkAll.length > 0 && wkAll.every((x) => x.runs === null || Array.isArray(x.runs)) && wkAll.some((x) => x.runs && x.runs.length > 0 && x.runs[0].to > x.runs[0].from), JSON.stringify(wkAll).slice(0, 300));
  ok("per-bot totals add up to the account total", Math.abs(((await api("/bots")).j.reduce((s, b) => s + b.perf.pnl, 0)) - acctSum.all.pnl) < 0.011);

  // ---- I3. the real dashboard page in a real browser: account card, tap into a bot
  try {
    const { createRequire } = await import("node:module");
    const { chromium } = createRequire(import.meta.url)("playwright");
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(base + "/");
    await page.fill("#pw", "pw-test");
    await page.click("#pwEye");
    ok("eye icon shows the typed password", (await page.getAttribute("#pw", "type")) === "text");
    await page.click("#loginBtn");
    await page.waitForSelector("text=Account", { timeout: 15000 });
    await page.waitForSelector("text=Closed trades: profit/loss after fees", { timeout: 15000 });
    await page.waitForSelector("button.link", { timeout: 15000 });
    ok("the bot names on the Dashboard are underlined so they stand out as tappable", (await page.locator("button.link").first().evaluate((e) => getComputedStyle(e).textDecorationLine)).includes("underline"));
    // the date picker: choose From and To and the profit/loss for those days appears under it
    await page.locator("input[type=date]").nth(0).fill("2000-01-01");
    await page.locator("input[type=date]").nth(1).fill("2100-01-01");
    await page.waitForSelector("text=2000-01-01 to 2100-01-01", { timeout: 15000 });
    const rangeText = await page.locator("#main").textContent();
    ok("the Dashboard date picker shows the profit/loss, trades, wins and losses and win rate for the chosen days", ["Profit/loss", "Trades", "Wins / losses", "Win rate"].every((t) => rangeText.includes(t)));
    await page.waitForSelector("text=after fees (", { timeout: 15000 });
    ok("each bot on the Dashboard shows its own profit/loss for the chosen dates", (await page.locator("#main").textContent()).includes("2000-01-01 to 2100-01-01: ") && (await page.locator("#main").textContent()).includes("after fees ("));
    await page.click("button:text-is('Clear')");
    ok("clearing the dates shows no hint text", !(await page.locator("#main").textContent()).includes("Pick a From date and a To date"));
    // the Dashboard redraws its tables every 5 seconds: the scroll position must survive that
    await page.evaluate(() => window.scrollTo(0, 250));
    const dashY0 = await page.evaluate(() => window.scrollY);
    await page.waitForTimeout(11000);
    const dashY1 = await page.evaluate(() => window.scrollY);
    ok("the Dashboard keeps its scroll position through its automatic redraws", dashY0 > 100 && Math.abs(dashY1 - dashY0) <= 3, JSON.stringify({ dashY0, dashY1 }));
    const tagBot = (await api("/bots", "POST", { name: "Tag demo bot", config: { strategy: "crypto", demo: true } })).j.id;
    await page.reload();
    await page.waitForSelector("button.link:text('Tag demo bot')", { timeout: 20000 });
    const tagRow = await page.locator("button.link:text('Tag demo bot')").locator("xpath=..").textContent();
    ok("a demo bot's row on the Dashboard shows a DEMO tag, and no bot is tagged REAL", tagRow.includes("DEMO") && !(await page.locator("#main").textContent()).includes("REAL"), tagRow);
    await api(`/bots/${tagBot}`, "DELETE");
    const dashText = await page.textContent("#main");
    ok("dashboard shows the Account card with balance and profit/loss", dashText.includes("Cash balance") && dashText.includes("All time"));
    // related numbers are grouped under headings, in a sensible order
    const order = ["Account value", "Open trades", "Closed trades: profit/loss after fees", "Results", "Daily limits (all bots)"].map((t) => dashText.indexOf(t));
    ok("dashboard groups related numbers under headings in order (value, open trades, closed trades, results, limits)", order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1])), JSON.stringify(order));
    const openGroup = dashText.slice(dashText.indexOf("Open trades"), dashText.indexOf("Closed trades: profit/loss after fees"));
    ok("the two open-trade numbers sit next to each other", openGroup.includes("Open now") && openGroup.includes("Profit/loss on open trades (if closed now)"));
    await page.screenshot({ path: "/tmp/claude-0/-home-user/82a96742-dc5a-5f59-b9da-e70bb4f29f5a/scratchpad/dash.png", fullPage: true });
    await page.waitForSelector("text=Trading hours, last 7 days (US Eastern)", { timeout: 20000 });
    const mkText = await page.locator("#main").textContent();
    ok("the Dashboard shows the week of trading hours instead of the 15-minute contract in Live markets", !(await page.locator("th:text-is('Contract')").count()) && !mkText.includes("closes ") && mkText.includes("Live markets"));
    ok("there is no Bots tab any more", (await page.locator("nav button:text-is('Bots')").count()) === 0);
    ok("each Dashboard bot card has Start and Stop buttons and the move arrows, and Stop and Close All is not there", (await page.locator("button:text-is('Start Bot')").count()) >= 1 && (await page.locator("button:text-is('Stop Bot')").count()) >= 1 && (await page.locator("button:text-is('▲')").count()) >= 1 && (await page.locator("button:text-is('Stop and Close All Positions')").count()) === 0 && (await page.locator("button:text-is('+ New bot')").count()) === 1);
    const arrowBoxes = await page.evaluate(() => { const u = [...document.querySelectorAll("button")].find((b) => b.textContent === "▲").getBoundingClientRect(); const d = [...document.querySelectorAll("button")].find((b) => b.textContent === "▼").getBoundingClientRect(); return { uTop: u.top, dTop: d.top, gap: d.left - u.right }; });
    ok("the up and down arrows sit side by side on one line", Math.abs(arrowBoxes.uTop - arrowBoxes.dTop) < 2 && arrowBoxes.gap >= 0 && arrowBoxes.gap < 20, JSON.stringify(arrowBoxes));
    const firstCard = page.locator("details.card").filter({ has: page.locator("button.link") }).first();
    await firstCard.locator("summary").evaluate((el) => el.click());
    ok("a Dashboard bot card folds away behind its arrow, leaving its name line", !(await firstCard.locator("text=Signal:").isVisible()) && (await firstCard.locator("button.link").isVisible()));
    await firstCard.locator("summary").evaluate((el) => el.click());
    ok("and opens again", await firstCard.locator("text=Signal:").isVisible());
    await page.click("button.link >> nth=0");
    await page.waitForSelector("text=Profit / loss — this bot only", { timeout: 15000 });
    ok("tapping a bot opens its own profit/loss page", true);
    const botPageText = await page.textContent("#main");
    ok("the bot's page has Stop and Close All, Edit, Duplicate and Delete, and its settings in plain sentences", ["Stop and Close All Positions", "Edit", "Duplicate", "Delete", "Settings", "• Real-money bot", "Only enters when the side it buys is priced between"].every((t) => botPageText.includes(t)), botPageText.slice(0, 300));
    await page.locator("summary:text('Completed trades')").evaluate((el) => el.click());
    ok("a section of the bot's page folds away behind its title", !(await page.locator("details.card:has(summary:text('Completed trades')) table").first().isVisible().catch(() => false)));
    await page.locator("summary:text('Completed trades')").evaluate((el) => el.click());
    await page.locator("button:text-is('Edit')").first().click();
    await page.waitForSelector(".card.editing", { timeout: 5000 });
    ok("while a bot is being edited its settings have the dark blue background", (await page.locator(".card.editing").count()) === 1);
    await page.locator("button:text-is('Cancel')").first().click();
    ok("the dark blue background goes away after Cancel", (await page.locator(".card.editing").count()) === 0);
    await page.screenshot({ path: "/tmp/claude-0/-home-user/82a96742-dc5a-5f59-b9da-e70bb4f29f5a/scratchpad/bot.png", fullPage: true });
    await page.reload();
    await page.waitForSelector("text=Profit / loss — this bot only", { timeout: 15000 });
    ok("refresh keeps you on the same bot page", true);
    await page.click("text=← Back to Dashboard");
    await page.click("nav >> text=Settings");
    await page.reload();
    await page.waitForSelector("text=Kalshi connection", { timeout: 15000 });
    ok("refresh keeps you on the Settings tab", true);
    await page.click("nav >> text=Charts");
    await page.waitForSelector("text=Volume behind this contract", { timeout: 25000 });
    const volText = await page.textContent("#main");
    ok("Charts tab shows the volume tables (summary and by minute, no block-trade row or share/gap line)", !volText.includes("Block trades") && !volText.includes("YES share of dollars") && !volText.includes("Gap =") && volText.includes("YES bets") && volText.includes("NO bets") && volText.includes("Total") && volText.includes("YES $ ÷ NO $") && volText.includes("Money ratio") && !volText.includes("Market YES prob.") && !volText.includes("Gap (pts)"), volText.slice(-400));
    ok("the Charts tab has a Copy name button for the selected bot", (await page.locator("button:text-is('Copy name')").count()) === 1);
    await page.click("button:text-is('Copy name')");
    await page.waitForSelector("button:text-is('Copied')", { timeout: 5000 }).catch(() => {});
    ok("pressing Copy name says Copied", (await page.locator("button:text-is('Copied')").count()) === 1);
    // Charts tab: choosing another asset loads that asset's own contract, and a refresh comes back to the same asset
    await page.click("nav >> text=Charts");
    await page.waitForSelector("text=Volume behind this contract", { timeout: 25000 });
    const periodValue = async () => page.locator("#main select").nth(3).inputValue();
    const fit = await page.evaluate(() => { const sel = document.querySelectorAll("#main select")[3]; const card = sel.closest(".card"); const a = sel.getBoundingClientRect(); const b = card.getBoundingClientRect(); return { selRight: Math.round(a.right), cardRight: Math.round(b.right), viewport: window.innerWidth }; });
    ok("the contract-period dropdown stays inside its card and the screen (it does not run off to the right)", fit.selRight <= fit.cardRight && fit.selRight <= fit.viewport, JSON.stringify(fit));
    await page.locator("#main select").nth(1).selectOption("ETH");
    await page.waitForFunction(() => document.querySelectorAll("#main select")[3]?.value === "KXETH15M-T1", null, { timeout: 15000 });
    await page.waitForFunction(() => document.querySelector("#main")?.textContent.includes("current probability range"), null, { timeout: 15000 }).catch(() => {});
    ok("a settled contract's chart says it ends at the settled result (dashed to the close)", (await page.textContent("#main")).includes("Dashed = settled YES at close"));
    ok("another asset's chart shows the selected bot's probability range lines (its current setting) too", (await page.textContent("#main")).includes("current probability range"), (await page.textContent("#main")).slice(0, 700));
    await page.locator("#main select").nth(1).selectOption("BTC");
    await page.waitForFunction(() => document.querySelectorAll("#main select")[3]?.value === "KXBTC15M-T1", null, { timeout: 15000 });
    ok("the Charts tab follows the selected asset (ETH loads the ETH contract, then BTC loads the BTC contract)", (await periodValue()) === "KXBTC15M-T1");
    // the countdown to the close sits right after YES / NO: minutes and seconds only, ticking every second
    const readClock = async () => page.evaluate(() => { const el = [...document.querySelectorAll("#main span")].find((s) => /^\d+:\d\d$/.test(s.textContent.trim())); if (!el) return null; const [m, s] = el.textContent.trim().split(":").map(Number); return m * 60 + s; });
    await page.waitForFunction(() => [...document.querySelectorAll("#main span")].some((s) => /^\d+:\d\d$/.test(s.textContent.trim())), null, { timeout: 20000 });
    const clock1 = await readClock();
    await page.waitForTimeout(2300);
    const clock2 = await readClock();
    ok("the countdown to the close shows minutes and seconds only and ticks down every second", clock1 > 0 && clock2 !== null && clock1 - clock2 >= 2 && clock1 - clock2 <= 3, JSON.stringify({ clock1, clock2 }));
    ok("the countdown is the span right after NO on the YES / NO line", await page.evaluate(() => { const spans = [...document.querySelectorAll("#main span")]; const i = spans.findIndex((s) => /^NO \d/.test(s.textContent.trim())); return i >= 0 && /^\d+:\d\d$/.test((spans[i + 1]?.textContent || "").trim()); }));
    await page.reload();
    await page.waitForSelector("text=Volume behind this contract", { timeout: 25000 });
    await page.waitForFunction(() => document.querySelectorAll("#main select")[3]?.value === "KXBTC15M-T1", null, { timeout: 15000 });
    ok("after a refresh the Charts tab comes back to the asset you last chose (BTC), not the running bot's default", (await page.locator("#main select").nth(1).inputValue()) === "BTC" && (await periodValue()) === "KXBTC15M-T1");
    // Time of day table: only your trades (wins, losses, win % and loss %, profit/loss); nothing about reversals
    await page.click("nav >> text=Trades");
    await page.waitForSelector("text=Time of day (US Eastern)", { timeout: 15000 });
    await page.selectOption("select >> nth=0", { index: 0 }).catch(() => {});
    const todCard = page.locator(".card:has(h2:text('Time of day (US Eastern)'))");
    await todCard.locator("select").first().selectOption("30");
    await todCard.locator("th:text('Win %')").first().waitFor({ timeout: 15000 });
    const todText = await todCard.textContent();
    // choosing a bot in "Performance for" limits every trade number on the page (hours table, open and completed trades) to that bot
    await page.locator("#main select").first().selectOption({ label: "Bot One" });
    await page.waitForSelector(`text=${botSum.all.trades} completed trades`, { timeout: 15000 });
    await page.waitForTimeout(800);
    const doneRows = await page.locator(".card:has(h2:text-is('Completed trades')) tbody tr").count();
    ok("choosing a bot on the Trades tab limits the hours table and the completed trades to that bot", doneRows === Math.min(100, botSum.all.trades), JSON.stringify({ doneRows, bot: botSum.all.trades }));
    ok("the completed trades table on the Trades tab has a Bot column showing the bot's name", (await page.locator(".card:has(h2:text-is('Completed trades')) th:text-is('Bot')").count()) === 1 && (await page.locator(".card:has(h2:text-is('Completed trades')) tbody tr td:nth-child(2)").first().textContent()) === "Bot One");
    await page.locator("#main select").first().selectOption({ index: 0 });
    await page.waitForTimeout(800);
    ok("time-of-day table shows only your trades: wins, losses, win %, loss %, P/L (no reversal columns)", ["Hour (ET)", "Trades", "Wins", "Losses", "Win %", "Loss %", "P/L"].every((t) => todText.includes(t)) && !todText.includes("Reached 80%") && !todText.includes("Then lost") && !todText.includes("reversals"), todText.slice(0, 250));
    ok("time-of-day table lists every hour of the day (24 rows), empty hours shown as 0 trades, a dash and $0.00", (await todCard.locator("tbody tr").count()) === 24 && (await todCard.locator("tbody tr").first().textContent()).includes("12 AM") && (await todCard.locator("tbody tr").last().textContent()).includes("11 PM"));
    // Edge report on the Trades tab: how often each price level won, with the edge of buying either side
    await page.waitForSelector("text=Edge report: price vs how often it won", { timeout: 15000 });
    const edgeCardBox = page.locator(".card:has(h2:text('Edge report'))");
    await edgeCardBox.locator("select").first().selectOption("ETH");
    await edgeCardBox.locator("th:text('Verdict')").first().waitFor({ timeout: 20000 });
    const evenText = await edgeCardBox.textContent();
    ok("the Edge report opens on a table of price vs how often YES won, with a verdict per price level (Even, YES cheap, YES expensive or Too few)", ["YES price", "Contracts", "YES won", "Gap (won", "Verdict"].every((t) => evenText.includes(t)) && /(Even|YES cheap|YES expensive|Too few)/.test(evenText));
    // sortable headings and the gap percentage column
    await edgeCardBox.locator("select").first().selectOption("GOLD");
    await edgeCardBox.locator("tbody tr").nth(1).waitFor({ timeout: 20000 });
    const priceCol = async () => edgeCardBox.locator("tbody tr td:first-child").allTextContents().then((t) => t.map((x) => parseFloat(x)));
    await edgeCardBox.locator("th:text('YES price')").click();
    const up = await priceCol();
    await edgeCardBox.locator("th:text('YES price')").click();
    const down = await priceCol();
    ok("the headings sort: first tap low to high, second tap high to low", up.length >= 2 && up.every((v, i) => i === 0 || v >= up[i - 1]) && down.every((v, i) => i === 0 || v <= down[i - 1]), JSON.stringify({ up: up.slice(0, 5), down: down.slice(0, 5) }));
    ok("the table has a Gap (% of price) column next to the gap in points", (await edgeCardBox.textContent()).includes("Gap (% of price)"));
    await edgeCardBox.locator("select").nth(2).selectOption("edge");
    await edgeCardBox.locator("th:text('Edge buying YES')").first().waitFor({ timeout: 20000 });
    ok("the Edge report has the Load past contracts button ", (await edgeCardBox.textContent()).includes("Load past contracts from Kalshi") && !(await edgeCardBox.textContent()).includes("Loads gold first"));
    ok("the other view shows the edge of buying YES or NO after fees", (await edgeCardBox.textContent()).includes("Edge buying NO"));
    // the choices survive a screen refresh
    await edgeCardBox.locator("select").first().selectOption("ETH");
    await page.reload();
    await page.click("nav >> text=Trades");
    await page.waitForSelector("text=Edge report: price vs how often it won", { timeout: 15000 });
    ok("the Edge report keeps its asset and view after the screen refreshes", (await edgeCardBox.locator("select").first().inputValue()) === "ETH" && (await edgeCardBox.locator("select").nth(2).inputValue()) === "edge");
    await edgeCardBox.locator("select").first().selectOption("GOLD");
    await edgeCardBox.locator("select").nth(2).selectOption("even");
    const wrapping = await page.evaluate(() => [...document.querySelectorAll("#main th, #main td")].filter((c) => getComputedStyle(c).whiteSpace !== "nowrap" && !c.classList.contains("wrap")).length);
    ok("no table cell is allowed to wrap its text onto a second line (Trades tab tables)", wrapping === 0, String(wrapping));
    // the AI tab's "Run overview" button needs two taps, so a stray tap cannot spend AI tokens
    await page.click("nav >> text=AI");
    const runOv = page.locator("button:text('Run overview for today so far')");
    await runOv.waitFor({ timeout: 15000 });
    await page.click("summary:text('Daily overview')");
    ok("the Daily overview folds away behind its arrow", !(await runOv.isVisible()));
    await page.click("summary:text('Daily overview')");
    ok("and opens again", await runOv.isVisible());
    await runOv.click();
    const armedText = await page.locator("button:text('Tap again to run it')").count();
    ok("the Run overview button asks for a second tap instead of running at once", armedText === 1);
    await page.waitForTimeout(5600);
    ok("the Run overview button goes back to normal if it is not tapped a second time", (await page.locator("button:text('Run overview for today so far')").count()) === 1 && (await page.locator("button:text('Tap again to run it')").count()) === 0);
    // demo is decided only on the bot (its Demo checkbox): there is no Real / Demo switch at the top of the app
    ok("there is no Real / Demo switch in the header: demo is decided only by each bot's Demo checkbox", (await page.locator("#modeReal").count()) === 0 && (await page.locator("#modeDemo").count()) === 0 && (await page.locator("#demoBar").count()) === 0);
    await page.click("nav >> text=Trades");
    await page.waitForSelector("text=Edge report: price vs how often it won", { timeout: 15000 });
    // the asset choice changes the table: each asset shows only its own trades
    const tradeSum = async () => page.evaluate(() => { const card = [...document.querySelectorAll(".card")].find((c) => c.querySelector("h2")?.textContent.includes("Time of day")); return [...card.querySelectorAll("tbody tr")].reduce((s, r) => s + Number(r.children[1].textContent), 0); });
    const pick = async (a) => { await todCard.locator("select").nth(1).selectOption(a); await page.waitForTimeout(1500); return tradeSum(); };
    const allTrades = await pick("");
    const btcTrades = await pick("BTC");
    const ethTrades = await pick("ETH");
    const dogeTrades = await pick("DOGE");
    ok("the time-of-day table follows the selected asset (all, BTC, ETH and DOGE show different, matching trade counts)", allTrades >= btcTrades + ethTrades && btcTrades >= 1 && ethTrades >= 1 && btcTrades !== ethTrades && dogeTrades === 0, JSON.stringify({ allTrades, btcTrades, ethTrades, dogeTrades }));
    // AI chat list: white links, five per page, and only the opened chat shows (right under its own link)
    for (let i = 1; i <= 7; i++) await api("/chat", "POST", { message: `Page test chat ${i}` });
    const multi = (await api("/chat", "POST", { message: "Multi question one" })).j.convId;
    await api("/chat", "POST", { convId: multi, message: "Multi question two" });
    await api("/chat", "POST", { convId: multi, message: "Multi question three" });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.click("nav >> text=AI");
    await page.waitForSelector("a.chatlink", { timeout: 15000 });
    ok("AI chat list shows five links per page with a page control", (await page.locator("a.chatlink").count()) === 5 && (await page.textContent("#main")).includes("Page 1 of 2"));
    ok("chat links are white in dark mode", (await page.locator("a.chatlink").first().evaluate((el) => getComputedStyle(el).color)) === "rgb(255, 255, 255)");
    await page.click("text=Older ›");
    ok("the next page shows the remaining links", (await page.locator("a.chatlink").count()) >= 1 && (await page.textContent("#main")).includes("Page 2 of 2"));
    await page.click("text=‹ Newer");
    await page.locator("a.chatlink").nth(1).click();
    await page.waitForSelector(".msg.user", { timeout: 15000 });
    const placement = await page.evaluate(() => { const msgs = document.querySelectorAll(".msg.user"); const links = [...document.querySelectorAll("a.chatlink")]; return { users: msgs.length, linksAllAbove: links.length === 5 && links.every((a) => !!(a.compareDocumentPosition(msgs[0]) & Node.DOCUMENT_POSITION_FOLLOWING)) }; });
    ok("opening a chat shows only that chat, below the list of links", placement.users === 1 && placement.linksAllAbove, JSON.stringify(placement));
    // a conversation with several questions is shown one question-and-answer at a time, newest first, with Previous / Next
    await page.locator("a.chatlink").nth(0).click();
    await page.waitForSelector("text=Question 3 of 3", { timeout: 15000 });
    ok("a chat with three questions opens on the newest one, alone", (await page.locator(".msg.user").count()) === 1 && (await page.locator(".msg.user").first().textContent()) === "Multi question three");
    await page.click("text=‹ Previous");
    await page.waitForSelector("text=Question 2 of 3", { timeout: 15000 });
    ok("Previous shows the one before it, still alone", (await page.locator(".msg.user").count()) === 1 && (await page.locator(".msg.user").first().textContent()) === "Multi question two");
    // bot form: the edge rule hides the fields it does not use, and the range rule hides the edge fields
    await page.click("nav >> text=Dashboard");
    await page.waitForSelector("button.link", { timeout: 15000 });
    await page.click("button.link >> nth=0");
    await page.locator("button:text-is('Edit')").first().click();
    await page.waitForSelector("label:text-is('Side to bet')", { state: "attached", timeout: 15000 });
    await page.evaluate(() => document.querySelectorAll("details.sec").forEach((d) => (d.open = true)));
    const vis = async (t) => page.locator(`label:text-is('${t}')`).first().isVisible();
    const all = { entryRule: await page.locator("label:text-is('Entry rule')").count(), side: await vis("Side to bet"), prob: await vis("Probability range (%)"), agree: await vis("Assets that must agree (0 = do not check)"), money: await vis("Use money on each side"), edge: await vis("Minimum edge (cents, 0 = off)"), samples: await vis("Past contracts needed") };
    const sideOptions = await page.locator("label:text-is('Side to bet')").locator("..").locator("select").evaluate((sel) => [...sel.options].map((o) => o.text));
    ok("every setting is on the one bot form: no Entry rule choice, the Edge settings sit beside the Probability ones, and Side to bet has High, Low and Either", all.entryRule === 0 && all.side && all.prob && all.agree && all.money && all.edge && all.samples && sideOptions.length === 3 && sideOptions[0] === "High probability" && sideOptions[1] === "Low probability" && /^Either/.test(sideOptions[2]), JSON.stringify({ all, sideOptions }));
    // one New bot button; any asset from a single list: metals first (A to Z), then cryptocurrencies (A to Z); agreement is a number, 0 = off
    await page.click("nav >> text=Dashboard");
    await page.waitForSelector("button:text-is('▲')", { timeout: 15000 });
    ok("each bot has Move up and Move down arrows, and the first bot's up arrow is greyed out", (await page.locator("button:text-is('▲')").count()) >= 1 && (await page.locator("button:text-is('▲')").first().isDisabled()) && (await page.locator("button:text-is('▼')").count()) === (await page.locator("button:text-is('▲')").count()));
    ok("there is one New bot button (no separate crypto and metals buttons)", (await page.locator("button:text-is('+ New bot')").count()) === 1 && (await page.locator("button:text('New crypto bot')").count()) === 0);
    await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("pb_sec_")).forEach((k) => localStorage.removeItem(k))); // a fresh browser: no remembered open sections
    await page.click("button:text-is('+ New bot')");
    await page.waitForSelector("label:text-is('Asset to trade')", { timeout: 15000 });
    // the form is grouped by subject: the settings used most are in "The basics", open; the rest fold away
    const basicsVisible = await Promise.all(["Name", "Asset to trade", "Trade amount ($)", "Stop loss ($)", "Take profit ($)", "Max simultaneous positions"].map((t) => page.locator(`label:text-is('${t}')`).first().isVisible()));
    const sideHiddenAtFirst = (await page.locator("label:text-is('Side to bet')").first().isVisible()) && !(await page.locator("label:text-is('Daily loss limit ($)')").first().isVisible()); // the entry section is open, the daily limits are folded
    const sectionTitles = await page.evaluate(() => [...document.querySelectorAll("details.sec > summary")].map((x) => x.textContent));
    ok("the bot form starts with The basics, Entry and the stop-loss section open, the daily limits folded, (name, asset, trade amount, stop loss and its conditions together, take profit) and the other sections folded, in order by subject", basicsVisible.every(Boolean) && sideHiddenAtFirst && JSON.stringify(sectionTitles) === JSON.stringify(["The basics", "Entry: when and how much to buy", "Stop loss and take profit", "Daily limits", "Combo", "Notifications"]), JSON.stringify({ basicsVisible, sideHiddenAtFirst, sectionTitles }));
    const entryTogether = await page.evaluate(() => { const sec = [...document.querySelectorAll("details.sec")].find((d) => d.querySelector("summary").textContent.startsWith("Entry")); const t = sec ? sec.textContent : ""; return ["Trade amount ($)", "Max simultaneous positions", "Entries per contract", "Max trades per hour", "Side to bet", "Probability range", "Time Delay", "Minimum time remaining", "Max spread", "Assets that must agree", "Minimum edge", "Use money on each side", "No-trade windows"].every((x) => t.includes(x)); });
    ok("every setting that decides when a trade is opened (amount, positions, entries, price and timing, smarter rules, no-trade windows) is in the one Entry section", entryTogether);
    const stopTogether = await page.evaluate(() => { const sec = [...document.querySelectorAll("details.sec")].find((d) => d.textContent.includes("Stop loss ($)")); const t = sec ? sec.textContent : ""; return ["Take profit ($)", "Sell only if the loss lasts", "Never sell in the last", "Sell only when the money reverses", "Reversal: opposing money", "Reversal: average the previous"].every((x) => t.includes(x)); });
    ok("the stop loss and every setting that refines it (hold time, last seconds, money reversal) are in one section", stopTogether);
    ok("Demo mode is the first setting on the bot form, with no long explanation under it", await page.evaluate(() => { const f = document.querySelector("details.sec"); const demo = [...f.querySelectorAll("label")].find((l) => l.textContent.includes("Demo mode")); const name = [...f.querySelectorAll("label")].find((l) => l.textContent === "Name"); return !!demo && !!name && !!(demo.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING) && !f.textContent.includes("Same rules on live prices"); }));
    await page.evaluate(() => document.querySelectorAll("details.sec").forEach((d) => (d.open = true)));
    const list = await page.locator("label:text-is('Asset to trade')").locator("..").locator("select").evaluate((sel) => [...sel.querySelectorAll("optgroup")].map((g) => ({ group: g.label, options: [...g.querySelectorAll("option")].map((o) => o.value) })));
    const sorted = (a) => a.every((v, i) => i === 0 || a[i - 1] <= v);
    ok("the asset list shows Metals first and Cryptocurrencies second, each in alphabetical order", list.length === 2 && list[0].group === "Metals" && list[1].group === "Cryptocurrencies" && list[0].options.length === 5 && list[1].options.length === 12 && sorted(list[0].options) && sorted(list[1].options), JSON.stringify(list));
    const agreeVisible = await page.locator("label:text('Assets that must agree (0 = do not check)')").first().isVisible();
    const agreeValue = await page.locator("label:text('Assets that must agree (0 = do not check)')").locator("..").locator("input").inputValue();
    ok("agreement is optional for every bot: the number starts at 0 (off) for a new bot", agreeVisible && agreeValue === "0", agreeValue);
    // the regrouped form still saves every value: change the name and the trade amount (both in The basics), save, and read the bot back
    await page.locator("label:text-is('Name')").locator("..").locator("input").fill("Layout test bot");
    // an error while saving shows in a pop-up in the middle of the screen and stays until it is closed
    await page.locator("label:text-is('Trade amount ($)')").locator("..").locator("input").fill("0");
    await page.click("button:text-is('Save')");
    await page.waitForSelector("#errBox", { timeout: 15000 });
    await page.waitForTimeout(10500); // the old red box disappeared after 9 seconds
    const errGeo = await page.evaluate(() => { const r = document.querySelector("#errBox > div")?.getBoundingClientRect(); return r ? { cx: r.left + r.width / 2, cy: r.top + r.height / 2, w: innerWidth, h: innerHeight } : null; });
    ok("a save error shows as a pop-up in the middle of the screen and is still there after 10 seconds", !!errGeo && Math.abs(errGeo.cx - errGeo.w / 2) < errGeo.w * 0.1 && Math.abs(errGeo.cy - errGeo.h / 2) < errGeo.h * 0.15, JSON.stringify(errGeo));
    await page.click("#errBox button:text-is('Close')");
    ok("the error pop-up closes only when Close is clicked", (await page.locator("#errBox").count()) === 0);
    await page.locator("label:text-is('Trade amount ($)')").locator("..").locator("input").fill("7");
    await page.click("button:text-is('Save')");
    const layoutBot = await waitFor(async () => (await api("/bots")).j.find((x) => x.name === "Layout test bot"), 15000);
    ok("the regrouped bot form saves what was typed (name and trade amount)", !!layoutBot && layoutBot.config.tradeAmount === 7 && layoutBot.config.stopLossOn !== undefined, JSON.stringify(layoutBot?.config?.tradeAmount));
    if (layoutBot) await api(`/bots/${layoutBot.id}`, "DELETE");
    // saving an edited bot returns the page to where it was when the editor was opened (it used to jump to the bottom)
    await page.waitForSelector("button.link", { timeout: 15000 });
    await page.click("button.link >> nth=0");
    await page.waitForSelector("button:text-is('Edit')", { timeout: 15000 });
    await page.evaluate(() => window.scrollTo(0, 300));
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await page.locator("button:text-is('Edit')").first().evaluate((el) => el.click()); // a click that does not scroll by itself
    await page.waitForSelector("details.sec", { state: "attached", timeout: 15000 });
    await page.click("button:text-is('Save')");
    await page.waitForSelector("details.sec", { state: "detached", timeout: 15000 });
    await page.waitForTimeout(800);
    const scrollAfter = await page.evaluate(() => window.scrollY);
    ok("after saving an edited bot the page is back where it was before the editor opened", scrollBefore > 100 && Math.abs(scrollAfter - scrollBefore) <= 3, JSON.stringify({ scrollBefore, scrollAfter }));
    // Backtest tab: every live setting can be changed in a comparison
    await page.click("nav >> text=Backtest");
    await page.waitForSelector("text=Comparison 1", { timeout: 15000 });
    const btText = await page.textContent("#main");
    ok("Backtest form offers every live setting (probability range, delay, size, stop loss, take profit, money rule, windows, assets)", ["Maximum probability to enter", "Minimum time remaining", "Trade amount", "Stop loss", "Take profit", "Required money ratio", "No-trade windows", "Assets checked", "Daily loss limit"].every((t) => btText.includes(t)), btText.slice(0, 300));
    await page.locator("#main .card input[type=number]").first().fill("85");
    await page.click("text=Run backtest");
    await page.waitForSelector("text=Comparison 1: Probability threshold", { timeout: 30000 });
    ok("a comparison that changes one setting is run next to the current settings", (await page.textContent("#main")).includes("Current settings"));
    // saved backtests: the current settings show once in the heading line; opening one shows only the changes that were tested
    await page.waitForSelector("summary:has-text('current settings:')", { timeout: 15000 });
    await page.locator("summary:has-text('current settings:')").first().click();
    const savedBox = page.locator("details:has(summary:has-text('current settings:'))").first();
    await savedBox.locator("text=Comparison 1").first().waitFor({ timeout: 15000 });
    const savedText = await savedBox.textContent();
    ok("an opened saved backtest shows only the tested changes, with the settings that were tested", savedText.includes("Comparison 1") && savedText.includes("Settings tested: Probability threshold") && savedText.includes("→ 85%") && !savedText.includes("Current settings") && !savedText.includes("Assumptions"), savedText.slice(0, 300));
    ok("the current settings' result is shown once at the top of the saved reports, with its settings", (await page.locator("#main h2", { hasText: "Current settings" }).count()) >= 1 && (await page.textContent("#main")).includes("Probability threshold 80%"));
    ok("no JavaScript errors in the page", errors.length === 0, errors.join(" | "));
    await browser.close();
  } catch (e) {
    ok("browser check of the dashboard", false, String(e?.stack || e));
  }

  // ---- volume behind a contract (bets on YES and NO, by minute)
  const vol = (await api(`/chart/volume?ticker=${encodeURIComponent(T("BTC"))}`)).j;
  ok("volume: YES and NO bets, contracts and dollars (YES pays the yes price, NO pays the no price)", vol.summary?.yes?.trades === 3 && vol.summary.yes.contracts === 7.5 && vol.summary.yes.dollars === 6.47 && vol.summary.no.trades === 2 && vol.summary.no.contracts === 103 && vol.summary.no.dollars === 10.6 && vol.summary.total.dollars === 17.07, JSON.stringify(vol.summary));
  ok("volume: YES share of dollars is set next to the market's own YES probability, with the gap in points", Math.abs(vol.summary.yesShare - 6.47 / 17.07) < 0.001 && typeof vol.summary.marketProb === "number" && vol.summary.marketProb > 0 && vol.summary.marketProb < 1 && Math.abs(vol.summary.gap - (vol.summary.yesShare - vol.summary.marketProb) * 100) < 0.2 && vol.minutes[0].yesShare > 0.73 && vol.minutes[0].yesShare < 0.74 && vol.minutes[0].gap === null, JSON.stringify([vol.summary.yesShare, vol.summary.marketProb, vol.summary.gap, vol.minutes[0]]));
  ok("volume: block trades are identified and included in the totals", vol.summary.block.trades === 1 && vol.summary.block.dollars === 10 && vol.summary.total.trades === 5);
  ok("volume: split by minute (one row per minute of the contract; the fake contract lasts an hour; the block trade is in the second minute)", vol.minutes.length === 60 && vol.minutes[0].yes.trades === 1 && vol.minutes[1].block.trades === 1 && vol.minutes[2].yes.dollars === 3.44, JSON.stringify(vol.minutes.slice(0, 3)));
  ok("volume: an unknown contract is refused", (await api("/chart/volume?ticker=NOPE")).status === 404);

  // ---- K. combos: one Kalshi combo of several assets (request for a price, accept, then check the position really held)
  const combo = (reset, set) => fetch(`http://127.0.0.1:${KP}/_combo`, { method: "POST", body: JSON.stringify({ reset, set }) });
  await quote([T("BTC"), T("SOL")], 0.94, 0.95);
  await combo(true, { invert: false, noQuote: false });
  const comboCfg = { strategy: "crypto", assets: ["BTC", "SOL"], tradeAsset: "BTC", agreeCount: 0, durationMin: 60, comboOn: true, comboAssets: ["BTC", "SOL"], betSide: "favorite", probThreshold: 0.9, probMax: 0.99, comboWindowMin: 59, minRemainingSec: 15, tradeAmount: 5, stopLossOn: false, takeProfitOn: false, timeDelaySec: 0 };
  ok("a combo bot needs two assets", (await api("/bots", "POST", { name: "bad combo", config: { ...comboCfg, comboAssets: ["BTC"] } })).status >= 400);
  const comboA = (await api("/bots", "POST", { name: "Combo A", config: comboCfg })).j.id;
  await api(`/bots/${comboA}/start`, "POST");
  const posA = await waitFor(async () => (await api("/positions")).j.open.find((p) => p.bot_id === comboA), 60000);
  const csA = (await mockState()).combo;
  ok("combo: the bot buys one combo (one contract at first) of both assets with the right sides, at the offered price", !!posA && posA.asset === "COMBO" && posA.outcome === "yes" && posA.entry_qty === 1 && Math.abs(posA.avg_entry - 0.95) < 0.001 && csA.rfqs.length === 1 && csA.rfqs[0].contracts === 1 && csA.accepted === "yes" && csA.created[0].map((l) => `${l.event_ticker}:${l.side}`).join() === "KXBTC15M-E1:yes,KXSOL15M-E1:yes", JSON.stringify({ posA, csA }).slice(0, 600));
  await sleep(12000);
  ok("combo: only one request for a price per contract", (await mockState()).combo.rfqs.length === 1);
  await api(`/bots/${comboA}/stop`, "POST");
  // the opposite meaning of the accept button: the bot must notice, switch itself off and use the other side next time
  await combo(true, { invert: true, noQuote: false });
  const comboB = (await api("/bots", "POST", { name: "Combo B", config: comboCfg })).j.id;
  await api(`/bots/${comboB}/start`, "POST");
  const posB = await waitFor(async () => (await api("/positions")).j.open.find((p) => p.bot_id === comboB), 60000);
  const botB = await waitFor(async () => { const b = (await api("/bots")).j.find((x) => x.id === comboB); return b && !b.enabled ? b : null; }, 30000);
  const csB = (await mockState()).combo;
  ok("combo: if the accepted side gave NO instead of YES, the bot is switched off and the position is recorded as NO", !!posB && posB.outcome === "no" && posB.entry_qty === 5 && csB.accepted === "yes" && !!botB, JSON.stringify({ posB, csB }).slice(0, 500));
  await combo(false, { accepted: null });
  const comboC = (await api("/bots", "POST", { name: "Combo C", config: comboCfg })).j.id;
  await api(`/bots/${comboC}/start`, "POST");
  const posC = await waitFor(async () => (await api("/positions")).j.open.find((p) => p.bot_id === comboC), 60000);
  const csC = (await mockState()).combo;
  ok("combo: the next combo accepts the other side and now holds YES", !!posC && posC.outcome === "yes" && csC.accepted === "no", JSON.stringify({ posC, csC }).slice(0, 500));
  await api(`/bots/${comboC}/stop`, "POST");
  await api("/settings", "POST", { accountLimits: { dailyLossLimit: 40, dailyInvestLimit: 100, maxPositions: 20 } }); // the combos bought above are still open and count toward the account's limit of 3
  await combo(true, { invert: false, noQuote: true, accepted: null });
  const comboD = (await api("/bots", "POST", { name: "Combo D", config: comboCfg })).j.id;
  await api(`/bots/${comboD}/start`, "POST");
  await waitFor(async () => (await mockState()).combo.rfqs.length >= 1, 40000);
  await sleep(9000);
  const csD = (await mockState()).combo;
  ok("combo: with no price offered under the limit nothing is bought and the request is withdrawn", csD.rfqs.length === 1 && csD.deleted === true && !(await api("/positions")).j.open.find((p) => p.bot_id === comboD), JSON.stringify(csD) + " " + JSON.stringify((await api("/logs?limit=8")).j.map((l) => l.message.slice(0, 160))));
  await api(`/bots/${comboD}/stop`, "POST");

  // ---- L. daily pivot levels: with the check on and no usable previous day, the bot does not trade and the checklist says why
  const pivBot = (await api("/bots", "POST", { name: "Pivot bot", config: { strategy: "crypto", assets: ["BTC"], tradeAsset: "BTC", agreeCount: 0, timeDelaySec: 0, minRemainingSec: 15, tradeAmount: 5, probThreshold: 0.5, probMax: 0.99, pivotBandPct: 0.1, stopLossOn: false, takeProfitOn: false } })).j.id;
  await api(`/bots/${pivBot}/start`, "POST");
  const pivCheck = await waitFor(async () => { const r = (await api(`/chart?ticker=${encodeURIComponent(T("BTC"))}&bot=${pivBot}`)).j; const c = r.checks?.find((x) => x.key === "pivot"); return c && c.ok === false ? c : null; }, 40000);
  await sleep(4000);
  ok("pivot check: no trade while the daily levels cannot be worked out, and the checklist says why", !!pivCheck && /not available/.test(pivCheck.text) && !(await api("/positions")).j.open.find((p) => p.bot_id === pivBot), JSON.stringify(pivCheck));
  await api(`/bots/${pivBot}/stop`, "POST");

  // ---- M. live crypto price on the chart (Kalshi's CF Benchmarks feed) with the contract's target price
  const livePage = async () => (await api(`/chart?ticker=${encodeURIComponent(T("BTC"))}`)).j;
  const liveChart = await waitFor(async () => { const r = await livePage(); return r.live && r.live.value === 100.5 ? r : null; }, 40000, 2500);
  ok("live price: a running crypto contract shows the live price from the CF Benchmarks feed, and its target price is saved", !!liveChart && liveChart.market.strike === 100 && Math.abs(liveChart.live.avg60 - 100.4) < 1e-9, JSON.stringify(liveChart?.live) + " " + JSON.stringify(liveChart?.market));
  ok("live price: the bot subscribed to the Bitcoin index (BRTI) on the same connection", (await mockState()).cfSubscribes.flat().includes("BRTI"));
  ok("live price: a metal has no live price (that feed costs $1,000 a month)", (await api(`/chart?ticker=${encodeURIComponent(T("GOLD"))}`)).j.live == null || (await api(`/chart?ticker=${encodeURIComponent(T("GOLD"))}`)).status === 404);

  // ---- N. my own estimate of finishing above the target: a bot that requires more edge than the price offers does not enter, and says why
  const mdlBot = (await api("/bots", "POST", { name: "Estimate bot", config: { strategy: "crypto", assets: ["BTC"], tradeAsset: "BTC", agreeCount: 0, timeDelaySec: 0, minRemainingSec: 15, tradeAmount: 5, probThreshold: 0.5, probMax: 0.99, modelEdgePts: 10, stopLossOn: false, takeProfitOn: false } })).j.id;
  await api(`/bots/${mdlBot}/start`, "POST");
  const mdlLog = await waitFor(async () => (await api("/logs?limit=60&kind=signal")).j.find((l) => l.bot_id === mdlBot && /points of edge, below the 10 you require/.test(l.message)), 200000, 4000);
  ok("estimate check: with the price feed running, the bot compares its estimate with the price and skips an entry that does not clear the required points", !!mdlLog, JSON.stringify(mdlLog));
  ok("estimate check: no position was opened", !(await api("/positions")).j.open.find((p) => p.bot_id === mdlBot));
  await api(`/bots/${mdlBot}/stop`, "POST");
  const mr = (await api("/model")).j;
  ok("edge report: every price row also carries the bot's estimate numbers (count, average estimate, YES won on those contracts)", await (async () => { const r = (await api("/calibration?asset=ETH")).j; return r.rows.length > 0 && r.rows.every((x) => typeof x.estN === "number" && "estimate" in x && "estYesWon" in x && "estGap" in x && ["too_few", "even", "yes_underpriced", "yes_overpriced"].includes(x.estVerdict)); })());
  ok("estimate report: returns its rows and an explanation", Array.isArray(mr.rows) && typeof mr.howToRead === "string" && typeof mr.contractsLogged === "number", JSON.stringify(mr).slice(0, 300));
  ok("estimate report: the AI is given it too", /modelReport/.test((await api("/chat", "POST", { message: "ECHO_DATA how is the estimate doing" })).j.answer));

  // ---- P. demo mode: the same rules on live prices with no real orders, kept apart from real results (a demo bot's trades show on its own page)
  const botOpen = async (id) => ((await api("/live")).j.positions || []).filter((p) => p.bot_id === id); // a bot's own open trades (demo ones carry demo: 1)
  const botClosed = async (id) => (await api(`/bots/${id}/summary`)).j.closed; // a bot's own finished trades, newest first
  await quote([T("BTC")], 0.94, 0.95);
  const demoCfg = { strategy: "crypto", assets: ["BTC"], tradeAsset: "BTC", agreeCount: 0, timeDelaySec: 0, minRemainingSec: 15, tradeAmount: 5, probThreshold: 0.5, probMax: 0.99, stopLossOn: false, takeProfitOn: false, demo: true };
  ok("a demo bot cannot be a combo bot", (await api("/bots", "POST", { name: "bad", config: { ...demoCfg, comboOn: true, comboAssets: ["BTC", "SOL"] } })).status >= 400);
  const ordersBeforeDemo = (await mockState()).orders.length;
  const demoBot = (await api("/bots", "POST", { name: "Demo bot", config: demoCfg })).j.id;
  await api(`/bots/${demoBot}/start`, "POST");
  await waitFor(async () => (await mockState()).combo !== undefined && (await api("/logs?limit=40&kind=order")).j.find((l) => l.bot_id === demoBot && /DEMO ENTERED/.test(l.message)), 60000);
  ok("demo: the bot entered, and nothing was sent to the exchange", (await mockState()).orders.length === ordersBeforeDemo, String((await mockState()).orders.length) + " vs " + ordersBeforeDemo);
  ok("demo: the real Trades screen does not show the demo trade, while the live list carries it flagged as demo", !(await api("/positions")).j.open.find((p) => p.bot_id === demoBot) && ((await api("/live")).j.positions || []).some((p) => p.bot_id === demoBot && p.demo === 1));
  ok("demo: a bot's mode cannot be switched while it is on", (await api(`/bots/${demoBot}`, "PUT", { name: "Demo bot", config: { ...demoCfg, demo: false } })).status === 409);
  const demoOpen = (await botOpen(demoBot))[0];
  const demoLive = (await api("/live")).j;
  const demoSummary = (await api(`/bots/${demoBot}/summary`)).j;
  ok("demo: the bot's own page shows its open trade and its pretend balance (about $1,000 minus what it put in)", (await botOpen(demoBot)).length >= 1 && demoSummary.openCount >= 1 && demoSummary.demoBalance && demoSummary.demoBalance.cash < 1000 && demoSummary.demoBalance.cash > 990, JSON.stringify(demoSummary.demoBalance));
  await api(`/bots/${demoBot}/stop-close`, "POST");
  const demoClosed = await waitFor(async () => (await botClosed(demoBot))[0], 40000);
  ok("demo: closing the demo trade is simulated (a profit or loss is recorded, still no real order)", !!demoClosed && typeof demoClosed.realized_pnl === "number" && (await mockState()).orders.length === ordersBeforeDemo, JSON.stringify(demoClosed));
  ok("demo: the bot's own list entry counts its demo trade, and the account totals still count real trades only", (await api("/bots")).j.find((x) => x.id === demoBot)?.perf?.trades >= 1 && !(await api("/positions")).j.closed.find((p) => p.bot_id === demoBot));

  // ---- Q. several trades in one contract (demo, so no real orders): up to the entries-per-contract limit, several open at once
  await quote([T("BTC")], 0.94, 0.95);
  const multiCfg = { ...demoCfg, entriesPerContract: 3, entryCooldownSec: 0, maxPositions: 5, tradeAmount: 5 };
  const multiBot = (await api("/bots", "POST", { name: "Multi bot", config: multiCfg })).j.id;
  await api(`/bots/${multiBot}/start`, "POST");
  const three = await waitFor(async () => { const o = (await botOpen(multiBot)); return o.length >= 3 ? o : null; }, 60000);
  await sleep(8000);
  const multiOpen = (await botOpen(multiBot));
  ok("several entries: the bot opens three trades in the one contract, several open at once, and stops at the limit", !!three && multiOpen.length === 3 && new Set(multiOpen.map((p) => p.ticker)).size === 1, String(multiOpen.length));
  await api(`/bots/${multiBot}/stop-close`, "POST");
  await waitFor(async () => (await botOpen(multiBot)).length === 0, 40000);

  // ---- R. exit when the estimate no longer beats the price (demo): the live feed says 100.50 against a target of 100, so the estimate is 100%
  const edgeCfg = { ...demoCfg, modelEdgePts: 4, exitOnEdgeGone: true, entriesPerContract: 1 };
  const edgeExitBot = (await api("/bots", "POST", { name: "Edge exit bot", config: edgeCfg })).j.id;
  await api(`/bots/${edgeExitBot}/start`, "POST");
  const edgeOpen = await waitFor(async () => (await botOpen(edgeExitBot))[0], 200000, 3000);
  await quote([T("BTC")], 1.0, 1.0); // the price now equals the estimate: nothing left to gain by holding
  const edgeClosed = await waitFor(async () => (await botClosed(edgeExitBot))[0], 60000);
  ok("edge-gone exit: the trade is sold when the estimate no longer beats the price it could be sold at", !!edgeOpen && !!edgeClosed && edgeClosed.close_reason === "edge_gone", JSON.stringify({ edgeOpen: !!edgeOpen, edgeClosed }));
  await api(`/bots/${edgeExitBot}/stop`, "POST");
  await quote([T("BTC")], 0.94, 0.95);

  // ---- S. stop loss that waits for the loss to last (demo): a brief dip does not sell, a lasting loss does
  await quote([T("BTC")], 0.94, 0.95);
  const holdCfg = { ...demoCfg, stopLossOn: true, stopLoss: 1, stopLossHoldSec: 8, tradeAmount: 5 };
  const holdBot = (await api("/bots", "POST", { name: "Stop hold bot", config: holdCfg })).j.id;
  await api(`/bots/${holdBot}/start`, "POST");
  const holdOpen = await waitFor(async () => (await botOpen(holdBot))[0], 60000);
  await quote([T("BTC")], 0.5, 0.52); // far below the entry: past the $1 stop loss
  await sleep(3500);
  const stillOpen = (await botOpen(holdBot))[0];
  await quote([T("BTC")], 0.94, 0.95); // a brief dip: the price recovers inside the wait
  await sleep(2500);
  const afterDip = (await botOpen(holdBot))[0];
  await quote([T("BTC")], 0.5, 0.52); // now the loss lasts
  const stopped = await waitFor(async () => (await botClosed(holdBot))[0], 60000, 1500);
  ok("stop loss hold: a brief dip does not sell, a loss that lasts does", !!holdOpen && !!stillOpen && !!afterDip && !!stopped && stopped.close_reason === "stop_loss", JSON.stringify({ stillOpen: !!stillOpen, afterDip: !!afterDip, stopped: stopped && stopped.close_reason }));
  await api(`/bots/${holdBot}/stop`, "POST");
  await quote([T("BTC")], 0.94, 0.95);

  // ---- T. the order of the bot list: a new bot goes to the bottom and can be moved up or down
  const ordA = (await api("/bots", "POST", { name: "Order A", config: { strategy: "crypto" } })).j.id;
  const ordB = (await api("/bots", "POST", { name: "Order B", config: { strategy: "crypto" } })).j.id;
  const botNames = async () => (await api("/bots")).j.map((b) => b.name);
  const ordN0 = await botNames();
  ok("a new bot goes to the bottom of the list", ordN0[ordN0.length - 2] === "Order A" && ordN0[ordN0.length - 1] === "Order B", JSON.stringify(ordN0.slice(-3)));
  await api(`/bots/${ordB}/move`, "POST", { direction: "up" });
  const ordN1 = await botNames();
  ok("moving a bot up swaps it with the bot above", ordN1[ordN1.length - 2] === "Order B" && ordN1[ordN1.length - 1] === "Order A", JSON.stringify(ordN1.slice(-3)));
  await api(`/bots/${ordA}/move`, "POST", { direction: "down" }); // already last: nothing changes
  const ordN2 = await botNames();
  ok("moving the last bot down changes nothing, and moving up again restores the order", JSON.stringify(ordN2) === JSON.stringify(ordN1) && (await api(`/bots/${ordA}/move`, "POST", { direction: "up" })).status === 200 && (await botNames()).slice(-2).join() === "Order A,Order B");
  await api(`/bots/${ordA}`, "DELETE");
  await api(`/bots/${ordB}`, "DELETE");

  // ---- U. stop loss that sells only when the money reverses (demo): held while the money backs the trade, sells once the opposing money surges
  await quote([T("BTC")], 0.94, 0.95);
  const tradeMsg = (side, count, yes, ageSec) => fetch(`http://127.0.0.1:${KP}/_trade`, { method: "POST", body: JSON.stringify({ tickers: [T("BTC")], side, count, yes, ageSec }) });
  const moneyCfg = { ...demoCfg, stopLossOn: true, stopLoss: 1, stopLossMoneyFilter: true, stopLossMoneyPct: 50, stopLossMoneyMinutes: 3, tradeAmount: 5 };
  const moneyBot = (await api("/bots", "POST", { name: "Money stop bot", config: moneyCfg })).j.id;
  await api(`/bots/${moneyBot}/start`, "POST");
  const moneyOpen = await waitFor(async () => (await botOpen(moneyBot))[0], 60000);
  for (const age of [80, 140, 200]) await tradeMsg("yes", 20000, 0.5, age); // $10,000 of YES money in each of the previous three minutes
  await sleep(1500);
  await quote([T("BTC")], 0.5, 0.52); // the loss is now far past the $1 stop loss
  await sleep(6000);
  const heldByMoney = (await botOpen(moneyBot))[0];
  await tradeMsg("no", 10000, 0.4, 0); // $6,000 on NO in the latest minute: at least 50% of the $10,000 per-minute average
  const sold = await waitFor(async () => (await botClosed(moneyBot))[0], 60000, 1500);
  const heldLogged = (await api("/logs?limit=80&kind=order")).j.some((l) => l.bot_id === moneyBot && /Stop loss held back/.test(l.message));
  ok("money-reversal stop loss: held while the money backs the trade (and logged), sold once the opposing money surges", !!moneyOpen && !!heldByMoney && heldLogged && !!sold && sold.close_reason === "stop_loss", JSON.stringify({ held: !!heldByMoney, heldLogged, sold: sold && sold.close_reason }));
  await api(`/bots/${moneyBot}/stop`, "POST");
  await quote([T("BTC")], 0.94, 0.95);

  // ---- J. delete rules + disconnect rules
  ok("cannot delete a bot while ON", await (async () => { await api(`/bots/${bot1}/start`, "POST"); const r = await api(`/bots/${bot1}`, "DELETE"); await api(`/bots/${bot1}/stop`, "POST"); return r.status === 409; })());
  ok("badAuth count on fake exchange only came from the deliberately wrong key", (await mockState()).badAuth === 1, String((await mockState()).badAuth));
} catch (e) {
  ok("e2e finished without an exception", false, String(e?.stack || e));
} finally {
  const failed = results.filter(([c]) => !c).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  if (failed) console.log("---- wrangler log tail ----\n" + devLog.slice(-2500));
  cleanup();
  process.exit(failed ? 1 : 0);
}
