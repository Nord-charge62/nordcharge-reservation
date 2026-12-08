/**
 * API du système de réservation NordCharge (Netlify Functions + Netlify Blobs) — multi-agences
 *
 * Public :  GET  /api/config[?agence=id]   POST /api/chercher   POST /api/reserver
 * Agenda :  GET  /api/agenda.ics?cle=…[&agence=id]
 * Admin  :  GET  /api/admin   POST /api/admin/params | statut | indispos | ajouter
 *           (en-tête x-admin = variable d'environnement ADMIN_PASSWORD)
 *
 * Chaque agence a son adresse, son rayon d'intervention et son propre planning.
 * Le client est rattaché automatiquement à l'agence la plus proche qui couvre son adresse.
 *
 * Variables d'environnement :
 *   ADMIN_PASSWORD   obligatoire : mot de passe de la page /admin
 *   SMTP_USER        e-mails   : adresse qui envoie, ex. direction@nord-charge.fr (OVH)
 *   SMTP_PASSWORD    e-mails   : mot de passe de cette boîte mail
 *   SMTP_HOST        optionnel : serveur d'envoi (défaut ssl0.ovh.net, port 465)
 *   RESEND_API_KEY   optionnel   : autre moyen d'envoi (resend.com)
 *   EMAIL_FROM       optionnel   : ex. "NordCharge <rdv@mondomaine.fr>"
 *   EMAIL_ADMIN      optionnel   : adresse prévenue à chaque réservation (si l'agence n'a pas d'email)
 */
import { getStore } from '@netlify/blobs';
import { createHash, timingSafeEqual, randomBytes } from 'node:crypto';
import nodemailer from 'nodemailer';

export const config = { path: '/api/*' };

const TZ = 'Europe/Paris';
const STATUTS = ['Confirmée', 'Annulée', 'Terminée'];

const CRENEAUX_DEFAUT = [
  { id: 'matin', nom: 'Matin', horaire: '8h00 – 12h00', cap: 2 },
  { id: 'aprem', nom: 'Après-midi', horaire: '13h30 – 17h30', cap: 2 },
];
const AGENCE_DEFAUT = {
  id: 'agence', nom: 'Agence', adresse: '', lat: null, lng: null,
  rayon: 0,              // secteur : km à vol d'oiseau autour de l'agence (0 = pas de limite → agence la plus proche)
  telephone: '', email: '',
  kmMax: 50,             // km max entre deux rendez-vous du même jour (0 = pas de limite)
  mode: 'route',         // 'route' = km par la route, 'vol' = vol d'oiseau
  jours: [1, 2, 3, 4, 5],// 1 = lundi … 7 = dimanche
  delai: 2, horizon: 45,
  creneaux: CRENEAUX_DEFAUT,
};
const DEFAUT = {
  entreprise: 'NordCharge',
  agences: [
    { ...AGENCE_DEFAUT, id: 'arras', nom: 'Arras', adresse: 'Arras' },
    { ...AGENCE_DEFAUT, id: 'guines', nom: 'Guînes', adresse: 'Guînes', kmMax: 35, creneaux: CRENEAUX_DEFAUT.map(c => ({ ...c, cap: 1 })) },
  ],
};

/* ---------------- Stockage ---------------- */

const store = () => getStore({ name: 'reservations', consistency: 'strong' });

async function lire(cle, defaut) {
  const r = await store().getWithMetadata(cle, { type: 'json' });
  return r && r.data != null ? { data: r.data, etag: r.etag } : { data: structuredClone(defaut), etag: null };
}

/** Écriture conditionnelle : échoue si quelqu'un a écrit entre-temps (anti double réservation). */
async function ecrireSi(cle, data, etag) {
  const r = await store().setJSON(cle, data, etag ? { onlyIfMatch: etag } : { onlyIfNew: true });
  return !!(r && r.modified !== false);
}

