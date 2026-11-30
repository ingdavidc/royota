'use strict';

const CHECKOUT_PROFILE = 'royota-checkout';
const CHECKOUT_TTL_MS = 8 * 60 * 1000;
const CHECKOUT_BYTES = 30 * 1024 * 1024;
const CHECKOUT_CODE = /^P[A-Z0-9]{10}$/;
const FILTER_CHAIN = 'royota-checkout-filter';
const JUMP_COMMENT = 'ROYOTA checkout filter v1';
const ACCESS_SYNC_MS = 60_000;
let lastSent = 0;
let lastConfirmed = 0;
let state = 'pending';

const blockedHosts = [
  'whatsapp.com', 'whatsapp.net', 'wa.me', 'facebook.com', 'facebook.net',
  'fbcdn.net', 'fb.com', 'fb.me', 'messenger.com', 'm.me', 'instagram.com',
  'cdninstagram.com', 'threads.net', 'telegram.org', 't.me', 'telegra.ph',
  'tiktok.com', 'tiktokv.com', 'tiktokcdn.com', 'tiktokcdn-us.com', 'musical.ly',
  'x.com', 'twitter.com', 'twimg.com', 'snapchat.com', 'sc-cdn.net',
  'discord.com', 'discord.gg', 'discordapp.com', 'discordapp.net',
  'signal.org', 'whispersystems.org', 'signal.art', 'signal.me',
];

// IPv4 prefixes published at https://core.telegram.org/resources/cidr.txt.
const telegramNetworks = [
  '91.108.56.0/22', '91.108.4.0/22', '91.108.8.0/22', '91.108.16.0/22',
  '91.108.12.0/22', '149.154.160.0/20', '91.105.192.0/23',
  '91.108.20.0/22', '185.76.151.0/24',
];

function paymentAccessStatus() {
  return {
    ready: state === 'ready' && Date.now() - lastConfirmed < 3 * ACCESS_SYNC_MS,
    state,
    lastConfirmed: lastConfirmed ? new Date(lastConfirmed).toISOString() : null,
  };
}

function acknowledgePaymentAccess(stage) {
  if (!['ready', 'fasttrack', 'configuration'].includes(stage)) return;
  state = stage;
  if (stage === 'ready') lastConfirmed = Date.now();
}

function paymentAccessInstallDue() {
  if (Date.now() - lastSent < ACCESS_SYNC_MS) return false;
  lastSent = Date.now();
  return true;
}

function buildPaymentAccessInstall(ackUrl) {
  const filterRules = [
    ...blockedHosts.flatMap((host) => [host, `*.${host}`].map((pattern) =>
      `protocol=tcp dst-port=443 tls-host="${pattern}"`)),
    ...telegramNetworks.map((prefix) => `dst-address=${prefix}`),
    // Make clients use TCP TLS where the hostname can be checked.
    'protocol=udp dst-port=443',
  ];
  const lines = [
    ':do {',
    ':local checkoutState "configuration"',
    ':do {',
    '  :if ([:len [/interface find where name="bridge-hotspot"]] != 1) do={ :error "Hotspot interface unavailable" }',
    '  :if ([:len [/ip firewall filter find where chain="forward" and action="fasttrack-connection" and disabled=no]] > 0) do={',
    '    :set checkoutState "fasttrack"; :error "FastTrack enabled"',
    '  }',
  ];
  for (const [index, match] of filterRules.entries()) {
    const comment = `ROYOTA checkout drop v1 ${index + 1}`;
    lines.push(`  :if ([:len [/ip firewall filter find where comment="${comment}" and disabled=no]] = 0) do={ /ip firewall filter add chain="${FILTER_CHAIN}" action=drop ${match} comment="${comment}" }`);
  }
  lines.push(
    `  :local checkoutProfile [/ip hotspot user profile find where name="${CHECKOUT_PROFILE}"]`,
    `  :if ([:len $checkoutProfile] = 0) do={ /ip hotspot user profile add name="${CHECKOUT_PROFILE}" address-list="${CHECKOUT_PROFILE}" add-mac-cookie=no shared-users=1 rate-limit="2M/2M" } else={ /ip hotspot user profile set $checkoutProfile address-list="${CHECKOUT_PROFILE}" add-mac-cookie=no shared-users=1 rate-limit="2M/2M" }`,
    `  :local checkoutJump [/ip firewall filter find where comment="${JUMP_COMMENT}"]`,
    '  :local firstForward [:pick [/ip firewall filter find where chain="forward" and dynamic=no] 0]',
    '  :if ([:len $checkoutJump] = 0) do={',
    `    :if ([:len [:tostr $firstForward]] > 0) do={ /ip firewall filter add chain=forward action=jump jump-target="${FILTER_CHAIN}" in-interface=bridge-hotspot src-address-list="${CHECKOUT_PROFILE}" place-before=$firstForward comment="${JUMP_COMMENT}" } else={ /ip firewall filter add chain=forward action=jump jump-target="${FILTER_CHAIN}" in-interface=bridge-hotspot src-address-list="${CHECKOUT_PROFILE}" comment="${JUMP_COMMENT}" }`,
    '  } else={',
    `    /ip firewall filter set $checkoutJump disabled=no chain=forward action=jump jump-target="${FILTER_CHAIN}" in-interface=bridge-hotspot src-address-list="${CHECKOUT_PROFILE}"`,
    '    :if ([:tostr [:pick $checkoutJump 0]] != [:tostr $firstForward]) do={ /ip firewall filter move $checkoutJump $firstForward }',
    '  }',
    '  :set checkoutState "ready"',
    '} on-error={}',
    `:do { /tool fetch url=("${ackUrl}&payment_access=" . $checkoutState) check-certificate=no output=none } on-error={}`,
    '} on-error={}',
  );
  return lines.join('\n');
}

