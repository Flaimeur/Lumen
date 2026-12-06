'use strict';
const { app, BrowserWindow, ipcMain, dialog, protocol, net, shell, globalShortcut, safeStorage, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { pathToFileURL } = require('url');
const SYSTEMS = require('./systems');
const { scanLibrary } = require('./scanner');
const { buildLaunch } = require('./launcher');
const { fetchMissingThumbnails } = require('./thumbnails');
const romm = require('./romm');
const { scanPcStores, fetchSteamGridDB, getSteamDir, steamAccounts, setSteamAccountMode, steamAccountFilter } = require('./pcstores');
const achievements = require('./achievements');
const { fetchIidb, applyIidb, iidbOptions, listCollections, gameIcons } = require('./iidb');
const { STORES } = require('./pcstores');
const P = require('./platform');

let pcLaunchers = new Map(); // id « steam:123 » → infos de lancement (rempli à chaque scan)
const WEB_COVER_HOSTS = /^https:\/\/(cdn\.cloudflare\.steamstatic\.com|shared\.cloudflare\.steamstatic\.com|steamcdn-a\.akamaihd\.net|cdn2\.steamgriddb\.com|assets\.iisu\.network|media\.retroachievements\.org|cdn[0-9]*\.epicgames\.com|cdn[0-9]*\.unrealengine\.com|img\.itch\.zone)\//;

protocol.registerSchemesAsPrivileged([
  { scheme: 'lumen-media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

// La fenêtre reste « visible » pendant qu'un jeu tourne pour pouvoir lire la manette (raccourci de sortie).
// Mémoire : l'audio de Chromium tourne dans le processus principal au lieu d'un processus à part (environ 30 Mo de moins).
// « --processus-separes » revient au fonctionnement standard de Chromium.
const LOW_MEM = !process.argv.includes('--processus-separes');
// Cache web de Chromium limité à 32 Mo (les images utiles sont déjà gardées par Lumen dans web-covers).
app.commandLine.appendSwitch('disk-cache-size', String(32 * 1024 * 1024));
app.commandLine.appendSwitch('disable-features', ['CalculateNativeWinOcclusion', ...(LOW_MEM ? ['AudioServiceOutOfProcess'] : [])].join(','));

const MEDIA_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.webm', '.mkv', '.mp3', '.ogg', '.opus', '.wav', '.m4a', '.flac']);
// Mac : Ctrl (et pas Cmd) pour ne pas prendre Cmd+Maj+Q, qui ferme la session macOS.
const MOD = P.IS_MAC ? 'Control' : 'CommandOrControl';
const QUIT_SHORTCUT = `${MOD}+Shift+Q`;
const MENU_SHORTCUT = `${MOD}+Shift+M`;
const ingame = require('./ingame');
// Statut Discord (« Rich Presence ») : le jeu lancé par Lumen s'affiche sur le profil Discord.
const discordRpc = require('./discordrpc');
let discordOn = null;
function discordSet(game, consoleName) {
  const c = loadConfig().discord || {};
  if (!c.presence || !c.clientId || !game || game.source === 'app') return;
  const img = /^web-cover:https:\/\//.test(String(game.cover || '')) ? String(game.cover).slice(10) : undefined;
  discordRpc.setActivity(c.clientId, { details: game.name, state: consoleName ? consoleName + ' · via Lumen' : 'via Lumen', startedAt: Date.now(), image: img })
    .then((ok) => { if (ok) discordOn = { path: game.path }; }).catch(() => {});
}
function discordClear() {
  if (!discordOn) return;
  discordOn = null;
  const c = loadConfig().discord || {};
  if (c.clientId) discordRpc.setActivity(c.clientId, null).catch(() => {});
}
let win = null;
let currentGame = null; // { child, path }

// ---------- Configuration ----------
const configPath = () => path.join(app.getPath('userData'), 'config.json');
const libraryCachePath = () => path.join(app.getPath('userData'), 'library-cache.json');

function defaultConfig() {
  const home = os.homedir();
  return {
    romsRoot: '',
    mediaRoot: path.join(home, 'ES-DE', 'downloaded_media'),
    gamelistsRoot: path.join(home, 'ES-DE', 'gamelists'),
    emulators: { retroarch: '', dolphin: '', pcsx2: '', cemu: '', eden: '', switch2: '', azahar: '', duckstation: '', melonds: '', ppsspp: '' },
    commands: {},
    swapAB: false,
    fullscreen: true,
    sounds: true,
    soundbites: true,
    videos: true,
    volume: 0.7,
    accent: '#5eead4',
    sort: 'name',
    favorites: [],
    collections: {},
    recent: [],
    playtime: {},
    lastPlayed: {},
    romm: { enabled: false, url: '', username: '', downloadDir: path.join(home, 'Documents', 'Lumen', 'RomM') },
    pcStores: { steam: true, epic: true, gog: true, itch: true, steamUninstalled: true },
    retroachievements: { username: '' }, // la clé Web API est chiffrée à part
    // Musique de fond et sons d'interface : dossiers de Documents\Lumen pris par défaut s'ils existent.
    music: (() => { const d = path.join(home, 'Documents', 'Lumen', 'Musique iiSU'); const ok = fs.existsSync(d); return { enabled: ok, dir: ok ? d : '', volume: 0.35 }; })(),
    uiSoundsDir: (() => { const d = path.join(home, 'Documents', 'Lumen', 'Sons iiSU'); return fs.existsSync(d) ? d : ''; })(),
    iidb: { enabled: true, priority: true }, // images iiDB ; priority : elles remplacent les autres
    apps: [], // { id, name, target, image } : applications hors jeux (Word, navigateur…)
    platformDir: path.join(home, 'Documents', 'Lumen', 'Plateformes'),
  };
}

// ---------- Visuels de consoles (icônes, logos, bannières déposés par l'utilisateur) ----------
const PLATFORM_KINDS = { icons: 'icon', logos: 'logo', heroes: 'hero' };
function scanPlatformArt(dir) {
  const { findSystem } = require('./scanner');
  const out = {};
  if (!dir) return out;
  for (const [folder, kind] of Object.entries(PLATFORM_KINDS)) {
    const sub = path.join(dir, folder);
    try { fs.mkdirSync(sub, { recursive: true }); } catch { /* lecture seule */ }
    let files = [];
    try { files = fs.readdirSync(sub); } catch { continue; }
    for (const f of files) {
      if (!['.png', '.jpg', '.jpeg', '.webp'].includes(path.extname(f).toLowerCase())) continue;
      const stem = path.parse(f).name.toLowerCase();
      const store = /^(pc-)?(steam|epic|gog|itch|ea|ubisoft|battlenet|amazon|xbox)$/.exec(stem);
      const sys = store ? null : SYSTEMS.find((s) => s.id === stem) || findSystem(stem);
      const id = store ? `pc-${store[2]}` : sys && sys.id;
      if (!id) continue;
      (out[id] = out[id] || {})[kind] = path.join(sub, f);
    }
  }
  return out;
}

// ---------- SteamGridDB : clé chiffrée par Windows et cache des images trouvées ----------
const sgdbKeyPath = () => path.join(app.getPath('userData'), 'steamgriddb-key.bin');
const sgdbArtPath = () => path.join(app.getPath('userData'), 'steamgriddb-art.json');
function readSgdbKey() {
  try {
    const buf = fs.readFileSync(sgdbKeyPath());
    return (safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf8')).trim();
  } catch { return ''; }
}
function readSgdbArt() {
  try { return JSON.parse(fs.readFileSync(sgdbArtPath(), 'utf8')) || {}; } catch { return {}; }
}
// Noms français des étiquettes Steam (liste publique du Store), gardés une semaine.
const steamTagsPath = () => path.join(app.getPath('userData'), 'steam-tags.json');
async function refreshSteamTags() {
  const res = await net.fetch('https://store.steampowered.com/tagdata/populartags/french', { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(String(res.status));
  const list = await res.json();
  const names = Object.fromEntries(list.filter((t) => t && t.tagid && t.name).map((t) => [t.tagid, t.name]));
  fs.writeFileSync(steamTagsPath(), JSON.stringify({ at: Date.now(), names }));
  return names;
}
async function steamTagNames() {
  let cached = null;
  try { cached = JSON.parse(fs.readFileSync(steamTagsPath(), 'utf8')); } catch { /* pas encore de cache */ }
  if (!cached) { try { return await refreshSteamTags(); } catch { return {}; } }
  if (Date.now() - cached.at > 7 * 86400e3) refreshSteamTags().catch(() => {});
  return cached.names || {};
}
const scanPc = async (cfg) => { setSteamAccountMode((cfg.pcStores || {}).steamAccount); return scanPcStores(cfg.pcStores, readSgdbArt(), await steamTagNames()); };
const steamAcc = async (dir) => { setSteamAccountMode((loadConfig().pcStores || {}).steamAccount); return steamAccountFilter(dir); };
// Ouvrir un launcher : Steam (normal ou Big Picture), Epic Games, GOG Galaxy.
ipcMain.handle('store:open', async (_e, store, mode) => {
  try {
    if (store === 'steam') { await shell.openExternal(mode === 'bigpicture' ? 'steam://open/bigpicture' : 'steam://open/main'); return { ok: true }; }
    if (store === 'epic') { await shell.openExternal('com.epicgames.launcher://store'); return { ok: true }; }
    if (store === 'gog' && P.IS_MAC) {
      const app_ = ['/Applications/GOG Galaxy.app', path.join(os.homedir(), 'Applications', 'GOG Galaxy.app')].find((p) => fs.existsSync(p));
      if (app_) { const err = await shell.openPath(app_); return err ? { ok: false, error: err } : { ok: true }; }
      await shell.openExternal('goggalaxy://');
      return { ok: true };
    }
    if (store === 'itch' && P.IS_MAC) {
      const app_ = ['/Applications/itch.app', path.join(os.homedir(), 'Applications', 'itch.app')].find((p) => fs.existsSync(p));
      if (!app_) return { ok: false, error: 'itch introuvable sur ce Mac.' };
      const err = await shell.openPath(app_);
      return err ? { ok: false, error: err } : { ok: true };
    }
    if (store === 'gog') {
      const pf = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
      const exe = [path.join(pf, 'GOG Galaxy', 'GalaxyClient.exe'), path.join(process.env.ProgramFiles || '', 'GOG Galaxy', 'GalaxyClient.exe')].find((p) => fs.existsSync(p));
      if (exe) { const err = await shell.openPath(exe); return err ? { ok: false, error: err } : { ok: true }; }
      await shell.openExternal('goggalaxy://');
      return { ok: true };
    }
    if (store === 'itch') {
      // Le lanceur officiel (itch-setup --prefer-launch) ouvre la dernière version installée.
      const setup = path.join(process.env.LOCALAPPDATA || '', 'itch', 'itch-setup.exe');
      if (!fs.existsSync(setup)) return { ok: false, error: 'itch introuvable sur ce PC.' };
      spawn(setup, ['--prefer-launch', '--appname', 'itch'], { detached: true, stdio: 'ignore' }).unref();
      return { ok: true };
    }
    // EA app, Ubisoft Connect, Battle.net, Amazon Games, Xbox.
    const more = require('./morestores').launcherCommand(store);
    if (more) {
      if (more.uri) await shell.openExternal(more.uri);
      else spawn(more.exe, more.args || [], { detached: true, stdio: 'ignore' }).unref();
      return { ok: true };
    }
    if (['ea', 'ubisoft', 'battlenet', 'amazon', 'xbox'].includes(store)) return { ok: false, error: 'Launcher introuvable sur ce PC.' };
    return { ok: false, error: 'Launcher inconnu' };
  } catch (err) { return { ok: false, error: `Impossible d'ouvrir le launcher : ${err.message}` }; }
});
// Désinstaller un jeu PC : chaque launcher a sa façon de faire.
//  Steam : sa propre fenêtre de confirmation (steam://uninstall). GOG : le désinstalleur du jeu (unins000.exe).
//  itch : dossier du jeu mis à la Corbeille (récupérable). Epic : pas de commande publique, on ouvre la bibliothèque.
ipcMain.handle('pc:uninstall', async (_e, id) => {
  id = String(id || '');
  if (!/^(steam|epic|gog|itch|ea|ubisoft|battlenet|amazon|xbox):/.test(id)) return { ok: false, error: 'Jeu PC inconnu.' };
  try {
    if (!pcLaunchers.has(id)) pcLaunchers = (await scanPc(loadConfig())).launchers;
    const l = pcLaunchers.get(id);
    if (!l) return { ok: false, error: 'Jeu introuvable : il est peut-être déjà désinstallé.' };
    const store = id.split(':')[0];
    if (store === 'steam') { await shell.openExternal(`steam://uninstall/${id.slice(6)}`); return { ok: true, how: 'steam' }; }
    if (store === 'epic') { await shell.openExternal('com.epicgames.launcher://library'); return { ok: true, how: 'epic' }; }
    if (store === 'gog') {
      let un = null;
      try { un = l.dir && fs.readdirSync(l.dir).filter((f) => /^unins\d*\.exe$/i.test(f)).sort()[0]; } catch { /* dossier absent */ }
      if (!un) return { ok: false, error: 'Désinstalleur introuvable : passe par GOG Galaxy.' };
      spawn(path.join(l.dir, un), [], { cwd: l.dir, detached: true, stdio: 'ignore' }).unref();
      return { ok: true, how: 'gog' };
    }
    if (store === 'itch') {
      // Vraie désinstallation par butler (l'appli itch voit le jeu désinstallé) ; sinon, dossier à la Corbeille.
      const ib = require('./itchbutler');
      if (ib.butlerExe()) {
        const r = await ib.uninstall(id.slice(5));
        pcLaunchers.delete(id);
        return { ok: true, how: 'itch', cleaned: r.cleaned };
      }
      // Garde-fou : seulement un dossier de jeu itch (avec son reçu), rangé dans un dossier d'installation itch.
      const dir = l.dir && path.resolve(l.dir);
      const inside = dir && require('./pcstores').itchInstallDirs().some((b) => path.dirname(dir) === path.resolve(b));
      if (!inside || !fs.existsSync(path.join(dir, '.itch', 'receipt.json.gz'))) return { ok: false, error: 'Dossier du jeu introuvable.' };
      await shell.trashItem(dir);
      pcLaunchers.delete(id);
      return { ok: true, how: 'itch' };
    }
    // Xbox : la page Applications de Windows. Les autres : le désinstalleur déclaré à Windows.
    if (store === 'xbox') { await shell.openExternal('ms-settings:appsfeatures'); return { ok: true, how: 'xbox' }; }
    if (l.uninstall) {
      spawn(l.uninstall, [], { shell: true, detached: true, stdio: 'ignore', windowsHide: false }).unref();
      return { ok: true, how: store };
    }
    const lc = require('./morestores').launcherCommand(store);
    if (lc) { if (lc.uri) await shell.openExternal(lc.uri); else spawn(lc.exe, lc.args || [], { detached: true, stdio: 'ignore' }).unref(); return { ok: true, how: 'launcher' }; }
  } catch (err) { return { ok: false, error: `Impossible de désinstaller : ${err.message}` }; }
  return { ok: false, error: 'Launcher inconnu.' };
});
ipcMain.handle('steam:accounts', async () => { const dir = await getSteamDir(); return dir ? steamAccounts(dir) : []; });

// ---------- RomM : secret chiffré par Windows (DPAPI via safeStorage) ----------
const rommSecretPath = () => path.join(app.getPath('userData'), 'romm-secret.bin');
const rommLibPath = () => path.join(app.getPath('userData'), 'romm-library.json');

function readRommSecret() {
  try {
    const buf = fs.readFileSync(rommSecretPath());
    const text = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf8');
    return JSON.parse(text);
  } catch { return {}; }
}

function writeRommSecret(secret) {
  const text = JSON.stringify(secret);
  const buf = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(text) : Buffer.from(text, 'utf8');
  fs.mkdirSync(path.dirname(rommSecretPath()), { recursive: true });
  fs.writeFileSync(rommSecretPath(), buf);
}

function rommClient(cfg = loadConfig()) {
  const s = readRommSecret();
  return new romm.RommClient({ url: cfg.romm.url, token: s.token, username: cfg.romm.username, password: s.password });
}

async function rommLibrary(cfg, { refresh }) {
  if (!cfg.romm.enabled || !cfg.romm.url) return null;
  const dir = cfg.romm.downloadDir;
  if (refresh) {
    try {
      const lib = await romm.fetchRommLibrary(rommClient(cfg), dir);
      fs.writeFileSync(rommLibPath(), JSON.stringify(lib));
      return lib;
    } catch (err) {
      // Hors ligne : on garde la dernière liste connue, en signalant l'erreur.
      try {
        const cached = romm.refreshLocalState(JSON.parse(fs.readFileSync(rommLibPath(), 'utf8')), dir);
        cached.error = err.message;
        return cached;
      } catch { return { systems: [], skipped: [], error: err.message }; }
    }
  }
  try { return romm.refreshLocalState(JSON.parse(fs.readFileSync(rommLibPath(), 'utf8')), dir); } catch { return null; }
}

function detectRetroArch() {
  if (P.IS_MAC) {
    return [
      '/Applications/RetroArch.app',
      path.join(os.homedir(), 'Applications', 'RetroArch.app'),
      path.join(P.appData(), 'Steam', 'steamapps', 'common', 'RetroArch', 'RetroArch.app'),
    ].find((p) => fs.existsSync(p)) || '';
  }
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const candidates = [
    'C:\\RetroArch-Win64\\retroarch.exe',
    'C:\\RetroArch\\retroarch.exe',
    path.join(process.env.APPDATA || '', 'RetroArch', 'retroarch.exe'),
    path.join(pf, 'RetroArch', 'retroarch.exe'),
    path.join(pf86, 'Steam', 'steamapps', 'common', 'RetroArch', 'retroarch.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || '';
}

function loadConfig() {
  const d = defaultConfig();
  let cfg = d;
  try {
    const c = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    cfg = { ...d, ...c, emulators: { ...d.emulators, ...(c.emulators || {}) }, romm: { ...d.romm, ...(c.romm || {}) }, pcStores: { ...d.pcStores, ...(c.pcStores || {}) }, iidb: { ...d.iidb, ...(c.iidb || {}) }, retroachievements: { ...d.retroachievements, ...(c.retroachievements || {}) } };
  } catch { /* première ouverture */ }
  if (!cfg.emulators.retroarch) cfg.emulators.retroarch = detectRetroArch();
  return cfg;
}

function saveConfig(cfg) {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2));
}

function isInside(child, parent) {
  if (!parent) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// ---------- Fenêtre ----------
function createWindow() {
  const cfg = loadConfig();
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    title: 'Lumen',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    backgroundColor: '#07090f',
    autoHideMenuBar: true,
    fullscreen: cfg.fullscreen && !process.argv.includes('--windowed'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  win.removeMenu();
  if (P.IS_MAC) {
    // Mac : la barre de menus est commune à l'appli ; on garde le minimum (Cmd+Q, copier/coller, plein écran).
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      { label: 'Présentation', submenu: [{ role: 'togglefullscreen', label: 'Plein écran' }, { role: 'reload', label: 'Recharger' }, { role: 'toggleDevTools', label: 'Outils de développement' }] },
      { role: 'windowMenu', label: 'Fenêtre' },
    ]));
  }
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('closed', () => { win = null; });
}

// ---------- Jeu en cours ----------
function quitCurrentGame() {
  if (!currentGame) return false;
  const { child } = currentGame;
  if (P.IS_MAC) {
    // Processus enfants d'abord (certains émulateurs en lancent), puis l'émulateur ; forcé après 3 s.
    execFile('/usr/bin/pkill', ['-TERM', '-P', String(child.pid)], () => {});
    try { child.kill('SIGTERM'); } catch { /* déjà fermé */ }
    setTimeout(() => { if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch { /* déjà fermé */ } } }, 3000);
    return true;
  }
  // taskkill /T ferme aussi les processus enfants (certains émulateurs en lancent).
  execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => {});
  return true;
}

// ---------- Veille / redémarrage / extinction du PC ----------
let macPowerTimer = null;
function powerAction(action) {
  const { execFile } = require('child_process');
  if (P.IS_MAC) {
    if (action === 'sleep') { execFile('/usr/bin/pmset', ['sleepnow'], () => {}); return { ok: true }; }
    if (action === 'shutdown' || action === 'restart') {
      // 5 s pour annuler, comme sur Windows. macOS demande une fois l'autorisation de piloter « System Events ».
      clearTimeout(macPowerTimer);
      macPowerTimer = setTimeout(() => {
        execFile('/usr/bin/osascript', ['-e', `tell application "System Events" to ${action === 'shutdown' ? 'shut down' : 'restart'}`], () => {});
      }, 5000);
      return { ok: true };
    }
    if (action === 'cancel') { clearTimeout(macPowerTimer); macPowerTimer = null; return { ok: true }; }
    return { ok: false, error: 'Action inconnue' };
  }
  if (action === 'sleep') {
    // Veille (pas l'hibernation) via l'API Windows.
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState([System.Windows.Forms.PowerState]::Suspend, $false, $false)'], { windowsHide: true }, () => {});
    return { ok: true };
  }
  if (action === 'shutdown' || action === 'restart') {
    execFile('shutdown.exe', [action === 'shutdown' ? '/s' : '/r', '/t', '5', '/c', 'Lumen : ' + (action === 'shutdown' ? 'extinction' : 'redémarrage') + ' du PC'], { windowsHide: true }, () => {});
    return { ok: true };
  }
  if (action === 'cancel') { execFile('shutdown.exe', ['/a'], { windowsHide: true }, () => {}); return { ok: true }; }
  return { ok: false, error: 'Action inconnue' };
}
ipcMain.handle('power:action', (_e, action) => powerAction(String(action || '')));

// ---------- Télécommande sur téléphone (réseau local, code à 6 chiffres) ----------
const remote = require('./remote');
let remoteLib = []; // envoyée par l'interface : [{ path, name, sys, cover, recent, fav }]
const newPin = () => String(require('crypto').randomInt(0, 1000000)).padStart(6, '0');
function remoteHooks() {
  return {
    library: () => remoteLib,
    launch: (p) => { if (win && !win.isDestroyed()) win.webContents.send('remote:launch', p); },
    media: (cmd) => require('./mediactl').ask(cmd, path.join(app.getPath('userData'), 'media-covers')),
    companionRun: (id, a) => require('./companions').run(id, a),
    quitGame: () => quitCurrentGame(),
    power: (a) => (['sleep', 'shutdown', 'restart'].includes(a) ? powerAction(a) : { ok: false }),
    state: async () => {
      let media = null, cos = [];
      try { media = await require('./mediactl').ask('state', path.join(app.getPath('userData'), 'media-covers')); } catch { /* indisponible */ }
      try { cos = (await require('./companions').list()).map((c) => ({ id: c.id, name: c.name, color: c.color, status: c.status, actions: c.actions.map((a) => ({ id: a.id, label: a.label })) })); } catch { /* aucune */ }
      const g = currentGame && remoteLib.find((x) => x.path === currentGame.path);
      return { playing: currentGame ? (g ? g.name : path.parse(currentGame.path).name) : null, media: media && { active: media.active, title: media.title, artist: media.artist, status: media.status, vol: media.vol }, companions: cos };
    },
  };
}
function remoteInfo() {
  const c = loadConfig().remote || {};
  return { enabled: !!c.enabled, pin: c.pin || '', port: remote.PORT, addresses: remote.lanAddresses() };
}
function remoteApply() {
  const cfg = loadConfig();
  const c = cfg.remote || {};
  if (c.enabled) {
    if (!c.pin) { c.pin = newPin(); cfg.remote = c; saveConfig(cfg); }
    remote.start(remoteHooks(), c.pin);
  } else remote.stop();
  return remoteInfo();
}
app.whenReady().then(() => setTimeout(remoteApply, 3000));
ipcMain.handle('remote:info', () => remoteInfo());
ipcMain.handle('remote:set', (_e, on) => { const cfg = loadConfig(); cfg.remote = { ...(cfg.remote || {}), enabled: !!on }; saveConfig(cfg); return remoteApply(); });
ipcMain.handle('remote:newPin', () => { const cfg = loadConfig(); cfg.remote = { ...(cfg.remote || {}), pin: newPin() }; saveConfig(cfg); remote.setPin(cfg.remote.pin); return remoteInfo(); });
ipcMain.on('remote:library', (_e, list) => { if (Array.isArray(list)) remoteLib = list.slice(0, 20000).map((g) => ({ path: String(g.path), name: String(g.name).slice(0, 120), sys: String(g.sys || '').slice(0, 20), cover: g.cover ? String(g.cover) : '', recent: Number(g.recent) || 0, fav: !!g.fav })); });
app.on('will-quit', () => remote.stop());

// ---------- Sauvegardes des émulateurs vers le cloud ----------
const saves = require('./saves');
function backupSaves(reason) {
  const cfg = loadConfig();
  if (!(cfg.cloudSaves && cfg.cloudSaves.enabled)) return Promise.resolve(null);
  return saves.backup(cfg).then((r) => {
    if (r && r.ok) { const c = loadConfig(); c.cloudSaves = { ...(c.cloudSaves || {}), last: { at: r.at, copied: r.copied, reason } }; saveConfig(c); }
    if (win && !win.isDestroyed()) win.webContents.send('saves:done', r);
    return r;
  }).catch(() => null);
}
ipcMain.handle('saves:info', () => { const cfg = loadConfig(); return { sources: saves.sources(cfg), dest: (cfg.cloudSaves && cfg.cloudSaves.dest) || saves.defaultDest(), last: (cfg.cloudSaves || {}).last || null }; });
ipcMain.handle('saves:run', async () => { const cfg = loadConfig(); const r = await saves.backup(cfg); if (r && r.ok) { const c = loadConfig(); c.cloudSaves = { ...(c.cloudSaves || {}), last: { at: r.at, copied: r.copied, reason: 'manuel' } }; saveConfig(c); } return r; });
ipcMain.handle('saves:open', () => { const d = (loadConfig().cloudSaves || {}).dest || saves.defaultDest(); if (!d) return 'Aucun dossier'; fs.mkdirSync(d, { recursive: true }); return shell.openPath(d); });

function onGameEnded(gamePath, code, started) {
  currentGame = null;
  discordClear();
  setTimeout(() => backupSaves('après une partie'), 3000);
  stopRaWatch();
  globalShortcut.unregister(QUIT_SHORTCUT);
  try { globalShortcut.unregister(MENU_SHORTCUT); } catch { /* pas enregistré */ }
  ingame.hide();
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  if (P.IS_MAC) app.focus({ steal: true });
  win.focus();
  win.webContents.send('game:exit', { path: gamePath, code, seconds: Math.round((Date.now() - started) / 1000) });
}

// ---------- IPC ----------
ipcMain.handle('config:get', () => loadConfig());
ipcMain.handle('config:set', (_e, cfg) => { saveConfig(cfg); return cfg; });
ipcMain.handle('systems', () => [...SYSTEMS, ...customSystems(loadConfig())]);

// ---------- Consoles personnalisées ----------
// cfg.customSystems = [{ id, name, short, color, dir, ext: ['iso', …], command }]
function customSystems(cfg) {
  return (cfg.customSystems || []).filter((c) => c && c.id && c.dir).map((c) => ({
    id: c.id, name: c.name || 'Ma console', short: c.short || (c.name || 'MC').slice(0, 4), color: c.color || '#64748b',
    folders: [], ext: (c.ext || []).map((e) => String(e).toLowerCase().replace(/^\./, '')).filter(Boolean), command: c.command || '{open}', dir: c.dir, custom: true,
  }));
}
async function scanCustomSystem(cs) {
  const { cleanName } = require('./scanner');
  const games = [];
  const walk = async (dir, depth) => {
    let entries = [];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 3 && !/^(media|images|videos|saves?)$/i.test(e.name)) await walk(full, depth + 1); continue; }
      const ext = path.extname(e.name).slice(1).toLowerCase();
      if (cs.ext.length ? !cs.ext.includes(ext) : !ext) continue;
      games.push({ path: full, system: cs.id, name: cleanName(path.parse(e.name).name), cover: null, background: null, desc: '', developer: '', publisher: '', genre: '', players: '', year: '', rating: null });
      if (games.length > 5000) return;
    }
  };
  await walk(cs.dir, 0);
  games.sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }));
  return { id: cs.id, name: cs.name, short: cs.short, color: cs.color, folder: cs.dir, custom: true, games };
}