/** Lit les réglages ; convertit l'ancien format (une seule agence) si besoin. */
async function params() {
  const { data } = await lire('params', {});
  let P;
  if (Array.isArray(data.agences) && data.agences.length) {
    P = { entreprise: data.entreprise || DEFAUT.entreprise, agences: data.agences.map(a => ({ ...AGENCE_DEFAUT, ...a })), regle50: !!data.regle50, places0712: !!data.places0712, km0712: !!data.km0712, fix0712b: !!data.fix0712b };
  } else if (data.creneaux) { // ancien format : devient l'agence d'Arras
    const arras = { ...AGENCE_DEFAUT, id: 'arras', nom: 'Arras', adresse: data.depot || 'Arras', rayon: data.kmDepot || 50,
      telephone: data.telephone || '', kmMax: data.kmMax ?? 40, mode: data.mode || 'route', jours: data.jours || [1, 2, 3, 4, 5],
      delai: data.delai ?? 2, horizon: data.horizon ?? 45, creneaux: data.creneaux };
    P = { entreprise: data.entreprise || DEFAUT.entreprise, agences: [arras, { ...structuredClone(DEFAUT.agences[1]), creneaux: data.creneaux }] };
  } else {
    P = structuredClone(DEFAUT);
  }
  if (!data.regle50) { // demande du 07/12 : 50 km entre rendez-vous, pas de limite autour des agences
    P.agences.forEach(a => { a.kmMax = 50; a.rayon = 0; });
    P.regle50 = true;
    if (data.agences || data.creneaux) await store().setJSON('params', P);
  }
  if (!data.km0712) { // demande du 07/12 : Guînes 35 km max entre rendez-vous
    const g = P.agences.find(x => x.id === 'guines');
    if (g) g.kmMax = 35;
    P.km0712 = true;
    if (data.places0712) await store().setJSON('params', P);
  }
  if (!data.places0712) { // demande du 07/12 : Arras 2 + 2, Guînes 1 + 1
    const fixer = (id, cap) => { const a = P.agences.find(x => x.id === id); if (a) a.creneaux = a.creneaux.map(c => ({ ...c, cap })); };
    fixer('arras', 2); fixer('guines', 1);
    P.places0712 = true;
    await store().setJSON('params', P);
  }
  if (!data.fix0712b) { // remise des bons réglages (écrasés par une page admin restée ouverte)
    const fixer = (id, km, cap) => { const a = P.agences.find(x => x.id === id); if (a) { a.kmMax = km; a.delai = 8; a.creneaux = a.creneaux.map(c => ({ ...c, cap })); } };
    fixer('arras', 50, 2); fixer('guines', 35, 1);
    P.fix0712b = true;
    await store().setJSON('params', P);
  }
  for (const a of P.agences) {
    if ((a.lat == null || a.lng == null) && a.adresse) {
      const g = await geocoder(a.adresse).catch(() => null);
      if (g) { a.lat = g.lat; a.lng = g.lng; }
    }
  }
  return P;
}

const agenceDe = (P, id) => P.agences.find(a => a.id === id) || null;
const agenceResa = (P, r) => r.agence || P.agences[0].id; // anciennes réservations : 1re agence

/* ---------------- Utilitaires ---------------- */

const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const txt = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const sha = s => createHash('sha256').update(s).digest();

function estAdmin(req) {
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw) return false;
  return timingSafeEqual(sha(req.headers.get('x-admin') || ''), sha(pw));
}
const cleIcs = () => sha('ics:' + (process.env.ADMIN_PASSWORD || '')).toString('hex').slice(0, 32);

const aujourdhui = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

function datesAutorisees(A) {
  const [y, m, d] = aujourdhui().split('-').map(Number);
  const out = [];
  for (let i = A.delai; i <= A.horizon; i++) {
    const t = new Date(Date.UTC(y, m - 1, d + i));
    const u = ((t.getUTCDay() + 6) % 7) + 1;
    if (A.jours.includes(u)) out.push(t.toISOString().slice(0, 10));
  }
  return out;
}

/* ---------------- Géocodage & distances ---------------- */

const memoGeo = new Map();

/** Géocodage gratuit de l'IGN (Base Adresse Nationale), France uniquement. */
async function geocoder(adresse) {
  const k = adresse.toLowerCase().replace(/\s+/g, ' ').trim();
  if (memoGeo.has(k)) return memoGeo.get(k);
  const r = await fetch('https://data.geopf.fr/geocodage/search?limit=1&q=' + encodeURIComponent(k),
    { signal: AbortSignal.timeout(7000) });
  if (!r.ok) throw new Error('Géocodage indisponible (' + r.status + ')');
  const f = (await r.json()).features?.[0];
  if (!f || f.properties.score < 0.4) return null;
  const o = {
    adresse: f.properties.label, lng: f.geometry.coordinates[0], lat: f.geometry.coordinates[1],
    precise: f.properties.type === 'housenumber',
  };
  memoGeo.set(k, o);
  return o;
}

