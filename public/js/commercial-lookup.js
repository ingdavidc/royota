(function (root) {
  'use strict';

  var TYPES = ['voucher', 'reference', 'transaction'];
  var STATES = {
    available: 'Disponible', sold: 'Vendida', active: 'Activa', expired: 'Expirada',
    revoked: 'Revocada', APPROVED: 'Aprobada', RESERVING: 'En preparación',
    PENDING: 'Pendiente', DECLINED: 'Rechazada', ERROR: 'Error'
  };

  function lookupKey(type, raw) {
    var value = typeof raw === 'string' ? raw.trim() : '';
    if (TYPES.indexOf(type) === -1 || !/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/.test(value)) return null;
    return type === 'voucher' ? value.toUpperCase() : value;
  }

  function label(status) { return typeof status === 'string' && Object.hasOwn(STATES, status) ? STATES[status] : 'Sin estado registrado'; }

  async function lookup(type, raw, getDocument) {
    var key = lookupKey(type, raw);
    if (!key) return { invalid: true };
    if (type === 'voucher') {
      var voucher = await getDocument('vouchers', key);
      return voucher ? { rows: [
        ['Ficha', voucher.code || key], ['Plan', voucher.plan_name], ['Estado registrado', label(voucher.status)]
      ] } : null;
    }
    var reference = key;
    if (type === 'transaction') {
      var lock = await getDocument('payment_tx_locks', key);
      if (!lock) return null;
      reference = lookupKey('reference', lock.reference);
      if (!reference) return { rows: [['Transacción', key], ['Estado', 'Referencia sin confirmar']] };
    }
    var delivery = await getDocument('payment_deliveries', reference);
    if (!delivery) return type === 'reference' ? null
      : { rows: [['Transacción', key], ['Referencia', reference], ['Estado', 'Entrega sin registro']] };
    var cents = Number(delivery.amount_cents);
    return { rows: [
      ['Referencia', reference], ['Transacción', delivery.transaction_id || (type === 'transaction' ? key : '')],
      ['Ficha', delivery.voucher_code], ['Estado de entrega', label(delivery.status)],
      ['Valor', Number.isSafeInteger(cents) && cents >= 0 ? formatCOP(cents / 100) : '']
    ] };
  }

  function formatCOP(amount) {
    return amount.toLocaleString('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 2 });
  }

  if (typeof module === 'object' && module.exports) { module.exports = { lookupKey: lookupKey, lookup: lookup }; return; }

  var form = document.getElementById('lookupForm');
  if (!form) return;
  var type = document.getElementById('lookupType');
  var key = document.getElementById('lookupInput');
  var state = document.getElementById('lookupStatus');
  var display = document.getElementById('lookupResults');
  var btn = document.getElementById('lookupSubmit');
  var busy = false;

  async function getDocument(collection, id) {
    var snapshot = await root.firebase.firestore().collection(collection).doc(id).get({ source: 'server' });
    return snapshot.exists ? snapshot.data() : null;
  }

  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    if (busy) return;
    display.textContent = '';
    if (!lookupKey(type.value, key.value)) { state.textContent = 'Ingresa un código o identificador válido.'; return; }
    if (!root.firebase || !root.firebase.auth().currentUser) { state.textContent = 'Inicia sesión en el panel para consultar el registro.'; return; }
    busy = true;
    btn.disabled = type.disabled = key.disabled = true;
    state.textContent = 'Consultando…';
    try {
      var result = await lookup(type.value, key.value, getDocument);
      state.textContent = result ? 'Registro encontrado.' : 'No hay un registro con ese identificador.';
      if (result) result.rows.forEach(function (field) {
        var term = document.createElement('dt');
        var value = document.createElement('dd');
        term.textContent = field[0];
        value.textContent = field[1] == null || field[1] === '' ? '—' : String(field[1]);
        display.append(term, value);
      });
    } catch (error) {
      state.textContent = error.code === 'permission-denied' ? 'Tu sesión no tiene acceso a esta consulta.' : 'No se pudo consultar el registro.';
    } finally {
      busy = false;
      btn.disabled = type.disabled = key.disabled = false;
    }
  });
})(typeof window === 'object' ? window : this);