ipcMain.handle('library:cached', () => {
  try { return JSON.parse(fs.readFileSync(libraryCachePath(), 'utf8')); } catch { return null; }
});
ipcMain.handle('library:scan', async (_e, opts = {}) => {
  const cfg = loadConfig();
  const lib = await buildLibrary(cfg, opts);
  if (cfg.iidb.enabled !== false) applyIidb(lib, readIidb(), { priority: cfg.iidb.priority !== false });
  try { fs.writeFileSync(libraryCachePath(), JSON.stringify(lib)); } catch { /* cache facultatif */ }
  return lib;
});

// ---------- iiDB : images des jeux, consoles et dossiers ----------
const iidbPath = () => path.join(app.getPath('userData'), 'iidb-art.json');
function readIidb() {
  try { return JSON.parse(fs.readFileSync(iidbPath(), 'utf8')) || {}; } catch { return {}; }
}
let iidbAbort = null;
ipcMain.handle('iidb:fetch', (_e, opts = {}) => runIidbFetch(opts));
async function runIidbFetch(opts = {}) {
  if (iidbAbort) return { ok: false, error: 'Un téléchargement est déjà en cours.' };
  const cfg = loadConfig();
  const lib = await buildLibrary(cfg, { romm: false });
  let systems = lib.systems;
  if (opts.systemId) systems = systems.filter((s) => s.id === opts.systemId);
  const cache = readIidb();
  // « Réessayer » : on oublie les recherches restées sans résultat.
  if (opts.retry) for (const k of ['games', 'platforms', 'collections']) for (const [id, v] of Object.entries(cache[k] || {})) if (v === null) delete cache[k][id];
  iidbAbort = new AbortController();
  const save = () => { try { fs.writeFileSync(iidbPath(), JSON.stringify(cache)); } catch { /* cache facultatif */ } };
  let lastSave = Date.now();
  try {
    const stats = await fetchIidb({
      systems, collections: opts.systemId ? [] : Object.keys(cfg.collections || {}), cache, refreshOnly: !!opts.refreshOnly,
      signal: iidbAbort.signal, fetchImpl: (u, o) => net.fetch(u, o),
      onProgress: (p) => {
        if (win) win.webContents.send('iidb:progress', p);
        if (Date.now() - lastSave > 5000) { save(); lastSave = Date.now(); }
      },
    });
    return { ok: true, ...stats };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    save();
    iidbAbort = null;
  }
}
ipcMain.handle('iidb:cancel', () => { if (iidbAbort) iidbAbort.abort(); });

