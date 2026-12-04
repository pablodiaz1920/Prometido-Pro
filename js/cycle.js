// Motor del ciclo y utilidades de fecha.
// Compartido entre la app (index.html) y el service worker (notificaciones en segundo plano).
'use strict';

const pad2 = (n) => String(n).padStart(2, '0');

// Date -> 'YYYY-MM-DD' en hora LOCAL
function toISODate(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// 'YYYY-MM-DD' -> Date a medianoche local
function parseISODate(str) {
  const [y, m, d] = String(str || '').split('-').map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d);
}

function addDays(date, n) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + n);
}

function todayISO() {
  return toISODate(new Date());
}

// Días entre una fecha 'YYYY-MM-DD' y un Date (inmune a horario de verano)
function daysBetween(dateStr, dateObj) {
  const a = parseISODate(dateStr);
  if (!a) return 0;
  const utcA = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const utcB = Date.UTC(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate());
  return Math.round((utcB - utcA) / 86400000);
}

const PHASE_SHORT = { winter: 'Invierno', spring: 'Primavera', summer: 'Verano', autumn: 'Otoño' };
const PHASE_EMOJI = { winter: '🩸', spring: '🌱', summer: '☀️', autumn: '🍂' };

function cycleParams(config) {
  const cycleLen = Math.min(45, Math.max(20, parseInt(config.cycleLength, 10) || 28));
  const periodDur = Math.min(10, Math.max(2, parseInt(config.periodDuration, 10) || 5));
  // La fase lútea dura ~14 días casi siempre; lo que varía es la folicular.
  // Por eso la ovulación se estima contando 14 días hacia atrás desde la próxima regla.
  const ovulationDay = Math.max(periodDur + 3, cycleLen - 14);
  return {
    cycleLen,
    periodDur,
    ovulationDay,
    ranges: {
      winter: [1, periodDur],
      spring: [periodDur + 1, ovulationDay - 2],
      summer: [ovulationDay - 1, ovulationDay + 2],
      autumn: [ovulationDay + 3, cycleLen]
    }
  };
}

function phaseKeyFor(params, dayInCycle) {
  for (const key of ['winter', 'spring', 'summer']) {
    const [from, to] = params.ranges[key];
    if (dayInCycle >= from && dayInCycle <= to) return key;
  }
  return 'autumn';
}

// Duraciones reales de sus ciclos según los inicios de regla registrados
const LONG_CYCLE_MAX = 90;
function cycleLengthsFrom(history = []) {
  const h = [...new Set(history)].filter((d) => parseISODate(d)).sort();
  const lens = [];
  for (let i = 1; i < h.length; i++) {
    const len = daysBetween(h[i - 1], parseISODate(h[i]));
    if (len >= 20 && len <= LONG_CYCLE_MAX) lens.push(len);
  }
  return lens;
}

// Ventana en la que suele llegar la regla (en días de ciclo).
// Con historial usa su ciclo más corto y más largo; sin historial, ±3 días.
function expectedWindow(config, history = []) {
  const typical = cycleParams(config).cycleLen;
  const lens = cycleLengthsFrom(history).slice(-12);
  if (lens.length >= 2) {
    return { earliest: Math.min(typical, ...lens), latest: Math.max(typical, ...lens), typical, fromHistory: true, samples: lens.length };
  }
  return { earliest: typical - 3, latest: typical + 3, typical, fromHistory: false, samples: lens.length };
}