function buildCheckoutUser(op, ackUrl) {
  const { code, mac, op_id: id } = op;
  const expires = Math.floor(Date.parse(op.expires_at) / 1000);
  if (!CHECKOUT_CODE.test(code) || !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac) ||
      id !== `CHECKOUT_${code}` || !Number.isSafeInteger(expires) || expires * 1000 <= Date.now()) return null;

  const comment = `PAYPOOL CHECKOUT ${expires}`;
  return [
    ':do {',
    `  :local remaining (${expires} - ([:tonsec [:timestamp]] / 1000000000))`,
    `  :if ($remaining <= 0 || $remaining > ${CHECKOUT_TTL_MS / 1000}) do={ :error "Checkout expired" }`,
    '  :if ([:len [/ip firewall filter find where chain="forward" and action="fasttrack-connection" and disabled=no]] > 0) do={ :error "FastTrack enabled" }',
    `  :if ([:len [/ip firewall filter find where comment="${JUMP_COMMENT}" and disabled=no]] != 1) do={ :error "Checkout filter unavailable" }`,
    `  :if ([:len [/ip hotspot user profile find where name="${CHECKOUT_PROFILE}" and address-list="${CHECKOUT_PROFILE}"]] != 1) do={ :error "Checkout profile unavailable" }`,
    `  :local checkoutUser [/ip hotspot user find where name="${code}"]`,
    '  :if ([:len $checkoutUser] = 0) do={',
    `    /ip hotspot user add name="${code}" password="${code}" mac-address="${mac}" profile="${CHECKOUT_PROFILE}" limit-uptime=[:totime ($remaining . "s")] limit-bytes-total=${CHECKOUT_BYTES} comment="${comment}"`,
    '  } else={',
    `    :if ([:len [/ip hotspot user find where name="${code}" and profile="${CHECKOUT_PROFILE}" and mac-address="${mac}" and comment="${comment}"]] != 1) do={ :error "Checkout user already exists" }`,
    '  }',
    `  /tool fetch url="${ackUrl}&q=${id}&pc=${code}" check-certificate=no output=none`,
    '} on-error={}',
  ].join('\n');
}

function buildCheckoutCleanup(ackUrl) {
  return [
    ':do {',
    '  :local now ([:tonsec [:timestamp]] / 1000000000)',
    '  :local endedCheckouts ""',
    `  :foreach checkoutUser in=[/ip hotspot user find where profile="${CHECKOUT_PROFILE}"] do={`,
    '    :local checkoutComment [/ip hotspot user get $checkoutUser comment]',
    '    :if ([:pick $checkoutComment 0 17] = "PAYPOOL CHECKOUT ") do={',
    '      :local expires [:tonum [:pick $checkoutComment 17 [:len $checkoutComment]]]',
    '      :local checkoutBytes ([/ip hotspot user get $checkoutUser bytes-in] + [/ip hotspot user get $checkoutUser bytes-out])',
    `      :if (([:typeof $expires] = "num" && $expires <= $now) || $checkoutBytes >= ${CHECKOUT_BYTES}) do={`,
    '        :local checkoutName [/ip hotspot user get $checkoutUser name]',
    '        :foreach sessionId in=[/ip hotspot active find where user=$checkoutName] do={ /ip hotspot active remove $sessionId }',
    '        :foreach cookieId in=[/ip hotspot cookie find where user=$checkoutName] do={ /ip hotspot cookie remove $cookieId }',
    '        /ip hotspot user remove $checkoutUser',
    '        :if ($checkoutName ~ "^P[A-Z0-9]{10}$") do={ :set endedCheckouts ($endedCheckouts . "END_PAY_" . $checkoutName . ",") }',
    '      }',
    '    }',
    '  }',
    `  :if ([:len $endedCheckouts] > 0) do={ /tool fetch url=("${ackUrl}&q=" . $endedCheckouts) check-certificate=no output=none }`,
    '} on-error={}',
  ].join('\n');
}

module.exports = {
  CHECKOUT_PROFILE,
  CHECKOUT_TTL_MS,
  CHECKOUT_CODE,
  paymentAccessStatus,
  acknowledgePaymentAccess,
  paymentAccessInstallDue,
  buildPaymentAccessInstall,
  buildCheckoutUser,
  buildCheckoutCleanup,
};
