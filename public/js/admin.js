// Admin: user accounts, API keys and fleets. Everything goes through the
// existing admin-only API (GET/POST/PATCH/DELETE /api/users, /api/keys,
// GET /api/fleets); the server enforces who may call it.

import { $, el, on, shared, isAdmin, adminFetch, notice } from './ui.js';

const ROLE_TEXT = { admin: 'Admin', fleet: 'Fleet', viewer: 'Viewer', device: 'Device' };
let data = { users: [], keys: [], fleets: [] };
let visible = false;

// ---- helpers ----------------------------------------------------------------------

function ago(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)} d ago`;
  return new Date(iso).toLocaleDateString();
}

function rolePill(role) {
  return el('span', `role-pill role-${role}`, ROLE_TEXT[role] || role);
}

function button(text, cls, onClick, label) {
  const b = el('button', `btn btn-sm ${cls || ''}`.trim(), text);
  b.type = 'button';
  if (label) b.setAttribute('aria-label', label);
  b.addEventListener('click', onClick);
  return b;
}

/** A strong random password from an unambiguous alphabet. */
function generatePassword(len = 16) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const out = [];
  const buf = new Uint32Array(len);
  crypto.getRandomValues(buf);
  for (const n of buf) out.push(abc[n % abc.length]);
  return out.join('').replace(/(.{4})(?=.)/g, '$1-');
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ---- load + render --------------------------------------------------------------------

async function load() {
  try {
    const [u, k, f, r] = await Promise.all([getJson('/api/users'), getJson('/api/keys'), getJson('/api/fleets'), getJson('/api/keys/revoked')]);
    data = { users: u.users, keys: k.keys, fleets: f.fleets, revoked: r.revoked };
    render();
  } catch (err) {
    notice(`Could not load admin data (${err.message}).`);
  }
}

function render() {
  $('admUsers').textContent = String(data.users.length);
  $('admAdmins').textContent = String(data.users.filter((u) => u.role === 'admin' && !u.disabled).length);
  $('admKeys').textContent = String(data.keys.length);
  $('admFleets').textContent = String(data.fleets.length);
  renderUsers();
  renderKeys();
  renderRevoked();
  renderFleets();
}

function renderRevoked() {
  const list = $('revokedList');
  $('revokedWrap').hidden = !data.revoked || !data.revoked.length;
  list.replaceChildren(
    ...(data.revoked || []).map((r) => {
      const li = el('li');
      li.append(rolePill(r.role || 'device'), el('span', null, r.label || 'configuration key'), el('span', 'faint', `revoked ${ago(r.revokedAt)}${r.revokedBy ? ` by ${r.revokedBy}` : ''}`));
      li.append(button('Restore', 'btn-ghost', () => restoreKey(r), `Restore ${r.label}`));
      return li;
    })
  );
}

async function restoreKey(r) {
  if (!window.confirm(`Restore ${r.label}? It works again right away if it is still set in the server configuration.`)) return;
  const res = await adminFetch('POST', `/api/keys/revoked/${r.id}/restore`);
  if (res.ok) {
    notice(`Restored ${r.label}.`);
    load();
  }
}

// ---- one-time links ---------------------------------------------------------------------

function showLink(url, expiresAt, intro) {
  $('linkUrl').textContent = url;
  $('linkIntro').textContent = intro;
  $('linkExpiry').textContent = `Expires ${new Date(expiresAt).toLocaleString()}. Anyone with the link can set the password, so send it privately.`;
  $('linkDialog').showModal();
}
$('linkCopy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('linkUrl').textContent);
    $('linkCopy').lastChild.textContent = 'Copied';
  } catch {
    const r = document.createRange();
    r.selectNodeContents($('linkUrl'));
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    $('linkCopy').lastChild.textContent = 'Press Ctrl+C';
  }
  setTimeout(() => ($('linkCopy').lastChild.textContent = 'Copy'), 2000);
});

async function resetLink(u) {
  const res = await adminFetch('POST', `/api/users/${encodeURIComponent(u.id)}/reset-link`);
  if (!res.ok) return;
  const out = await res.json();
  showLink(out.url, out.expiresAt, `Send this link to ${u.displayName || u.username}. It lets them choose a new password once; their current password keeps working until they do.`);
}

function renderUsers() {
  const me = shared.viewer && shared.viewer.user ? shared.viewer.user.id : null;
  const body = $('userTable').querySelector('tbody');
  $('usersEmpty').hidden = data.users.length > 0;
  body.replaceChildren(
    ...data.users.map((u) => {
      const tr = el('tr');
      if (u.disabled) tr.className = 'is-disabled';
      const who = el('td', 'cell-user');
      const av = el('span', 'avatar', (u.displayName || u.username).slice(0, 1).toUpperCase());
      av.setAttribute('aria-hidden', 'true');
      const names = el('span', 'names');
      names.append(el('b', null, u.displayName || u.username), el('span', 'faint mono', `@${u.username}${u.id === me ? ' · you' : ''}`));
      who.append(av, names);
      const status = el('td');
      const st = el('span', `status-tag ${u.disabled ? 'off' : 'on'}`, u.disabled ? 'Disabled' : 'Active');
      status.append(st);
      const actions = el('td', 'cell-actions');
      actions.append(
        button('Edit', 'btn-ghost', () => openUserDialog(u), `Edit ${u.username}`),
        button('Reset link', 'btn-ghost', () => resetLink(u), `Create a password link for ${u.username}`)
      );
      if (u.id !== me) {
        actions.append(
          button(u.disabled ? 'Enable' : 'Disable', 'btn-ghost', () => setDisabled(u, !u.disabled), `${u.disabled ? 'Enable' : 'Disable'} ${u.username}`),
          button('Delete', 'btn-ghost btn-danger', () => deleteUser(u), `Delete ${u.username}`)
        );
      }
      const roleTd = el('td');
      roleTd.append(rolePill(u.role));
      tr.append(who, roleTd, el('td', null, u.fleetId || '—'), status, el('td', 'faint', ago(u.lastLoginAt)), actions);
      return tr;
    })
  );
}

function renderKeys() {
  const body = $('keyTable').querySelector('tbody');
  if (!data.keys.length) {
    const tr = el('tr');
    const td = el('td', 'faint', 'No API keys yet.');
    td.colSpan = 7;
    tr.append(td);
    body.replaceChildren(tr);
    return;
  }
  body.replaceChildren(
    ...data.keys.map((k) => {
      const tr = el('tr');
      const roleTd = el('td');
      roleTd.append(rolePill(k.role));
      const source = k.source === 'env' ? 'Server config' : k.persisted ? 'Created here' : 'This run only';
      const src = el('td', 'faint', source);
      if (k.source === 'env') src.title = 'Set by an environment variable or launcher file. Revoking it is remembered across restarts.';
      const actions = el('td', 'cell-actions');
      actions.append(button('Revoke', 'btn-ghost btn-danger', () => revokeKey(k), `Revoke ${k.label || k.key}`));
      tr.append(el('td', null, k.label || '—'), roleTd, el('td', null, k.fleetId || '—'), el('td', 'mono', k.key), src, el('td', 'faint', k.usageCount ? `${ago(k.lastUsedAt)} · ${k.usageCount}×` : 'not this run'), actions);
      return tr;
    })
  );
}

function renderFleets() {
  const list = $('fleetList');
  const opts = $('fleetOptions');
  opts.replaceChildren(...data.fleets.map((f) => Object.assign(el('option'), { value: f.id })));
  if (!data.fleets.length) {
    list.replaceChildren(el('li', 'faint', 'No fleets yet. They appear as devices report a fleet name.'));
    return;
  }
  list.replaceChildren(
    ...data.fleets.map((f) => {
      const li = el('li', 'fleet-tile');
      const counts = [f.devices ? `${f.devices} device${f.devices === 1 ? '' : 's'}` : null, f.users ? `${f.users} user${f.users === 1 ? '' : 's'}` : null, f.keys ? `${f.keys} key${f.keys === 1 ? '' : 's'}` : null].filter(Boolean);
      li.append(el('b', null, f.id), el('span', 'faint', counts.join(' · ') || 'no devices seen yet'));
      return li;
    })
  );
}

// ---- users ---------------------------------------------------------------------------

let editing = null; // user being edited, or null when creating

function openUserDialog(user = null) {
  editing = user;
  $('userDialogTitle').textContent = user ? `Edit ${user.username}` : 'New user';
  $('ufUsername').value = user ? user.username : '';
  $('ufUsername').disabled = !!user;
  $('ufDisplay').value = user ? user.displayName || '' : '';
  $('ufRole').value = user ? user.role : 'viewer';
  $('ufFleet').value = user ? user.fleetId || '' : '';
  $('ufPassword').value = user ? '' : generatePassword();
  $('ufSetupRow').hidden = !!user;
  $('ufSetup').checked = !user;
  $('ufPwLabel').textContent = user ? 'New password (leave empty to keep the current one)' : 'Password';
  $('ufPwHint').textContent = user
    ? 'Setting a password signs the user out everywhere.'
    : 'At least 10 characters. Share it with the person securely; they can change it after signing in.';
  $('ufDisabledRow').hidden = !user;
  $('ufDisabled').checked = !!(user && user.disabled);
  $('ufSave').textContent = user ? 'Save changes' : 'Create user';
  $('ufError').hidden = true;
  syncFleetRow();
  syncPwRow();
  $('userDialog').showModal();
  (user ? $('ufDisplay') : $('ufUsername')).focus();
}
function syncFleetRow() {
  $('ufFleetRow').hidden = $('ufRole').value !== 'fleet';
}
$('ufRole').addEventListener('change', syncFleetRow);
function syncPwRow() {
  $('ufPwRow').hidden = !editing && $('ufSetup').checked;
}
$('ufSetup').addEventListener('change', syncPwRow);
$('ufGenerate').addEventListener('click', () => {
  $('ufPassword').value = generatePassword();
  $('ufPassword').select();
});
$('ufCancel').addEventListener('click', () => $('userDialog').close());
$('btnNewUser').addEventListener('click', () => openUserDialog(null));

$('userForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = (m) => {
    $('ufError').textContent = m;
    $('ufError').hidden = false;
  };
  const role = $('ufRole').value;
  const body = {
    displayName: $('ufDisplay').value.trim() || null,
    role,
    fleetId: role === 'fleet' ? $('ufFleet').value.trim() : null,
  };
  if (role === 'fleet' && !body.fleetId) return err('Choose the fleet this user may see.');
  const pw = $('ufPassword').value;
  if (!editing) {
    body.username = $('ufUsername').value.trim();
    if ($('ufSetup').checked) body.setupLink = true;
    else body.password = pw;
  } else {
    if (pw) body.password = pw;
    body.disabled = $('ufDisabled').checked;
  }
  $('ufSave').disabled = true;
  try {
    const res = editing
      ? await adminFetch('PATCH', `/api/users/${encodeURIComponent(editing.id)}`, body, { quiet: true })
      : await adminFetch('POST', '/api/users', body, { quiet: true });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) return err(out.error || `Could not save (HTTP ${res.status}).`);
    $('userDialog').close();
    if (out.setupUrl) {
      showLink(out.setupUrl, out.expiresAt, `Created ${out.user.username}. Send them this link to choose their password; they cannot sign in until they do.`);
    } else {
      notice(editing ? `Saved ${out.user.username}.` : `Created ${out.user.username}. Send them the password you set; it is not shown again.`, 7000);
    }
    load();
  } finally {
    $('ufSave').disabled = false;
  }
});

async function setDisabled(u, disabled) {
  if (disabled && !window.confirm(`Disable ${u.username}? They are signed out at once and cannot sign in until enabled.`)) return;
  const res = await adminFetch('PATCH', `/api/users/${encodeURIComponent(u.id)}`, { disabled });
  if (res.ok) load();
}

async function deleteUser(u) {
  if (!window.confirm(`Delete ${u.username}? This cannot be undone. Disabling keeps the account instead.`)) return;
  const res = await adminFetch('DELETE', `/api/users/${encodeURIComponent(u.id)}`);
  if (res.ok) {
    notice(`Deleted ${u.username}.`);
    load();
  }
}

// ---- keys ----------------------------------------------------------------------------

function openKeyDialog() {
  $('kfInputs').hidden = false;
  $('kfResult').hidden = true;
  $('kfRole').value = 'device';
  $('kfFleet').value = '';
  $('kfLabel').value = '';
  $('kfError').hidden = true;
  $('kfSave').hidden = false;
  $('kfCancel').textContent = 'Cancel';
  syncKeyFleet();
  $('keyDialog').showModal();
  $('kfLabel').focus();
}
function syncKeyFleet() {
  const role = $('kfRole').value;
  $('kfFleetRow').hidden = role === 'admin';
  $('kfFleetHint').textContent = role === 'fleet' ? '(required: the fleet this key may read)' : '(optional for devices: stamps every fix with this fleet)';
}
$('kfRole').addEventListener('change', syncKeyFleet);
$('btnNewKey').addEventListener('click', openKeyDialog);
$('kfCancel').addEventListener('click', () => $('keyDialog').close());
$('keyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const role = $('kfRole').value;
  const fleetId = role === 'admin' ? null : $('kfFleet').value.trim() || null;
  if (role === 'fleet' && !fleetId) {
    $('kfError').textContent = 'A fleet key needs a fleet.';
    $('kfError').hidden = false;
    return;
  }
  $('kfSave').disabled = true;
  try {
    const res = await adminFetch('POST', '/api/keys', { role, fleetId, label: $('kfLabel').value.trim() || null }, { quiet: true });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      $('kfError').textContent = out.error || `Could not create the key (HTTP ${res.status}).`;
      $('kfError').hidden = false;
      return;
    }
    $('kfInputs').hidden = true;
    $('kfError').hidden = true;
    $('kfResult').hidden = false;
    $('kfKey').textContent = out.key;
    $('kfSave').hidden = true;
    $('kfCancel').textContent = 'Done';
    load();
  } finally {
    $('kfSave').disabled = false;
  }
});
$('kfCopy').addEventListener('click', async () => {
  const key = $('kfKey').textContent;
  try {
    await navigator.clipboard.writeText(key);
    $('kfCopy').lastChild.textContent = 'Copied';
  } catch {
    // Clipboard blocked (plain http on a LAN address): select it for Ctrl+C.
    const r = document.createRange();
    r.selectNodeContents($('kfKey'));
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    $('kfCopy').lastChild.textContent = 'Press Ctrl+C';
  }
  setTimeout(() => ($('kfCopy').lastChild.textContent = 'Copy'), 2000);
});

async function revokeKey(k) {
  const extra = k.source === 'env' ? '\n\nThis key comes from the server configuration. It stays revoked after restarts; you can restore it below the key list.' : '';
  if (!window.confirm(`Revoke ${k.label || k.key}? Anything using it stops working immediately.${extra}`)) return;
  const res = await adminFetch('DELETE', `/api/keys/${encodeURIComponent(k.id)}`);
  if (res.ok) {
    notice(`Revoked ${k.label || k.key}.`);
    load();
  }
}

// ---- CSV export ------------------------------------------------------------------------------

async function loadExportDevices() {
  try {
    const out = await getJson('/api/devices?known=1');
    const ids = new Set([...(out.devices || []).map((d) => d.id), ...(out.known || []).map((d) => d.id)]);
    const sel = $('exDevice');
    const keep = sel.value;
    sel.replaceChildren(Object.assign(el('option'), { value: '', textContent: 'All vehicles' }), ...[...ids].sort().map((id) => Object.assign(el('option'), { value: id, textContent: id })));
    sel.value = ids.has(keep) ? keep : '';
  } catch {
    /* the list is a convenience; "All vehicles" still works */
  }
}

async function exportCsv() {
  const q = new URLSearchParams();
  if ($('exDevice').value) q.set('deviceId', $('exDevice').value);
  if ($('exSince').value) q.set('since', String(new Date($('exSince').value).getTime()));
  if ($('exUntil').value) q.set('until', String(new Date($('exUntil').value).getTime()));
  if ($('exMatched').checked) q.set('matchedOnly', '1');
  const btn = $('btnExportCsv');
  btn.disabled = true;
  try {
    const res = await adminFetch('GET', `/api/export/fixes.csv${q.toString() ? `?${q}` : ''}`);
    if (!res.ok) return;
    const blob = await res.blob();
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || 'mapmatch-fixes.csv';
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    notice(`Downloaded ${name}.`);
  } finally {
    btn.disabled = false;
  }
}
$('btnExportCsv').addEventListener('click', exportCsv);

// ---- view lifecycle ------------------------------------------------------------------------

function sync() {
  const admin = isAdmin();
  $('adminDenied').hidden = admin;
  $('adminBody').hidden = !admin;
  if (admin && visible) {
    load();
    loadExportDevices();
  }
}

export function showAdmin(v) {
  visible = v;
  if (v) sync();
}
on('viewer', () => visible && sync());
