// Tests: Uhrzeit der Tankfüllung (Abschnitte in Bruchteilen von Tagen, Tageszeit beim Wetter).
process.env.TZ = "Europe/Berlin";
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../app/src/main/assets/calc.js");

const near = (a, b, eps = 1e-6, msg) =>
  assert.ok(Math.abs(a - b) <= eps, `${msg || ""} erwartet ${b}, erhalten ${a}`);
let n = 0;
const fill = (date, liters, total = liters * 2, full = true) => ({ id: "t" + ++n, date, liters, total, full, created: n });

test("Zeitindex: Uhrzeit als Tagesbruchteil, ohne Uhrzeit = 12:00", () => {
  const d = C.dayIdx(new Date(2026, 10, 29));
  near(C.timeIdx("2026-11-29T18:00"), d + 0.75);
  near(C.timeIdx("2026-11-29T00:00"), d);
  near(C.timeIdx("2026-11-29T06:30"), d + 6.5 / 24);
  near(C.timeIdx("2026-11-29"), d + 0.5);
  near(C.timeOfDate(new Date(2026, 10, 29, 18, 0)), d + 0.75);
  const back = C.dateTimeOf(d + 0.75);
  assert.deepEqual([back.getDate(), back.getHours(), back.getMinutes()], [29, 18, 0]);
});

test("Morgens vs. abends: Abschnitt 8:00 → 20:00 eine Woche später = 7,5 Tage", () => {
  const iv = C.intervals([fill("2026-11-01T08:00", 40), fill("2026-11-08T20:00", 15)], 0);
  near(iv[0].days, 7.5); near(iv[0].rate, 2);
});

test("Gleiche Tage, andere Uhrzeit: Verbrauch pro Tag ändert sich spürbar", () => {
  const morning = C.intervals([fill("2026-11-01T08:00", 40), fill("2026-11-08T08:00", 14)], 0)[0];
  const evening = C.intervals([fill("2026-11-01T20:00", 40), fill("2026-11-08T08:00", 14)], 0)[0];
  near(morning.rate, 2); near(evening.rate, 14 / 6.5);
});

test("Alte Einträge ohne Uhrzeit rechnen wie vorher in ganzen Tagen", () => {
  const iv = C.intervals([fill("2026-09-01", 60), fill("2026-10-01", 30)], 0);
  assert.equal(iv[0].days, 30);
});

test("Gemischt: alter Eintrag (12:00) und neuer mit Uhrzeit", () => {
  const iv = C.intervals([fill("2026-11-01", 40), fill("2026-11-08T18:00", 15)], 0);
  near(iv[0].days, 7.25);
});

test("Zwei Vollbetankungen innerhalb von 12 h werden zusammengelegt", () => {
  const f = [fill("2026-11-01T08:00", 40), fill("2026-11-08T08:00", 14), fill("2026-11-08T15:00", 2)];
  const iv = C.intervals(f, 0);
  assert.equal(iv.length, 1); near(iv[0].liters, 16); near(iv[0].days, 7);
});

test("Zwei Vollbetankungen mit 13 h Abstand bleiben getrennt", () => {
  const f = [fill("2026-11-01T08:00", 40), fill("2026-11-08T08:00", 14), fill("2026-11-08T21:00", 2)];
  assert.equal(C.intervals(f, 0).length, 2);
});

test("Sortierung nach Uhrzeit, auch am selben Tag", () => {
  const f = [fill("2026-11-08T20:00", 5), fill("2026-11-01T08:00", 40), fill("2026-11-08T07:00", 14)];
  const iv = C.intervals(f, 0);
  near(iv[0].days, 7 - 1 / 24); near(iv[0].liters, 14);
});

