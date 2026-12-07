'use strict';
/**
 * Canal B v2 — texto de los scripts RouterOS (plantillas). Sin dependencias.
 * Principios:
 *  - Nunca importa ni evalúa lo descargado: solo lee UNA línea firmada y ejecuta una acción de lista cerrada.
 *  - Firma: sha512(secreto|id|acc|arg|secreto). `arg` solo lo usa `fijar-token` (alfabeto restringido).
 *  - Registro persistente de orden (script `royota-canal-b-id`): "<id>|<estado>|<intentos>"
 *      estados: pendiente -> ejecutando -> completada | fallida.
 *    id mayor que el último => orden nueva. id igual y estado != completada y intentos < 3 => reintento legítimo.
 *    id menor, o igual ya completada => repetición: se ignora.
 *  - Acciones de reversión (revertir-etapa5, revertir-pago) solo ejecutan scripts LOCALES ya instalados por ROYOTA.
 */

const ACTIONS = ['informar', 'reparar-sync', 'reiniciar-script-sync', 'refrescar-respaldo', 'revertir-etapa5', 'revertir-pago', 'fijar-token'];
const MAX_TRIES = 3;

// Función de reemplazo de texto (RouterOS no tiene replace).
const REP_FN = ':local rep do={ :local o ""; :local t $s; :local p [:find $t $a]; :while ([:typeof $p] = "num") do={ :set o ($o . [:pick $t 0 $p] . $b); :set t [:pick $t ($p + [:len $a]) [:len $t]]; :set p [:find $t $a] }; :return ($o . $t) };';

const RESPALDAR = String.raw`# ROYOTA canal B v2 - respaldo del canal A (sin token: usa @@TOKEN@@)
:global royotaCbRes; :set royotaCbRes "pend";
${REP_FN}
:do {
  :local sid [/system script find where name="sync-cloud-vouchers"];
  :if ([:len $sid] != 1) do={ :error "sin script A" };
  :local src [/system script get $sid source];
  :if (([:len $src] < 200) || ([:typeof [:find $src "vouchers.rsc"]] != "num")) do={ :error "script A invalido" };
  :local tok [/system script get "royota-canal-b-token" source];
  :if ([:typeof [:find $src $tok]] != "num") do={ :error "el token no aparece en el script A" };
  :local ph [$rep s=$src a=$tok b="@@TOKEN@@"];
  :local pol ""; :foreach x in=[/system script get $sid policy] do={ :if ($pol = "") do={ :set pol $x } else={ :set pol ($pol . "," . $x) } };
  :local dont [:tostr [/system script get $sid dont-require-permissions]];
  :if ([:len [/system script find where name="royota-canal-b-respaldo-sync"]] = 0) do={ /system script add name="royota-canal-b-respaldo-sync" policy=read,write,test source=$ph comment=($pol . "|" . $dont) } else={ /system script set [find where name="royota-canal-b-respaldo-sync"] source=$ph comment=($pol . "|" . $dont) };
  :local sch [/system scheduler find where name="cloud-sync-scheduler"];
  :if ([:len $sch] != 1) do={ :error "sin scheduler A" };
  :local spol ""; :foreach x in=[/system scheduler get $sch policy] do={ :if ($spol = "") do={ :set spol $x } else={ :set spol ($spol . "," . $x) } };
  :local smeta ([:tostr [/system scheduler get $sch interval]] . "|" . [:tostr [/system scheduler get $sch start-time]] . "|" . [:tostr [/system scheduler get $sch disabled]]);
  :local sevt [/system scheduler get $sch on-event];
  :if ([:len [/system script find where name="royota-canal-b-respaldo-sched"]] = 0) do={ /system script add name="royota-canal-b-respaldo-sched" policy=read,write,test source=$spol comment=$smeta } else={ /system script set [find where name="royota-canal-b-respaldo-sched"] source=$spol comment=$smeta };
  :if ([:len [/system script find where name="royota-canal-b-respaldo-schedev"]] = 0) do={ /system script add name="royota-canal-b-respaldo-schedev" policy=read,write,test source=$sevt } else={ /system script set [find where name="royota-canal-b-respaldo-schedev"] source=$sevt };
  :set royotaCbRes "ok";
} on-error={ :set royotaCbRes "error" };
`;

