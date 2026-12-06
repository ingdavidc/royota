/**
 * Contadores de operaciones Firestore por componente y colección (solo memoria).
 * Lecturas = documentos devueltos (mín. 1 por consulta), escrituras/eliminaciones = operaciones del commit.
 * Presupuesto diario orientativo (Spark: 50k/20k/20k); el día se reinicia a las 08:00Z (medianoche Pacífico).
 */
'use strict';

const BUDGET = { reads: 10000, writes: 3000, deletes: 1000 };
const state = { day: null, total: { reads: 0, writes: 0, deletes: 0, calls: 0, errors429: 0 }, by: new Map() };

function dayKey(now = Date.now()) { return new Date(now - 8 * 3600 * 1000).toISOString().slice(0, 10); }

function rollover(now = Date.now()) {
  const k = dayKey(now);
  if (state.day !== k) {
    state.day = k;
    state.total = { reads: 0, writes: 0, deletes: 0, calls: 0, errors429: 0 };
    state.by = new Map();
  }
}

function componentFromStack(stack) {
  const lines = String(stack || '').split('\n').slice(1);
  let fallback = null;
  for (const l of lines) {
    const m = l.match(/[\\/]src[\\/](?:services[\\/]|routes[\\/]|utils[\\/]|jobs[\\/])?([\w.-]+)\.js/);
    if (!m || /^firestore-(client|metrics)$/.test(m[1])) continue;
    if (m[1] === 'firestore-store') { fallback = fallback || m[1]; continue; }
    return m[1];
  }
  return fallback || 'otro';
}

function record({ component, collection, reads = 0, writes = 0, deletes = 0, status = 200, now = Date.now() }) {
  rollover(now);
  const key = `${component}|${collection || '-'}`;
  const e = state.by.get(key) || { component, collection: collection || '-', reads: 0, writes: 0, deletes: 0, calls: 0 };
  e.reads += reads; e.writes += writes; e.deletes += deletes; e.calls += 1;
  state.by.set(key, e);
  state.total.reads += reads; state.total.writes += writes; state.total.deletes += deletes; state.total.calls += 1;
  if (status === 429) state.total.errors429 += 1;
}

function snapshot(now = Date.now()) {
  rollover(now);
  const rows = [...state.by.values()].sort((a, b) => (b.reads + b.writes + b.deletes) - (a.reads + a.writes + a.deletes));
  return { day: state.day, budget: BUDGET, total: { ...state.total }, byComponent: rows };
}

function usageRatio() {
  rollover();
  return Math.max(state.total.reads / BUDGET.reads, state.total.writes / BUDGET.writes, state.total.deletes / BUDGET.deletes);
}

// Con estos valores diarios se pausan tareas no esenciales (el límite gratuito es 50k/20k/20k).
const SOFT_LIMIT = { reads: 35000, writes: 14000, deletes: 14000 };
function lowConsumptionMode() {
  rollover();
  return state.total.reads >= SOFT_LIMIT.reads || state.total.writes >= SOFT_LIMIT.writes || state.total.deletes >= SOFT_LIMIT.deletes;
}

function reset() { state.day = null; rollover(); }

module.exports = { lowConsumptionMode, SOFT_LIMIT, record, snapshot, usageRatio, componentFromStack, reset, BUDGET };
