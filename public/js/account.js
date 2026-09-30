// Navbar account menu: who is signed in, change password (user accounts),
// sign out. The Sign in button shows only when nobody is signed in.

import { $, on, notice } from './ui.js';

const ROLE_TEXT = { admin: 'Admin', fleet: 'Fleet', viewer: 'Viewer' };

on('viewer', (v) => {
  v = v || { role: null };
  const open = v.authMode === 'open';
  $('btnSignIn').hidden = !!v.role || open;
  $('account').hidden = !v.role || open;
  if (!v.role || open) return setMenu(false);
  const u = v.user;
  const name = u ? u.displayName || u.username : v.via === 'session' ? 'Viewer' : `${ROLE_TEXT[v.role] || v.role} key`;
  $('acctName').textContent = name;
  $('acctAvatar').textContent = (u ? name : v.role).slice(0, 1).toUpperCase();
  $('acctFull').textContent = u ? `${name} (@${u.username})` : name;
  $('acctRole').textContent = u
    ? `${ROLE_TEXT[v.role] || v.role}${v.fleetId ? ` · ${v.fleetId}` : ''}`
    : v.via === 'session'
      ? 'Signed in with the dashboard password'
      : `Signed in with an API key${v.fleetId ? ` · ${v.fleetId}` : ''}`;
  $('btnChangePw').hidden = !u;
});

function setMenu(open) {
  $('accountMenu').hidden = !open;
  $('btnAccount').setAttribute('aria-expanded', String(open));
}
$('btnAccount').addEventListener('click', (e) => {
  e.stopPropagation();
  const open = $('accountMenu').hidden;
  setMenu(open);
  if (open) $('accountMenu').querySelector('.menu-item:not([hidden])').focus();
});
document.addEventListener('click', (e) => {
  if (!$('accountMenu').hidden && !$('account').contains(e.target)) setMenu(false);
});
$('accountMenu').addEventListener('keydown', (e) => {
  const items = [...$('accountMenu').querySelectorAll('.menu-item')].filter((n) => !n.hidden);
  const i = items.indexOf(document.activeElement);
  if (e.key === 'Escape') {
    setMenu(false);
    $('btnAccount').focus();
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
  }
});
$('accountMenu').addEventListener('click', (e) => {
  if (e.target.closest('.menu-item')) setMenu(false);
});

// ---- change password -------------------------------------------------------------------

$('btnChangePw').addEventListener('click', () => {
  for (const id of ['pwCurrent', 'pwNext', 'pwRepeat']) $(id).value = '';
  $('pwError').hidden = true;
  $('pwDialog').showModal();
  $('pwCurrent').focus();
});
$('pwCancel').addEventListener('click', () => $('pwDialog').close());
$('pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = (m) => {
    $('pwError').textContent = m;
    $('pwError').hidden = false;
  };
  const next = $('pwNext').value;
  if (next !== $('pwRepeat').value) return err('The new passwords do not match.');
  if (next.length < 10) return err('Use at least 10 characters.');
  $('pwSave').disabled = true;
  try {
    const res = await fetch('/api/account/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ current: $('pwCurrent').value, next }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) return err(out.error || `Could not change the password (HTTP ${res.status}).`);
    $('pwDialog').close();
    notice('Password changed. Other browsers were signed out.');
  } catch {
    err('Cannot reach the server.');
  } finally {
    $('pwSave').disabled = false;
  }
});