// Ancien cache iiDB (jaquettes choisies sans tenir compte de la console) : revérification automatique en arrière-plan
// au démarrage, une requête par jeu déjà trouvé, puis l'affichage est rafraîchi.
app.whenReady().then(() => setTimeout(async () => {
  const cache = readIidb();
  const cfg = loadConfig();
  const pending = cache.v !== 2 || Object.values(cache.games || {}).some((v) => v && v.stale);
  if (!cache.games || !pending || cfg.iidb.enabled === false || iidbAbort) return;
  try {
    const res = await runIidbFetch({ refreshOnly: true });
    if (res && res.ok && win && !win.isDestroyed()) win.webContents.send('library:changed');
  } catch { /* hors ligne : on réessaiera au prochain démarrage */ }
}, 20000));

// Variantes iiDB pour l'éditeur d'images (clic droit → Changer les images).
// target : { type: 'game' | 'platform' | 'collection', key, name, systemId }
ipcMain.handle('art:options', async (_e, target = {}) => {
  try {
    const cache = readIidb();
    const sysId = target.type === 'platform' ? target.key : target.systemId;
    const store = /^pc-(\w+)$/.exec(sysId || '');
    const base = SYSTEMS.find((x) => x.id === sysId) || (store && STORES[store[1]] ? { id: sysId, name: STORES[store[1]].name, short: STORES[store[1]].short, pc: true } : null);
    const plat = (cache.platforms || {})[sysId];
    const sys = base ? { ...base, iidbName: plat && plat.name } : null;
    let id = null;
    if (target.type === 'game') id = ((cache.games || {})[target.key] || {}).id;
    if (target.type === 'platform') id = plat && plat.id;
    if (target.type === 'collection' && !target.query) id = ((cache.collections || {})[target.name] || {}).id;
    // Recherche saisie par l'utilisateur : elle remplace le nom pour trouver la fiche iiDB.
    if (target.query) id = target.iidbId || null;
    const opts = await iidbOptions({ type: target.type, name: target.query || target.name, query: target.query, sys, id }, { fetchImpl: (u, o) => net.fetch(u, o) });
    return { ok: true, ...opts };
  } catch (err) { return { ok: false, error: err.message, cover: [], icon: [], logo: [], hero: [] }; }
});
ipcMain.handle('iidb:searchGames', async (_e, name) => { try { return await require('./iidb').searchGames(String(name || ''), { fetchImpl: (u, o) => net.fetch(u, o) }); } catch { return null; } });
ipcMain.handle('iidb:collections', async () => { try { return await listCollections({ fetchImpl: (u, o) => net.fetch(u, o) }); } catch { return []; } });
ipcMain.handle('iidb:gameIcons', async (_e, name) => { try { return await gameIcons(String(name || ''), { fetchImpl: (u, o) => net.fetch(u, o) }); } catch { return []; } });
ipcMain.handle('dialog:image', async (_e, title) => {
  const r = await dialog.showOpenDialog(win, { title, properties: ['openFile'], filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }] });
  return r.canceled ? null : r.filePaths[0];
});