test("Verteilen auf Monate mit Uhrzeit: 31.1. 18:00 → 2.2. 06:00", () => {
  const iv = C.intervals([fill("2026-01-31T18:00", 40), fill("2026-02-02T06:00", 3)], 0); // 1,5 Tage, 2 l/Tag
  const jan = C.share(iv, new Date(2026, 0, 1), new Date(2026, 1, 1));
  const feb = C.share(iv, new Date(2026, 1, 1), new Date(2026, 2, 1));
  near(jan.liters, 0.5); near(feb.liters, 2.5); near(jan.days + feb.days, 1.5);
});

test("Über die Zeitumstellung: Wanduhr-Zeit, Summe bleibt exakt", () => {
  const iv = C.intervals([fill("2026-03-28T20:00", 40), fill("2026-03-30T08:00", 3)], 0);
  near(iv[0].days, 1.5);
  const a = C.share(iv, new Date(2026, 2, 28), new Date(2026, 2, 29)).liters;
  const b = C.share(iv, new Date(2026, 2, 29), new Date(2026, 2, 31)).liters;
  near(a + b, 3);
});

/* ---------- Tageszeit beim Wetter ---------- */
function nightCold(dateStr) {
  // 0–6 Uhr −4 °C, sonst +8 °C → Basis 16: Nacht 20, Tag 8 Heizgrade je Stunde
  const times = [], temps = [];
  for (let h = 0; h < 24; h++) { times.push(`${dateStr}T${String(h).padStart(2, "0")}:00`); temps.push(h < 6 ? -4 : 8); }
  return Object.values(C.dailyFromHourly(times, temps))[0];
}

test("Blöcke nach Tageszeit: Nacht zählt mehr als Nachmittag", () => {
  const r = nightCold("2026-12-01");
  assert.ok(r.q, "Blockwerte vorhanden");
  near(C.hddPart(r, 16, 0, 0.25), 20 * 0.25);
  near(C.hddPart(r, 16, 0.5, 0.75), 8 * 0.25);
  near(C.hddPart(r, 16, 0, 1), C.hddAt(r, 16), 1e-9, "ganzer Tag = Tageswert");
  near(C.hddPart(r, 16, 0.75, 0.75), 0);
});

test("Ohne Blockwerte (ältere Daten, Klima): gleichmäßig über den Tag", () => {
  const r = { h: C.BASES.map(() => 12) };
  near(C.hddPart(r, 16, 0.5, 1), 6);
});

test("Lernen mit Uhrzeiten: Abschnitte über Teil-Tage ergeben das richtige Modell", () => {
  const recs = {};
  for (let i = 0; i < 60; i++) {
    const d = C.dayIdx(new Date(2026, 10, 1)) + i, dt = C.dateOf(d);
    const s = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
    const times = [], temps = [];
    for (let h = 0; h < 24; h++) { times.push(`${s}T${String(h).padStart(2, "0")}:00`); temps.push(h < 6 ? -6 + (i % 5) : 6 + (i % 7)); }
    recs[d] = Object.values(C.dailyFromHourly(times, temps))[0];
  }
  // Tankzeiten abwechselnd morgens und abends; Liter exakt nach 0,15 l je Heizgrad (Basis 16)
  const times = ["2026-11-01T07:00", "2026-11-07T21:00", "2026-11-14T08:30", "2026-11-20T19:00", "2026-11-27T06:00", "2026-12-04T22:00"];
  const f = [fill(times[0], 30)];
  for (let i = 1; i < times.length; i++) {
    const a = C.timeIdx(times[i - 1]), b = C.timeIdx(times[i]); let H = 0;
    for (let d = Math.floor(a); d < b; d++) H += C.hddPart(recs[d], 16, Math.max(a, d) - d, Math.min(b, d + 1) - d);
    f.push(fill(times[i], 0.15 * H));
  }
  const m = C.fitWeather(C.weatherSamples(C.intervals(f, 0), { dayRec: (d) => recs[d] }));
  near(m.b, 0.15, 1e-6); near(m.a, 0, 1e-6);
});

