// Terrain SRT : photos et mesures SRT par planche et par point.
// Hors ligne d'abord : tout est enregistré sur le téléphone (IndexedDB), puis envoyé vers Google Drive.
// Rien n'est effacé du téléphone tant que Drive n'a pas confirmé la taille du fichier reçu.

const VERSION = "0.1.1";
const CFG = window.CONFIG_TERRAIN || {};
const PLANCHES = ["A", "C1", "CAYD", "E1", "E2", "E3", "F", "L1", "L2", "M1", "M2", "M3", "P0", "P1", "P2", "R1", "S1", "S2"];
const DRIVE = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const DOSSIER_MIME = "application/vnd.google-apps.folder";

// ---------- Outils ----------
const $ = (s) => document.querySelector(s);
const pad = (n, l = 2) => String(n).padStart(l, "0");
const jour = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hms = (d) => `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const heure = (iso) => new Date(iso).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
const uid = () => crypto.randomUUID();
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));
const slug = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "planche";
const nombre = (s) => { const t = String(s ?? "").trim().replace(",", "."); return t === "" ? null : Number(t); };
const fmt = (v) => (v == null ? "" : String(v).replace(".", ","));
const echapper = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function toast(msg, ms = 3500) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.minuteur); toast.minuteur = setTimeout(() => (t.hidden = true), ms);
}

// ---------- Base locale (IndexedDB) ----------
function ouvrirBase() {
  return new Promise((ok, ko) => {
    const r = indexedDB.open("terrain_srt", 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore("points", { keyPath: "id" });       // un point : planche, numéro, mesures SRT
      d.createObjectStore("photos", { keyPath: "id" });       // métadonnées et vignette d'une photo
      d.createObjectStore("blobs");                           // photo en pleine définition, clé = id de la photo
      d.createObjectStore("kv");                              // réglages, dossier Drive, caches
      d.createObjectStore("suppressions", { keyPath: "id" }); // fichiers Drive à mettre à la corbeille
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => ko(r.error);
  });
}
const base = await ouvrirBase();
function tx(store, mode, fn) {
  return new Promise((ok, ko) => {
    const t = base.transaction(store, mode);
    const req = fn(t.objectStore(store));
    let res;
    if (req) req.onsuccess = () => { res = req.result; };
    t.oncomplete = () => ok(res);
    t.onerror = () => ko(t.error);
    t.onabort = () => ko(t.error || new Error("Écriture annulée (stockage plein ?)"));
  });
}
const lire = (st, k) => tx(st, "readonly", (s) => s.get(k));
const tous = (st) => tx(st, "readonly", (s) => s.getAll());
const ecrire = (st, v, k) => tx(st, "readwrite", (s) => (k === undefined ? s.put(v) : s.put(v, k)));
const effacer = (st, k) => tx(st, "readwrite", (s) => s.delete(k));

// ---------- État ----------
const etat = {
  reglages: { piece_mm: 27, operateur: "", pendule: "" },
  pointId: null,
  flash: false,
  gps: null,
  orient: { beta: null, gamma: null, alpha: null, cap: null },
  erreurSync: null,
};
let urlsActives = [];

async function pointCourant() { return etat.pointId ? lire("points", etat.pointId) : null; }
async function photosDu(pointId) { return (await tous("photos")).filter((f) => f.pointId === pointId).sort((a, b) => a.index - b.index); }
async function pointsDe(planche, date = jour()) {
  return (await tous("points")).filter((p) => p.planche === planche && p.date === date).sort((a, b) => a.numero - b.numero);
}
async function modifierPoint(p) {
  p.rev = (p.rev || 0) + 1;
  p.modifie_le = new Date().toISOString();
  await ecrire("points", p);
  planifierSync();
}
async function nouveauPoint(planche) {
  const ex = await pointsDe(planche);
  const numero = ex.length ? Math.max(...ex.map((p) => p.numero)) + 1 : 1;
  const r = etat.reglages;
  const p = {
    id: uid(), date: jour(), planche, numero, emplacement_m: "", remarque: "",
    cree_le: new Date().toISOString(), modifie_le: new Date().toISOString(),
    operateur: r.operateur, pendule: r.pendule, piece_diametre_mm: r.piece_mm,
    mesures: [], rev: 1, syncRev: 0, driveId: null,
  };
  await ecrire("points", p);
  return p;
}
const estVide = async (p) => !p.mesures.length && !(await photosDu(p.id)).length;

// ---------- Capteurs : GPS, inclinaison, veille ----------
function suivreGPS() {
  if (!navigator.geolocation) return;
  navigator.geolocation.watchPosition(
    (pos) => { etat.gps = { lat: +pos.coords.latitude.toFixed(6), lon: +pos.coords.longitude.toFixed(6), precision_m: Math.round(pos.coords.accuracy), heure: new Date(pos.timestamp).toISOString() }; },
    () => {}, { enableHighAccuracy: true, maximumAge: 30000 });
}
function suivreOrientation() {
  window.addEventListener("deviceorientation", (e) => {
    if (e.beta == null) return;
    etat.orient.beta = e.beta; etat.orient.gamma = e.gamma; etat.orient.alpha = e.alpha;
    majNiveau();
  });
  window.addEventListener("deviceorientationabsolute", (e) => { if (e.alpha != null) etat.orient.cap = (360 - e.alpha) % 360; });
}
// Angle entre l'axe optique et la verticale : 0° = téléphone à plat, objectif vers le sol.
function inclinaison(o = etat.orient) {
  if (o.beta == null || o.gamma == null) return null;
  const r = Math.PI / 180;
  return Math.acos(Math.max(-1, Math.min(1, Math.cos(o.beta * r) * Math.cos(o.gamma * r)))) / r;
}
function majNiveau() {
  if ($("#camera").hidden) return;
  const { beta, gamma } = etat.orient, i = inclinaison();
  const p = $("#info-inclinaison");
  if (i == null) { p.textContent = "— °"; p.className = "pastille"; return; }
  const lim = (v) => Math.max(-20, Math.min(20, v));
  const k = 3.2; // px par degré (64 px pour 20°)
  $("#bulle").style.transform = `translate(${-lim(gamma) * k}px, ${-lim(beta) * k}px)`;
  p.textContent = `${i.toFixed(1)} °`;
  p.className = "pastille " + (i <= 3 ? "bon" : i <= 10 ? "moyen" : "mauvais");
}
let verrouVeille = null;
async function garderEveille() {
  try {
    if ("wakeLock" in navigator && !verrouVeille) {
      verrouVeille = await navigator.wakeLock.request("screen");
      verrouVeille.addEventListener("release", () => (verrouVeille = null));
    }
  } catch { /* refus silencieux */ }
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && etat.pointId) garderEveille(); });

// ---------- Écrans ----------
function montrer(id) {
  for (const e of document.querySelectorAll(".ecran")) e.hidden = e.id !== id;
  window.scrollTo(0, 0);
}
function libererUrls() { urlsActives.forEach((u) => URL.revokeObjectURL(u)); urlsActives = []; }
function urlDe(blob) { const u = URL.createObjectURL(blob); urlsActives.push(u); return u; }

async function afficherAccueil() {
  etat.pointId = null;
  await ecrire("kv", null, "courant");
  montrer("ecran-accueil");
  $("#titre").textContent = "Terrain SRT";
  $("#btn-retour").hidden = true;
  const pts = (await tous("points")).filter((p) => p.date === jour());
  const photos = await tous("photos");
  const par = {};
  for (const p of pts) {
    const n = photos.filter((f) => f.pointId === p.id).length;
    if (!n && !p.mesures.length) continue;
    const o = (par[p.planche] ??= { points: 0, photos: 0, mesures: 0 });
    o.points++; o.photos += n; o.mesures += p.mesures.length;
  }
  const grille = $("#raccourcis-planches");
  grille.innerHTML = "";
  for (const nom of PLANCHES) {
    const b = document.createElement("button");
    b.textContent = nom;
    if (par[nom]) b.classList.add("faite");
    b.onclick = () => commencer(nom);
    grille.append(b);
  }
  const liste = $("#resume-jour");
  const noms = Object.keys(par).sort();
  liste.innerHTML = noms.length ? "" : `<div class="vide">Aucune mesure aujourd'hui.</div>`;
  for (const nom of noms) {
    const o = par[nom], b = document.createElement("button");
    b.className = "element";
    b.innerHTML = `<span class="gauche">${echapper(nom)}</span><span class="droite">${o.points} point(s) · ${o.photos} photo(s) · ${o.mesures} mesure(s) SRT</span>`;
    b.onclick = () => commencer(nom);
    liste.append(b);
  }
}