function volOiseau(a, b) {
  const t = x => x * Math.PI / 180;
  const h = Math.sin(t(b.lat - a.lat) / 2) ** 2 +
    Math.cos(t(a.lat)) * Math.cos(t(b.lat)) * Math.sin(t(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/**
 * Km depuis `point` vers chaque cible. En mode route, une seule requête OSRM
 * pour toutes les cibles proches ; les cibles déjà trop loin à vol d'oiseau sont ignorées.
 * En cas de panne : vol d'oiseau × 1,3.
 */
async function distancesDepuis(point, cibles, mode, limite) {
  const km = cibles.map(c => volOiseau(point, c));
  if (mode === 'vol') return km;
  const idx = km.map((v, i) => (v <= limite ? i : -1)).filter(i => i >= 0);
  if (!idx.length) return km;
  try {
    const coords = [point, ...idx.map(i => cibles[i])]
      .map(p => (+p.lng).toFixed(5) + ',' + (+p.lat).toFixed(5)).join(';');
    const r = await fetch('https://router.project-osrm.org/table/v1/driving/' + coords + '?sources=0&annotations=distance',
      { signal: AbortSignal.timeout(6000) });
    const j = await r.json();
    if (j.code !== 'Ok') throw new Error(j.code);
    idx.forEach((i, n) => { const d = j.distances[0][n + 1]; km[i] = d == null ? km[i] * 1.3 : d / 1000; });
  } catch (e) {
    console.warn('Itinéraire indisponible, estimation :', e.message);
    idx.forEach(i => { km[i] *= 1.3; });
  }
  return km;
}

/**
 * Agence qui prend le client : la plus proche de son adresse (parmi celles dont la distance max
 * client ↔ agence est respectée). null = hors secteur.
 */
function choisirAgence(point, P, prefere) {
  const couvre = P.agences.map(a => {
    if (a.lat == null || a.lng == null) return { a, km: Infinity, ok: !(a.rayon > 0) };
    const km = volOiseau(point, a);
    return { a, km, ok: !(a.rayon > 0) || km <= a.rayon };
  }).filter(x => x.ok).sort((x, y) => x.km - y.km);
  if (!couvre.length) return null;
  // Toujours l'agence la plus proche, quel que soit le lien reçu ; le lien ne départage qu'en cas d'égalité.
  const best = couvre[0];
  const pref = couvre.find(x => x.a.id === prefere);
  return (pref && pref.km - best.km < 0.5 ? pref : best).a;
}

const memoKm = new Map();
/** Plus grande distance par la route entre des points (une seule requête OSRM). */
async function kmMaxEntre(pts) {
  const k = pts.map(p => (+p.lng).toFixed(4) + ',' + (+p.lat).toFixed(4)).sort().join(';');
  if (memoKm.has(k)) return memoKm.get(k);
  let max = 0;
  for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) max = Math.max(max, volOiseau(pts[i], pts[j]) * 1.3);
  try {
    const r = await fetch('https://router.project-osrm.org/table/v1/driving/' + k + '?annotations=distance', { signal: AbortSignal.timeout(6000) });
    const j = await r.json();
    if (j.code === 'Ok') max = Math.max(...j.distances.flat().filter(x => x != null)) / 1000;
  } catch (e) { console.warn('Itinéraire indisponible, estimation :', e.message); }
  memoKm.set(k, max);
  return max;
}

/* ---------------- Règles de disponibilité ---------------- */

/** resasDuJour : réservations actives du jour pour l'agence, chacune avec .km = distance au client. */
function etatJour(A, iso, resasDuJour, indispos) {
  const proche = !(A.kmMax > 0) || resasDuJour.every(r => r.km <= A.kmMax);
  const out = {};
  A.creneaux.forEach(c => {
    const bloque = indispos.some(x => x.date === iso && (!x.agence || x.agence === A.id) && (x.creneau === 'tous' || x.creneau === c.id));
    const pris = resasDuJour.filter(r => r.creneau === c.id).length;
    out[c.id] = proche && !bloque && pris < c.cap;
  });
  return out;
}

async function avecDistances(point, resas, A) {
  const avecPos = resas.filter(r => r.lat != null && r.lng != null);
  if (!(A.kmMax > 0) || !avecPos.length) return resas.map(r => ({ ...r, km: 0 }));
  const km = await distancesDepuis(point, avecPos, A.mode, A.kmMax);
  return resas.map(r => { const i = avecPos.indexOf(r); return { ...r, km: i < 0 ? 0 : km[i] }; });
}

const actives = (P, resas, A, filtre) => resas.filter(r => r.statut !== 'Annulée' && agenceResa(P, r) === A.id && filtre(r));
const publicCreneaux = A => A.creneaux.map(c => ({ id: c.id, nom: c.nom, horaire: c.horaire }));
const publicAgence = A => ({ id: A.id, nom: A.nom, telephone: A.telephone });

/* ---------------- Routes publiques ---------------- */

async function routeChercher(body) {
  const adresse = txt(body.adresse, 300);
  if (adresse.length < 6) return { ok: false, message: 'Merci d’indiquer une adresse complète.' };
  const P = await params();
  const point = await geocoder(adresse);
  if (!point) return { ok: false, message: 'Adresse introuvable. Vérifiez le numéro, la rue, le code postal et la ville.' };
  const A = choisirAgence(point, P, txt(body.agence, 40));
  if (!A) {
    return { ok: true, adresse: point.adresse, precise: point.precise, horsZone: true, jours: [], creneaux: [],
      agence: null, telephones: P.agences.filter(a => a.telephone).map(publicAgence) };
  }
  const dates = datesAutorisees(A);
  const ens = new Set(dates);
  const { data: resas } = await lire('resas', []);
  const duSecteur = await avecDistances(point, actives(P, resas, A, r => ens.has(r.date)), A);
  const { data: indispos } = await lire('indispos', []);
  const jours = [];
  dates.forEach(iso => {
    const etat = etatJour(A, iso, duSecteur.filter(r => r.date === iso), indispos);
    if (Object.values(etat).some(Boolean)) jours.push({ date: iso, dispo: etat });
  });
  return { ok: true, adresse: point.adresse, precise: point.precise, horsZone: false,
    agence: publicAgence(A), creneaux: publicCreneaux(A), jours };
}

async function routeReserver(body) {
  const f = body.form || {};
  const nom = txt(f.nom, 120), tel = txt(f.tel, 40), email = txt(f.email, 120);
  const remarques = txt(f.remarques, 600), adresse = txt(f.adresse, 300);
  const date = String(f.date || ''), creneauId = String(f.creneau || '');
  if (!nom || !tel || !adresse || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { ok: false, message: 'Merci de remplir le nom, le téléphone et l’adresse.' };
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, message: 'L’adresse email ne semble pas valide.' };

  const P = await params();
  const point = await geocoder(adresse);
  if (!point) return { ok: false, message: 'Adresse introuvable.' };
  const A = choisirAgence(point, P, txt(f.agence, 40));
  if (!A) return { ok: false, message: 'Adresse hors de nos secteurs d’intervention.' };
  if (f.agence && A.id !== f.agence) return { ok: false, message: 'Le secteur a changé, merci de choisir à nouveau un créneau.', reprendre: true };
  const creneau = A.creneaux.find(c => c.id === creneauId);
  if (!creneau) return { ok: false, message: 'Créneau inconnu.', reprendre: true };
  if (!datesAutorisees(A).includes(date)) return { ok: false, message: 'Cette date n’est plus réservable.', reprendre: true };
  const { data: indispos } = await lire('indispos', []);

  for (let essai = 0; essai < 4; essai++) {
    const { data: resas, etag } = await lire('resas', []);
    const duJour = await avecDistances(point, actives(P, resas, A, r => r.date === date), A);
    if (!etatJour(A, date, duJour, indispos)[creneau.id]) {
      return { ok: false, message: 'Ce créneau vient d’être pris. Merci d’en choisir un autre.', reprendre: true };
    }
    const r = nouvelleResa({ agence: A.id, date, creneau, nom, tel, email, remarques, point, adresse });
    resas.push(r);
    if (await ecrireSi('resas', resas, etag)) {
      await notifier(P, A, r).catch(e => console.warn('Email :', e.message));
      return { ok: true, ref: r.ref, date, creneau: creneau.nom, horaire: creneau.horaire, adresse: r.adresse,
        email: !!email, agence: publicAgence(A) };
    }
  }
  return { ok: false, message: 'Le service est très sollicité, réessayez dans un instant.' };
}

function nouvelleResa({ agence, date, creneau, nom, tel, email, remarques, point, adresse, parAdmin }) {
  return {
    id: randomBytes(8).toString('hex'),
    ref: 'R' + date.replace(/-/g, '').slice(2) + '-' + randomBytes(3).toString('hex').toUpperCase(),
    agence, date, creneau: creneau.id, creneauNom: creneau.nom, horaire: creneau.horaire,
    nom, tel, email, adresse: point ? point.adresse : adresse,
    lat: point ? point.lat : null, lng: point ? point.lng : null, remarques,
    statut: 'Confirmée', creeLe: new Date().toISOString(), ...(parAdmin ? { parAdmin: true } : {}),
  };
}

/* ---------------- Emails (optionnels, via Resend) ---------------- */

const emailsActifs = () => !!(process.env.SMTP_PASSWORD || process.env.RESEND_API_KEY);
const adresseAdmin = () => process.env.EMAIL_ADMIN || process.env.SMTP_USER || '';
let transport = null;

async function envoyer(to, subject, text, { replyTo } = {}) {
  if (!to) return;
  if (process.env.SMTP_PASSWORD) {
    const user = process.env.SMTP_USER || process.env.EMAIL_ADMIN;
    transport = transport || nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'ssl0.ovh.net', port: Number(process.env.SMTP_PORT || 465),
      secure: Number(process.env.SMTP_PORT || 465) === 465,
      auth: { user, pass: process.env.SMTP_PASSWORD },
      connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 10000,
    });
    await transport.sendMail({ from: { name: process.env.EMAIL_NOM || 'NordCharge', address: user }, to, subject, text, replyTo: replyTo || user });
    return;
  }
  const key = process.env.RESEND_API_KEY;
  if (!key) return;
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ from: process.env.EMAIL_FROM || 'Réservations <onboarding@resend.dev>', to: [to], subject, text, ...(replyTo ? { reply_to: replyTo } : {}) }),
    signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) throw new Error('Resend ' + r.status + ' ' + (await r.text()).slice(0, 200));
}