// Estado del ciclo para una fecha.
// - Días ANTERIORES a la última regla: se usan los inicios de regla reales registrados.
// - Si la regla ya debía haber llegado y no se ha registrado, NO se reinicia el ciclo:
//   se sigue contando (Día 35, 40…) y se marca como "en espera / retraso".
function cycleStateFor(config, targetDate = new Date(), history = []) {
  const params = cycleParams(config);
  const typical = params.cycleLen;
  const last = config.lastPeriodDate || todayISO();
  const targetISO = toISODate(targetDate);
  const hist = [...new Set([...(history || []), last])].filter((d) => parseISODate(d)).sort();
  const win = expectedWindow(config, hist);
  const base = { cycleLen: typical, targetDate, window: win, isLate: false, lateLevel: null, daysLate: 0, daysOverExpected: 0, phaseUncertain: false };

  // 1) Fecha dentro de un ciclo ya terminado (entre dos reglas registradas)
  let anchor = null;
  for (const d of hist) if (d <= targetISO) anchor = d;
  const next = anchor ? hist.find((d) => d > anchor) : null;
  if (anchor && next && anchor !== last) {
    const len = daysBetween(anchor, parseISODate(next));
    const p = cycleParams({ ...config, cycleLength: Math.min(45, Math.max(20, len)) });
    const day = daysBetween(anchor, targetDate) + 1;
    const key = day > p.cycleLen ? 'autumn' : phaseKeyFor(p, day);
    return { ...base, dayInCycle: day, cycleLen: len, phase: PHASES[key], phaseStartsToday: p.ranges[key][0] === day, daysToNextPeriod: len - day + 1, params: p, anchor };
  }

  const diff = daysBetween(last, targetDate);
  const diffToday = daysBetween(last, new Date());
  const overdueNow = diffToday >= typical; // hoy ya pasó la fecha esperada sin registrar regla

  // 2) Zona de espera / retraso
  if (diff >= typical && overdueNow) {
    const day = diff + 1;
    const irregular = !!config.irregular;
    // Un ciclo de N días significa que la regla llega el día N+1; el retraso cuenta desde el día siguiente.
    const lateFrom = irregular ? win.latest : typical;
    let lateLevel = 'late';
    if (day >= 60) lateLevel = 'long';
    else if (day <= lateFrom + 1) lateLevel = 'window';
    return {
      ...base,
      dayInCycle: day,
      phase: PHASES.autumn,
      phaseStartsToday: false,
      daysToNextPeriod: 0,
      params,
      anchor: last,
      isLate: true,
      lateLevel,
      daysOverExpected: day - typical,
      daysLate: Math.max(0, day - lateFrom - 1),
      irregular,
      phaseUncertain: true,
      isFuture: targetISO > todayISO()
    };
  }

  // 3) Ciclo normal (y proyección de ciclos futuros cuando no hay retraso)
  const day = diff >= 0 ? (diff % typical) + 1 : ((diff % typical) + typical) % typical + 1;
  const key = phaseKeyFor(params, day);
  return { ...base, dayInCycle: day, phase: PHASES[key], phaseStartsToday: params.ranges[key][0] === day, daysToNextPeriod: typical - day + 1, params, anchor: last };
}

// Número estable a partir de un texto (para rotar misiones de forma predecible)
function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// 3 misiones del día, distintas cada día pero iguales durante todo ese día
function dailyMissions(phase, iso, count = 3) {
  const pool = phase.missions.slice();
  let seed = hashString(iso + phase.id);
  const picked = [];
  while (picked.length < count && pool.length) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    picked.push(pool.splice(seed % pool.length, 1)[0]);
  }
  return picked;
}

// Texto de la notificación del día
function dailyBriefing(config, date = new Date(), history = []) {
  const s = cycleStateFor(config, date, history);
  const name = config.fiancéeName || 'Ella';
  const p = s.phase;
  const mission = dailyMissions(p, toISODate(date))[0];
  const missionLine = `🎯 Misión: ${mission ? mission.text : ''}`;

  if (s.isLate) {
    const titles = {
      window: `⏳ ${name}: Día ${s.dayInCycle} · la regla aún no llega${s.irregular ? ' (dentro de su rango)' : ''}`,
      late: `⏰ ${name}: regla retrasada ${s.daysLate} día${s.daysLate === 1 ? '' : 's'}`,
      long: `⏰ ${name}: Día ${s.dayInCycle} sin regla`
    };
    const bodies = {
      window: s.irregular
        ? 'Su ciclo varía; todavía es normal para ella. Si llega, regístrala con "Le bajó hoy".'
        : 'Hoy era el día previsto. Uno o dos días de diferencia son normales. Si llega, regístrala en la app.',
      late: 'Paciencia y cero presión: no le preguntes a diario. Si llega, regístrala en la app.',
      long: 'Lleva bastante tiempo sin regla: puede ser buen momento para comentarlo con su ginecóloga.'
    };
    return { title: titles[s.lateLevel], body: `${bodies[s.lateLevel]}\n${missionLine}`, state: s };
  }

  let title = `${PHASE_EMOJI[p.id]} ${name}: Día ${s.dayInCycle} · ${PHASE_SHORT[p.id]}`;
  if (s.phaseStartsToday && s.dayInCycle !== 1) title = `${PHASE_EMOJI[p.id]} Hoy empieza el ${PHASE_SHORT[p.id]} de ${name}`;
  if (s.dayInCycle === 1) title = `🩸 ${name}: Día 1 del ciclo (Invierno)`;
  else if (s.daysToNextPeriod === 1) title = `🩸 Mañana podría bajarle la regla a ${name}`;
  return { title, body: `${p.goldenRule}\n${missionLine}`, state: s };
}