async function commencer(saisie) {
  const planche = String(saisie || "").trim().toUpperCase();
  if (!planche) { toast("Saisissez le nom de la planche."); return; }
  const ex = await pointsDe(planche);
  const p = ex.length ? ex[ex.length - 1] : await nouveauPoint(planche);
  etat.pointId = p.id;
  $("#saisie-planche").value = "";
  await afficherPlanche();
}

async function afficherPlanche() {
  const p = await pointCourant();
  if (!p) return afficherAccueil();
  montrer("ecran-planche");
  garderEveille();
  await ecrire("kv", { pointId: p.id }, "courant");
  $("#titre").textContent = `${p.planche} · point ${p.numero}`;
  $("#btn-retour").hidden = false;
  $("#nom-planche").textContent = p.planche;
  $("#num-point").textContent = p.numero;
  $("#emplacement").value = p.emplacement_m || "";
  libererUrls();

  const photos = await photosDu(p.id);
  const c = $("#contenu-point");
  c.innerHTML = "";
  // Photos
  const bp = document.createElement("div");
  bp.className = "bloc";
  bp.innerHTML = `<h3>Photos (${photos.length})</h3>`;
  if (!photos.length) bp.insertAdjacentHTML("beforeend", `<div class="vide">Pas encore de photo.</div>`);
  const grille = document.createElement("div");
  grille.className = "vignettes";
  for (const f of photos) {
    const b = document.createElement("button");
    b.innerHTML = `<img alt="" src="${f.vignette ? urlDe(f.vignette) : ""}"><span class="marque">${f.driveId ? "☁" : "•"}${f.flash !== "non" && f.flash !== "inconnu" ? " ⚡" : ""}</span>`;
    b.onclick = () => ouvrirPhoto(f.id);
    grille.append(b);
  }
  bp.append(grille);
  c.append(bp);
  // Mesures SRT
  const bm = document.createElement("div");
  bm.className = "bloc";
  bm.innerHTML = `<h3>Mesures SRT (${p.mesures.length})</h3>`;
  if (!p.mesures.length) bm.insertAdjacentHTML("beforeend", `<div class="vide">Pas encore de mesure.</div>`);
  p.mesures.forEach((m, i) => {
    const b = document.createElement("button");
    b.className = "carte-mesure";
    const t = m.t_surface_C != null ? ` · T ${fmt(m.t_surface_C)} °C` : "";
    b.innerHTML = `<div class="petit">Mesure ${i + 1} · ${heure(m.heure)}${t}${m.remarque ? " · " + echapper(m.remarque) : ""}</div><div class="valeurs-ligne">${m.valeurs.map(fmt).join("  ·  ")}</div>`;
    b.onclick = () => ouvrirMesure(i);
    bm.append(b);
  });
  c.append(bm);

  // Points de la planche
  const liste = $("#liste-points");
  liste.innerHTML = "";
  const toutes = await tous("photos");
  for (const q of await pointsDe(p.planche)) {
    const n = toutes.filter((f) => f.pointId === q.id).length;
    const b = document.createElement("button");
    b.className = "element" + (q.id === p.id ? " courant" : "");
    b.innerHTML = `<span class="gauche">Point ${q.numero}${q.emplacement_m ? ` · ${echapper(q.emplacement_m)} m` : ""}</span><span class="droite">${n} photo(s) · ${q.mesures.length} mesure(s)</span>`;
    b.onclick = async () => { etat.pointId = q.id; await afficherPlanche(); };
    liste.append(b);
  }
}