const RESTAURAR = String.raw`# ROYOTA canal B v2 - restaura el canal A desde el respaldo (con el token vigente, politicas y parametros)
:global royotaCbRes; :global royotaCbForce; :global royotaSyncBusy; :set royotaCbRes "pend";
${REP_FN}
:do {
  :if ([:len [/system script find where name="royota-canal-b-respaldo-sync"]] != 1) do={ :error "sin respaldo" };
  :local tok [/system script get "royota-canal-b-token" source];
  :local bk [/system script get "royota-canal-b-respaldo-sync" source];
  :if (([:len $bk] < 200) || ([:typeof [:find $bk "@@TOKEN@@"]] != "num")) do={ :error "respaldo invalido" };
  :local src [$rep s=$bk a="@@TOKEN@@" b=$tok];
  :local meta [/system script get "royota-canal-b-respaldo-sync" comment];
  :local m1 [:find $meta "|"];
  :if ([:typeof $m1] != "num") do={ :error "respaldo sin politica" };
  :local pol [:pick $meta 0 $m1]; :local dont ([:pick $meta ($m1 + 1) [:len $meta]] = "true");
  :local sid [/system script find where name="sync-cloud-vouchers"];
  :local needScript ($royotaCbForce = true);
  :if ([:len $sid] = 0) do={ :set needScript true } else={ :local cur [/system script get $sid source]; :if (([:len $cur] < 200) || ([:typeof [:find $cur "vouchers.rsc"]] != "num")) do={ :set needScript true } };
  :if ($needScript) do={
    :if ([:len $sid] = 0) do={ /system script add name="sync-cloud-vouchers" source=$src policy=[:toarray $pol] dont-require-permissions=$dont } else={ /system script set $sid source=$src policy=[:toarray $pol] dont-require-permissions=$dont };
    :set royotaSyncBusy false;
    :do { /file remove [find where name="sync.tmp.rsc"] } on-error={};
  };
  :local sm [/system script get "royota-canal-b-respaldo-sched" comment];
  :local a1 [:find $sm "|"]; :local a2 [:find $sm "|" ($a1 + 1)];
  :local sInt [:pick $sm 0 $a1]; :local sStart [:pick $sm ($a1 + 1) $a2];
  :local sEvt [/system script get "royota-canal-b-respaldo-schedev" source];
  :local sPol [/system script get "royota-canal-b-respaldo-sched" source];
  :local ch [/system scheduler find where name="cloud-sync-scheduler"];
  :if ([:len $ch] = 0) do={
    :do { /system scheduler add name="cloud-sync-scheduler" interval=$sInt start-time=$sStart on-event=$sEvt policy=[:toarray $sPol] } on-error={ /system scheduler add name="cloud-sync-scheduler" interval=$sInt start-time=$sStart on-event=$sEvt policy=read,write,test }
  } else={ /system scheduler set $ch disabled=no interval=$sInt on-event=$sEvt };
  :if (([:len [/system script find where name="sync-cloud-vouchers"]] != 1) || ([:len [/system scheduler find where name="cloud-sync-scheduler" and disabled=no]] != 1)) do={ :error "verificacion fallida" };
  :set royotaCbRes "ok";
} on-error={ :set royotaCbRes "error" };
`;

