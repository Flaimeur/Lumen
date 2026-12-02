'use strict';
// Bannière « Succès débloqué » affichée par-dessus le jeu (fenêtre transparente, toujours devant, sans prendre le focus).
// Marche sur les jeux en plein écran fenêtré / sans bordure ; un plein écran exclusif peut la cacher.
// Plusieurs styles au choix (Réglages → Comptes → Succès) : Lumen, ou à la façon d'une console (place, forme, animation).
const { BrowserWindow, screen } = require('electron');

const queue = [];
let busy = false;

const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const DURATION = 6200;

// L'image couvre le trophée ; si elle ne charge pas, le trophée reste visible (pas de JavaScript dans la bannière).
const pic = (icon, cls = 'ph') => `<div class="${cls}"${icon ? ` style="background-image:url('${esc(icon).replace(/'/g, '%27')}');font-size:0"` : ''}>🏆</div>`;
const BASE = 'html,body{margin:0;background:transparent;overflow:hidden;font-family:"Segoe UI Variable Text","Segoe UI",-apple-system,system-ui,sans-serif;color:#fff}'
  + '.ph{flex:none;display:grid;place-items:center;background:rgba(250,204,21,.15) center/cover no-repeat}'
  + '.one{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'
  // Capture prise au moment du succès : petit flash blanc, puis la vignette se pose à droite.
  + '.shot{position:relative;flex:none;margin-left:auto;width:92px;height:52px;border-radius:6px;background:#000 center/cover no-repeat;'
  + 'box-shadow:0 0 0 2px rgba(255,255,255,.28),0 6px 16px rgba(0,0,0,.45);animation:shot-in .55s cubic-bezier(.2,1.2,.4,1) .55s both}'
  + '.shot::after{content:"";position:absolute;inset:0;border-radius:inherit;background:#fff;animation:shot-flash .6s ease-out .55s both}'
  + '@keyframes shot-in{from{opacity:0;transform:scale(1.8) rotate(-6deg)}}@keyframes shot-flash{from{opacity:.95}to{opacity:0}}';

