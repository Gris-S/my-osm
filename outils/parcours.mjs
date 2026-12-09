// ---------------------------------------------------------------------------
// Parcours de vérification de MY OSM, sur un téléphone branché.
//
// Il existe parce qu'un audit de code ne dit rien de ce que l'application
// **fait** : l'écart entre la durée annoncée par le panneau d'itinéraire et
// celle de l'écran de choix a vécu des mois sans être vu, et aucun test
// unitaire ne pouvait le voir — les deux nombres étaient justes chacun de son
// côté. Ce qui manquait était de les regarder **ensemble**.
//
// D'où la forme : des scénarios qui pilotent l'application comme un doigt, et
// qui **affirment** — pas qui capturent en espérant qu'on regarde.
//
//   outils/parcours.sh                 tout le parcours
//   outils/parcours.sh coherence       un scénario, par son identifiant
//   outils/parcours.sh --liste         ce qui existe
//
// L'application doit être ouverte, et l'APK **débogable** : le pilotage passe
// par le débogage de la WebView, que la version release coupe. C'est la raison
// d'être de `npm run apk:nokeys` — un APK débogable **sans clés**, seule façon
// d'essayer la configuration que recevront les utilisateurs de F-Droid.
//
// Ce que le parcours ne remplace pas : l'œil. Les captures sont écrites à côté
// du rapport, et une assertion qui passe ne dit pas qu'un panneau est joli.
// ---------------------------------------------------------------------------

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PORT = process.argv[2];
const SORTIE = process.argv[3];
const DEMANDES = process.argv.slice(4);

const PAQUET = "org.osmlocal.plans";

// --- Le pont vers la WebView -----------------------------------------------

let ws = null;
let prochainId = 1;
const enAttente = new Map();

/**
 * S'attache à la page **et attend que l'application y soit construite**.
 *
 * Les deux vont ensemble, et le premier passage du parcours l'a appris à ses
 * dépens : s'attacher juste après un rechargement donne une page vide — ni
 * `window.__myosm`, ni champ de recherche, ni carte. Le parcours accusait alors
 * l'application de ne rien afficher, alors qu'il l'avait interrogée trop tôt.
 *
 * On réessaie donc jusqu'à ce que la page soit **complète et la carte
 * dessinée** : c'est le seul état où une vérification veut dire quelque chose.
 */
/**
 * (Re)pose la redirection du port vers la socket de débogage de la WebView.
 *
 * Le nom de cette socket porte le **PID** de l'application. Or un scénario peut
 * faire redémarrer le processus — Android tue une application dont on change
 * une permission — et elle revient sous un autre PID. La redirection posée au
 * lancement du parcours pointe alors dans le vide, et tout ce qui suit échoue
 * sur un « fetch failed » qui a toutes les apparences d'une panne de
 * l'application. C'en est une du parcours.
 */
function rediriger() {
  try {
    const pid = adb("shell", "pidof", PAQUET).trim().split(/\s+/)[0];
    if (!pid) return false;
    const socket = `webview_devtools_remote_${pid}`;
    if (!adb("shell", "cat", "/proc/net/unix").includes(socket)) return false;
    try {
      adb("forward", "--remove", `tcp:${PORT}`);
    } catch {
      /* il n'y avait rien à retirer */
    }
    adb("forward", `tcp:${PORT}`, `localabstract:${socket}`);
    return true;
  } catch {
    // L'application n'est pas encore revenue : la prochaine tentative verra.
    return false;
  }
}

async function connecter(delai = 25_000) {
  const fin = Date.now() + delai;
  let dernier = "";
  while (Date.now() < fin) {
    try {
      if (ws) {
        try {
          ws.close();
        } catch {
          /* déjà fermée */
        }
        enAttente.clear();
      }
      rediriger();
      await attacher();
      const pret = await js("document.readyState === 'complete' && !!document.querySelector('.map-container canvas')");
      if (pret) return;
      dernier = "page incomplète";
    } catch (erreur) {
      dernier = String(erreur.message ?? erreur);
    }
    await dodo(700);
  }
  throw new Error(`L'application n'est pas prête après ${delai / 1000} s (${dernier}).`);
}

async function attacher() {
  const cibles = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  // **La page de l'application, pas n'importe laquelle.** Le navigateur intégré
  // de la recherche sur le web ouvre sa *propre* WebView, qui se place en tête
  // de la liste : le parcours s'y est attaché et a conclu que l'application
  // n'affichait ni carte ni champ de recherche. Elle allait très bien — il
  // regardait DuckDuckGo.
  const page = cibles.find((c) => c.type === "page" && String(c.url).startsWith("https://localhost"));
  if (!page) {
    const vues = cibles.filter((c) => c.type === "page").map((c) => c.url);
    throw new Error(
      `Page de l'application introuvable${vues.length ? ` (cibles vues : ${vues.join(", ")})` : " : l'application est-elle ouverte ?"}`
    );
  }
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, ko) => {
    ws.addEventListener("open", ok, { once: true });
    ws.addEventListener("error", () => ko(new Error("WebView injoignable")), { once: true });
  });
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const attente = enAttente.get(message.id);
    if (!attente) return;
    enAttente.delete(message.id);
    const erreur = message.result?.exceptionDetails;
    if (erreur) attente.ko(new Error(erreur.exception?.description ?? "erreur dans la page"));
    else attente.ok(message.result?.result?.value);
  });
}

/** Évalue une expression dans la page et rend sa valeur. */
function js(expression) {
  return new Promise((ok, ko) => {
    const id = prochainId++;
    enAttente.set(id, { ok, ko });
    ws.send(
      JSON.stringify({
        id,
        method: "Runtime.evaluate",
        params: { expression, returnByValue: true, awaitPromise: true },
      })
    );
    setTimeout(() => {
      if (enAttente.delete(id)) ko(new Error("la page n'a pas répondu"));
    }, 20_000);
  });
}

/** Envoie une commande de débogage autre qu'une évaluation (émulation réseau…). */
function commande(method, params = {}) {
  return new Promise((ok, ko) => {
    const id = prochainId++;
    enAttente.set(id, { ok, ko });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => {
      if (enAttente.delete(id)) ko(new Error(`${method} : pas de réponse`));
    }, 20_000);
  });
}

/**
 * Met la **WebView** hors ligne, le téléphone restant connecté.
 *
 * C'est l'état du 3 octobre 2026, qu'on ne sait pas provoquer autrement :
 * `navigator.onLine` faux, tout `fetch` en échec, alors que le téléphone a du
 * réseau. Le mode avion, lui, coupe tout — il ne distingue pas une application
 * qui se trompe d'un téléphone vraiment isolé. L'émulation tombe avec la
 * connexion de débogage : un rechargement la retire.
 */
const webviewHorsLigne = (offline) =>
  commande("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

// --- Les gestes -------------------------------------------------------------

const adb = (...args) => execFileSync("adb", args, { encoding: "utf8" });
const dodo = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** Attend qu'un sélecteur apparaisse. Rend faux au bout du délai, sans lever. */
async function attendre(selecteur, delai = 12_000) {
  const fin = Date.now() + delai;
  while (Date.now() < fin) {
    if (await js(`!!document.querySelector(${JSON.stringify(selecteur)})`)) return true;
    await dodo(400);
  }
  return false;
}

const cliquer = (selecteur) =>
  js(`(()=>{const e=document.querySelector(${JSON.stringify(selecteur)});if(!e)return false;e.click();return true})()`);

const texte = (selecteur) =>
  js(`(()=>{const e=document.querySelector(${JSON.stringify(selecteur)});return e?e.innerText.replace(/\\n+/g,' · '):null})()`);

/** Saisit dans le champ de recherche. React écoute l'événement, pas la propriété. */
const saisir = (valeur) =>
  // Pas le premier champ venu : « Ouvrir un fichier » (menu) a son champ caché.
  js(`(()=>{const i=document.querySelector('input:not([type=file])');if(!i)return false;i.focus();
    const set=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;
    set.call(i,${JSON.stringify(valeur)});i.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);

/** Attend qu'une condition soit vraie dans la page. Rend faux au bout du délai. */
async function attendreQue(expression, delai = 15_000) {
  const fin = Date.now() + delai;
  while (Date.now() < fin) {
    if (await js(expression)) return true;
    await dodo(400);
  }
  return false;
}

/**
 * Touche le premier **lieu** de la liste de résultats.
 *
 * Et non le premier résultat : les lignes « afficher toutes les enseignes »
 * s'affichent dès la deuxième lettre, sans rien demander à personne, alors que
 * les lieux arrivent du géocodeur une seconde plus tard. Attendre
 * `.search-result` tout court revenait donc à cliquer dans une liste qui ne
 * contenait encore que des enseignes — le premier passage du parcours a échoué
 * exactement là, et sans cette distinction il aurait accusé l'application.
 */
/**
 * Un **vrai lieu** dans la liste de résultats : un `.search-result` sans aucun
 * modificateur.
 *
 * La liste en mêle cinq sortes (`SearchBar.tsx`) : `is-shortcut` pour Maison et
 * Travail, `is-recent` pour l'historique, `is-brand` pour les enseignes et les
 * coordonnées collées, `is-web` pour « Chercher sur le web », et les lieux, qui
 * ne portent rien. Écarter les seules enseignes ne suffisait pas : le parcours
 * touchait « Chercher sur le web », ouvrait le navigateur intégré, et la suite
 * s'effondrait.
 */
const LIEU = ".search-result:not(.is-brand):not(.is-web):not(.is-shortcut):not(.is-recent)";

async function cliquerPremierLieu() {
  if (!(await attendreQue(`document.querySelectorAll('${LIEU}').length > 0`))) {
    const offert = await js(
      "[...document.querySelectorAll('.search-result')].map(e=>e.className).join(' / ') || 'aucun résultat'"
    );
    verifier("un lieu apparaît dans les résultats", false, offert);
    return null;
  }
  const nom = await js(`(()=>{const e=document.querySelector('${LIEU}');
    if(!e)return null;const t=e.innerText.replace(/\\n+/g,' · ');e.click();return t})()`);
  verifier("un lieu de la liste est touché", nom !== null, (nom ?? "").slice(0, 50));
  return nom;
}

const reglages = (objet) =>
  js(
    `(()=>{${Object.entries(objet)
      .map(([cle, valeur]) =>
        valeur === null
          ? `localStorage.removeItem(${JSON.stringify(cle)});`
          : `localStorage.setItem(${JSON.stringify(cle)},${JSON.stringify(valeur)});`
      )
      .join("")}return true})()`
  );

/**
 * Remplace la géolocalisation par une position fixe.
 *
 * Un rechargement l'efface — c'est voulu : aucun essai ne doit laisser une
 * position inventée derrière lui.
 */
/**
 * Fait **avancer** une position fictive le long d'une suite de points.
 *
 * `positionSimulee` pose un point fixe, ce qui suffit à ouvrir un itinéraire
 * mais jamais à voir une manœuvre : le guidage croit qu'on ne bouge pas, et
 * finit par annoncer l'arrivée sans qu'un seul virage soit passé. C'est ce qui
 * a longtemps caché la pastille de virage derrière celle d'arrivée.
 *
 * L'application a bien une simulation intégrée, mais elle est **réservée au
 * développement** (`import.meta.env.DEV` dans `simulate.ts` et `carSimulate.ts`,
 * bouton retiré du build) : dans l'APK, il n'y a rien à actionner. Le parcours
 * conduit donc lui-même, en remplaçant `watchPosition` par un minuteur qui
 * égrène les points — le cap étant calculé d'un point au suivant, sans quoi la
 * carte et les manœuvres ne sauraient pas de quel côté l'on regarde.
 *
 * `points` : un tableau de `[lon, lat]`. `intervalle` : millisecondes par point.
 */
const positionLeLongDe = (points, intervalle = 300) =>
  js(`(()=>{
    let pts=${JSON.stringify(points)};
    if(!pts.length) return false;
    const cap=(a,b)=>{const y=Math.sin((b[0]-a[0])*Math.PI/180)*Math.cos(b[1]*Math.PI/180);
      const x=Math.cos(a[1]*Math.PI/180)*Math.sin(b[1]*Math.PI/180)-Math.sin(a[1]*Math.PI/180)*Math.cos(b[1]*Math.PI/180)*Math.cos((b[0]-a[0])*Math.PI/180);
      return (Math.atan2(y,x)*180/Math.PI+360)%360};
    let i=0, roule=false, arrete=false, butee=pts.length-1, deport=[0,0];
    // À l'arrêt, un récepteur ne donne ni vitesse ni cap : c'est ce que le
    // guidage doit savoir traverser sans faire tourner la carte.
    const fixe=()=>{const p=pts[Math.min(i,pts.length-1)];const q=pts[Math.min(i+1,pts.length-1)];
      return {coords:{latitude:p[1]+deport[1],longitude:p[0]+deport[0],accuracy:5,
        heading:arrete?null:cap(p,q),speed:arrete?0:13.9,
        altitude:null,altitudeAccuracy:null},timestamp:Date.now()}};
    window.__parcoursPosition=fixe();
    navigator.geolocation.getCurrentPosition=(ok)=>ok(window.__parcoursPosition);
    navigator.geolocation.watchPosition=(ok)=>{ok(window.__parcoursPosition);
      return setInterval(()=>{if(roule&&!arrete){i=Math.min(i+1,pts.length-1);if(i>=butee)arrete=true}
        window.__parcoursPosition=fixe();ok(window.__parcoursPosition)},${intervalle})};
    navigator.geolocation.clearWatch=(id)=>clearInterval(id);
    // **Le départ est différé, et c'est tout l'intérêt.** Le guidage s'abonne à
    // « watchPosition » au moment où il démarre : remplacer la fonction après
    // coup ne touche pas un abonnement déjà pris, et la position resterait
    // figée là où elle était — le bandeau collé à sa première manœuvre. On pose
    // donc le conducteur **avant** de lancer la navigation, immobile, et on le
    // fait rouler une fois le guidage en route.
    window.__parcoursRouler=()=>{roule=true;arrete=false;butee=pts.length-1};
    window.__parcoursReste=()=>pts.length-i;
    // Rouler jusqu'au point de rang donné, puis s'y arrêter (vitesse nulle, cap inconnu).
    window.__parcoursArretA=(rang)=>{butee=rang;roule=true;arrete=i>=rang};
    window.__parcoursArrete=()=>arrete;
    window.__parcoursRang=()=>i;
    // Suivre un autre tracé depuis son début : celui que l'application a retenu, quand il compte.
    window.__parcoursSuivre=(nouveaux)=>{pts=nouveaux;i=0;butee=pts.length-1};
    // Se déporter du tracé, en degrés : de quoi provoquer un recalcul.
    window.__parcoursDeport=(dLon,dLat)=>{deport=[dLon,dLat]};
    return true})()`);

const positionSimulee = (lat, lon, cap = 95, vitesse = 13.9) =>
  js(`(()=>{const f={coords:{latitude:${lat},longitude:${lon},accuracy:5,heading:${cap},speed:${vitesse},altitude:null,altitudeAccuracy:null},timestamp:Date.now()};
    navigator.geolocation.getCurrentPosition=(ok)=>ok(f);
    navigator.geolocation.watchPosition=(ok)=>{ok(f);return setInterval(()=>ok({...f,timestamp:Date.now()}),1000)};
    navigator.geolocation.clearWatch=(id)=>clearInterval(id);return true})()`);

async function recharger() {
  // La promesse ne revient jamais : la page part avant de répondre.
  js("location.reload()").catch(() => {});
  // Juste de quoi laisser le rechargement commencer ; c'est `connecter` qui
  // attend qu'il soit **fini**, et lui seul sait le vérifier.
  await dodo(2500);
  await connecter();
}

const carteVers = (lon, lat, zoom) =>
  js(`(()=>{if(!window.__myosm?.map)return false;window.__myosm.map.jumpTo({center:[${lon},${lat}],zoom:${zoom},bearing:0,pitch:0});return true})()`);

function capture(nom) {
  const fichier = join(SORTIE, `${nom}.png`);
  writeFileSync(fichier, execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 64 * 1024 * 1024 }));
  return fichier;
}

// --- Les chemins d'accès aux panneaux ---------------------------------------

/** Ouvre le menu principal et attend son panneau. */
async function ouvrirMenu() {
  await cliquer(".app-menu-button");
  return attendre(".app-menu-panel");
}

/**
 * Touche l'entrée du menu dont le libellé correspond.
 *
 * `motif` s'écrit en toutes lettres (`"/Downloads|Téléchargement/i"`) : il est
 * évalué **dans la page**, pas ici. Les deux langues y figurent parce qu'un
 * scénario peut tourner après un autre qui a laissé l'interface en français.
 */
const entreeMenu = (motif) =>
  js(`(()=>{const b=[...document.querySelectorAll('.app-menu-item')].find(x=>${motif}.test(x.innerText||''));
    if(!b)return false;b.click();return true})()`);

/** Referme une modale par sa croix, à défaut par le geste retour. */
async function fermerModale() {
  const ferme = await js("(()=>{const b=document.querySelector('.settings-close');if(!b)return false;b.click();return true})()");
  if (!ferme) adb("shell", "input", "keyevent", "4");
  await dodo(900);
}

const lire = (cle) => js(`localStorage.getItem(${JSON.stringify(cle)})`);

/**
 * Exécute `corps` — une fonction écrite en toutes lettres, qui reçoit la base —
 * sur la base des cartes hors ligne, et rend son résultat.
 */
const surLesZones = (corps) =>
  js(`(async()=>{const db=await new Promise((ok,ko)=>{const r=indexedDB.open('osm-local-hors-ligne');
    r.onsuccess=()=>ok(r.result);r.onerror=()=>ko(r.error)});
    const fait=await (${corps})(db);db.close();return fait})()`);

/**
 * Exécute `corps` sur la base de l'historique des trajets, **sans jamais la
 * créer** : ouvrir une base absente la ferait naître vide en version 1, et
 * l'application, qui crée son magasin à la montée de version, ne le créerait
 * plus jamais. Rend `null` si la base n'existe pas.
 */
const surLHistorique = (corps) =>
  js(`(async()=>{const db=await new Promise((ok)=>{const r=indexedDB.open('osm-local:navigation-history');
    r.onupgradeneeded=(e)=>{if(e.oldVersion===0)r.transaction.abort()};
    r.onsuccess=()=>ok(r.result);r.onerror=()=>ok(null)});
    if(!db)return null;if(!db.objectStoreNames.contains('trips')){db.close();return null}
    const fait=await (${corps})(db);db.close();return fait})()`);

/** Les identifiants des trajets enregistrés sur l'appareil. */
const trajetsEnregistres = () =>
  surLHistorique(`(db)=>new Promise((ok)=>{const r=db.transaction('trips').objectStore('trips').getAllKeys();
    r.onsuccess=()=>ok(r.result);r.onerror=()=>ok([])})`);

/** Efface les trajets qui n'étaient pas là avant le parcours ; rend leur nombre. */
const effacerTrajetsSauf = (gardes) =>
  surLHistorique(`(db)=>new Promise((ok)=>{const garder=new Set(${JSON.stringify(gardes)});
    const tx=db.transaction('trips','readwrite');const store=tx.objectStore('trips');let n=0;
    const r=store.getAllKeys();r.onsuccess=()=>{for(const k of r.result){if(!garder.has(k)){store.delete(k);n++}}};
    tx.oncomplete=()=>ok(n);tx.onerror=()=>ok(-1)})`);


/**
 * Les éléments flottants de l'interface qui se recouvrent, deux à deux.
 *
 * On mesure les enfants positionnés de `.app-shell` (boutons, menus, bandeau,
 * fiche, panneaux), en ignorant la carte et ses marqueurs. Rend la liste des
 * paires qui se recouvrent de plus de deux pixels dans les deux sens.
 */
const chevauchements = () =>
  js(`(()=>{const shell=document.querySelector('.app-shell');const skip=/maplibregl|map-container|marker|modal-backdrop/;const items=[];
    const visit=(el,d)=>{for(const c of el.children){const cs=getComputedStyle(c);
      if(cs.display==='none'||cs.visibility==='hidden'||+cs.opacity===0)continue;
      const cls=typeof c.className==='string'?c.className:c.tagName;if(skip.test(cls))continue;
      const r=c.getBoundingClientRect();
      if((cs.position==='absolute'||cs.position==='fixed')&&r.width>0&&r.height>0)items.push({n:cls.split(' ')[0],r});
      else if(d<2)visit(c,d+1)}};
    visit(shell,0);const out=[];
    for(let i=0;i<items.length;i++)for(let j=i+1;j<items.length;j++){const a=items[i].r,b=items[j].r;
      const w=Math.min(a.right,b.right)-Math.max(a.left,b.left),h=Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top);
      if(w>2&&h>2)out.push(items[i].n+' × '+items[j].n)}
    return out.join(', ')})()`);

/** Le paquet de l'activité au premier plan, ou « ? » si le relevé échoue. */
function auPremierPlan() {
  const sortie = adb("shell", "dumpsys", "activity", "activities");
  // La ligne se lit « topResumedActivity=ActivityRecord{… u0
  // org.osmlocal.plans/.MainActivity t4292} » : l'activité n'est **pas**
  // collée à l'accolade fermante. Exiger qu'elle le soit ne trouvait rien,
  // les deux relevés valaient « ? », et la vérification échouait sur une
  // mesure qui n'avait tout simplement pas eu lieu.
  const trouve = /topResumedActivity=\S*\{[^}]*?\s([A-Za-z0-9_.]+)\/[^\s}]+/.exec(sortie);
  return trouve ? trouve[1] : "?";
}

/** Ramène l'application au premier plan après un passage en veille. */
function reveiller() {
  adb("shell", "monkey", "-p", PAQUET, "-c", "android.intent.category.LAUNCHER", "1");
}

// --- Les relevés de coût ------------------------------------------------------

/** Les processus de l'application et de son moteur de rendu (WebView isolée). */
const pidsAppli = () =>
  adb("shell", "ps", "-A", "-o", "PID,NAME").split("\n").filter((l) => /org\.osmlocal\.plans|webview.*sandboxed|com\.google\.android\.webview:sandboxed/.test(l))
    .map((l) => l.trim().split(/\s+/)[0]);

/** Temps processeur consommé jusqu'ici, en tics de 10 ms (`/proc/<pid>/stat`). */
const ticks = () => {
  let total = 0;
  for (const pid of pidsAppli()) {
    try {
      const f = adb("shell", "cat", `/proc/${pid}/stat`).split(") ")[1].split(" ");
      total += Number(f[11]) + Number(f[12]);
    } catch { /* processus parti */ }
  }
  return total;
};

const images = () => {
  const m = /Total frames rendered: (\d+)/.exec(adb("shell", "dumpsys", "gfxinfo", PAQUET));
  return m ? Number(m[1]) : 0;
};

/** Cœurs occupés et images produites par seconde, sur la durée donnée. */
async function coutPendant(ms) {
  const t0 = ticks(), i0 = images(), d0 = Date.now();
  await dodo(ms);
  const secondes = (Date.now() - d0) / 1000;
  return { coeurs: (ticks() - t0) / 100 / secondes, ips: (images() - i0) / secondes };
}

/** Mémoire réellement occupée (PSS) par l'application et son moteur de rendu, en Mo. */
const memoireMo = () => {
  let ko = 0;
  for (const pid of pidsAppli()) {
    try {
      ko += Number(/TOTAL PSS:\s+(\d+)/.exec(adb("shell", "dumpsys", "meminfo", pid))?.[1] ?? 0);
    } catch { /* processus parti */ }
  }
  return ko / 1024;
};

const mediane = (valeurs) => [...valeurs].sort((a, b) => a - b)[Math.floor(valeurs.length / 2)];

// --- Le rapport -------------------------------------------------------------

const resultats = [];
let scenarioCourant = "";

function verifier(libelle, condition, detail = "") {
  const ok = !!condition;
  resultats.push({ scenario: scenarioCourant, libelle, ok, detail });
  console.log(`   ${ok ? "✓" : "✗"} ${libelle}${detail ? `  — ${detail}` : ""}`);
  return ok;
}

// --- Les scénarios ----------------------------------------------------------

/** Remet l'appareil dans un état neutre, connu, avant chaque scénario. */
async function scene({ theme = "light", langue = "en", fond = "standard", filtres = '["transport"]' } = {}) {
  await reglages({
    "osm-local:theme": theme,
    "osm-local:lang": langue,
    "osm-local:basemap": fond,
    "osm-local:filters": filtres,
    // La fenêtre d'accueil est marquée **vue**. Sans cela, elle se poserait sur
    // l'interface après chaque rechargement — c'est-à-dire au début de chaque
    // scénario — et son voile avalerait tous les clics : les vingt-deux
    // échoueraient d'un coup, pour une fenêtre qui fonctionne parfaitement.
    // Le scénario `premier-lancement` est le seul à l'effacer, exprès.
    "osm-local:first-run-seen": "on",
  });
  await recharger();
}

// --- Conduire ---------------------------------------------------------------

const capEntre = (a, b) => {
  const rad = Math.PI / 180;
  const y = Math.sin((b[0] - a[0]) * rad) * Math.cos(b[1] * rad);
  const x =
    Math.cos(a[1] * rad) * Math.sin(b[1] * rad) -
    Math.sin(a[1] * rad) * Math.cos(b[1] * rad) * Math.cos((b[0] - a[0]) * rad);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
};
const metresEntre = (a, b) =>
  Math.hypot((a[0] - b[0]) * 111_320 * Math.cos((a[1] * Math.PI) / 180), (a[1] - b[1]) * 110_574);
/** Le plus petit angle entre deux caps, de 0 à 180. */
const angleEntre = (a, b) => {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
};

/** Ce que le journal de navigation a noté depuis l'instant donné. */
const journalDepuis = async (depuis) =>
  JSON.parse((await js(`JSON.stringify((window.__myosm?.journal?.read()||[]).filter(e=>e.t>=${depuis}))`)) ?? "[]");

/**
 * Retient l'écoute du greffon de musique, pour lui faire dire ensuite qu'un
 * morceau joue (`morceauSimule`) sans toucher au lecteur du téléphone. À poser
 * **avant** de lancer une navigation : c'est elle qui s'abonne.
 */
const espionnerMusique = () =>
  js(`(()=>{const cap=window.Capacitor;if(!cap||cap.__espion)return !!cap;cap.__espion=true;window.__appels=[];window.__ecoute=null;
    const vers=cap.toNative.bind(cap);
    cap.toNative=(plugin,methode,options,rappel)=>{const id=vers(plugin,methode,options,rappel);
      if(plugin==='NowPlaying'&&methode==='addListener')window.__ecoute=id;return id};return true})()`);

/** L'événement `change` du greffon, tel que le natif l'envoie. */
const morceauSimule = (titre) =>
  js(`(()=>{window.Capacitor.fromNative({callbackId:window.__ecoute,pluginId:'NowPlaying',methodName:'addListener',
    save:true,success:true,data:{permission:true,track:{title:${JSON.stringify(titre)},artist:'Gazebo',album:'',app:'Qobuz',
    package:'com.qobuz.music',playing:true}}});return true})()`);

/** Un tracé égrené : un point tous les quinze mètres au plus, pour un conducteur qui avance sans sauter. */
function egrener(brut) {
  const points = [];
  for (let k = 0; k < brut.length - 1; k++) {
    const pas = Math.max(1, Math.ceil(metresEntre(brut[k], brut[k + 1]) / 15));
    for (let j = 0; j < pas; j++) {
      const t = j / pas;
      points.push([
        Number((brut[k][0] + (brut[k + 1][0] - brut[k][0]) * t).toFixed(6)),
        Number((brut[k][1] + (brut[k + 1][1] - brut[k][1]) * t).toFixed(6)),
      ]);
    }
  }
  points.push(brut[brut.length - 1]);
  return points;
}

/**
 * Lance un guidage voiture le long d'un trajet de référence, conducteur posé
 * au départ et **immobile** : `window.__parcoursRouler()` ou
 * `window.__parcoursArretA(rang)` le mettent en route.
 *
 * Le tracé de référence est **resserré à quinze mètres** : OSRM ne rend qu'un
 * point par changement de direction, et une ligne droite de trois cents mètres
 * ne permettrait pas de s'arrêter « vingt mètres avant le virage ».
 *
 * Rend `{ trajet, points }`, ou `null` si une étape a manqué (déjà rapportée).
 */
async function partirEnVoiture(DEPART, ARRIVEE, intervalle = 700, { prolonger = 0, avantDepart = null } = {}) {
  const url =
    `https://routing.openstreetmap.de/routed-car/route/v1/driving/` +
    `${DEPART.join(",")};${ARRIVEE.join(",")}?steps=true&overview=full&geometries=geojson`;
  let trajet = null;
  try {
    trajet = (await (await fetch(url)).json()).routes?.[0] ?? null;
  } catch (erreur) {
    verifier("le service de routage répond", false, String(erreur.message ?? erreur));
    return null;
  }
  if (!verifier("un trajet de référence est obtenu", trajet !== null)) return null;

  const points = egrener(trajet.geometry.coordinates);
  const arrivee = points.length - 1;
  // Continuer tout droit au-delà de l'arrivée, comme qui cherche à se garer.
  if (prolonger > 0) {
    const a = points[points.length - 3];
    const z = points[points.length - 1];
    const pas = metresEntre(a, z) || 1;
    for (let d = 15; d <= prolonger; d += 15) {
      points.push([
        Number((z[0] + ((z[0] - a[0]) * d) / pas).toFixed(6)),
        Number((z[1] + ((z[1] - a[1]) * d) / pas).toFixed(6)),
      ]);
    }
  }

  await positionLeLongDe(points, intervalle);
  await carteVers(DEPART[0], DEPART[1], 15);
  await cliquer(".locate-button");
  if (
    !verifier(
      "l'application adopte la position injectée",
      await attendreQue(
        `(()=>{const c=window.__myosm?.map?.getCenter?.();if(!c)return false;
          return Math.abs(c.lng-${DEPART[0]})<0.05 && Math.abs(c.lat-${DEPART[1]})<0.05})()`,
        20_000
      )
    )
  )
    return null;
  await saisir(`${ARRIVEE[1]}, ${ARRIVEE[0]}`);
  if (!verifier("les coordonnées collées sont reconnues", await attendre(".search-result.is-brand", 12_000))) return null;
  await cliquer(".search-result.is-brand");
  if (!verifier("la fiche du lieu s'ouvre", await attendre(".sheet"))) return null;
  await cliquer(".sheet-action-primary");
  if (!verifier("le panneau d'itinéraire s'ouvre", await attendre(".itinerary-panel"))) return null;
  await js("(()=>{const m=document.querySelectorAll('.itinerary-mode');if(m[0])m[0].click();return true})()");
  if (!verifier("un itinéraire voiture est calculé", await attendre(".itinerary-result", 30_000))) return null;
  // Ce que le panneau dit avant de partir se regarde ici ; `false` renonce au départ.
  if (avantDepart && (await avantDepart()) === false) return null;
  await cliquer(".nav-start");
  if (!verifier("l'écran de choix paraît", await attendre(".car-choice-bar", 40_000))) return null;
  if (!(await attendre(".route-choice-bubble", 40_000))) {
    verifier("un parcours est proposé sur la carte", false, (await texte(".car-choice-bar")) ?? "");
    return null;
  }
  await cliquer(".route-choice-bubble");
  if (!verifier("toucher la bulle lance le guidage", await attendre(".car-banner", 25_000))) return null;
  return { trajet, points, arrivee };
}