test("Tank ab Tankzeitpunkt: abends voll, 2 l/Tag, 30 l → leer 15 Tage später abends", () => {
  const fillT = C.timeIdx("2026-12-01T18:00");
  const sim = C.simulateTank(30, fillT, (d, f0, f1) => 2 * (f1 - f0));
  near(sim.emptyD, fillT + 15); near(sim.left[1], 28);
});

test("Tank ab Tankzeitpunkt: kalte Nächte im Wettermodell", () => {
  const r = nightCold("2026-12-01"); const m = { a: 0, b: 0.1, base: 16 };
  // Verbrauch eines vollen Tages = 0,1 × (20·0,25 + 8·0,75) = 1,1 l
  near(C.usageOf(m, r, false), 1.1);
  near(C.usageOf(m, r, false, 0, 0.25), 0.5, 1e-9, "Nacht");
  near(C.usageOf(m, r, false, 0.25, 1), 0.6, 1e-9, "Tag");
  const sim = C.simulateTank(2.2, C.timeIdx("2026-12-01T06:00"), (d, f0, f1) => C.usageOf(m, r, false, f0, f1));
  // ab 6:00: Rest des Tages 0,6 + nächste Nacht 0,5 = 1,1 je 24 h → leer nach 2 Tagen
  near(sim.emptyD, C.timeIdx("2026-12-03T06:00"));
});

test("Heizjahr-Prognose: angefangener Tag zählt nur zum offenen Teil", () => {
  const f = [fill("2026-09-01T00:00", 60), fill("2026-11-20T18:00", 80 * 1.5)]; // bekannt bis 20.11. 18:00
  const ivs = C.intervals(f, 0);
  const fc = C.forecast(ivs, { yearStart: 8, today: new Date(2026, 10, 21), price: 2, dayRate: () => ({ rate: 4, u: 0.1 }) });
  near(fc.gapL, 4 * 0.25, 1e-9, "nur 18–24 Uhr am 20.11. geschätzt");
});

/* ---------- Pausen im Verbrauch pro Tag ---------- */
test("Verbrauch pro Tag zählt nur aktive Tage", () => {
  const f = [fill("2026-12-01T08:00", 20), fill("2026-12-20T18:00", 18)];
  const pz = [{ from: C.timeIdx("2026-12-10T00:00"), to: C.timeIdx("2026-12-16T12:00") }];
  const [iv] = C.intervals(f, 0, pz);
  near(iv.span, 19 + 10 / 24); near(iv.pausedDays, 6.5); near(iv.days, iv.span - 6.5); near(iv.rate, 18 / iv.days);
  // ohne Pausen wie bisher
  near(C.intervals(f, 0)[0].rate, 18 / iv.span);
});

test("Verteilen: Pausenzeit bekommt nichts ab, Summe bleibt", () => {
  const f = [fill("2026-12-01T08:00", 20), fill("2026-12-20T18:00", 18)];
  const pz = [{ from: C.timeIdx("2026-12-10T00:00"), to: C.timeIdx("2026-12-16T12:00") }];
  const ivs = C.intervals(f, 0, pz);
  near(C.share(ivs, new Date(2026, 11, 11), new Date(2026, 11, 16)).liters, 0, 1e-9, "mitten in der Pause");
  near(C.share(ivs, new Date(2026, 11, 1), new Date(2027, 0, 1)).liters, 18, 1e-9, "ganzer Monat");
  const a = C.share(ivs, new Date(2026, 11, 1), new Date(2026, 11, 10)).liters, b = C.share(ivs, new Date(2026, 11, 16), new Date(2026, 11, 31)).liters;
  near(a + b, 18, 1e-9);
});

test("Fast ganz pausiert: Mindestdauer, Liter bleiben erhalten", () => {
  const f = [fill("2026-12-01T08:00", 20), fill("2026-12-05T08:00", 1)];
  const pz = [{ from: C.timeIdx("2026-12-01T09:00"), to: null }];
  const ivs = C.intervals(f, 0, pz);
  near(ivs[0].days, C.MIN_GAP); near(C.share(ivs, null, null).liters, 1, 1e-9);
});