async function pointSuivant() {
  const p = await pointCourant();
  if (await estVide(p)) { toast(`Le point ${p.numero} est encore vide : prenez une photo ou une mesure d'abord.`); return; }
  let n = null;
  for (const q of await pointsDe(p.planche)) if (q.numero > p.numero && (await estVide(q))) { n = q; break; }
  if (!n) n = await nouveauPoint(p.planche);
  etat.pointId = n.id;
  await afficherPlanche();
  toast(`Point ${n.numero}`, 1500);
}

async function changerNumero() {
  const p = await pointCourant();
  const s = prompt("Numéro du point :", p.numero);
  const n = parseInt(s, 10);
  if (!s || !Number.isFinite(n) || n < 1 || n === p.numero) return;
  if ((await pointsDe(p.planche)).some((q) => q.numero === n)) { toast(`Le point ${n} existe déjà sur ${p.planche} aujourd'hui.`); return; }
  p.numero = n;
  await modifierPoint(p);
  await afficherPlanche();
}

async function supprimerPoint() {
  const p = await pointCourant();
  const photos = await photosDu(p.id);
  if (!confirm(`Supprimer le point ${p.numero} de ${p.planche} (${photos.length} photo(s), ${p.mesures.length} mesure(s)) ?\nLes fichiers déjà envoyés iront dans la corbeille de Drive.`)) return;
  for (const f of photos) await supprimerPhotoLocale(f);
  if (p.driveId) await ecrire("suppressions", { id: uid(), driveId: p.driveId, nom: `point ${p.planche} ${p.numero}` });
  await effacer("points", p.id);
  const reste = await pointsDe(p.planche);
  etat.pointId = reste.length ? reste[reste.length - 1].id : null;
  planifierSync();
  if (etat.pointId) await afficherPlanche(); else await afficherAccueil();
}

// ---------- Mesure SRT ----------
let mesureEnCours = null, confirmationDemandee = false;
async function ouvrirMesure(index = null) {
  const p = await pointCourant();
  mesureEnCours = index;
  confirmationDemandee = false;
  const m = index == null ? null : p.mesures[index];
  $("#titre-mesure").textContent = `${p.planche} · point ${p.numero} · ${m ? "mesure " + (index + 1) : "nouvelle mesure SRT"}`;
  for (let i = 1; i <= 5; i++) $("#v" + i).value = m ? fmt(m.valeurs[i - 1]) : "";
  // La température est reprise de la dernière mesure saisie (elle change peu d'un point à l'autre).
  const derniere = m ? m.t_surface_C : await derniereTemperature();
  $("#t-surface").value = fmt(derniere);
  $("#remarque-mesure").value = m?.remarque || "";
  $("#avertissement-mesure").hidden = true;
  $("#btn-enregistrer-mesure").textContent = "Enregistrer";
  $("#btn-supprimer-mesure").hidden = !m;
  $("#dlg-mesure").showModal();
  if (!m) $("#v1").focus();
}
async function derniereTemperature() {
  let best = null;
  for (const p of await tous("points")) for (const m of p.mesures) if (m.t_surface_C != null && m.heure.startsWith(jour()) && (!best || m.heure > best.heure)) best = m;
  return best ? best.t_surface_C : null;
}
function controlerMesure(valeurs, t) {
  const bloquant = [], avert = [];
  if (valeurs.some((v) => !Number.isFinite(v))) bloquant.push("Une valeur n'est pas un nombre.");
  else if (valeurs.some((v) => v < 0 || v > 150)) bloquant.push("Une valeur est hors de 0 à 150.");
  if (t != null && (!Number.isFinite(t) || t < -20 || t > 70)) bloquant.push("Température de surface invalide.");
  if (!valeurs.length) bloquant.push("Saisissez au moins une valeur.");
  if (bloquant.length) return { bloquant, avert };
  if (valeurs.length < 3) avert.push(`Seulement ${valeurs.length} valeur(s) (3 à 5 attendues).`);
  if (valeurs.some((v) => v < 20 || v > 110)) avert.push("Valeur inhabituelle (hors de 20 à 110).");
  const tri = [...valeurs].sort((a, b) => a - b), med = tri[Math.floor(tri.length / 2)];
  const loin = valeurs.filter((v) => Math.abs(v - med) > 4);
  if (valeurs.length >= 3 && loin.length) avert.push(`Écart de plus de 4 avec la médiane (${fmt(med)}) : ${loin.map(fmt).join(", ")}. Faute de frappe ?`);
  return { bloquant, avert };
}
async function enregistrerMesure() {
  const valeurs = [1, 2, 3, 4, 5].map((i) => nombre($("#v" + i).value)).filter((v) => v !== null);
  const t = nombre($("#t-surface").value);
  const { bloquant, avert } = controlerMesure(valeurs, t);
  const zone = $("#avertissement-mesure");
  if (bloquant.length) { zone.textContent = bloquant.join(" "); zone.hidden = false; return; }
  if (avert.length && !confirmationDemandee) {
    zone.textContent = avert.join(" ");
    zone.hidden = false;
    confirmationDemandee = true;
    $("#btn-enregistrer-mesure").textContent = "Enregistrer quand même";
    return;
  }
  const p = await pointCourant();
  const depart = mesureEnCours == null ? { id: uid(), heure: new Date().toISOString(), gps: etat.gps } : p.mesures[mesureEnCours];
  const m = { ...depart, valeurs, t_surface_C: t, remarque: $("#remarque-mesure").value.trim() };
  if (mesureEnCours == null) p.mesures.push(m); else { m.modifie_le = new Date().toISOString(); p.mesures[mesureEnCours] = m; }
  await modifierPoint(p);
  $("#dlg-mesure").close();
  if (navigator.vibrate) navigator.vibrate(40);
  await afficherPlanche();
}
async function supprimerMesure() {
  if (!confirm("Supprimer cette mesure SRT ?")) return;
  const p = await pointCourant();
  p.mesures.splice(mesureEnCours, 1);
  await modifierPoint(p);
  $("#dlg-mesure").close();
  await afficherPlanche();
}

