// Pairing page. Two kinds of QR code:
// - Phone browser (default): opens /tracker with a one-time code (15 min,
//   single use). The phone trades it for its own device key, so the key is
//   never shown here or captured in a photo of the screen.
// - Android app: a mapmatch://pair link carrying a new device key, for apps
//   built on the MapMatch Android SDK.
// (Kept out of pair.html so the Content-Security-Policy can forbid inline scripts.)

const $ = (id) => document.getElementById(id);
let current = null;

const TEXT = {
  web: {
    lead: 'Scan with the phone camera. It opens the tracker page and connects this phone with its own device key: nothing to type.',
    hint: 'The code works once and expires in 15 minutes. Each paired phone gets its own device key, listed on the Admin page, where you revoke it if the phone is lost.',
  },
  app: {
    lead: 'Scan with a phone running an app built on the MapMatch Android SDK. The code carries the server address, a new device id and a device API key.',
    hint: 'Each code creates a new device key that can only send GPS fixes. Anyone who photographs this code can post fixes as this device, so treat it like a password. Revoke unused keys on the Admin page.',
  },
};

const mode = () => document.querySelector('input[name="mode"]:checked').value;

function applyMode() {
  const m = mode();
  $('lead').textContent = TEXT[m].lead;
  $('hint').textContent = TEXT[m].hint;
  $('extraLabel').textContent = m === 'web' ? 'Expires' : 'Key';
  $('serverIn').placeholder = m === 'web' ? 'auto: the address of this page' : "auto: this machine's LAN address";
}

async function pair() {
  const btn = $('new');
  btn.disabled = true;
  $('qr').textContent = 'Generating…';
  $('warnings').innerHTML = '';
  const m = mode();
  const params = new URLSearchParams();
  if (m === 'web') params.set('mode', 'web');
  if ($('fleetIn').value.trim()) params.set('fleetId', $('fleetIn').value.trim());
  if ($('serverIn').value.trim()) params.set('server', $('serverIn').value.trim());
  try {
    const res = await fetch('/api/pair' + (params.size ? '?' + params : ''), { credentials: 'same-origin', cache: 'no-store' });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) throw new Error('Not signed in. Sign in as an admin at /login, then reload this page.');
    if (res.status === 403) throw new Error('Pairing needs an admin account or admin key.');
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    current = { ...body, link: m === 'web' ? body.trackerUrl : body.pairingUrl };
    // The SVG comes from our own server's qrcode renderer.
    if (body.qrSvg) $('qr').innerHTML = body.qrSvg;
    else $('qr').textContent = 'No QR code (see below); send the link.';
    $('deviceId').textContent = body.deviceId;
    $('server').textContent = body.serverUrl;
    $('fleet').textContent = body.fleetId || 'none';
    $('extra').textContent = m === 'web' ? new Date(body.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : body.key;
    $('link').value = current.link;
    $('copy').disabled = false;
    for (const w of body.warnings || []) {
      const li = document.createElement('li');
      li.textContent = w;
      $('warnings').appendChild(li);
    }
  } catch (err) {
    current = null;
    $('qr').innerHTML = '';
    const p = document.createElement('p');
    p.className = 'error';
    p.textContent = err.message;
    $('qr').appendChild(p);
  } finally {
    btn.disabled = false;
  }
}

document.querySelectorAll('input[name="mode"]').forEach((r) =>
  r.addEventListener('change', () => {
    applyMode();
    pair();
  })
);
$('new').addEventListener('click', pair);
$('copy').addEventListener('click', async () => {
  if (!current) return;
  try {
    await navigator.clipboard.writeText(current.link);
  } catch {
    $('link').select(); // clipboard API blocked (plain http): select for Ctrl+C
  }
  $('copy').textContent = 'Copied';
  setTimeout(() => ($('copy').textContent = 'Copy link'), 1500);
});
applyMode();
pair();
