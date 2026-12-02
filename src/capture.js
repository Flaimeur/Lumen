'use strict';
// Captures d'écran en jeu : image de l'écran principal, rangée dans Images\Lumen\<nom du jeu>\.
// Marche en plein écran fenêtré / sans bordure ; un plein écran exclusif peut donner une image noire.
const { app, desktopCapturer, screen } = require('electron');
const fs = require('fs');
const path = require('path');

const root = () => path.join(app.getPath('pictures'), 'Lumen');
// Nom de dossier sûr pour Windows.
const folderName = (name) => String(name || 'Jeu').replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 80) || 'Jeu';
const gameDir = (name) => path.join(root(), folderName(name));
const pad = (n) => String(n).padStart(2, '0');

// Image de l'écran principal (pleine taille, ou réduite à `width` pixels de large).
async function grab(width) {
  const d = screen.getPrimaryDisplay();
  const full = { width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor) };
  const size = width ? { width, height: Math.round(width * full.height / full.width) } : full;
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
  const src = sources.find((s) => String(s.display_id) === String(d.id)) || sources[0];
  if (!src || src.thumbnail.isEmpty()) throw new Error('Écran impossible à capturer.');
  return src;
}

// Aperçu seulement (rien n'est enregistré) : pour l'exemple de bannière des Réglages.
async function thumb() {
  return 'data:image/jpeg;base64,' + (await grab(240)).thumbnail.toJPEG(80).toString('base64');
}

async function take(gameName) {
  const src = await grab();
  const now = new Date();
  const dir = gameDir(gameName);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}.jpg`);
  fs.writeFileSync(file, src.thumbnail.toJPEG(92));
  // Miniature en JPEG (bien plus légère qu'un PNG) : elle voyage dans la page de la bannière.
  return { file, thumb: 'data:image/jpeg;base64,' + src.thumbnail.resize({ width: 240 }).toJPEG(80).toString('base64') };
}

// Captures d'un jeu, les plus récentes d'abord.
function list(gameName) {
  const dir = gameDir(gameName);
  try {
    return fs.readdirSync(dir).filter((f) => /\.(jpe?g|png|webp)$/i.test(f))
      .map((f) => { const p = path.join(dir, f); return { path: p, time: fs.statSync(p).mtimeMs }; })
      .sort((a, b) => b.time - a.time);
  } catch { return []; }
}

function listAll(limit = 40) {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(root(), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return out; }
  for (const d of dirs) {
    const dir = path.join(root(), d);
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)); } catch { continue; }
    for (const f of files) { const p = path.join(dir, f); try { out.push({ path: p, time: fs.statSync(p).mtimeMs, game: d }); } catch { /* fichier disparu */ } }
  }
  return out.sort((a, b) => b.time - a.time).slice(0, limit);
}

module.exports = { take, thumb, list, listAll, gameDir, root };
