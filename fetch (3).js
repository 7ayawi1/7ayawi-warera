// يعمل على GitHub Actions ويكتب data.json
const fs = require("fs");
const WANTED = (process.env.COUNTRIES || "Iraq").split(",").map(s => s.trim().toLowerCase());
const KEY = process.env.WARERA_TOKEN || "";
const WAR = ["attack","precision","criticalChance","criticalDamages","armor","dodge","health","hunger","lootChance"];
const ECO = ["energy","companies","entrepreneurship","production","management"];
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function request(path) {
  for (let i = 0; i < 8; i++) {
    const r = await fetch("https://api2.warera.io/trpc/" + path, { headers: KEY ? { "X-API-Key": KEY } : {} });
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
  fs.writeFileSync("data.json", JSON.stringify({ t: Date.now(), countries, allies, players }));
}
main().catch(e => { console.error(e); process.exit(1); });