// ---------- Appareil photo ----------
let flux = null, piste = null, capteur = null, capacites = null, flashMethode = "aucun", occupe = false;

async function ouvrirCamera() {
  $("#camera").hidden = false;
  $("#rappel-piece").textContent = `Pièce Ø ${fmt(etat.reglages.piece_mm)} mm dans le champ`;
  await majCompteur();
  majNiveau();
  try {
    flux = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 4032 }, height: { ideal: 3024 } } });
  } catch (e) {
    toast("Caméra indisponible dans l'application (" + e.name + "). Utilisez l'appareil photo du téléphone.", 6000);
    return;
  }
  piste = flux.getVideoTracks()[0];
  $("#video").srcObject = flux;
  capteur = null; capacites = null;
  if ("ImageCapture" in window) {
    try { capteur = new ImageCapture(piste); capacites = await capteur.getPhotoCapabilities(); } catch (e) { console.warn("ImageCapture", e); }
  }
  const modes = capacites?.fillLightMode || [];
  const cap = piste.getCapabilities ? piste.getCapabilities() : {};
  flashMethode = modes.includes("flash") ? "flash" : cap.torch ? "torche" : "aucun";
  $("#btn-flash").disabled = flashMethode === "aucun";
  if (flashMethode === "aucun") etat.flash = false;
  majBoutonFlash();
}
function fermerCamera() {
  flux?.getTracks().forEach((t) => t.stop());
  flux = piste = capteur = null;
  $("#camera").hidden = true;
  afficherPlanche();
}
function majBoutonFlash() {
  const b = $("#btn-flash");
  b.textContent = etat.flash ? "⚡ oui" : "⚡ non";
  b.classList.toggle("actif", etat.flash);
}
async function majCompteur() {
  const p = await pointCourant();
  const n = (await photosDu(p.id)).length;
  $("#compteur-photos").textContent = `${p.planche} · P${p.numero} · ${n} photo(s)`;
}
async function torche(on) { try { await piste.applyConstraints({ advanced: [{ torch: on }] }); } catch { /* non pris en charge */ } }
async function imageVideo() {
  const v = $("#video"), c = document.createElement("canvas");
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext("2d").drawImage(v, 0, 0);
  return new Promise((ok) => c.toBlob(ok, "image/jpeg", 0.95));
}

async function declencher() {
  if (!piste || occupe) return;
  occupe = true;
  $("#btn-declencher").classList.add("occupe");
  const orient = { ...etat.orient }, incl = inclinaison(orient);
  let blob = null, methode = "", flash = "non";
  try {
    if (capteur) {
      const r = {};
      if (capacites?.imageWidth?.max) { r.imageWidth = capacites.imageWidth.max; r.imageHeight = capacites.imageHeight.max; }
      if (flashMethode === "flash") { r.fillLightMode = etat.flash ? "flash" : "off"; if (etat.flash) flash = "flash"; }
      else if (etat.flash && flashMethode === "torche") { await torche(true); await attendre(400); flash = "torche"; }
      blob = await capteur.takePhoto(r);
      methode = "ImageCapture";
    }
  } catch (e) { console.warn("takePhoto", e); blob = null; }
  if (!blob) {
    if (etat.flash && flashMethode === "torche") { await torche(true); await attendre(400); flash = "torche"; }
    blob = await imageVideo();
    methode = "image du flux vidéo";
  }
  if (flash === "torche") await torche(false);
  const e = $("#eclair"); e.classList.add("actif"); setTimeout(() => e.classList.remove("actif"), 60);
  if (navigator.vibrate) navigator.vibrate(30);
  try {
    await enregistrerPhoto(blob, {
      methode_capture: methode, flash,
      inclinaison_deg: incl == null ? null : +incl.toFixed(1),
      beta_deg: orient.beta == null ? null : +orient.beta.toFixed(1),
      gamma_deg: orient.gamma == null ? null : +orient.gamma.toFixed(1),
      cap_deg: orient.cap == null ? null : Math.round(orient.cap),
    });
  } catch (err) { toast("Photo non enregistrée : " + err.message, 6000); }
  await majCompteur();
  occupe = false;
  $("#btn-declencher").classList.remove("occupe");
}

async function photoNative(fichier) {
  if (!fichier) return;
  try {
    await enregistrerPhoto(fichier, { methode_capture: "appareil photo du téléphone", flash: "inconnu", inclinaison_deg: null, beta_deg: null, gamma_deg: null, cap_deg: null });
    toast("Photo ajoutée.");
  } catch (e) { toast("Photo non enregistrée : " + e.message, 6000); }
  if ($("#camera").hidden) await afficherPlanche(); else await majCompteur();
}

async function vignetteDe(bmp) {
  const l = 240, h = Math.round((bmp.height / bmp.width) * l);
  const c = document.createElement("canvas");
  c.width = l; c.height = h;
  c.getContext("2d").drawImage(bmp, 0, 0, l, h);
  return new Promise((ok) => c.toBlob(ok, "image/jpeg", 0.7));
}

async function enregistrerPhoto(blob, meta) {
  const p = await pointCourant();
  const ex = await photosDu(p.id);
  const index = ex.length ? Math.max(...ex.map((f) => f.index)) + 1 : 1;
  const d = new Date();
  const bmp = await createImageBitmap(blob);
  const photo = {
    id: uid(), pointId: p.id, date: p.date, planche: p.planche, index,
    fichier: `${slug(p.planche)}_P${pad(p.numero)}_photo${pad(index)}_${hms(d)}.jpg`,
    heure: d.toISOString(), largeur_px: bmp.width, hauteur_px: bmp.height, taille_octets: blob.size, type: blob.type || "image/jpeg",
    gps: etat.gps, piece_diametre_mm: etat.reglages.piece_mm, ...meta,
    vignette: await vignetteDe(bmp), driveId: null,
  };
  bmp.close();
  await ecrire("blobs", blob, photo.id);
  await ecrire("photos", photo);
  await modifierPoint(p);
}

