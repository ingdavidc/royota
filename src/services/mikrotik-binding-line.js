'use strict';
/**
 * Línea RSC idempotente que asegura UN ip-binding exacto: la MAC con esa IP, o la MAC sin IP.
 * No toca otras entradas de la misma MAC (RouterOS admite varias con distinta IP) y confirma
 * (ACK) solo si la entrada exacta existe al terminar. Verificado en CHR 7.25.1:
 * `find where mac-address=X and address=A` y `find where mac-address=X and !address`.
 */
const REGEX_MAC = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const REGEX_IPV4 = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const TYPES = ['bypassed', 'blocked', 'regular'];

function buildBindingUpsert({ mac, type, address, comment, ackVar, ackId }) {
  if (!REGEX_MAC.test(String(mac || ''))) throw new Error('MAC inválida');
  if (!TYPES.includes(type)) throw new Error('Tipo inválido');
  if (address && !REGEX_IPV4.test(String(address))) throw new Error('IP inválida');
  // Sin ackVar (null) la línea no confirma nada: la usa la recarga tras un reinicio.
  if (ackVar != null && !['royAckQ', 'royAckB'].includes(ackVar)) throw new Error('Variable de ACK inválida');
  if (ackVar != null && !/^[A-Za-z0-9_-]{1,64}$/.test(String(ackId || ''))) throw new Error('ACK inválido');
  if (/["\\$\r\n]/.test(String(comment || ''))) throw new Error('Comentario sin sanear');
  const sel = address ? `mac-address="${mac}" and address="${address}"` : `mac-address="${mac}" and !address`;
  const addrClause = address ? ` address="${address}"` : '';
  return `:do { :local royBf [/ip hotspot ip-binding find where ${sel}]; `
    + `:if ([:len $royBf] = 0) do={ /ip hotspot ip-binding add mac-address="${mac}" type=${type}${addrClause} comment="${comment}" server=all } `
    + `else={ /ip hotspot ip-binding set $royBf type=${type} comment="${comment}" }`
    + (ackVar != null ? `; :if ([:len [/ip hotspot ip-binding find where ${sel}]] > 0) do={ :set ${ackVar} ($${ackVar} . "${ackId},") }` : '')
    + ' } on-error={}';
}

module.exports = { buildBindingUpsert, REGEX_MAC, REGEX_IPV4, TYPES };