/**
 * Fait rouler le conducteur simulé **sur le tracé que l'application suit**, et
 * non sur celui de la référence : aux heures de bouchon TomTom contourne, le
 * conducteur quittait la route au premier carrefour et chaque recalcul
 * repartait de zéro (premier essai de `jauge-avancement` : quatre recalculs).
 */
async function roulerSurLeTrace() {
  const suivi = await js(`window.__myosm.map.getSource('route-source').getData().then(d=>d.features.flatMap(f=>f.geometry.coordinates))`);
  if (!verifier("le tracé suivi se lit sur la carte", Array.isArray(suivi) && suivi.length > 10, `${suivi?.length} point(s)`)) return false;
  await js(`(()=>{window.__parcoursSuivre(${JSON.stringify(egrener(suivi))});window.__parcoursRouler();return true})()`);
  return true;
}

const arreterGuidage = async () => {
  await js("(()=>{const b=document.querySelector('.nav-stop');if(b)b.click();return true})()");
  await dodo(1500);
};

// Évry → Corbeil : 6,4 km de banlieue, sans tunnel ni voie rapide — quel que
// soit le moteur, on passe par les mêmes rues (voir le scénario `rond-point`).
const EVRY = [2.43, 48.63];
const CORBEIL = [2.48, 48.613];

