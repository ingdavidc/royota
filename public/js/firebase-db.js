/**
 * public/js/firebase-db.js
 * ─────────────────────────────────────────────────────────────
 * Capa de datos directa con Google Cloud Firestore y Firebase Auth.
 * 100% Serverless, Gratuito (Plan Spark) y sin tarjeta de crédito.
 */
'use strict';

(function(window) {
  // Inicializar Firebase si aún no está inicializado
  if (!firebase.apps.length && window.FIREBASE_CONFIG) {
    firebase.initializeApp(window.FIREBASE_CONFIG);
  }

  var db   = (typeof firebase.firestore === 'function') ? firebase.firestore() : null;
  var auth = (typeof firebase.auth === 'function') ? firebase.auth() : null;

  var DEFAULT_SETTINGS = {
    business_name:          'Balneario Río Royota',
    business_slogan:        'Un paraíso natural junto al río · Conexión WiFi',
    whatsapp_number:        '573174251419',
    payment_phone:          '3174251419',
    online_purchase_active: true,
    wompi_mode:             'production',
    whatsapp_message:       '¡Hola! Estoy en Río Royota y deseo comprar una ficha de internet WiFi.',
    info_active:            true,
    info_badge:             'Avisos & Servicios del Balneario',
    info_title:             '¡Bienvenidos al Balneario Río Royota!',
    info_content:           '🌊 Piscinas naturales y zona de río abiertas hasta las 6:00 PM.\n🍹 Restaurante y kioscos con bebidas frías disponibles todo el día.\n🎫 Venta de fichas WiFi en Taquilla Principal y Restaurante.\n🌿 Cuidemos el río: deposita los residuos en su lugar.',
    currency:               'COP',
    currencySymbol:         '$',
  };

  var DEFAULT_PLANS = [
    { id: '1-hora-basico',  name: '1 Hora Basico',  duration: '1h', speed_limit: '2M/5M',  price: 2000, shared_users: 1, sort_order: 1, is_active: 1 },
    { id: '1-hora-premium', name: '1 Hora Premium', duration: '1h', speed_limit: '5M/10M', price: 3000, shared_users: 1, sort_order: 2, is_active: 1 },
    { id: '5-horas-basico', name: '5 Horas Basico', duration: '5h', speed_limit: '2M/5M',  price: 5000, shared_users: 1, sort_order: 3, is_active: 1 },
    { id: '5-horas-premium', name: '5 Horas Premium', duration: '5h', speed_limit: '5M/10M', price: 8000, shared_users: 1, sort_order: 4, is_active: 1 },
  ];

  var DEFAULT_KIOSKS = [
    { id: 'estadero-el-viajero', name: 'Estadero El Viajero', location: 'Al lado de Pan de Yuca', contact: 'Recepción', notes: 'Abierto 8:00 AM - 10:00 PM', sort_order: 1, is_active: 1 }
  ];

  function parseDurationMs(str) {
    if (!str) return 3_600_000;
    var m = String(str).match(/^(\d+)([mhd])$/i);
    if (!m) return 3_600_000;
    var n = parseInt(m[1], 10);
    switch (m[2].toLowerCase()) {
      case 'm': return n * 60_000;
      case 'h': return n * 3_600_000;
      case 'd': return n * 86_400_000;
      default:  return 3_600_000;
    }
  }

  function getBogotaDateStr(d) {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(d || new Date());
    } catch (_) {
      var dt = d || new Date();
      return dt.toISOString().slice(0, 10);
    }
  }

  function getBogotaMidnight() {
    var bogotaDateStr = getBogotaDateStr(new Date());
    return new Date(bogotaDateStr + 'T23:59:59.999-05:00');
  }

  function getEffectiveVoucherStatus(v, nowMs, todayBogotaStr) {
    if (!v) return 'expired';
    if (v.status === 'active') {
      if (v.expires_at) {
        var expMs = new Date(v.expires_at).getTime();
        if (!isNaN(expMs) && expMs <= nowMs) return 'expired';
      }
      if (v.activated_at) {
        var actDate = getBogotaDateStr(new Date(v.activated_at));
        if (actDate && actDate < todayBogotaStr) return 'expired';
      }
    }
    return v.status || 'available';
  }

  function normalizeVoucherForDisplay(docData, docId, nowMs, todayBogotaStr) {
    var v = Object.assign({}, docData || {});
    v.id = docId;
    if (!v.code) v.code = docId;
    v.status = getEffectiveVoucherStatus(v, nowMs, todayBogotaStr);
    return v;
  }

  var VOUCHER_STATUS_RANK = { active: 0, sold: 1, expired: 2, revoked: 3, available: 4 };

  // Hay planes repetidos con el mismo nombre: el filtro reúne las fichas de todos ellos.
  function voucherMatchesPlan(voucher, planIds, planName) {
    var name = String(planName || '').trim().toLowerCase();
    return String(planIds).split(',').indexOf(String(voucher.plan_id)) !== -1 ||
      (name !== '' && String(voucher.plan_name || '').trim().toLowerCase() === name);
  }

  function sortVouchersForDisplay(list) {
    return list.sort(function(a, b) {
      var ra = VOUCHER_STATUS_RANK[a.status] !== undefined ? VOUCHER_STATUS_RANK[a.status] : 9;
      var rb = VOUCHER_STATUS_RANK[b.status] !== undefined ? VOUCHER_STATUS_RANK[b.status] : 9;
      if (ra !== rb) return ra - rb;
      var ta = a.activated_at || a.sold_at || a.expired_at || a.created_at || '';
      var tb = b.activated_at || b.sold_at || b.expired_at || b.created_at || '';
      return tb.localeCompare(ta);
    });
  }

  function computeSalesMetrics(salesList) {
    var todayRev = 0;
    var monthRev = 0;
    var todayStr = getBogotaDateStr(new Date());
    var monthStr = todayStr.slice(0, 7);
    var buckets = {};

    (salesList || []).forEach(function(s) {
      var amt = Number(s.amount || 0);
      var saleDate = s.date || (s.created_at ? getBogotaDateStr(new Date(s.created_at)) : '');
      if (saleDate === todayStr) todayRev += amt;
      if (saleDate && saleDate.slice(0, 7) === monthStr) {
        monthRev += amt;
        var pName = s.plan_name || 'Plan';
        if (!buckets[pName]) buckets[pName] = { name: pName, sales_count: 0, revenue: 0 };
        buckets[pName].sales_count++;
        buckets[pName].revenue += amt;
      }
    });

    var topPlans = Object.keys(buckets).map(function(k) { return buckets[k]; });
    topPlans.sort(function(a, b) { return b.revenue - a.revenue || b.sales_count - a.sales_count; });

    return {
      revenue:   { today: todayRev, month: monthRev },
      top_plans: topPlans.slice(0, 5),
    };
  }

  // ── Memoria de los días cerrados ──────────────────────────
  // Una ficha usada ayer ya venció y su venta no cambia: el navegador las guarda y, al abrir el panel, solo se leen las de hoy.
  // Antes cada apertura leía toda la historia y gastaba la cuota gratuita del día. Una vez por semana se vuelve a leer todo.
  var MEMORIA = 'royota-panel-v1';
  var MEMORIA_VIGENCIA_MS = 7 * 86_400_000;

  // Una operación sobre la memoria (IndexedDB, donde Firebase ya guarda la sesión). Si el navegador no la permite, entrega null y el
  // panel lee todo.
  function conMemoria(modo, operacion) {
    return new Promise(function(listo, falla) {
      var pedido = window.indexedDB.open(MEMORIA, 1);
      pedido.onupgradeneeded = function() { pedido.result.createObjectStore('grupos'); };
      pedido.onerror = function() { falla(pedido.error); };
      pedido.onsuccess = function() {
        var base = pedido.result;
        try {
          var tx = base.transaction('grupos', modo);
          var paso = operacion(tx.objectStore('grupos'));
          tx.oncomplete = function() { base.close(); listo(paso.result); };
          tx.onabort = function() { base.close(); falla(tx.error); };
        } catch (err) { base.close(); falla(err); }
      };
    }).catch(function() { return null; });
  }

  function leerMemoria(nombre) {
    var guardada = conMemoria('readonly', function(grupos) { return grupos.get(nombre); }).then(function(m) {
      var edad = m && Date.now() - m.completa;
      return m && m.desde && m.docs && edad >= 0 && edad < MEMORIA_VIGENCIA_MS ? m : null;
    });
    return Promise.race([guardada, new Promise(function(listo) { setTimeout(function() { listo(null); }, 2000); })]);
  }

  function guardarMemoria(nombre, m) {
    return conMemoria('readwrite', function(grupos) { return grupos.put(m, nombre); });
  }

  function borrarMemoria() {
    return conMemoria('readwrite', function(grupos) { return grupos.clear(); });
  }

  // Un día se cierra a las 6 a. m. del siguiente (las ventas hechas sin base de datos se registran de madrugada) y nunca después
  // del último movimiento que conoce la base, por si el reloj del equipo está adelantado.
  function inicioDiaAbierto(docs, fecha) {
    var ultimo = '';
    Object.keys(docs).forEach(function(id) {
      var f = docs[id][fecha];
      if (typeof f === 'string' && /^\d{4}-\d\d-\d\dT/.test(f) && f > ultimo) ultimo = f;
    });
    var dia = getBogotaDateStr(new Date(Date.now() - 6 * 3_600_000));
    var diaUltimo = ultimo ? getBogotaDateStr(new Date(ultimo)) : dia;
    return (diaUltimo < dia ? diaUltimo : dia) + 'T05:00:00.000Z';
  }

  // Las fechas que no son texto se guardan como texto, igual que las demás.
  function copiaGuardable(doc) {
    var copia = {};
    Object.keys(doc).forEach(function(k) { copia[k] = doc[k] && typeof doc[k].toDate === 'function' ? doc[k].toDate().toISOString() : doc[k]; });
    return copia;
  }

  /**
   * Entrega todos los documentos de un grupo y sus cambios en vivo, pero solo lee los de los días abiertos.
   * `consultas(desde)`: consultas que los cubren (sin `desde`, todos). `fecha`: campo que dice de qué día es cada uno.
   */
  function escucharConMemoria(nombre, fecha, consultas, cb, error) {
    var cerrada = false;
    var escuchas = [];
    leerMemoria(nombre).then(function(m) {
      if (cerrada) return;
      var guardados = m ? m.docs : {};
      var partes = consultas(m && m.desde);
      var fotos = partes.map(function() { return null; });
      escuchas = partes.map(function(consulta, i) {
        return consulta.onSnapshot(function(snap) {
          fotos[i] = {};
          snap.forEach(function(d) { fotos[i][d.id] = d.data(); });
          if (fotos.indexOf(null) !== -1) return; // falta la primera respuesta de otra consulta
          var docs = Object.assign.apply(null, [{}, guardados].concat(fotos));
          cb(docs);

          var desde = inicioDiaAbierto(docs, fecha);
          if (m && m.desde >= desde) return;
          var viejos = {};
          Object.keys(docs).forEach(function(id) {
            var f = docs[id][fecha];
            // Lo mismo que no devolverá la consulta «fecha >= desde». Una vendida sin usar todavía puede cambiar.
            if (docs[id].status !== 'sold' && !(typeof f === 'string' && f >= desde)) viejos[id] = copiaGuardable(docs[id]);
          });
          m = { desde: desde, completa: m ? m.completa : Date.now(), docs: viejos };
          guardarMemoria(nombre, m);
        }, error);
      });
    });
    return function() { cerrada = true; escuchas.forEach(function(parar) { parar(); }); };
  }

  function generateCode(length, charsetType, prefix) {
    length = length || 8;
    charsetType = charsetType || 'full';
    var chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    if (charsetType === 'numeric') chars = '23456789';
    if (charsetType === 'alpha')   chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

    var res = prefix ? prefix.toUpperCase() : '';
    var needed = Math.max(length - res.length, 4);

    if (window.crypto && window.crypto.getRandomValues) {
      var buffer = new Uint8Array(needed * 2);
      window.crypto.getRandomValues(buffer);
      var maxUsable = 256 - (256 % chars.length);
      for (var i = 0; i < buffer.length && res.length < length; i++) {
        if (buffer[i] < maxUsable) {
          res += chars.charAt(buffer[i] % chars.length);
        }
      }
    }
    while (res.length < length) {
      res += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return res.toUpperCase();
  }

  var firebaseDb = {
    auth: auth,
    firestore: db,

    // ── Ajustes del Balneario ──────────────────────────────────
    getSettings: function() {
      return db.collection('settings').doc('general').get().then(function(doc) {
        if (doc.exists) {
          var d = doc.data();
          return Object.assign({}, DEFAULT_SETTINGS, d);
        }
        return DEFAULT_SETTINGS;
      }).catch(function() {
        return DEFAULT_SETTINGS;
      });
    },

    saveSettings: function(settingsData) {
      return db.collection('settings').doc('general').set(settingsData, { merge: true }).then(function() {
        return { message: 'Configuración guardada en Firestore' };
      });
    },

    onSettingsChange: function(cb) {
      return db.collection('settings').doc('general').onSnapshot(function(doc) {
        if (doc && doc.exists) {
          cb(Object.assign({}, DEFAULT_SETTINGS, doc.data()));
        } else {
          cb(DEFAULT_SETTINGS);
        }
      }, function(err) {
        console.warn('[FirebaseDb] Settings realtime:', err);
      });
    },

    // ── Telemetría MikroTik en Tiempo Real ─────────────────────
    getMikrotikStatus: function() {
      if (!db) return Promise.reject(new Error('Firestore no disponible'));
      return db.collection('telemetry').doc('mikrotik').get().then(function(doc) {
        if (doc.exists) return doc.data();
        return null;
      });
    },

    onMikrotikStatusChange: function(cb) {
      if (!db) return function(){};
      return db.collection('telemetry').doc('mikrotik').onSnapshot(function(doc) {
        if (doc && doc.exists) {
          cb(doc.data());
        }
      }, function(err) {
        console.warn('[FirebaseDb] Telemetry realtime error:', err);
      });
    },

    onWhatsAppStatusChange: function(cb) {
      if (!db) return function(){};
      return db.collection('telemetry').doc('whatsapp').onSnapshot(function(doc) {
        if (doc && doc.exists) {
          cb(doc.data());
        }
      }, function(err) {
        console.warn('[FirebaseDb] WhatsApp realtime error:', err);
      });
    },

    onPlansChange: function(cb) {
      return db.collection('plans').onSnapshot(function(snap) {
        if (!snap || snap.empty) {
          cb(DEFAULT_PLANS);
          return;
        }
        var list = [];
        snap.forEach(function(d) {
          var p = d.data();
          p.id = d.id;
          if (p.is_active !== 0 && p.is_active !== false) {
            list.push(p);
          }
        });
        list.sort(function(a, b) {
          return (a.sort_order || 0) - (b.sort_order || 0) || (a.price || 0) - (b.price || 0);
        });
        cb(list);
      }, function(err) {
        console.warn('[FirebaseDb] Plans realtime:', err);
      });
    },

    // ── Planes de Internet ─────────────────────────────────────
    getPlans: function() {
      return db.collection('plans').get().then(function(snap) {
        if (snap.empty) {
          // Si está vacío, cargar los planes por defecto en memoria
          return DEFAULT_PLANS;
        }
        var list = [];
        snap.forEach(function(d) {
          var p = d.data();
          p.id = d.id;
          if (p.is_active !== 0 && p.is_active !== false) {
            list.push(p);
          }
        });
        list.sort(function(a, b) {
          return (a.sort_order || 0) - (b.sort_order || 0) || (a.price || 0) - (b.price || 0);
        });
        return list;
      }).catch(function() {
        return DEFAULT_PLANS;
      });
    },

    getAllPlans: function() {
      return db.collection('plans').get().then(function(snap) {
        var list = [];
        snap.forEach(function(d) {
          var p = d.data();
          p.id = d.id;
          list.push(p);
        });
        list.sort(function(a, b) {
          return (a.sort_order || 0) - (b.sort_order || 0) || (a.price || 0) - (b.price || 0);
        });
        return list;
      });
    },

    savePlan: function(planData, planId) {
      if (planId) {
        return db.collection('plans').doc(planId).update(planData);
      } else {
        planData.created_at = new Date().toISOString();
        planData.is_active  = 1;
        return db.collection('plans').add(planData);
      }
    },

    deletePlan: function(planId) {
      return db.collection('plans').doc(planId).update({ is_active: 0 });
    },

    deletePlanPermanent: function(planId) {
      return db.collection('plans').doc(planId).delete();
    },

    // ── Kioskos y Casetas (Puntos de Venta Físicos) ───────────
    getKiosks: function(all) {
      if (!db) return Promise.resolve(DEFAULT_KIOSKS);
      var q = db.collection('kiosks');
      return q.get().then(function(snap) {
        if (snap.empty) return all ? [] : DEFAULT_KIOSKS;
        var list = [];
        snap.forEach(function(d) {
          var k = d.data();
          k.id = d.id;
          var isActive = (k.is_active === 1 || k.is_active === true || k.is_active === '1' || k.is_active === undefined);
          if (all || isActive) {
            list.push(k);
          }
        });
        list.sort(function(a, b) {
          return (a.sort_order || 0) - (b.sort_order || 0);
        });
        return list;
      }).catch(function(err) {
        console.warn('[FirebaseDb] Error getKiosks:', err);
        return DEFAULT_KIOSKS;
      });
    },

    saveKiosk: function(kioskData, kioskId) {
      if (!db) return Promise.reject(new Error('No db'));
      if (kioskId) {
        return db.collection('kiosks').doc(String(kioskId)).update(kioskData);
      } else {
        kioskData.created_at = new Date().toISOString();
        if (kioskData.is_active === undefined) kioskData.is_active = 1;
        return db.collection('kiosks').add(kioskData);
      }
    },

    toggleKiosk: function(kioskId) {
      if (!db) return Promise.reject(new Error('No db'));
      var ref = db.collection('kiosks').doc(String(kioskId));
      return ref.get().then(function(doc) {
        if (!doc.exists) throw new Error('Kiosko no encontrado');
        var curr = doc.data().is_active;
        var next = (curr === 1 || curr === true) ? 0 : 1;
        return ref.update({ is_active: next }).then(function() {
          return { message: 'Estado actualizado' };
        });
      });
    },

    deleteKioskPermanent: function(kioskId) {
      if (!db) return Promise.reject(new Error('No db'));
      return db.collection('kiosks').doc(String(kioskId)).delete();
    },

    // ── IP Bindings (Dispositivos Exentos por MAC: TVs, Cámaras, etc.) ───
    getIpBindings: function() {
      if (!db) return Promise.resolve([]);
      return db.collection('ip_bindings').get().then(function(snap) {
        var list = [];
        snap.forEach(function(d) {
          var item = d.data();
          item.id = d.id;
          list.push(item);
        });
        list.sort(function(a, b) {
          return new Date(b.created_at || 0) - new Date(a.created_at || 0);
        });
        return list;
      }).catch(function(err) {
        console.warn('[FirebaseDb] Error getIpBindings:', err);
        return [];
      });
    },

    saveIpBinding: function(bindingData, bindingId) {
      if (!db) return Promise.reject(new Error('No db'));
      if (bindingId) {
        return db.collection('ip_bindings').doc(String(bindingId)).update(bindingData);
      } else {
        bindingData.created_at = new Date().toISOString();
        if (bindingData.is_active === undefined) bindingData.is_active = 1;
        if (!bindingData.type) bindingData.type = 'bypassed';
        // Mismo id que usa el servidor (la MAC): un solo documento por equipo, sin filas repetidas.
        var macId = String(bindingData.mac_address || '').trim().toUpperCase().replace(/-/g, ':');
        if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(macId)) return db.collection('ip_bindings').add(bindingData);
        bindingData.mac_address = macId;
        return db.collection('ip_bindings').doc(macId).set(bindingData, { merge: true }).then(function() { return { id: macId }; });
      }
    },

    deleteIpBinding: function(bindingId) {
      if (!db) return Promise.reject(new Error('No db'));
      return db.collection('ip_bindings').doc(String(bindingId)).delete();
    },

    // Lista real que el router reporta por Cloud SYNC (solo lectura; null si aún no hay reporte)
    getRouterBindings: function() {
      if (!db) return Promise.resolve(null);
      return db.collection('telemetry').doc('mikrotik_bindings').get().then(function(d) {
        if (!d.exists) return null;
        var data = d.data() || {};
        var items = [];
        try { items = JSON.parse(data.items_json || '[]'); } catch (_) { items = []; }
        return { items: Array.isArray(items) ? items : [], reported_at: data.reported_at || null };
      }).catch(function(err) {
        console.warn('[FirebaseDb] Error getRouterBindings:', err);
        return null;
      });
    },

    // Estado de conexión de los equipos autorizados que reporta el router (solo lectura; null si aún no hay reporte)
    getRouterDevices: function() {
      if (!db) return Promise.resolve(null);
      return db.collection('telemetry').doc('mikrotik_devices').get().then(function(d) {
        if (!d.exists) return null;
        var data = d.data() || {};
        var items = [], near = [];
        try { items = JSON.parse(data.items_json || '[]'); } catch (_) { items = []; }
        try { near = JSON.parse(data.near_json || '[]'); } catch (_) { near = []; }
        return { items: Array.isArray(items) ? items : [], near: Array.isArray(near) ? near : [], reported_at: data.reported_at || null };
      }).catch(function(err) {
        console.warn('[FirebaseDb] Error getRouterDevices:', err);
        return null;
      });
    },

    onIpBindingsChange: function(cb) {
      if (!db) return function(){};
      return db.collection('ip_bindings').onSnapshot(function(snap) {
        var list = [];
        snap.forEach(function(d) {
          var item = d.data();
          item.id = d.id;
          list.push(item);
        });
        list.sort(function(a, b) {
          return new Date(b.created_at || 0) - new Date(a.created_at || 0);
        });
        cb(list);
      }, function(err) {
        console.warn('[FirebaseDb] onIpBindingsChange error:', err);
      });
    },

    onKiosksChange: function(cb) {
      if (!db) return function(){};
      return db.collection('kiosks').onSnapshot(function(snap) {
        var list = [];
        snap.forEach(function(d) {
          var k = d.data();
          k.id = d.id;
          if (k.is_active !== 0 && k.is_active !== false) list.push(k);
        });
        list.sort(function(a, b) { return (a.sort_order || 0) - (b.sort_order || 0); });
        cb(list);
      }, function(err) {
        console.warn('[FirebaseDb] onKiosksChange error:', err);
      });
    },

    // ── Quejas y PQRS en Tiempo Real ──────────────────────────
    getComplaints: function(statusFilter) {
      if (!db) return Promise.resolve({ complaints: [], total: 0, pending: 0 });
      return db.collection('complaints').get().then(function(snap) {
        var list = [];
        var pendingCount = 0;
        snap.forEach(function(d) {
          var c = d.data();
          c.id = d.id;
          if (c.status === 'pending' || !c.status) pendingCount++;
          if (!statusFilter || statusFilter === 'all' || c.status === statusFilter) {
            list.push(c);
          }
        });
        list.sort(function(a, b) {
          return new Date(b.created_at || 0) - new Date(a.created_at || 0);
        });
        return { complaints: list, total: list.length, pending: pendingCount };
      });
    },

    onComplaintsChange: function(cb) {
      if (!db) return function(){};
      return db.collection('complaints').onSnapshot(function(snap) {
        var list = [];
        var pendingCount = 0;
        snap.forEach(function(d) {
          var c = d.data();
          c.id = d.id;
          if (c.status === 'pending' || !c.status) pendingCount++;
          list.push(c);
        });
        list.sort(function(a, b) {
          return new Date(b.created_at || 0) - new Date(a.created_at || 0);
        });
        cb({ complaints: list, total: list.length, pending: pendingCount });
      }, function(err) {
        console.warn('[FirebaseDb] onComplaintsChange error:', err);
      });
    },

    updateComplaint: function(id, updates) {
      if (!db) return Promise.reject(new Error('No db'));
      updates.updated_at = new Date().toISOString();
      return db.collection('complaints').doc(String(id)).update(updates);
    },

    deleteComplaint: function(id) {
      if (!db) return Promise.reject(new Error('No db'));
      return db.collection('complaints').doc(String(id)).delete();
    },

    sendWhatsAppReply: function(phoneOrJid, message, complaintId, status, note) {
      if (!db) return Promise.reject(new Error('No db'));
      var raw = String(phoneOrJid || '').trim();
      var cleanPhone = raw;
      if (!raw.includes('@')) {
        cleanPhone = raw.replace(/\D/g, '');
        if (cleanPhone.length === 10 && cleanPhone.startsWith('3')) cleanPhone = '57' + cleanPhone;
      }

      return db.collection('whatsapp_outbox').add({
        phone:        cleanPhone,
        target:       raw,
        message:      message,
        complaint_id: complaintId || null,
        status:       status,
        note:         note || message,
        created_at:   new Date().toISOString(),
        sent:         false
      });

    },

    // ── Activación de Ficha Atómica (Anti-Carrera / TOCTOU) ───
    activateVoucher: function(code, mac) {
      var cleanCode = String(code).toUpperCase().trim();
      var vRef = db.collection('vouchers').doc(cleanCode);

      return db.runTransaction(function(transaction) {
        return transaction.get(vRef).then(function(vDoc) {
          if (!vDoc.exists) {
            throw new Error('Código de ficha no encontrado');
          }
          var v = vDoc.data();
          if (v.status !== 'available' && v.status !== 'sold') {
            throw new Error('Esta ficha ya ha sido utilizada o está ' + v.status);
          }

          var durMs = parseDurationMs(v.duration);
          var planExpiry = Date.now() + durMs;
          var midnightExpiry = getBogotaMidnight().getTime();
          // Vigencia estricta hasta medianoche (23:59:59.999 hora Colombia)
          var finalExpiryMs = Math.min(planExpiry, midnightExpiry);
          var expiresAt = new Date(finalExpiryMs).toISOString();
          var nowIso = new Date().toISOString();

          transaction.update(vRef, {
            status:       'active',
            is_sold:      true,
            sold_at:      v.sold_at || nowIso,
            activated_at: nowIso,
            expires_at:   expiresAt,
          });

          // Facturación y registro de venta automático al activar ficha
          if (v.status === 'available') {
            var saleRef = db.collection('sales').doc();
            transaction.set(saleRef, {
              voucher_code:   v.code,
              voucher_id:     cleanCode,
              plan_id:        v.plan_id || '',
              plan_name:      v.plan_name || 'Estándar',
              amount:         v.price || 0,
              payment_method: 'activacion_portal',
              notes:          'Auto-facturación por activación en portal',
              created_at:     nowIso,
              date:           new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date())
            });
          }

          return {
            message:    '¡Ficha activada con éxito! Ya puedes navegar.',
            code:       v.code,
            plan:       v.plan_name || 'Estándar',
            duration:   v.duration  || '1h',
            speed:      v.speed_limit || '5M/5M',
            expires_at: expiresAt,
          };
        });
      }).then(function(res) {
        if (mac) {
          try {
            var cleanMac = String(mac).trim().toUpperCase();
            db.collection('wa_trials').doc(cleanMac).set({
              blocked: false,
              unblocked: true,
              attempts: 0,
              unblocked_at: new Date().toISOString()
            }, { merge: true }).catch(function(){});
          } catch (_) {}
        }
        return res;
      });
    },

    // ── Cortesía WhatsApp (1 min x 2 intentos diarios) ────────
    getWaTrialStatus: function(mac) {
      if (!db || !mac) return Promise.resolve({ attempts: 0, blocked: false, remaining: 2 });
      var cleanMac = String(mac).trim().toUpperCase();
      var todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());

      return db.collection('wa_trials').doc(cleanMac).get().then(function(doc) {
        if (!doc.exists) return { attempts: 0, blocked: false, remaining: 2, unblocked: false };
        var data = doc.data() || {};
        if (data.date !== todayStr) {
          return { attempts: 0, blocked: false, remaining: 2, unblocked: false };
        }
        var isBlocked = (data.blocked === true || data.attempts >= 2) && data.unblocked !== true;
        return {
          attempts: data.attempts || 0,
          blocked: isBlocked,
          remaining: Math.max(0, 2 - (data.attempts || 0)),
          unblocked: data.unblocked === true
        };
      }).catch(function() {
        return { attempts: 0, blocked: false, remaining: 2, unblocked: false };
      });
    },

    recordWaTrial: function(mac) {
      if (!db || !mac) return Promise.resolve({ ok: true, attempt: 1, remaining: 1, blocked: false });
      var cleanMac = String(mac).trim().toUpperCase();
      var todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
      var docRef = db.collection('wa_trials').doc(cleanMac);

      return db.runTransaction(function(transaction) {
        return transaction.get(docRef).then(function(doc) {
          var data = doc.exists ? doc.data() : {};
          var currentAttempts = (data.date === todayStr) ? (data.attempts || 0) : 0;
          if (currentAttempts >= 2 && data.unblocked !== true) {
            throw new Error('Has agotado tus 2 intentos gratuitos del día de hoy. Por favor adquiere una ficha física en las casetas autorizadas.');
          }
          var newAttempts = currentAttempts + 1;
          var isBlocked = newAttempts >= 2;
          transaction.set(docRef, {
            mac: cleanMac,
            date: todayStr,
            attempts: newAttempts,
            blocked: isBlocked,
            unblocked: false,
            updated_at: new Date().toISOString()
          }, { merge: true });

          var macSuffix = cleanMac.replace(/[^A-F0-9]/gi, '').slice(-6);
          var trialCode = 'WA-' + macSuffix + '-' + newAttempts;

          return {
            ok: true,
            code: trialCode,
            attempt: newAttempts,
            remaining: Math.max(0, 2 - newAttempts),
            blocked: isBlocked,
            duration: '2m'
          };
        });
      });
    },

    unblockWaTrial: function(mac) {
      if (!db || !mac) return Promise.resolve();
      var cleanMac = String(mac).trim().toUpperCase();
      return db.collection('wa_trials').doc(cleanMac).set({
        blocked: false,
        unblocked: true,
        attempts: 0,
        unblocked_at: new Date().toISOString()
      }, { merge: true }).catch(function(){});
    },

    // ── Generación de Fichas (Admin) ──────────────────────────
    generateVouchers: function(params) {
      var plan_id     = params.plan_id;
      var quantity    = parseInt(params.quantity, 10) || 10;
      var code_length = parseInt(params.code_length, 10) || 8;
      var charset     = params.charset || 'full';
      var prefix      = params.prefix || '';
      var note        = params.note || '';

      var planPromise = db.collection('plans').doc(String(plan_id)).get().then(function(pDoc) {
        if (pDoc.exists) {
          return { id: pDoc.id, data: pDoc.data() };
        }
        var found = DEFAULT_PLANS.find(function(dp) { return dp.id === plan_id || String(dp.id) === String(plan_id); });
        if (found) return { id: found.id, data: found };
        throw new Error('Plan no encontrado');
      });

      return planPromise.then(function(pInfo) {
        var planId = pInfo.id;
        var plan   = pInfo.data;

        return db.collection('voucher_batches').add({
          plan_id:     planId,
          plan_name:   plan.name,
          quantity:    quantity,
          note:        note,
          created_at:  new Date().toISOString(),
        }).then(function(batchRef) {
          var codes = [];
          var batchPromises = [];
          var currentBatch = db.batch();
          var opsInBatch = 0;

          for (var i = 0; i < quantity; i++) {
            var code = generateCode(code_length, charset, prefix);
            codes.push(code);
            var vRef = db.collection('vouchers').doc(code);
            currentBatch.set(vRef, {
              code:         code,
              plan_id:      planId,
              plan_name:    plan.name,
              duration:     plan.duration,
              speed_limit:  plan.speed_limit,
              price:        plan.price,
              batch_id:     batchRef.id,
              status:       'available',
              created_at:   new Date().toISOString(),
            });
            opsInBatch++;
            if (opsInBatch >= 450) {
              batchPromises.push(currentBatch.commit());
              currentBatch = db.batch();
              opsInBatch = 0;
            }
          }
          if (opsInBatch > 0) {
            batchPromises.push(currentBatch.commit());
          }

          return Promise.all(batchPromises).then(function() {
            return {
              message:   'Lote de ' + quantity + ' fichas generado en la nube',
              batch_id:  batchRef.id,
              codes:     codes,
              generated: codes.length,
              plan:      plan,
            };
          });
        });
      });
    },

    // ── Listar Fichas (Admin) ─────────────────────────────────
    voucherMatchesPlan: voucherMatchesPlan,

    getVouchers: function(filter) {
      filter = filter || {};
      var pageLimit = Math.max(1, parseInt(filter.limit, 10) || 30);
      var pageNum   = Math.max(1, parseInt(filter.page, 10) || 1);
      var query     = db.collection('vouchers');

      if (filter.status === 'used_group') {
        query = query.where('status', 'in', ['active', 'sold', 'expired']);
      } else if (filter.status) {
        query = query.where('status', '==', filter.status);
      } else {
        query = query.limit(350);
      }

      return query.get().then(function(snap) {
        var nowMs = Date.now();
        var todayBogotaStr = getBogotaDateStr(new Date(nowMs));
        var list = [];
        snap.forEach(function(d) {
          list.push(normalizeVoucherForDisplay(d.data(), d.id, nowMs, todayBogotaStr));
        });

        if (filter.status === 'used_group') {
          list = list.filter(function(v) {
            return v.status === 'active' || v.status === 'sold' || v.status === 'expired';
          });
        } else if (filter.status) {
          list = list.filter(function(v) { return v.status === filter.status; });
        }

        if (filter.plan_id) {
          list = list.filter(function(v) { return voucherMatchesPlan(v, filter.plan_id, filter.plan_name); });
        }

        var searchQ = filter.search || filter.q || '';
        if (searchQ) {
          var s = String(searchQ).toUpperCase().trim();
          list = list.filter(function(v) {
            return (v.code && v.code.indexOf(s) !== -1) ||
                   (v.plan_name && v.plan_name.toUpperCase().indexOf(s) !== -1) ||
                   (v.buyer_note && v.buyer_note.toUpperCase().indexOf(s) !== -1) ||
                   (v.customer_phone && String(v.customer_phone).indexOf(s) !== -1);
          });
        }

        sortVouchersForDisplay(list);

        var total = list.length;
        var pages = Math.max(1, Math.ceil(total / pageLimit));
        if (pageNum > pages) pageNum = pages;
        var start = (pageNum - 1) * pageLimit;
        var sliced = list.slice(start, start + pageLimit);

        return { vouchers: sliced, total: total, pages: pages, page: pageNum };
      });
    },

    // ── Monitor en Tiempo Real: Vendidas, En uso y Expiradas ──
    onUsedVouchersChange: function(cb) {
      if (!db || typeof cb !== 'function') return function() {};
      var fichas = db.collection('vouchers');
      return escucharConMemoria('fichas', 'activated_at', function(desde) {
        return desde
          ? [fichas.where('activated_at', '>=', desde), fichas.where('status', '==', 'sold')]
          : [fichas.where('status', 'in', ['active', 'sold', 'expired'])];
      }, function(docs) {
        var nowMs = Date.now();
        var todayBogotaStr = getBogotaDateStr(new Date(nowMs));
        var list = [];
        var counts = { active: 0, sold: 0, expired: 0 };

        Object.keys(docs).forEach(function(id) {
          var v = normalizeVoucherForDisplay(docs[id], id, nowMs, todayBogotaStr);
          if (counts[v.status] === undefined) return; // revocada después de usarse
          counts[v.status]++;
          list.push(v);
        });

        sortVouchersForDisplay(list);
        cb({ list: list, counts: counts });
      }, function(err) {
        console.warn('[FirebaseDb] onUsedVouchersChange:', err);
      });
    },

    onSalesChange: function(cb) {
      if (!db || typeof cb !== 'function') return function() {};
      var ventas = db.collection('sales');
      return escucharConMemoria('ventas', 'created_at', function(desde) {
        return [desde ? ventas.where('created_at', '>=', desde) : ventas];
      }, function(docs) {
        var list = Object.keys(docs).map(function(id) { return docs[id]; });
        cb(computeSalesMetrics(list), list);
      }, function(err) {
        console.warn('[FirebaseDb] onSalesChange:', err);
      });
    },

    getBatches: function() {
      return db.collection('voucher_batches').orderBy('created_at', 'desc').limit(50).get().then(function(snap) {
        var list = [];
        snap.forEach(function(d) {
          var b = d.data();
          b.id = d.id;
          b.vouchers_total = b.vouchers_total !== undefined ? b.vouchers_total : (b.quantity || 0);
          b.vouchers_available = b.vouchers_available !== undefined ? b.vouchers_available : b.vouchers_total;
          b.vouchers_sold = b.vouchers_sold || 0;
          b.vouchers_active = b.vouchers_active || 0;
          list.push(b);
        });
        return list;
      }).catch(function(err) {
        console.warn('[FirebaseDb] Error getBatches:', err);
        return [];
      });
    },

    getVoucherBatch: function(batchId) {
      var pBatch = db.collection('voucher_batches').doc(batchId).get();
      var pVouchers = db.collection('vouchers').where('batch_id', '==', batchId).get();

      return Promise.all([pBatch, pVouchers]).then(function(results) {
        var bDoc = results[0];
        var vSnap = results[1];
        var vList = [];
        vSnap.forEach(function(d) { vList.push(d.data()); });
        return {
          batch:    bDoc.exists ? Object.assign({ id: bDoc.id }, bDoc.data()) : null,
          vouchers: vList,
        };
      });
    },

    // ── Fichas disponibles por plan (Dashboard) ───────────────
    // Escucha solo las disponibles: tras la primera lectura, cada cambio cuesta una. Antes el tablero releía todas las fichas y todas
    // las ventas en cada cambio, y el 25-dic-2026 se agotó la cuota gratuita del día. Entrega null si no hay datos recientes del servidor.
    onAvailableStockChange: function(cb) {
      if (!db || typeof cb !== 'function') return function() {};
      return db.collection('vouchers').where('status', '==', 'available').onSnapshot({ includeMetadataChanges: true }, function(snap) {
        if (snap.metadata && snap.metadata.fromCache) return cb(null);
        var total = 0;
        var byPlan = new Map();
        snap.forEach(function(d) {
          var voucher = d.data();
          var id = voucher.plan_id == null ? '' : String(voucher.plan_id);
          var name = String(voucher.plan_name || '').trim();
          var key = id ? 'id:' + id : 'name:' + name;
          var plan = byPlan.get(key) || { name: '', total: 0, bot: 0 };
          if (!plan.name && name) plan.name = name;
          plan.total++;
          total++;
          if (voucher.pool_type === 'bot_pool' || voucher.batch_id === 'BOT-POOL' ||
              String(voucher.code || d.id).startsWith('WSP-')) plan.bot++;
          byPlan.set(key, plan);
        });
        cb({
          available: total,
          available_by_plan: Array.from(byPlan.values()).map(function(plan) {
            return { name: plan.name || 'Plan sin identificar', total: plan.total, bot: plan.bot };
          }),
        });
      }, function(err) {
        console.warn('[FirebaseDb] onAvailableStockChange:', err);
        cb(null);
      });
    },

    // ── Vender Ficha ──────────────────────────────────────────
    sellVoucher: function(code, paymentMethod, note) {
      var vRef = db.collection('vouchers').doc(code.toUpperCase());
      return vRef.get().then(function(doc) {
        if (!doc.exists) throw new Error('Ficha no encontrada');
        var v = doc.data();
        if (v.status !== 'available') throw new Error('Ficha no disponible');

        return vRef.update({
          status:         'sold',
          sold_at:        new Date().toISOString(),
          payment_method: paymentMethod || 'efectivo',
          buyer_note:     note || '',
        }).then(function() {
          return db.collection('sales').add({
            voucher_code:   v.code,
            plan_name:      v.plan_name,
            amount:         v.price || 0,
            payment_method: paymentMethod || 'efectivo',
            created_at:     new Date().toISOString(),
          });
        });
      });
    },

    // ── Revocar Ficha ────────────────────────────────────────
    revokeVoucher: function(code) {
      var cleanCode = String(code).toUpperCase().trim();
      return db.collection('vouchers').doc(cleanCode).update({
        status:     'revoked',
        revoked_at: new Date().toISOString(),
      });
    },

    // ── Limpiar Todas las Fichas (Reset de pruebas) ──────────
    clearAllVouchers: function() {
      if (!db) return Promise.reject(new Error('Base de datos Firestore no inicializada'));
      var pVouchers = db.collection('vouchers').get().then(function(snap) {
        if (snap.empty) return;
        var batch = db.batch();
        snap.forEach(function(d) { batch.delete(d.ref); });
        return batch.commit();
      });
      var pBatches = db.collection('voucher_batches').get().then(function(snap) {
        if (snap.empty) return;
        var batch = db.batch();
        snap.forEach(function(d) { batch.delete(d.ref); });
        return batch.commit();
      });
      return Promise.all([pVouchers, pBatches]).then(borrarMemoria);
    },

    // ── Auth Admin (Firebase Auth) ────────────────────────────
    login: function(email, password) {
      if (!auth) return Promise.reject(new Error('Firebase Auth no disponible'));
      return auth.signInWithEmailAndPassword(email, password).then(function(cred) {
        return cred.user.getIdToken().then(function(idToken) {
          localStorage.setItem('fichas_token', idToken);
          localStorage.setItem('fichas_admin', JSON.stringify({
            username: cred.user.email,
            uid: cred.user.uid,
          }));
          return cred.user;
        });
      });
    },

    getFreshToken: function() {
      if (auth && auth.currentUser) {
        return auth.currentUser.getIdToken();
      }
      return Promise.resolve(localStorage.getItem('fichas_token') || null);
    },

    logout: function() {
      localStorage.removeItem('fichas_token');
      localStorage.removeItem('fichas_admin');
      return borrarMemoria().then(function() { return auth ? auth.signOut() : undefined; });
    },

    getAdminUser: function() {
      return (auth && auth.currentUser) || JSON.parse(localStorage.getItem('fichas_admin') || 'null');
    },

    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    DEFAULT_PLANS: DEFAULT_PLANS
  };

  window.firebaseDb = firebaseDb;
})(window);
