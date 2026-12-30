/*
 * Standheizung Tracker – Rechenlogik (ohne Oberfläche, damit sie getestet werden kann).
 *
 * Alle Zeitrechnungen laufen über ganze Kalendertage (Tagesindex), nicht über
 * Millisekunden. Dadurch stimmen die Rechnungen auch über die Zeitumstellung.
 */
(function (root) {
  "use strict";

  const DAY = 86400000;

  /** Gradtagszahlen-Promille (Anteil am Jahresheizbedarf je Monat, Jan … Dez), Summe 1000. */
  const GTZ = [170, 150, 130, 80, 40, 13.3, 13.3, 13.4, 30, 80, 120, 160];

  /** "YYYY-MM-DD" → Date (lokale Mitternacht). */
  function parseD(s) {
    const [y, m, d] = String(s).slice(0, 10).split("-").map(Number);
    return new Date(y, m - 1, d);
  }
  /** Date → Tagesindex (ganze Tage seit 1970-01-01, unabhängig von Zeitzone/Sommerzeit). */
  function dayIdx(date) {
    return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY);
  }
  /** Tagesindex → Date (lokale Mitternacht). */
  function dateOf(i) {
    const u = new Date(i * DAY);
    return new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate());
  }
  function monthOf(i) { return new Date(i * DAY).getUTCMonth(); }
  function daysInMonth(y, m) { return new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); }
  /** Anteil eines einzelnen Tages am Jahresheizbedarf laut Gradtagszahlen (Summe über ein Jahr ≈ 1000). */
  function weight(i) {
    const u = new Date(i * DAY);
    return GTZ[u.getUTCMonth()] / daysInMonth(u.getUTCFullYear(), u.getUTCMonth());
  }
  const toIdx = (d) => (d == null ? null : typeof d === "number" ? d : dayIdx(d));

  /** Zeitpunkt als Tagesindex mit Bruchteil (Ortszeit): "2026-11-29T18:00" → Tag + 0,75.
      Ohne Uhrzeit (ältere Einträge) gilt 12:00 Uhr – der Fehler ist so an beiden Enden am kleinsten.
      Gerechnet wird in Wanduhr-Zeit; an den zwei Umstellungstagen weicht das höchstens 1 Stunde ab. */
  function timeIdx(s) {
    const str = String(s);
    const m = /T(\d{1,2}):(\d{2})/.exec(str);
    const frac = m ? (Math.min(23, +m[1]) * 60 + Math.min(59, +m[2])) / 1440 : 0.5;
    return dayIdx(parseD(str)) + frac;
  }
  /** Date-Objekt (mit Uhrzeit) → Tagesindex mit Bruchteil. */
  function timeOfDate(d) {
    return dayIdx(d) + (d.getHours() * 60 + d.getMinutes()) / 1440;
  }
  /** Tagesindex mit Bruchteil → Date (Ortszeit). */
  function dateTimeOf(t) {
    const d = Math.floor(t), mins = Math.round((t - d) * 1440);
    const x = dateOf(d); x.setHours(0, mins, 0, 0); return x;
  }
  /** Mindestabstand zweier Vollbetankungen, damit ein eigener Abschnitt entsteht (sonst zusammengelegt). */
  const MIN_GAP = 0.5;

  /* ---------- Heizjahr ---------- */
  function normStart(sm) { sm = +sm; return sm >= 0 && sm < 12 && Number.isInteger(sm) ? sm : 8; }
  /** Heizjahr (Startjahr) eines Datums. Beginn im Monat sm (0 = Januar … 8 = September). */
  function hjOf(date, sm) {
    sm = normStart(sm);
    return date.getMonth() >= sm ? date.getFullYear() : date.getFullYear() - 1;
  }
  /** [Beginn, Ende) eines Heizjahres als Date. */
  function hjRange(y, sm) {
    sm = normStart(sm);
    return [new Date(y, sm, 1), new Date(y + 1, sm, 1)];
  }

  /* ---------- Abschnitte zwischen Vollbetankungen ----------
     Liter eines Abschnitts = alles, was bis einschließlich der nächsten Vollbetankung
     nachgetankt wurde (= in der Zeit verbraucht).
     Kosten: Mit Tankgröße nach FIFO – verbraucht wird zuerst der älteste Sprit im Tank,
     zu dem Preis, zu dem er gekauft wurde. Ohne Tankgröße: Preis der Nachfüllung. */
  const ppl = (x) => (x.liters ? (x.total || 0) / x.liters : 0);
  function sortFills(fills) {
    return [...fills].sort((a, b) => timeIdx(a.date) - timeIdx(b.date) || (a.created || 0) - (b.created || 0));
  }

  /** pauses (optional): pausierte Zeit zählt nicht als Verbrauchszeit – Liter pro Tag beziehen sich
      auf die aktiven Tage, und beim Verteilen auf Zeiträume bekommt die Pausenzeit nichts ab. */
  function intervals(fills, cap, pauses) {
    const pz = pauses && pauses.length ? pauses : null;
    const f = sortFills(fills);
    const fifo = cap > 0;
    const out = [];
    let start = null, accL = 0, accC = 0, members = [];
    let q = [], lastP = 0;

    const take = (L, fallbackP) => {
      let cost = 0, rest = L;
      while (rest > 1e-9 && q.length) {
        const lot = q[0], t = Math.min(rest, lot.l);
        cost += t * lot.p; lot.l -= t; rest -= t; lastP = lot.p;
        if (lot.l <= 1e-9) q.shift();
      }
      if (rest > 1e-9) cost += rest * (lastP || fallbackP); // Angaben passen nicht zur Tankgröße
      return cost;
    };
    const reset = (x) => { start = x; q = [{ l: cap, p: ppl(x) }]; lastP = ppl(x); };

    for (const x of f) {
      if (start === null) { if (x.full) reset(x); continue; }
      accL += x.liters || 0; accC += x.total || 0; members.push(x);
      if (!x.full) { if (fifo) q.push({ l: x.liters || 0, p: ppl(x) }); continue; }

      // Abschnitt von Tankzeitpunkt zu Tankzeitpunkt (Bruchteile von Tagen)
      const a = timeIdx(start.date), b = timeIdx(x.date), d = b - a;
      const fallbackP = accL ? accC / accL : 0;
      const cost = fifo ? take(accL, fallbackP) : accC;
      if (fifo) q.push({ l: x.liters || 0, p: ppl(x) });

      if (d >= MIN_GAP) {
        // aktive (nicht pausierte) Tage; mindestens ein halber Tag, falls fast alles pausiert war
        const act = pz ? Math.max(Math.min(d, MIN_GAP), d * (1 - pausedShare(pz, a, b))) : d;
        out.push({ from: dateOf(Math.floor(a)), to: dateOf(Math.floor(b)), fromD: a, toD: b, days: act, span: d, pausedDays: d - act, pz,
          liters: accL, cost, paid: accC,
          rate: accL / act, costRate: cost / act, price: accL ? cost / accL : 0, end: x, members: [...members] });
        start = x;
      } else if (out.length) {
        // Zweite Vollbetankung kurz danach (< 12 h): gehört zum vorigen Abschnitt
        const last = out[out.length - 1];
        last.liters += accL; last.cost += cost; last.paid += accC;
        last.rate = last.liters / last.days; last.costRate = last.cost / last.days;
        last.price = last.liters ? last.cost / last.liters : 0; last.end = x; last.members.push(...members);
        start = x;
      } else {
        reset(x); // noch kein Abschnitt: neuer Startpunkt
      }
      accL = 0; accC = 0; members = [];
    }
    return out;
  }

  /** Verbrauch/Kosten der Abschnitte anteilig im Zeitraum [a, b) (Date, Tagesindex oder null = offen). */
  function share(ivs, a, b) {
    const ai = toIdx(a), bi = toIdx(b);
    let L = 0, C = 0, D = 0;
    for (const iv of ivs) {
      const s = Math.max(iv.fromD, ai == null ? -Infinity : ai);
      const e = Math.min(iv.toD, bi == null ? Infinity : bi);
      if (e > s) {
        // nur aktive Zeit bekommt Verbrauch; über den ganzen Abschnitt ergibt das genau seine Liter
        let d = e - s;
        if (iv.pz) {
          const raw = iv.span - iv.span * pausedShare(iv.pz, iv.fromD, iv.toD);   // tatsächlich aktive Zeit
          d = raw > 1e-9
            ? d * (1 - pausedShare(iv.pz, s, e)) * (iv.days / raw)                 // (Faktor ≠ 1 nur bei Mindestdauer)
            : d * (iv.days / iv.span);                                              // ganz pausiert: gleichmäßig
        }
        L += iv.rate * d; C += iv.costRate * d; D += d;
      }
    }
    return { liters: L, cost: C, days: D };
  }

  /** Abschnitt, der den Zeitpunkt i enthält (bei ganzen Tagen: Tagesmitte), sonst null. */
  function rateAt(ivs, i) {
    const t = Number.isInteger(i) ? i + 0.5 : i;
    for (const iv of ivs) if (t >= iv.fromD && t < iv.toD) return iv;
    return null;
  }
  /** Welcher Anteil von Tag d (0…1) durch bekannte Abschnitte abgedeckt ist. */
  function knownFrac(ivs, d) {
    let f = 0;
    for (const iv of ivs) { const s = Math.max(iv.fromD, d), e = Math.min(iv.toD, d + 1); if (e > s) f += e - s; }
    return Math.min(1, f);
  }

  /* ---------- Prognose fürs Heizjahr ----------
     1. Heizkurve: Tagesanteile aus den Gradtagszahlen (kalte Monate viel, Sommer fast nichts).
     2. Skalierung k: bekannter Verbrauch der letzten ≤ 365 Tage ÷ Summe der Kurvenanteile dieser Tage.
        → geschätzter Verbrauch eines Tages = k × Kurvenanteil.
     3. Ab dem 2. Jahr: Für Kalendermonate, die aus früheren Heizjahren bekannt sind (≥ 20 Tage),
        wird der eigene Wert (l/Tag) statt der Kurve verwendet.
     4. Kosten der geschätzten Liter mit dem zuletzt bezahlten Literpreis.
     5. Spanne: Unsicherheit je geschätztem Tag – Kurve 45 % (kaum Daten) … 15 % (ein Jahr Daten),
        eigene Monatswerte 12 %. */
  function forecast(ivs, opts) {
    if (!ivs || !ivs.length) return null;
    const sm = normStart(opts.yearStart);
    const today = opts.today || new Date();
    const T = dayIdx(today);
    const y = hjOf(today, sm);
    const [Ad, Bd] = hjRange(y, sm);
    const A = dayIdx(Ad), B = dayIdx(Bd);
    const firstFrom = ivs[0].fromD, lastTo = ivs[ivs.length - 1].toD;
    const price = opts.price != null ? opts.price : ivs[ivs.length - 1].price;

    // 2. Skalierung aus bis zu einem Jahr bekannter Daten
    const kFrom = Math.max(firstFrom, lastTo - 365);
    let kL = 0, kW = 0;
    for (let d = Math.floor(kFrom); d < lastTo; d++) {
      const s = share(ivs, Math.max(d, kFrom), Math.min(d + 1, lastTo));
      if (s.days > 0) { kL += s.liters; kW += weight(d) * s.days; }
    }
    const k = kW > 0 ? kL / kW : 0;
    const coverage = Math.min(1, kW / 1000);
    const uProfile = 0.45 - 0.30 * coverage;
    const uOwn = 0.12;

    // 3. Eigene Monatswerte aus früheren Heizjahren
    const acc = Array.from({ length: 12 }, () => ({ L: 0, D: 0 }));
    for (let d = Math.floor(firstFrom); d < Math.min(A, lastTo); d++) {
      const s = share(ivs, d, Math.min(d + 1, A));
      if (s.days > 0) { const m = monthOf(d); acc[m].L += s.liters; acc[m].D += s.days; }
    }
    const own = acc.map((a) => (a.D >= 20 ? a.L / a.D : null));

    // Monate des Heizjahres
    const months = [];
    for (let i = 0; i < 12; i++) {
      const ms = dayIdx(new Date(Ad.getFullYear(), Ad.getMonth() + i, 1));
      const me = dayIdx(new Date(Ad.getFullYear(), Ad.getMonth() + i + 1, 1));
      const s = share(ivs, ms, me);
      months.push({ date: dateOf(ms), startD: ms, endD: me, actualL: s.liters, actualC: s.cost,
        estL: 0, estC: 0, estPastL: 0, own: false });
    }

    let gapL = 0, restL = 0, uC = 0, ownDays = 0, preDays = 0, wxDays = 0;
    for (let d = A; d < B; d++) {
      const kf = knownFrac(ivs, d);   // Teil des Tages, der schon durch Tankfüllungen bekannt ist
      const open = 1 - kf;
      if (open <= 1e-9) continue;
      const m = monthOf(d);
      // Wetterbasierter Tageswert (gelerntes Modell × Heizgrade), falls vorhanden
      const wx = opts.dayRate ? opts.dayRate(d) : null;
      const useOwn = !wx && own[m] != null;
      // pausierte Zeit verbraucht nichts (opts.pauseShare(d) = Anteil des Tages in Pausen)
      const ps = opts.pauseShare ? Math.min(open, opts.pauseShare(d)) : 0;
      const r = (wx ? wx.rate : useOwn ? own[m] : k * weight(d)) * (open - ps);
      if (useOwn) ownDays++;
      if (wx) wxDays++;
      if (d + 1 <= firstFrom) preDays++;
      const mo = months[Math.min(11, months.findIndex((x) => d >= x.startD && d < x.endD))];
      mo.estL += r; mo.estC += r * price; if (useOwn) mo.own = true;
      if (d < T) { gapL += r; mo.estPastL += r; } else restL += r;
      uC += r * price * (wx ? wx.u : useOwn ? uOwn : uProfile);
    }

    const known = share(ivs, A, B);
    const spent = known.cost + gapL * price;
    const rest = restL * price;
    const total = spent + rest;
    return {
      y, from: Ad, to: Bd, price, k,
      knownL: known.liters, knownC: known.cost, gapL, restL,
      spent, rest, total,
      low: Math.max(known.cost, total - uC), high: total + uC,
      liters: known.liters + gapL + restL,
      months, usedOwn: ownDays > 0, usedWeather: wxDays > 0, preTracking: preDays > 0, coverage,
      lastKnown: dateOf(Math.floor(lastTo)),
    };
  }

  /** Tankstand-Schätzung: Tank war am Tag der letzten Vollbetankung voll, Verbrauch mit rate l/Tag. */
  function tankLeft(cap, rate, fillDate, today) {
    if (!(cap > 0) || !(rate > 0)) return null;
    const since = Math.max(0, dayIdx(today) - dayIdx(fillDate));
    const left = Math.max(0, cap - rate * since);
    return { left, pct: (left / cap) * 100, daysLeft: left / rate, emptyD: dayIdx(fillDate) + cap / rate };
  }

  /* ---------- Wetter: Heizgrade, Lernmodell, Pausen, Tank-Simulation ----------
     Heizgrade (Gradtage) eines Tages = Σ über die Stunden max(0, Basis − Temperatur) / Stunden.
     Weil die passende Basistemperatur je Fahrzeug/Isolierung verschieden ist, werden sie für
     mehrere Basen gespeichert; das Modell sucht sich die beste aus. */
  const BASES = [12, 14, 16, 18, 20];
  const DEFAULT_BASE = 16;

  /** Stundenwerte (ISO-Zeit lokal, °C) → { Tagesindex: { h:[Gradtage je Basis], q:[4 Blöcke × Basen], tmin, tmax } }.
      q = mittlere Heizgrade in den Blöcken 0–6, 6–12, 12–18, 18–24 Uhr (die Nacht ist meist am kältesten),
      damit Abschnitte, die mitten am Tag beginnen oder enden, richtig gewichtet werden.
      Nur Tage mit ≥ 20 Stunden; q nur, wenn jeder Block ≥ 4 Stunden hat. */
  function dailyFromHourly(times, temps) {
    const acc = {};
    for (let i = 0; i < times.length; i++) {
      const v = temps[i];
      if (v == null || !isFinite(v)) continue;
      const d = dayIdx(parseD(times[i]));
      const hm = /T(\d{1,2})/.exec(times[i]); const blk = hm ? Math.min(3, Math.floor(+hm[1] / 6)) : 0;
      const o = acc[d] || (acc[d] = { s: BASES.map(() => 0), n: 0, tmin: Infinity, tmax: -Infinity,
        qs: [0, 1, 2, 3].map(() => BASES.map(() => 0)), qn: [0, 0, 0, 0] });
      BASES.forEach((b, k) => { const x = Math.max(0, b - v); o.s[k] += x; o.qs[blk][k] += x; });
      o.n++; o.qn[blk]++; o.tmin = Math.min(o.tmin, v); o.tmax = Math.max(o.tmax, v);
    }
    const out = {};
    for (const [d, o] of Object.entries(acc)) {
      if (o.n < 20) continue;
      const r = { h: o.s.map((x) => x / o.n), tmin: o.tmin, tmax: o.tmax };
      if (o.qn.every((n) => n >= 4)) r.q = o.qs.map((row, b) => row.map((x) => x / o.qn[b]));
      out[d] = r;
    }
    return out;
  }

  const interp = (row, base) => {
    const x = (Math.min(BASES[BASES.length - 1], Math.max(BASES[0], base)) - BASES[0]) / 2;
    const i = Math.floor(x), f = x - i;
    return i >= BASES.length - 1 ? row[BASES.length - 1] : row[i] * (1 - f) + row[i + 1] * f;
  };
  /** Gradtage eines Tagesdatensatzes zur Basis (zwischen den gespeicherten Basen linear). */
  function hddAt(rec, base) {
    if (!rec) return null;
    return interp(rec.h, base);
  }
  /** Gradtage im Tagesausschnitt [f0, f1) (0 = Mitternacht, 1 = nächste Mitternacht).
      Mit Blockwerten nach Tageszeit gewichtet, sonst gleichmäßig über den Tag. */
  function hddPart(rec, base, f0 = 0, f1 = 1) {
    if (!rec) return null;
    if (f1 <= f0) return 0;
    if (!rec.q) return interp(rec.h, base) * (f1 - f0);
    let s = 0;
    for (let b = 0; b < 4; b++) {
      const o = Math.min(f1, (b + 1) / 4) - Math.max(f0, b / 4);
      if (o > 0) s += interp(rec.q[b], base) * o;
    }
    return s;
  }

  /** Klima je Kalendertag: Mittel aus mehreren Jahren (±3 Tage geglättet). Liefert d → Datensatz. */
  function climateFrom(records) {
    const byKey = new Map();
    const key = (d) => { const u = new Date(d * DAY); return u.getUTCMonth() * 31 + u.getUTCDate(); };
    for (const [d, r] of Object.entries(records)) {
      const k = key(+d), o = byKey.get(k) || { s: BASES.map(() => 0), n: 0 };
      r.h.forEach((x, j) => { o.s[j] += x; }); o.n++; byKey.set(k, o);
    }
    if (!byKey.size) return () => null;
    return (d) => {
      const s = BASES.map(() => 0); let n = 0;
      for (let off = -3; off <= 3; off++) {
        const o = byKey.get(key(d + off));
        if (o) { o.s.forEach((x, j) => { s[j] += x; }); n += o.n; }
      }
      return n ? { h: s.map((x) => x / n), climate: true } : null;
    };
  }

  /** Pausen: [{from: Tagesindex, to: Tagesindex|null}] – Ende exklusiv, null = läuft noch. */
  /* Pausen: [{from, to|null, note}] – Zeitpunkte als Tagesindex mit Bruchteil (wie Tankfüllungen),
     Ende exklusiv, to = null heißt "läuft noch". Ältere Pausen mit ganzen Tagen = jeweils 0:00 Uhr. */
  function isPaused(pauses, t) {
    return !!(pauses && pauses.some((p) => t >= p.from && (p.to == null || t < p.to)));
  }
  /** Anteil (0…1) des Zeitraums [t0, t1), der in Pausen liegt (überlappende Pausen zählen einmal). */
  function pausedShare(pauses, t0, t1) {
    if (!pauses || !pauses.length || t1 <= t0) return 0;
    const segs = pauses.map((p) => [Math.max(t0, p.from), Math.min(t1, p.to == null ? Infinity : p.to)])
      .filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
    let sum = 0, end = t0;
    for (const [a, b] of segs) { const s0 = Math.max(a, end); if (b > s0) { sum += b - s0; end = b; } }
    return Math.min(1, sum / (t1 - t0));
  }

  /** Lern-Stichproben: je Abschnitt (ab `since`) verbrauchte Liter, aktive Tage und deren Wetter.
      Abschnitte, in denen Wetter fehlt, werden übersprungen. */
  function weatherSamples(ivs, { dayRec, pauses, since }) {
    const out = [];
    for (const iv of ivs) {
      if (since != null && iv.fromD < since) continue;
      const parts = []; let ok = true, days = 0;
      for (let d = Math.floor(iv.fromD); d < iv.toD; d++) {
        const f0 = Math.max(iv.fromD, d) - d, f1 = Math.min(iv.toD, d + 1) - d;
        if (f1 <= f0) continue;
        const w = 1 - pausedShare(pauses, d + f0, d + f1);   // pausierte Zeit zählt nicht
        if (w <= 1e-9) continue;
        const r = dayRec(d);
        if (!r) { ok = false; break; }
        parts.push({ rec: r, f0, f1, w }); days += (f1 - f0) * w;
      }
      if (ok && parts.length) out.push({ liters: iv.liters, days, parts });
    }
    return out;
  }

  /** Liter = a·Tage + b·Gradtage (a, b ≥ 0) per kleinster Quadrate; bei wenig Daten nur b. */
  function fitAB(S) {
    let DD = 0, DH = 0, HH = 0, DL = 0, HL = 0, L = 0, D = 0, H = 0;
    for (const s of S) { DD += s.D * s.D; DH += s.D * s.H; HH += s.H * s.H; DL += s.D * s.L; HL += s.H * s.L; L += s.L; D += s.D; H += s.H; }
    const only = () => (H > 0.5 ? { a: 0, b: L / H } : { a: D ? L / D : 0, b: 0 });
    if (S.length < 3) return only();
    const det = DD * HH - DH * DH;
    if (Math.abs(det) < 1e-9 * DD * HH) return only();
    let a = (DL * HH - HL * DH) / det, b = (DD * HL - DH * DL) / det;
    if (a < 0) { a = 0; b = HH ? HL / HH : 0; }
    if (b < 0) { b = 0; a = DD ? DL / DD : 0; }
    return { a, b };
  }

  function fitWeather(samples) {
    if (!samples.length) return null;
    const tryBase = (base) => {
      const S = samples.map((s) => ({ L: s.liters, D: s.days, H: s.parts.reduce((x, p) => x + hddPart(p.rec, base, p.f0, p.f1) * (p.w ?? 1), 0) }));
      const m = fitAB(S);
      const sse = S.reduce((x, s) => x + (s.L - m.a * s.D - m.b * s.H) ** 2, 0);
      return { ...m, base, sse };
    };
    // Basistemperatur erst ab 4 Abschnitten aus den Daten wählen, sonst Standard (16 °C).
    // Nur wechseln, wenn eine andere Basis deutlich (≥ 10 %) besser passt: War es z. B. immer kälter
    // als 12 °C, sind "Basis 12 + Grundlast" und "Basis 16" nicht unterscheidbar – dann bleibt 16,
    // sonst würde im Sommer fälschlich eine Grundlast weiterlaufen.
    const std = tryBase(DEFAULT_BASE);
    const n = samples.length, meanL = samples.reduce((x, s) => x + s.liters, 0) / n;
    const rmse = (m) => Math.sqrt(m.sse / n);
    let best = std;
    if (n >= 4) for (const b of BASES) {
      const m = tryBase(b);
      // deutlich besser = mittlerer Fehler mindestens 3 % des typischen Abschnittsverbrauchs kleiner
      if (rmse(m) < rmse(best) - 1e-9 && rmse(std) - rmse(m) > 0.03 * meanL) best = m;
    }
    const days = samples.reduce((x, s) => x + s.days, 0);
    return { a: best.a, b: best.b, base: best.base, n: samples.length, days };
  }

  /** Verbrauch laut Modell für den Tagesausschnitt [f0, f1) (0 bei Pause, null ohne Wetter). */
  function usageOf(model, rec, paused, f0 = 0, f1 = 1) {
    if (paused) return 0;
    if (!model || !rec) return null;
    return model.a * (f1 - f0) + model.b * hddPart(rec, model.base, f0, f1);
  }

  /** Tank ab der letzten Vollbetankung (Zeitpunkt fillT mit Bruchteil, voll = cap) leerrechnen.
      useOf(d, f0, f1) → Liter im Ausschnitt [f0, f1) von Tag d, oder null (keine Daten).
      Schritte von je 24 h ab dem Tankzeitpunkt; left[i] = Inhalt bei fillT + i Tagen. */
  function simulateTank(cap, fillT, useOf, maxDays = 400) {
    const span = (t0, t1) => { // Verbrauch zwischen zwei Zeitpunkten, tageweise zerlegt
      let u = 0;
      for (let d = Math.floor(t0); d < t1; d++) {
        const f0 = Math.max(t0, d) - d, f1 = Math.min(t1, d + 1) - d;
        if (f1 <= f0) continue;
        const x = useOf(d, f0, f1);
        if (x == null) return null;
        u += x;
      }
      return u;
    };
    let left = cap; const out = [];
    for (let i = 0; i < maxDays; i++) {
      out.push(left);
      const t0 = fillT + i, u = span(t0, t0 + 1);
      if (u == null) return { left: out, emptyD: null, until: t0 };
      if (u > 0 && left - u <= 0) return { left: out, emptyD: t0 + left / u, until: t0 + 1 };
      left -= u;
    }
    return { left: out, emptyD: null, until: fillT + maxDays };
  }

  const Calc = { DAY, GTZ, parseD, dayIdx, dateOf, weight, daysInMonth, hjOf, hjRange,
    timeIdx, timeOfDate, dateTimeOf, MIN_GAP,
    BASES, DEFAULT_BASE, dailyFromHourly, hddAt, hddPart, climateFrom, isPaused, pausedShare, weatherSamples, fitWeather, usageOf, simulateTank,
    sortFills, intervals, share, forecast, tankLeft };
  if (typeof module !== "undefined" && module.exports) module.exports = Calc;
  else root.Calc = Calc;
})(typeof self !== "undefined" ? self : this);
