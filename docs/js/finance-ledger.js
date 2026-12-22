(function (root) {
  'use strict';

  var isNode = typeof module === 'object' && module.exports;
  var history = isNode ? require('./sales-history.js') : root.salesHistory;
  var COLLECTION = 'operating_expenses';

  function monthRange(month) {
    if (typeof month !== 'string' || !/^(20\d{2})-(0[1-9]|1[0-2])$/.test(month)) return null;
    var date = new Date(month + '-01T00:00:00Z');
    date.setUTCMonth(date.getUTCMonth() + 1);
    return { start: month + '-01', end: date.toISOString().slice(0, 10) };
  }

  function expenseInput(day, concept, amount) {
    var range = monthRange(typeof day === 'string' ? day.slice(0, 7) : '');
    var parsed = new Date(day + 'T00:00:00Z');
    concept = typeof concept === 'string' ? concept.trim() : '';
    if (!range || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day ||
        !concept || concept.length > 120 || !Number.isSafeInteger(amount) || amount < 1 || amount > 999999999) {
      return null;
    }
    return { day: day, concept: concept, amount: amount };
  }

  function summarize(month, sales, expenses) {
    var range = monthRange(month);
    if (!range || !Array.isArray(sales) || !Array.isArray(expenses)) return null;
    var revenue = 0;
    var spent = 0;
    for (var sale of sales) {
      var day = history.diaDeVenta(sale);
      if (day < range.start || day >= range.end) continue;
      var amount = typeof sale.amount === 'string' && /^\d+(?:\.0+)?$/.test(sale.amount) ? Number(sale.amount) : sale.amount;
      if (!Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(revenue + amount)) return null;
      revenue += amount;
    }
    for (var expense of expenses) {
      if (!expense || !expenseInput(expense.day, expense.concept, expense.amount) || expense.day < range.start || expense.day >= range.end) return null;
      if (expense.voided_at) continue;
      if (!Number.isSafeInteger(spent + expense.amount)) return null;
      spent += expense.amount;
    }
    var net = revenue - spent;
    return { revenue: revenue, spent: spent, net: net, margin: revenue ? net * 100 / revenue : null };
  }

  if (isNode) { module.exports = { monthRange: monthRange, expenseInput: expenseInput, summarize: summarize }; return; }

  var $ = function (id) { return document.getElementById(id); };
  var money = { format: function (n) { n = Math.round(Number(n) || 0); return (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('es-CO'); } };
  var expenses = null;
  var sales = null;
  var queryId = 0;
  var busy = false;
  var status = '';

  function firebaseUser() { return root.firebase && root.firebase.auth && root.firebase.auth().currentUser; }
  function collection() { return root.firebase.firestore().collection(COLLECTION); }
  function timestamp() { return root.firebase.firestore.FieldValue.serverTimestamp(); }

  function paint() {
    if (!$('finPanel').open) return;
    var result = summarize($('finMonth').value, sales, expenses);
    $('finRevenue').textContent = result ? money.format(result.revenue) : '—';
    $('finExpenses').textContent = result ? money.format(result.spent) : '—';
    $('finNet').textContent = result ? money.format(result.net) : '—';
    $('finNet').className = 'stat-val' + (result ? (result.net < 0 ? ' c-yellow' : ' c-green') : '');
    $('finMargin').textContent = result && result.margin !== null ? result.margin.toLocaleString('es-CO', { maximumFractionDigits: 1 }) + ' %' : '—';
    $('finState').textContent = status || (result ? '' : 'Esperando ingresos y gastos del mes.');
    $('finSave').disabled = busy || !firebaseUser() || !Array.isArray(expenses);
    var body = $('finRows');
    body.textContent = '';
    (expenses || []).forEach(function (expense) {
      var row = document.createElement('tr');
      [expense.day, expense.concept, money.format(expense.amount), expense.voided_at ? 'Anulado' : 'Registrado'].forEach(function (text) {
        var cell = document.createElement('td'); cell.textContent = text; row.appendChild(cell);
      });
      var action = document.createElement('td');
      if (!expense.voided_at) {
        var button = document.createElement('button');
        button.type = 'button'; button.className = 'btn btn-sm btn-ghost'; button.textContent = 'Anular';
        button.disabled = busy;
        button.addEventListener('click', function () { voidExpense(expense); });
        action.appendChild(button);
      }
      row.appendChild(action);
      body.appendChild(row);
    });
  }

  async function load() {
    var request = ++queryId;
    var month = $('finMonth').value;
    var range = monthRange(month);
    expenses = null;
    status = range ? 'Consultando gastos…' : 'Elige un mes válido.';
    if (!firebaseUser()) status = 'Gastos disponibles con la sesión administrativa de Firebase.';
    paint();
    if (!range || !firebaseUser()) return;
    try {
      var snapshot = await collection().where('day', '>=', range.start).where('day', '<', range.end)
        .orderBy('day', 'desc').limit(501).get({ source: 'server' });
      if (request !== queryId) return;
      if (snapshot.size > 500) {
        status = 'El mes supera los 500 registros. El resultado queda pendiente de una lectura completa.';
      } else {
        expenses = snapshot.docs.map(function (doc) { return Object.assign({}, doc.data(), { id: doc.id }); });
        status = '';
      }
    } catch (error) {
      if (request !== queryId) return;
      status = error.code === 'permission-denied' ? 'Tu sesión no tiene acceso al libro de gastos.'
        : 'No se pudo consultar el libro de gastos.';
    }
    paint();
  }

  async function save(event) {
    event.preventDefault();
    var user = firebaseUser();
    if (busy || !user || !Array.isArray(expenses)) return;
    var entry = expenseInput($('finDay').value, $('finConcept').value, $('finAmount').valueAsNumber);
    if (!entry) { $('finAction').textContent = 'Revisa fecha, concepto y valor.'; return; }
    busy = true;
    paint();
    try {
      await collection().add(Object.assign(entry, { author: user.uid, created_at: timestamp() }));
      $('finConcept').value = '';
      $('finAmount').value = '';
      $('finMonth').value = entry.day.slice(0, 7);
      $('finAction').textContent = 'Gasto registrado.';
      await load();
    } catch (_) {
      $('finAction').textContent = 'No se confirmó el registro. Reabre el mes antes de reintentar.';
      expenses = null;
    } finally { busy = false; paint(); }
  }

  async function voidExpense(expense) {
    var user = firebaseUser();
    if (busy || !user || !root.confirm('¿Anular este gasto? El registro seguirá en el historial.')) return;
    busy = true;
    paint();
    try {
      await collection().doc(expense.id).update({ voided_at: timestamp(), voided_by: user.uid });
      $('finAction').textContent = 'Gasto anulado.';
      await load();
    } catch (_) {
      $('finAction').textContent = 'No se confirmó la anulación. Reabre el mes para comprobar el estado.';
      expenses = null;
    } finally { busy = false; paint(); }
  }

  if ($('finPanel')) {
    var today = history.diaBogota(new Date());
    $('finMonth').value = today.slice(0, 7);
    $('finDay').value = today;
    $('finPanel').addEventListener('toggle', function () { if (this.open) load(); });
    $('finMonth').addEventListener('change', load);
    $('finForm').addEventListener('submit', save);
  }
  root.financeLedger = { setSales: function (list) {
    sales = Array.isArray(list) ? list : null;
    if ($('finPanel')) paint();
  } };
})(typeof window === 'object' ? window : this);