async function buildLibrary(cfg, opts = {}) {
  const lib = await scanLibrary(cfg);
  lib.romsRoot = cfg.romsRoot;
  const rl = await rommLibrary(cfg, { refresh: opts.romm !== false });
  if (rl) {
    romm.mergeLibraries(lib, rl);
    lib.romm = { error: rl.error || null, skipped: rl.skipped || [], count: rl.systems.reduce((n, s) => n + s.games.length, 0) };
    if (lib.error && rl.systems.length) delete lib.error;
  }
  const pc = await scanPc(cfg);
  pcLaunchers = pc.launchers;
  // Temps de jeu des jeux PC sans compteur (Epic, itch, GOG…) : suivi des programmes lancés depuis leur dossier.
  require('./pctime').start(() => pcLaunchers, (d) => { if (win && !win.isDestroyed()) win.webContents.send('pctime:tick', d); });
  lib.systems.push(...pc.systems);
  await ensureAppIcons(cfg);
  // Consoles ajoutées par l'utilisateur (plateformes non prévues) : un dossier, des extensions, un émulateur.
  for (const cs of customSystems(cfg)) {
    const sysObj = await scanCustomSystem(cs);
    if (sysObj.games.length) lib.systems.push(sysObj);
  }
  const apps = appsSystem(cfg);
  if (apps) lib.systems.push(apps);
  if ((pc.systems.length || apps) && lib.error && !cfg.romsRoot) delete lib.error;
  lib.platformArt = scanPlatformArt(cfg.platformDir);
  // Noms choisis par l'utilisateur (menu rapide → Renommer), aussi utilisés pour chercher les images.
  const renames = cfg.renames || {};
  for (const s of lib.systems) for (const g of s.games) if (renames[g.path]) g.name = renames[g.path];
  return lib;
}