let photoOuverte = null;
async function ouvrirPhoto(id) {
  const f = await lire("photos", id);
  photoOuverte = f;
  const b = await lire("blobs", id);
  $("#img-photo").src = b ? urlDe(b) : f.vignette ? urlDe(f.vignette) : "";
  const lignes = [
    f.fichier, `${f.largeur_px} × ${f.hauteur_px} px · ${(f.taille_octets / 1e6).toFixed(1)} Mo`,
    `Inclinaison : ${f.inclinaison_deg == null ? "inconnue" : fmt(f.inclinaison_deg) + " °"} · flash : ${f.flash}`,
    f.driveId ? "Envoyée sur Drive" + (b ? "" : " (retirée du téléphone)") : "Pas encore envoyée",
  ];
  $("#meta-photo").innerHTML = lignes.map(echapper).join("<br>");
  $("#dlg-photo").showModal();
}
async function supprimerPhotoLocale(f) {
  if (f.driveId) await ecrire("suppressions", { id: uid(), driveId: f.driveId, nom: f.fichier });
  await effacer("blobs", f.id);
  await effacer("photos", f.id);
}
async function supprimerPhoto() {
  if (!confirm("Supprimer cette photo ?")) return;
  await supprimerPhotoLocale(photoOuverte);
  const p = await pointCourant();
  await modifierPoint(p);
  $("#dlg-photo").close();
  await afficherPlanche();
}

// ---------- Exports : JSON par point et CSV ----------
async function jsonPoint(p) {
  const photos = await photosDu(p.id);
  return {
    format: "terrain_srt/1", application: `Terrain SRT ${VERSION}`,
    id: p.id, date: p.date, planche: p.planche, point: p.numero, emplacement_m: nombre(p.emplacement_m) ?? null,
    operateur: p.operateur, pendule: p.pendule, piece_diametre_mm: p.piece_diametre_mm,
    cree_le: p.cree_le, modifie_le: p.modifie_le, remarque: p.remarque,
    mesures_SRT: p.mesures.map((m, i) => ({ mesure: i + 1, heure: m.heure, valeurs: m.valeurs, n_valeurs: m.valeurs.length, t_surface_C: m.t_surface_C, remarque: m.remarque, gps: m.gps })),
    photos: photos.map((f) => ({
      fichier: f.fichier, heure: f.heure, flash: f.flash, inclinaison_deg: f.inclinaison_deg, beta_deg: f.beta_deg, gamma_deg: f.gamma_deg,
      cap_deg: f.cap_deg, largeur_px: f.largeur_px, hauteur_px: f.hauteur_px, taille_octets: f.taille_octets,
      methode_capture: f.methode_capture, piece_diametre_mm: f.piece_diametre_mm, gps: f.gps, drive_id: f.driveId,
    })),
  };
}
const nomJson = (p) => `${slug(p.planche)}_P${pad(p.numero)}_${p.id.slice(0, 8)}.json`;