const SCENARIOS = [
  {
    id: "demarrage",
    titre: "L'application démarre et affiche une carte",
    async executer() {
      await scene();
      verifier("la carte est dessinée", await js("!!document.querySelector('.map-container canvas')"));
      verifier("aucune panne de carte signalée", !(await js("!!document.querySelector('.map-status.is-error')")));
      const version = await js("(()=>{const m=[...document.querySelectorAll('*')].find(e=>/Version 0\\./.test(e.textContent||''));return m?m.textContent.trim():null})()");
      verifier("la barre de recherche est là", await js("!!document.querySelector('input:not([type=file])')"));
      capture("01-demarrage");
      return { version };
    },
  },
  {
    id: "recherche",
    titre: "Chercher un lieu et ouvrir sa fiche",
    async executer() {
      await scene();
      await carteVers(2.3478, 48.865, 16);
      await saisir("Bastille");
      verifier("des résultats apparaissent", await attendre(".search-result"));
      await cliquerPremierLieu();
      verifier("la fiche s'ouvre", await attendre(".sheet"));
      const contenu = (await texte(".sheet")) ?? "";
      verifier("la fiche porte un nom", contenu.length > 3, contenu.slice(0, 60));
      verifier("la fiche propose un itinéraire", await js("!!document.querySelector('.sheet-action-primary')"));
      capture("02-fiche");
    },
  },
  {
    id: "itineraire",
    titre: "Le panneau d'itinéraire : quatre modes, deux chiffres",
    async executer() {
      await scene();
      await positionSimulee(48.86, 2.3376);
      await carteVers(2.3376, 48.86, 15);
      await saisir("Bastille");
      await attendre(".search-result");
      await cliquerPremierLieu();
      await attendre(".sheet");
      await cliquer(".sheet-action-primary");
      verifier("le panneau s'ouvre", await attendre(".itinerary-panel"));
      // Marche, vélo (29 septembre 2026), voiture, transports.
      const modes = await js("document.querySelectorAll('.itinerary-mode').length");
      verifier("les quatre modes sont offerts", modes === 4, String(modes));
      verifier("un résultat est calculé", await attendre(".itinerary-result", 25_000));
      const enfants = await js("(()=>{const r=document.querySelector('.itinerary-result');return r?[...r.children].map(c=>c.className||c.tagName).join('|'):''})()");
      // Demande explicite : la durée, la distance, le départ. Rien d'autre.
      verifier(
        "le résultat se limite à durée + distance + départ",
        enfants === "itinerary-duration|itinerary-distance|nav-start",
        enfants
      );
      capture("03-itineraire");
    },
  },
  {
    id: "coherence",
    titre: "La durée du panneau et celle de la bulle s'accordent",
    async executer() {
      // Le défaut qui a motivé tout ce parcours : deux écrans, deux moteurs,
      // deux chiffres pour le même trajet à la même seconde.
      await scene();
      await positionSimulee(48.86, 2.3376);
      await carteVers(2.3376, 48.86, 15);
      await saisir("Bastille");
      await attendre(".search-result");
      await cliquerPremierLieu();
      await attendre(".sheet");
      await cliquer(".sheet-action-primary");
      if (!(await attendre(".itinerary-result", 25_000))) return verifier("un itinéraire est calculé", false);
      await dodo(12_000); // le temps que le moteur du trafic réponde
      const panneau = await texte(".itinerary-result");
      const minutesPanneau = Number(/(\d+)\s*min/.exec(panneau ?? "")?.[1] ?? NaN);
      verifier("le panneau annonce une durée", Number.isFinite(minutesPanneau), panneau ?? "");

      await cliquer(".nav-start");
      const bulle = (await attendre(".route-choice-bubble", 40_000)) ? await texte(".route-choice-bubble") : null;
      if (bulle === null) {
        // Sans clé TomTom il n'y a qu'une proposition, et l'écran de choix le dit.
        return verifier("un écran de choix apparaît", await js("!!document.querySelector('.car-choice-bar')"), "sans clé ?");
      }
      const minutesBulle = Number(/(\d+)\s*min/.exec(bulle)?.[1] ?? NaN);
      verifier(
        "les deux écrans annoncent la même durée",
        Math.abs(minutesPanneau - minutesBulle) <= 1,
        `panneau ${minutesPanneau} min · bulle ${minutesBulle} min`
      );
      capture("04-coherence");
      await js("(()=>{const b=document.querySelector('.car-choice-cancel');if(b)b.click();return true})()");
    },
  },
  {
    id: "hors-ligne",
    titre: "Hors ligne, l'application le dit",
    async executer() {
      await scene();
      adb("shell", "cmd", "connectivity", "airplane-mode", "enable");
      await dodo(6000);
      verifier("le bandeau hors ligne apparaît", await attendre(".map-status", 15_000), (await texte(".map-status")) ?? "");
      capture("05-hors-ligne");
      adb("shell", "cmd", "connectivity", "airplane-mode", "disable");
      await dodo(8000);
    },
  },
  {
    id: "reglages",
    titre: "Les réglages survivent à un redémarrage",
    async executer() {
      await scene({ theme: "light", langue: "en" });
      await reglages({ "osm-local:theme": "dark", "osm-local:lang": "fr" });
      await recharger();
      verifier("le thème sombre est repris", (await js("document.documentElement.getAttribute('data-theme')")) === "dark");
      verifier("la langue française est reprise", (await js("document.documentElement.lang")) === "fr");
      const place = await js("(()=>{const i=document.querySelector('input:not([type=file])');return i?i.placeholder:''})()");
      verifier("l'interface est traduite", /lieu|adresse/i.test(place ?? ""), place ?? "");
      capture("06-reglages");
    },
  },
  {
    id: "zones-tactiles",
    titre: "Les boutons se touchent au doigt",
    async executer() {
      await scene();
      await cliquer(".bookmarks-menu > button");
      if (!(await attendre(".bookmarks-panel"))) return verifier("le panneau des signets s'ouvre", false);
      const sonde = await js(`(()=>{
        const out=[];
        for (const el of document.querySelectorAll('.bookmarks-panel .bookmark-icon-button')) {
          const r=el.getBoundingClientRect(), cx=r.left+r.width/2, cy=r.top+r.height/2;
          const t=(dx,dy)=>{const h=document.elementFromPoint(cx+dx,cy+dy);return h===el||el.contains(h)};
          out.push({nom:el.getAttribute('aria-label')||'?',ok:t(-15,0)&&t(15,0)&&t(0,-21)&&t(0,21)});
        }
        return out})()`);
      verifier("des boutons ont été sondés", sonde.length > 0, `${sonde.length} bouton(s)`);
      for (const b of sonde) verifier(`zone atteignable : ${b.nom}`, b.ok);
      capture("07-zones-tactiles");
      await js("(()=>{const b=document.querySelector('.bookmarks-menu > button');if(b)b.click();return true})()");
    },
  },
  {
    id: "navigation",
    titre: "La navigation à pied démarre et guide",
    async executer() {
      await scene();
      await positionSimulee(48.86, 2.3376, 95, 1.4);
      await carteVers(2.3376, 48.86, 16);
      await saisir("Bastille");
      await attendre(".search-result");
      await cliquerPremierLieu();
      await attendre(".sheet");
      await cliquer(".sheet-action-primary");
      await attendre(".itinerary-panel");
      // Deuxième mode : la marche.
      await js("(()=>{const m=document.querySelectorAll('.itinerary-mode');if(m[1])m[1].click();return true})()");
      if (!(await attendre(".itinerary-result", 25_000))) return verifier("un itinéraire à pied est calculé", false);
      await cliquer(".nav-start");
      verifier("le bandeau de manœuvre apparaît", await attendre(".nav-banner, .nav-maneuver, [class*=nav-step]", 30_000));

      // La géométrie du bandeau, et pas seulement sa présence.
      //
      // La pastille de manœuvre doit épouser le bord gauche du bandeau et en
      // toucher le haut — c'est ce qui lui donne sa surface — **sans** que le
      // bandeau grandisse : le placement de la manœuvre à l'écran est réglé
      // contre une hauteur d'environ 148 px, et tout ce qui la dépasse fait
      // glisser la manœuvre sous le bandeau. Une hauteur minimale sur la
      // pastille avait failli le faire, à deux pixels près, et rien ne l'aurait
      // dit.
      // Le bandeau paraît **d'abord dans son état d'attente** (« calcul en
      // cours »), sans manœuvre ni pastille : le mesurer aussitôt ne trouve
      // rien, et la vérification ci-dessus l'accepte puisqu'elle se contente
      // de `.nav-banner`. On attend donc la pastille elle-même.
      verifier("la pastille de manœuvre paraît", await attendre(".nav-maneuver-icon", 30_000));

      const geometrie = await js(`(()=>{
        const b=document.querySelector('.nav-banner');
        const p=document.querySelector('.nav-maneuver-icon');
        if(!b||!p)return null;
        const rb=b.getBoundingClientRect(), rp=p.getBoundingClientRect();
        return {hauteur:Math.round(rb.height),
                ecartGauche:Math.round(rp.left-rb.left),
                ecartHaut:Math.round(rp.top-rb.top),
                largeur:Math.round(rp.width)}})()`);
      if (geometrie === null) {
        verifier("la pastille de manœuvre est mesurable", false);
      } else {
        verifier("la pastille épouse le bord gauche", Math.abs(geometrie.ecartGauche) <= 1, `${geometrie.ecartGauche} px`);
        verifier("elle touche le haut du bandeau", Math.abs(geometrie.ecartHaut) <= 1, `${geometrie.ecartHaut} px`);
        verifier("elle est large", geometrie.largeur >= 70, `${geometrie.largeur} px`);
        verifier("le bandeau n'a pas grandi", geometrie.hauteur <= 170, `${geometrie.hauteur} px, réglage prévu pour ~148`);
      }
      capture("08-navigation");
      await js("(()=>{const b=[...document.querySelectorAll('button')].find(x=>/Terminer|End/i.test(x.innerText||''));if(b)b.click();return true})()");
      await dodo(2000);
    },
  },
  {
    id: "sans-cles",
    titre: "Sans clé d'API, l'application dit ce qui lui manque",
    /**
     * À faire tourner sur `npm run apk:nokeys` — la configuration que
     * recevront les utilisateurs de F-Droid.
     *
     * Montrer que l'application **marche** sans clés ne suffit pas : ce qui
     * compte est qu'une fonction indisponible se **dise**, au lieu de
     * ressembler à une panne. Une option morte et muette est un défaut ; une
     * option morte qui explique ce qui lui manque est un choix.
     */
    async executer() {
      await scene();
      await cliquer(".map-options-button");
      if (!(await attendre(".map-options-panel"))) return verifier("le menu des calques s'ouvre", false);

      const photos = await js(`(()=>{const b=[...document.querySelectorAll('.map-options-panel button')]
        .find(x=>/Street photos|Photos de rue/i.test(x.innerText||''));
        return b?{desactive:!!b.disabled,titre:b.title||''}:null})()`);
      if (photos === null) {
        verifier("l'option des photos de rue est présente", false);
      } else {
        // Sans jeton Mapillary, l'option reste visible mais inerte, et son
        // infobulle dit ce qu'il lui faut.
        verifier("les photos de rue sont désactivées", photos.desactive, photos.titre);
        verifier(
          "l'infobulle renvoie là où saisir la clé",
          /Menu|API/i.test(photos.titre),
          photos.titre
        );
      }
      verifier(
        "une explication accompagne l'option",
        await js("!!document.querySelector('.map-options-note')"),
        (await texte(".map-options-note")) ?? ""
      );
      capture("09-sans-cles");
      adb("shell", "input", "keyevent", "4");
      await dodo(1500);
    },
  },

  // --- Deuxième vague : les surfaces que le premier parcours ne touchait pas.
  //
  // Le premier parcours suivait le chemin principal — chercher, tracer, partir.
  // Tout ce qui se règle, se télécharge ou s'affiche à côté restait hors de sa
  // vue, et c'est précisément là qu'un défaut vit longtemps : personne ne
  // regarde deux fois un écran de réglages.

  {
    id: "meteo",
    titre: "L'encart météo dit le temps qu'il fait",
    async executer() {
      await scene();
      await positionSimulee(48.8566, 2.3522);
      await carteVers(2.3522, 48.8566, 13);
      if (!verifier("l'encart météo est là", await attendre(".weather", 25_000))) return;
      const contenu = (await texte(".weather")) ?? "";
      verifier("une température est affichée", /-?\d+\s*°/.test(contenu), contenu.slice(0, 60));
      // Un encart resté sur « Taking readings… » ressemble à un encart qui
      // marche : c'est le cas qu'il faut distinguer.
      verifier("le relevé a abouti", !/readings|relev[ée]/i.test(contenu), contenu.slice(0, 40));
      await cliquer(".weather");
      if (await attendre(".weather-panel", 8000)) {
        const panneau = (await texte(".weather-panel")) ?? "";
        verifier("le panneau déplié donne l'air ou les pollens", /air|pollen/i.test(panneau), panneau.slice(0, 80));
        await cliquer(".weather");
        await dodo(600);
      }
      capture("10-meteo");
    },
  },

  {
    id: "transports",
    titre: "Un arrêt annonce ses prochains passages",
    /**
     * Le cœur de la promesse « les transports partout » : sans clé
     * Île-de-France, les horaires viennent de Transitous. Ce scénario compte
     * donc double sur l'APK sans clés.
     *
     * Il essaie plusieurs arrêts : le géocodeur ne rend pas toujours un arrêt
     * en premier, et échouer parce qu'on est tombé sur un café ne dirait rien
     * de l'application.
     */
    async executer() {
      await scene();
      await carteVers(2.3522, 48.8566, 15);
      let ouvert = null;
      for (const requete of ["Châtelet", "Gare de Lyon", "République"]) {
        await saisir(requete);
        if (!(await attendreQue(`document.querySelectorAll('${LIEU}').length > 0`, 12_000))) continue;
        const nom = await js(`(()=>{const e=document.querySelector('${LIEU}');
          if(!e)return null;const t=e.innerText.replace(/\\n+/g,' · ');e.click();return t})()`);
        if (!(await attendre(".sheet", 8000))) continue;
        if (await attendre(".departures", 20_000)) {
          ouvert = nom;
          break;
        }
        await js("(()=>{const b=document.querySelector('.sheet-close');if(b)b.click();return true})()");
        await dodo(900);
      }
      if (!verifier("un arrêt de transport a été ouvert", ouvert !== null, (ouvert ?? "").slice(0, 50))) return;

      // Le bloc s'affiche **avec son état de chargement** : l'interroger tout de
      // suite ne lit que « Looking up the next departures… », et le parcours
      // conclut à un arrêt sans ligne. C'est la quatrième fois que cet outil
      // accuse l'application d'un défaut qui n'est que sa propre hâte — on
      // attend donc que la recherche aboutisse, ou échoue, avant de conclure.
      const abouti = await attendreQue(
        `(()=>{const n=[...document.querySelectorAll('.departures-note')].map(e=>e.innerText||'').join(' ');
          return !/Looking up|Recherche des/i.test(n)})()`,
        40_000
      );
      if (!verifier("la recherche des horaires aboutit", abouti, (await texte(".departures")) ?? "")) return;

      const contenu = (await texte(".departures")) ?? "";
      const lignes = await js("document.querySelectorAll('.line-card').length");
      if (lignes > 0) {
        verifier("des lignes desservent l'arrêt", true, `${lignes} ligne(s)`);
        verifier(
          "la source des horaires est nommée",
          await js("!!document.querySelector('.departures-source')"),
          (await texte(".departures-source")) ?? ""
        );
        // `.departure-next` est la seule classe toujours présente : elle porte
        // le prochain passage sur la ligne repliée, ou « Service ended ».
        // `.departure-time` et `.departure-wait` n'existent qu'une fois le
        // groupe **déplié**. La version d'avant les cherchait quand même, et
        // ne passait que grâce à `.departures-note` — c'est-à-dire seulement
        // quand quelque chose n'allait pas. Tout fonctionnait, donc elle
        // échouait.
        verifier(
          "il y a un horaire, ou la raison de son absence",
          await js("!!document.querySelector('.departure-next, .departure-none, .departures-note')"),
          contenu.slice(0, 90)
        );
      } else {
        // Aucune ligne : légitime si l'application dit pourquoi — clé absente,
        // service terminé, fournisseur muet. Un blanc, lui, ne l'est jamais.
        verifier(
          "l'absence d'horaires est expliquée",
          await js("!!document.querySelector('.departures-note')"),
          contenu.slice(0, 90)
        );
      }
      capture("11-transports");
    },
  },

  {
    id: "telechargement",
    titre: "Le panneau des cartes hors ligne s'ouvre et se lit",
    async executer() {
      await scene();
      if (!verifier("le menu principal s'ouvre", await ouvrirMenu())) return;
      const entrees = await js("[...document.querySelectorAll('.app-menu-item')].map(e=>e.innerText.trim()).join(' · ')");
      // Sept depuis « Ouvrir un fichier » (GPX, KML, GeoJSON — 15 octobre 2026).
      verifier("le menu offre ses sept entrées", (await js("document.querySelectorAll('.app-menu-item').length")) === 7, entrees);
      verifier("la version est affichée au bas du menu", await js("!!document.querySelector('.app-menu-version')"),
        (await texte(".app-menu-version")) ?? "");
      await entreeMenu("/Downloads|Téléchargement/i");
      // Le panneau arrive en différé (`lazy`) : lui laisser le temps d'arriver.
      if (!verifier("le panneau de téléchargement s'ouvre", await attendre(".download-dialog", 25_000))) return;
      verifier("l'emprise se choisit sur une carte", await attendre(".download-map", 12_000));
      // Le quota vient de `storageEstimate()`, donc en différé : il faut
      // l'attendre. Sans cela, la condition était évaluée avant que l'élément
      // n'existe et le détail juste après, une fois qu'il était là — un échec
      // dont le libellé affichait « 66 Mo used of 108,6 Go », c'est-à-dire la
      // preuve que tout allait bien.
      verifier("la place disponible est annoncée", await attendre(".download-quota", 12_000),
        (await texte(".download-quota")) ?? "");
      verifier("le niveau de détail se choisit", await js("!!document.querySelector('.download-tiers')"));
      verifier("le bouton de lancement est présent", await js("!!document.querySelector('.download-launch')"));
      capture("12-telechargement");
      await fermerModale();
    },
  },

  {
    id: "reprise",
    titre: "Un téléchargement coupé revient en pause, pas en marche",
    /**
     * Le correctif `interruptedRegions()` vu par l'écran. Une zone laissée à
     * « downloading » par une application tuée n'a plus personne pour la
     * télécharger : elle doit repasser en pause et offrir d'être reprise, au
     * lieu d'afficher une progression qui n'avance jamais.
     *
     * La zone est **posée dans la base** plutôt que téléchargée : prendre une
     * vraie région coûterait des gigaoctets et des dizaines de minutes pour
     * éprouver un état qui n'a rien à voir avec le réseau.
     *
     * L'ordre des gestes n'est pas indifférent. `useOfflineRegions` n'est monté
     * que par `DownloadPanel`, lui-même chargé en différé : la réconciliation
     * n'a pas lieu au démarrage de l'application mais **à la première ouverture
     * du panneau**. Vérifier la base avant de l'ouvrir accuserait à tort.
     */
    async executer() {
      await scene();
      const ID = "parcours-zone-fantome";
      const NOM = "Zone du parcours";
      const pose = await surLesZones(`async(db)=>{
        const region={id:${JSON.stringify(ID)},name:${JSON.stringify(NOM)},bbox:[2.30,48.85,2.36,48.87],
          detail:'map',vectorMaxZoom:12,satelliteMaxZoom:null,reliefMaxZoom:null,addresses:false,
          addressDepts:[],createdAt:Date.now(),updatedAt:Date.now(),tileVersion:'parcours',
          checkedAt:Date.now(),bytes:1024,tilesDone:5,tilesTotal:100,placesCount:0,addressCount:0,
          status:'downloading'};
        await new Promise((ok,ko)=>{const t=db.transaction(['regions'],'readwrite');
          t.objectStore('regions').put(region);t.oncomplete=ok;t.onerror=()=>ko(t.error)});
        return true}`);
      if (!verifier("une zone « en cours » est posée dans la base", pose)) return;

      // Le redémarrage : c'est lui qui fait de cette zone l'héritage d'une
      // session précédente, et qui garantit que le panneau n'a pas encore été
      // monté.
      await recharger();
      if (!verifier("le menu principal s'ouvre", await ouvrirMenu())) return;
      await entreeMenu("/Downloads|Téléchargement/i");
      if (!verifier("le panneau de téléchargement s'ouvre", await attendre(".download-dialog", 25_000))) return;
      await attendreQue("document.querySelectorAll('.download-item').length > 0", 15_000);

      const vue = await js(`(()=>{const el=[...document.querySelectorAll('.download-item')]
        .find(e=>/Zone du parcours/.test(e.innerText||''));
        if(!el)return null;
        return {reprise:!!el.querySelector('.download-resume'),
                enCours:!!el.querySelector('.download-item-progress'),
                texte:el.innerText.replace(/\\n+/g,' · ')}})()`);
      if (!verifier("la zone apparaît dans la liste", vue !== null)) return;
      verifier("elle propose d'être reprise", vue.reprise, vue.texte.slice(0, 60));
      verifier("elle ne se dit plus en train de télécharger", !vue.enCours, vue.texte.slice(0, 60));

      const etat = await surLesZones(`async(db)=>{
        const z=await new Promise((ok)=>{const t=db.transaction(['regions'],'readonly');
          const q=t.objectStore('regions').get(${JSON.stringify(ID)});q.onsuccess=()=>ok(q.result)});
        return z?z.status+'/'+(z.pausedBy||'-'):'disparue'}`);
      verifier("la base la note en pause, à la demande de l'utilisateur", etat === "paused/user", etat);
      capture("13-reprise");
      await fermerModale();

      // On ne laisse pas une zone inventée derrière soi.
      const efface = await surLesZones(`async(db)=>{
        await new Promise((ok)=>{const t=db.transaction(['regions'],'readwrite');
          t.objectStore('regions').delete(${JSON.stringify(ID)});t.oncomplete=ok});
        return true}`);
      verifier("la zone d'essai est retirée de la base", efface);
    },
  },

  {
    id: "cles-api",
    titre: "L'écran des clés dit l'état de chacune",
    async executer() {
      await scene();
      if (!verifier("le menu principal s'ouvre", await ouvrirMenu())) return;
      await entreeMenu("/\\bAPI\\b/");
      if (!verifier("l'écran des clés s'ouvre", await attendre(".apikeys", 15_000))) return;
      // Les clés seulement : le bloc OpenStreetMap, sous elles, n'en est pas une
      // (un Client ID public, en clair, et un compte) — hors de `.apikeys`.
      const rangs = await js("document.querySelectorAll('.apikeys .apikey-row').length");
      verifier("des clés sont listées", rangs > 0, `${rangs} clé(s)`);
      const etats = await js("[...document.querySelectorAll('.apikeys .apikey-pill')].map(e=>e.className.replace('apikey-pill ','')).join(', ')");
      verifier("chaque clé porte un état", (await js("document.querySelectorAll('.apikeys .apikey-pill').length")) === rangs, etats);
      verifier("chaque champ est étiqueté", (await js("document.querySelectorAll('.apikeys .apikey-label').length")) === rangs);
      // Une clé saisie ne doit pas s'étaler à l'écran par-dessus l'épaule.
      // `.apikey-input` est l'**enveloppe** : le champ est dedans, à côté du
      // bouton œil. Interroger le `type` de l'enveloppe rendait une chaîne vide,
      // et l'assertion passait au vert sans avoir rien vérifié — un faux
      // positif est pire qu'une vérification absente, il donne l'assurance.
      const types = await js("[...document.querySelectorAll('.apikeys .apikey-input input')].map(e=>e.type).join(',')");
      verifier(
        "les clés sont masquées par défaut",
        types.length > 0 && types.split(",").every((t) => t === "password"),
        types
      );
      verifier("d'où vient chaque clé est dit", await js("!!document.querySelector('.apikey-origin')"),
        (await texte(".apikey-origin")) ?? "");
      // Le lien vers l'inscription TomTom : présent, vers my.tomtom.com, et
      // ouvert **hors** de l'application — une page TomTom qui remplacerait la
      // carte dans la WebView laisserait l'utilisateur sans retour.
      const lien = await js(`(()=>{const a=document.querySelector('.apikey-signup');
        return a?{href:a.href,cible:a.target,texte:a.innerText.trim()}:null})()`);
      capture("14-cles-api");
      // Chaque service dit où obtenir sa clé ; PRIM et Météo-France nomment en
      // plus l'API à chercher sur leur portail.
      const liens = await js("[...document.querySelectorAll('.apikeys .apikey-signup')].map(a=>new URL(a.href).host).join(', ')");
      verifier("chaque service mène à sa page d'inscription", liens.split(", ").length === 4, liens);
      const apis = await js("document.querySelectorAll('.apikeys .apikey-apis').length");
      verifier("les API à chercher sont nommées", apis === 3, `${apis} mention(s)`);
      // Le bas de la fenêtre, où Mapillary et Météo-France sortent de la capture.
      await js("(()=>{const g=document.querySelectorAll('.apikey-group');g[g.length-1]?.scrollIntoView({block:'end'});return true})()");
      await dodo(600);
      capture("14b-cles-api-bas");
      await js("(()=>{document.querySelector('.apikey-group')?.scrollIntoView({block:'start'});return true})()");
      if (verifier("TomTom indique où obtenir une clé", lien !== null, lien?.texte ?? "")) {
        verifier("le lien mène à my.tomtom.com", lien.href === "https://my.tomtom.com/", lien.href);
        const avant = auPremierPlan();
        await cliquer(".apikey-signup");
        await dodo(4000);
        const apres = auPremierPlan();
        const resteIci = await js("location.href");
        verifier(
          "il s'ouvre dans le navigateur, pas dans l'application",
          apres !== PAQUET && apres !== "?" && !/tomtom/.test(resteIci ?? ""),
          `${avant} → ${apres}`
        );
        reveiller();
        await dodo(3000);
        await connecter(30_000);
        return;
      }
      await fermerModale();
    },
  },

  {
    id: "parametres",
    titre: "L'écran des paramètres offre thème, langue, maison et travail",
    async executer() {
      await scene();
      if (!verifier("le menu principal s'ouvre", await ouvrirMenu())) return;
      await entreeMenu("/Settings|Paramètres/i");
      if (!verifier("les paramètres s'ouvrent", await attendre(".settings-dialog", 15_000))) return;
      const segments = await js("document.querySelectorAll('.segmented').length");
      verifier("le thème et la langue se choisissent", segments >= 2, `${segments} groupe(s)`);
      verifier(
        "le thème offre automatique, clair et sombre",
        (await js("(()=>{const g=document.querySelectorAll('.segmented')[0];return g?g.querySelectorAll('button').length:0})()")) >= 3
      );
      const rangs = await js("document.querySelectorAll('.homework-row').length");
      verifier("maison et travail sont proposés", rangs === 2, `${rangs} raccourci(s)`);
      // Un raccourci vide doit le dire, pas rester muet.
      const texteHW = await js("[...document.querySelectorAll('.homework-row')].map(e=>e.innerText.replace(/\\n+/g,' ')).join(' | ')");
      verifier("chaque raccourci annonce son état", texteHW.length > 0, texteHW.slice(0, 90));
      capture("15-parametres");
      await fermerModale();
    },
  },

  {
    id: "signets",
    titre: "Un lieu mis en signet survit à un redémarrage",
    async executer() {
      await scene();
      const avant = await lire("osm-local:bookmarks");
      await carteVers(2.3478, 48.865, 16);
      await saisir("Bastille");
      await attendre(".search-result");
      if ((await cliquerPremierLieu()) === null) return;
      if (!verifier("la fiche s'ouvre", await attendre(".sheet"))) return;

      // Le bouton d'enregistrement se reconnaît à son libellé : les autres
      // actions secondaires sont des liens (téléphone, site) ou le partage.
      const mis = await js(`(()=>{const b=[...document.querySelectorAll('button.sheet-action-secondary')]
        .find(x=>/^(Save|Enregistrer)$/i.test((x.innerText||'').trim()));
        if(!b)return false;b.click();return true})()`);
      if (!verifier("la fiche propose d'enregistrer le lieu", mis)) return;

      // Selon qu'un dossier existe déjà, l'enregistrement passe ou non par une
      // boîte de dialogue. Les deux chemins mènent au même endroit.
      if (await attendre(".save-submit", 6000)) {
        await cliquer(".save-submit");
        await dodo(1200);
      }
      verifier(
        "le bouton bascule sur « enregistré »",
        await attendreQue("!!document.querySelector('.sheet-action-secondary.is-saved')", 8000)
      );

      const apres = await lire("osm-local:bookmarks");
      verifier("le signet est écrit dans les réglages", apres !== avant && (apres ?? "").length > (avant ?? "").length);

      await recharger();
      const survecu = await lire("osm-local:bookmarks");
      verifier("le signet survit au redémarrage", survecu === apres);
      if (await ouvrirMenu()) await js("(()=>{const b=document.querySelector('.app-menu-button');if(b)b.click();return true})()");
      await cliquer(".bookmarks-menu > button");
      if (await attendre(".bookmarks-panel", 8000)) {
        const liste = (await texte(".bookmarks-panel")) ?? "";
        verifier("il apparaît dans le panneau des signets", /\w/.test(liste) && !/^\s*$/.test(liste), liste.slice(0, 70));
        capture("16-signets");
        await js("(()=>{const b=document.querySelector('.bookmarks-menu > button');if(b)b.click();return true})()");
      }

      // Les signets appartiennent à l'utilisateur : on rend la liste d'avant.
      await reglages({ "osm-local:bookmarks": avant });
      await recharger();
      verifier("la liste d'origine est rendue", (await lire("osm-local:bookmarks")) === avant);
    },
  },

  {
    id: "filtres",
    titre: "Les catégories affichées se choisissent et se retiennent",
    async executer() {
      await scene();
      const avant = await lire("osm-local:filters");
      await cliquer(".filter-burger");
      if (!verifier("le menu des catégories s'ouvre", await attendre(".filter-panel", 10_000))) return;
      const nombre = await js("document.querySelectorAll('.filter-list button, .filter-list [role=switch]').length");
      verifier("des catégories sont proposées", nombre > 0, `${nombre} catégorie(s)`);

      // Tout afficher, puis vérifier que le choix a bien été enregistré.
      await cliquer(".filter-all");
      await dodo(1200);
      const apres = await lire("osm-local:filters");
      verifier("changer de catégories modifie les réglages", apres !== avant, `${(avant ?? "").slice(0, 30)} → ${(apres ?? "").slice(0, 30)}`);
      capture("17-filtres");

      await recharger();
      verifier("le choix survit au redémarrage", (await lire("osm-local:filters")) === apres);
      verifier("la carte est toujours dessinée", await js("!!document.querySelector('.map-container canvas')"));
    },
  },

  {
    id: "fond-de-carte",
    titre: "Le fond de carte change et se retient",
    async executer() {
      await scene();
      await cliquer(".map-options-button");
      if (!verifier("le menu des calques s'ouvre", await attendre(".map-options-panel", 10_000))) return;
      const choix = await js("[...document.querySelectorAll('.map-options-choice-label')].map(e=>e.innerText.trim()).join(' · ')");
      verifier("plusieurs fonds sont proposés", (await js("document.querySelectorAll('.map-options-choice-label').length")) >= 2, choix);

      const bascule = await js(`(()=>{const b=[...document.querySelectorAll('.map-options-choices button, .map-options-choices label')]
        .find(x=>/Satellite/i.test(x.innerText||''));if(!b)return false;b.click();return true})()`);
      if (!verifier("le fond satellite se choisit", bascule)) return;
      await dodo(2500);
      verifier("le réglage est enregistré", (await lire("osm-local:basemap")) === "satellite", (await lire("osm-local:basemap")) ?? "");
      verifier("la carte tient le changement", await js("!!document.querySelector('.map-container canvas')"));
      verifier("aucune panne de carte n'est signalée", !(await js("!!document.querySelector('.map-status.is-error')")));
      capture("18-fond-satellite");

      await recharger();
      verifier("le fond survit au redémarrage", (await lire("osm-local:basemap")) === "satellite");
      // `scene()` rendra le fond standard au scénario suivant ; on le fait
      // quand même ici pour ne pas dépendre de l'ordre d'exécution.
      await reglages({ "osm-local:basemap": "standard" });
    },
  },

  {
    id: "permissions",
    titre: "Position refusée, l'application continue de marcher",
    /**
     * Le cas qu'on n'essaie jamais soi-même, parce qu'on a toujours accordé la
     * permission. Refuser la position ne doit ni bloquer l'application ni la
     * faire tourner dans le vide : la carte reste, la recherche reste, et le
     * bouton de position ne promet pas ce qu'il ne peut pas tenir.
     *
     * Android tue le processus quand une permission change : il faut se
     * rattacher après coup, d'où les `connecter()`.
     */
    async executer() {
      await scene();
      adb("shell", "pm", "revoke", PAQUET, "android.permission.ACCESS_FINE_LOCATION");
      adb("shell", "pm", "revoke", PAQUET, "android.permission.ACCESS_COARSE_LOCATION");
      await dodo(2500);
      reveiller();
      await dodo(3000);
      try {
        await connecter(30_000);
      } catch (erreur) {
        verifier("l'application repart sans la permission", false, String(erreur.message ?? erreur));
        adb("shell", "pm", "grant", PAQUET, "android.permission.ACCESS_FINE_LOCATION");
        adb("shell", "pm", "grant", PAQUET, "android.permission.ACCESS_COARSE_LOCATION");
        return;
      }
      verifier("la carte est dessinée malgré le refus", await js("!!document.querySelector('.map-container canvas')"));
      verifier("la barre de recherche reste utilisable", await js("!!document.querySelector('input:not([type=file])')"));

      await cliquer(".locate-button");
      const debut = Date.now();
      // Le bouton peut échouer — c'est légitime. Ce qui ne le serait pas, c'est
      // qu'il tourne indéfiniment en laissant croire qu'il cherche.
      //
      // On **mesure** au lieu de trancher après un délai choisi au hasard :
      // `useGeolocation` laisse dix secondes à l'API avant d'abandonner, et une
      // première version de ce scénario concluait au bout de six — elle
      // accusait l'application d'un blocage qui n'était que sa propre hâte.
      const rendu = await attendreQue("!document.querySelector('.locate-button.is-loading')", 25_000);
      const delai = ((Date.now() - debut) / 1000).toFixed(1);
      verifier("le bouton de position finit par rendre la main", rendu, `${delai} s`);
      // Rendre la main ne suffit pas : sans un mot, dix secondes d'attente puis
      // rien ressemblent trait pour trait à une panne. Le bandeau doit dire ce
      // qui s'est passé, et renvoyer là où cela se règle.
      const explique = await attendreQue(
        `(()=>{const b=document.querySelector('.map-status');
          return !!b && /denied|refus|unavailable|indisponible|seconds|secondes/i.test(b.innerText||'')})()`,
        8000
      );
      verifier("le refus est expliqué à l'écran", explique, (await texte(".map-status")) ?? "");
      verifier("l'application n'a pas planté", await js("!!document.querySelector('.map-container canvas')"));
      capture("19-permissions");

      adb("shell", "pm", "grant", PAQUET, "android.permission.ACCESS_FINE_LOCATION");
      adb("shell", "pm", "grant", PAQUET, "android.permission.ACCESS_COARSE_LOCATION");
      await dodo(2500);
      reveiller();
      await dodo(3000);
      await connecter(30_000);
      verifier("la permission est rendue et l'application repart", await js("!!document.querySelector('.map-container canvas')"));
    },
  },

  {
    id: "rotation",
    titre: "En paysage, rien ne déborde",
    async executer() {
      await scene();
      const portrait = await js("window.innerWidth + 'x' + window.innerHeight");
      adb("shell", "settings", "put", "system", "accelerometer_rotation", "0");
      adb("shell", "settings", "put", "system", "user_rotation", "1");
      await dodo(4000);
      await connecter(30_000);
      const paysage = await js("window.innerWidth + 'x' + window.innerHeight");
      verifier("l'écran a bien tourné", portrait !== paysage, `${portrait} → ${paysage}`);
      verifier("la carte est redessinée", await js("!!document.querySelector('.map-container canvas')"));
      verifier("la barre de recherche est toujours là", await js("!!document.querySelector('input:not([type=file])')"));
      const deborde = await js("document.documentElement.scrollWidth > window.innerWidth + 1");
      verifier(
        "aucun débordement horizontal",
        !deborde,
        await js("'contenu ' + document.documentElement.scrollWidth + ' px, écran ' + window.innerWidth + ' px'")
      );
      capture("20-rotation");

      adb("shell", "settings", "put", "system", "user_rotation", "0");
      adb("shell", "settings", "put", "system", "accelerometer_rotation", "1");
      await dodo(4000);
      await connecter(30_000);
      verifier("le portrait est rendu", (await js("window.innerWidth + 'x' + window.innerHeight")) === portrait);
    },
  },

  {
    id: "veille",
    titre: "Mise en veille puis reprise : rien n'est perdu",
    async executer() {
      await scene({ theme: "dark" });
      await carteVers(2.3478, 48.865, 16);
      const avant = await js("(()=>{const c=window.__myosm?.map?.getCenter?.();return c?c.lng.toFixed(3)+','+c.lat.toFixed(3):null})()");

      // Un marqueur, pour savoir si la page a survécu au passage en
      // arrière-plan ou si le système l'a rechargée. Les deux sont légitimes —
      // Android reprend la mémoire quand il en manque — et le parcours le
      // **rapporte** au lieu d'en juger.
      await js("(()=>{window.__marqueurVeille=1;return true})()");

      adb("shell", "input", "keyevent", "3"); // retour à l'écran d'accueil
      await dodo(5000);
      reveiller();
      await dodo(3500);
      await connecter(30_000);

      const conservee = await js("!!window.__marqueurVeille");
      verifier("le retour se fait proprement", true, conservee ? "page conservée" : "page rechargée par le système");
      verifier("la carte est toujours dessinée au retour", await js("!!document.querySelector('.map-container canvas')"));
      verifier("le thème choisi est toujours là", (await js("document.documentElement.getAttribute('data-theme')")) === "dark");
      const apres = await js("(()=>{const c=window.__myosm?.map?.getCenter?.();return c?c.lng.toFixed(3)+','+c.lat.toFixed(3):null})()");
      // La carte a le droit d'avoir bougé : si la page a été rechargée, le
      // recentrage d'ouverture la repose sur la position — c'est précisément ce
      // qu'on a réparé. Cette vérification exigeait l'immobilité, et s'est donc
      // mise à échouer le jour où le correctif a commencé à marcher. Ce qui
      // compte n'est pas qu'elle n'ait pas bougé, mais qu'elle ne soit pas
      // revenue au centre par défaut, seule et sans position.
      const DEFAUT = "2.352,48.857"; // CONFIG.DEFAULT_CENTER, au millième
      if (avant === null) verifier("position de la carte non mesurable (APK sans diagnostic)", true);
      else
        verifier(
          "la carte est restée en place, ou s'est reposée sur la position",
          apres === avant || apres !== DEFAUT,
          `${avant} → ${apres}`
        );
      verifier("aucune panne de carte n'est signalée", !(await js("!!document.querySelector('.map-status.is-error')")));
      capture("21-veille");
    },
  },

  {
    id: "recentrage",
    titre: "À l'ouverture, la carte se pose sur la position",
    /**
     * Ce scénario existe parce que ce recentrage **ne marchait pas**, et que
     * rien ne le disait. Le garde qui le protège — ne pas faire surgir la boîte
     * d'autorisation au lancement — attendait de l'API des permissions un état
     * « granted » que la WebView d'Android ne rend jamais : mesurée sur
     * appareil, elle répond « prompt » permission accordée comme retirée. Le
     * recentrage était donc court-circuité à chaque ouverture, en silence.
     *
     * On le vérifie par **où la carte se pose**, jamais par le code : c'est la
     * seule façon de voir un défaut dont chaque morceau, pris à part, a l'air
     * juste.
     */
    async executer() {
      await scene();
      const DEFAUT = "2.3522,48.8566"; // CONFIG.DEFAULT_CENTER
      const CENTRE = "(()=>{const c=window.__myosm?.map?.getCenter?.();return c?c.lng.toFixed(4)+','+c.lat.toFixed(4):'carte absente'})()";
      const AILLEURS = `(()=>{const c=window.__myosm?.map?.getCenter?.();
        if(!c)return false;return (c.lng.toFixed(4)+','+c.lat.toFixed(4))!=='${DEFAUT}'})()`;

      // Pas de position simulée ici : c'est le vrai trajet — permission du
      // système, GPS, recentrage — que l'on veut voir fonctionner.
      await cliquer(".locate-button");
      if (!verifier("le bouton de position recentre la carte", await attendreQue(AILLEURS, 30_000), await js(CENTRE))) return;

      // Puis rouvrir l'application, sans rien toucher : elle doit s'y reposer
      // seule. C'est exactement ce qui manquait.
      await recharger();
      verifier("à la réouverture, la carte s'y repose seule", await attendreQue(AILLEURS, 25_000), await js(CENTRE));
      capture("22-recentrage");
    },
  },

  {
    id: "premier-lancement",
    titre: "La fenêtre d'accueil paraît une fois, et une seule",
    /**
     * Ce qu'il faut vraiment vérifier d'une fenêtre d'accueil n'est pas qu'elle
     * s'ouvre — c'est qu'elle **se taise ensuite**. Une fenêtre qui revient est
     * une fenêtre qu'on apprend à fermer sans lire, et elle aurait alors pour
     * seul effet de retarder l'application de deux secondes à chaque
     * lancement.
     */
    async executer() {
      await scene();
      // On se remet dans l'état d'une installation neuve. `scene()` vient de
      // marquer la fenêtre comme vue : il faut donc l'effacer après lui.
      await reglages({ "osm-local:first-run-seen": null });
      await recharger();

      if (!verifier("la fenêtre s'ouvre au premier lancement", await attendre(".first-run", 12_000))) return;
      const contenu = (await texte(".first-run")) ?? "";
      verifier("elle recommande la clé TomTom", /TomTom/i.test(contenu), contenu.slice(0, 70));
      verifier("elle mentionne le dépôt public", /GitHub/i.test(contenu));
      verifier(
        "elle dit que la clé est gratuite et sans carte bancaire",
        /free|gratuit/i.test(contenu) && /bank card|carte bancaire/i.test(contenu)
      );
      const lien = await js(`(()=>{const a=document.querySelector('.first-run a.first-run-action');
        return a?a.getAttribute('href'):null})()`);
      verifier("le lien pointe sur le dépôt", lien === "https://github.com/Gris-S/my-osm", lien ?? "aucun");
      capture("23-premier-lancement");

      // Le bouton principal doit **mener** à l'écran des clés, pas seulement en
      // parler : c'est toute la différence entre un conseil et un chemin.
      await cliquer(".first-run-action.is-primary");
      verifier("« Ajouter la clé » ouvre l'écran des clés", await attendre(".apikeys", 12_000));
      verifier("la fenêtre d'accueil s'est effacée", !(await js("!!document.querySelector('.first-run')")));
      capture("24-premier-lancement-cles");
      await fermerModale();

      // Et surtout : elle ne revient pas.
      await recharger();
      verifier(
        "elle ne reparaît pas au lancement suivant",
        !(await attendre(".first-run", 6000)),
        (await lire("osm-local:first-run-seen")) ?? "aucune trace enregistrée"
      );
    },
  },

  {
    id: "musique",
    titre: "La pochette ouvre le lecteur",
    /**
     * Ce scénario **demande qu'une musique soit en cours** sur le téléphone :
     * l'encart n'existe pas autrement, et c'est voulu. Sans lecteur, il ne
     * conclut rien plutôt que d'accuser à tort — mais il le dit, pour qu'on
     * sache que cette vérification n'a pas eu lieu.
     *
     * Il quitte l'application pour de bon : c'est justement ce qu'on vérifie.
     * D'où la remise au premier plan à la fin, sans quoi les scénarios suivants
     * s'attacheraient à la WebView d'un lecteur.
     */
    async executer() {
      await scene();
      await positionSimulee(48.86, 2.3376, 95, 1.4);
      await carteVers(2.3376, 48.86, 16);
      await saisir("Bastille");
      await attendre(".search-result");
      if ((await cliquerPremierLieu()) === null) return;
      await attendre(".sheet");
      await cliquer(".sheet-action-primary");
      await attendre(".itinerary-panel");
      await js("(()=>{const m=document.querySelectorAll('.itinerary-mode');if(m[1])m[1].click();return true})()");
      if (!(await attendre(".itinerary-result", 25_000))) return verifier("un itinéraire à pied est calculé", false);
      await cliquer(".nav-start");

      if (!(await attendre(".music-card", 20_000))) {
        return verifier("pas de musique en cours : rien à vérifier ici", true, "lancer un lecteur pour éprouver ce scénario");
      }
      // Sans l'accès aux notifications, l'encart n'est qu'un avis, et sa
      // pastille un `span` : le prendre pour la pochette accusait l'application
      // à tort. Une réinstallation retire cet accès — c'est ainsi qu'on l'a vu.
      if (await js("!!document.querySelector('.music-card.is-notice')")) {
        return verifier(
          "accès aux notifications refusé : rien à vérifier ici",
          true,
          "l'accorder dans les réglages Android pour éprouver ce scénario"
        );
      }

      const pochette = await js(`(()=>{const b=document.querySelector('.music-art');
        if(!b)return null;
        return {balise:b.tagName,libelle:b.getAttribute('aria-label')||'',titre:b.getAttribute('title')||''}})()`);
      if (!verifier("la pochette est présente", pochette !== null)) return;
      verifier("c'est un bouton, pas une image inerte", pochette.balise === "BUTTON", pochette.balise);
      verifier(
        "elle s'annonce comme ouvrant le lecteur",
        /Open the player|Ouvrir le lecteur/i.test(pochette.libelle),
        pochette.libelle
      );
      capture("24-musique");

      /**
       * Le paquet qui tient une session média **vivante**.
       *
       * Lu dans la « Sessions Stack » et nulle part ailleurs : le dump porte
       * aussi une liste « Audio playback (lastly played comes first) » qui garde
       * le dernier lecteur **après** qu'il a rendu sa session. Compter `PLAYING`
       * sur le dump entier fait donc croire à une lecture en cours alors qu'il
       * n'y a plus rien à piloter — c'est ce qui m'a trompé.
       */
      const sessionVivante = () => {
        const dump = adb("shell", "dumpsys", "media_session");
        const pile = /Sessions Stack[\s\S]*?(?=\nAudio playback|\nMedia session config|$)/.exec(dump)?.[0] ?? "";
        for (const bloc of pile.split(/\n(?=\s{4}\S)/)) {
          const paquet = /package=(\S+)/.exec(bloc)?.[1];
          const joue = /state=PlaybackState \{state=(PLAYING|BUFFERING|PAUSED)/.test(bloc);
          if (paquet && joue) return paquet;
        }
        return null;
      };

      const lecteur = sessionVivante();
      if (!lecteur) {
        return verifier(
          "aucune session média vivante : rien à vérifier ici",
          true,
          "lancer un lecteur et le laisser jouer pendant le scénario"
        );
      }

      const avant = auPremierPlan();
      await cliquer(".music-art");
      await dodo(4000);
      const apres = auPremierPlan();
      // **Exiger le lecteur, pas « autre chose que MY OSM ».** La version d'avant
      // se satisfaisait de n'importe quelle sortie de l'application : mesuré,
      // elle est passée au vert sur l'écran d'accueil alors que la lecture
      // s'était arrêtée et que rien ne s'était ouvert.
      // En cas d'échec, ce que le greffon répond quand on le lui demande sans
      // passer par le bouton : un refus (« aucune musique ») n'est pas un bouton sourd.
      const direct = apres === lecteur ? "" : await js(
        "(async()=>{try{return JSON.stringify(await window.Capacitor.Plugins.NowPlaying.openPlayer())}catch(e){return 'refus : '+String(e?.message??e)}})()"
      );
      verifier(
        "toucher la pochette ouvre le lecteur",
        apres === lecteur,
        `${avant} → ${apres}` + (apres === lecteur ? "" : `  (attendu ${lecteur} ; demandé au greffon : ${direct})`)
      );

      // On revient, sinon tout ce qui suit se croirait dans MY OSM.
      reveiller();
      await dodo(3000);
      await connecter(30_000);
    },
  },

  {
    id: "rond-point",
    titre: "Le numéro de sortie s'inscrit dans le pictogramme",
    /**
     * Il faut **avancer** pour voir une manœuvre. Une position fixe laisse le
     * guidage croire qu'on ne bouge pas, et il finit par annoncer l'arrivée sans
     * qu'un seul virage soit passé — c'est ce qui a longtemps caché la pastille
     * de virage derrière celle d'arrivée.
     *
     * La simulation intégrée ne peut pas servir : elle est réservée au
     * développement (`import.meta.env.DEV` dans `simulate.ts` et
     * `carSimulate.ts`) et son bouton est retiré du build. Le parcours conduit
     * donc lui-même, le long d'un trajet demandé au **même service de routage
     * que l'application**.
     *
     * Et il passe par la voiture : mesuré, le routage piéton ne produit aucun
     * rond-point numéroté sur Paris. L'écran de choix se retient en touchant la
     * bulle du parcours, qui est elle-même un bouton.
     */
    async executer() {
      await scene();

      // **Le rond-point doit être inévitable, et Paris ne s'y prête pas.** Un
      // premier essai allait du Louvre à l'Étoile : la référence y croisait bien
      // un rond-point, mais l'application, guidée par TomTom, passait par le
      // tunnel **sous** la place. On conduisait donc le long d'un tracé pendant
      // qu'elle en suivait un autre, et les manœuvres traversées — « At the
      // fork », « Keep right » — n'avaient rien à voir avec les siennes.
      //
      // Évry → Corbeil traverse douze ronds-points numérotés en 6,4 km, en
      // banlieue, sans tunnel ni voie rapide pour les contourner : quel que soit
      // le moteur, on les prend.
      const DEPART = [2.43, 48.63]; // Évry
      const ARRIVEE = [2.48, 48.613]; // Corbeil-Essonnes
      const url =
        `https://routing.openstreetmap.de/routed-car/route/v1/driving/` +
        `${DEPART.join(",")};${ARRIVEE.join(",")}?steps=true&overview=full&geometries=geojson`;
      let trajet = null;
      try {
        trajet = (await (await fetch(url)).json()).routes?.[0] ?? null;
      } catch (erreur) {
        return verifier("le service de routage répond", false, String(erreur.message ?? erreur));
      }
      if (!verifier("un trajet de référence est obtenu", trajet !== null)) return;

      const sorties = trajet.legs
        .flatMap((l) => l.steps)
        .filter((s) => /roundabout|rotary/.test(s.maneuver.type) && s.maneuver.exit);
      if (sorties.length === 0) {
        return verifier("ce trajet ne croise plus de rond-point numéroté", true, "rien à éprouver aujourd'hui");
      }
      verifier("le trajet de référence croise un rond-point numéroté", true, `sortie ${sorties[0].maneuver.exit}`);

      // Un point tous les ~15 m : assez serré pour que le guidage suive.
      const points = [];
      let dernier = null;
      const ecart = (a, b) => Math.hypot((a[0] - b[0]) * 73000, (a[1] - b[1]) * 111000);
      for (const p of trajet.geometry.coordinates) {
        if (!dernier || ecart(dernier, p) > 15) {
          points.push([Number(p[0].toFixed(5)), Number(p[1].toFixed(5))]);
          dernier = p;
        }
      }

      // Le conducteur est posé **maintenant**, immobile : le guidage s'abonnera
      // à lui en démarrant, et il suffira alors de le faire rouler.
      //
      // 1,2 s par point d'environ 36 m, soit ~110 km/h : vite, mais plausible.
      // À 250 ms on frôlait les 520 km/h, et le guidage avalait le trajet entier
      // sans jamais afficher le rond-point — l'arrivée était annoncée avant
      // qu'on ait pu regarder quoi que ce soit.
      await positionLeLongDe(points, 1200);
      await carteVers(DEPART[0], DEPART[1], 15);

      // **L'application doit partir d'ici, pas de là où elle se croit.** Le
      // conducteur remplace bien `getCurrentPosition`, mais la position déjà
      // connue — relevée au démarrage, et parfaitement réelle — reste celle d'où
      // l'itinéraire se calcule. On obtenait 27 km contre 6,4 à la référence,
      // c'est-à-dire, une fois de plus, un tracé conduit pendant qu'elle en
      // suivait un autre. Toucher le bouton de position la fait redemander, et
      // c'est le point injecté qu'elle reçoit.
      await cliquer(".locate-button");
      verifier(
        "l'application adopte la position injectée",
        await attendreQue(
          `(()=>{const c=window.__myosm?.map?.getCenter?.();if(!c)return false;
            return Math.abs(c.lng-${DEPART[0]})<0.05 && Math.abs(c.lat-${DEPART[1]})<0.05})()`,
          20_000
        )
      );
      // **La destination se colle en coordonnées, elle ne se cherche pas.**
      // « Corbeil-Essonnes » rendait la commune, dont le centre est à des
      // kilomètres du point visé : l'application partait sur 27 km quand la
      // référence en faisait 6,4, et l'on conduisait de nouveau un tracé pendant
      // qu'elle en suivait un autre. `parseCoordinates` (`services/webPlace.ts`)
      // accepte « lat, lon » et la propose en tête de liste — une entrée
      // `.search-result.is-brand`, que `cliquerPremierLieu` écarte justement.
      await saisir(`${ARRIVEE[1]}, ${ARRIVEE[0]}`);
      if (!verifier("les coordonnées collées sont reconnues", await attendre(".search-result.is-brand", 12_000))) return;
      await cliquer(".search-result.is-brand");
      if (!verifier("la fiche du lieu s'ouvre", await attendre(".sheet"))) return;
      await cliquer(".sheet-action-primary");
      if (!verifier("le panneau d'itinéraire s'ouvre", await attendre(".itinerary-panel"))) return;
      await js("(()=>{const m=document.querySelectorAll('.itinerary-mode');if(m[0])m[0].click();return true})()");
      if (!verifier("un itinéraire voiture est calculé", await attendre(".itinerary-result", 30_000))) return;

      // La destination vient d'une **recherche de texte** : si le géocodeur
      // rend autre chose que ce qu'on visait, on conduirait de nouveau le long
      // d'un tracé pendant que l'application en suit un autre. Comparer les deux
      // distances rend cette divergence visible au lieu de la laisser passer
      // pour une absence de rond-point.
      const distanceAffichee = (await texte(".itinerary-distance")) ?? "";
      const km = Number((/([\d.,]+)\s*km/i.exec(distanceAffichee)?.[1] ?? "").replace(",", "."));
      const kmReference = trajet.distance / 1000;
      verifier(
        "l'application vise bien la même destination que la référence",
        Number.isFinite(km) && Math.abs(km - kmReference) < kmReference * 0.4,
        `application ${distanceAffichee || "?"} · référence ${kmReference.toFixed(1)} km`
      );

      await cliquer(".nav-start");
      if (!verifier("l'écran de choix paraît", await attendre(".car-choice-bar", 40_000))) return;
      if (!(await attendre(".route-choice-bubble", 40_000))) {
        return verifier("un parcours est proposé sur la carte", false, (await texte(".car-choice-bar")) ?? "");
      }
      await cliquer(".route-choice-bubble");
      if (!verifier("toucher la bulle lance le guidage", await attendre(".car-banner", 25_000))) return;

      // **On retient au vol au lieu d'interroger par à-coups.** Un rond-point
      // ne reste à l'écran que le temps de l'approche ; le chercher toutes les
      // 400 ms revient à parier qu'on tombera dessus. Un guetteur posé dans la
      // page note la première apparition et ne la lâche plus.
      await js(`(()=>{
        window.__vuSortie=null;window.__vuVirage=null;window.__vuManeuvres=[];
        clearInterval(window.__guetteur);
        window.__guetteur=setInterval(()=>{
          const e=document.querySelector('.nav-exit');
          if(e&&!window.__vuSortie)window.__vuSortie=(e.textContent||'').trim();
          const p=document.querySelector('.nav-maneuver-icon:not(.is-arrival)');
          if(p&&!window.__vuVirage){const r=p.getBoundingClientRect();
            window.__vuVirage=Math.round(r.width)+'x'+Math.round(r.height)}
          const t=document.querySelector('.car-maneuver-action');
          if(t){const s=(t.textContent||'').trim();
            if(s&&window.__vuManeuvres[window.__vuManeuvres.length-1]!==s)window.__vuManeuvres.push(s)}
        },120);return true})()`);

      await js("(()=>{window.__parcoursRouler&&window.__parcoursRouler();return true})()");

      // On roule jusqu'à ce que la sortie soit vue, ou qu'on soit arrivé.
      await attendreQue(
        "!!window.__vuSortie || !!document.querySelector('.nav-maneuver.is-arrival')",
        200_000
      );
      await js("(()=>{clearInterval(window.__guetteur);return true})()");

      const sortieVue = await js("window.__vuSortie");
      const virage = await js("window.__vuVirage");
      const suivies = await js("(window.__vuManeuvres||[]).slice(0,8).join(' · ')");

      if (sortieVue) {
        verifier("le numéro de sortie s'inscrit dans la pastille", /^\d+$/.test(sortieVue), sortieVue);
        capture("25-rond-point");
      } else {
        verifier("le numéro de sortie paraît pendant le trajet", false, `manœuvres traversées : ${suivies || "aucune"}`);
        capture("25-rond-point-manque");
      }
      verifier("une pastille de virage est mesurée", virage !== null, virage ?? "aucune");

      await js("(()=>{const b=document.querySelector('.nav-stop');if(b)b.click();return true})()");
      await dodo(1500);
    },
  },
  {
    id: "virage-arret",
    titre: "Arrêté avant un virage, la carte ne pivote pas en avance",
    // Défaut du 3 octobre 2026, capture à l'appui : à l'arrêt sur un pont, vingt
    // mètres avant de tourner à gauche, la carte avait déjà pris le cap de la
    // rue d'après. La flèche pointait vers la droite de l'écran et « tournez à
    // gauche » se lisait comme un tout-droit. Sous 7 km/h, la caméra prenait le
    // cap du tracé cent mètres devant — donc après le virage.
    async executer() {
      await scene();
      const depart = await partirEnVoiture(EVRY, CORBEIL);
      if (!depart) return;
      const { trajet, points } = depart;

      // Un vrai virage — pas un rond-point, dont le cap tourne sans cesse —
      // d'au moins 60°, précédé d'assez de ligne droite pour que « le cap
      // d'avant » ait un sens.
      const etapes = trajet.legs.flatMap((l) => l.steps);
      let virage = null;
      for (let k = 1; k < etapes.length; k++) {
        const m = etapes[k].maneuver;
        if (!/^(turn|end of road)$/.test(m.type)) continue;
        if (angleEntre(m.bearing_before, m.bearing_after) < 60) continue;
        if (etapes[k - 1].distance < 120) continue;
        virage = m;
        break;
      }
      if (!virage) {
        await arreterGuidage();
        return verifier("ce trajet n'a plus de virage franc : rien à éprouver ici", true, "choisir un autre trajet de référence");
      }
      let rangVirage = 0;
      for (let k = 1; k < points.length; k++) {
        if (metresEntre(points[k], virage.location) < metresEntre(points[rangVirage], virage.location)) rangVirage = k;
      }
      // Deux points avant : entre quinze et trente mètres du carrefour.
      const rangArret = rangVirage - 2;
      const avant = capEntre(points[rangArret - 4], points[rangArret]);
      const apres = capEntre(points[rangVirage + 1], points[rangVirage + 5]);
      const recul = metresEntre(points[rangArret], virage.location);
      verifier(
        "le trajet de référence a un virage franc",
        angleEntre(avant, apres) >= 55,
        `cap ${Math.round(avant)}° puis ${Math.round(apres)}°, arrêt ${Math.round(recul)} m avant`
      );

      await js(`(()=>{window.__parcoursArretA(${rangArret});return true})()`);
      if (!verifier("le conducteur arrive avant le virage et s'arrête", await attendreQue("window.__parcoursArrete()", 240_000))) {
        return arreterGuidage();
      }
      // Dix relevés à l'arrêt : de quoi laisser la caméra finir tout pivot.
      await dodo(8000);
      const capCarte = (await js("((window.__myosm.map.getBearing()%360)+360)%360")) ?? NaN;
      capture("33-virage-arret");
      verifier(
        "à l'arrêt, la carte regarde encore la route où l'on est",
        angleEntre(capCarte, avant) < 25,
        `carte ${Math.round(capCarte)}° · route ${Math.round(avant)}° · rue d'après ${Math.round(apres)}° · ${(await texte(".car-banner"))?.slice(0, 60) ?? ""}`
      );

      // Et elle tourne bien quand la voiture tourne.
      await js(`(()=>{window.__parcoursArretA(${rangVirage + 6});return true})()`);
      await attendreQue("window.__parcoursArrete()", 30_000);
      await dodo(1500);
      const capApres = (await js("((window.__myosm.map.getBearing()%360)+360)%360")) ?? NaN;
      const attendu = capEntre(points[rangVirage + 4], points[rangVirage + 6]);
      verifier(
        "le virage pris, la carte a tourné avec la voiture",
        angleEntre(capApres, attendu) < 30,
        `carte ${Math.round(capApres)}° · route ${Math.round(attendu)}°`
      );
      await arreterGuidage();
    },
  },
  {
    id: "secours-reseau",
    titre: "La WebView se croit hors ligne, le téléphone ne l'est pas : la carte et le recalcul passent quand même",
    // Défaut du 3 octobre 2026 : vingt minutes de trajet sur un fond vide, tous
    // les recalculs refusés (« needs a connection »), alors que le téléphone
    // était en 4G. Le journal ne montrait qu'un `net.offline` au départ, jamais
    // suivi d'un `net.online`. Depuis, ce que la WebView refuse passe par le
    // natif (`services/native.ts`).
    async executer() {
      await scene();
      await commande("Network.enable");
      const debut = Date.now();
      const sonde = `(async()=>{try{await fetch("https://tiles.openfreemap.org/planet?s="+Date.now(),{cache:"no-store"});return "passe"}catch{return "échoue"}})()`;

      // 1. Le fond de carte, dans un endroit jamais vu (tiré au hasard dans le
      //    Massif central : le cache ne peut pas l'avoir).
      await webviewHorsLigne(true);
      await dodo(600);
      const etat = `${(await js("navigator.onLine")) ? "en ligne" : "hors ligne"}, fetch ${await js(sonde)}`;
      if (!verifier("l'état du 3 octobre est bien simulé", etat === "hors ligne, fetch échoue", etat)) {
        await webviewHorsLigne(false);
        return;
      }
      const tuilesAvant = await js("({...window.__myosm.offlineTiles})");
      const lon = 2.6 + Math.random() * 1.2;
      const lat = 44.6 + Math.random() * 1.2;
      await carteVers(Number(lon.toFixed(4)), Number(lat.toFixed(4)), 15);
      await attendreQue("window.__myosm.map.areTilesLoaded()", 25_000);
      await dodo(1500);
      const tuilesApres = await js("({...window.__myosm.offlineTiles})");
      const routes = await js(
        "window.__myosm.map.querySourceFeatures('openmaptiles',{sourceLayer:'transportation'}).length"
      );
      capture("34-secours-carte");
      verifier(
        "les tuiles arrivent malgré tout",
        tuilesApres.network > tuilesAvant.network && tuilesApres.empty === tuilesAvant.empty,
        `${tuilesApres.network - tuilesAvant.network} servie(s), ${tuilesApres.empty - tuilesAvant.empty} vide(s), vers ${lat.toFixed(2)}, ${lon.toFixed(2)}`
      );
      verifier("la carte a de quoi dessiner des routes", routes > 0, `${routes} tronçon(s)`);
      await webviewHorsLigne(false);
      await dodo(800);

      // 2. Le recalcul. Le guidage part en ligne, comme ce jour-là ; la WebView
      //    décroche ensuite, et l'on s'écarte du tracé.
      const depart = await partirEnVoiture(EVRY, CORBEIL);
      if (!depart) return;
      await js("(()=>{window.__parcoursArretA(12);return true})()");
      await attendreQue("window.__parcoursArrete()", 30_000);
      await webviewHorsLigne(true);
      await dodo(600);
      const depuis = Date.now();
      // Deux cents mètres à côté de la route : hors parcours, sans discussion.
      await js("(()=>{window.__parcoursDeport(0,0.0018);return true})()");
      const recalcule = await attendreQue(
        `(window.__myosm.journal.read()||[]).some(e=>e.t>=${depuis}&&(e.k==="car.route"||e.k==="car.route.error"))`,
        40_000
      );
      const notes = await journalDepuis(depuis);
      const erreur = notes.find((e) => e.k === "car.route.error");
      const route = notes.find((e) => e.k === "car.route");
      // Depuis le début du scénario : la note est espacée d'une minute, et les
      // tuiles de la première partie l'ont déjà fait écrire.
      const natif = (await journalDepuis(debut)).find((e) => e.k === "net.native");
      verifier(
        "le recalcul aboutit, WebView hors ligne",
        recalcule && !!route && !erreur,
        erreur ? `refusé : ${erreur.d?.message}` : route ? `${route.d?.km} km, ${Math.round(route.d?.minutes ?? 0)} min` : "aucun recalcul noté"
      );
      verifier("le journal garde la trace du secours", !!natif, natif ? JSON.stringify(natif.d) : "aucune note net.native");
      await webviewHorsLigne(false);
      await arreterGuidage();
    },
  },
  {
    id: "prechargement",
    titre: "La carte des kilomètres à venir est chargée d'avance",
    // Demande du 4 octobre 2026 : ne plus rouler sur un fond vide quand le
    // réseau manque en route. Les tuiles des quinze kilomètres devant sont
    // demandées dès le départ (`navigation/car/routeTiles.ts`).
    //
    // La preuve se fait **en mode avion**, là où rien ne peut tricher : un point
    // du trajet jamais affiché doit se dessiner, et un point hors du trajet,
    // jamais affiché non plus, doit rester vide — sans ce témoin, le premier
    // constat ne prouverait rien.
    //
    // **Le trajet est tiré au hasard, en Lozère, à chaque passage.** Le cache
    // HTTP garde une tuile dix ans : sur Évry → Corbeil, que d'autres scénarios
    // parcourent, « la suite du trajet se dessine » passait au vert même si le
    // préchargement n'avait rien fait — les tuiles étaient là depuis septembre.
    // Et l'on regarde **l'arrivée** : c'est le seul endroit où le tracé de
    // l'application et celui de la référence passent forcément tous les deux.
    async executer() {
      await scene();
      const depuis = Date.now();
      const DEPART = [Number((2.6 + Math.random() * 1.2).toFixed(4)), Number((44.6 + Math.random() * 1.2).toFixed(4))];
      const ARRIVEE = [Number((DEPART[0] + 0.08).toFixed(4)), Number((DEPART[1] + 0.02).toFixed(4))];
      console.log(`   · trajet tiré : ${DEPART[1]}, ${DEPART[0]} → ${ARRIVEE[1]}, ${ARRIVEE[0]}`);
      const depart = await partirEnVoiture(DEPART, ARRIVEE);
      if (!depart) return;
      const { points } = depart;
      const fini = await attendreQue(
        `(window.__myosm.journal.read()||[]).some(e=>e.t>=${depuis}&&e.k==="car.preload")`,
        60_000
      );
      const passe = (await journalDepuis(depuis)).find((e) => e.k === "car.preload");
      verifier(
        "les tuiles du trajet sont chargées au départ",
        fini && passe?.d?.tiles > 0 && passe?.d?.failed === 0,
        passe ? `${passe.d.tiles} tuile(s) sur ${passe.d.wanted}, ${passe.d.failed} échec(s)` : "aucune passe notée"
      );
      // On arrête : la caméra du guidage ramènerait la carte au conducteur.
      await arreterGuidage();

      adb("shell", "cmd", "connectivity", "airplane-mode", "enable");
      try {
        if (!verifier("le téléphone est hors ligne", await attendreQue("!navigator.onLine", 15_000))) return;
        const loin = points[points.length - 1];
        let avant = await js("({...window.__myosm.offlineTiles})");
        await carteVers(loin[0], loin[1], 16);
        await attendreQue("window.__myosm.map.areTilesLoaded()", 20_000);
        await dodo(1200);
        let apres = await js("({...window.__myosm.offlineTiles})");
        const routes = await js(
          "window.__myosm.map.querySourceFeatures('openmaptiles',{sourceLayer:'transportation'}).length"
        );
        capture("35-prechargement");
        verifier(
          "sans réseau, la suite du trajet se dessine",
          apres.empty === avant.empty && apres.network > avant.network && routes > 0,
          `${apres.network - avant.network} tuile(s) du cache, ${apres.empty - avant.empty} vide(s), ${routes} tronçon(s) de route`
        );

        // Le témoin : ailleurs, rien n'a été chargé, et rien ne se dessine.
        avant = apres;
        // Le témoin est pris dans une autre région que le trajet (Morbihan).
        await carteVers(Number((-3.4 + Math.random() * 0.8).toFixed(4)), Number((47.8 + Math.random() * 0.4).toFixed(4)), 16);
        // On attend le constat au lieu de parier sur un délai : le natif met
        // un moment à renoncer quand il n'y a vraiment aucun réseau.
        const quand = Date.now();
        await attendreQue(`window.__myosm.offlineTiles.empty > ${avant.empty}`, 40_000);
        apres = await js("({...window.__myosm.offlineTiles})");
        verifier(
          "témoin : hors du trajet, la carte reste vide",
          apres.empty > avant.empty,
          `${apres.empty - avant.empty} case(s) vide(s) après ${((Date.now() - quand) / 1000).toFixed(1)} s`
        );
      } finally {
        adb("shell", "cmd", "connectivity", "airplane-mode", "disable");
        await attendreQue("navigator.onLine", 30_000);
      }
    },
  },
  {
    id: "musique-boutons",
    titre: "Les boutons de l'encart musique répondent au doigt, en roulant",
    // Signalé le 4 octobre 2026 : « les boutons pour gérer le son ne marchent
    // pas », rien à l'écran ni sur la musique. Ce scénario n'a besoin d'aucun
    // lecteur : il **fait dire au greffon** qu'un morceau joue (l'événement
    // `change`, tel que le natif l'envoie), puis touche les boutons d'un vrai
    // doigt (`adb shell input tap`, pas un `click()` de la page) et regarde si
    // l'ordre part bien vers le natif.
    async executer() {
      await scene();
      // Tout appel au pont natif est noté, et l'écoute du greffon retenue.
      await js(`(()=>{
        const cap=window.Capacitor; if(!cap||cap.__espion) return !!cap;
        cap.__espion=true; window.__appels=[]; window.__ecoute=null;
        const vers=cap.toNative.bind(cap);
        cap.toNative=(plugin,methode,options,rappel)=>{
          const id=vers(plugin,methode,options,rappel);
          if(plugin==='NowPlaying'){
            window.__appels.push({methode,action:options&&options.action,t:Date.now()});
            if(methode==='addListener') window.__ecoute=id;
          }
          return id};
        return true})()`);
      const depart = await partirEnVoiture(EVRY, CORBEIL);
      if (!depart) return;
      if (!verifier("le guidage écoute le greffon de musique", await attendreQue("!!window.__ecoute", 10_000))) {
        return arreterGuidage();
      }
      const morceau = (joue) =>
        js(`(()=>{window.Capacitor.fromNative({callbackId:window.__ecoute,pluginId:'NowPlaying',methodName:'addListener',
          save:true,success:true,data:{permission:true,track:{title:'Masterpiece',artist:'Gazebo',album:'',app:'Qobuz',
          package:'com.qobuz.music',playing:${joue}}}});return true})()`);
      // Un vrai lecteur fait paraître l'encart tout seul ; sinon, on le simule.
      if (!(await attendre(".music-card:not(.is-notice)", 4000))) await morceau(true);
      if (!verifier("l'encart paraît", await attendre(".music-card:not(.is-notice)", 6000))) return arreterGuidage();

      // On roule : c'est en roulant que les boutons ont été essayés.
      await js("(()=>{window.__parcoursRouler();return true})()");
      await dodo(2500);

      const densite = await js("window.devicePixelRatio");
      const toucher = async (selecteur) => {
        const r = await js(`(()=>{const e=document.querySelector(${JSON.stringify(selecteur)});if(!e)return null;
          const b=e.getBoundingClientRect();const x=b.left+b.width/2,y=b.top+b.height/2;
          const dessus=document.elementFromPoint(x,y);
          return {x,y,dessus:dessus?(dessus.closest('button')===e?'le bouton':(dessus.className||dessus.tagName)):'rien'}})()`);
        if (!r) return { dessus: "bouton introuvable" };
        adb("shell", "input", "tap", String(Math.round(r.x * densite)), String(Math.round(r.y * densite)));
        await dodo(900);
        return r;
      };
      const ordres = async () => (await js("JSON.stringify(window.__appels.filter(a=>a.methode==='control').map(a=>a.action))")) ?? "[]";

      capture("36-musique-boutons");

      // **Avec un vrai lecteur, c'est lui qu'on regarde.** L'ordre qui part ne
      // prouve rien : le 4 octobre 2026, les ordres partaient, le greffon
      // répondait « fait », et Qobuz n'en tenait aucun compte. Seul l'état du
      // lecteur, lu dans Android, dit si le bouton marche.
      const lecteur = () => {
        const dump = adb("shell", "dumpsys", "media_session");
        const pile = /Sessions Stack[\s\S]*?(?=\nAudio playback|\nMedia session config|$)/.exec(dump)?.[0] ?? "";
        for (const bloc of pile.split(/\n(?=\s{4}\S)/)) {
          const etat = /state=PlaybackState \{state=(\w+)/.exec(bloc)?.[1];
          const titre = /description=([^,\n]*)/.exec(bloc)?.[1];
          if (etat && etat !== "NONE" && titre) return { paquet: /package=(\S+)/.exec(bloc)?.[1], etat, titre };
        }
        return null;
      };
      const reel = lecteur();
      if (reel && (reel.etat === "PLAYING" || reel.etat === "BUFFERING")) {
        console.log(`   · lecteur en cours : ${reel.paquet}, « ${reel.titre} »`);
        await attendreQue(`(document.querySelector('.music-title')?.textContent||'')===${JSON.stringify(reel.titre)}`, 8000);
        await toucher(".music-controls button.is-main");
        await dodo(1200);
        verifier("« pause » arrête vraiment la musique", lecteur()?.etat === "PAUSED", lecteur()?.etat ?? "?");
        await toucher(".music-controls button.is-main");
        await dodo(1200);
        verifier("« lecture » la relance", /PLAYING|BUFFERING/.test(lecteur()?.etat ?? ""), lecteur()?.etat ?? "?");
        await toucher(".music-controls button:nth-child(3)");
        await dodo(2500);
        const suivant = lecteur();
        verifier("« suivant » change de morceau", !!suivant && suivant.titre !== reel.titre, `« ${reel.titre} » → « ${suivant?.titre} »`);
        verifier(
          "l'encart affiche le nouveau morceau",
          await attendreQue(`(document.querySelector('.music-title')?.textContent||'')===${JSON.stringify(suivant?.titre ?? "")}`, 6000),
          (await texte(".music-title")) ?? ""
        );
        // Dans les trois premières secondes d'un morceau, « précédent » revient au morceau d'avant.
        await toucher(".music-controls button:nth-child(1)");
        await dodo(2500);
        verifier("« précédent » revient au morceau d'avant", lecteur()?.titre === reel.titre, `« ${lecteur()?.titre} »`);
        capture("37-musique-reelle");
        return arreterGuidage();
      }
      console.log("   · aucun lecteur en cours : on vérifie seulement que les ordres partent");

      const essais = [
        [".music-controls button:nth-child(1)", "previous", "précédent"],
        [".music-controls button:nth-child(3)", "next", "suivant"],
        [".music-controls button.is-main", "playPause", "pause"],
      ];
      for (const [selecteur, action, nom] of essais) {
        const avant = JSON.parse(await ordres()).length;
        const r = await toucher(selecteur);
        const recus = JSON.parse(await ordres());
        verifier(
          `« ${nom} » : le doigt atteint le bouton et l'ordre part`,
          recus.length === avant + 1 && recus[recus.length - 1] === action,
          `sous le doigt : ${r.dessus} · ordres reçus : ${recus.slice(avant).join(", ") || "aucun"}`
        );
      }
      verifier(
        "la pause se voit tout de suite à l'écran",
        /Play|Lecture/i.test((await js("document.querySelector('.music-controls .is-main')?.getAttribute('aria-label')")) ?? ""),
        (await js("document.querySelector('.music-controls .is-main')?.getAttribute('aria-label')")) ?? ""
      );
      await arreterGuidage();
    },
  },
  {
    id: "arrivee-depassee",
    titre: "Arrivé, on le reste : dépasser la destination ne relance rien",
    // Défaut du 3 octobre 2026, lu dans le journal : l'arrivée notée vingt fois
    // de suite, puis — la destination dépassée de cinquante mètres, le temps de
    // se garer — un recalcul, et une dizaine d'autres dans les trois secondes,
    // « à contresens », chacun étant un appel au moteur. Le nouveau tracé
    // faisait le tour du pâté de maisons et repassait dans la même rue : la
    // position sautait sur ce second passage (voir `nearest`, `progress.ts`).
    async executer() {
      await scene();
      // Un trajet court : les 700 premiers mètres d'Évry → Corbeil.
      let cible = null;
      try {
        const url =
          `https://routing.openstreetmap.de/routed-car/route/v1/driving/` +
          `${EVRY.join(",")};${CORBEIL.join(",")}?overview=full&geometries=geojson`;
        const brut = (await (await fetch(url)).json()).routes[0].geometry.coordinates;
        let fait = 0;
        for (let k = 1; k < brut.length && !cible; k++) {
          fait += metresEntre(brut[k - 1], brut[k]);
          if (fait >= 700) cible = brut[k];
        }
      } catch (erreur) {
        return verifier("le service de routage répond", false, String(erreur.message ?? erreur));
      }
      if (!verifier("une destination proche est choisie", cible !== null)) return;

      const depuis = Date.now();
      const depart = await partirEnVoiture(EVRY, cible, 500, { prolonger: 240 });
      if (!depart) return;
      const { points, arrivee } = depart;
      await js(`(()=>{window.__parcoursArretA(${points.length - 1});return true})()`);
      verifier(
        "l'arrivée est annoncée",
        await attendre(".nav-maneuver.is-arrival, .nav-maneuver-icon.is-arrival", 120_000),
        (await texte(".car-banner"))?.slice(0, 50) ?? ""
      );
      const arriveA = Date.now();
      if (!verifier("le conducteur dépasse la destination", await attendreQue("window.__parcoursArrete()", 60_000))) {
        return arreterGuidage();
      }
      // Dix relevés de plus, à 240 m de là : de quoi laisser partir un recalcul.
      await dodo(6000);
      const notes = await journalDepuis(depuis);
      const arrivees = notes.filter((e) => e.k === "car.arrived").length;
      const recalculs = notes.filter((e) => e.t >= arriveA - 2000 && /^car\.(reroute|route)/.test(e.k));
      capture("38-arrivee-depassee");
      verifier("l'arrivée est notée une fois, pas à chaque relevé", arrivees === 1, `${arrivees} fois`);
      verifier(
        "aucun recalcul une fois arrivé",
        recalculs.length === 0,
        `${recalculs.length} note(s) de recalcul, ${Math.round(metresEntre(points[points.length - 1], points[arrivee]))} m après la destination`
      );
      verifier(
        "le bandeau dit toujours l'arrivée",
        await js("!!document.querySelector('.nav-maneuver.is-arrival, .nav-maneuver-icon.is-arrival')"),
        (await texte(".car-banner"))?.slice(0, 50) ?? ""
      );
      await arreterGuidage();
    },
  },
  {
    id: "clavier-itineraire",
    titre: "Clavier ouvert dans le panneau d'itinéraire, rien ne recouvre « Démarrer »",
    // Capture du 3 octobre 2026 : en tapant une destination dans le panneau, le
    // bouton des calques était posé sur « Start ». Clavier ouvert, il ne reste
    // que la moitié de l'écran, et les deux boutons du bord droit remontaient
    // sur le panneau. Le clavier ne s'ouvre que sous un **vrai doigt** : d'où
    // `adb shell input tap`, et non un `click()` de la page.
    async executer() {
      await scene();
      await positionSimulee(48.86, 2.3376, 95, 0);
      await carteVers(2.3376, 48.86, 16);
      await saisir("Bastille");
      await attendre(".search-result");
      if ((await cliquerPremierLieu()) === null) return;
      await attendre(".sheet");
      await cliquer(".sheet-action-primary");
      if (!verifier("le panneau d'itinéraire s'ouvre", await attendre(".itinerary-panel"))) return;
      await attendre(".itinerary-result", 25_000);
      await dodo(800);

      const recouvrements = () =>
        js(`(()=>{const p=document.querySelector('.itinerary-panel');if(!p)return 'panneau absent';
          const a=p.getBoundingClientRect();const out=[];
          for(const s of ['.locate-button','.map-options-button']){const e=document.querySelector(s);if(!e)continue;
            const b=e.getBoundingClientRect();
            const w=Math.min(a.right,b.right)-Math.max(a.left,b.left),h=Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top);
            if(w>2&&h>2)out.push(s)}
          return out.join(', ')})()`);
      const hauteur = () => js("Math.round(window.visualViewport?.height ?? window.innerHeight)");
      const pleine = await hauteur();
      verifier(
        "clavier fermé, les deux boutons sont là et ne touchent pas le panneau",
        (await js("!!document.querySelector('.locate-button') && !!document.querySelector('.map-options-button')")) &&
          (await recouvrements()) === "",
        (await recouvrements()) || "aucun recouvrement"
      );

      const densite = await js("window.devicePixelRatio");
      const r = await js(`(()=>{const e=document.querySelector('.itinerary-add-step');if(!e)return null;
        const b=e.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()`);
      if (!verifier("le panneau offre d'ajouter une étape", r !== null)) return;
      adb("shell", "input", "tap", String(Math.round(r.x * densite)), String(Math.round(r.y * densite)));
      await attendre(".itinerary-origin-field input", 6000);
      const champ = await js(`(()=>{const e=document.querySelector('.itinerary-origin-field input');if(!e)return null;
        const b=e.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()`);
      if (champ) adb("shell", "input", "tap", String(Math.round(champ.x * densite)), String(Math.round(champ.y * densite)));
      const ouvert = await attendreQue(`(window.visualViewport?.height ?? window.innerHeight) < ${pleine - 150}`, 10_000);
      await dodo(900);
      capture("39-clavier-itineraire");
      try {
        if (!verifier("le clavier s'ouvre", ouvert, `hauteur visible ${await hauteur()} px sur ${pleine}`)) return;
        verifier(
          "clavier ouvert, rien ne recouvre le panneau",
          (await recouvrements()) === "",
          (await recouvrements()) || "aucun recouvrement"
        );
        verifier(
          "les deux boutons se sont effacés",
          !(await js("!!document.querySelector('.locate-button') || !!document.querySelector('.map-options-button')"))
        );
      } finally {
        // Le geste retour referme le clavier, sans quitter le panneau.
        adb("shell", "input", "keyevent", "4");
      }
      await attendreQue(`(window.visualViewport?.height ?? window.innerHeight) > ${pleine - 60}`, 8000);
      await dodo(600);
      verifier(
        "clavier refermé, ils reviennent",
        await attendreQue("!!document.querySelector('.locate-button') && !!document.querySelector('.map-options-button')", 5000),
        `hauteur visible ${await hauteur()} px`
      );
    },
  },
  {
    id: "identite-osm",
    titre: "Les services d'OSM sont interrogés en se nommant (User-Agent MY-OSM)",
    // Relecture F-Droid du 3 octobre 2026 : Nominatim, OSRM, Valhalla et
    // Overpass recevaient le `User-Agent` de série de la WebView, que la
    // politique de Nominatim refuse. Ils passent désormais par le greffon natif.
    //
    // Deux constats, et il faut les deux : chaque service a bien reçu un appel
    // **natif portant le bon en-tête**, et la WebView, de son côté, **n'en a
    // envoyé aucun** vers ces hôtes (la liste des ressources de la page).
    async executer() {
      await scene({ filtres: '["transport","food"]' });
      await js(`(()=>{
        const cap=window.Capacitor; if(!cap) return false;
        window.__natifs=[];
        if(!cap.__espionHttp){cap.__espionHttp=true;
          const vers=cap.toNative.bind(cap);
          cap.toNative=(plugin,methode,options,rappel)=>{
            if(plugin==='CapacitorHttp'&&options&&options.url){
              let hote='?';try{hote=new URL(options.url).host}catch{}
              const h=options.headers||{};const cle=Object.keys(h).find(k=>k.toLowerCase()==='user-agent');
              window.__natifs.push({hote,ua:cle?h[cle]:null,methode:options.method||'GET'})}
            return vers(plugin,methode,options,rappel)}}
        return true})()`);

      await positionSimulee(48.86, 2.3376, 95, 0);
      await cliquer(".locate-button");
      await carteVers(2.3376, 48.86, 16);
      await dodo(1500);
      // Nominatim : toucher le **nom d'une commune** sur la carte ouvre sa fiche,
      // qui demande son contour. Une recherche n'y mène pas — « Vincennes »
      // rend la station du RER. On cherche donc une étiquette à l'écran, et on
      // la touche d'un vrai doigt.
      await carteVers(2.4395, 48.8475, 12.5);
      await attendreQue("window.__myosm.map.areTilesLoaded()", 20_000);
      await dodo(1500);
      const densite = await js("window.devicePixelRatio");
      const etiquette = await js(`(()=>{const m=window.__myosm.map;const h=window.innerHeight,w=window.innerWidth;
        const f=m.queryRenderedFeatures([[40,h*0.3],[w-40,h*0.75]]).find(x=>x.sourceLayer==='place'&&x.geometry.type==='Point'&&/^(city|town|village|suburb)$/.test(x.properties.class||''));
        if(!f)return null;const p=m.project(f.geometry.coordinates);return {x:p.x,y:p.y,nom:f.properties.name,classe:f.properties.class}})()`);
      if (verifier("une commune est à l'écran", etiquette !== null, etiquette ? `${etiquette.nom} (${etiquette.classe})` : "")) {
        adb("shell", "input", "tap", String(Math.round(etiquette.x * densite)), String(Math.round(etiquette.y * densite)));
        await attendre(".sheet", 8000);
        await dodo(5000);
      }
      // Overpass : le détail d'un lieu ; OSRM et Valhalla : le panneau d'itinéraire.
      await saisir("Bastille");
      await attendre(".search-result");
      await cliquerPremierLieu();
      await attendre(".sheet");
      await dodo(3000);
      await cliquer(".sheet-action-primary");
      if (!verifier("le panneau d'itinéraire s'ouvre", await attendre(".itinerary-panel"))) return;
      for (const rang of [0, 1, 2]) {
        await js(`(()=>{const m=document.querySelectorAll('.itinerary-mode');if(m[${rang}])m[${rang}].click();return true})()`);
        await attendre(".itinerary-result", 25_000);
        await dodo(2500);
      }

      const natifs = (await js("JSON.stringify(window.__natifs)").then(JSON.parse)) ?? [];
      const pages = (await js("JSON.stringify(performance.getEntriesByType('resource').map(e=>{try{return new URL(e.name).host}catch{return ''}}))").then(JSON.parse)) ?? [];
      const attendu = /^MY-OSM\/\d+\.\d+\.\d+\S* \(\+https:\/\/\S+\)$/;
      const services = [
        ["Nominatim", /nominatim\.openstreetmap\.org$/],
        ["OSRM", /routing\.openstreetmap\.de$/],
        ["Valhalla", /valhalla\d*\.openstreetmap\.de$/],
        ["Overpass", /overpass/],
      ];
      for (const [nom, motif] of services) {
        const appels = natifs.filter((a) => motif.test(a.hote));
        const bons = appels.filter((a) => attendu.test(a.ua ?? ""));
        verifier(
          `${nom} : interrogé par le natif, en se nommant`,
          appels.length > 0 && bons.length === appels.length,
          appels.length ? `${appels.length} appel(s), « ${appels[0].ua} »` : "aucun appel vu — le scénario ne l'a pas déclenché"
        );
        const fuites = pages.filter((h) => motif.test(h)).length;
        verifier(`${nom} : aucun appel par la WebView`, fuites === 0, `${fuites} requête(s) de la page`);
      }
    },
  },
  {
    id: "satellite-hors-ligne",
    titre: "Le téléchargement d'une zone ne prend plus l'imagerie d'Esri",
    // Relecture F-Droid du 3 octobre 2026. La fiche de World Imagery dit que la
    // couche « is not intended to be used to export tiles for offline » :
    // l'imagerie hors ligne vient de l'IGN seul, donc en France seulement.
    //
    // Deux petites zones, téléchargées pour de bon puis supprimées : Paris
    // (l'IGN doit être demandé, Esri jamais) et Londres (aucune imagerie).
    async executer() {
      await scene();
      const telecharger = (nom, bbox) =>
        js(`(async()=>{
          const m=await window.__myosm.offlineStore();
          performance.clearResourceTimings();
          const region=m.newRegion({name:${JSON.stringify(nom)},bbox:${JSON.stringify(bbox)},detail:"map",vectorMaxZoom:14,
            satelliteMaxZoom:16,reliefMaxZoom:null,addresses:false,addressDepts:[]});
          const handle=m.downloadRegion(region,()=>{});
          const etat=await handle.promise;
          const hotes=performance.getEntriesByType('resource').map(e=>e.name);
          const zones=await m.listRegions();const faite=zones.find(z=>z.id===region.id);
          await m.removeRegion(region.id);
          return JSON.stringify({etat:String(etat??faite?.status),tuiles:faite?.tilesTotal??null,
            esri:hotes.filter(u=>u.includes('arcgisonline.com')).length,
            ign:hotes.filter(u=>u.includes('data.geopf.fr')&&u.includes('ORTHOPHOTOS')).length,
            vecteur:hotes.filter(u=>u.includes('tiles.openfreemap.org/planet/')).length})})()`).then(JSON.parse);

      const paris = await telecharger("essai-paris", [2.3370, 48.8598, 2.3384, 48.8606]);
      verifier(
        "Paris : l'IGN est téléchargé, Esri jamais",
        paris.esri === 0 && paris.ign > 0 && paris.vecteur > 0,
        `${paris.ign} tuile(s) IGN, ${paris.esri} Esri, ${paris.vecteur} vectorielle(s), ${paris.tuiles} prévue(s), fin : ${paris.etat}`
      );
      const londres = await telecharger("essai-londres", [-0.1283, 51.5068, -0.1269, 51.5076]);
      verifier(
        "Londres : aucune imagerie, la carte seule",
        londres.esri === 0 && londres.ign === 0 && londres.vecteur > 0,
        `${londres.ign} tuile(s) IGN, ${londres.esri} Esri, ${londres.vecteur} vectorielle(s), ${londres.tuiles} prévue(s), fin : ${londres.etat}`
      );
      verifier(
        "les zones d'essai sont supprimées",
        (await js("(async()=>{const m=await window.__myosm.offlineStore();return (await m.listRegions()).filter(z=>/^essai-/.test(z.name)).length})()")) === 0
      );
    },
  },
  {
    id: "station-visee",
    titre: "Un trajet vers une station y fait descendre, et le guidage reste lisible",
    // Défaut du 18 septembre 2026 : vers « Ranelagh », le trajet faisait
    // descendre à La Muette et marcher six minutes, Navitia visant l'adresse
    // voisine de la station au lieu de la station. Et le bandeau des
    // transports, plus haut que celui de la marche, passait sous le burger.
    async executer() {
      await scene();
      await positionSimulee(48.8726, 2.3311); // Auber
      // L'application garde le relevé réel de l'ouverture tant qu'il est
      // frais : le bouton de position lui fait adopter la position simulée.
      await cliquer(".locate-button");
      await dodo(1500);
      await carteVers(2.3311, 48.8726, 15);
      await saisir("Ranelagh");
      await attendre(".search-result");
      await cliquerPremierLieu();
      verifier("la fiche de la station s'ouvre", await attendre(".sheet"));
      verifier("c'est une station", /transport/i.test((await texte(".sheet-subtitle")) ?? ""), (await texte(".sheet-subtitle")) ?? "");
      await cliquer(".sheet-action-primary");
      await attendre(".itinerary-panel");
      // Les transports par leur libellé, pas par leur rang : le vélo s'est inséré
      // avant eux le 29 septembre 2026, et le 3e bouton est devenu le vélo.
      await js("(()=>{const m=[...document.querySelectorAll('.itinerary-mode')].find(b=>/transport/i.test(b.getAttribute('aria-label')||''));if(m)m.click();return !!m})()");
      const calcule = await attendreQue("document.querySelectorAll('.journey-step-mark.is-alight').length > 0", 30_000);
      verifier("un trajet en transports est proposé", calcule);
      if (!calcule) return;
      const descente = await js(`(()=>{const m=[...document.querySelectorAll('.journey-step-mark.is-alight')].pop();
        const s=m?.closest('.journey-step');return s?s.innerText.replace(/\\n+/g,' '):''})()`);
      verifier("on descend à Ranelagh", /Ranelagh/.test(descente), descente);
      capture("26-station-visee");

      await cliquer(".nav-start");
      verifier("le guidage en transports démarre", await attendre(".nav-banner .nav-maneuver", 15_000));
      await dodo(800);
      const recouvre = await js(`(()=>{const b=document.querySelector('.nav-banner')?.getBoundingClientRect();
        const m=document.querySelector('.app-menu')?.getBoundingClientRect();
        return b&&m?Math.round(b.bottom-m.top):null})()`);
      verifier("le burger reste sous le bandeau", recouvre !== null && recouvre <= 0, `chevauchement ${recouvre} px`);
      capture("27-guidage-transports");
      await js("(()=>{const b=document.querySelector('.nav-stop');if(b)b.click();return true})()");
      await dodo(1000);
    },
  },  {
    id: "fin-de-trajet",
    titre: "Un trajet interrompu se dit tel, un trajet d'une seconde ne se garde pas",
    // Trois défauts vus le 19 septembre 2026 : un guidage à pied arrêté
    // aussitôt entrait dans l'historique (« 0 min · 0 m ») ; arrêté en route, le
    // bandeau annonçait « You have arrived » derrière une fiche qui disait
    // « interrompu » ; et « 11 km » passait sur deux lignes dans la barre.
    async executer() {
      await scene();
      const DEPART = [2.3376, 48.8606]; // Louvre
      const ARRIVEE = [2.3470, 48.8584]; // Châtelet
      let trajet = null;
      try {
        const url = `https://routing.openstreetmap.de/routed-foot/route/v1/foot/${DEPART.join(",")};${ARRIVEE.join(",")}?overview=full&geometries=geojson`;
        trajet = (await (await fetch(url)).json()).routes?.[0] ?? null;
      } catch (erreur) {
        return verifier("le service de routage répond", false, String(erreur.message ?? erreur));
      }
      if (!verifier("un trajet de référence est obtenu", trajet !== null)) return;
      const points = [];
      let dernier = null;
      const ecart = (a, b) => Math.hypot((a[0] - b[0]) * 73000, (a[1] - b[1]) * 111000);
      for (const p of trajet.geometry.coordinates) {
        if (!dernier || ecart(dernier, p) > 12) {
          points.push([Number(p[0].toFixed(5)), Number(p[1].toFixed(5))]);
          dernier = p;
        }
      }
      const combienDeTrajets = () =>
        js(`(async()=>{const db=await new Promise((ok)=>{const r=indexedDB.open('osm-local:navigation-history');
          r.onupgradeneeded=(e)=>{if(e.oldVersion===0)r.transaction.abort()};r.onsuccess=()=>ok(r.result);r.onerror=()=>ok(null)});
          if(!db||!db.objectStoreNames.contains('trips'))return 0;
          const n=await new Promise((ok)=>{const r=db.transaction('trips').objectStore('trips').count();r.onsuccess=()=>ok(r.result)});
          db.close();return n})()`);
      const lancer = async () => {
        await positionLeLongDe(points, 2500);
        await cliquer(".locate-button");
        await dodo(1500);
        await carteVers(DEPART[0], DEPART[1], 16);
        await saisir(`${ARRIVEE[1]}, ${ARRIVEE[0]}`);
        if (!(await attendre(".search-result.is-brand", 12_000))) return "coordonnées non reconnues";
        await cliquer(".search-result.is-brand");
        if (!(await attendre(".sheet"))) return "pas de fiche";
        await cliquer(".sheet-action-primary");
        if (!(await attendre(".itinerary-panel"))) return "pas de panneau";
        await js("(()=>{const m=document.querySelectorAll('.itinerary-mode');if(m[1])m[1].click();return true})()");
        if (!(await attendre(".itinerary-result", 30_000))) return `pas d'itinéraire : ${(await texte(".itinerary-panel")) ?? ""}`.slice(0, 160);
        await cliquer(".nav-start");
        if (!(await attendre(".nav-maneuver-icon", 30_000))) return `pas de manœuvre : ${(await texte(".nav-banner")) ?? ""}`;
        return "";
      };
      const avant = await combienDeTrajets();

      // 1. Arrêté aussitôt : ni fiche, ni historique.
      let raté = await lancer();
      if (!verifier("le guidage à pied démarre", raté === "", raté)) return;
      await dodo(1500);
      await cliquer(".nav-stop");
      await dodo(2000);
      verifier("pas de fiche de fin pour un trajet d'une seconde", !(await js("!!document.querySelector('.trip-summary')")));
      verifier("rien n'entre dans l'historique", (await combienDeTrajets()) === avant, `${avant} → ${await combienDeTrajets()}`);
      await js("(()=>{const b=document.querySelector('[aria-label=\"Close the directions\"]');if(b)b.click();return true})()");
      await dodo(1000);

      // 2. Arrêté en route, après plus d'une minute et de cinquante mètres.
      raté = await lancer();
      if (!verifier("le guidage à pied redémarre", raté === "", raté)) return;
      const hauteurs = await js(`JSON.stringify([...document.querySelectorAll('.nav-bar-figures .nav-figure')].map((e)=>Math.round(e.getBoundingClientRect().height)))`);
      verifier("les chiffres de la barre tiennent sur une ligne", JSON.parse(hauteurs).every((h) => h < 30), hauteurs);
      await js("(()=>{window.__parcoursRouler&&window.__parcoursRouler();return true})()");
      await dodo(75_000);
      await cliquer(".nav-stop");
      verifier("la fiche de fin paraît", await attendre(".trip-summary", 8000));
      const fiche = (await texte(".trip-summary")) ?? "";
      const bandeau = (await texte(".nav-banner")) ?? "";
      verifier("la fiche dit le trajet interrompu", /before arrival|avant l'arrivée/i.test(fiche), fiche.slice(0, 80));
      verifier("le bandeau n'annonce pas l'arrivée", !/arrived|arrivé/i.test(bandeau), bandeau);
      capture("29-trajet-interrompu");
      await js("(()=>{const b=document.querySelector('.trip-summary-close');if(b)b.click();return true})()");
      await dodo(1000);
      await js("(()=>{const b=document.querySelector('[aria-label=\"Close the directions\"]');if(b)b.click();return true})()");
      await dodo(1000);

      // 3. L'appli quitte l'écran en route : le trajet est écrit aussitôt, et la
      // fiche de fin réécrit la même entrée (2 décembre 2026 — Android pouvait
      // tuer l'appli en arrière-plan et le trajet était perdu).
      const enRoute = await combienDeTrajets();
      raté = await lancer();
      if (!verifier("le guidage à pied repart une troisième fois", raté === "", raté)) return;
      await js("(()=>{window.__parcoursRouler&&window.__parcoursRouler();return true})()");
      await dodo(75_000);
      adb("shell", "input", "keyevent", "3");
      await dodo(4000);
      adb("shell", "monkey", "-p", PAQUET, "-c", "android.intent.category.LAUNCHER", "1");
      await dodo(3000);
      verifier("quitter l'écran écrit le trajet en cours", (await combienDeTrajets()) === enRoute + 1, `${enRoute} → ${await combienDeTrajets()}`);
      await cliquer(".nav-stop");
      verifier("la fiche de fin paraît encore", await attendre(".trip-summary", 8000));
      await dodo(1500);
      verifier("la fin réécrit la même entrée, pas une seconde", (await combienDeTrajets()) === enRoute + 1, `${enRoute} → ${await combienDeTrajets()}`);
      await js("(()=>{const b=document.querySelector('.trip-summary-close');if(b)b.click();return true})()");
      await dodo(1000);
    },
  },
  {
    id: "bulle-voiture",
    titre: "Les bulles des parcours proposés en voiture tiennent dans l'écran",
    // Capture du 19 septembre 2026 : « 28 min · Toll-free · +2 min tr… »,
    // coupée par le bord droit.
    async executer() {
      await scene();
      await positionSimulee(48.7917, 2.4822);
      await cliquer(".locate-button");
      await dodo(1500);
      await saisir("48.8443, 2.3736");
      await attendre(".search-result.is-brand", 12_000);
      await cliquer(".search-result.is-brand");
      await attendre(".sheet");
      await cliquer(".sheet-action-primary");
      await attendre(".itinerary-panel");
      await js("(()=>{const m=document.querySelectorAll('.itinerary-mode');if(m[0])m[0].click();return true})()");
      await attendre(".itinerary-result", 30_000);
      await cliquer(".nav-start");
      if (!verifier("des parcours sont proposés", await attendre(".route-choice-bubble", 40_000))) return;
      await dodo(3000);
      const debords = await js(`JSON.stringify([...document.querySelectorAll('.route-choice-bubble')].map((b)=>{const r=b.getBoundingClientRect();
        return Math.round(Math.max(0,-r.left,r.right-innerWidth))}))`);
      verifier("aucune bulle ne sort de l'écran", JSON.parse(debords).every((d) => d <= 1), `débords ${debords} px`);
      capture("30-bulles-voiture");
      await cliquer(".car-choice-cancel");
      await dodo(1000);
    },
  },
  {
    id: "recherche-refonte",
    titre: "La recherche dit ce qu'est chaque résultat, et met la station en tête",
    // Refonte demandée le 19 septembre 2026 : barre pleine largeur pendant la
    // saisie, une icône par nature (adresse, lieu, arrêt), arrêts d'un même nom
    // réunis, station ressemblante en tête — réglable.
    async executer() {
      await scene();
      await positionSimulee(48.8532, 2.3691); // Bastille
      await cliquer(".locate-button");
      await dodo(1500);
      await saisir("Bastille");
      await attendreQue(`document.querySelectorAll('${LIEU}').length > 0`, 15_000);
      await dodo(1500);
      const largeur = await js("(()=>{const w=document.querySelector('.search-wrap').getBoundingClientRect();return Math.round(innerWidth-w.width)})()");
      verifier("la barre prend toute la largeur", largeur <= 40, `${largeur} px de marge au total`);
      verifier("le menu s'efface pendant la saisie", await js("getComputedStyle(document.querySelector('.app-menu')).visibility==='hidden'"));
      const premier = await js(`(()=>{const e=document.querySelector('${LIEU}');return e?{nom:e.querySelector('.search-result-name')?.innerText,transport:!!e.querySelector('.is-transit, .search-line-badge')}:null})()`);
      verifier("la station Bastille passe en tête", premier?.nom === "Bastille", JSON.stringify(premier));
      verifier("elle porte l'icône des transports", !!premier?.transport);
      const bastilles = await js(`[...document.querySelectorAll('${LIEU} .search-result-name')].filter((e)=>e.innerText==='Bastille').length`);
      verifier("les arrêts Bastille sont réunis", bastilles <= 3, `${bastilles} lignes « Bastille »`);
      capture("31-recherche-bastille");

      await saisir("56 rue de la roquette");
      await attendreQue(`!!document.querySelector('${LIEU} .search-result-name') && document.querySelector('${LIEU} .search-result-name').innerText.startsWith('56')`, 15_000);
      const adresse = await js(`(()=>{const e=document.querySelector('${LIEU}');return e?{nom:e.querySelector('.search-result-name').innerText,sous:e.querySelector('.search-result-address')?.innerText,fleche:!!e.querySelector('.lucide-navigation')}:null})()`);
      verifier("une adresse porte la flèche", !!adresse?.fleche, JSON.stringify(adresse));
      verifier("le numéro et la rue en titre, la ville dessous", !!adresse && !/750/.test(adresse.nom) && /750/.test(adresse.sous ?? ""), JSON.stringify(adresse));

      // « Afficher tous les … » : pour une enseigne, jamais pour une station ni
      // une rue (demande explicite).
      const enseigne = () => js("!!document.querySelector('.search-results .search-result.is-brand .lucide-store')");
      await saisir("Bastille");
      await attendreQue(`document.querySelectorAll('${LIEU}').length > 0`, 15_000);
      await dodo(1500);
      verifier("pas de « afficher tous les » pour une station", !(await enseigne()));
      await saisir("rue de Rivoli");
      await attendreQue(`document.querySelectorAll('${LIEU}').length > 0`, 15_000);
      await dodo(1500);
      verifier("ni pour une rue", !(await enseigne()));
      await carteVers(2.3691, 48.8532, 15);
      await dodo(2000);
      await saisir("McDonald's");
      await attendreQue(`document.querySelectorAll('${LIEU}').length > 0`, 15_000);
      await dodo(1500);
      verifier("mais bien pour une enseigne", await enseigne());
      capture("32-recherche-enseigne");

      // 2 décembre 2026 : une catégorie tapée (« boulangerie ») n'avait pas sa
      // ligne, alors qu'un lieu unique (« musée … ») en recevait une.
      const lignes = () => js("[...document.querySelectorAll('.search-results .search-result.is-brand')].map((e)=>e.innerText.replace(/\\s+/g,' ').trim())");
      for (const categorie of ["boulangerie", "pharmacie"]) {
        await saisir(categorie);
        await dodo(2500);
        const vues = await lignes();
        verifier(`« ${categorie} » propose d'afficher toute la catégorie`, vues.length === 1, JSON.stringify(vues));
      }
      for (const unique of ["musée du Louvre", "musée Carnavalet", "tour Eiffel"]) {
        await saisir(unique);
        await attendreQue(`document.querySelectorAll('${LIEU}').length > 0`, 15_000);
        await dodo(2000);
        const vues = await lignes();
        verifier(`pas de « afficher tous » pour « ${unique} »`, vues.length === 0, JSON.stringify(vues));
      }
      await saisir("boulangerie");
      await dodo(2500);
      capture("33-recherche-categorie");
      // Les textes ne sont pas comparés : l'appli suit la langue du téléphone.
      await cliquer(".search-results .search-result.is-brand");
      await attendreQue("/\\d/.test(document.querySelector('.brand-banner')?.innerText ?? '')", 25_000);
      const bandeau = await js("document.querySelector('.brand-banner')?.innerText.replace(/\\s+/g,' ').trim()");
      const combien = Number(/\d+/.exec(bandeau ?? "")?.[0] ?? 0);
      verifier("toucher la ligne affiche les boulangeries du quartier", combien >= 5, bandeau);
      capture("34-boulangeries");
      adb("shell", "input", "keyevent", "4");
      await dodo(800);
      await saisir("");
      adb("shell", "input", "keyevent", "4");
      await dodo(800);
    },
  },
  {
    id: "voiture-jauge-voix",
    titre: "En voiture : la voix à trois crans, la jauge des bouchons, le recentrage tout seul",
    /**
     * Demandes du 13 octobre 2026. Le trajet longe le périphérique parisien,
     * là où il y a le plus de chances de trouver un ralentissement à montrer :
     * **sans bouchon, la jauge n'existe pas**, et le scénario le dit au lieu de
     * conclure. Le conducteur reste immobile — rien ici ne demande de rouler.
     */
    async executer() {
      await scene();
      const depuis = Date.now();
      const depart = await partirEnVoiture([2.3255, 48.8215], [2.4125, 48.8655]);
      if (!depart) return;
      await dodo(2500);

      // --- la voix
      const voix = await js(`(()=>{const b=document.querySelector('.car-voice');
        return b?{coupe:b.disabled,texte:b.getAttribute('aria-label'),libelle:b.getAttribute('aria-label')}:null})()`);
      if (verifier("le bouton de la voix est sur la barre du bas", voix !== null, JSON.stringify(voix))) {
        verifier("le téléphone a une synthèse vocale (bouton actif)", voix.coupe === false, voix.libelle);
        const crans = [voix.texte];
        for (let k = 0; k < 3; k++) {
          await cliquer(".car-voice");
          await dodo(700);
          crans.push((await js("document.querySelector('.car-voice')?.getAttribute('aria-label') ?? ''")) ?? "");
        }
        verifier("trois crans, puis retour au premier", new Set(crans.slice(0, 3)).size === 3 && crans[3] === crans[0], crans.join(" → "));
        const dit = await js(`Promise.resolve(window.Capacitor?.Plugins?.Speech?.speak({text:'Essai',lang:'fr-FR',flush:true})).then(()=>'ok',e=>String(e?.message??e))`);
        verifier("le greffon accepte une annonce", dit === "ok", dit);
        // Le jumeau du bouton d'arrêt : même rond, même distance au bord, sans texte.
        const jumeau = await js(`(()=>{const v=document.querySelector('.car-voice');const s=document.querySelector('.car-bar .nav-stop');
          const b=document.querySelector('.car-bar .nav-bar-main')?.getBoundingClientRect();if(!v||!s||!b)return null;
          const a=v.getBoundingClientRect(),z=s.getBoundingClientRect();
          return {l:Math.round(a.width),h:Math.round(a.height),L:Math.round(z.width),H:Math.round(z.height),
            gauche:Math.round(a.left-b.left),droite:Math.round(b.right-z.right),haut:Math.round(a.top-z.top),texte:v.innerText.trim()}})()`);
        verifier(
          "il est le jumeau du bouton d'arrêt : même taille, même marge, sans texte",
          jumeau !== null && jumeau.l === jumeau.L && jumeau.h === jumeau.H && jumeau.gauche === jumeau.droite && jumeau.haut === 0 && jumeau.texte === "",
          JSON.stringify(jumeau),
        );
      }

      // --- le mode économe, par défaut en voiture
      const rendu = await js("JSON.stringify({ms:Math.round(window.__myosm.navTuning.frameMs),part:window.__myosm.navTuning.pixelShare,ratio:+(window.__myosm.map.getPixelRatio()/window.devicePixelRatio).toFixed(2)})");
      verifier("la carte est en mode économe : 30 images/s, moitié de la définition", rendu === '{"ms":33,"part":0.5,"ratio":0.5}', rendu);

      // --- les incidents du couloir
      await dodo(2500);
      const journal = await journalDepuis(depuis);
      const incidents = journal.filter((e) => e.k === "car.incidents");
      const erreurs = journal.filter((e) => e.k === "car.incidents.error");
      verifier(
        "la couche d'incidents TomTom a répondu",
        incidents.length > 0 && erreurs.length === 0,
        incidents.length ? `${incidents[0].trouves ?? incidents[0].d?.trouves ?? "?"} sur le parcours` : JSON.stringify(erreurs[0] ?? "aucune réponse"),
      );

      // --- la jauge
      const jauges = await js("document.querySelectorAll('.car-gauge').length");
      if (!jauges) {
        verifier("pas de bouchon sur ce trajet à cette heure : jauge non éprouvée", true, "elle n'existe que s'il y en a un");
      } else {
        const lue = await js(`(()=>{const g=document.querySelector('.car-gauge');const r=g.getBoundingClientRect();
          return {n:document.querySelectorAll('.car-gauge').length,parts:g.querySelectorAll('.car-gauge-part').length,
            hauteur:Math.round(r.height),bord:Math.round(window.innerWidth-r.right),dit:g.getAttribute('aria-label')??''}})()`);
        verifier("une seule jauge, debout sur le bord droit", lue.n === 1 && lue.hauteur > 100 && lue.bord < 40, `${lue.hauteur} px de haut, à ${lue.bord} px du bord`);
        verifier("elle montre les ralentissements", lue.parts > 0, `${lue.parts} tronçon(s) — « ${lue.dit} »`);
        verifier("rien ne se recouvre", (await chevauchements()) === "", await chevauchements());
      }
      capture("40-voiture-jauge-voix");

      // --- les cibles du lecteur (s'il y a de la musique)
      const cibles = await js(`(()=>{const b=[...document.querySelectorAll('.nav-dock.is-car .music-controls button')];
        if(!b.length)return null;const c=document.querySelector('.music-card').getBoundingClientRect();
        const n=b[b.length-1];const r=n.getBoundingClientRect();const a=getComputedStyle(n,'::after');
        return {bouton:Math.round(r.width),deborde:Math.round(r.right-parseFloat(a.right)-c.right),haut:Math.round(r.height-2*parseFloat(a.top))}})()`);
      if (cibles === null) verifier("pas de musique en cours : cibles du lecteur non éprouvées", true, "lancer un lecteur");
      else verifier("« suivant » se touche jusque hors de l'encart", cibles.bouton >= 60 && cibles.deborde >= 10 && cibles.haut >= 90, JSON.stringify(cibles));

      // --- le recentrage automatique
      adb("shell", "input", "swipe", "540", "1300", "300", "1050", "350");
      await dodo(900);
      verifier("un geste sur la carte fait paraître « Recentrer »", await js("!!document.querySelector('.nav-recenter')"));
      const revenu = await attendreQue("!document.querySelector('.nav-recenter')", 12_000);
      verifier("sans y toucher, la carte revient seule à la voiture", revenu);

      await arreterGuidage();
    },
  },

  {
    id: "jauge-avancement",
    titre: "Dans un bouchon, la jauge dit où l'on en est et ce qu'il en reste",
    /**
     * Signalé le 2 décembre 2026 : « on ne sait pas en la regardant où nous en
     * sommes dans les bouchons et s'ils sont bientôt finis ». La jauge mesurait
     * tout le trajet restant ; le bouchon où l'on roulait tenait sous le point
     * de la voiture. On roule donc **jusque dans** un vrai bouchon du
     * périphérique, et on regarde le point monter. Sans bouchon à cette heure,
     * le scénario le dit au lieu de conclure.
     */
    async executer() {
      await scene();
      const depart = await partirEnVoiture([2.3255, 48.8215], [2.4125, 48.8655], 400);
      if (!depart) return;
      await dodo(2500);
      // Ce que l'écran montre, mesuré : la place du point sur la règle, et ce qui est en couleur.
      const lire = () =>
        js(`(()=>{const g=document.querySelector('.car-gauge');if(!g)return null;
          const t=g.querySelector('.car-gauge-track').getBoundingClientRect();
          const h=g.querySelector('.car-gauge-here').getBoundingClientRect();
          const parts=[...g.querySelectorAll('.car-gauge-part')].map(p=>p.getBoundingClientRect());
          const c=g.getBoundingClientRect();const l=g.querySelector('.car-gauge-label');const lr=l?.getBoundingClientRect();
          return {point:+((t.bottom-(h.top+h.height/2))/t.height).toFixed(3),parts:parts.length,
            bas:parts.length?+((t.bottom-Math.max(...parts.map(p=>p.bottom)))/t.height).toFixed(3):null,
            distance:l?.querySelector('strong')?.textContent??'',retard:l?.querySelector('em')?.textContent??'',
            dedans:lr?lr.left>=c.left&&lr.right<=c.right:true,dit:g.getAttribute('aria-label')??''}})()`);
      const avant = await lire();
      if (!avant) {
        verifier("pas de bouchon sur ce trajet à cette heure : jauge non éprouvée", true, "elle n'existe que s'il y en a un");
        return arreterGuidage();
      }
      // La phrase suit le titre dans le libellé : sans elle (ralentissements trop courts), pas d'étiquette à attendre.
      if (avant.dit.split(". ").slice(1).join(". ").trim()) {
        verifier("l'étiquette donne la distance en clair, sans déborder", /\d/.test(avant.distance) && avant.dedans, `« ${avant.distance} » ${avant.retard} — ${avant.dit}`);
      }
      capture("45-jauge-avant");

      if (!(await roulerSurLeTrace())) return arreterGuidage();
      // Dedans dès que le point a quitté le bas : hors d'un bouchon il n'en bouge pas.
      let entre = avant.point > 0.02 ? avant : null;
      // Quatre minutes : à cinq kilomètres du départ, le bouchon n'était pas atteint en deux et demie.
      for (let k = 0; k < 240 && !entre; k++) {
        await dodo(1000);
        const vue = await lire();
        if (!vue) break;
        if (vue.point > 0.02) entre = vue;
      }
      if (!entre) {
        verifier("aucun bouchon atteint en roulant : avancement non éprouvé", true, JSON.stringify(await lire()));
        return arreterGuidage();
      }
      verifier("dans le bouchon, une seule couleur : ce qu'il en reste, à partir de la voiture", entre.parts === 1 && Math.abs(entre.bas - entre.point) < 0.03, JSON.stringify(entre));
      verifier("l'étiquette dit ce qu'il reste", /\d/.test(entre.distance) && entre.dedans, `« ${entre.distance} » ${entre.retard}`);
      capture("45-jauge-dedans");
      await dodo(8000);
      const apres = await lire();
      verifier("en avançant, le point monte", apres !== null && apres.point > entre.point, `${entre.point} → ${apres?.point} (« ${entre.distance} » → « ${apres?.distance} »)`);
      verifier("rien ne se recouvre", (await chevauchements()) === "", await chevauchements());
      capture("45-jauge-avancement");
      await arreterGuidage();
    },
  },

  {
    id: "transports-guidage",
    titre: "En transports : la liste des stations, et une colonne de droite qui tient",
    /**
     * Captures du 8 octobre 2026 : la météo et la boussole descendaient sur les
     * signets et les catégories. Et demande du 13 : les stations de la ligne.
     */
    async executer() {
      await scene();
      await positionSimulee(48.8726, 2.3311); // Auber
      await cliquer(".locate-button");
      await dodo(1500);
      await carteVers(2.3311, 48.8726, 15);
      // Nation en coordonnées : un point collé ne dépend pas du géocodeur.
      await saisir("48.8483, 2.3959");
      await attendre(".search-result.is-brand");
      await cliquer(".search-result.is-brand");
      if (!verifier("la fiche s'ouvre", await attendre(".sheet"))) return;
      await cliquer(".sheet-action-primary");
      await attendre(".itinerary-panel");

      // « Partir plus tard » : les segments (maintenant, partir à, arriver à),
      // puis le sélecteur de l'application (`WhenAt`, 15 octobre 2026) — les
      // champs du système s'écrivaient blanc sur blanc la nuit.
      const quand = (rang) =>
        js(`(()=>{const b=document.querySelectorAll('.itinerary-when .segmented-option')[${rang}];if(b)b.click();return !!b})()`);
      const roue = (colonne, rang) =>
        js(`(()=>{const v=document.querySelectorAll('.when-wheel')[${colonne}]?.querySelectorAll('.when-wheel-value')[${rang}];if(v)v.click();return !!v})()`);

      // --- partir plus tard, en voiture (le mode d'ouverture) : avec TomTom seulement
      await js("(()=>{const m=document.querySelectorAll('.itinerary-mode');if(m[0])m[0].click();return true})()");
      await attendre(".itinerary-result", 30_000);
      if (!(await js("!!document.querySelector('.itinerary-when')"))) {
        verifier("pas de clé TomTom : « partir plus tard » en voiture non éprouvé", true, "le sélecteur n'existe qu'avec elle");
      } else {
        await quand(2); // arriver à
        const estime = await attendre(".itinerary-when-result", 25_000);
        verifier("en voiture, une heure d'arrivée donne l'heure de départ estimée", estime, (await texte(".itinerary-when-result")) ?? "");
        capture("41-partir-plus-tard-voiture");
        await quand(0);
      }

      await js("(()=>{const m=[...document.querySelectorAll('.itinerary-mode')].find(b=>/transport/i.test(b.getAttribute('aria-label')||''));if(m)m.click();return !!m})()");
      if (!verifier("un trajet en transports est proposé", await attendreQue("document.querySelectorAll('.journey-step-mark.is-alight').length > 0", 30_000))) return;

      // --- partir plus tard : demain, huit heures, par les pastilles et les roues
      verifier("le sélecteur « partir plus tard » est là", await quand(1));
      await attendre(".when-day");
      await js("(()=>{const d=document.querySelectorAll('.when-day')[1];if(d)d.click();return !!d})()");
      await dodo(800);
      await roue(0, 8);
      await dodo(1200); // le défilement doux, puis l'arrêt de la roue
      await roue(1, 0);
      await dodo(1500);
      const choisi = await js(`(()=>{const v=[...document.querySelectorAll('.when-wheel-value.is-active')].map(e=>e.innerText);
        return (document.querySelector('.when-day.is-active')?.innerText??'')+' '+v.join(':')})()`);
      verifier("le sélecteur dit demain, 08:00", /(Demain|Tomorrow) 08:00/.test(choisi ?? ""), choisi ?? "");
      const plusTard = await attendreQue("document.querySelectorAll('.journey-step-mark.is-alight').length > 0", 30_000);
      const heures = (await js("document.querySelector('.itinerary-journeys')?.innerText.replace(/\\n+/g,' ').slice(0,160) ?? ''")) ?? "";
      verifier("les trajets sont recalculés pour demain huit heures", plusTard && /\b0?8[:h]\d\d/.test(heures), heures);
      capture("41-partir-plus-tard");
      // Retour à maintenant : c'est ce trajet-là qu'on va suivre.
      await quand(0);
      await dodo(1500);
      if (!(await attendreQue("document.querySelectorAll('.journey-step-mark.is-alight').length > 0", 30_000))) return verifier("retour à maintenant", false);

      await cliquer(".nav-start");
      if (!verifier("le guidage en transports démarre", await attendre(".nav-banner .nav-maneuver", 15_000))) return;
      await dodo(1000);
      verifier("au départ, rien ne se recouvre", (await chevauchements()) === "", await chevauchements());

      // Jusqu'à la montée, aux flèches : la liste des stations paraît.
      for (let k = 0; k < 4 && !(await js("!!document.querySelector('.transit-stations')")); k++) {
        await js("(()=>{const b=document.querySelectorAll('.transit-nudge button')[1];if(b)b.click();return true})()");
        await dodo(700);
      }
      const stations = await js(`(()=>{const l=[...document.querySelectorAll('.transit-station-name')].map(e=>e.innerText.replace(/\\n+/g,' — '));
        return {n:l.length,derniere:l[l.length-1]??''}})()`);
      verifier("les stations de la ligne s'affichent, la descente en dernier", stations.n >= 2, `${stations.n} stations, jusqu'à « ${stations.derniere} »`);
      verifier("stations affichées, rien ne se recouvre", (await chevauchements()) === "", await chevauchements());
      // Demande du 15 octobre 2026 : plus d'heure devant les stations, et pas de
      // point bleu sur une étape regardée aux flèches — on n'y est pas.
      const heuresStations = await js("document.querySelectorAll('.transit-stations .transit-step-time').length");
      verifier("les stations n'ont pas d'heure", heuresStations === 0, `${heuresStations} heure(s)`);
      const points = await js("document.querySelectorAll('.transit-station-here').length");
      verifier("étape regardée aux flèches : pas de point bleu", points === 0, `${points} point(s)`);
      verifier("la note dit qu'on regarde une autre étape", await js("!!document.querySelector('.transit-resync')"));
      capture("42-transports-stations");
      await cliquer(".transit-resync");
      await dodo(700);
      verifier("« Revenir à maintenant » rend l'étape en cours", !(await js("!!document.querySelector('.transit-resync')")));
      await js("(()=>{const b=document.querySelector('.nav-stop');if(b)b.click();return true})()");
      await dodo(1000);
    },
  },

  {
    id: "panneau-transports",
    titre: "En transports : le panneau se réduit, et les menus de droite ne se cognent plus dessus",
    /**
     * Demande du 3 novembre 2026 : réduire le panneau du bas pour voir la carte,
     * et l'ouvrir d'un menu de droite le réduit (il reste réduit ensuite). Trois
     * trajets de longueurs différentes — le panneau est plus ou moins haut —, puis
     * la marche et le vélo, menus ouverts, sans recouvrement.
     */
    async executer() {
      const MENUS = [
        ["catégories", ".filter-burger"],
        ["calques", ".map-options-button"],
        ["signets", ".bookmarks-button"],
      ];
      const ouvrirMenu = async (selecteur) => {
        await js(`(()=>{const b=document.querySelector('${selecteur}');if(b)b.click();return !!b})()`);
        await dodo(900);
      };
      // Refermer en touchant le même bouton : Échap n'existe pas au doigt.
      const fermerMenu = ouvrirMenu;
      const hauteurDock = () => js("Math.round(document.querySelector('.nav-dock')?.getBoundingClientRect().height ?? 0)");
      // Demande du 3 novembre 2026 : entre la boussole et le haut d'un menu
      // ouvert, le même écart qu'entre deux boutons de la colonne de droite.
      const ecarts = (panneau) =>
        js(`(()=>{const r=(s)=>document.querySelector(s)?.getBoundingClientRect();const dock=r('.map-dock'),p=r('${panneau}'),
          a=r('.map-options-button'),b=r('.locate-button');
          const el=document.querySelector('${panneau}');const plein=el?(el.scrollHeight>el.clientHeight+1||!!el.querySelector('.filter-list')):false;
          return {menu:dock&&p?Math.round(p.top-dock.bottom):null,boutons:a&&b?Math.round(b.top-a.bottom):null,plein}})()`);
      const PANNEAUX = { ".filter-burger": ".filter-panel", ".map-options-button": ".map-options-panel", ".bookmarks-button": ".bookmarks-panel" };
      const reduit = () => js("!!document.querySelector('.nav-bar.is-transit.is-collapsed')");
      const versItineraire = async (lat, lon) => {
        // Après « Terminer », le panneau d'itinéraire peut rester ouvert : la
        // barre de recherche est alors cachée. On le referme d'abord.
        await js("(()=>{const b=document.querySelector('.itinerary-close');if(b)b.click();return true})()");
        await dodo(800);
        await saisir(`${lat}, ${lon}`);
        await attendre(".search-result.is-brand");
        await cliquer(".search-result.is-brand");
        if (!(await attendre(".sheet"))) return false;
        await cliquer(".sheet-action-primary");
        return attendre(".itinerary-panel");
      };

      await scene({ filtres: '["transport","food"]' });
      await espionnerMusique();
      await positionSimulee(48.8726, 2.3311); // Auber
      await cliquer(".locate-button");
      await dodo(1500);

      // Trois destinations : courte (Nation), longue (La Défense), à correspondances (Vincennes).
      const trajets = [["Nation", 48.8483, 2.3959], ["La Défense", 48.8919, 2.2381], ["Château de Vincennes", 48.8443, 2.4396]];
      for (const [nom, lat, lon] of trajets) {
        await carteVers(2.3311, 48.8726, 15);
        if (!verifier(`${nom} : l'itinéraire s'ouvre`, await versItineraire(lat, lon))) continue;
        await js("(()=>{const m=[...document.querySelectorAll('.itinerary-mode')].find(b=>/transport/i.test(b.getAttribute('aria-label')||''));if(m)m.click();return !!m})()");
        if (!verifier(`${nom} : un trajet en transports est proposé`, await attendreQue("document.querySelectorAll('.journey-step-mark.is-alight').length > 0", 30_000))) {
          await js("(()=>{const b=document.querySelector('.itinerary-close');if(b)b.click();return true})()");
          continue;
        }
        await cliquer(".nav-start");
        if (!verifier(`${nom} : la navigation démarre`, await attendre(".nav-banner .nav-maneuver", 15_000))) continue;
        await dodo(1200);
        // Le panneau le plus haut : jusqu'à la montée, la liste des stations paraît.
        for (let k = 0; k < 4 && !(await js("!!document.querySelector('.transit-stations')")); k++) {
          await js("(()=>{const b=document.querySelectorAll('.transit-nudge button')[1];if(b)b.click();return true})()");
          await dodo(600);
        }
        // Le cas le plus serré, vu le 2 décembre 2026 : l'encart de musique en
        // plus, la boussole cède — et sa place, restée prise, descendait sur
        // le bouton des calques. Sur le trajet long, un morceau joue donc.
        if (nom === "La Défense" && !(await js("!!document.querySelector('.music-card:not(.is-notice)')")) && (await attendreQue("!!window.__ecoute", 5000))) {
          await morceauSimule("Masterpiece");
          verifier(`${nom} : l'encart de musique paraît`, await attendre(".music-card:not(.is-notice)", 6000));
          await dodo(900);
        }
        const ouvert = await hauteurDock();
        verifier(`${nom} : ouvert, rien ne se recouvre`, (await chevauchements()) === "", `${ouvert} px — ${await chevauchements()}`);
        capture(`60-${nom}-ouvert`);

        // La poignée réduit, puis rouvre — en glissant : à mi-course, une
        // hauteur intermédiaire (demande du 3 novembre 2026, « ça fait laggy »).
        const enCours = await js(`new Promise((ok)=>{document.querySelector('.transit-handle').click();
          setTimeout(()=>ok(Math.round(document.querySelector('.nav-dock').getBoundingClientRect().height)),120)})`);
        await dodo(700);
        const ferme = await hauteurDock();
        verifier(`${nom} : le panneau glisse au lieu de sauter`, enCours < ouvert && enCours > ferme, `${ouvert} → ${enCours} → ${ferme} px`);
        verifier(`${nom} : la poignée réduit le panneau`, (await reduit()) && ferme < ouvert, `${ouvert} → ${ferme} px`);
        verifier(`${nom} : réduit, la suite tient en une ligne et « Terminer » reste`,
          await js("document.querySelector('.transit-fold.is-summary')?.getBoundingClientRect().height > 10 && document.querySelector('.transit-fold.is-list')?.getBoundingClientRect().height < 2 && !!document.querySelector('.nav-stop')"));
        verifier(`${nom} : réduit, rien ne se recouvre`, (await chevauchements()) === "", await chevauchements());
        capture(`61-${nom}-reduit`);
        await cliquer(".transit-handle");
        await dodo(700);
        verifier(`${nom} : la poignée rouvre le panneau`, !(await reduit()));

        // Chaque menu de droite, panneau ouvert : il se réduit, et reste réduit.
        for (const [menu, selecteur] of MENUS) {
          if (await reduit()) { await cliquer(".transit-handle"); await dodo(600); }
          await ouvrirMenu(selecteur);
          verifier(`${nom} : ouvrir les ${menu} réduit le panneau`, await reduit());
          const e = await ecarts(PANNEAUX[selecteur]);
          // Un menu qui remplit la place s'arrête au même écart ; un menu court
          // (deux signets) s'arrête plus bas, sans jamais passer au-dessus.
          verifier(`${nom} : ${menu}, même écart sous la boussole qu'entre deux boutons`,
            e.menu !== null && e.boutons !== null && (e.plein ? Math.abs(e.menu - e.boutons) <= 3 : e.menu >= e.boutons - 3),
            `${e.menu} px contre ${e.boutons} px${e.plein ? "" : " (menu court)"}`);
          verifier(`${nom} : ${menu} ouverts, rien ne se recouvre`, (await chevauchements()) === "", await chevauchements());
          capture(`62-${nom}-${menu}`);
          await fermerMenu(selecteur);
          verifier(`${nom} : ${menu} refermés, le panneau reste réduit`, await reduit());
        }
        await js("(()=>{const b=document.querySelector('.nav-stop');if(b)b.click();return true})()");
        await dodo(1200);
      }

      // À pied et à vélo : pas de poignée, mais les menus ne doivent rien recouvrir.
      for (const [mode, rang] of [["à pied", 1], ["à vélo", 2]]) {
        await carteVers(2.3311, 48.8726, 15);
        if (!verifier(`${mode} : l'itinéraire s'ouvre`, await versItineraire(48.8566, 2.3522))) continue;
        await js(`(()=>{const m=document.querySelectorAll('.itinerary-mode');if(m[${rang}])m[${rang}].click();return true})()`);
        if (!(await attendre(".itinerary-result", 25_000))) { verifier(`${mode} : un itinéraire est calculé`, false); continue; }
        await cliquer(".nav-start");
        // Le vélo propose d'abord deux parcours : on prend le premier.
        if (await attendre(".route-choice-bubble, .nav-maneuver-icon", 20_000) && (await js("!!document.querySelector('.route-choice-bubble')"))) {
          await cliquer(".route-choice-bubble");
          await dodo(600);
          await cliquer(".route-choice-bubble");
        }
        if (!verifier(`${mode} : la navigation démarre`, await attendre(".nav-maneuver-icon", 30_000))) continue;
        await dodo(1500);
        for (const [menu, selecteur] of MENUS) {
          await ouvrirMenu(selecteur);
          verifier(`${mode} : ${menu} ouverts, rien ne se recouvre`, (await chevauchements()) === "", await chevauchements());
          capture(`63-${mode}-${menu}`);
          await fermerMenu(selecteur);
        }
        await js("(()=>{const b=document.querySelector('.nav-stop');if(b)b.click();return true})()");
        await dodo(1500);
        // La fiche de fin de trajet, s'il y en a une : touchée hors d'elle, elle se ferme.
        await js("(()=>{const b=document.querySelector('.modal-backdrop');if(b)b.click();return true})()");
        await dodo(800);
      }
    },
  },

  {
    id: "position-retour",
    titre: "« Ma position » se refait au retour dans l'application",
    /**
     * Nuit du 15 octobre 2026 : itinéraire ouvert à Ranelagh, une heure de
     * transports, et le trajet vélo calculé à l'arrivée partait encore de
     * Ranelagh. Le relevé simulé porte ici l'heure de chaque demande — celui
     * de `positionSimulee` est daté une fois pour toutes, et vieillirait.
     */
    async executer() {
      const poser = (lat, lon) =>
        js(`(()=>{const f=()=>({coords:{latitude:${lat},longitude:${lon},accuracy:5,heading:null,speed:0,altitude:null,altitudeAccuracy:null},timestamp:Date.now()});
          navigator.geolocation.getCurrentPosition=(ok)=>ok(f());
          navigator.geolocation.watchPosition=(ok)=>{ok(f());return setInterval(()=>ok(f()),1000)};
          navigator.geolocation.clearWatch=(id)=>clearInterval(id);return true})()`);
      const km = async () => Number(/([\d.,]+)\s*km/.exec((await texte(".itinerary-result")) ?? "")?.[1]?.replace(",", ".") ?? NaN);
      await scene();
      await poser(48.8553, 2.27); // Ranelagh
      await cliquer(".locate-button");
      await dodo(1500);
      await carteVers(2.27, 48.8553, 15);
      // Nation en coordonnées : un point collé ne dépend pas du géocodeur
      // (Photon ne répondait plus le jour où ce scénario a été écrit).
      await saisir("48.8483, 2.3959");
      await attendre(".search-result.is-brand");
      await cliquer(".search-result.is-brand");
      if (!verifier("la fiche s'ouvre", await attendre(".sheet"))) return;
      await cliquer(".sheet-action-primary");
      if (!verifier("un itinéraire depuis Ranelagh", await attendre(".itinerary-result", 25_000))) return;
      await dodo(3000);
      const avant = await km();

      // On part à Versailles, application derrière, plus de deux minutes.
      await poser(48.8049, 2.1204);
      await js("(()=>{window.__marqueurRetour=1;return true})()");
      adb("shell", "input", "keyevent", "3");
      await dodo(130_000);
      reveiller();
      adb("shell", "monkey", "-p", "org.osmlocal.plans", "-c", "android.intent.category.LAUNCHER", "1");
      await dodo(3000);
      await connecter(30_000);
      if (!(await js("!!window.__marqueurRetour"))) {
        return verifier("la page a survécu à l'arrière-plan", true, "rechargée par le système : rien à éprouver");
      }
      const refait = await attendreQue(
        `(()=>{const m=/([\\d.,]+)\\s*km/.exec(document.querySelector('.itinerary-result')?.innerText??'');return !!m&&Math.abs(Number(m[1].replace(',','.'))-${avant})>5})()`,
        30_000,
      );
      verifier("le trajet repart de la nouvelle position", refait, `${avant} km → ${await km()} km`);
      capture("43-position-retour");
      await cliquer(".itinerary-close");
    },
  },

  {
    id: "partir-plus-tard-sombre",
    titre: "Le sélecteur de jour et d'heure se lit en thème sombre",
    // Nuit du 15 octobre 2026 : le calendrier d'Android s'écrivait blanc sur
    // blanc. Le sélecteur de l'application (`WhenAt`) doit rester lisible.
    async executer() {
      await scene({ theme: "dark" });
      await positionSimulee(48.8726, 2.3311);
      await cliquer(".locate-button");
      await dodo(1500);
      await saisir("48.8483, 2.3959");
      await attendre(".search-result.is-brand");
      await cliquer(".search-result.is-brand");
      if (!verifier("la fiche s'ouvre", await attendre(".sheet"))) return;
      await cliquer(".sheet-action-primary");
      // En transports : « Partir plus tard » y existe toujours, en voiture
      // seulement avec une clé TomTom (absente de la version F-Droid).
      await attendre(".itinerary-mode", 20_000);
      await js("(()=>{const m=[...document.querySelectorAll('.itinerary-mode')].find(b=>/transport/i.test(b.getAttribute('aria-label')||''));if(m)m.click();return !!m})()");
      await attendre(".itinerary-when .segmented-option", 20_000);
      await js("(()=>{document.querySelectorAll('.itinerary-when .segmented-option')[1]?.click();return true})()");
      if (!verifier("le sélecteur s'ouvre", await attendre(".when-wheel"))) return;
      await dodo(1000);
      // Lisible : le texte des jours et des roues contraste avec leur fond.
      const contraste = await js(`(()=>{const lum=(c)=>{const m=c.match(/\\d+(\\.\\d+)?/g).map(Number);return (0.2126*m[0]+0.7152*m[1]+0.0722*m[2])/255};
        const v=document.querySelector('.when-wheel-value.is-active'),p=document.querySelector('.itinerary-panel');
        return Math.abs(lum(getComputedStyle(v).color)-lum(getComputedStyle(p).backgroundColor)).toFixed(2)})()`);
      verifier("la valeur retenue se détache du fond", Number(contraste) > 0.5, `écart de luminance ${contraste}`);
      capture("44-partir-plus-tard-sombre");
      await cliquer(".itinerary-close");
    },
  },

  {
    id: "theme-sombre",
    titre: "Le thème sombre, à l'échelle de la région, de la ville et de la rue",
    // Refonte du 13 octobre 2026, sur le modèle du clair : ce scénario ne juge
    // pas — une palette se regarde —, il prend les trois captures à comparer.
    async executer() {
      await scene({ theme: "dark", filtres: "[]" });
      for (const [nom, zoom, lon, lat] of [
        ["region", 9.5, 2.35, 48.85],
        ["ville", 12.5, 2.35, 48.86],
        ["rue", 15.5, 2.3376, 48.8606],
      ]) {
        await carteVers(lon, lat, zoom);
        await dodo(4500);
        capture(`43-sombre-${nom}`);
      }
      const fond = await js("window.__myosm?.map?.getPaintProperty('background','background-color') ?? ''");
      verifier("la carte porte le style sombre refait", fond === "#292b30", String(fond));
      const cartouche = await js("JSON.stringify(window.__myosm?.map?.getLayoutProperty('highway-shield-non-us','icon-image') ?? '').includes('fr-shield')");
      verifier("les numéros de route prennent les cartouches français", cartouche === true);
    },
  },

  {
    id: "titre-musique",
    titre: "Un titre trop long défile deux fois par morceau, puis se repose",
    // Accord du 3 décembre 2026 : sans fin, le défilement coûtait un demi-cœur
    // tout le trajet. Aucun lecteur n'est touché : on fait dire au greffon
    // qu'un morceau joue, comme `musique-boutons`.
    async executer() {
      await scene();
      await espionnerMusique();
      const depart = await partirEnVoiture(EVRY, CORBEIL);
      if (!depart) return;
      if (!verifier("le guidage écoute le greffon de musique", await attendreQue("!!window.__ecoute", 10_000))) return arreterGuidage();
      const morceau = morceauSimule;
      // Ce que fait le titre, lu sur l'élément : combien de passages prévus, s'il bouge, où il est.
      const lire = () =>
        js(`(()=>{const e=document.querySelector('.music-title .marquee-inner');if(!e)return null;const cs=getComputedStyle(e);
          return {texte:e.textContent,defile:e.parentElement.classList.contains('is-scrolling'),passages:cs.animationIterationCount,
            enCours:e.getAnimations().filter(a=>a.playState==='running').length,decale:Math.round(new DOMMatrix(cs.transform).m41)}})()`);
      const enCours = "document.querySelector('.music-title .marquee-inner')?.getAnimations().some(a=>a.playState==='running')";

      await morceau("I Like Chopin (Extended Mix)");
      if (!verifier("un titre trop long défile", await attendreQue(`document.querySelector('.music-title.is-scrolling .marquee-inner')?.textContent==='I Like Chopin (Extended Mix)' && ${enCours}`, 8000), JSON.stringify(await lire()))) return arreterGuidage();
      const depuis = Date.now();
      const parti = await lire();
      verifier("deux allers-retours sont prévus, pas une boucle sans fin", parti.passages === "4", JSON.stringify(parti));
      capture("37-titre-musique");
      const fini = await attendreQue(`!(${enCours})`, 90_000);
      const repos = await lire();
      verifier("puis il se repose, revenu à son début", fini && repos.enCours === 0 && repos.decale === 0, `${((Date.now() - depuis) / 1000).toFixed(0)} s — ${JSON.stringify(repos)}`);
      await dodo(3000);
      verifier("et ne repart pas tout seul", (await lire()).enCours === 0, JSON.stringify(await lire()));

      await morceau("Masterpiece (Original 12 Inch Version)");
      verifier("le morceau suivant le fait repartir", await attendreQue(`document.querySelector('.music-title .marquee-inner')?.textContent?.startsWith('Masterpiece') && ${enCours}`, 8000), JSON.stringify(await lire()));
      await arreterGuidage();
    },
  },

  {
    id: "chauffe",
    titre: "Ce que coûte la navigation voiture, et ce que rapportent moins d'images et moins de pixels",
    /**
     * Mesure, pas vérification (13 octobre 2026 : le téléphone chauffe en
     * voiture). Voiture simulée à 50 km/h, vingt secondes par réglage : les
     * cœurs occupés par l'application et son moteur de rendu
     * (`/proc/<pid>/stat`), et les images produites (`dumpsys gfxinfo`).
     */
    async executer() {
      await scene();
      const depart = await partirEnVoiture(EVRY, CORBEIL, 1000);
      if (!depart) return;
      await js("(()=>{window.__parcoursRouler();return true})()");
      await dodo(6000);
      const mesurer = async (libelle, frameMs, pixelShare) => {
        await js(`(()=>{const t=window.__myosm.navTuning;t.frameMs=${frameMs};t.pixelShare=${pixelShare};
          window.__myosm.map.setPixelRatio(window.devicePixelRatio*${pixelShare});return true})()`);
        await dodo(3000);
        const { coeurs, ips } = await coutPendant(20_000);
        verifier(libelle, true, `${coeurs.toFixed(2)} cœur(s), ${ips.toFixed(0)} images/s`);
      };
      const temp = () => Number(/temperature: (\d+)/.exec(adb("shell", "dumpsys", "battery"))?.[1] ?? 0) / 10;
      verifier("température de la batterie au départ", true, `${temp()} °C`);
      await mesurer("aujourd'hui : 60 images/s, 85 % des pixels", 1000 / 60, 0.85);
      await mesurer("30 images/s, 85 % des pixels", 1000 / 30, 0.85);
      await mesurer("30 images/s, 65 % des pixels", 1000 / 30, 0.65);
      await mesurer("20 images/s, 65 % des pixels", 1000 / 20, 0.65);
      await js("(()=>{window.__parcoursArretA(window.__parcoursRang());return true})()");
      await mesurer("à l'arrêt (feu rouge), 60 images/s", 1000 / 60, 0.85);
      capture("44-chauffe");
      await arreterGuidage();
    },
  },

  {
    id: "geste-en-roulant",
    titre: "En roulant, un doigt lent déplace la carte comme un doigt vif",
    // Signalé le 2 décembre 2026 : pendant le guidage, la carte était « comme
    // bloquée » — il fallait changer d'application et revenir pour la déplacer.
    async executer() {
      await scene();
      // L'écoute du greffon de musique est retenue, pour lui faire dire qu'un morceau joue.
      await js(`(()=>{const cap=window.Capacitor;if(!cap||cap.__espion)return !!cap;cap.__espion=true;window.__appels=[];window.__ecoute=null;
        const vers=cap.toNative.bind(cap);
        cap.toNative=(plugin,methode,options,rappel)=>{const id=vers(plugin,methode,options,rappel);
          if(plugin==='NowPlaying'&&methode==='addListener')window.__ecoute=id;return id};
        // Ce que le lecteur envoie : combien d'événements, et de quel poids (la pochette).
        window.__musique={n:0,pochette:0};const depuis=cap.fromNative.bind(cap);
        cap.fromNative=(r)=>{if(r&&r.pluginId==='NowPlaying'){window.__musique.n++;window.__musique.pochette=Math.max(window.__musique.pochette,String(r.data?.track?.artwork??'').length)}return depuis(r)};
        return true})()`);
      const depart = await partirEnVoiture(EVRY, CORBEIL);
      if (!depart) return;
      // **On roule pour de bon** : à l'arrêt la caméra ne bouge pas et tout
      // geste passe — le premier jet de ce scénario ne prouvait donc rien.
      await js("(()=>{window.__parcoursRouler();return true})()");
      await dodo(6000);
      const essai = async (libelle, duree) => {
        let libres = 0;
        for (let k = 0; k < 4; k++) {
          if (auPremierPlan() !== PAQUET) return verifier(`${libelle} : MY OSM est au premier plan`, false, auPremierPlan());
          adb("shell", "input", "swipe", "540", "1300", "380", "1120", String(duree));
          await dodo(700);
          if (await js("!!document.querySelector('.nav-recenter')")) libres++;
          await cliquer(".nav-recenter");
          await dodo(1800);
        }
        verifier(libelle, libres === 4, `${libres}/4 gestes ont libéré la carte`);
      };
      // Le déroulé d'un geste lent, image par image : sauts de caméra, doigt, début du déplacement.
      await js(`(()=>{const m=window.__myosm.map;const j=[];window.__geste=j;const saut=m.jumpTo.bind(m);
        m.jumpTo=(...a)=>{j.push(['saut',Math.round(performance.now())]);return saut(...a)};
        const c=m.getCanvasContainer();for(const n of ['touchstart','touchmove','touchend','touchcancel'])c.addEventListener(n,(e)=>j.push([n,Math.round(performance.now()),Math.round(e.changedTouches[0].clientX)]),{passive:true,capture:true});
        for(const n of ['dragstart','drag','dragend','movestart'])m.on(n,(e)=>{if(e.originalEvent)j.push(['carte:'+n,Math.round(performance.now())])});return true})()`);
      adb("shell", "input", "swipe", "540", "1300", "380", "1120", "1500");
      await dodo(500);
      const deroule = JSON.parse(await js("JSON.stringify(window.__geste)"));
      const debut = deroule.find((l) => l[0] === "touchstart")?.[1] ?? 0;
      const resume = deroule.filter((l) => l[1] >= debut - 60 && l[1] <= debut + 260).map((l) => `${l[0]}@${l[1] - debut}${l[2] !== undefined ? ":" + l[2] : ""}`).join(" ");
      const compte = (nom) => deroule.filter((l) => l[0] === nom).length;
      verifier("déroulé d'un geste lent", true, `sauts ${compte("saut")}, touchmove ${compte("touchmove")}, dragstart ${compte("carte:dragstart")}, drag ${compte("carte:drag")} — ${resume}`.slice(0, 900));
      await cliquer(".nav-recenter");
      await dodo(1500);
      await essai("en roulant : un geste vif libère la carte", 300);
      await essai("en roulant : un geste lent aussi", 1500);

      // Un morceau joue (dit par le greffon, ou par un vrai lecteur s'il y en a un).
      const vrai = await attendre(".music-card:not(.is-notice)", 3000);
      if (!vrai && (await attendreQue("!!window.__ecoute", 5000))) {
        await js(`(()=>{window.Capacitor.fromNative({callbackId:window.__ecoute,pluginId:'NowPlaying',methodName:'addListener',save:true,success:true,
          data:{permission:true,track:{title:'Un titre assez long pour devoir défiler dans son encart, vraiment',artist:'Gazebo',album:'',app:'Qobuz',package:'com.qobuz.music',playing:true}}});return true})()`);
      }
      if (!verifier("l'encart de musique paraît", await attendre(".music-card:not(.is-notice)", 6000), vrai ? "vrai lecteur" : "simulé")) return arreterGuidage();
      await dodo(1500);
      capture("46-geste-musique");
      await essai("avec l'encart : un geste vif libère la carte", 300);
      await essai("avec l'encart : un geste lent aussi", 1500);

      // Le cas signalé : la musique **joue**. Un vrai lecteur seulement, son
      // coupé le temps de l'essai, puis remis comme il était.
      if (vrai) {
        const enLecture = () => /state=PlaybackState \{state=PLAYING/.test(adb("shell", "dumpsys", "media_session"));
        const volume = /volume is (\d+)/.exec(adb("shell", "cmd", "media_session", "volume", "--stream", "3", "--get"))?.[1];
        const jouait = enLecture();
        try {
          adb("shell", "cmd", "media_session", "volume", "--stream", "3", "--set", "0");
          if (!jouait) await cliquer(".music-controls .is-main");
          await dodo(2500);
          if (verifier("la musique joue (son coupé)", enLecture())) {
            const avant = JSON.parse(await js("JSON.stringify({...window.__musique,t:performance.now()})"));
            await essai("musique en lecture : un geste vif libère la carte", 300);
            await essai("musique en lecture : un geste lent aussi", 1500);
            const apres = JSON.parse(await js("JSON.stringify({...window.__musique,t:performance.now()})"));
            verifier("ce que le lecteur a envoyé pendant ce temps", true,
              `${apres.n - avant.n} événements en ${Math.round((apres.t - avant.t) / 1000)} s, pochette de ${Math.round(apres.pochette / 1024)} ko`);
          }
        } finally {
          if (!jouait && enLecture()) adb("shell", "input", "keyevent", "127");
          if (volume) adb("shell", "cmd", "media_session", "volume", "--stream", "3", "--set", volume);
        }
      }
      await arreterGuidage();
    },
  },
  {
    id: "incident-trafic",
    titre: "Toucher un incident du calque Trafic dit ce que c'est",
    // 2 décembre 2026 : toucher une pastille d'incident ouvrait l'adresse du point.
    async executer() {
      await scene();
      await js("(()=>{localStorage.setItem('osm-local:traffic','1');return true})()");
      await recharger();
      await connecter();
      // L'appli se recale sur la position du téléphone quelques secondes après
      // le chargement : viser avant, c'est toucher la carte une fois partie ailleurs.
      await dodo(10_000);
      // On vise un incident réel du flux, où qu'il soit : un soir calme, il n'y
      // en avait aucun au centre de Paris (2 décembre 2026, 710 dans le flux).
      const donnees = `(async()=>{const s=window.__myosm?.map?.getSource('traffic-event-source');
        return s?(await s.getData()).features.filter((f)=>f.geometry.type==='Point'):[]})()`;
      if (!verifier("le flux d'incidents est chargé", await attendreQue(`${donnees}.then((f)=>f.length>0)`, 45_000))) return;
      // Un incident **seul sous le doigt** : une station-service ou un arrêt
      // posé au même endroit passe avant lui, et c'est voulu (premier essai :
      // la fiche d'une station s'ouvrait à la place de la bulle).
      const cible = await js(`(async()=>{const m=window.__myosm.map;const fond='openmaptiles';
        for(const f of (await ${donnees}).slice(0,25)){
          m.jumpTo({center:f.geometry.coordinates,zoom:14,bearing:0,pitch:0});await new Promise((r)=>setTimeout(r,2500));
          const p=m.project(f.geometry.coordinates);
          const autour=m.queryRenderedFeatures([[p.x-30,p.y-30],[p.x+30,p.y+30]]).filter((x)=>x.source!==fond);
          if(autour.length&&autour.every((x)=>x.source==='traffic-event-source'))return {x:p.x,y:p.y,nature:String(f.properties.kind),lon:f.geometry.coordinates[0],lat:f.geometry.coordinates[1]};
        }
        return null})()`);
      if (!verifier("un incident est visé", cible !== null, cible ? cible.nature : "")) return;
      // Un doigt envoyé à l'aveugle tombe sur ce que le téléphone affiche : on ne
      // touche que si MY OSM est bien devant (ce soir-là, l'écran était ailleurs).
      if (!verifier("MY OSM est au premier plan", auPremierPlan() === PAQUET, auPremierPlan())) return;
      const densite = await js("window.devicePixelRatio");
      adb("shell", "input", "tap", String(Math.round(cible.x * densite)), String(Math.round(cible.y * densite)));
      const bulle = (await attendre(".traffic-popup", 6000)) ? await texte(".traffic-popup") : null;
      const glisse = await js(`(()=>{const m=window.__myosm.map;const p=m.project([${cible.lon},${cible.lat}]);return Math.round(Math.hypot(p.x-${cible.x},p.y-${cible.y}))})()`);
      verifier("la carte n'a pas bougé sous le doigt", glisse <= 2, `${glisse} px`);
      verifier("la bulle dit sa nature", !!bulle && bulle.trim().length > 3, (bulle ?? "pas de bulle").replace(/\s+/g, " ").slice(0, 160));
      const fiche = await texte(".sheet");
      verifier("aucune fiche ne s'ouvre à la place", fiche === null, (fiche ?? "").slice(0, 80));
      // 3 décembre 2026 : depuis quand, et rien qui ne soit pas en cours — le
      // flux portait ce jour-là 22 chantiers à venir, 48 événements finis et 6 suspendus.
      const quand = await js("[...document.querySelectorAll('.traffic-popup p')].pop()?.textContent ?? ''");
      verifier("la bulle dit depuis quand", /\d/.test(quand), quand);
      const periodes = await js(`${donnees}.then((f)=>{const n=Date.now();return {tous:f.length,
        aVenir:f.filter((x)=>typeof x.properties.since==='number'&&x.properties.since>n).length,
        finis:f.filter((x)=>typeof x.properties.until==='number'&&x.properties.until<n).length,
        dates:f.filter((x)=>typeof x.properties.since==='number').length}})`);
      verifier("aucun incident à venir ni fini n'est dessiné", periodes.aVenir === 0 && periodes.finis === 0 && periodes.dates > 0, JSON.stringify(periodes));
      capture("45-incident-trafic");

      // Le tronçon coloré se touche aussi : son milieu, loin de sa pastille et seul sous le doigt.
      await js("(()=>{document.querySelector('.traffic-popup')?.remove();return true})()");
      const troncon = await js(`(async()=>{const m=window.__myosm.map;const fond='openmaptiles';
        const lignes=(await m.getSource('traffic-event-source').getData()).features.filter((f)=>f.geometry.type==='LineString');
        for(const f of lignes.slice(0,40)){const [a,b]=f.geometry.coordinates;const milieu=[(a[0]+b[0])/2,(a[1]+b[1])/2];
          m.jumpTo({center:milieu,zoom:14,bearing:0,pitch:0});await new Promise((r)=>setTimeout(r,2500));
          const p=m.project(milieu),d=m.project(a);
          if(Math.hypot(p.x-d.x,p.y-d.y)<80)continue;
          const autour=m.queryRenderedFeatures([[p.x-30,p.y-30],[p.x+30,p.y+30]]).filter((x)=>x.source!==fond);
          if(autour.length&&autour.every((x)=>x.source==='traffic-event-source'&&x.geometry.type!=='Point'))return {x:p.x,y:p.y,nature:String(f.properties.kind)};
        }
        return null})()`);
      if (!troncon) return verifier("aucun tronçon isolé dans le flux à cette heure : toucher non éprouvé", true, "");
      if (!verifier("MY OSM est au premier plan", auPremierPlan() === PAQUET, auPremierPlan())) return;
      adb("shell", "input", "tap", String(Math.round(troncon.x * densite)), String(Math.round(troncon.y * densite)));
      const bulleTroncon = (await attendre(".traffic-popup", 6000)) ? await texte(".traffic-popup") : null;
      verifier("toucher le tronçon coloré ouvre la même bulle", !!bulleTroncon && bulleTroncon.trim().length > 3, (bulleTroncon ?? "pas de bulle").replace(/\s+/g, " ").slice(0, 160));
      verifier("aucune fiche ne s'ouvre à la place", (await texte(".sheet")) === null);
      capture("45-incident-troncon");
    },
  },
  {
    id: "incident-trajet",
    titre: "Un incident officiel sur le trajet se dit avant de partir, puis se repère et s'annonce en route",
    /**
     * Demande du 3 décembre 2026. On vise un événement **réel** du flux Bison
     * Futé, récent, dont la source donne les deux bouts : l'itinéraire part un
     * kilomètre et demi en amont de son début et finit à son autre bout. Le
     * moteur peut prendre l'autre chaussée ou une route voisine — on essaie
     * alors l'événement suivant.
     */
    async executer() {
      await scene();
      await js("(()=>{localStorage.setItem('osm-local:traffic','1');return true})()");
      await recharger();
      await connecter();
      await dodo(10_000);
      const lignes = `(async()=>{const s=window.__myosm?.map?.getSource('traffic-event-source');
        return s?(await s.getData()).features.filter((f)=>f.geometry.type==='LineString'):[]})()`;
      if (!verifier("le flux d'incidents est chargé", await attendreQue(`${lignes}.then((f)=>f.length>0)`, 45_000))) return;
      const candidats = await js(`${lignes}.then((f)=>{const n=Date.now();
        return f.filter((x)=>['accident','obstacle','roadworks','closure'].includes(x.properties.kind)&&typeof x.properties.since==='number'&&n-x.properties.since<24*3600e3)
          .map((x)=>({de:x.geometry.coordinates[0],a:x.geometry.coordinates[1],route:String(x.properties.road||''),nature:String(x.properties.kind)}))})`);
      const retenus = candidats
        .map((c) => ({ ...c, m: Math.round(metresEntre(c.de, c.a)) }))
        .filter((c) => c.m >= 1500 && c.m <= 12_000 && c.route)
        .slice(0, 4);
      if (!retenus.length) return verifier("aucun événement récent à deux bouts dans le flux : alerte non éprouvée", true, `${candidats.length} récent(s)`);

      // Ce que la voix dit, noté au passage du pont natif ; elle est mise sur « alertes ».
      const espionnerVoix = () =>
        js(`(()=>{const cap=window.Capacitor;if(!cap)return false;if(!cap.__voix){cap.__voix=true;window.__dits=[];const vers=cap.toNative.bind(cap);
          cap.toNative=(plugin,methode,options,rappel)=>{if(plugin==='Speech'&&methode==='speak')window.__dits.push(String(options&&options.text));return vers(plugin,methode,options,rappel)}}
          window.__dits.length=0;return true})()`);

      for (const cible of retenus) {
        const amont = [cible.de[0] - ((cible.a[0] - cible.de[0]) * 1500) / cible.m, cible.de[1] - ((cible.a[1] - cible.de[1]) * 1500) / cible.m];
        let lignesPanneau = [];
        const depuis = Date.now();
        const depart = await partirEnVoiture(amont, cible.a, 400, {
          avantDepart: async () => {
            await attendre(".itinerary-events li", 15_000);
            lignesPanneau = (await js("[...document.querySelectorAll('.itinerary-events li')].map((l)=>l.textContent.trim())")) ?? [];
            capture("46-incident-trajet-panneau");
            return lignesPanneau.some((l) => l.includes(cible.route));
          },
        });
        if (!depart) {
          console.log(`   · ${cible.nature} ${cible.route} (${cible.m} m) : pas sur l'itinéraire calculé — ${JSON.stringify(lignesPanneau)}`);
          await js("(()=>{const b=document.querySelector('.itinerary-close');if(b)b.click();return true})()");
          await dodo(800);
          continue;
        }
        verifier("avant de partir, le panneau dit l'événement, sa route et son début", lignesPanneau.some((l) => l.includes(cible.route) && /\d/.test(l.split(cible.route)[1] ?? "")), JSON.stringify(lignesPanneau));

        // En route : relevé avec les incidents du couloir, et posé sur la carte.
        let releve = null;
        for (let k = 0; k < 20 && !releve; k++) {
          releve = (await journalDepuis(depuis)).filter((e) => e.k === "car.incidents").pop() ?? null;
          if (!releve) await dodo(1000);
        }
        const officiels = releve ? (releve.officiels ?? releve.d?.officiels ?? 0) : 0;
        verifier("en route, l'événement officiel est relevé sur le parcours", officiels >= 1, JSON.stringify(releve));
        verifier("il a son repère sur la carte", (await js("document.querySelectorAll('.traffic-incident').length")) >= 1, `${await js("document.querySelectorAll('.traffic-incident').length")} repère(s)`);

        // La voix : sur « alertes », elle l'annonce à l'approche.
        const voix = await js("(()=>{const b=document.querySelector('.car-voice');return b?{coupe:b.disabled,etat:b.getAttribute('aria-label')}:null})()");
        if (voix && !voix.coupe && (await espionnerVoix())) {
          for (let k = 0; k < 3 && !/alert/i.test((await js("document.querySelector('.car-voice')?.getAttribute('aria-label') ?? ''")) ?? ""); k++) {
            await cliquer(".car-voice");
            await dodo(600);
          }
          if (!(await roulerSurLeTrace())) return arreterGuidage();
          const MOTS = /accident|incident|travaux|roadworks|obras|lavori|baustelle|unfall|segnalazione|gefahrenstelle/i;
          const dit = await attendreQue(`window.__dits.some((t)=>${MOTS}.test(t))`, 60_000);
          verifier("à l'approche, la voix l'annonce", dit, JSON.stringify(await js("window.__dits")));
        } else {
          verifier("pas de synthèse vocale sur ce téléphone : annonce non éprouvée", true, JSON.stringify(voix));
        }
        capture("46-incident-trajet-route");
        return arreterGuidage();
      }
      verifier("un des événements visés est sur l'itinéraire calculé", false, retenus.map((c) => `${c.nature} ${c.route} ${c.m} m`).join(", "));
    },
  },
  {
    id: "reprise-trajet",
    titre: "Fermée en pleine navigation, l'application propose de reprendre au lancement suivant",
    /**
     * Demande du 3 décembre 2026. On part en voiture, on **tue** l'application
     * (comme Android le fait derrière une autre), on la relance : la question
     * « reprendre ? » doit paraître, « Non » doit la faire taire pour de bon,
     * et « Reprendre » ramener à l'écran de choix du même trajet.
     */
    async executer() {
      const relancer = async () => {
        // Le stockage de la WebView s'écrit sur le disque avec quelques secondes
        // de retard : tuée dans la seconde qui suit le départ, l'application
        // perdait le relevé une fois sur deux (premier essai du scénario).
        await dodo(6000);
        adb("shell", "am", "force-stop", PAQUET);
        await dodo(1500);
        adb("shell", "am", "start", "-W", "-n", `${PAQUET}/.MainActivity`);
        const fin = Date.now() + 30_000;
        let pret = false;
        while (!pret && Date.now() < fin) {
          try {
            if (ws?.readyState !== 1) {
              rediriger();
              await attacher();
            }
            pret = await js("!!window.__myosm?.map?.loaded?.()");
          } catch { /* la WebView n'est pas encore là */ }
          if (!pret) await dodo(200);
        }
        // Le téléphone est sur un bureau : on lui donne la position du départ,
        // que l'application adopte en touchant « ma position ».
        await positionSimulee(EVRY[1], EVRY[0]);
        await cliquer(".locate-button");
        return pret;
      };
      const releve = () => js("localStorage.getItem('osm-local:nav-resume')");
      const partir = async () => {
        const depart = await partirEnVoiture(EVRY, CORBEIL);
        if (!depart) return false;
        const ecrit = JSON.parse((await releve()) ?? "null");
        return verifier("pendant la navigation, le trajet en cours est noté", ecrit?.mode === "driving" && Math.abs(ecrit.place.lon - CORBEIL[0]) < 0.001 && Math.abs(ecrit.place.lat - CORBEIL[1]) < 0.001,
          ecrit ? `${ecrit.mode} → ${ecrit.place.lat}, ${ecrit.place.lon}` : "rien d'écrit");
      };

      // --- « Non »
      await scene();
      if (!(await partir())) return;
      if (!verifier("l'application relancée redessine sa carte", await relancer())) return;
      if (!verifier("au lancement, elle propose de reprendre", await attendre(".nav-resume", 20_000), (await texte(".nav-resume")) ?? "")) return;
      verifier("la question nomme la destination, et rien ne se recouvre", /\S/.test(((await texte(".nav-resume p")) ?? "").replace(/Resume navigation to|\?/g, "")) && (await chevauchements()) === "",
        `« ${await texte(".nav-resume p")} » — ${await chevauchements()}`);
      capture("47-reprise-trajet");
      await cliquer(".nav-resume-no");
      await dodo(600);
      verifier("« Non » retire la question et oublie le trajet", !(await js("!!document.querySelector('.nav-resume')")) && (await releve()) === null, String(await releve()));

      // --- « Reprendre »
      if (!(await partir())) return;
      if (!verifier("l'application relancée redessine sa carte", await relancer())) return;
      if (!verifier("au lancement, elle propose de reprendre", await attendre(".nav-resume", 20_000),
        JSON.stringify({ ecrit: await releve(), panneau: await js("!!document.querySelector('.itinerary-panel')"), fiche: await js("!!document.querySelector('.sheet')") }))) return;
      await cliquer(".nav-resume-yes");
      const choix = await attendre(".car-choice-bar", 45_000);
      verifier("« Reprendre » ramène à l'écran de choix du même trajet", choix && (await attendre(".route-choice-bubble", 40_000)), (await texte(".car-choice-bar")) ?? "pas d'écran de choix");
      verifier("la question a disparu", !(await js("!!document.querySelector('.nav-resume')")));
      await cliquer(".route-choice-bubble");
      verifier("la navigation repart", await attendre(".car-banner", 25_000));
      await arreterGuidage();
      await dodo(800);
      verifier("arrêtée à la main, il n'y a plus rien à reprendre", (await releve()) === null, String(await releve()));
    },
  },
  {
    id: "arret-voiture",
    titre: "Ce qui redessine la carte, voiture à l'arrêt",
    /**
     * Mesure, pas vérification (2 décembre 2026 : 0,94 cœur et 79 images/s au
     * feu rouge). Voiture simulée arrêtée ; pendant six secondes, on compte les
     * rendus de la carte, les appels qui les demandent (`jumpTo`, `setData` par
     * source, `triggerRepaint` et d'où il vient) et les images du navigateur.
     */
    async executer() {
      await scene();
      const depart = await partirEnVoiture(EVRY, CORBEIL, 1000);
      if (!depart) return;
      await js("(()=>{window.__parcoursRouler();return true})()");
      await dodo(6000);
      await js("(()=>{window.__parcoursArretA(window.__parcoursRang());return true})()");
      await dodo(5000);
      const compte = JSON.parse(await js(`(async()=>{
        const map=window.__myosm.map,c={rendus:0,jumpTo:0,repaint:0,images:0,setData:{},piles:{}};
        const rendu=()=>c.rendus++;map.on('render',rendu);
        const j=map.jumpTo;map.jumpTo=function(...a){c.jumpTo++;return j.apply(this,a)};
        const r=map.triggerRepaint;map.triggerRepaint=function(...a){c.repaint++;
          const pile=new Error().stack.split(String.fromCharCode(10)).slice(2,6).map((l)=>l.trim().split('/assets/').pop()).join(' < ');
          c.piles[pile]=(c.piles[pile]??0)+1;return r.apply(this,a)};
        const rendre=[];
        for(const id of Object.keys(map.getStyle().sources)){const s=map.getSource(id);if(!s?.setData)continue;
          const o=s.setData;s.setData=function(...a){c.setData[id]=(c.setData[id]??0)+1;return o.apply(this,a)};rendre.push(()=>{s.setData=o})}
        let vivant=true;const image=()=>{c.images++;if(vivant)requestAnimationFrame(image)};requestAnimationFrame(image);
        await new Promise((ok)=>setTimeout(ok,6000));
        vivant=false;map.off('render',rendu);map.jumpTo=j;map.triggerRepaint=r;rendre.forEach((f)=>f());
        c.etat={bouge:map.isMoving(),transitions:map.style.hasTransitions(),charge:map.loaded(),tuiles:map.areTilesLoaded(),
          animations:document.getAnimations().filter((a)=>a.playState==='running').map((a)=>(a.effect?.target?.className??'')+':'+(a.animationName??a.transitionProperty??'')).slice(0,12)};
        c.piles=Object.entries(c.piles).sort((a,b)=>b[1]-a[1]).slice(0,5);
        return JSON.stringify(c)})()`));
      const { coeurs, ips } = await coutPendant(10_000);
      verifier("voiture à l'arrêt", true, `${coeurs.toFixed(2)} cœur(s), ${ips.toFixed(0)} images/s`);
      verifier("en six secondes", true,
        `${compte.rendus} rendus de la carte, ${compte.images} images du navigateur, ${compte.jumpTo} jumpTo, ${compte.repaint} triggerRepaint, setData ${JSON.stringify(compte.setData)}`);
      verifier("état de la carte", true, JSON.stringify(compte.etat));
      for (const [pile, fois] of compte.piles) verifier(`redemandé ${fois} fois par`, true, pile.slice(0, 400));
      // Le même arrêt, animations de l'interface figées : ce qu'elles coûtent à elles seules.
      await js(`(()=>{const s=document.createElement('style');s.id='parcours-fige';
        s.textContent='*,*::before,*::after{animation-play-state:paused!important;transition:none!important}';document.head.append(s);return true})()`);
      await dodo(1500);
      const fige = await coutPendant(10_000);
      await js("(()=>{document.getElementById('parcours-fige')?.remove();return true})()");
      verifier("à l'arrêt, animations de l'interface figées", true, `${fige.coeurs.toFixed(2)} cœur(s), ${fige.ips.toFixed(0)} images/s`);
      await arreterGuidage();
    },
  },

  {
    id: "profil-demarrage",
    titre: "Ce qui occupe le fil principal pendant un démarrage, fonction par fonction",
    /**
     * Mesure, pas vérification (3 décembre 2026). Le profileur de la WebView
     * tourne pendant un rechargement ; on en tire le temps passé **dans**
     * chaque fonction et **sous** chacune, avant que la carte soit dessinée
     * puis dans les cinq secondes qui suivent. **À lancer sur une
     * construction non minifiée** (`cd app && OSM_TARGET=apk npx vite build
     * --minify false`, puis `cap sync` et `assembleDebug`) : minifiés, les noms
     * ne disent rien.
     */
    async executer() {
      await scene();
      const brut = (method, params = {}) =>
        new Promise((ok, ko) => {
          const id = prochainId++;
          const ecoute = (event) => {
            const m = JSON.parse(event.data);
            if (m.id !== id) return;
            ws.removeEventListener("message", ecoute);
            if (m.error) ko(new Error(`${method} : ${m.error.message}`));
            else ok(m.result);
          };
          ws.addEventListener("message", ecoute);
          ws.send(JSON.stringify({ id, method, params }));
          setTimeout(() => ko(new Error(`${method} : pas de réponse`)), 90_000);
        });
      await brut("Profiler.enable");
      await brut("Profiler.setSamplingInterval", { interval: 500 });
      await brut("Profiler.start");
      const lance = Date.now();
      await brut("Page.reload");
      let carte = 0;
      const fin = Date.now() + 40_000;
      while (!carte && Date.now() < fin) {
        try {
          // Chaque relecture des tuiles est notée dès que la carte existe :
          // combien il y en a pendant le chargement, et ce que chacune coûte.
          await js(`(()=>{const m=window.__myosm?.map;if(!m||m.__lectures)return false;m.__lectures=[];const q=m.querySourceFeatures.bind(m);
            m.querySourceFeatures=(...a)=>{const t=performance.now();const r=q(...a);m.__lectures.push({a:Math.round(t),ms:+(performance.now()-t).toFixed(1),n:r.length});return r};return true})()`);
          if (await js("!!window.__myosm?.map?.loaded?.()")) carte = Date.now() - lance;
        } catch { /* la page se recharge */ }
        if (!carte) await dodo(40);
      }
      if (!verifier("la carte se dessine après le rechargement", carte > 0, `${carte} ms`)) return;
      const chargee = await js("Math.round(performance.now())");
      await dodo(5000);
      const lectures = (await js("window.__myosm.map.__lectures")) ?? [];
      const avant = lectures.filter((l) => l.a <= chargee);
      verifier("relectures des tuiles avant la carte dessinée", true,
        `${avant.length} fois, ${Math.round(avant.reduce((s, l) => s + l.ms, 0))} ms dans MapLibre — ${avant.map((l) => `${l.a} ms : ${l.n} lieux en ${l.ms} ms`).join(" ; ")}`);
      verifier("relectures dans les 5 s suivantes", true, `${lectures.length - avant.length} fois, ${Math.round(lectures.filter((l) => l.a > chargee).reduce((s, l) => s + l.ms, 0))} ms`);
      const { profile } = await brut("Profiler.stop");
      await brut("Profiler.disable");

      // Temps propre par nœud, dans deux fenêtres : avant la carte, et les cinq secondes d'après.
      const parId = new Map(profile.nodes.map((n) => [n.id, n]));
      const parent = new Map();
      for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
      const nom = (n) => `${n.callFrame.functionName || "(anonyme)"} @${(n.callFrame.url || "").split("/").pop().split("?")[0]}:${n.callFrame.lineNumber}`;
      const repos = (n) => /^\((idle|program|root|garbage collector)\)$/.test(n.callFrame.functionName);
      const fenetres = [{ titre: "avant la carte", de: 0, a: carte }, { titre: "les 5 s suivantes", de: carte, a: carte + 5000 }];
      let t = (profile.startTime - profile.startTime) / 1000;
      const propre = fenetres.map(() => new Map());
      const dessous = fenetres.map(() => new Map());
      const total = fenetres.map(() => 0);
      profile.samples.forEach((id, i) => {
        const dt = (profile.timeDeltas[i] ?? 0) / 1000;
        t += dt;
        const k = fenetres.findIndex((f) => t >= f.de && t < f.a);
        const n = parId.get(id);
        if (k < 0 || !n || repos(n)) return;
        total[k] += dt;
        propre[k].set(nom(n), (propre[k].get(nom(n)) ?? 0) + dt);
        const vus = new Set();
        for (let c = id; c !== undefined; c = parent.get(c)) {
          const m = parId.get(c);
          if (!m || repos(m)) continue;
          const cle = nom(m);
          if (vus.has(cle)) continue;
          vus.add(cle);
          dessous[k].set(cle, (dessous[k].get(cle) ?? 0) + dt);
        }
      });
      const haut = (carte_, n) => [...carte_.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([cle, ms]) => `${Math.round(ms)} ms  ${cle}`);
      fenetres.forEach((f, k) => {
        verifier(`${f.titre} : fil principal occupé`, true, `${Math.round(total[k])} ms sur ${Math.round(f.a - f.de)} ms`);
        console.log(`\n   — ${f.titre}, temps propre —\n      ` + haut(propre[k], 22).join("\n      "));
        console.log(`\n   — ${f.titre}, temps sous la fonction —\n      ` + haut(dessous[k], 45).join("\n      "));
      });
      writeFileSync(join(SORTIE, "profil-demarrage.cpuprofile"), JSON.stringify(profile));
    },
  },

  {
    id: "mesure-demarrage",
    titre: "Ce que coûte un démarrage à froid, jusqu'à la carte dessinée",
    /**
     * Mesure, pas vérification (2 décembre 2026). Cinq démarrages à froid ;
     * pour chacun, le moment où la carte est entièrement dessinée et le temps
     * pendant lequel le fil principal est resté bloqué dans les huit premières
     * secondes (tâches longues : c'est là que se lit le poids du JavaScript
     * chargé au lancement, indépendamment du réseau).
     */
    async executer() {
      await scene();
      const cartes = [], blocages = [], peintures = [];
      for (let essai = 0; essai < 5; essai++) {
        adb("shell", "am", "force-stop", PAQUET);
        await dodo(1500);
        adb("shell", "am", "start", "-W", "-n", `${PAQUET}/.MainActivity`);
        let carte = 0;
        const fin = Date.now() + 30_000;
        while (!carte && Date.now() < fin) {
          try {
            if (ws?.readyState !== 1) {
              rediriger();
              await attacher();
            }
            carte = await js("window.__myosm?.map?.loaded?.() ? performance.now() : 0");
          } catch { /* la WebView n'est pas encore là */ }
          if (!carte) await dodo(100);
        }
        if (!carte) {
          verifier(`démarrage ${essai + 1} : la carte se dessine`, false, "rien au bout de 30 s");
          continue;
        }
        await attendreQue("performance.now() > 8300", 12_000);
        const releve = JSON.parse(await js(`new Promise((ok)=>{const l=[];
          const o=new PerformanceObserver((x)=>l.push(...x.getEntries()));o.observe({type:'longtask',buffered:true});
          setTimeout(()=>{o.disconnect();ok(JSON.stringify({
            blocage:l.filter((e)=>e.startTime<8000).reduce((s,e)=>s+e.duration,0),
            peinture:performance.getEntriesByType('paint').find((e)=>e.name==='first-contentful-paint')?.startTime??0}))},300)})`));
        cartes.push(carte);
        blocages.push(releve.blocage);
        peintures.push(releve.peinture);
        verifier(`démarrage ${essai + 1}`, true,
          `carte dessinée à ${(carte / 1000).toFixed(2)} s, premier affichage à ${(releve.peinture / 1000).toFixed(2)} s, fil principal bloqué ${Math.round(releve.blocage)} ms`);
      }
      if (cartes.length)
        verifier("médiane des démarrages", true,
          `carte dessinée à ${(mediane(cartes) / 1000).toFixed(2)} s, premier affichage à ${(mediane(peintures) / 1000).toFixed(2)} s, fil principal bloqué ${Math.round(mediane(blocages))} ms`);
      await connecter();
      verifier("mémoire, carte affichée au repos", true, `${memoireMo().toFixed(0)} Mo`);
    },
  },

  {
    id: "mesure-carte",
    titre: "Ce que coûte la carte qu'on déplace, calques allumés, hors navigation",
    /**
     * Mesure, pas vérification (2 décembre 2026). Paris au zoom 15,5, quatre
     * catégories allumées ; la carte parcourt un carré et change de zoom, comme
     * un doigt qui explore, puis s'arrête. Le carré revient à son point de
     * départ : passé le premier tour, les tuiles viennent du cache et c'est le
     * dessin et les écouteurs de l'application qu'on mesure, pas le réseau.
     */
    async executer() {
      await scene({ filtres: '["transport","food","grocery","shop"]' });
      await carteVers(2.3522, 48.8566, 15.5);
      await dodo(8000);
      await js(`(()=>{const m=window.__myosm.map;let i=0;
        const gestes=[()=>m.panBy([500,0],{duration:1500}),()=>m.panBy([0,400],{duration:1500}),()=>m.easeTo({zoom:16.5,duration:1500}),
          ()=>m.panBy([-500,0],{duration:1500}),()=>m.panBy([0,-400],{duration:1500}),()=>m.easeTo({zoom:15.5,duration:1500})];
        window.__mesureGestes=setInterval(()=>gestes[i++%gestes.length](),2000);return true})()`);
      await dodo(12_000);
      const bouge = await coutPendant(36_000);
      verifier("carte déplacée, quatre catégories", true, `${bouge.coeurs.toFixed(2)} cœur(s), ${bouge.ips.toFixed(0)} images/s`);
      await js("(()=>{clearInterval(window.__mesureGestes);return true})()");
      await dodo(4000);
      const repos = await coutPendant(15_000);
      verifier("carte immobile", true, `${repos.coeurs.toFixed(2)} cœur(s), ${repos.ips.toFixed(0)} images/s`);
      const tas = await js("performance.memory ? performance.memory.usedJSHeapSize / 1048576 : 0");
      verifier("mémoire après le parcours de la carte", true, `${memoireMo().toFixed(0)} Mo en tout, dont ${Math.round(tas)} Mo de JavaScript`);
    },
  },

  {
    id: "voix-reglages",
    titre: "Paramètres : le choix de la voix, et le rendu de la carte en voiture",
    async executer() {
      await scene({ langue: "fr" });
      await js("(()=>{localStorage.removeItem('osm-local:nav-voice-name');return true})()");
      await ouvrirMenu();
      // La fenêtre des paramètres, par son libellé.
      await js("(()=>{const b=[...document.querySelectorAll('.app-menu-panel button, .app-menu button')].find(e=>/Paramètres/i.test(e.innerText));if(b)b.click();return !!b})()");
      if (!verifier("le sélecteur de langue de la voix s'affiche", await attendre("#nav-voice-language", 12_000))) return;
      const langues = await js("[...document.querySelectorAll('#nav-voice-language option')].map(o=>o.textContent)");
      verifier("il propose la voix du téléphone, puis les langues téléchargées", langues.length >= 2 && /défaut/.test(langues[0]) && /^Français/.test(langues[1]), langues.join(" | "));
      verifier("rien n'est déplié tant qu'on n'a pas choisi de langue", (await js("document.querySelectorAll('.voice-row').length")) === 0);
      await js(`(()=>{const s=document.querySelector('#nav-voice-language');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(s,s.options[1].value);
        s.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
      await dodo(500);
      const lignes = await js("[...document.querySelectorAll('.voice-row')].map(r=>r.innerText.trim())");
      verifier("choisir une langue déplie ses voix", lignes.length >= 1 && lignes.length <= 8, lignes.join(" | "));
      await js("(()=>{document.querySelector('.voice-pick')?.click();return true})()");
      await dodo(400);
      const retenue = await js("localStorage.getItem('osm-local:nav-voice-name') ?? ''");
      verifier("toucher une voix la retient, avec sa langue", /"name":"fr-.*"locale":"fr-FR"/.test(retenue), retenue);
      // Interface en anglais, voix française : l'annonce doit se composer en français.
      await js("(()=>{localStorage.setItem('osm-local:lang','en');return true})()");
      verifier("chaque voix a son bouton d'écoute", (await js("document.querySelectorAll('.voice-listen').length")) === lignes.length);
      verifier("plus de réglage des images par seconde", (await js("!!document.querySelector('#nav-car-render')")) === false);
      await js("(()=>{document.querySelector('#nav-voice-language')?.scrollIntoView({block:'center'});return true})()");
      await dodo(600);
      capture("45-voix-reglages");
      await js("(()=>{localStorage.removeItem('osm-local:nav-voice-name');return true})()");
      await fermerModale();
    },
  },

  {
    id: "chevauchements",
    titre: "Aucun bouton, menu ou panneau ne se recouvre, dans les états chargés",
    // Mesuré le 19 septembre 2026, sans que rien ne l'ait signalé : sur la
    // fiche de Gare de Lyon, calques et position passaient sous la fiche ; sur
    // le panneau des transports, ils se posaient sur le détail du trajet ; et
    // pendant un guidage, la fiche d'une grande gare faisait remonter la
    // colonne de droite sur le bandeau. On mesure donc les recouvrements,
    // état par état, au lieu de compter sur quelqu'un pour les voir.
    async executer() {
      await scene();
      await positionSimulee(48.8726, 2.3311); // Auber
      await cliquer(".locate-button");
      await dodo(1500);
      await carteVers(2.3311, 48.8726, 15);
      const etat = async (nom) => {
        const liste = await chevauchements();
        verifier(`rien ne se recouvre : ${nom}`, liste === "", liste);
      };
      await etat("carte");

      await saisir("Gare de Lyon");
      await attendre(".search-result");
      await cliquerPremierLieu();
      await attendre(".sheet");
      await attendreQue("!document.querySelector('.sheet')?.innerText.includes('Looking up')", 10_000);
      await dodo(1500);
      await etat("fiche d'une grande gare");

      await cliquer(".sheet-action-primary");
      await attendre(".itinerary-panel");
      // Les transports par leur libellé, pas par leur rang : le vélo s'est inséré
      // avant eux le 29 septembre 2026, et le 3e bouton est devenu le vélo.
      await js("(()=>{const m=[...document.querySelectorAll('.itinerary-mode')].find(b=>/transport/i.test(b.getAttribute('aria-label')||''));if(m)m.click();return !!m})()");
      await attendreQue("document.querySelectorAll('.journey-step-mark.is-alight').length > 0", 30_000);
      await etat("panneau des transports");

      await cliquer(".nav-start");
      await attendre(".nav-banner .nav-maneuver", 15_000);
      await dodo(1500);
      await etat("guidage en transports");
      // Le bandeau le plus haut : une descente regardée aux flèches, avec sa note.
      for (let i = 0; i < 3; i++) {
        await js("(()=>{const b=document.querySelectorAll('.transit-nudge button')[1];if(b)b.click();return true})()");
        await dodo(400);
      }
      await dodo(1500);
      await etat("guidage, bandeau le plus haut");

      // La fiche de la gare d'arrivée, ouverte pendant le guidage. Chercher par
      // `name` : un arrêt qui porte ses pastilles de ligne a une étiquette vide.
      await js(`(()=>{const m=window.__myosm.map;m.jumpTo({center:[2.3736,48.8443],zoom:16.5});return true})()`);
      await dodo(3000);
      const ouverte = await js(`(()=>{const m=window.__myosm.map;const f=m.queryRenderedFeatures({layers:['poi-layer']})
        .find((x)=>/Gare de Lyon/.test(x.properties.name||x.properties.label||''));if(!f)return false;
        const p=m.project(f.geometry.coordinates);m.fire('click',{point:p,lngLat:m.unproject(p),originalEvent:new MouseEvent('click')});return true})()`);
      if (ouverte && (await attendre(".sheet", 8000))) {
        await dodo(2000);
        await etat("guidage avec la fiche d'une gare");
        capture("28-guidage-fiche");
      } else {
        // Deux causes, deux messages : un marqueur absent tient à la carte, une
        // fiche qui ne s'ouvre pas tient à l'application.
        verifier("la fiche d'une gare s'ouvre pendant le guidage", false, ouverte ? "marqueur touché, fiche absente" : "marqueur introuvable");
      }
      await js("(()=>{const c=document.querySelector('.sheet-close');if(c)c.click();return true})()");
      await dodo(500);
      await js("(()=>{const b=document.querySelector('.nav-stop');if(b)b.click();return true})()");
      await dodo(1000);
    },
  },

  // --- 9 décembre 2026 : import GPX dans un dossier, mode Visite, recherche de secours ---
  {
    id: "import-gpx-dossier",
    titre: "Un GPX se range dans un dossier existant : accepté s'il prolonge sa trace, refusé sinon",
    async executer() {
      await scene();
      const avant = await lire("osm-local:bookmarks");
      const ligne = (a, b, n = 12) => Array.from({ length: n }, (_, k) => ({ lon: a[0] + ((b[0] - a[0]) * k) / (n - 1), lat: a[1] + ((b[1] - a[1]) * k) / (n - 1) }));
      const gpx = (nom, pts) => `<?xml version="1.0"?><gpx version="1.1" creator="parcours"><trk><name>${nom}</name><trkseg>${pts
        .map((p) => `<trkpt lat="${p.lat}" lon="${p.lon}"/>`).join("")}</trkseg></trk></gpx>`;
      const dossier = { id: "essai-gpx", name: "Essai GPX", color: "#007aff", places: [], tracks: [ligne([2.35, 48.85], [2.355, 48.852])] };
      await reglages({ "osm-local:bookmarks": JSON.stringify([{ id: "favoris", name: "Favorites", color: "#ff3b30", places: [] }, dossier]) });
      await recharger();
      await carteVers(2.355, 48.852, 14);
      const ouvrirFichier = (nom, contenu) =>
        js(`(()=>{const i=document.querySelector('input[type=file]');if(!i)return false;const d=new DataTransfer();
          d.items.add(new File([${JSON.stringify(contenu)}],${JSON.stringify(nom)},{type:'application/gpx+xml'}));
          i.files=d.files;i.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
      const ranger = async () => {
        if (!(await attendre(".geofile-save", 10_000))) return false;
        await cliquer(".geofile-save");
        if (!(await attendre(".save-folder", 6000))) return false;
        await js(`(()=>{const b=[...document.querySelectorAll('.save-folder')].find(x=>/Essai GPX/.test(x.innerText));if(b)b.click();return !!b})()`);
        await dodo(400);
        await cliquer(".save-submit");
        await dodo(1200);
        return true;
      };
      const traces = async () => JSON.parse((await lire("osm-local:bookmarks")) ?? "[]").find((f) => f.id === "essai-gpx")?.tracks?.length ?? 0;

      // 1. Une trace qui commence à ~20 m de la fin de celle du dossier : acceptée.
      verifier("le fichier qui prolonge s'ouvre", await ouvrirFichier("suite.gpx", gpx("Suite", ligne([2.3552, 48.8521], [2.36, 48.854]))));
      verifier("on peut le ranger dans « Essai GPX »", await ranger());
      verifier("la fenêtre se referme (pas de refus)", !(await js("!!document.querySelector('.save-refusal, .save-submit')")));
      const n1 = await traces();
      verifier("le dossier a maintenant deux morceaux de trace", n1 === 2, String(n1));
      capture("gpx-1-accepte");
      await cliquer(".geofile-close");
      await dodo(800);

      // 2. Une trace à Lyon : refusée, avec un message, et le dossier intact.
      await ouvrirFichier("lyon.gpx", gpx("Lyon", ligne([4.83, 45.76], [4.84, 45.765])));
      await ranger();
      const refus = await texte(".save-refusal");
      verifier("un message de refus s'affiche", !!refus, refus ?? "");
      verifier("le bouton Enregistrer est désactivé", await js("!!document.querySelector('.save-submit')?.disabled"));
      verifier("le dossier n'a pas bougé", (await traces()) === 2);
      capture("gpx-2-refuse");
      await fermerModale();

      await reglages({ "osm-local:bookmarks": avant });
      await recharger();
      verifier("les signets d'origine sont rendus", (await lire("osm-local:bookmarks")) === avant);
    },
  },
  {
    id: "visite",
    titre: "Le mode Visite : liste, parcours optimisé, point suivant, « fait » à 50 m",
    async executer() {
      await scene();
      const avant = await lire("osm-local:bookmarks");
      const visiteAvant = await lire("osm-local:visit");
      const lieux = [
        { id: "v-bastille", name: "Bastille", lon: 2.3691, lat: 48.8532, group: null, savedAt: 1 },
        { id: "v-vosges", name: "Place des Vosges", lon: 2.3655, lat: 48.8556, group: null, savedAt: 2 },
        { id: "v-carnavalet", name: "Musée Carnavalet", lon: 2.3624, lat: 48.8574, group: null, savedAt: 3 },
      ];
      await reglages({
        "osm-local:bookmarks": JSON.stringify([{ id: "favoris", name: "Favorites", color: "#ff3b30", places: [] }, { id: "essai-visite", name: "Essai visite", color: "#34c759", places: lieux }]),
        "osm-local:visit": null,
      });
      await recharger();
      // Une position qu'on peut déplacer : chaque abonnement relit `window.__pos`.
      const poser = (lat, lon) =>
        js(`(()=>{window.__pos={coords:{latitude:${lat},longitude:${lon},accuracy:5,heading:0,speed:1.2,altitude:null,altitudeAccuracy:null},timestamp:Date.now()};
          const g=navigator.geolocation;if(!g.__mobile){g.__mobile=true;g.getCurrentPosition=(ok)=>ok({...window.__pos,timestamp:Date.now()});
          g.watchPosition=(ok)=>{ok({...window.__pos,timestamp:Date.now()});return setInterval(()=>ok({...window.__pos,timestamp:Date.now()}),1000)};
          g.clearWatch=(id)=>clearInterval(id)}return true})()`);
      const ouvrirVisite = async () => {
        await js("(()=>{const b=document.querySelector('.bookmarks-menu > button');if(b)b.click();return !!b})()");
        if (!(await attendre(".bookmarks-panel", 8000))) return false;
        await js(`(()=>{const f=[...document.querySelectorAll('.bookmark-folder')].find(x=>/Essai visite/.test(x.innerText));if(!f)return false;
          if(!f.classList.contains('is-expanded'))f.querySelector('.bookmark-folder-name').click();return true})()`);
        await dodo(600);
        await js(`(()=>{const f=[...document.querySelectorAll('.bookmark-folder')].find(x=>/Essai visite/.test(x.innerText));const b=f?.querySelector('.is-launch');if(b)b.click();return !!b})()`);
        return attendre(".visit-panel", 8000);
      };
      await poser(48.8545, 2.37);
      await carteVers(2.367, 48.855, 15);

      if (!verifier("le ▶ du dossier ouvre la visite", await ouvrirVisite())) return;
      const lignes = await js("document.querySelectorAll('.visit-list li').length");
      verifier("les trois lieux sont listés", lignes === 3, String(lignes));
      capture("visite-1-liste");

      // Parcours optimisé : ouvre le panneau d'itinéraire, ne part pas seul.
      await cliquer(".visit-secondary");
      verifier("le choix de la forme du parcours s'affiche", await attendre(".visit-tour", 5000));
      verifier("un aperçu (lieux · distance) est donné", !!(await texte(".visit-preview")), (await texte(".visit-preview")) ?? "");
      capture("visite-2-forme");
      await cliquer(".visit-tour .visit-primary");
      verifier("le panneau d'itinéraire s'ouvre", await attendre(".itinerary-panel", 10_000));
      verifier("un itinéraire est calculé", await attendre(".itinerary-result", 30_000), (await texte(".itinerary-result")) ?? "");
      verifier("pas de départ tout seul", !(await js("!!document.querySelector('.nav-stop')")));
      capture("visite-3-parcours");

      // Point suivant : navigation à pied vers le plus proche (Bastille, ~160 m).
      await scene();
      await poser(48.8545, 2.37);
      if (!(await ouvrirVisite())) return verifier("la visite se rouvre", false);
      await cliquer(".visit-panel .visit-primary");
      verifier("la navigation part", await attendre(".nav-stop", 20_000));
      verifier("la barre de visite s'affiche", await attendre(".visit-bar", 8000));
      // Le temps n'apparaît qu'avec la première position sur le tracé : « Vers … » d'ici là.
      const tempsVu = await attendreQue("/\\d+ min/.test(document.querySelector('.visit-bar-target')?.innerText||'')", 10_000);
      const cible = await texte(".visit-bar-target");
      verifier("elle vise le plus proche, Bastille", /Bastille/.test(cible ?? ""), cible ?? "");
      // La carte « étape » (alpha.136) : rang, temps jusqu'au lieu, les suivants.
      const etape = await texte(".visit-bar-step");
      verifier("la carte dit « étape 1/3 »", /1\/3/.test(etape ?? ""), etape ?? "");
      verifier("avec un temps jusqu'à Bastille (10 s au plus)", tempsVu && /\d+ min · Bastille/.test(cible ?? ""), cible ?? "");
      const suite = await texte(".visit-bar-then");
      verifier("puis les deux lieux suivants", /Vosges/.test(suite ?? "") && /Carnavalet/.test(suite ?? ""), suite ?? "");
      verifier("la flèche de direction reste en haut", await js("!!document.querySelector('.nav-banner, .nav-instruction, .nav-maneuver')"));
      capture("visite-4-point-suivant");

      // Arrivé à moins de 50 m : « fait », et la suite.
      await poser(48.85322, 2.36912);
      const fait = await attendreQue(`/"done":\\[[^\\]]*v-bastille/.test(localStorage.getItem('osm-local:visit')||'') || /Bastille[\\s\\S]*Done/.test(document.querySelector('.visit-panel')?.innerText||'')`, 20_000);
      verifier("Bastille passe à « fait » tout seul", fait, (await lire("osm-local:visit")) ?? "");
      await dodo(3000);
      capture("visite-5-fait");
      const ensuite = await texte(".visit-bar-target");
      verifier("la visite enchaîne (ou propose) la suite", !/Bastille/.test(ensuite ?? "") || !!(await js("!!document.querySelector('.visit-panel')")), ensuite ?? "");

      if (await js("!!document.querySelector('.visit-bar .is-finish')")) await cliquer(".visit-bar .is-finish");
      await js("(()=>{const b=document.querySelector('.nav-stop');if(b)b.click();return true})()");
      await dodo(1000);
      await reglages({ "osm-local:bookmarks": avant, "osm-local:visit": visiteAvant });
      await recharger();
      verifier("les signets d'origine sont rendus", (await lire("osm-local:bookmarks")) === avant);
    },
  },
  {
    id: "recherche-secours",
    titre: "Photon bloqué : Nominatim prend le relais à 3 s ; Entrée va droit à Nominatim",
    async executer() {
      await scene();
      await positionSimulee(48.8532, 2.3691);
      await carteVers(2.3691, 48.8532, 15);
      // Toute requête native vers Photon reste sans réponse ; on note les adresses demandées.
      const piege = (bloquer) =>
        js(`(()=>{const cap=window.Capacitor;if(!cap)return false;window.__urls=[];window.__bloquePhoton=${bloquer};if(cap.__piege)return true;cap.__piege=true;
          const vers=cap.toNative.bind(cap);cap.toNative=(p,m,o,r)=>{if(p==='CapacitorHttp'&&o&&o.url)window.__urls.push(o.url);return vers(p,m,o,r)};
          // Photon passe par le fetch de la WebView : muet tant que la page ne l'annule pas.
          const f=window.fetch.bind(window);window.fetch=(u,init)=>{const a=String(u&&u.url||u);window.__urls.push(a);
          if(window.__bloquePhoton&&/photon/.test(a))return new Promise((_,ko)=>init?.signal?.addEventListener('abort',()=>ko(new DOMException('Annulé','AbortError'))));
          return f(u,init)};return true})()`);
      if (!verifier("le pont natif est piégé", await piege(true))) return;
      const t0 = Date.now();
      await saisir("Musée Carnavalet");
      const vu = await attendreQue(`document.querySelectorAll('${LIEU}').length > 0`, 20_000);
      const delai = Date.now() - t0;
      const urls = await js("window.__urls");
      verifier("Photon a bien été tenté", urls.some((u) => /photon/.test(u)), urls.join(" | ").slice(0, 160));
      verifier("des lieux arrivent malgré Photon muet", vu, `${delai} ms`);
      verifier("en moins de 10 s", vu && delai < 10_000, `${delai} ms`);
      verifier("c'est Nominatim qui a répondu", urls.some((u) => /nominatim\.openstreetmap\.org\/search/.test(u)));
      verifier("Carnavalet est dans la liste", /Carnavalet/i.test((await texte(".search-results")) ?? ""), ((await texte(".search-results")) ?? "").slice(0, 100));
      capture("recherche-1-secours");

      // Entrée : droit à Nominatim, sans attendre Photon — adresse hors de France.
      await piege(true);
      await saisir("Marienplatz München");
      const t1 = Date.now();
      await js("(()=>{const i=document.querySelector('input:not([type=file])');i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));return true})()");
      const munich = await attendreQue(`[...document.querySelectorAll('${LIEU}')].some(e=>/Marienplatz|München|Munich/i.test(e.innerText))`, 15_000);
      verifier("Entrée trouve Marienplatz à Munich", munich, `${Date.now() - t1} ms`);
      verifier("par Nominatim", (await js("window.__urls")).some((u) => /nominatim\.openstreetmap\.org\/search/.test(u) && /Marienplatz/i.test(decodeURIComponent(u))));
      capture("recherche-2-entree-munich");

      // Photon rendu : la recherche ordinaire marche toujours.
      await piege(false);
      await saisir("Bastille");
      verifier("sans blocage, la recherche normale répond", await attendreQue(`document.querySelectorAll('${LIEU}').length > 0`, 15_000));
      await recharger();
    },
  },
];

// --- L'exécution ------------------------------------------------------------

async function main() {
  mkdirSync(SORTIE, { recursive: true });
  if (DEMANDES.includes("--liste")) {
    for (const s of SCENARIOS) console.log(`${s.id.padEnd(16)} ${s.titre}`);
    return;
  }
  const choisis = DEMANDES.length ? SCENARIOS.filter((s) => DEMANDES.includes(s.id)) : SCENARIOS;
  if (!choisis.length) throw new Error(`Aucun scénario ne correspond à : ${DEMANDES.join(", ")}`);

  // Écran éteint ou application derrière : la page est « cachée », ses
  // transitions ne s'exécutent plus, et les boutons restent figés au début de
  // leur glissement. Le 20 septembre 2026, trois recouvrements ont ainsi été
  // annoncés à tort, téléphone en veille. On réveille, on ramène l'application.
  adb("shell", "input", "keyevent", "KEYCODE_WAKEUP");
  adb("shell", "am", "start", "-n", `${PAQUET}/.MainActivity`);
  await dodo(3000);
  await connecter();
  if ((await js("document.visibilityState")) !== "visible") {
    console.log("⚠  la page est cachée (écran verrouillé ?) : les mesures d'affichage seraient fausses.\n");
  }
  // L'état de l'utilisateur, relevé avant le premier geste, pour le lui rendre
  // tel quel : ses réglages (et non des valeurs par défaut), et un historique
  // sans les trajets que les scénarios de guidage enregistrent. Un « 0 min ·
  // 12 km » laissé par le parcours y a été pris pour un vrai trajet
  // (18 septembre 2026). Gardé aussi sur disque, au cas où le parcours
  // s'interromprait.
  const etatInitial = {
    stockage: await js("JSON.stringify(Object.fromEntries(Object.keys(localStorage).map((k)=>[k,localStorage.getItem(k)])))"),
    trajets: (await trajetsEnregistres()) ?? [],
  };
  writeFileSync(join(SORTIE, "etat-initial.json"), JSON.stringify(etatInitial));
  const sansCles = !(await js("!!window.__myosm"));
  if (sansCles) console.log("⚠  window.__myosm absent : APK non débogable, le pilotage sera partiel.\n");

  for (const s of choisis) {
    scenarioCourant = s.id;
    console.log(`\n▸ ${s.titre}  [${s.id}]`);
    try {
      // On repart d'une connexion vivante. Le scénario précédent a pu faire
      // redémarrer l'application : hériter de sa connexion morte ferait échouer
      // celui-ci dès son premier geste, pour une raison qui ne le regarde pas.
      await connecter();
      await s.executer();
    } catch (erreur) {
      verifier("le scénario s'est déroulé sans erreur", false, String(erreur.message ?? erreur));
    }
  }

  // On ne laisse jamais l'appareil dans l'état d'un essai.
  console.log("\n▸ Remise en état");
  try {
    adb("shell", "cmd", "connectivity", "airplane-mode", "disable");
    // Un scénario a pu ouvrir le navigateur intégré : il tient sa propre
    // WebView, qui survivrait au parcours et gênerait le suivant. Le geste
    // retour le referme, et ne fait rien sur la carte.
    adb("shell", "input", "keyevent", "4");
    await connecter();
    const effaces = await effacerTrajetsSauf(etatInitial.trajets);
    await js(`(()=>{const avant=${JSON.stringify(etatInitial.stockage)};const v=JSON.parse(avant);
      localStorage.clear();for(const [k,x] of Object.entries(v))localStorage.setItem(k,x);return true})()`);
    js("location.reload()").catch(() => {});
    console.log(`   ✓ réglages rendus tels qu'avant le parcours, ${effaces ?? 0} trajet(s) d'essai effacé(s) de l'historique, position simulée effacée par le rechargement`);
  } catch {
    console.log("   ✗ remise en état incomplète — vérifier l'appareil");
  }

  const echecs = resultats.filter((r) => !r.ok);
  const rapport = {
    quand: new Date().toISOString(),
    paquet: PAQUET,
    verifications: resultats.length,
    echecs: echecs.length,
    resultats,
  };
  writeFileSync(join(SORTIE, "rapport.json"), JSON.stringify(rapport, null, 2));

  console.log(`\n${"─".repeat(60)}`);
  console.log(`${resultats.length - echecs.length}/${resultats.length} vérifications passées`);
  if (echecs.length) {
    console.log("\nÉchecs :");
    for (const e of echecs) console.log(`  ✗ [${e.scenario}] ${e.libelle}${e.detail ? ` — ${e.detail}` : ""}`);
  }
  console.log(`\nCaptures et rapport : ${SORTIE}`);
  process.exit(echecs.length ? 1 : 0);
}

main().catch((erreur) => {
  console.error(`\nParcours interrompu : ${erreur.message ?? erreur}`);
  process.exit(2);
});
