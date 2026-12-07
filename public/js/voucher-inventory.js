(function (root) {
  'use strict';

  var isNode = typeof module === 'object' && module.exports;
  var history = isNode ? require('./sales-history.js') : root.salesHistory;
  var MINIMUM_STOCK = 48;
  var MINIMUM_PLAN = 12;
  var HISTORY_DAYS = 14;
  var MAX_AGE = 5 * 60 * 1000;

  function validCount(value) {
    return Number.isSafeInteger(value) && value >= 0;
  }

  function estimateDemand(sales, now) {
    if (!Array.isArray(sales)) return null;
    var today = history.diaBogota(new Date(now));
    var start = new Date(Date.parse(today + 'T00:00:00Z') - HISTORY_DAYS * 86400000).toISOString().slice(0, 10);
    var days = new Set();
    var count = 0;
    sales.forEach(function (sale) {
      var day = history.diaDeVenta(sale);
      if (!day || day < start || day >= today || history.canalDeVenta(sale) !== 'presencial' || !(Number(sale.amount) > 0)) return;
      days.add(day);
      count++;
    });
    return count >= 5 && days.size >= 3 ? Math.ceil(count * 7 / HISTORY_DAYS) : null;
  }

  function summarize(stock, sales, now) {
    var age = stock && now - stock.readAt;
    if (!stock || !validCount(stock.total) || !Number.isFinite(stock.readAt) || !Number.isFinite(age) || age < 0 || age >= MAX_AGE) return null;
    var demand = estimateDemand(sales, now);
    var limit = Math.max(MINIMUM_STOCK, demand || 0);
    var plans = Array.isArray(stock.plans) ? stock.plans.filter(function (plan) {
      return plan && typeof plan.name === 'string' && plan.name.length && validCount(plan.total) && plan.total > 0;
    }) : [];
    if (plans.reduce(function (sum, plan) { return sum + plan.total; }, 0) > stock.total) plans = [];
    plans.sort(function (a, b) { return a.total - b.total || a.name.localeCompare(b.name, 'es'); });
    return {
      total: stock.total,
      limit: limit,
      level: stock.total === 0 ? 'out' : stock.total <= limit ? 'low' : 'ok',
      demand: demand,
      restock: stock.total <= limit ? limit + (demand || MINIMUM_STOCK) - stock.total : 0,
      plans: plans.map(function (plan) {
        return { name: plan.name, total: plan.total, low: plan.total <= MINIMUM_PLAN };
      })
    };
  }

  if (isNode) { module.exports = { summarize: summarize }; return; }

  var stock = null;
  var sales = null;
  var timer;

  function render() {
    var status = document.getElementById('invStatus');
    if (!status) return;
    var estimate = document.getElementById('invEstimate');
    var table = document.getElementById('invTable');
    var rows = document.getElementById('invRows');
    var value = summarize(stock, sales, Date.now());
    status.className = '';
    table.hidden = true;
    rows.textContent = '';
    if (!value) {
      status.textContent = 'Inventario sin lectura reciente.';
      estimate.textContent = '';
      return;
    }
    status.className = value.level === 'ok' ? 'c-green' : 'c-yellow';
    status.textContent = value.level === 'out' ? 'Sin fichas disponibles.'
      : (value.level === 'low' ? 'Stock bajo: ' : 'Disponibles: ') + value.total + ' fichas.';
    estimate.textContent = value.demand === null
      ? 'Alerta general desde ' + value.limit + ' fichas. Ventas presenciales insuficientes para estimar la demanda.'
      : 'Demanda semanal orientativa: ' + value.demand + ' fichas según las ventas presenciales registradas. Alerta desde ' + value.limit + ' fichas.';
    if (value.restock) estimate.textContent += ' Reposición orientativa: ' + value.restock + ' fichas.';
    value.plans.forEach(function (plan) {
      var row = document.createElement('tr');
      [plan.name, plan.total, plan.low ? 'Stock bajo' : 'Disponible'].forEach(function (text) {
        var cell = document.createElement('td');
        cell.textContent = String(text);
        row.appendChild(cell);
      });
      if (plan.low) row.lastElementChild.className = 'c-yellow';
      rows.appendChild(row);
    });
    table.hidden = value.plans.length === 0;
  }

  root.voucherInventory = {
    setStock: function (total, plans) {
      stock = validCount(total) ? { total: total, plans: plans, readAt: Date.now() } : null;
      clearTimeout(timer);
      if (stock) timer = setTimeout(render, MAX_AGE);
      render();
    },
    setSales: function (list) {
      sales = Array.isArray(list) ? list : null;
      render();
    }
  };
})(typeof window === 'object' ? window : this);
