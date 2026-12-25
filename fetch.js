const fs = require("fs");
const WANTED = (process.env.COUNTRIES || "Iraq").split(",").map(s => s.trim().toLowerCase());
const KEY = process.env.WARERA_TOKEN || "";
const WAR = ["attack","precision","criticalChance","criticalDamages","armor","dodge","health","hunger","lootChance"];
const ECO = ["energy","companies","entrepreneurship","production","management"];
const sleep = ms => new Promise(r => setTimeout(r, ms));

// البوابة (خادم طرف ثالث): تُستخدم هنا فقط، وإذا فشلت نرجع للـ API الرسمي
const GATEWAY = "https://gateway.warerastats.io/trpc/";
const DIRECT = /alliance\.|transaction\./; // غير مدعوم بالبوابة، أو نريده مباشر للدقة

async function viaGateway(path, body) {
  if (!KEY || DIRECT.test(path)) return null;
  try {
    const r = await fetch(GATEWAY + path, { method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers: { "X-API-Key": KEY, ...(body && { "Content-Type": "application/json" }) }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) return null;
    const j = await r.json();
    if (![].concat(j).every(x => x?.result)) return null;
    // البوابة ترجع كائن (مو مصفوفة) إذا الدفعة فيها عنصر واحد
    return path.includes("batch=1") ? [].concat(j) : j;
  } catch { return null; }
}

async function request(path, body) {
  const g = await viaGateway(path, body);
  if (g) return g;
  for (let i = 0; i < 8; i++) {
    const r = await fetch("https://api2.warera.io/trpc/" + path, { method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers: { ...(KEY && { "X-API-Key": KEY }), ...(body && { "Content-Type": "application/json" }) } });
    if (r.status === 429 || r.status >= 500) {
      await sleep((Math.min(+r.headers.get("ratelimit-reset") || 30, 60) + 1) * 1000);
      continue;
    }
    if (r.status === 401) throw new Error("التوكن غير صحيح");
    const j = await r.json();
    if (!r.ok && !Array.isArray(j)) throw new Error("HTTP " + r.status + " " + path.split("?")[0]);
    return j;
  }
  throw new Error("فشل بعد عدة محاولات");
}
const call = async (name, input = {}) =>
  (await request(name + "?input=" + encodeURIComponent(JSON.stringify(input)))).result.data;

async function many(name, field, ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50);
    const input = Object.fromEntries(part.map((id, n) => [n, { [field]: id }]));
    const res = await request(part.map(() => name).join(",") + "?batch=1&input=" + encodeURIComponent(JSON.stringify(input)));
    res.forEach((x, n) => out.push([part[n], x.result?.data]));
  }
  return out;
}

function classify(s) {
  const cost = k => { const l = s?.[k]?.level || 0; return l * (l + 1) / 2; };
  const sum = a => a.reduce((t, k) => t + cost(k), 0);
  const w = sum(WAR), t = w + sum(ECO);
  if (!t) return null;
  if (cost("lootChance") / t >= 0.4) return "loot";
  return w / t >= 0.6 ? "war" : w / t <= 0.4 ? "eco" : "hyb";
}
const bar = x => x ? [x.currentBarValue ?? 0, x.total ?? x.value ?? 0] : [0, 0];
const slim = u => ({
  id: u._id, name: u.username, level: u.leveling?.level || 0, type: classify(u.skills), r: Object.fromEntries(Object.entries(u.rankings || {}).map(([k, v]) => [k, { rank: v?.rank, value: v?.value }])),
  img: u.avatarUrl || "", muId: u.mu || "", hp: bar(u.skills?.health), hg: bar(u.skills?.hunger),
  buffs: u.buffs || {}, born: u.createdAt, seen: u.dates?.lastConnectionAt, reset: u.dates?.lastSkillsResetAt,
  lv: Object.fromEntries([...WAR, ...ECO].map(k => [k, u.skills?.[k]?.level || 0]))
});

const weekOf=x=>{const d=new Date(new Date(x).getTime()+108e5);d.setUTCHours(0,0,0,0);d.setUTCDate(d.getUTCDate()-(d.getUTCDay()+1)%7);return d.getTime()-108e5};

async function donations(iraqId, players) {
  const weeks = {};
  let cursor, pages = 0;
  do {
    const d = (await request("transaction.getPaginatedTransactions", { countryId: iraqId, transactionType: "donation", limit: 100, ...(cursor && { cursor }) })).result.data;
    for (const t of d.items) {
      if (t.sellerCountryId !== iraqId || !t.buyerId) continue;
      const u = (weeks[weekOf(t.createdAt)] ??= {})[t.buyerId] ??= [0, 0, 0];
      u[0] += t.money || 0; u[1]++; u[2] |= 1 << new Date(new Date(t.createdAt).getTime() + 108e5).getUTCDay();
    }
    cursor = d.nextCursor; pages++;
  } while (cursor && pages < 2000);
  const known = new Map(Object.values(players).flat().map(p => [p.id, { username: p.name, level: p.level, avatarUrl: p.img }]));
  const ids = [...new Set(Object.values(weeks).flatMap(Object.keys))];
  const names = Object.fromEntries(ids.filter(id => known.has(id)).map(id => [id, known.get(id)]));
  for (const [id, p] of await many("user.getUserLite", "userId", ids.filter(id => !known.has(id))))
    if (p) names[id] = { username: p.username, level: p.leveling?.level, avatarUrl: p.avatarUrl };
  return { t: Date.now(), partial: !!cursor, weeks, names };
}

async function main() {
  const list = await call("country.getAllCountries");
  const countries = list.map(c => ({ _id: c._id, name: c.name, alliance: c.alliance || c.allianceId || "" }));
  const allyIds = [...new Set(countries.map(c => c.alliance).filter(Boolean))];
  let allies = {};
  try {
    allies = Object.fromEntries((await many("alliance.getById", "allianceId", allyIds)).map(([id, a]) => [id, a?.name]));
  } catch (e) { console.log("alliances:", e.message); }

  const players = {};
  for (const c of countries.filter(c => WANTED.includes(c.name.toLowerCase()) || WANTED.includes((allies[c.alliance] || "").toLowerCase()))) {
    const ids = [];
    let cursor;
    do {
      const page = await call("user.getUsersByCountry", { countryId: c._id, limit: 100, ...(cursor && { cursor }) });
      ids.push(...page.items.map(u => u._id));
      cursor = page.nextCursor;
    } while (cursor);
    const found = (await many("user.getUserById", "userId", ids)).map(([, u]) => u).filter(Boolean).map(slim);
    const mus = {};
    try {
      const muIds = [...new Set(found.map(p => p.muId).filter(Boolean))];
      (await many("mu.getById", "muId", muIds)).forEach(([id, m]) => mus[id] = m?.name);
    } catch (e) { console.log("mu:", e.message); }
    found.forEach(p => { p.mu = mus[p.muId] || ""; p.country = c.name; });
    players[c._id] = found;
    console.log(c.name, found.length, "of", ids.length);
  }
  if (!Object.values(players).some(p => p.length)) throw new Error("لم نجلب أي لاعب");
  let don = null;
  try {
    const iraq = countries.find(c => c.name === "Iraq");
    don = await donations(iraq._id, players);
    console.log("donors:", Object.keys(don.names).length);
  } catch (e) { console.log("donations:", e.message); }
  fs.writeFileSync("data.json", JSON.stringify({ t: Date.now(), countries, allies, players, don }));
}
main().catch(e => { console.error(e); process.exit(1); });
