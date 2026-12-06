'use strict';
// Images téléchargées (jaquettes, bannières, logos) : gardées à la taille utile à l'écran au lieu de l'original.
// Sans transparence → JPEG qualité 85 ; avec transparence (logos, icônes) → PNG redimensionné.
// Le nom du fichier ne change pas : Chromium reconnaît le format au contenu.
const fs = require('fs');
const path = require('path');
const { nativeImage } = require('electron');

const MAX_W = 1920;
const MAX_H = 1200;
const IMG = /\.(png|jpe?g)$/i; // nativeImage ne lit que PNG et JPEG (les WebP et GIF restent tels quels)

function hasAlpha(img) {
  const bmp = img.toBitmap(); // BGRA
  const px = bmp.length / 4;
  const step = Math.max(1, Math.floor(px / 60000));
  for (let i = 0; i < px; i += step) if (bmp[i * 4 + 3] < 250) return true;
  return false;
}

// Réduit un fichier si ça vaut la peine. Renvoie le nombre d'octets gagnés (0 sinon).
function shrinkFile(file) {
  if (!IMG.test(file)) return 0;
  let before;
  try { before = fs.statSync(file).size; } catch { return 0; }
  if (before < 120 * 1024) return 0;
  const img = nativeImage.createFromPath(file);
  if (img.isEmpty()) return 0;
  const { width: w, height: h } = img.getSize();
  if (!w || !h) return 0;
  const k = Math.min(1, MAX_W / w, MAX_H / h);
  const out0 = k < 1 ? img.resize({ width: Math.round(w * k), height: Math.round(h * k), quality: 'good' }) : img;
  const out = hasAlpha(out0) ? out0.toPNG() : out0.toJPEG(85);
  if (!out || out.length >= before * 0.9) return 0;
  try { fs.writeFileSync(file, out); } catch { return 0; }
  return before - out.length;
}

// Une seule fois : réduit les images déjà en cache, une par une sans bloquer l'interface.
function shrinkFolderOnce(dir, flagFile, onDone) {
  if (fs.existsSync(flagFile)) return;
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => IMG.test(f)).map((f) => path.join(dir, f)); } catch { return; }
  let i = 0, saved = 0;
  const next = () => {
    if (i >= files.length) {
      try { fs.writeFileSync(flagFile, JSON.stringify({ at: Date.now(), saved })); } catch { /* facultatif */ }
      if (onDone) onDone(saved, files.length);
      return;
    }
    try { saved += shrinkFile(files[i++]); } catch { i++; }
    setTimeout(next, 15);
  };
  next();
}

module.exports = { shrinkFile, shrinkFolderOnce };
