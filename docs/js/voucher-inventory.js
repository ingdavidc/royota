(function (root) {
  'use strict';

  var isNode = typeof module === 'object' && module.exports;
  var history = isNode ? require('./sales-history.js') : root.salesHistory;
  var MINIMUM_STOCK = 48;
  var MINIMUM_PLAN = 12;
  var HISTORY_DAYS = 14;
  var MAX_AGE = 5 * 60 * 1000;

  // «1 Hora» antes que «5 Horas» y que «1 Dia»: el orden en que se venden, no el de las existencias.
  function planMinutes(name) {
    var match = /(\d+)\s*(min|hora|d[ií]a|semana|mes)/i.exec(name);
    if (!match) return Number.MAX_SAFE_INTEGER;
    var unit = { min: 1, hora: 60, dia: 1440, semana: 10080, mes: 43200 }[match[2].toLowerCase().replace('í', 'i')];
    return Number(match[1]) * unit;
  }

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

  function hasRecentStock(stock, now) {
    var age = stock && now - stock.readAt;
    return stock && validCount(stock.total) && Number.isFinite(stock.readAt) && age >= 0 && age < MAX_AGE;
  }

  function summarize(stock, sales, now) {
    if (!hasRecentStock(stock, now) || !Array.isArray(stock.plans)) return null;

    var plansByName = new Map();
    var physical = 0;
    var bot = 0;
    for (var plan of stock.plans) {
      if (!plan || typeof plan.name !== 'string' || !plan.name || !validCount(plan.total) ||
          !validCount(plan.bot) || plan.bot > plan.total) return null;
      if (!plan.total) continue;
      var row = plansByName.get(plan.name) || { name: plan.name, physical: 0, bot: 0 };
      var planPhysical = plan.total - plan.bot;
      row.physical += planPhysical;
      row.bot += plan.bot;
      physical += planPhysical;
      bot += plan.bot;
      plansByName.set(plan.name, row);
    }
    if (physical + bot !== stock.total) return null;

    var demand = estimateDemand(sales, now);
    var limit = Math.max(MINIMUM_STOCK, demand || 0);
    var plans = Array.from(plansByName.values());
    plans.sort(function (a, b) { return planMinutes(a.name) - planMinutes(b.name) || a.name.localeCompare(b.name, 'es'); });
    return {
      physical: physical,
      bot: bot,
      limit: limit,
      level: physical === 0 ? 'out' : physical <= limit ? 'low' : 'ok',
      demand: demand,
      restock: physical <= limit ? limit + (demand || MINIMUM_STOCK) - physical : 0,
      plans: plans.map(function (plan) {
        plan.low = plan.physical <= MINIMUM_PLAN;
        return plan;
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
    var now = Date.now();
    var value = summarize(stock, sales, now);
    status.className = '';
    table.hidden = true;
    rows.textContent = '';
    if (!value) {
      var recent = hasRecentStock(stock, now);
      status.textContent = recent ? 'Fichas disponibles (' + stock.total + ')' : 'Inventario sin lectura reciente.';
      estimate.textContent = recent ? 'Desglose por canal no disponible.' : '';
      return;
    }
    status.className = value.level === 'ok' ? 'c-green' : 'c-yellow';
    var physicalLabel = value.level === 'out' ? 'Sin fichas físicas'
      : value.physical + ' en inventario físico' + (value.level === 'low' ? ' (stock bajo)' : '');
    status.textContent = physicalLabel + ' · ' + value.bot + ' del bot / en línea';
    estimate.textContent = 'Alerta general con ' + value.limit + ' fichas físicas o menos. ';
    estimate.textContent += value.demand === null
      ? 'Ventas de la caseta insuficientes para estimar la demanda.'
      : 'Demanda semanal estimada de ' + value.demand + ' fichas físicas.';
    if (value.restock) estimate.textContent += ' Reposición orientativa de ' + value.restock + ' fichas físicas.';
    value.plans.forEach(function (plan) {
      var row = document.createElement('tr');
      var physicalStatus = plan.physical === 0 ? 'Sin stock físico' : plan.low ? 'Stock bajo' : 'Disponible';
      [plan.name, plan.physical, plan.bot, physicalStatus].forEach(function (text) {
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