function mainScript({ url, latido = '', ackUrl = '' }) {
  const t = String.raw`# ROYOTA canal B v2 - script principal (plantilla)
:global royotaCbBusy; :global royotaCbRes; :global royotaCbForce;
:if ($royotaCbBusy != true) do={
:set royotaCbBusy true;
:do {
:local url "__URL__";
:local latido "__LATIDO__";
:local ackurl "__ACK__";
:local secreto [/system script get "royota-canal-b-secreto" source];
:local idScr "royota-canal-b-id";
:local lg do={ :global royotaCbMsg; :if ($royotaCbMsg != $m) do={ :set royotaCbMsg $m; :log warning ("ROYOTA-CB: " . $m) } };
:local campo do={ :local p [:find $l $k]; :if ([:typeof $p] != "num") do={ :return "" }; :local s ($p + [:len $k]); :local e [:find $l " " $s]; :if ([:typeof $e] != "num") do={ :set e [:len $l] }; :return [:pick $l $s $e] };
${REP_FN}
:local rec [/system script get $idScr source];
:local lastId 0; :local lst "completada"; :local ltr 0;
:local q1 [:find $rec "|"];
:if ([:typeof $q1] = "num") do={
  :local q2 [:find $rec "|" ($q1 + 1)];
  :set lastId [:tonum [:pick $rec 0 $q1]];
  :if ([:typeof $q2] = "num") do={ :set lst [:pick $rec ($q1 + 1) $q2]; :set ltr [:tonum [:pick $rec ($q2 + 1) [:len $rec]]] };
} else={ :set lastId [:tonum $rec] };
:if ([:typeof $lastId] != "num") do={ :set lastId 0 };
:if ([:typeof $ltr] != "num") do={ :set ltr 0 };
:local acc ""; :local arg ""; :local id 0; :local ok false; :local txt "";
:do {
  :local r [/tool fetch url=($url . "?r=" . [:rndnum from=1 to=99999999]) check-certificate=yes idle-timeout=30s http-max-redirect-count=2 output=user as-value];
  :set txt ($r->"data");
} on-error={ $lg m="canal B: sin acceso a la URL de ordenes (el canal A no se toca)" };
:if (([:len $txt] > 0) && ([:len $txt] <= 700)) do={
  :local line $txt;
  :local nl [:find $line "\n"]; :if ([:typeof $nl] = "num") do={ :set line [:pick $line 0 $nl] };
  :local cr [:find $line "\r"]; :if ([:typeof $cr] = "num") do={ :set line [:pick $line 0 $cr] };
  :if (([:len $line] <= 450) && ([:pick $line 0 18] = "# ROYOTA-RECOVERY ")) do={
    :local idS [$campo l=$line k="id="];
    :local sig [$campo l=$line k="sig="];
    :set acc [$campo l=$line k="acc="];
    :set arg [$campo l=$line k="arg="];
    :local idN [:tonum $idS];
    :if (([:typeof $idN] = "num") && ([:tostr $idN] = $idS) && ($idN > 0) && ([:len $sig] = 128) && ([:len $acc] > 0)) do={
      :local buf ($secreto . "|" . $idS . "|" . $acc . "|" . $arg . "|" . $secreto);
      :local calc [:convert from=raw transform=sha512 to=hex $buf];
      :if ($calc = $sig) do={ :set id $idN; :set ok true } else={ $lg m="firma invalida; orden ignorada" };
    } else={ $lg m="formato de orden invalido; ignorada" };
  } else={ :if ([:len $line] > 0) do={ $lg m="contenido no reconocido; ignorado" } };
} else={ :if ([:len $txt] > 700) do={ $lg m="respuesta demasiado grande; ignorada" } };
:local run false; :local tries 0;
:if ($ok = true) do={
  :if ($id > $lastId) do={ :set run true; :set tries 0 } else={
    :if (($id = $lastId) && ($lst != "completada") && ($ltr < ${MAX_TRIES})) do={ :set run true; :set tries $ltr } else={ $lg m=("orden " . $id . " ya procesada o sin reintentos; ignorada") };
  };
};
:if ($run = true) do={
  :local w true;
  :do { /system script set $idScr source=($id . "|pendiente|" . $tries) } on-error={ :set w false };
  :if ($w = true) do={ :set tries ($tries + 1); :do { /system script set $idScr source=($id . "|ejecutando|" . $tries) } on-error={ :set w false } };
  :if ($w = true) do={
    :local res "ok"; :local known true;
    :if ($acc = "informar") do={ :set res "ok" } else={
    :if ($acc = "reparar-sync") do={ :set royotaCbRes "pend"; :set royotaCbForce false; :do { /system script run "royota-canal-b-restaurar" } on-error={}; :if ($royotaCbRes != "ok") do={ :set res "error" } } else={
    :if ($acc = "reiniciar-script-sync") do={ :set royotaCbRes "pend"; :set royotaCbForce true; :do { /system script run "royota-canal-b-restaurar" } on-error={}; :if ($royotaCbRes != "ok") do={ :set res "error" } } else={
    :if ($acc = "refrescar-respaldo") do={ :set royotaCbRes "pend"; :do { /system script run "royota-canal-b-respaldar" } on-error={}; :if ($royotaCbRes != "ok") do={ :set res "error" } } else={
    :if ($acc = "revertir-etapa5") do={
      :if ([:len [/system script find where name="royota-etapa5-undo"]] = 1) do={ :do { /system script run "royota-etapa5-undo"; /system script remove [find where name="royota-etapa5-undo"] } on-error={ :set res "error" } } else={ :set res "error" };
    } else={
    :if ($acc = "revertir-pago") do={
      :if ([:len [/system script find where name="royota-pago-undo"]] = 1) do={ :do { /system script run "royota-pago-undo" } on-error={ :set res "error" } } else={ :set res "error" };
    } else={
    :if ($acc = "fijar-token") do={
      :local al "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~+/=-";
      :local okc (([:len $arg] >= 8) && ([:len $arg] <= 256));
      :if ($okc) do={ :for i from=0 to=([:len $arg] - 1) do={ :if ([:typeof [:find $al [:pick $arg $i ($i + 1)]]] != "num") do={ :set okc false } } };
      :if ($okc) do={
        :do {
          :local old [/system script get "royota-canal-b-token" source];
          :local sid [/system script find where name="sync-cloud-vouchers"];
          :if (([:len $sid] = 1) && ([:len $old] > 0)) do={ :local cur [/system script get $sid source]; :if ([:typeof [:find $cur $old]] = "num") do={ /system script set $sid source=[$rep s=$cur a=$old b=$arg] } };
          :foreach nm in={"sync-cloud-vouchers-backup";"sync-cloud-sched-event"} do={ :local bid [/system script find where name=$nm]; :if (([:len $bid] = 1) && ([:len $old] > 0)) do={ :local bs [/system script get $bid source]; :if ([:typeof [:find $bs $old]] = "num") do={ /system script set $bid source=[$rep s=$bs a=$old b=$arg] } } };
          /system script set "royota-canal-b-token" source=$arg;
          :set royotaCbRes "pend"; :do { /system script run "royota-canal-b-respaldar" } on-error={};
          :if ($royotaCbRes != "ok") do={ :set res "error" };
        } on-error={ :set res "error" };
      } else={ :set res "error" };
    } else={ :set known false };
    };};};};};};
    :local fin "completada";
    :if ($known = false) do={ $lg m=("orden " . $id . " con accion no permitida; no se ejecuta nada") } else={ :if ($res != "ok") do={ :set fin "fallida" } };
    :do { /system script set $idScr source=($id . "|" . $fin . "|" . $tries) } on-error={};
    :log warning ("ROYOTA-CB: orden " . $id . " " . $fin . ": " . $acc);
    :set lastId $id; :set lst $fin; :set ltr $tries;
    :if (([:len $ackurl] > 0) && ($known = true)) do={ :do { /tool fetch url=($ackurl . "canalb_order=" . $id . "-" . $fin . "-" . $acc) http-header-field=("X-Sync-Token:" . [/system script get "royota-canal-b-token" source]) check-certificate=yes idle-timeout=15s output=none } on-error={} };
  };
};
:if ([:len $latido] > 0) do={
  :do {
    :local sa "no"; :local sch2 [/system scheduler find where name="cloud-sync-scheduler"];
    :local rc 0;
    :if ([:len $sch2] > 0) do={ :set sa [/system scheduler get $sch2 disabled]; :set rc [/system scheduler get $sch2 run-count] };
    :local sx "no"; :if ([:len [/system script find where name="sync-cloud-vouchers"]] > 0) do={ :set sx "si" };
    :global royotaSyncBusy;
    /tool fetch url=($latido . "?v=" . [/system resource get version] . "&up=" . [/system resource get uptime] . "&id=" . $lastId . "&st=" . $lst . "&schA_off=" . $sa . "&rc=" . $rc . "&scriptA=" . $sx . "&busyA=" . [:tostr $royotaSyncBusy]) check-certificate=yes idle-timeout=20s output=none;
  } on-error={ $lg m="latido no enviado" };
};
} on-error={ :log warning "ROYOTA-CB: error inesperado en canal B" };
:set royotaCbBusy false;
};
`;
  return t.split('__URL__').join(url).split('__LATIDO__').join(latido).split('__ACK__').join(ackUrl);
}

module.exports = { ACTIONS, MAX_TRIES, RESPALDAR, RESTAURAR, mainScript, REP_FN };
