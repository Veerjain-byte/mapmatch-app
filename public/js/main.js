// App shell: hash router (landing and five views in one document, so moving
// between them never reloads), the landing -> analytics transition, the
// navbar, and the sign-in gate for password-protected servers.
//
//   #/            landing
//   #/overview    KPIs, throughput, vehicles, events
//   #/live        live trajectory map (app.js)
//   #/simulator   trajectory simulator
//   #/validation  performance over time + matcher tuning
//   #/system      architecture and runtime status
//   #/admin       users, API keys, fleets (admins)
// /dashboard opens straight into #/overview.

import { $, reducedMotion } from './ui.js';
import { startLive, setLiveVisible } from './app.js';
import { showOverview } from './overview.js';
import './simulator.js';
import { showValidation } from './validation.js';
import { showSystem } from './system.js';
import { showAdmin } from './admin.js';
import './account.js';
import { startLanding, stopLanding } from './landing.js';

const VIEWS = ['overview', 'live', 'simulator', 'validation', 'system', 'admin'];
const TITLES = {
  overview: 'Overview',
  live: 'Live Analytics',
  simulator: 'Simulator',
  validation: 'Validation',
  system: 'System',
  admin: 'Admin',
};

const landing = $('landing');
const app = $('app');
let current = null; // 'landing' or a view name
let appStarted = false;

function parse() {
  const m = /^#\/([a-z]*)/.exec(location.hash);
  const name = m ? m[1] : '';
  if (VIEWS.includes(name)) return name;
  if (!location.hash && location.pathname === '/dashboard') return 'overview';
  return 'landing';
}

/** Gate for servers with DASHBOARD_PASSWORD: send anonymous viewers to /login. */
async function ensureAccess() {
  try {
    const who = await fetch('/api/whoami').then((r) => r.json());
    if (who.dashboardPasswordRequired && !who.role) {
      location.href = `/login?next=${encodeURIComponent('/dashboard')}`;
      return false;
    }
  } catch {
    /* unreachable server: the views show their own offline states */
  }
  return true;
}

async function route() {
  const next = parse();
  if (next === current) return;
  closeMenu();

  if (next === 'landing') {
    showLanding();
    return;
  }
  if (!appStarted) {
    if (!(await ensureAccess())) return;
    appStarted = true;
    startLive();
  }
  const fromLanding = current === 'landing' || current === null;
  if (fromLanding) enterApp(current === 'landing');
  showView(next, !fromLanding);
}

function showLanding() {
  const prev = current;
  current = 'landing';
  document.body.classList.remove('mode-app');
  document.body.classList.add('mode-landing');
  setLiveVisible(false);
  showSystem(false);
  showAdmin(false);
  document.body.classList.remove('on-live');
  app.hidden = true;
  landing.hidden = false;
  landing.classList.remove('leaving');
  document.title = 'MapMatch · Geospatial intelligence';
  setCurrentNav(null);
  window.scrollTo(0, 0);
  startLanding();
  if (prev) $('main').focus({ preventScroll: true });
}

function enterApp(animated) {
  stopLanding();
  document.body.classList.remove('mode-landing');
  document.body.classList.add('mode-app');
  const reveal = () => {
    landing.hidden = true;
    landing.classList.remove('leaving');
    app.hidden = false;
    window.scrollTo(0, 0);
    if (!animated || reducedMotion.matches) return;
    app.classList.add('entering');
    requestAnimationFrame(() => requestAnimationFrame(() => app.classList.remove('entering')));
  };
  if (animated && !reducedMotion.matches) {
    // fade + slight blur + scale out, then the app scales in
    landing.classList.add('leaving');
    setTimeout(reveal, 360);
  } else reveal();
}

function showView(name, focus) {
  const prev = current;
  current = name;
  for (const v of VIEWS) $(`view-${v}`).hidden = v !== name;
  document.body.classList.toggle('on-live', name === 'live');
  setCurrentNav(name);
  document.title = `${TITLES[name]} · MapMatch`;
  if (prev !== name && name !== 'live') window.scrollTo(0, 0);
  // Layout-dependent views measure themselves after they are visible.
  requestAnimationFrame(() => {
    setLiveVisible(name === 'live');
    showSystem(name === 'system');
    showAdmin(name === 'admin');
    if (name === 'overview') showOverview();
    if (name === 'validation') showValidation();
  });
  if (focus) {
    const h = $(`view-${name}`).querySelector('h1');
    h.tabIndex = -1;
    h.focus({ preventScroll: true });
  }
}

function setCurrentNav(name) {
  document.querySelectorAll('[data-nav]').forEach((a) => {
    if (a.dataset.nav === name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}

// ---- navbar ---------------------------------------------------------------------

const navbar = $('navbar');
const onScroll = () => navbar.classList.toggle('scrolled', window.scrollY > 8);
window.addEventListener('scroll', onScroll, { passive: true });
onScroll();

function closeMenu() {
  $('navLinks').classList.remove('open');
  $('btnMenu').setAttribute('aria-expanded', 'false');
  $('btnMenu').setAttribute('aria-label', 'Open menu');
}
$('btnMenu').addEventListener('click', (e) => {
  e.stopPropagation();
  const open = !$('navLinks').classList.contains('open');
  $('navLinks').classList.toggle('open', open);
  $('btnMenu').setAttribute('aria-expanded', String(open));
  $('btnMenu').setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
  if (open) $('navLinks').querySelector('a').focus();
});
document.addEventListener('click', (e) => {
  if ($('navLinks').classList.contains('open') && !$('navLinks').contains(e.target)) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('navLinks').classList.contains('open')) {
    closeMenu();
    $('btnMenu').focus();
  }
});

window.addEventListener('hashchange', route);
route();
