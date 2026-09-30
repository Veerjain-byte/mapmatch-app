// One-time password link: /reset#<token>. The token stays in the URL
// fragment (never sent to a server by the browser, never in Referer) and is
// removed from the address bar as soon as it is read.

const $ = (id) => document.getElementById(id);
const token = location.hash.slice(1);
history.replaceState(null, '', '/reset');

function bad(msg) {
  $('who').hidden = true;
  $('bad').textContent = msg;
  $('bad').hidden = false;
}

async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { res, body: await res.json().catch(() => ({})) };
}

(async () => {
  if (!token) return bad('This page needs the link your administrator sent you.');
  try {
    const { res, body } = await post('/api/account/reset/check', { token });
    if (!res.ok) return bad(body.error || `This link does not work (HTTP ${res.status}).`);
    $('who').textContent = `Choose a password for ${body.displayName ? `${body.displayName} (@${body.username})` : `@${body.username}`}.`;
    $('form').hidden = false;
    $('pw').focus();
  } catch {
    bad('Cannot reach the server. Try again in a moment.');
  }
})();

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = (m) => {
    $('err').textContent = m;
    $('err').hidden = false;
  };
  if ($('pw').value.length < 10) return err('Use at least 10 characters.');
  if ($('pw').value !== $('pw2').value) return err('The two passwords do not match.');
  $('save').disabled = true;
  try {
    const { res, body } = await post('/api/account/reset', { token, password: $('pw').value });
    if (!res.ok) return err(body.error || `Could not set the password (HTTP ${res.status}).`);
    $('form').hidden = true;
    $('who').hidden = true;
    $('done').hidden = false;
  } catch {
    err('Cannot reach the server.');
  } finally {
    $('save').disabled = false;
  }
});