// pos : tr (haut droite), tl (haut gauche), bc (bas centre), br (bas droite).
const STYLES = {
  lumen: {
    label: 'Lumen', w: 440, h: 120, pos: 'tr',
    css: ({ accent, kind }) => `.n{position:absolute;inset:10px;display:flex;align-items:center;gap:14px;padding:12px 18px 12px 12px;border-radius:18px;
      background:linear-gradient(135deg,rgba(18,22,36,.94),rgba(10,12,20,.94));border:1px solid rgba(255,255,255,.12);
      box-shadow:0 12px 34px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.08);animation:in .55s cubic-bezier(.2,1.3,.4,1) both,out .4s ease-in 5.6s forwards}
      .n::before{content:"";position:absolute;left:0;top:14px;bottom:14px;width:4px;border-radius:0 4px 4px 0;background:${esc(accent || '#5eead4')}}
      .ph{width:62px;height:62px;border-radius:12px;font-size:30px;box-shadow:0 0 0 2px ${kind === 'capture' ? esc(accent || '#5eead4') : 'rgba(250,204,21,.6)'},0 0 22px rgba(0,0,0,.35)}
      .t{min-width:0;display:flex;flex-direction:column;gap:2px}
      .k{font-size:11px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:${kind === 'capture' ? esc(accent || '#5eead4') : '#facc15'}}
      .a{font-size:16px;font-weight:700}.d{font-size:12.5px;color:rgba(255,255,255,.7)}.g{font-size:11px;color:rgba(255,255,255,.5)}
      @keyframes in{from{opacity:0;transform:translateX(40px) scale(.96)}to{opacity:1;transform:none}}@keyframes out{to{opacity:0;transform:translateX(30px)}}`,
    html: (i) => `<div class="n">${pic(i.icon)}<div class="t"><div class="k one">${esc(i.kicker || '🏆 Succès débloqué · ' + i.source)}</div>
      <div class="a one">${esc(i.name)}</div>${i.desc ? `<div class="d one">${esc(i.desc)}</div>` : ''}<div class="g one">${esc(i.game)}</div></div></div>`,
  },
  // Carte grise sobre en haut à droite, qui descend un peu.
  ps5: {
    label: 'Façon PS5', w: 400, h: 100, pos: 'tr',
    css: () => `.n{position:absolute;inset:10px;display:flex;align-items:center;gap:14px;padding:10px 16px 10px 10px;border-radius:12px;background:rgba(40,40,46,.97);
      box-shadow:0 10px 30px rgba(0,0,0,.5);animation:in .45s cubic-bezier(.2,.9,.3,1) both,out .35s ease-in 5.65s forwards}
      .ph{width:58px;height:58px;border-radius:8px;font-size:28px}.t{min-width:0;display:flex;flex-direction:column;gap:3px}
      .k{font-size:12px;color:#c8c8cf;display:flex;align-items:center;gap:6px}.k b{color:#d9a066;font-size:13px}
      .a{font-size:15.5px;font-weight:600}.g{font-size:12px;color:#9a9aa3}
      @keyframes in{from{opacity:0;transform:translateY(-24px)}to{opacity:1;transform:none}}@keyframes out{to{opacity:0;transform:translateY(-14px)}}`,
    html: (i) => `<div class="n">${pic(i.icon)}<div class="t"><div class="k one">${i.kicker ? esc(i.kicker) : '<b>🏆</b> Trophée obtenu'}</div>
      <div class="a one">${esc(i.name)}</div><div class="g one">${esc(i.game)}</div></div></div>`,
  },
  // Bandeau noir en haut à gauche, qui glisse depuis le bord.
  ps4: {
    label: 'Façon PS4', w: 420, h: 86, pos: 'tl',
    css: () => `.n{position:absolute;inset:8px;display:flex;align-items:center;gap:12px;padding:8px 14px 8px 8px;border-radius:4px;background:rgba(0,0,0,.84);
      animation:in .4s ease-out both,out .35s ease-in 5.65s forwards}
      .ph{width:54px;height:54px;border-radius:2px;font-size:26px}.t{min-width:0;display:flex;flex-direction:column;gap:3px}
      .k{font-size:13.5px}.a{font-size:13px;color:#d6d6d6}
      @keyframes in{from{opacity:0;transform:translateX(-40px)}to{opacity:1;transform:none}}@keyframes out{to{opacity:0;transform:translateX(-30px)}}`,
    html: (i) => `<div class="n">${pic(i.icon)}<div class="t"><div class="k one">${esc(i.kicker || 'Vous avez obtenu un trophée.')}</div>
      <div class="a one">🏆 ${esc(i.name)}</div></div></div>`,
  },
  // Rond en bas au centre qui s'ouvre en pilule (Xbox One / Series).
  xbox: {
    label: 'Façon Xbox', w: 480, h: 112, pos: 'bc',
    css: () => `.n{position:absolute;inset:14px;display:flex;align-items:center;gap:14px;padding:0 26px 0 6px;border-radius:42px;background:#232323;
      box-shadow:0 10px 30px rgba(0,0,0,.55),inset 0 0 0 1px rgba(255,255,255,.08);
      animation:pop .35s cubic-bezier(.2,1.4,.4,1) both,open .5s cubic-bezier(.3,.9,.3,1) .45s both,close .45s ease-in 5.4s forwards}
      .ph{width:72px;height:72px;border-radius:50%;font-size:32px;background-color:#3a3a3a;box-shadow:0 0 0 3px #4a4a4a}
      .t{min-width:0;display:flex;flex-direction:column;gap:3px;animation:fade .3s ease .8s both}
      .k{font-size:13px;color:#bdbdbd}.a{font-size:16px;font-weight:600}
      @keyframes pop{from{opacity:0;transform:scale(.4)}}
      @keyframes open{from{clip-path:inset(0 calc(100% - 84px) 0 0 round 42px)}to{clip-path:inset(0 0 0 0 round 42px)}}
      @keyframes close{to{clip-path:inset(0 calc(100% - 84px) 0 0 round 42px);opacity:0}}@keyframes fade{from{opacity:0}}`,
    html: (i) => `<div class="n">${pic(i.icon)}<div class="t"><div class="k one">${esc(i.kicker || 'Succès débloqué')}</div>
      <div class="a one">🏆 ${esc(i.name)}</div></div></div>`,
  },
  // Pilule claire en bas au centre (Xbox 360).
  xbox360: {
    label: 'Façon Xbox 360', w: 460, h: 96, pos: 'bc',
    css: () => `.n{position:absolute;inset:12px;display:flex;align-items:center;gap:12px;padding:0 24px 0 8px;border-radius:40px;
      background:linear-gradient(#5b5b5b,#2e2e2e);box-shadow:0 8px 24px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.35);
      animation:in .4s cubic-bezier(.2,1.3,.4,1) both,out .35s ease-in 5.65s forwards}
      .ph{width:56px;height:56px;border-radius:50%;font-size:26px;background-color:#1d1d1d;box-shadow:0 0 0 3px #7fb93a}
      .t{min-width:0;display:flex;flex-direction:column;gap:2px}.k{font-size:13px;color:#e6e6e6}.a{font-size:15px;font-weight:600}
      @keyframes in{from{opacity:0;transform:translateY(30px) scale(.9)}to{opacity:1;transform:none}}@keyframes out{to{opacity:0;transform:translateY(20px)}}`,
    html: (i) => `<div class="n">${pic(i.icon)}<div class="t"><div class="k one">${esc(i.kicker || 'Succès débloqué')}</div>
      <div class="a one">${esc(i.name)}</div></div></div>`,
  },
  // Petite boîte bleu nuit en bas à droite, qui monte depuis le bord (Steam).
  steam: {
    label: 'Façon Steam', w: 340, h: 100, pos: 'br',
    css: () => `.n{position:absolute;inset:8px;display:flex;align-items:center;gap:12px;padding:10px 14px 10px 10px;border-radius:3px;
      background:linear-gradient(135deg,#2a3f5a,#1b2838);box-shadow:0 6px 20px rgba(0,0,0,.6);animation:in .45s ease-out both,out .4s ease-in 5.6s forwards}
      .ph{width:64px;height:64px;border-radius:2px;font-size:28px}.t{min-width:0;display:flex;flex-direction:column;gap:3px}
      .k{font-size:13px;color:#fff;font-weight:600}.a{font-size:13px;color:#8fb7d6}.g{font-size:11px;color:#62788c}
      @keyframes in{from{transform:translateY(110%)}to{transform:none}}@keyframes out{to{transform:translateY(110%)}}`,
    html: (i) => `<div class="n">${pic(i.icon)}<div class="t"><div class="k one">${esc(i.kicker || 'Succès débloqué !')}</div>
      <div class="a one">${esc(i.name)}</div><div class="g one">${esc(i.game)}</div></div></div>`,
  },
};