async function notifier(P, A, r) {
  const jour = r.date.split('-').reverse().join('/');
  const lignes = [
    'Agence : ' + A.nom, 'Référence : ' + r.ref, 'Date : ' + jour + ' – ' + r.creneauNom + ' (' + r.horaire + ')',
    'Client : ' + r.nom, 'Téléphone : ' + r.tel, 'Email : ' + (r.email || '—'),
    'Adresse : ' + r.adresse, 'Remarques : ' + (r.remarques || '—'),
  ].join('\n');
  await Promise.all([...new Set([adresseAdmin(), A.email].filter(Boolean))].map(to => envoyer(to, '[' + A.nom + '] Nouvelle pose de borne : ' + jour + ' ' + r.creneauNom + ' – ' + r.nom, lignes, { replyTo: r.email || undefined })));
  if (r.email) {
    await envoyer(r.email, 'Confirmation de la pose de votre borne – ' + P.entreprise,
      'Bonjour ' + r.nom + ',\n\nLe rendez-vous pour la pose de votre borne est confirmé :\n\n' +
      jour + ', ' + r.creneauNom.toLowerCase() + ' (' + r.horaire + ')\n' + r.adresse + '\n\nRéférence : ' + r.ref + '\n' +
      'Agence : ' + P.entreprise + ' ' + A.nom + '\n\n' +
      (A.telephone ? 'Pour toute modification, appelez-nous au ' + A.telephone + ' ou répondez simplement à cet e-mail.\n\n' : 'Pour toute modification, répondez simplement à cet e-mail.\n\n') + 'À bientôt,\n' + P.entreprise + ' ' + A.nom, { replyTo: A.email || adresseAdmin() || undefined });
  }
}

