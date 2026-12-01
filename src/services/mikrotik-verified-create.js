'use strict';
// Genera una operacion idempotente de alta, sin modificar fichas existentes.
// Si no se verifica el resultado, :error impide el ACK combinado del lote.
function buildVerifiedCreate({code, profile, duration, comment}) {
  if (!/^[A-Z0-9][A-Z0-9_-]{2,23}$/.test(code) || !/^[A-Za-z0-9 _.-]{1,32}$/.test(profile) || profile === 'default' || !/^[1-9]\d{0,5}[mhd]$/.test(duration) || typeof comment !== 'string' || /["$\\\[\]{};\r\n\t\x00-\x1f\x7f]/.test(comment)) throw Error('Datos de aprovisionamiento invalidos');
  return `:do { :local rids [/ip hotspot user find where name="${code}"]; :if ([:len $rids] = 0) do={ /ip hotspot user add name="${code}" password="${code}" profile="${profile}" limit-uptime="${duration}" comment="${comment}"; :set rids [/ip hotspot user find where name="${code}"] }; :if ([:len $rids] != 1) do={ :error "ROYOTA: alta no verificada" }; :local rid ($rids->0); :if (([/ip hotspot user get $rid disabled] = true) || ([/ip hotspot user get $rid profile] != "${profile}") || ([/ip hotspot user get $rid limit-uptime] != [:totime "${duration}"])) do={ :error "ROYOTA: perfil o limite no verificado" } } on-error={ :log warning "ROYOTA: alta de ficha pendiente de verificacion"; :error "ROYOTA: alta no confirmada" }`;
}
module.exports = { buildVerifiedCreate };