function page(item) {
  const st = STYLES[item.style] || STYLES.lumen;
  let body = st.html(item);
  // La capture (data:image/jpeg) se place en dernier dans la bannière.
  if (item.shot && /^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(item.shot)) body = body.replace(/<\/div>\s*$/, `<div class="shot" style="background-image:url('${item.shot}')"></div></div>`);
  return `<!doctype html><html><head><meta charset="utf-8"><style>${BASE}${st.css(item)}</style></head><body>${body}</body></html>`;
}

function place(st) {
  const a = screen.getPrimaryDisplay().workArea;
  const right = a.x + a.width - st.w - 16;
  const bottom = a.y + a.height - st.h - 16;
  if (st.pos === 'tl') return { x: a.x + 16, y: a.y + 16 };
  if (st.pos === 'bc') return { x: Math.round(a.x + (a.width - st.w) / 2), y: bottom - 30 };
  if (st.pos === 'br') return { x: right, y: bottom };
  return { x: right, y: a.y + 16 };
}

function next() {
  if (busy || !queue.length) return;
  busy = true;
  const item = queue.shift();
  const st = STYLES[item.style] || STYLES.lumen;
  const w = new BrowserWindow({
    width: st.w, height: st.h, ...place(st),
    frame: false, transparent: true, resizable: false, movable: false, focusable: false, skipTaskbar: true,
    alwaysOnTop: true, show: false, hasShadow: false,
    webPreferences: { sandbox: true, contextIsolation: true, javascript: false },
  });
  w.setAlwaysOnTop(true, 'screen-saver');
  // Mac : visible aussi par-dessus un jeu en plein écran (qui a son propre Space).
  if (process.platform === 'darwin') w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  w.setIgnoreMouseEvents(true);
  w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page(item)));
  w.once('ready-to-show', () => { w.showInactive(); if (item.onShow) { try { item.onShow(); } catch { /* son facultatif */ } } });
  setTimeout(() => { if (!w.isDestroyed()) w.destroy(); busy = false; setTimeout(next, 250); }, DURATION);
}

// item : { game, name, desc, icon (URL https), source: 'Steam' | 'RetroAchievements', accent, style }
function notify(item) {
  queue.push(item);
  next();
}

const styleList = () => Object.entries(STYLES).map(([id, s]) => ({ id, label: s.label }));
module.exports = { notify, page, styleList, STYLES };