/* ---------------- Agenda (.ics) ---------------- */

function heures(horaire) {
  const m = [...String(horaire).matchAll(/(\d{1,2})\s*[h:]\s*(\d{2})?/gi)];
  if (m.length < 2) return null;
  const f = x => String(+x[1]).padStart(2, '0') + String(+(x[2] || 0)).padStart(2, '0') + '00';
  return [f(m[0]), f(m[1])];
}

function ics(P, resas, A) {
  const esc = s => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
  const plier = l => { const out = []; while (l.length > 73) { out.push(l.slice(0, 73)); l = ' ' + l.slice(73); } out.push(l); return out.join('\r\n'); };
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const nomAg = r => (agenceDe(P, agenceResa(P, r)) || {}).nom || '';
  const ev = resas.filter(r => r.statut !== 'Annulée' && (!A || agenceResa(P, r) === A.id)).map(r => {
    const d = r.date.replace(/-/g, ''), h = heures(r.horaire);
    const quand = h ? ['DTSTART;TZID=' + TZ + ':' + d + 'T' + h[0], 'DTEND;TZID=' + TZ + ':' + d + 'T' + h[1]]
      : ['DTSTART;VALUE=DATE:' + d];
    return ['BEGIN:VEVENT', 'UID:' + r.id + '@reservations', 'DTSTAMP:' + stamp, ...quand,
      'SUMMARY:' + esc((A ? '' : '[' + nomAg(r) + '] ') + 'Pose borne – ' + r.nom), 'LOCATION:' + esc(r.adresse),
      'DESCRIPTION:' + esc('Agence : ' + nomAg(r) + '\nTél : ' + r.tel + '\nEmail : ' + (r.email || '—') + '\nRéf : ' + r.ref + '\n' + (r.remarques || '')),
      'END:VEVENT'];
  }).flat();
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Reservations//FR', 'CALSCALE:GREGORIAN',
    'X-WR-CALNAME:' + esc('Poses – ' + P.entreprise + (A ? ' ' + A.nom : '')), ...ev, 'END:VCALENDAR'].map(plier).join('\r\n');
}

/* ---------------- Administration ---------------- */

const slug = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);

