# ROYOTA canal B v1 - fuente del script 'royota-canal-b' (plantilla; ver instalar.cjs)
# Lee UNA linea firmada, nunca importa ni ejecuta el archivo descargado.
:global royotaCbBusy;
:if ($royotaCbBusy != true) do={
:set royotaCbBusy true;
:do {
:local url "__URL__";
:local latido "__LATIDO__";
:local secreto [/system script get "royota-canal-b-secreto" source];
:local idScr "royota-canal-b-id";
:local lg do={ :global royotaCbMsg; :if ($royotaCbMsg != $m) do={ :set royotaCbMsg $m; :log warning ("ROYOTA-CB: " . $m) } };
:local campo do={ :local p [:find $l $k]; :if ([:typeof $p] != "num") do={ :return "" }; :local s ($p + [:len $k]); :local e [:find $l " " $s]; :if ([:typeof $e] != "num") do={ :set e [:len $l] }; :return [:pick $l $s $e] };
:local last [:tonum [/system script get $idScr source]];
:if ([:typeof $last] != "num") do={ :set last 0 };
:local acc "";
:local id 0;
:local ok false;
:local txt "";
:do {
  :local r [/tool fetch url=($url . "?r=" . [:rndnum from=1 to=99999999]) check-certificate=yes idle-timeout=30s http-max-redirect-count=2 output=user as-value];
  :set txt ($r->"data");
} on-error={ $lg m="canal B: sin acceso a la URL de ordenes (el canal A no se toca)" };
:if (([:len $txt] > 0) && ([:len $txt] <= 600)) do={
  :local line $txt;
  :local nl [:find $line "\n"]; :if ([:typeof $nl] = "num") do={ :set line [:pick $line 0 $nl] };
  :local cr [:find $line "\r"]; :if ([:typeof $cr] = "num") do={ :set line [:pick $line 0 $cr] };
  :if (([:len $line] <= 200) && ([:pick $line 0 18] = "# ROYOTA-RECOVERY ")) do={
    :local idS [$campo l=$line k="id="];
    :local sig [$campo l=$line k="sig="];
    :set acc [$campo l=$line k="acc="];
    :local idN [:tonum $idS];
    :if (([:typeof $idN] = "num") && ([:tostr $idN] = $idS) && ($idN > 0) && ([:len $sig] = 128) && ([:len $acc] > 0)) do={
      :local buf ($secreto . "|" . $idS . "|" . $acc . "|" . $secreto);
      :local calc [:convert from=raw transform=sha512 to=hex $buf];
      :if ($calc = $sig) do={ :set id $idN; :set ok true } else={ $lg m="firma invalida; orden ignorada" };
    } else={ $lg m="formato de orden invalido; ignorada" };
  } else={ :if ([:len $line] > 0) do={ $lg m="contenido no reconocido; ignorado" } };
} else={ :if ([:len $txt] > 600) do={ $lg m="respuesta demasiado grande; ignorada" } };
:if (($ok = true) && ($id > $last)) do={
  :do { /system script set $idScr source=[:tostr $id] } on-error={ :set ok false };
  :if ($ok = true) do={
    :local sched "cloud-sync-scheduler";
    :local scr "sync-cloud-vouchers";
    :local bk "royota-canal-b-respaldo-sync";
    :local done "";
    :if ($acc = "informar") do={ :set done "informar" };
    :if ($acc = "reparar-sync") do={
      :do {
        :local sid [/system script find where name=$scr];
        :if ([:len $sid] = 0) do={ /system script add name=$scr policy=read,write,test source=[/system script get $bk source] } else={ :if ([:len [/system script get $sid source]] < 200) do={ /system script set $sid source=[/system script get $bk source] } };
        :local ch [/system scheduler find where name=$sched];
        :if ([:len $ch] = 0) do={ :do { /system scheduler add name=$sched interval=5s start-time=startup on-event=("/system script run \"" . $scr . "\";") policy=[:toarray [/system script get "royota-canal-b-respaldo-sched" source]] } on-error={ /system scheduler add name=$sched interval=5s start-time=startup on-event=("/system script run \"" . $scr . "\";") policy=read,write,test } } else={ /system scheduler set $ch disabled=no interval=5s on-event=("/system script run \"" . $scr . "\";") };
        :set done "reparar-sync";
      } on-error={ :set done "reparar-sync-con-error" };
    };
    :if ($acc = "reiniciar-script-sync") do={
      :do {
        :global royotaSyncBusy; :set royotaSyncBusy false;
        :do { /file remove [find where name="sync.tmp.rsc"] } on-error={};
        :local sid [/system script find where name=$scr];
        :if ([:len $sid] = 0) do={ /system script add name=$scr policy=read,write,test source=[/system script get $bk source] } else={ /system script set $sid source=[/system script get $bk source] };
        :local ch [/system scheduler find where name=$sched];
        :if ([:len $ch] > 0) do={ /system scheduler set $ch disabled=no };
        :set done "reiniciar-script-sync";
      } on-error={ :set done "reiniciar-script-sync-con-error" };
    };
    :if ($done = "") do={ :set done ("accion-desconocida-ignorada"); :log warning ("ROYOTA-CB: orden " . $id . " con accion no permitida; no se ejecuta nada") } else={ :log warning ("ROYOTA-CB: orden " . $id . " ejecutada: " . $done) };
    :set last $id;
  };
};
:if ([:len $latido] > 0) do={
  :do {
    :local sa "no"; :local sch2 [/system scheduler find where name="cloud-sync-scheduler"];
    :local rc 0;
    :if ([:len $sch2] > 0) do={ :set sa [/system scheduler get $sch2 disabled]; :set rc [/system scheduler get $sch2 run-count] };
    :local sx "no"; :if ([:len [/system script find where name="sync-cloud-vouchers"]] > 0) do={ :set sx "si" };
    :global royotaSyncBusy;
    /tool fetch url=($latido . "?v=" . [/system resource get version] . "&up=" . [/system resource get uptime] . "&id=" . $last . "&schA_off=" . $sa . "&rc=" . $rc . "&scriptA=" . $sx . "&busyA=" . [:tostr $royotaSyncBusy]) check-certificate=yes idle-timeout=20s output=none;
  } on-error={ $lg m="latido no enviado" };
};
} on-error={ :log warning "ROYOTA-CB: error inesperado en canal B" };
:set royotaCbBusy false;
};
