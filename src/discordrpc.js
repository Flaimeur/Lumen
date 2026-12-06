'use strict';
// Statut Discord (« Rich Presence ») : affiche le jeu lancé par Lumen sur le profil Discord, même pour un jeu
// d'émulateur que Discord ne reconnaît pas seul. Discord doit être ouvert ; il faut l'identifiant d'une
// application Discord (Discord Developer Portal → New Application → Application ID), sans jeton ni mot de passe.
// Protocole local de Discord : tube nommé discord-ipc-N, trames [opcode int32][longueur int32][JSON].
const net = require('net');
const path = require('path');

let sock = null;
let ready = false;
let clientId = '';
let connecting = null;

function frame(op, obj) {
  const data = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(8);
  head.writeInt32LE(op, 0);
  head.writeInt32LE(data.length, 4);
  return Buffer.concat([head, data]);
}

function pipePath(i) {
  if (process.platform === 'win32') return `\\\\?\\pipe\\discord-ipc-${i}`;
  const dir = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || process.env.TMP || '/tmp';
  return path.join(dir, `discord-ipc-${i}`);
}

function close() {
  if (sock) { try { sock.destroy(); } catch { /* déjà fermé */ } }
  sock = null; ready = false;
}

function connect(id) {
  if (sock && ready && clientId === id) return Promise.resolve(true);
  if (connecting && clientId === id) return connecting;
  close();
  clientId = id;
  connecting = new Promise((resolve) => {
    let i = 0, done = false;
    const finish = (ok) => { if (done) return; done = true; connecting = null; resolve(ok); };
    const tryNext = () => {
      if (i > 9) return finish(false);
      const s = net.createConnection(pipePath(i));
      s.once('error', () => { i++; tryNext(); });
      s.once('connect', () => {
        s.removeAllListeners('error');
        s.on('error', () => {});
        s.on('close', () => { if (sock === s) { sock = null; ready = false; } });
        sock = s;
        s.write(frame(0, { v: 1, client_id: id }));
        s.once('data', () => { ready = true; finish(true); });
      });
    };
    tryNext();
    setTimeout(() => finish(ready), 4000);
  });
  return connecting;
}

// activity = { details, state, startedAt, image } ou null pour effacer.
async function setActivity(id, activity) {
  id = String(id || '').trim();
  if (!/^\d{15,22}$/.test(id)) return false;
  if (!(await connect(id))) return false;
  const act = activity ? {
    details: String(activity.details || '').slice(0, 128) || undefined,
    state: String(activity.state || '').slice(0, 128) || undefined,
    timestamps: activity.startedAt ? { start: Math.floor(activity.startedAt / 1000) } : undefined,
    assets: activity.image ? { large_image: activity.image, large_text: String(activity.details || '').slice(0, 128) } : undefined,
    instance: false,
  } : null;
  try { sock.write(frame(1, { cmd: 'SET_ACTIVITY', args: { pid: process.pid, activity: act }, nonce: String(Date.now()) })); return true; } catch { close(); return false; }
}

module.exports = { setActivity, close };