async function nettoyerParams(p, ancien) {
  const n = (v, min, max, d) => { const x = Number(v); return Number.isFinite(x) ? Math.min(max, Math.max(min, x)) : d; };
  const agences = [];
  const ids = new Set();
  for (const [k, a] of (Array.isArray(p.agences) ? p.agences : []).slice(0, 10).entries()) {
    const creneaux = (Array.isArray(a.creneaux) ? a.creneaux : []).slice(0, 8).map((c, i) => ({
      id: slug(c.id || c.nom) || 'c' + (i + 1), nom: txt(c.nom, 40) || 'Créneau ' + (i + 1),
      horaire: txt(c.horaire, 40), cap: Math.round(n(c.cap, 0, 20, 1)),
    }));
    const cids = new Set();
    creneaux.forEach((c, i) => { while (cids.has(c.id)) c.id += i; cids.add(c.id); });
    let id = slug(a.id || a.nom) || 'agence' + (k + 1);
    while (ids.has(id)) id += k;
    ids.add(id);
    const adresse = txt(a.adresse, 300);
    const avant = (ancien.agences || []).find(x => x.id === id);
    let lat = null, lng = null;
    if (avant && avant.adresse === adresse && avant.lat != null) { lat = avant.lat; lng = avant.lng; }
    else if (adresse) { const g = await geocoder(adresse).catch(() => null); if (g) { lat = g.lat; lng = g.lng; } }
    agences.push({
      id, nom: txt(a.nom, 60) || 'Agence ' + (k + 1), adresse, lat, lng,
      rayon: n(a.rayon, 0, 1000, 0), telephone: txt(a.telephone, 30), email: txt(a.email, 120),
      kmMax: n(a.kmMax, 0, 1000, 50), mode: a.mode === 'vol' ? 'vol' : 'route',
      jours: (Array.isArray(a.jours) ? a.jours : []).map(Number).filter(x => x >= 1 && x <= 7),
      delai: Math.round(n(a.delai, 0, 60, 2)), horizon: Math.round(n(a.horizon, 1, 365, 45)),
      creneaux: creneaux.length ? creneaux : CRENEAUX_DEFAUT,
    });
  }
  return { entreprise: txt(p.entreprise, 80) || DEFAUT.entreprise, agences: agences.length ? agences : ancien.agences, regle50: true, places0712: true, km0712: true, fix0712b: true };
}

/** Contrôles avant un ajout ou une modification par l'admin (null = tout est bon). */
async function verifierAdmin(P, A, point, resas, date, creneau, sauf, controlerAgence) {
  if (controlerAgence && point) {
    const bonne = choisirAgence(point, P, A.id);
    if (bonne && bonne.id !== A.id) {
      return { ok: false, peutForcer: true, bonneAgence: { id: bonne.id, nom: bonne.nom },
        message: 'Cette adresse est plus proche de l’agence ' + bonne.nom + ' que de l’agence ' + A.nom + '.' };
    }
  }
  const { data: indispos } = await lire('indispos', []);
  const duJour = point ? await avecDistances(point, actives(P, resas, A, r => r.date === date && r.id !== sauf), A)
    : actives(P, resas, A, r => r.date === date && r.id !== sauf).map(r => ({ ...r, km: 0 }));
  if (!etatJour(A, date, duJour, indispos)[creneau.id]) {
    return { ok: false, peutForcer: true, message: 'Ce créneau est complet, bloqué, ou trop loin des autres poses de ce jour à l’agence ' + A.nom + ' (règle des ' + A.kmMax + ' km).' };
  }
  return null;
}