ipcMain.handle('dialog:folder', async (_e, title, defaultPath) => {
  const r = await dialog.showOpenDialog(win, { title, defaultPath: defaultPath || undefined, properties: ['openDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

const AUDIO_EXT = new Set(['.mp3', '.ogg', '.opus', '.wav', '.m4a', '.flac', '.webm']);
ipcMain.handle('dialog:audio', async (_e, title) => {
  const r = await dialog.showOpenDialog(win, { title, properties: ['openFile'], filters: [{ name: 'Sons', extensions: [...AUDIO_EXT].map((e) => e.slice(1)) }] });
  return r.canceled ? null : r.filePaths[0];
});
// Musiques de fond : fichiers audio du dossier choisi (sous-dossiers compris, 3 niveaux).
// Octets d'un petit son d'interface (décodé ensuite par Web Audio) : fichiers audio de moins de 8 Mo seulement.
ipcMain.handle('sound:read', async (_e, file) => {
  const p = String(file || '');
  if (!AUDIO_EXT.has(path.extname(p).toLowerCase())) return null;
  try {
    const st = await fs.promises.stat(p);
    if (!st.isFile() || st.size > 8 * 1024 * 1024) return null;
    return await fs.promises.readFile(p);
  } catch { return null; }
});
ipcMain.handle('music:list', async (_e, dir) => {
  const out = [];
  const walk = async (d, depth) => {
    let entries = [];
    try { entries = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory() && depth < 3) await walk(full, depth + 1);
      else if (e.isFile() && AUDIO_EXT.has(path.extname(e.name).toLowerCase())) out.push(full);
      if (out.length >= 2000) return;
    }
  };
  if (dir && fs.existsSync(dir)) await walk(dir, 0);
  return out;
});

ipcMain.handle('dialog:file', async (_e, title, defaultPath) => {
  const r = await dialog.showOpenDialog(win, {
    title,
    defaultPath: defaultPath || undefined,
    properties: ['openFile'],
    filters: P.IS_MAC
      ? [{ name: 'Applications', extensions: ['app'] }, { name: 'Tous les fichiers', extensions: ['*'] }]
      : [{ name: 'Programmes', extensions: ['exe', 'bat', 'cmd'] }, { name: 'Tous les fichiers', extensions: ['*'] }],
  });
  return r.canceled ? null : r.filePaths[0];
});

let thumbsAbort = null;
ipcMain.handle('thumbs:fetch', async (_e, systemId) => {
  if (thumbsAbort) return { ok: false, error: 'Un téléchargement est déjà en cours.' };
  const cfg = loadConfig();
  const lib = await scanLibrary(cfg);
  const systems = lib.systems.filter((s) => !systemId || s.id === systemId);
  if (!systems.length) return { ok: false, noRoms: true, error: 'Aucune ROM à traiter : libretro-thumbnails ne sert qu’aux consoles rétro (dossier des ROMs). Pour les jeux PC, utilise plutôt les images iiDB.' };
  thumbsAbort = new AbortController();
  try {
    const stats = await fetchMissingThumbnails({
      romsRoot: cfg.romsRoot,
      cacheDir: path.join(app.getPath('userData'), 'thumbnail-index'),
      systems,
      signal: thumbsAbort.signal,
      onProgress: (p) => { if (win) win.webContents.send('thumbs:progress', p); },
    });
    return { ok: true, ...stats };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    thumbsAbort = null;
  }
});
ipcMain.handle('thumbs:cancel', () => { if (thumbsAbort) thumbsAbort.abort(); });

// ---------- Succès (Steam, lus en local) ----------
ipcMain.handle('achievements:summary', async () => {
  const dir = await getSteamDir();
  if (!dir) return { games: [], recent: [], error: 'Steam introuvable sur ce PC.' };
  if (![...pcLaunchers.values()].some((l) => l.store === 'steam')) pcLaunchers = (await scanPc(loadConfig())).launchers;
  const games = [...pcLaunchers.values()].filter((l) => l.store === 'steam' && l.appid).map((l) => ({ path: l.id, appid: l.appid }));
  return achievements.steamSummary(dir, games, await steamAcc(dir));
});
// Historique d'un jeu pour la fiche : premier succès débloqué (indice de la première partie) et date d'installation Steam.
// Steam ne garde pas la date de première partie : le premier succès en donne une estimation (au plus tard ce jour-là).
// Durée de vie (HowLongToBeat), mise en cache 30 jours.
ipcMain.handle('hltb:get', (_e, name) => require('./hltb').lookup(String(name || ''), (u, o) => net.fetch(u, o), app.getPath('userData')));
ipcMain.handle('game:history', async (_e, gamePath) => {
  const out = { firstAchievement: 0, installed: 0 };
  const m = /^steam:(\d+)$/.exec(String(gamePath || ''));
  if (!m) return out;
  const dir = await getSteamDir();
  if (!dir) return out;
  const appid = Number(m[1]);
  try {
    const r = await achievements.steamGame(dir, appid, await steamAcc(dir));
    const times = ((r && r.list) || []).filter((a) => a.unlocked && a.time > 0).map((a) => a.time);
    if (times.length) out.firstAchievement = Math.min(...times);
  } catch { /* pas de succès */ }
  try {
    const { parseVdf } = require('./pcstores');
    const libs = new Set([dir]);
    const vdf = parseVdf(fs.readFileSync(path.join(dir, 'steamapps', 'libraryfolders.vdf'), 'utf8'));
    for (const v of Object.values(vdf.libraryfolders || vdf.LibraryFolders || {})) if (v && typeof v === 'object' && v.path) libs.add(path.normalize(v.path));
    for (const lib of libs) {
      const mf = path.join(lib, 'steamapps', `appmanifest_${appid}.acf`);
      if (!fs.existsSync(mf)) continue;
      const st = (parseVdf(fs.readFileSync(mf, 'utf8')).AppState) || {};
      const folder = st.installdir ? path.join(lib, 'steamapps', 'common', st.installdir) : '';
      const t = folder && fs.existsSync(folder) ? fs.statSync(folder).birthtimeMs : fs.statSync(mf).birthtimeMs;
      if (t > 0) out.installed = Math.round(t);
      break;
    }
  } catch { /* bibliothèque illisible */ }
  return out;
});
ipcMain.handle('achievements:game', async (_e, gamePath) => {
  const m = /^steam:(\d+)$/.exec(String(gamePath || ''));
  const dir = m && await getSteamDir();
  return dir ? achievements.steamGame(dir, Number(m[1]), await steamAcc(dir)) : null;
});

// ---------- Bannière « Succès débloqué » pendant le jeu ----------
const achnotifyMod = require('./achnotify');
// Style de la bannière : choisi dans les Réglages, ou « auto » = celui de la console choisie pour l'accueil.
const ACH_AUTO = { ps5: 'ps5', ps4: 'ps4', vita: 'ps4', psp: 'ps4', xbox: 'xbox' };
function achStyle(cfg = loadConfig()) {
  const st = cfg.achStyle || 'auto';
  if (st !== 'auto') return achnotifyMod.STYLES[st] ? st : 'lumen';
  return ACH_AUTO[(cfg.home || {}).layout] || 'lumen';
}
// Bannière + son du style (joué par la fenêtre de Lumen quand la bannière apparaît).
function achNotify(item) {
  const cfg = loadConfig();
  const style = item.style || achStyle(cfg);
  const sound = item.kind !== 'capture' && cfg.achSound !== false && !cfg.muted;
  achnotifyMod.notify({ ...item, style, onShow: sound ? () => { if (win && !win.isDestroyed()) win.webContents.send('ach:sound', style); } : null });
}
// Succès débloqué : capture d'écran du jeu à ce moment-là (avant que la bannière n'apparaisse), puis bannière avec la capture.
// Plusieurs succès d'un coup : une seule capture, réutilisée.
let lastAchShot = { at: 0, thumb: null };
async function achievementUnlocked(item, gamePath = '') {
  const cfg = loadConfig();
  let shot = null;
  if (cfg.achCapture !== false) {
    if (Date.now() - lastAchShot.at < 4000) shot = lastAchShot.thumb;
    else {
      try {
        const r = await capture.take(item.game || 'Jeu');
        shot = r.thumb;
        lastAchShot = { at: Date.now(), thumb: shot };
        if (win && !win.isDestroyed()) win.webContents.send('capture:taken', { path: gamePath, file: r.file });
      } catch { /* capture refusée (Mac : autorisation d'enregistrement de l'écran) */ }
    }
  }
  achNotify({ ...item, shot });
}
const achNotifyOn = () => loadConfig().achNotify !== false;
const webIcon = (u) => (u && u.startsWith('web-cover:') ? u.slice(10) : null);
const achSeen = new Set(); // succès déjà annoncés
// Steam : Steam réécrit UserGameStats_<compte>_<appid>.bin à chaque déblocage ; on surveille le dossier.
async function startSteamAchWatch() {
  const dir = await getSteamDir();
  if (!dir) return;
  const statsDir = path.join(dir, 'appcache', 'stats');
  const since = Date.now() - 5000;
  const timers = new Map();
  try {
    fs.watch(statsDir, (_ev, file) => {
      const m = /^UserGameStats_\d+_(\d+)\.bin$/.exec(String(file || ''));
      if (!m || !achNotifyOn()) return;
      const appid = Number(m[1]);
      clearTimeout(timers.get(appid));
      timers.set(appid, setTimeout(async () => {
        const r = await achievements.steamGame(dir, appid, await steamAcc(dir)).catch(() => null);
        if (!r) return;
        const fresh = r.list.filter((a) => a.unlocked && a.time >= since && !achSeen.has('s' + appid + a.id));
        if (!fresh.length) return;
        const l = pcLaunchers.get('steam:' + appid);
        for (const a of fresh.sort((x, y) => x.time - y.time)) {
          achSeen.add('s' + appid + a.id);
          await achievementUnlocked({ game: (l && l.name) || 'Steam', name: a.name, desc: a.desc, icon: webIcon(a.icon), source: 'Steam', accent: loadConfig().accent }, 'steam:' + appid);
        }
        if (win && !win.isDestroyed()) win.webContents.send('achievements:changed');
      }, 1500));
    });
  } catch { /* dossier absent : pas de succès Steam sur ce PC */ }
}
app.whenReady().then(() => setTimeout(() => startSteamAchWatch().catch(() => {}), 15000));
// RetroAchievements : pendant une partie rétro, on regarde toutes les 45 s les succès récents.
let raWatch = null;
function startRaWatch(gameName) {
  stopRaWatch();
  if (!readRaKey() || !(loadConfig().retroachievements || {}).username) return;
  const since = Date.now() - 5000;
  raWatch = setInterval(async () => {
    if (!achNotifyOn()) return;
    try {
      const list = await raCall('API_GetUserRecentAchievements', { m: 15 });
      for (const a of (Array.isArray(list) ? list : []).reverse()) {
        const key = 'r' + a.AchievementID;
        if (achSeen.has(key) || raDate(a.Date) < since) continue;
        achSeen.add(key);
        await achievementUnlocked({ game: a.GameTitle || gameName, name: a.Title, desc: a.Description, icon: a.BadgeURL ? RA_MEDIA + a.BadgeURL : null, source: 'RetroAchievements', accent: loadConfig().accent }, currentGame ? currentGame.path : '');
        if (win && !win.isDestroyed()) win.webContents.send('achievements:changed');
      }
    } catch { /* hors ligne */ }
  }, 45000);
}
function stopRaWatch() { if (raWatch) clearInterval(raWatch); raWatch = null; }
// Aperçu depuis les Réglages.
ipcMain.handle('achnotify:styles', () => achnotifyMod.styleList());
ipcMain.handle('achnotify:test', async () => {
  // Exemple : la capture est montrée dans la bannière mais pas enregistrée.
  let shot = null;
  if (loadConfig().achCapture !== false) { try { shot = await capture.thumb(); } catch { /* capture refusée */ } }
  achNotify({ game: 'Lumen', name: 'Premier pas', desc: 'Voici à quoi ressemble la bannière pendant un jeu.', icon: null, source: 'Test', accent: loadConfig().accent, shot });
  return true;
});

// ---------- Captures d'écran en jeu ----------
// Le rendu « arme » la capture au lancement d'un jeu (nom du jeu) ; Ctrl+Maj+S capture tant qu'elle est armée.
const capture = require('./capture');
const CAPTURE_SHORTCUT = `${MOD}+Shift+S`;
let captureGame = null;
let captureBusy = false;
async function doCapture() {
  if (!captureGame || captureBusy) return { ok: false };
  captureBusy = true;
  try {
    const r = await capture.take(captureGame.name);
    achNotify({ kind: 'capture', kicker: '📸 Capture enregistrée', name: captureGame.name, desc: 'Images › Lumen › ' + path.basename(path.dirname(r.file)), icon: r.thumb, accent: loadConfig().accent, game: '' });
    if (win && !win.isDestroyed()) win.webContents.send('capture:taken', { path: captureGame.path, file: r.file });
    return { ok: true, file: r.file };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally { setTimeout(() => { captureBusy = false; }, 800); }
}
ipcMain.handle('capture:arm', (_e, game) => {
  captureGame = game && game.name ? { name: String(game.name), path: String(game.path || '') } : null;
  try { globalShortcut.unregister(CAPTURE_SHORTCUT); } catch { /* pas enregistré */ }
  if (captureGame && loadConfig().captureKey !== false) { try { globalShortcut.register(CAPTURE_SHORTCUT, () => { doCapture(); }); } catch { /* raccourci pris */ } }
  return true;
});
ipcMain.handle('capture:take', () => doCapture());
// ---------- Applis connectées (Lueur, ou toute appli avec lumen-widget.json) ----------
const companions = require('./companions');
ipcMain.handle('companions:list', (_e, force) => companions.list(!!force));
ipcMain.handle('companions:run', (_e, id, action) => companions.run(String(id || ''), String(action || '')));
// Widgets perso : ouvrir un dossier existant, ou un site web (http/https seulement) dans le navigateur.
ipcMain.handle('shell:folder', async (_e, p) => { const d = String(p || ''); if (!d || !fs.existsSync(d) || !fs.statSync(d).isDirectory()) return 'Dossier introuvable'; return shell.openPath(d); });
ipcMain.handle('shell:url', async (_e, u) => { const s = String(u || ''); if (!/^https?:\/\//i.test(s)) return false; await shell.openExternal(s); return true; });
ipcMain.handle('capture:list', (_e, name) => capture.list(String(name || '')));
ipcMain.handle('capture:all', (_e, limit) => capture.listAll(Math.min(200, Number(limit) || 40)));
ipcMain.handle('capture:open', (_e, name) => { const d = name ? capture.gameDir(String(name)) : capture.root(); fs.mkdirSync(d, { recursive: true }); return shell.openPath(d); });

// ---------- RetroAchievements (pseudo + clé Web API de l'utilisateur) ----------
const raKeyPath = () => path.join(app.getPath('userData'), 'retroachievements-key.bin');
function readRaKey() {
  try {
    const buf = fs.readFileSync(raKeyPath());
    return (safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf8')).trim();
  } catch { return ''; }
}
const RA_MEDIA = 'https://media.retroachievements.org';
async function raCall(name, params) {
  const cfg = loadConfig();
  const key = readRaKey();
  const user = (cfg.retroachievements || {}).username;
  if (!key || !user) throw new Error('Indique ton pseudo et ta clé RetroAchievements dans les Réglages.');
  const qs = new URLSearchParams({ ...params, u: params.u || user, y: key });
  const res = await net.fetch(`https://retroachievements.org/API/${name}.php?${qs}`, { signal: AbortSignal.timeout(15000) });
  if (res.status === 401 || res.status === 403) throw new Error('Clé RetroAchievements refusée.');
  if (!res.ok) throw new Error(`RetroAchievements : erreur ${res.status}`);
  return res.json();
}
const raDate = (s) => (s ? Date.parse(String(s).replace(' ', 'T') + (/[zZ+]/.test(s) ? '' : 'Z')) || 0 : 0);
ipcMain.handle('ra:status', () => ({ hasKey: !!readRaKey(), username: (loadConfig().retroachievements || {}).username || '' }));
ipcMain.handle('ra:setKey', (_e, value) => {
  const text = String(value || '').trim();
  if (!text) { fs.rmSync(raKeyPath(), { force: true }); return true; }
  const buf = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(text) : Buffer.from(text, 'utf8');
  fs.writeFileSync(raKeyPath(), buf);
  return true;
});
ipcMain.handle('ra:summary', async () => {
  try {
    const prog = await raCall('API_GetUserCompletionProgress', { c: 500 });
    const recent = await raCall('API_GetUserRecentAchievements', { m: 60 * 24 * 90 }).catch(() => []);
    return {
      games: ((prog && prog.Results) || []).map((r) => ({
        raId: r.GameID, title: r.Title, console: r.ConsoleName, icon: r.ImageIcon ? `web-cover:${RA_MEDIA}${r.ImageIcon}` : null,
        total: Number(r.MaxPossible) || 0, unlocked: Math.max(Number(r.NumAwarded) || 0, Number(r.NumAwardedHardcore) || 0), last: raDate(r.MostRecentAwardedDate),
      })).filter((r) => r.total),
      recent: (Array.isArray(recent) ? recent : []).map((a) => ({
        raId: a.GameID, gameName: a.GameTitle, name: a.Title, desc: a.Description, time: raDate(a.Date),
        icon: a.BadgeURL ? `web-cover:${RA_MEDIA}${a.BadgeURL}` : null,
      })),
    };
  } catch (err) { return { games: [], recent: [], error: err.message }; }
});
ipcMain.handle('ra:game', async (_e, gameId) => {
  try {
    const d = await raCall('API_GetGameInfoAndUserProgress', { g: Number(gameId) });
    const list = Object.values(d.Achievements || {}).map((a) => {
      const time = raDate(a.DateEarnedHardcore || a.DateEarned);
      return {
        id: a.ID, name: a.Title, desc: a.Description + (a.Points ? ` · ${a.Points} pts` : ''), hidden: false,
        icon: `web-cover:${RA_MEDIA}/Badge/${a.BadgeName}.png`, iconGray: `web-cover:${RA_MEDIA}/Badge/${a.BadgeName}_lock.png`,
        unlocked: !!(a.DateEarned || a.DateEarnedHardcore), time,
      };
    });
    const done = list.filter((a) => a.unlocked);
    return { title: d.Title, total: list.length, unlocked: done.length, list };
  } catch (err) { return { error: err.message }; }
});

// ---------- Applications (hors jeux) ----------
const appIconDir = () => path.join(app.getPath('userData'), 'app-icons');
const { extractIcon } = require('./appicon');
// Icône en grand format (-hd.png) ; l'ancienne petite icône sert de repli.
function appIconFile(id) {
  for (const name of [`${id}-hd.png`, `${id}.png`]) { const p = path.join(appIconDir(), name); if (fs.existsSync(p)) return p; }
  return null;
}
async function makeAppIcon(id, target) {
  fs.mkdirSync(appIconDir(), { recursive: true });
  if (await extractIcon(target, path.join(appIconDir(), `${id}-hd.png`))) return true;
  // Repli : icône Windows standard (32 px), depuis la cible du raccourci si possible.
  let src = target;
  if (/\.lnk$/i.test(target)) { try { src = shell.readShortcutLink(target).target || target; } catch { /* raccourci illisible */ } }
  try { fs.writeFileSync(path.join(appIconDir(), `${id}.png`), (await app.getFileIcon(src, { size: 'large' })).toPNG()); return true; } catch { return false; }
}
// Applications ajoutées avant les icônes grand format : on les régénère une fois.
async function ensureAppIcons(cfg) {
  for (const a of cfg.apps || []) {
    if (!a || !a.id || !a.target || a.image) continue;
    if (!fs.existsSync(path.join(appIconDir(), `${a.id}-hd.png`)) && fs.existsSync(a.target)) await makeAppIcon(a.id, a.target);
  }
}
function appsSystem(cfg) {
  const list = (cfg.apps || []).filter((a) => a && a.id && a.target);
  if (!list.length) return null;
  return {
    id: 'apps', name: 'Applications', short: 'Apps', color: '#0e7490', folder: null, pc: true, apps: true,
    games: list.map((a) => ({
      path: `app:${a.id}`, system: 'apps', name: a.name, source: 'app',
      cover: a.image || appIconFile(a.id),
      appIcon: !a.image, target: a.target,
      desc: '', developer: '', publisher: '', genre: '', players: '', year: '', rating: null,
    })).sort((x, y) => x.name.localeCompare(y.name, 'fr', { sensitivity: 'base' })),
  };
}
ipcMain.handle('apps:add', async () => {
  const startMenu = P.IS_MAC ? '/Applications' : path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const r = await dialog.showOpenDialog(win, {
    title: P.IS_MAC ? 'Choisir une application' : 'Choisir une application (programme ou raccourci du menu Démarrer)',
    defaultPath: startMenu,
    properties: ['openFile'],
    filters: P.IS_MAC
      ? [{ name: 'Applications', extensions: ['app'] }, { name: 'Tous les fichiers', extensions: ['*'] }]
      : [{ name: 'Applications', extensions: ['exe', 'lnk', 'url', 'bat', 'cmd'] }, { name: 'Tous les fichiers', extensions: ['*'] }],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  const target = r.filePaths[0].replace(/\/$/, '');
  const cfg = loadConfig();
  const id = require('crypto').randomBytes(6).toString('hex');
  await makeAppIcon(id, target);
  const entry = { id, name: (P.IS_MAC && P.plistValue(target, 'CFBundleDisplayName')) || path.parse(target).name, target, image: '' };
  cfg.apps = [...(cfg.apps || []), entry];
  saveConfig(cfg);
  return entry;
});
ipcMain.handle('apps:remove', (_e, id) => {
  const cfg = loadConfig();
  cfg.apps = (cfg.apps || []).filter((a) => a.id !== id);
  saveConfig(cfg);
  for (const n of [`${id}.png`, `${id}-hd.png`]) fs.rmSync(path.join(appIconDir(), n), { force: true });
  return true;
});
ipcMain.handle('apps:update', async (_e, id, changes = {}) => {
  const cfg = loadConfig();
  const a = (cfg.apps || []).find((x) => x.id === id);
  if (!a) return null;
  if (typeof changes.name === 'string' && changes.name.trim()) a.name = changes.name.trim().slice(0, 80);
  if (changes.pickImage) {
    const r = await dialog.showOpenDialog(win, {
      title: `Image pour ${a.name}`, properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    a.image = r.filePaths[0];
  }
  if (changes.resetImage) a.image = '';
  saveConfig(cfg);
  return a;
});

let sgdbAbort = null;
ipcMain.handle('sgdb:status', () => ({ hasKey: !!readSgdbKey(), encrypted: safeStorage.isEncryptionAvailable() }));
ipcMain.handle('sgdb:setKey', (_e, value) => {
  const text = String(value || '').trim();
  if (!text) { fs.rmSync(sgdbKeyPath(), { force: true }); return true; }
  const buf = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(text) : Buffer.from(text, 'utf8');
  fs.mkdirSync(path.dirname(sgdbKeyPath()), { recursive: true });
  fs.writeFileSync(sgdbKeyPath(), buf);
  return true;
});
ipcMain.handle('sgdb:fetch', async () => {
  if (sgdbAbort) return { ok: false, error: 'Un téléchargement est déjà en cours.' };
  const key = readSgdbKey();
  if (!key) return { ok: false, error: 'Ajoute d’abord ta clé SteamGridDB.' };
  const cfg = loadConfig();
  setSteamAccountMode((cfg.pcStores || {}).steamAccount);
  const { systems } = await scanPcStores(cfg.pcStores, {});
  if (!systems.length) return { ok: false, error: 'Aucun jeu PC à traiter.' };
  const art = readSgdbArt();
  sgdbAbort = new AbortController();
  const save = () => { try { fs.writeFileSync(sgdbArtPath(), JSON.stringify(art)); } catch { /* cache facultatif */ } };
  let lastSave = Date.now();
  try {
    const stats = await fetchSteamGridDB({
      key, systems, art, signal: sgdbAbort.signal, fetchImpl: (u, o) => net.fetch(u, o),
      onProgress: (p) => {
        if (win) win.webContents.send('sgdb:progress', p);
        if (Date.now() - lastSave > 5000) { save(); lastSave = Date.now(); }
      },
    });
    return { ok: true, ...stats };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    save();
    sgdbAbort = null;
  }
});
ipcMain.handle('sgdb:cancel', () => { if (sgdbAbort) sgdbAbort.abort(); });

ipcMain.handle('app:quit', () => app.quit());
ipcMain.on('app:version', (e) => { e.returnValue = app.getVersion(); });
// Manettes PlayStation lues en HID par Lumen (voir nativepad.js), transmises au rendu.
const nativepad = require('./nativepad');
app.whenReady().then(() => nativepad.start((ev) => { if (win && !win.isDestroyed()) win.webContents.send('pad:native', ev); }));
app.on('will-quit', () => nativepad.stop());

// Journal de diagnostic des manettes (limité à ~200 Ko, remis à zéro au-delà).
// ---------- Mises à jour automatiques (releases GitHub de Flaimeur/Lumen) ----------
// Lumen vérifie au démarrage, toutes les heures et quand on revient sur sa fenêtre ; il télécharge en arrière-plan,
// propose de redémarrer, et montre les nouveautés au lancement suivant.
let updater = null;
const updateState = { status: 'idle', version: null, progress: 0, error: null };
function sendUpdate() { if (win && !win.isDestroyed()) win.webContents.send('update:state', updateState); }
function setupUpdater() {
  if (!app.isPackaged || updater) return;
  try { updater = require('electron-updater').autoUpdater; } catch { return; }
  // Mac : l'appli n'est pas signée par Apple, macOS refuse l'installation automatique.
  // On signale la nouvelle version et le bouton ouvre la page de téléchargement.
  updater.autoDownload = !P.IS_MAC;
  updater.autoInstallOnAppQuit = !P.IS_MAC;
  updater.on('checking-for-update', () => { Object.assign(updateState, { status: 'checking', error: null }); sendUpdate(); });
  updater.on('update-available', (i) => {
    if (P.IS_MAC) Object.assign(updateState, { status: 'ready', manual: true, version: i.version, progress: 100, notes: notesText(i.releaseNotes) });
    else Object.assign(updateState, { status: 'downloading', version: i.version, progress: 0 });
    sendUpdate();
  });
  updater.on('update-not-available', () => { Object.assign(updateState, { status: 'uptodate' }); sendUpdate(); });
  updater.on('download-progress', (p) => { updateState.progress = Math.round(p.percent || 0); sendUpdate(); });
  updater.on('update-downloaded', (i) => {
    Object.assign(updateState, { status: 'ready', version: i.version, progress: 100, notes: notesText(i.releaseNotes) });
    // Notes gardées pour la fenêtre « Nouveautés » du prochain lancement.
    try { fs.writeFileSync(path.join(app.getPath('userData'), 'update-notes.json'), JSON.stringify({ version: i.version, notes: updateState.notes })); } catch { /* facultatif */ }
    sendUpdate();
  });
  let lastCheck = 0, retry = null;
  // Erreur réseau / GitHub indisponible (5xx, délai dépassé, hors ligne) : message court et nouvel essai dans 3 min.
  updater.on('error', (err) => {
    const { text, temporary } = updateError(err);
    Object.assign(updateState, { status: 'error', error: text });
    sendUpdate();
    if (temporary && !retry) retry = setTimeout(() => { retry = null; check(); }, 3 * 60 * 1000);
  });
  const check = () => {
    if (updateState.status === 'downloading' || updateState.status === 'ready') return;
    lastCheck = Date.now();
    updater.checkForUpdates().catch(() => {});
  };
  setTimeout(check, 10000);
  setInterval(check, 60 * 60 * 1000);
  // Retour sur Lumen (après un jeu, une autre appli…) : nouvelle vérification si la dernière date de plus de 20 min.
  app.on('browser-window-focus', () => { if (Date.now() - lastCheck > 20 * 60 * 1000) check(); });
}
// Message d'erreur de mise à jour lisible (electron-updater renvoie la réponse HTTP complète).
function updateError(err) {
  const raw = String(err && err.message || err || '');
  const code = /^(\d{3})\b/.exec(raw) || /status(?:Code)?[":\s]+(\d{3})/i.exec(raw);
  const status = code ? Number(code[1]) : 0;
  if (status >= 500 || /timed? ?out|ETIMEDOUT|ESOCKETTIMEDOUT/i.test(raw)) return { temporary: true, text: 'GitHub ne répond pas pour le moment. Nouvel essai automatique dans quelques minutes.' };
  if (/ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ENETUNREACH|ERR_INTERNET_DISCONNECTED|ERR_NETWORK|net::/i.test(raw)) return { temporary: true, text: 'Pas de connexion à Internet. Nouvel essai automatique dans quelques minutes.' };
  if (status === 404) return { temporary: false, text: 'Fichier de mise à jour introuvable sur GitHub.' };
  if (status === 403 || status === 429) return { temporary: true, text: 'GitHub limite les requêtes. Nouvel essai automatique plus tard.' };
  return { temporary: false, text: raw.split('\n')[0].replace(/\s*Data:.*$/, '').slice(0, 140) };
}
// Notes de version GitHub (HTML ou liste) → lignes de texte simples.
function notesText(n) {
  const raw = Array.isArray(n) ? n.map((x) => x && x.note).join('\n') : String(n || '');
  return raw
    .replace(/<\/(li|p|h\d)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<h\d[^>]*>/gi, '## ')
    .replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .split('\n').map((l) => l.replace(/^\s*[-*]\s*/, '').replace(/\*\*/g, '').trim()).filter(Boolean).slice(0, 30);
}
ipcMain.handle('update:notes', () => {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'update-notes.json'), 'utf8'));
    return d.version === app.getVersion() ? d : null;
  } catch { return null; }
});
app.whenReady().then(setupUpdater);
// Retour dans Lumen sans partie suivie (jeu PC lancé par son launcher) : le statut Discord s'efface.
app.on('browser-window-focus', () => { if (discordOn && !currentGame) setTimeout(() => { if (!currentGame) discordClear(); }, 1500); });
ipcMain.handle('discord:test', async (_e, id) => {
  const ok = await discordRpc.setActivity(String(id || ''), { details: 'Lumen', state: 'Test du statut Discord', startedAt: Date.now() });
  if (ok) setTimeout(() => discordRpc.setActivity(String(id || ''), null).catch(() => {}), 15000);
  return ok;
});
ipcMain.handle('update:state', () => ({ ...updateState, current: app.getVersion(), packaged: app.isPackaged }));
ipcMain.handle('update:check', async () => {
  if (!app.isPackaged) return { ...updateState, status: 'dev' };
  setupUpdater();
  try { await updater.checkForUpdates(); } catch (err) { Object.assign(updateState, { status: 'error', error: updateError(err).text }); }
  return updateState;
});
// Installation silencieuse (pas d'assistant Windows), puis Lumen se relance tout seul.
ipcMain.handle('update:install', () => {
  if (P.IS_MAC) { shell.openExternal('https://github.com/Flaimeur/Lumen/releases/latest'); return true; }
  if (updater && updateState.status === 'ready') setTimeout(() => updater.quitAndInstall(true, true), 900);
  return true;
});

// Sauvegarde / restauration : la config (favoris, dossiers, profils manette, images et sons choisis,
// accueil, applications…) dans un fichier .json. Les clés et mots de passe chiffrés n'y sont jamais.
ipcMain.handle('config:export', async () => {
  const stamp = new Date().toISOString().slice(0, 10);
  const r = await dialog.showSaveDialog(win, { title: 'Sauvegarder la configuration de Lumen', defaultPath: path.join(app.getPath('documents'), `Lumen-sauvegarde-${stamp}.json`), filters: [{ name: 'Sauvegarde Lumen', extensions: ['json'] }] });
  if (r.canceled || !r.filePath) return { ok: false };
  const bundle = { lumen: 'backup', version: 1, app: app.getVersion(), date: new Date().toISOString(), config: loadConfig() };
  fs.writeFileSync(r.filePath, JSON.stringify(bundle, null, 2));
  return { ok: true, file: r.filePath };
});
ipcMain.handle('config:import', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Restaurer une sauvegarde de Lumen', properties: ['openFile'], filters: [{ name: 'Sauvegarde Lumen', extensions: ['json'] }] });
  if (r.canceled || !r.filePaths[0]) return { ok: false };
  try {
    const bundle = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
    if (!bundle || bundle.lumen !== 'backup' || typeof bundle.config !== 'object') return { ok: false, error: 'Ce fichier n’est pas une sauvegarde de Lumen.' };
    // L'ancienne config est gardée à côté, au cas où.
    try { fs.copyFileSync(configPath(), configPath() + '.avant-restauration'); } catch { /* pas encore de config */ }
    saveConfig({ ...defaultConfig(), ...bundle.config });
    return { ok: true, date: bundle.date };
  } catch (err) { return { ok: false, error: `Sauvegarde illisible : ${err.message}` }; }
});

// Média en cours sur le PC (Spotify, YouTube…) pour le widget « Lecture en cours ».
const mediactl = require('./mediactl');
ipcMain.handle('media:ask', async (_e, cmd) => {
  const m = /^vol (0(\.\d+)?|1(\.0+)?)$/.exec(String(cmd || ''));
  const c = m ? m[0] : ['state', 'toggle', 'next', 'prev'].includes(cmd) ? cmd : 'state';
  return mediactl.ask(c, path.join(app.getPath('userData'), 'media-covers'));
});
app.on('will-quit', () => mediactl.stop());

// Météo du widget d'accueil : Open-Meteo (gratuit, sans clé), gardée 20 minutes.
const weatherCache = new Map();
ipcMain.handle('weather:get', async (_e, city) => {
  const q = String(city || '').trim();
  if (!q) return { error: 'Aucune ville' };
  const hit = weatherCache.get(q.toLowerCase());
  if (hit && Date.now() - hit.at < 20 * 60 * 1000) return hit.data;
  try {
    const geo = await (await net.fetch(`https://geocoding-api.open-meteo.com/v1/search?count=1&language=fr&name=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(10000) })).json();
    const place = geo && geo.results && geo.results[0];
    if (!place) return { error: `Ville introuvable : ${q}` };
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}`
      + '&current=temperature_2m,weather_code,is_day&daily=temperature_2m_max,temperature_2m_min&forecast_days=1&timezone=auto';
    const w = await (await net.fetch(url, { signal: AbortSignal.timeout(10000) })).json();
    const data = {
      city: place.name, temp: Math.round(w.current.temperature_2m), code: w.current.weather_code, day: !!w.current.is_day,
      max: Math.round(w.daily.temperature_2m_max[0]), min: Math.round(w.daily.temperature_2m_min[0]),
    };
    weatherCache.set(q.toLowerCase(), { at: Date.now(), data });
    return data;
  } catch (err) { return { error: 'Météo indisponible' }; }
});

ipcMain.on('pad:log', (_e, msg) => {
  try {
    const file = path.join(app.getPath('userData'), 'pad-diagnostic.log');
    if (fs.existsSync(file) && fs.statSync(file).size > 200 * 1024) fs.writeFileSync(file, '');
    fs.appendFileSync(file, new Date().toISOString() + ' ' + String(msg).slice(0, 500) + '\n');
  } catch { /* journal facultatif */ }
});

// Manette → clavier/souris (profils par jeu) : le rendu lit la manette, le processus d'aide tape.
const padmapper = require('./padmapper');
ipcMain.handle('mapper:start', () => { padmapper.start(); return true; });
ipcMain.on('mapper:send', (_e, events) => padmapper.send(events));
ipcMain.handle('mapper:stop', () => { padmapper.stop(); return true; });
app.on('will-quit', () => padmapper.stop());
// Ouvre uniquement le dossier des visuels de consoles dans l'Explorateur.
ipcMain.handle('app:openPlatformDir', async () => {
  const dir = loadConfig().platformDir;
  fs.mkdirSync(dir, { recursive: true });
  return shell.openPath(dir);
});
ipcMain.handle('app:fullscreen', () => {
  if (!win) return false;
  win.setFullScreen(!win.isFullScreen());
  return win.isFullScreen();
});

ipcMain.handle('game:quit', () => { ingame.hide(); return quitCurrentGame(); });
// Menu en jeu : affiché seulement pendant une partie lancée par Lumen.
// Vérification des consoles qui ont des jeux (ids envoyés par le rendu).
ipcMain.handle('systems:check', (_e, ids) => {
  const cfg = loadConfig();
  const all = [...SYSTEMS, ...customSystems(cfg)];
  const list = (Array.isArray(ids) ? ids : []).map((id) => all.find((s) => s.id === id)).filter(Boolean)
    .map((s) => ({ ...s, command: cfg.commands[s.id] || s.command }));
  try { return require('./biocheck').check(list, cfg.emulators, cfg.romsRoot); } catch (err) { return { error: err.message }; }
});
// Bannière par-dessus le jeu (limite de temps de jeu…).
ipcMain.handle('overlay:notify', (_e, d = {}) => { achNotify({ kind: 'capture', kicker: String(d.kicker || ''), name: String(d.name || ''), desc: String(d.desc || ''), icon: null, accent: d.accent || loadConfig().accent, game: String(d.game || '') }); return true; });
ipcMain.handle('ingame:show', (_e, data) => { if (currentGame) ingame.show(data || {}); return !!currentGame; });
ipcMain.handle('ingame:update', (_e, data) => { ingame.update(data || {}); return true; });
ipcMain.handle('ingame:hide', () => { ingame.hide(); return true; });

// ---------- RomM ----------
ipcMain.handle('romm:status', () => {
  const s = readRommSecret();
  return { hasToken: !!s.token, hasPassword: !!s.password, encrypted: safeStorage.isEncryptionAvailable() };
});

ipcMain.handle('romm:setSecret', (_e, kind, value) => {
  const s = readRommSecret();
  if (kind === 'token') { s.token = value || ''; if (value) delete s.password; }
  if (kind === 'password') { s.password = value || ''; if (value) delete s.token; }
  if (kind === 'clear') { delete s.token; delete s.password; }
  writeRommSecret(s);
  return true;
});

ipcMain.handle('romm:test', async () => {
  const cfg = loadConfig();
  const client = rommClient(cfg);
  if (!client.base) return { ok: false, error: 'Adresse du serveur non définie.' };
  try {
    const hb = await client.heartbeat();
    if (!client.configured) return { ok: false, error: `Serveur trouvé (RomM ${hb.version || '?'}) mais aucun jeton ni mot de passe.` };
    const platforms = await client.platforms();
    const roms = platforms.reduce((n, p) => n + (p.rom_count || 0), 0);
    const unsupported = platforms.filter((p) => p.rom_count && !romm.systemFor(p)).map((p) => p.display_name || p.name);
    return { ok: true, version: hb.version, platforms: platforms.filter((p) => p.rom_count).length, roms, unsupported };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

let rommAbort = null;
ipcMain.handle('romm:download', async (_e, game) => {
  if (rommAbort) return { ok: false, error: 'Un téléchargement RomM est déjà en cours.' };
  const cfg = loadConfig();
  const sys = SYSTEMS.find((s) => s.id === game?.system);
  if (!sys || !game.rommId) return { ok: false, error: 'Jeu RomM inconnu.' };
  rommAbort = new AbortController();
  try {
    const file = await romm.downloadRom(rommClient(cfg), game, sys, cfg.romm.downloadDir, {
      signal: rommAbort.signal,
      onProgress: (p) => { if (win) win.webContents.send('romm:progress', p); },
    });
    return { ok: true, path: file };
  } catch (err) {
    return { ok: false, error: err.message, cancelled: rommAbort.signal.aborted };
  } finally {
    rommAbort = null;
  }
});
ipcMain.handle('romm:cancel', () => { if (rommAbort) rommAbort.abort(); });

ipcMain.handle('romm:deleteLocal', async (_e, game) => {
  const cfg = loadConfig();
  const sys = SYSTEMS.find((s) => s.id === game?.system);
  if (!sys || !game.rommId || !isInside(game.path, cfg.romm.downloadDir)) return { ok: false, error: 'Copie locale introuvable.' };
  const t = romm.localTarget(cfg.romm.downloadDir, sys.id, { fs_name: game.rommFile, fs_name_no_ext: game.rommNoExt, has_multiple_files: game.rommMulti });
  await fs.promises.rm(t.multi ? t.dir : t.file, { recursive: true, force: true });
  return { ok: true };
});

ipcMain.handle('game:launch', async (_e, game) => {
  if (currentGame) return { ok: false, error: 'Un jeu est déjà en cours.' };
  const cfg = loadConfig();

  // Applications ajoutées par l'utilisateur : ouvertes par Windows, depuis la cible enregistrée dans la config.
  if (/^app:/.test(String(game?.path))) {
    const a = (cfg.apps || []).find((x) => `app:${x.id}` === game.path);
    if (!a) return { ok: false, error: 'Application introuvable.' };
    if (!fs.existsSync(a.target)) return { ok: false, error: `Introuvable : ${a.target}` };
    const err = await shell.openPath(a.target);
    return err ? { ok: false, error: err } : { ok: true, detached: true };
  }

  // Jeux PC (Steam, Epic, GOG) : lancés par leur launcher, à partir de nos propres données de scan.
  if (/^(steam|epic|gog|itch|ea|ubisoft|battlenet|amazon|xbox):/.test(String(game?.path))) {
    if (!pcLaunchers.has(game.path)) pcLaunchers = (await scanPc(cfg)).launchers;
    const l = pcLaunchers.get(game.path);
    if (!l) return { ok: false, error: 'Jeu PC introuvable : il a peut-être été désinstallé.' };
    try {
      discordSet(game, (STORES[game.path.split(':')[0]] || {}).name || 'PC');
      if (l.uri) await shell.openExternal(l.uri);
      else if (P.IS_MAC && /\.app$/i.test(l.exe)) spawn('/usr/bin/open', ['-a', l.exe, ...(l.args && l.args.length ? ['--args', ...l.args] : [])], { detached: true, stdio: 'ignore' }).unref();
      else spawn(l.exe, l.args || [], { cwd: l.cwd, detached: true, stdio: 'ignore' }).unref();
      return { ok: true, detached: true };
    } catch (err) {
      return { ok: false, error: `Impossible de lancer le jeu : ${err.message}` };
    }
  }
  const sys = SYSTEMS.find((s) => s.id === game?.system) || customSystems(cfg).find((s) => s.id === game?.system);
  if (!sys) return { ok: false, error: 'Console inconnue.' };
  if (!isInside(game.path, cfg.romsRoot) && !isInside(game.path, cfg.romm.downloadDir) && !(sys.custom && isInside(game.path, sys.dir))) {
    return { ok: false, error: 'Ce fichier n’est ni dans ton dossier de ROMs ni dans les téléchargements RomM.' };
  }
  if (!fs.existsSync(game.path)) return { ok: false, error: 'Fichier introuvable. Rescanne la bibliothèque.' };

  const template = cfg.commands[sys.id] || sys.command;
  if (template.trim() === '{open}') {
    const err = await shell.openPath(game.path);
    return err ? { ok: false, error: err } : { ok: true, detached: true };
  }

  let cmd;
  try { cmd = buildLaunch(template, game.path, cfg.emulators); } catch (err) { return { ok: false, error: err.message }; }
  if (/[\\/]/.test(cmd.exe) && !fs.existsSync(cmd.exe)) {
    return { ok: false, error: `Émulateur introuvable : ${cmd.exe}` };
  }
  // Vérification avant de lancer : cœur RetroArch absent = refus clair ; BIOS absent = avertissement.
  let warn = '';
  try {
    const [r] = require('./biocheck').check([{ ...sys, command: template }], cfg.emulators, cfg.romsRoot);
    const core = r && r.issues.find((i) => i.kind === 'core');
    if (core) return { ok: false, error: `${core.text}. ${core.help}` };
    const bios = r && r.issues.find((i) => i.kind === 'bios' && i.required);
    if (bios) warn = `${bios.text} : le jeu risque de ne pas démarrer (Réglages → Vérifier mes consoles).`;
  } catch { /* vérification facultative */ }

  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    try {
      child = spawn(cmd.exe, cmd.args, { cwd: path.dirname(cmd.exe) || undefined, stdio: 'ignore', windowsHide: false });
    } catch (err) {
      resolve({ ok: false, error: `Impossible de lancer ${path.basename(cmd.exe)} : ${err.message}` });
      return;
    }
    child.once('error', (err) => {
      currentGame = null;
      resolve({ ok: false, error: `Impossible de lancer ${path.basename(cmd.exe)} : ${err.message}` });
    });
    child.once('spawn', () => {
      currentGame = { child, path: game.path };
      discordSet(game, sys.name);
      if (!sys.pc) startRaWatch(path.parse(game.path).name);
      globalShortcut.register(QUIT_SHORTCUT, quitCurrentGame);
      if (warn) { resolve({ ok: true, warn }); warn = null; }
      try { globalShortcut.register(MENU_SHORTCUT, () => { if (win && !win.isDestroyed()) win.webContents.send('ingame:toggle'); }); } catch { /* raccourci pris */ }
      resolve({ ok: true });
    });
    child.once('exit', (code) => onGameEnded(game.path, code, started));
  });
});

// ---------- Démarrage ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(() => {
    // Une fois : réduit les images déjà téléchargées (en arrière-plan, après le démarrage).
    setTimeout(() => { try { require('./imgshrink').shrinkFolderOnce(path.join(app.getPath('userData'), 'web-covers'), path.join(app.getPath('userData'), 'web-covers.reduit-v1')); } catch { /* facultatif */ } }, 30000);
    // Médias locaux (images, vidéos, sons) servis au rendu sans ouvrir tout le disque au navigateur.
    const coverCache = path.join(app.getPath('userData'), 'romm-covers');
    protocol.handle('lumen-media', async (req) => {
      const u = new URL(req.url);
      if (u.hostname === 'web') {
        // Image publique (ex. CDN Steam) : téléchargée une fois puis servie depuis le cache.
        const src = u.searchParams.get('u') || '';
        if (!WEB_COVER_HOSTS.test(src)) return new Response('', { status: 404 });
        // L'extension est gardée pour que les sons (mp3, wav…) soient reconnus à la lecture.
        let ext = '';
        try { ext = (/^\.[a-z0-9]{2,5}$/i.exec(path.extname(new URL(src).pathname)) || [''])[0].toLowerCase(); } catch { /* URL sans extension */ }
        const file = path.join(app.getPath('userData'), 'web-covers', require('crypto').createHash('sha1').update(src).digest('hex') + ext);
        try {
          if (!fs.existsSync(file)) {
            const res = await net.fetch(src);
            if (!res.ok) return new Response('', { status: 404 });
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
            try { require('./imgshrink').shrinkFile(file); } catch { /* image gardée telle quelle */ }
          }
          return net.fetch(pathToFileURL(file).toString());
        } catch { return new Response('', { status: 404 }); }
      }
      if (u.hostname === 'romm') {
        // Jaquette RomM : téléchargée une fois avec l'authentification, puis servie depuis le cache.
        try {
          const file = await romm.cachedCover(rommClient(), coverCache, u.searchParams.get('c') || '');
          if (file) return net.fetch(pathToFileURL(file).toString());
        } catch { /* hors ligne */ }
        return new Response('', { status: 404 });
      }
      const p = u.searchParams.get('p') || '';
      if (!p || !MEDIA_EXT.has(path.extname(p).toLowerCase()) || !fs.existsSync(p)) {
        return new Response('', { status: 404 });
      }
      return net.fetch(pathToFileURL(p).toString(), { headers: req.headers });
    });
    createWindow();
  });

  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => app.quit());
  app.on('activate', () => { if (!win && app.isReady()) createWindow(); });
}