function champCSV(v) { const s = v == null ? "" : String(v); return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }
async function csvDe(points) {
  const photos = await tous("photos");
  const entete = ["date", "planche", "point", "emplacement_m", "mesure", "heure", "SRT_1", "SRT_2", "SRT_3", "SRT_4", "SRT_5", "n_valeurs",
    "T_surface_C", "remarque", "n_photos", "operateur", "pendule", "piece_diametre_mm", "lat", "lon", "point_id"];
  const lignes = [entete.join(";")];
  const tri = [...points].sort((a, b) => a.date.localeCompare(b.date) || a.planche.localeCompare(b.planche) || a.numero - b.numero);
  for (const p of tri) {
    const n = photos.filter((f) => f.pointId === p.id).length;
    if (!n && !p.mesures.length) continue;
    const ligne = (m, i) => [p.date, p.planche, p.numero, p.emplacement_m, i, m ? m.heure : "",
      ...[0, 1, 2, 3, 4].map((k) => m?.valeurs[k] ?? ""), m ? m.valeurs.length : "", m?.t_surface_C ?? "", m?.remarque ?? "",
      n, p.operateur, p.pendule, p.piece_diametre_mm, m?.gps?.lat ?? "", m?.gps?.lon ?? "", p.id];
    if (!p.mesures.length) lignes.push(ligne(null, "").map(champCSV).join(";"));
    p.mesures.forEach((m, i) => lignes.push(ligne(m, i + 1).map(champCSV).join(";")));
  }
  return "﻿" + lignes.join("\r\n") + "\r\n";
}
async function telechargerCSV() {
  const blob = new Blob([await csvDe(await tous("points"))], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `terrain_SRT_${jour()}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ---------- Google Drive ----------
class ErreurJeton extends Error {}
let jeton = null, jetonExpire = 0, clientJeton = null;
const jetonValide = () => jeton && Date.now() < jetonExpire;

function chargerScript(src) {
  return new Promise((ok, ko) => {
    if (document.querySelector(`script[src="${src}"]`)) return ok();
    const s = document.createElement("script");
    s.src = src; s.async = true; s.onload = ok; s.onerror = () => ko(new Error("Chargement impossible : " + src));
    document.head.append(s);
  });
}
async function demanderJeton() {
  if (!CFG.CLIENT_ID) throw new Error("Drive n'est pas configuré (config.js).");
  if (!navigator.onLine) throw new Error("Pas de réseau.");
  await chargerScript("https://accounts.google.com/gsi/client");
  if (!clientJeton) {
    clientJeton = google.accounts.oauth2.initTokenClient({ client_id: CFG.CLIENT_ID, scope: "https://www.googleapis.com/auth/drive.file", callback: () => {} });
  }
  return new Promise((ok, ko) => {
    clientJeton.callback = (r) => {
      if (r.error) return ko(new Error("Connexion Google refusée : " + r.error));
      jeton = r.access_token;
      jetonExpire = Date.now() + (Number(r.expires_in) - 120) * 1000;
      sessionStorage.setItem("jeton", JSON.stringify({ t: jeton, exp: jetonExpire }));
      ok(jeton);
    };
    clientJeton.error_callback = (e) => ko(new Error("Connexion Google interrompue (" + (e?.type || "fenêtre") + ")."));
    clientJeton.requestAccessToken({ prompt: "" });
  });
}
async function api(url, opt = {}) {
  const r = await fetch(url, { ...opt, headers: { Authorization: "Bearer " + jeton, ...(opt.headers || {}) } });
  if (r.status === 401) { jeton = null; sessionStorage.removeItem("jeton"); throw new ErreurJeton("Connexion Google expirée."); }
  if (!r.ok) { const e = new Error(`Drive ${r.status} : ${(await r.text()).slice(0, 200)}`); e.statut = r.status; throw e; }
  return r;
}
async function dossier(nom, parent) {
  const cle = `dossier:${parent}/${nom}`;
  const c = await lire("kv", cle);
  if (c) return c;
  const q = encodeURIComponent(`name='${nom.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}' and '${parent}' in parents and mimeType='${DOSSIER_MIME}' and trashed=false`);
  const r = await (await api(`${DRIVE}?q=${q}&fields=files(id)&spaces=drive`)).json();
  let id = r.files?.[0]?.id;
  if (!id) {
    id = (await (await api(`${DRIVE}?fields=id`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: nom, parents: [parent], mimeType: DOSSIER_MIME }) })).json()).id;
  }
  await ecrire("kv", id, cle);
  return id;
}
async function oublierDossiers() {
  const cles = await tx("kv", "readonly", (s) => s.getAllKeys());
  for (const k of cles) if (String(k).startsWith("dossier:") || String(k).startsWith("csv:")) await effacer("kv", k);
}
// Envoi : multipart jusqu'à 4 Mo, envoi « reprenable » au-delà. Crée le fichier, ou remplace le contenu de idExistant.
async function envoyerFichier({ nom, parent, blob, type, idExistant }) {
  const meta = idExistant ? { name: nom } : { name: nom, parents: [parent] };
  const methode = idExistant ? "PATCH" : "POST";
  const cible = idExistant ? `${UPLOAD}/${idExistant}` : UPLOAD;
  if (blob.size <= 4 * 1024 * 1024) {
    const borne = "terrainsrt" + uid().replace(/-/g, "");
    const corps = new Blob([
      `--${borne}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${borne}\r\nContent-Type: ${type}\r\n\r\n`,
      blob, `\r\n--${borne}--`]);
    return (await api(`${cible}?uploadType=multipart&fields=id,size`, { method: methode, headers: { "Content-Type": `multipart/related; boundary=${borne}` }, body: corps })).json();
  }
  const r = await api(`${cible}?uploadType=resumable&fields=id,size`, {
    method: methode,
    headers: { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": type, "X-Upload-Content-Length": String(blob.size) },
    body: JSON.stringify(meta),
  });
  const loc = r.headers.get("Location");
  if (!loc) throw new Error("Drive n'a pas donné d'adresse d'envoi.");
  const r2 = await fetch(loc, { method: "PUT", headers: { "Content-Type": type }, body: blob });
  if (!r2.ok) throw new Error(`Drive ${r2.status} pendant l'envoi de ${nom}`);
  return r2.json();
}

async function aEnvoyer() {
  const photos = (await tous("photos")).filter((f) => !f.driveId).length;
  let points = 0;
  for (const p of await tous("points")) if (p.rev !== p.syncRev && (p.driveId || !(await estVide(p)))) points++;
  const supp = (await tous("suppressions")).length;
  return { photos, points, supp, total: photos + points + supp };
}

let syncEnCours = false, minuteurSync = null;
function planifierSync() { clearTimeout(minuteurSync); minuteurSync = setTimeout(() => synchroniser(false), 4000); majEtatSync(); }

async function synchroniser(interactif) {
  if (syncEnCours) return;
  if (!navigator.onLine) { await majEtatSync(); if (interactif) toast("Pas de réseau : tout reste sur le téléphone."); return; }
  if (!jetonValide() && !interactif) { await majEtatSync(); return; }
  syncEnCours = true; etat.erreurSync = null; await majEtatSync();
  try {
    if (!jetonValide()) await demanderJeton();
    const racine = await lire("kv", "racineId");
    if (!racine) throw new Error("Choisissez ou créez le dossier Drive dans les réglages (⚙).");
    const jours = new Set();
    // 1. Photos
    for (const f of (await tous("photos")).filter((x) => !x.driveId)) {
      const b = await lire("blobs", f.id);
      if (!b) continue;
      const dP = await dossier(f.planche, await dossier(f.date, racine));
      const r = await envoyerFichier({ nom: f.fichier, parent: dP, blob: b, type: f.type || "image/jpeg" });
      if (Number(r.size) !== b.size) throw new Error(`Taille différente sur Drive pour ${f.fichier} : la photo est gardée et sera renvoyée.`);
      const g = await lire("photos", f.id);
      if (!g) continue; // supprimée pendant l'envoi
      g.driveId = r.id; g.envoye_le = new Date().toISOString();
      await ecrire("photos", g);
      const p = await lire("points", f.pointId);
      if (p) { p.rev++; await ecrire("points", p); } // le JSON du point doit citer l'identifiant Drive
      await majEtatSync();
    }
    // 2. Corbeille
    for (const s of await tous("suppressions")) {
      try {
        await api(`${DRIVE}/${s.driveId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }) });
      } catch (e) { if (e.statut !== 404) throw e; }
      await effacer("suppressions", s.id);
      jours.add("*");
    }
    // 3. Fichiers JSON des points
    for (const p of await tous("points")) {
      if (p.rev === p.syncRev) continue;
      if (!p.driveId && (await estVide(p))) continue;
      const rev = p.rev;
      const dP = await dossier(p.planche, await dossier(p.date, racine));
      const contenu = new Blob([JSON.stringify(await jsonPoint(p), null, 2)], { type: "application/json" });
      let r;
      try { r = await envoyerFichier({ nom: nomJson(p), parent: dP, blob: contenu, type: "application/json", idExistant: p.driveId }); }
      catch (e) { if (e.statut === 404 && p.driveId) r = await envoyerFichier({ nom: nomJson(p), parent: dP, blob: contenu, type: "application/json" }); else throw e; }
      const q = await lire("points", p.id);
      if (q) { q.driveId = r.id; q.syncRev = rev; await ecrire("points", q); }
      jours.add(p.date);
    }
    // 4. CSV récapitulatif de chaque journée modifiée
    const tousPoints = await tous("points");
    const dates = jours.has("*") ? new Set(tousPoints.map((p) => p.date)) : jours;
    for (const d of dates) {
      const blob = new Blob([await csvDe(tousPoints.filter((p) => p.date === d))], { type: "text/csv" });
      const cle = "csv:" + d, id = await lire("kv", cle), nom = `mesures_SRT_${d}.csv`;
      let r;
      try { r = await envoyerFichier({ nom, parent: await dossier(d, racine), blob, type: "text/csv", idExistant: id }); }
      catch (e) { if (e.statut === 404 && id) r = await envoyerFichier({ nom, parent: await dossier(d, racine), blob, type: "text/csv" }); else throw e; }
      await ecrire("kv", r.id, cle);
    }
    if (interactif) toast("Tout est sur Drive.");
  } catch (e) {
    if (e.statut === 404) await oublierDossiers(); // dossier supprimé ou déplacé hors d'accès : il sera recréé
    etat.erreurSync = e instanceof ErreurJeton ? "Reconnectez-vous à Google (touchez l'état d'envoi en haut)." : e.message;
    if (interactif) toast(etat.erreurSync, 7000);
  } finally {
    syncEnCours = false;
    await majEtatSync();
  }
}

async function majEtatSync() {
  const b = $("#btn-sync");
  const { total } = await aEnvoyer();
  b.className = "sync";
  if (syncEnCours) { b.textContent = "☁ envoi…"; b.classList.add("attente"); return; }
  if (etat.erreurSync) { b.textContent = `⚠ ${total}`; b.classList.add("erreur"); return; }
  if (!total) { b.textContent = "☁ ✓"; b.classList.add("ok"); return; }
  b.textContent = navigator.onLine ? `☁ ${total}` : `hors ligne · ${total}`;
  b.classList.add("attente");
}

async function choisirDossier() {
  try {
    if (!jetonValide()) await demanderJeton();
    if (!CFG.API_KEY || !CFG.APP_ID) { toast("Sélecteur non configuré (API_KEY et APP_ID dans config.js). Utilisez « Créer le dossier ».", 6000); return; }
    await chargerScript("https://apis.google.com/js/api.js");
    await new Promise((ok) => gapi.load("picker", ok));
    const vue = new google.picker.DocsView(google.picker.ViewId.FOLDERS).setSelectFolderEnabled(true).setIncludeFolders(true).setMimeTypes(DOSSIER_MIME);
    new google.picker.PickerBuilder()
      .setDeveloperKey(CFG.API_KEY).setAppId(CFG.APP_ID).setOAuthToken(jeton)
      .addView(vue).setTitle("Dossier de la campagne")
      .setCallback(async (d) => {
        if (d.action !== google.picker.Action.PICKED) return;
        await definirRacine(d.docs[0].id, d.docs[0].name);
      })
      .build().setVisible(true);
  } catch (e) { toast(e.message, 6000); }
}
async function creerDossier() {
  try {
    if (!jetonValide()) await demanderJeton();
    const r = await (await api(`${DRIVE}?fields=id,name`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Terrain_SRT", mimeType: DOSSIER_MIME }) })).json();
    await definirRacine(r.id, r.name);
    toast("Dossier « Terrain_SRT » créé dans Mon Drive. Vous pouvez le déplacer ou le renommer dans Drive.", 6000);
  } catch (e) { toast(e.message, 6000); }
}
async function definirRacine(id, nom) {
  const ancien = await lire("kv", "racineId");
  await ecrire("kv", id, "racineId");
  await ecrire("kv", nom, "racineNom");
  await oublierDossiers();
  if (ancien && ancien !== id) {
    // Nouveau dossier : tout ce qui est encore sur le téléphone y est renvoyé.
    for (const f of await tous("photos")) if (f.driveId && (await lire("blobs", f.id))) { f.driveId = null; await ecrire("photos", f); }
    for (const p of await tous("points")) { p.driveId = null; p.syncRev = 0; await ecrire("points", p); }
  }
  await majReglages();
  synchroniser(true);
}

// ---------- Réglages ----------
async function majReglages() {
  const r = etat.reglages;
  $("#r-piece").value = fmt(r.piece_mm);
  $("#r-operateur").value = r.operateur;
  $("#r-pendule").value = r.pendule;
  const nom = await lire("kv", "racineNom");
  const lignes = [];
  if (!CFG.CLIENT_ID) lignes.push("⚠ Drive non configuré : renseignez CLIENT_ID dans config.js.");
  lignes.push(jetonValide() ? "Connecté à Google." : "Non connecté (la connexion dure 1 h, puis se renouvelle d'une touche).");
  lignes.push(nom ? `Dossier : ${nom}` : "Aucun dossier choisi.");
  const a = await aEnvoyer();
  lignes.push(`En attente : ${a.photos} photo(s), ${a.points} point(s), ${a.supp} suppression(s).`);
  if (etat.erreurSync) lignes.push("Dernière erreur : " + etat.erreurSync);
  $("#etat-drive").innerHTML = lignes.map(echapper).join("<br>");
  let s = "";
  if (navigator.storage?.estimate) {
    const e = await navigator.storage.estimate();
    s = `Espace utilisé : ${(e.usage / 1e9).toFixed(2)} Go sur ${(e.quota / 1e9).toFixed(0)} Go disponibles.`;
  }
  const persistant = navigator.storage?.persisted ? await navigator.storage.persisted() : false;
  $("#etat-stockage").textContent = `${s} ${persistant ? "Stockage protégé." : "Stockage non protégé : installez l'application sur l'écran d'accueil."}`;
  $("#version").textContent = `Terrain SRT ${VERSION}`;
}
async function enregistrerReglages() {
  const piece = nombre($("#r-piece").value);
  if (piece && piece > 5 && piece < 60) etat.reglages.piece_mm = piece;
  else toast("Diamètre de pièce non retenu (attendu entre 5 et 60 mm).");
  etat.reglages.operateur = $("#r-operateur").value.trim();
  etat.reglages.pendule = $("#r-pendule").value.trim();
  await ecrire("kv", etat.reglages, "reglages");
}
async function libererEspace() {
  const candidates = [];
  for (const f of await tous("photos")) if (f.driveId && f.date < jour() && (await lire("blobs", f.id))) candidates.push(f);
  if (!candidates.length) { toast("Rien à libérer : seules les photos déjà sur Drive et d'un jour passé sont retirées."); return; }
  const mo = candidates.reduce((s, f) => s + f.taille_octets, 0) / 1e6;
  if (!confirm(`Retirer du téléphone ${candidates.length} photo(s) déjà sur Drive (${mo.toFixed(0)} Mo) ? Les vignettes et les mesures restent.`)) return;
  for (const f of candidates) await effacer("blobs", f.id);
  toast("Espace libéré.");
  await majReglages();
}

// ---------- Branchements ----------
function brancher() {
  $("#btn-commencer").onclick = () => commencer($("#saisie-planche").value);
  $("#saisie-planche").addEventListener("keydown", (e) => { if (e.key === "Enter") commencer(e.target.value); });
  $("#btn-retour").onclick = afficherAccueil;
  $("#btn-changer-planche").onclick = afficherAccueil;
  $("#btn-numero").onclick = changerNumero;
  $("#btn-supprimer-point").onclick = supprimerPoint;
  $("#emplacement").addEventListener("change", async (e) => { const p = await pointCourant(); p.emplacement_m = e.target.value.trim(); await modifierPoint(p); await afficherPlanche(); });
  $("#btn-photo").onclick = ouvrirCamera;
  $("#btn-mesure").onclick = () => ouvrirMesure(null);
  $("#btn-point-suivant").onclick = pointSuivant;

  $("#btn-enregistrer-mesure").onclick = enregistrerMesure;
  $("#btn-annuler-mesure").onclick = () => $("#dlg-mesure").close();
  $("#btn-supprimer-mesure").onclick = supprimerMesure;
  for (let i = 1; i <= 5; i++) {
    $("#v" + i).addEventListener("input", () => { confirmationDemandee = false; $("#btn-enregistrer-mesure").textContent = "Enregistrer"; $("#avertissement-mesure").hidden = true; });
    $("#v" + i).addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); (i < 5 ? $("#v" + (i + 1)) : $("#t-surface")).focus(); } });
  }

  $("#btn-declencher").onclick = declencher;
  $("#btn-fermer-camera").onclick = fermerCamera;
  $("#btn-flash").onclick = () => { etat.flash = !etat.flash; majBoutonFlash(); };
  $("#btn-appareil-natif").onclick = () => $("#entree-fichier").click();
  $("#entree-fichier").addEventListener("change", async (e) => { await photoNative(e.target.files[0]); e.target.value = ""; });

  $("#btn-supprimer-photo").onclick = supprimerPhoto;
  $("#btn-fermer-photo").onclick = () => $("#dlg-photo").close();

  $("#btn-sync").onclick = () => synchroniser(true);
  $("#btn-reglages").onclick = async () => { await majReglages(); $("#dlg-reglages").showModal(); };
  $("#btn-fermer-reglages").onclick = async () => { await enregistrerReglages(); $("#dlg-reglages").close(); };
  for (const id of ["#r-piece", "#r-operateur", "#r-pendule"]) $(id).addEventListener("change", enregistrerReglages);
  $("#btn-connecter").onclick = async () => { try { await demanderJeton(); toast("Connecté à Google."); } catch (e) { toast(e.message, 6000); } await majReglages(); };
  $("#btn-choisir-dossier").onclick = choisirDossier;
  $("#btn-creer-dossier").onclick = creerDossier;
  $("#btn-sync-maintenant").onclick = async () => { await synchroniser(true); await majReglages(); };
  $("#btn-export-csv").onclick = telechargerCSV;
  $("#btn-liberer").onclick = libererEspace;

  window.addEventListener("online", () => synchroniser(false));
  window.addEventListener("offline", majEtatSync);
  setInterval(() => synchroniser(false), 60000);
}

async function init() {
  const r = await lire("kv", "reglages");
  if (r) Object.assign(etat.reglages, r);
  $("#liste-planches").innerHTML = PLANCHES.map((p) => `<option value="${p}">`).join("");
  brancher();
  suivreGPS();
  suivreOrientation();
  if (navigator.storage?.persist) navigator.storage.persist();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch((e) => console.warn("sw", e));
  const j = sessionStorage.getItem("jeton");
  if (j) { const o = JSON.parse(j); if (o.exp > Date.now()) { jeton = o.t; jetonExpire = o.exp; } }
  const c = await lire("kv", "courant");
  if (c?.pointId && (await lire("points", c.pointId))) { etat.pointId = c.pointId; await afficherPlanche(); }
  else await afficherAccueil();
  await majEtatSync();
}

init().catch((e) => { console.error(e); toast("Erreur au démarrage : " + e.message, 10000); });
