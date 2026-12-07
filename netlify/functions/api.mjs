/**
 * API du système de réservation d'installations (Netlify Functions + Netlify Blobs)
 *
 * Public :  GET  /api/config        POST /api/chercher     POST /api/reserver
 * Agenda :  GET  /api/agenda.ics?cle=…   (abonnement Google Agenda / iPhone / Outlook)
 * Admin  :  GET  /api/admin         POST /api/admin/params
 *           POST /api/admin/statut  POST /api/admin/indispos
 *           (en-tête x-admin = variable d'environnement ADMIN_PASSWORD)
 *
 * Variables d'environnement (Netlify > Site configuration > Environment variables) :
 *   ADMIN_PASSWORD   obligatoire : mot de passe de la page /admin
 *   RESEND_API_KEY   optionnel   : pour envoyer les emails (resend.com, gratuit)
 *   EMAIL_FROM       optionnel   : ex. "Mon Entreprise <rdv@mondomaine.fr>"
 *   EMAIL_ADMIN      optionnel   : votre adresse, pour être prévenu de chaque réservation
 */
import { getStore } from '@netlify/blobs';
import { createHash, timingSafeEqual, randomBytes } from 'node:crypto';

export const config = { path: '/api/*' };

const TZ = 'Europe/Paris';
const STATUTS = ['Confirmée', 'Annulée', 'Terminée'];
const DEFAUT = {
  entreprise: 'NordCharge',
  telephone: '',
  kmMax: 40,             // km max entre deux installations du même jour (0 = pas de limite)
  mode: 'route',         // 'route' = km par la route, 'vol' = vol d'oiseau
  depot: '',             // adresse de départ (optionnel)
  kmDepot: 0,            // km max depuis le dépôt (0 = pas de limite)
  jours: [1, 2, 3, 4, 5],// 1 = lundi … 7 = dimanche
  delai: 2,              // jours avant la première date réservable
  horizon: 45,           // réservable jusqu'à J+45
  creneaux: [
    { id: 'matin', nom: 'Matin', horaire: '8h00 – 12h00', cap: 2 },
    { id: 'aprem', nom: 'Après-midi', horaire: '13h30 – 17h30', cap: 2 },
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

async function params() {
  const { data } = await lire('params', {});
  return { ...DEFAUT, ...data };
}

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

function datesAutorisees(P) {
  const [y, m, d] = aujourdhui().split('-').map(Number);
  const out = [];
  for (let i = P.delai; i <= P.horizon; i++) {
    const t = new Date(Date.UTC(y, m - 1, d + i));
    const u = ((t.getUTCDay() + 6) % 7) + 1;
    if (P.jours.includes(u)) out.push(t.toISOString().slice(0, 10));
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
 * pour toutes les cibles proches ; les cibles déjà trop loin à vol d'oiseau sont ignorées
 * (la route est toujours plus longue). En cas de panne : vol d'oiseau × 1,3.
 */
async function distancesDepuis(point, cibles, P, limite) {
  const km = cibles.map(c => volOiseau(point, c));
  if (P.mode === 'vol') return km;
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

async function dansZone(point, P) {
  if (!(P.kmDepot > 0) || !P.depot) return true;
  const d = await geocoder(P.depot).catch(() => null);
  if (!d) return true;
  const [km] = await distancesDepuis(d, [point], P, P.kmDepot);
  return km <= P.kmDepot;
}

/* ---------------- Règles de disponibilité ---------------- */

/** resasDuJour : réservations actives du jour, chacune avec .km = distance au client. */
function etatJour(P, iso, resasDuJour, indispos) {
  const proche = !(P.kmMax > 0) || resasDuJour.every(r => r.km <= P.kmMax);
  const out = {};
  P.creneaux.forEach(c => {
    const bloque = indispos.some(x => x.date === iso && (x.creneau === 'tous' || x.creneau === c.id));
    const pris = resasDuJour.filter(r => r.creneau === c.id).length;
    out[c.id] = proche && !bloque && pris < c.cap;
  });
  return out;
}

async function avecDistances(point, resas, P) {
  const avecPos = resas.filter(r => r.lat != null && r.lng != null);
  if (!(P.kmMax > 0) || !avecPos.length) return resas.map(r => ({ ...r, km: 0 }));
  const km = await distancesDepuis(point, avecPos, P, P.kmMax);
  return resas.map(r => { const i = avecPos.indexOf(r); return { ...r, km: i < 0 ? 0 : km[i] }; });
}

/* ---------------- Routes publiques ---------------- */

async function routeChercher(body) {
  const adresse = txt(body.adresse, 300);
  if (adresse.length < 6) return { ok: false, message: 'Merci d’indiquer une adresse complète.' };
  const P = await params();
  const point = await geocoder(adresse);
  if (!point) return { ok: false, message: 'Adresse introuvable. Vérifiez le numéro, la rue, le code postal et la ville.' };
  const base = { ok: true, adresse: point.adresse, precise: point.precise, creneaux: publicCreneaux(P) };
  if (!(await dansZone(point, P))) return { ...base, jours: [], horsZone: true };

  const dates = datesAutorisees(P);
  const ens = new Set(dates);
  const { data: resas } = await lire('resas', []);
  const actives = await avecDistances(point, resas.filter(r => r.statut !== 'Annulée' && ens.has(r.date)), P);
  const { data: indispos } = await lire('indispos', []);
  const jours = [];
  dates.forEach(iso => {
    const etat = etatJour(P, iso, actives.filter(r => r.date === iso), indispos);
    if (Object.values(etat).some(Boolean)) jours.push({ date: iso, dispo: etat });
  });
  return { ...base, jours, horsZone: false };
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
  const creneau = P.creneaux.find(c => c.id === creneauId);
  if (!creneau) return { ok: false, message: 'Créneau inconnu.', reprendre: true };
  if (!datesAutorisees(P).includes(date)) return { ok: false, message: 'Cette date n’est plus réservable.', reprendre: true };
  const point = await geocoder(adresse);
  if (!point || !(await dansZone(point, P))) return { ok: false, message: 'Adresse hors de notre zone d’intervention.' };
  const { data: indispos } = await lire('indispos', []);

  for (let essai = 0; essai < 4; essai++) {
    const { data: resas, etag } = await lire('resas', []);
    const duJour = await avecDistances(point, resas.filter(r => r.date === date && r.statut !== 'Annulée'), P);
    if (!etatJour(P, date, duJour, indispos)[creneau.id]) {
      return { ok: false, message: 'Ce créneau vient d’être pris. Merci d’en choisir un autre.', reprendre: true };
    }
    const r = {
      id: randomBytes(8).toString('hex'),
      ref: 'R' + date.replace(/-/g, '').slice(2) + '-' + randomBytes(3).toString('hex').toUpperCase(),
      date, creneau: creneau.id, creneauNom: creneau.nom, horaire: creneau.horaire,
      nom, tel, email, adresse: point.adresse, lat: point.lat, lng: point.lng, remarques,
      statut: 'Confirmée', creeLe: new Date().toISOString(),
    };
    resas.push(r);
    if (await ecrireSi('resas', resas, etag)) {
      await notifier(P, r).catch(e => console.warn('Email :', e.message));
      return { ok: true, ref: r.ref, date, creneau: creneau.nom, horaire: creneau.horaire, adresse: point.adresse, email: !!email };
    }
  }
  return { ok: false, message: 'Le service est très sollicité, réessayez dans un instant.' };
}

const publicCreneaux = P => P.creneaux.map(c => ({ id: c.id, nom: c.nom, horaire: c.horaire }));

/* ---------------- Emails (optionnels, via Resend) ---------------- */

async function envoyer(to, subject, text) {
  const key = process.env.RESEND_API_KEY;
  if (!key || !to) return;
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ from: process.env.EMAIL_FROM || 'Réservations <onboarding@resend.dev>', to: [to], subject, text }),
    signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) throw new Error('Resend ' + r.status + ' ' + (await r.text()).slice(0, 200));
}

async function notifier(P, r) {
  const jour = r.date.split('-').reverse().join('/');
  const lignes = [
    'Référence : ' + r.ref, 'Date : ' + jour + ' – ' + r.creneauNom + ' (' + r.horaire + ')',
    'Client : ' + r.nom, 'Téléphone : ' + r.tel, 'Email : ' + (r.email || '—'),
    'Adresse : ' + r.adresse, 'Remarques : ' + (r.remarques || '—'),
  ].join('\n');
  await envoyer(process.env.EMAIL_ADMIN, 'Nouvelle pose de borne : ' + jour + ' ' + r.creneauNom + ' – ' + r.nom, lignes);
  if (r.email) {
    await envoyer(r.email, 'Confirmation de la pose de votre borne – ' + P.entreprise,
      'Bonjour ' + r.nom + ',\n\nLe rendez-vous pour la pose de votre borne est confirmé :\n\n' +
      jour + ', ' + r.creneauNom.toLowerCase() + ' (' + r.horaire + ')\n' + r.adresse + '\n\nRéférence : ' + r.ref + '\n\n' +
      (P.telephone ? 'Pour toute modification, appelez-nous au ' + P.telephone + '.\n\n' : '') + 'À bientôt,\n' + P.entreprise);
  }
}

/* ---------------- Agenda (.ics) ---------------- */

function heures(horaire) {
  const m = [...String(horaire).matchAll(/(\d{1,2})\s*[h:]\s*(\d{2})?/gi)];
  if (m.length < 2) return null;
  const f = x => String(+x[1]).padStart(2, '0') + String(+(x[2] || 0)).padStart(2, '0') + '00';
  return [f(m[0]), f(m[1])];
}

function ics(P, resas) {
  const esc = s => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
  const plier = l => { const out = []; while (l.length > 73) { out.push(l.slice(0, 73)); l = ' ' + l.slice(73); } out.push(l); return out.join('\r\n'); };
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const ev = resas.filter(r => r.statut !== 'Annulée').map(r => {
    const d = r.date.replace(/-/g, ''), h = heures(r.horaire);
    const quand = h ? ['DTSTART;TZID=' + TZ + ':' + d + 'T' + h[0], 'DTEND;TZID=' + TZ + ':' + d + 'T' + h[1]]
      : ['DTSTART;VALUE=DATE:' + d];
    return ['BEGIN:VEVENT', 'UID:' + r.id + '@reservations', 'DTSTAMP:' + stamp, ...quand,
      'SUMMARY:' + esc('Pose borne – ' + r.nom), 'LOCATION:' + esc(r.adresse),
      'DESCRIPTION:' + esc('Tél : ' + r.tel + '\nEmail : ' + (r.email || '—') + '\nRéf : ' + r.ref + '\n' + (r.remarques || '')),
      'END:VEVENT'];
  }).flat();
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Reservations//FR', 'CALSCALE:GREGORIAN',
    'X-WR-CALNAME:' + esc('Poses – ' + P.entreprise), ...ev, 'END:VCALENDAR'].map(plier).join('\r\n');
}

/* ---------------- Administration ---------------- */

function nettoyerParams(p) {
  const n = (v, min, max, d) => { const x = Number(v); return Number.isFinite(x) ? Math.min(max, Math.max(min, x)) : d; };
  const creneaux = (Array.isArray(p.creneaux) ? p.creneaux : []).slice(0, 8).map((c, i) => ({
    id: txt(c.id, 24).replace(/[^a-z0-9-]/gi, '') || 'c' + (i + 1),
    nom: txt(c.nom, 40) || 'Créneau ' + (i + 1),
    horaire: txt(c.horaire, 40),
    cap: Math.round(n(c.cap, 0, 20, 1)),
  }));
  const ids = new Set();
  creneaux.forEach((c, i) => { while (ids.has(c.id)) c.id += i; ids.add(c.id); });
  return {
    entreprise: txt(p.entreprise, 80) || DEFAUT.entreprise,
    telephone: txt(p.telephone, 30),
    kmMax: n(p.kmMax, 0, 1000, 40),
    mode: p.mode === 'vol' ? 'vol' : 'route',
    depot: txt(p.depot, 300),
    kmDepot: n(p.kmDepot, 0, 2000, 0),
    jours: (Array.isArray(p.jours) ? p.jours : []).map(Number).filter(x => x >= 1 && x <= 7),
    delai: Math.round(n(p.delai, 0, 60, 2)),
    horizon: Math.round(n(p.horizon, 1, 365, 45)),
    creneaux: creneaux.length ? creneaux : DEFAUT.creneaux,
  };
}

async function routeAdmin(route, req, origin) {
  if (route === 'admin' && req.method === 'GET') {
    const [P, { data: resas }, { data: indispos }] = await Promise.all([params(), lire('resas', []), lire('indispos', [])]);
    resas.sort((a, b) => (a.date + a.creneau).localeCompare(b.date + b.creneau));
    return { ok: true, params: P, resas, indispos, ics: origin + '/api/agenda.ics?cle=' + cleIcs(), emails: !!process.env.RESEND_API_KEY };
  }
  const body = await req.json().catch(() => ({}));
  if (route === 'admin/params') {
    const P = nettoyerParams(body.params || {});
    await store().setJSON('params', P);
    return { ok: true, params: P };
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
    const liste = (Array.isArray(body.indispos) ? body.indispos : []).slice(0, 500)
      .filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x.date))
      .map(x => ({ date: x.date, creneau: txt(x.creneau, 24) || 'tous', motif: txt(x.motif, 80) }));
    await store().setJSON('indispos', liste);
    return { ok: true, indispos: liste };
  }
  if (route === 'admin/ajouter') {
    const f = body.form || {};
    const nom = txt(f.nom, 120), tel = txt(f.tel, 40), email = txt(f.email, 120);
    const remarques = txt(f.remarques, 600), adresseSaisie = txt(f.adresse, 300);
    const date = String(f.date || ''), P = await params();
    const creneau = P.creneaux.find(c => c.id === f.creneau);
    if (!nom || !adresseSaisie || !creneau || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return { ok: false, message: 'Remplissez au moins le nom, l’adresse, la date et le créneau.' };
    }
    const point = await geocoder(adresseSaisie).catch(() => null);
    for (let essai = 0; essai < 4; essai++) {
      const { data: resas, etag } = await lire('resas', []);
      if (!body.forcer) {
        const { data: indispos } = await lire('indispos', []);
        const duJour = point ? await avecDistances(point, resas.filter(r => r.date === date && r.statut !== 'Annulée'), P) : [];
        if (!etatJour(P, date, duJour, indispos)[creneau.id]) {
          return { ok: false, peutForcer: true, message: 'Ce créneau est complet, bloqué, ou trop loin des autres poses de ce jour (règle des ' + P.kmMax + ' km).' };
        }
      }
      const r = {
        id: randomBytes(8).toString('hex'),
        ref: 'R' + date.replace(/-/g, '').slice(2) + '-' + randomBytes(3).toString('hex').toUpperCase(),
        date, creneau: creneau.id, creneauNom: creneau.nom, horaire: creneau.horaire,
        nom, tel, email, adresse: point ? point.adresse : adresseSaisie, lat: point ? point.lat : null, lng: point ? point.lng : null,
        remarques, statut: 'Confirmée', creeLe: new Date().toISOString(), parAdmin: true,
      };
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
      return json({ ok: true, entreprise: P.entreprise, telephone: P.telephone, creneaux: publicCreneaux(P) });
    }
    if (route === 'chercher' && req.method === 'POST') return json(await routeChercher(await req.json()));
    if (route === 'reserver' && req.method === 'POST') return json(await routeReserver(await req.json()));
    if (route === 'agenda.ics') {
      if (!process.env.ADMIN_PASSWORD || url.searchParams.get('cle') !== cleIcs()) return new Response('Accès refusé', { status: 403 });
      const [P, { data: resas }] = await Promise.all([params(), lire('resas', [])]);
      return new Response(ics(P, resas), { headers: { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'no-store' } });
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