async function routeAdmin(route, req, origin) {
  if (route === 'admin' && req.method === 'GET') {
    const [P, { data: resas }, { data: indispos }] = await Promise.all([params(), lire('resas', []), lire('indispos', [])]);
    resas.forEach(r => { r.agence = agenceResa(P, r); });
    indispos.forEach(x => { if (!x.agence) x.agence = P.agences[0].id; });
    resas.sort((a, b) => (a.date + a.creneau).localeCompare(b.date + b.creneau));
    return { ok: true, params: P, resas, indispos, ics: origin + '/api/agenda.ics?cle=' + cleIcs(), emails: emailsActifs(), emailAdmin: adresseAdmin() };
  }
  const body = await req.json().catch(() => ({}));
  if (route === 'admin/params') {
    const actuel = await params();
    let brut = body.params || {};
    if (body.agence) { // n'enregistre que l'agence modifiée, sur la base des réglages actuels
      brut = { entreprise: body.entreprise || actuel.entreprise,
        agences: actuel.agences.map(a => a.id === body.agence.id ? body.agence : a) };
    }
    const P = await nettoyerParams(brut, actuel);
    await store().setJSON('params', P);
    const sansAdresse = P.agences.filter(a => a.adresse && a.lat == null).map(a => a.nom);
    return { ok: true, params: P, avertissement: sansAdresse.length ? 'Adresse introuvable pour : ' + sansAdresse.join(', ') + '. Vérifiez-la.' : '' };
  }
  if (route === 'admin/statut') {
    if (!STATUTS.includes(body.statut)) return { ok: false, message: 'Statut inconnu.' };
    for (let essai = 0; essai < 4; essai++) {
      const { data: resas, etag } = await lire('resas', []);
      const r = resas.find(x => x.id === body.id);
      if (!r) return { ok: false, message: 'Réservation introuvable.' };
      r.statut = body.statut;
      if (await ecrireSi('resas', resas, etag)) return { ok: true };
    }
    return { ok: false, message: 'Réessayez dans un instant.' };
  }
  if (route === 'admin/indispos') {
    const liste = (Array.isArray(body.indispos) ? body.indispos : []).slice(0, 1000)
      .filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x.date))
      .map(x => ({ date: x.date, agence: txt(x.agence, 40), creneau: txt(x.creneau, 24) || 'tous', motif: txt(x.motif, 80) }));
    await store().setJSON('indispos', liste);
    return { ok: true, indispos: liste };
  }
  if (route === 'admin/envoyer-lien') {
    const to = txt(body.email, 120), message = String(body.message || '').slice(0, 4000).trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return { ok: false, message: 'L’adresse e-mail du client ne semble pas valide.' };
    if (!message) return { ok: false, message: 'Le message est vide.' };
    if (!emailsActifs()) return { ok: false, message: 'Envoi d’e-mails non configuré dans Netlify.' };
    const P = await params();
    const A = agenceDe(P, body.agence) || P.agences[0];
    try {
      await envoyer(to, txt(body.sujet, 150) || 'Réservez la pose de votre borne – ' + P.entreprise, message, { replyTo: A.email || adresseAdmin() || undefined });
      return { ok: true, message: 'E-mail envoyé à ' + to + '.' };
    } catch (e) {
      return { ok: false, message: 'Échec de l’envoi : ' + String(e.message || e).slice(0, 200) };
    }
  }
  if (route === 'admin/test-email') {
    if (!emailsActifs()) return { ok: false, message: 'Envoi d’e-mails non configuré (SMTP_USER et SMTP_PASSWORD manquants dans Netlify).' };
    try {
      await envoyer(adresseAdmin(), 'Test – réservations NordCharge', 'Ceci est un e-mail de test envoyé par votre système de réservation.\nSi vous le recevez, les confirmations fonctionnent.');
      return { ok: true, message: 'E-mail de test envoyé à ' + adresseAdmin() + '. Vérifiez votre boîte (et les indésirables).' };
    } catch (e) {
      return { ok: false, message: 'Échec de l’envoi : ' + String(e.message || e).slice(0, 200) };
    }
  }
  if (route === 'admin/km') {
    // { agence, dates: [...] } → { 'AAAA-MM-JJ': km max par la route entre les poses du jour }
    const P = await params();
    const A = agenceDe(P, body.agence) || P.agences[0];
    const { data: resas } = await lire('resas', []);
    const dates = (Array.isArray(body.dates) ? body.dates : []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 21);
    const out = {};
    for (const d of dates) {
      const pts = actives(P, resas, A, r => r.date === d).filter(r => r.lat != null && r.lng != null);
      if (pts.length < 2) continue;
      out[d] = Math.round(await kmMaxEntre(pts));
    }
    return { ok: true, km: out };
  }
  if (route === 'admin/modifier') {
    const f = body.form || {};
    const P = await params();
    const A = agenceDe(P, f.agence);
    const creneau = A && A.creneaux.find(c => c.id === f.creneau);
    const date = String(f.date || ''), nom = txt(f.nom, 120), adresseSaisie = txt(f.adresse, 300);
    if (!A || !nom || !adresseSaisie || !creneau || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return { ok: false, message: 'Remplissez au moins le nom, l’adresse, la date et le créneau.' };
    }
    for (let essai = 0; essai < 4; essai++) {
      const { data: resas, etag } = await lire('resas', []);
      const r = resas.find(x => x.id === body.id);
      if (!r) return { ok: false, message: 'Rendez-vous introuvable.' };
      let point = r.lat != null && adresseSaisie === r.adresse ? { adresse: r.adresse, lat: r.lat, lng: r.lng } : null;
      if (!point) point = await geocoder(adresseSaisie).catch(() => null);
      if (!body.forcer) {
        const v = await verifierAdmin(P, A, point, resas, date, creneau, r.id, !body.agenceOk);
        if (v) return v;
      }
      const avant = { date: r.date, creneau: r.creneau };
      Object.assign(r, {
        agence: A.id, date, creneau: creneau.id, creneauNom: creneau.nom, horaire: creneau.horaire,
        nom, tel: txt(f.tel, 40), email: txt(f.email, 120), remarques: txt(f.remarques, 600),
        adresse: point ? point.adresse : adresseSaisie, lat: point ? point.lat : null, lng: point ? point.lng : null,
        modifieLe: new Date().toISOString(),
      });
      if (await ecrireSi('resas', resas, etag)) {
        let info = '';
        if (body.prevenir && r.email && (avant.date !== r.date || avant.creneau !== r.creneau)) {
          const jour = r.date.split('-').reverse().join('/');
          try {
            await envoyer(r.email, 'Modification de votre rendez-vous – ' + P.entreprise,
              'Bonjour ' + r.nom + ',\n\nVotre rendez-vous pour la pose de votre borne a été déplacé :\n\n' +
              jour + ', ' + r.creneauNom.toLowerCase() + ' (' + r.horaire + ')\n' + r.adresse + '\n\nRéférence : ' + r.ref + '\n\n' +
              (A.telephone ? 'Une question ? Appelez-nous au ' + A.telephone + ' ou répondez à cet e-mail.\n\n' : 'Une question ? Répondez simplement à cet e-mail.\n\n') +
              'À bientôt,\n' + P.entreprise + ' ' + A.nom, { replyTo: A.email || adresseAdmin() || undefined });
            info = ' Le client a été prévenu par e-mail.';
          } catch (e) { info = ' (E-mail au client non envoyé : ' + String(e.message || e).slice(0, 120) + ')'; }
        }
        return { ok: true, resa: r, message: 'Rendez-vous modifié.' + info };
      }
    }
    return { ok: false, message: 'Réessayez dans un instant.' };
  }
  if (route === 'admin/ajouter') {
    const f = body.form || {};
    const nom = txt(f.nom, 120), tel = txt(f.tel, 40), email = txt(f.email, 120);
    const remarques = txt(f.remarques, 600), adresseSaisie = txt(f.adresse, 300);
    const date = String(f.date || ''), P = await params();
    const A = agenceDe(P, f.agence);
    const creneau = A && A.creneaux.find(c => c.id === f.creneau);
    if (!A || !nom || !adresseSaisie || !creneau || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return { ok: false, message: 'Remplissez au moins le nom, l’adresse, la date et le créneau.' };
    }
    const point = await geocoder(adresseSaisie).catch(() => null);
    for (let essai = 0; essai < 4; essai++) {
      const { data: resas, etag } = await lire('resas', []);
      if (!body.forcer) {
        const v = await verifierAdmin(P, A, point, resas, date, creneau, null, !body.agenceOk);
        if (v) return v;
      }
      const r = nouvelleResa({ agence: A.id, date, creneau, nom, tel, email, remarques, point, adresse: adresseSaisie, parAdmin: true });
      resas.push(r);
      if (await ecrireSi('resas', resas, etag)) return { ok: true, resa: r, adresseTrouvee: !!point };
    }
    return { ok: false, message: 'Réessayez dans un instant.' };
  }
  return null;
}

/* ---------------- Point d'entrée ---------------- */

export default async (req) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/?/, '').replace(/\/+$/, '');
  try {
    if (route === 'config') {
      const P = await params();
      const A = agenceDe(P, url.searchParams.get('agence'));
      return json({ ok: true, entreprise: P.entreprise, agences: P.agences.map(publicAgence),
        agence: A ? publicAgence(A) : null, creneaux: publicCreneaux(A || P.agences[0]) });
    }
    if (route === 'chercher' && req.method === 'POST') return json(await routeChercher(await req.json()));
    if (route === 'reserver' && req.method === 'POST') return json(await routeReserver(await req.json()));
    if (route === 'agenda.ics') {
      if (!process.env.ADMIN_PASSWORD || url.searchParams.get('cle') !== cleIcs()) return new Response('Accès refusé', { status: 403 });
      const [P, { data: resas }] = await Promise.all([params(), lire('resas', [])]);
      const A = agenceDe(P, url.searchParams.get('agence'));
      return new Response(ics(P, resas, A), { headers: { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'no-store' } });
    }
    if (route.startsWith('admin')) {
      if (!process.env.ADMIN_PASSWORD) return json({ ok: false, message: 'Ajoutez la variable ADMIN_PASSWORD dans Netlify puis redéployez.' }, 500);
      if (!estAdmin(req)) return json({ ok: false, message: 'Mot de passe incorrect.' }, 401);
      const r = await routeAdmin(route, req, url.origin);
      if (r) return json(r);
    }
    return json({ ok: false, message: 'Introuvable.' }, 404);
  } catch (e) {
    console.error(e);
    return json({ ok: false, message: 'Un problème est survenu. Réessayez dans un instant.' }, 500);
  }
};
