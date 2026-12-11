// Le capteur du suivi Hinneni — Cloudflare Pages, mode "_worker.js" (à plat).
// Un seul fichier gère /api/* ; tout le reste sert les fichiers statiques (index.html).
// Protections :
//   - CAPTEUR_CODE  : code administrateur (pasteur) de DÉPART. Voit tout.
//                     Il peut être remplacé depuis l'application (Réglages → Ton code
//                     d'admin) : le nouveau code est rangé dans le KV sous « admin_code »
//                     et prend alors toute l'autorité — CAPTEUR_CODE cesse d'ouvrir.
//                     Pour rouvrir la porte si le code est perdu, supprimer cette clé :
//                       npx wrangler kv key delete admin_code --binding CAPTEUR_KV --remote
//   - INGEST_TOKEN  : jeton pour DÉPOSER une inscription depuis la page publique.
//   - TG_TOKEN      : (facultatif) jeton du bot Telegram. S'il est absent, aucune alerte n'est envoyée
//                     et tout le reste fonctionne comme avant. Créé gratuitement via @BotFather.
//   - TG_SECRET     : (facultatif) secret du webhook Telegram (setWebhook ...&secret_token=...).
// Stockage KV (binding CAPTEUR_KV). Un enregistrement = une clé :
//   churches / pays / entry:<id> / inscr:<id> / tgchat:<église> / tgpays:<pays> / tgpasteur / admin_code / rl:<ip> / rltg:<chat>
// Trois niveaux de code :
//   - le code d'admin général (pasteur) : voit tous les pays et toutes les églises ;
//   - le code d'un PAYS (coordinateur) : voit et gère seulement les églises de son pays ;
//   - le code d'une ÉGLISE (animatrice) : voit seulement son église.
// Les codes des églises (animatrices) :
//   - créés par le serveur, au hasard : deux mots + quatre chiffres (ex. piano-lotus-4827) ;
//   - jamais gardés en clair : seule une empreinte (SHA-256 + sel) est rangée dans « churches » ;
//     le code n'est montré qu'une fois, à l'admin, au moment où il est créé ;
//   - majuscules, espaces, tirets et accents ne comptent pas à la saisie ;
//   - un nouveau code remplace l'ancien tout de suite (et coupe le lien Telegram de l'église) ;
//   - 8 essais ratés depuis la même adresse = 15 minutes d'attente.
// Le code d'admin oublié : un « code de secours » (créé dans Réglages, montré une seule fois,
// gardé en empreinte sous « admin_secours ») permet de choisir un nouveau code d'admin depuis
// la porte d'entrée, sans passer par Cloudflare. Il ne sert qu'une fois : un nouveau le remplace.

const INSCR_FIELDS = ["prenom", "nom", "eglise", "telephone", "email", "remarques"];

// Cible de santé d'un groupe : 6 sœurs inscrites (l'animatrice en plus, elle ne s'inscrit pas).
// Doit rester égale à CIBLE dans index.html, pour que le message « au complet » tombe quand le voyant passe au vert.
const CIBLE = 6;

// Documents servis dans l'onglet « Ressources », gardés par le code.
// Fichiers déposés dans public/docs/. Accès direct à /docs/* bloqué : tout passe par /api/doc.
const DOCS_RESP = [
  "25_Manuel_de_l_animatrice.pdf",
  "13_Guide_du_suivi_local.pdf", "14_Les_quatre_cercles.pdf", "24_Le_suivi_a_deux.pdf",
  "15_Fiche_de_remontee.pdf", "18_Tu_arrives_en_cours_de_route.pdf", "17_Activites_pratiques.pdf",
  "16_Auto_evaluation_Ou_j_en_suis.pdf", "23_Amener_une_amie.pdf", "21_La_carte_de_la_responsable.pdf",
];
const DOCS_ADMIN = [
  "00_Sommaire_Hinneni3.pdf", "19_Former_les_responsables.pdf", "20_Le_cercle_des_responsables.pdf",
  "22_Les_traces_du_fruit.pdf", "Hinneni_3_KIT_COMPLET.pdf",
];
const PASTOR = {
  fr: { "00": "00_Sommaire_Hinneni3", "19": "19_Former_les_responsables", "20": "20_Le_cercle_des_responsables",
        "22": "22_Les_traces_du_fruit", "KIT": "Hinneni_3_KIT_COMPLET" },
  en: { "00": "00_Contents_Hinneni3", "19": "19_Training_the_leaders", "20": "20_The_leaders_circle",
        "22": "22_The_traces_of_fruit", "KIT": "Hinneni_3_Complete_kit" },
};
function docAllowed(f, isAdmin) {
  if (DOCS_RESP.includes(f)) return true;
  if (isAdmin && DOCS_ADMIN.includes(f)) return true;
  return false;
}
const FIELDS = [
  "eglise", "mois", "cercle", "presentes", "envoyees", "nouvelles",
  "binome", "aTenu", "coince", "aPorter", "ecoutee", "boucler", "besoin", "pourquoi",
];

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type,x-capteur-code,x-ingest-token",
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS },
  });
}
function clean(v) { return String(v == null ? "" : v).slice(0, 2000); }
function getCookie(request, name) {
  const c = request.headers.get("cookie") || "";
  const m = c.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]*)"));
  return m ? decodeURIComponent(m[1]) : "";
}
function newId() { return Date.now() + "-" + Math.random().toString(36).slice(2, 7); }

// Le code d'admin courant : celui enregistré depuis l'application s'il existe,
// sinon le secret CAPTEUR_CODE. Dès qu'un code a été enregistré, l'ancien secret
// n'ouvre plus rien — sans quoi « changer le code » ne révoquerait rien.
async function adminCodeOf(kv, env) {
  let v = null;
  try { v = await kv.get("admin_code"); } catch (e) { v = null; }
  return (v && String(v)) || env.CAPTEUR_CODE || "";
}

// Comparaison à durée constante : le temps de réponse ne doit pas trahir
// combien de caractères sont justes.
function sameCode(a, b) {
  a = String(a == null ? "" : a); b = String(b == null ? "" : b);
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Longueur minimale d'un nouveau code d'admin.
const CODE_MIN = 10;

// ---------- Les codes des églises ----------
// 128 mots qui s'écrivent pareil en français et en anglais (piano, lotus, tango…),
// faciles à dire au téléphone dans les deux langues. 2 mots + 4 chiffres :
// 128 × 128 × 10 000 = 163 millions de codes possibles.
const MOTS = ("piano radio robot taxi train canal cactus coco kiwi lion panda koala jaguar puma condor pigeon "
  + "toucan pelican gazelle hamster gecko orange melon olive raisin prune fruit caramel cacao cafe sauce pizza "
  + "sandwich omelette crepe brioche croissant baguette biscuit cookie muffin quiche fondue nougat praline sorbet paprika curry "
  + "flute solo duo trio tango samba salsa rumba opera concert photo video album film cinema ballet "
  + "guide bravo violet turquoise jade bronze metal zinc nickel cobalt chrome ocean canyon cascade oasis safari "
  + "jungle glacier iceberg nature cosmos satellite radar signal globe atlas zone route station village chalet garage "
  + "patio tennis golf rugby judo karate sport ski surf kayak canoe rodeo yoga domino puzzle lotus "
  + "iris rose camelia magnolia dahlia sable menu tunnel totem igloo tipi kimono poncho bikini parasol parachute").split(" ");
function hasard(n) { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] % n; }
function nouveauCode() {
  const m1 = MOTS[hasard(MOTS.length)]; let m2 = MOTS[hasard(MOTS.length)];
  while (m2 === m1) m2 = MOTS[hasard(MOTS.length)];
  return m1 + "-" + m2 + "-" + String(hasard(10000)).padStart(4, "0");
}
// « Lilas Pomme 4827 », « lilas-pomme-4827 », « LILASPOMME4827 » : le même code.
function norm(s) {
  return String(s == null ? "" : s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}
function hex(buf) { return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join(""); }
function sel() { const a = new Uint8Array(16); crypto.getRandomValues(a); return hex(a); }
async function empreinte(salt, code) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + ":" + norm(code))));
}
function newChurchId() { return "e" + sel().slice(0, 10); }
// Le code de secours : trois mots + six chiffres (2 milliards de possibilités).
function nouveauSecours() {
  const m = []; while (m.length < 3) { const w = MOTS[hasard(MOTS.length)]; if (!m.includes(w)) m.push(w); }
  return m.join("-") + "-" + String(hasard(1000000)).padStart(6, "0");
}
async function creeSecours(kv) {
  const code = nouveauSecours(), salt = sel();
  await kv.put("admin_secours", JSON.stringify({ salt, hash: await empreinte(salt, code), depuis: new Date().toISOString().slice(0, 10) }));
  return code;
}
async function lisSecours(kv) { try { return await kv.get("admin_secours", "json"); } catch (e) { return null; } }

// Lit la liste des églises. Si d'anciens codes sont encore en clair, ils sont
// remplacés une fois pour toutes par leur empreinte (ils continuent de marcher,
// mais l'admin les voit marqués « ancien code, à renouveler »).
async function chargeEglises(kv) {
  const arr = (await kv.get("churches", "json")) || [];
  let change = false;
  for (const c of arr) {
    if (!c || typeof c !== "object") continue;
    if (!c.id) { c.id = newChurchId(); change = true; }
    if (!c.pays) { c.pays = "re"; change = true; }
    if (c.code != null) {
      if (String(c.code).trim()) { c.salt = sel(); c.hash = await empreinte(c.salt, c.code); c.ancien = true; c.depuis = ""; }
      delete c.code; change = true;
    }
  }
  const propre = arr.filter((c) => c && typeof c === "object" && c.name);
  if (change || propre.length !== arr.length) await kv.put("churches", JSON.stringify(propre));
  return propre;
}
async function trouveEglise(churches, given) {
  const g = norm(given);
  if (g.length < 6) return null;
  for (const c of churches) {
    if (c && c.hash && c.salt && sameCode(await empreinte(c.salt, g), c.hash)) return c;
  }
  return null;
}
// Ce que l'admin voit d'une église : jamais le code ni son empreinte.
function vueEglise(c) { return { id: c.id, name: c.name, tel: c.tel || "", resp: c.resp || "", pays: c.pays || "re", aCode: !!c.hash, ancien: !!c.ancien, depuis: c.depuis || "" }; }

// ---------- Les pays ----------
// Chaque pays a un nom, un indicatif téléphonique (262 pour La Réunion, 230 pour Maurice…),
// et peut recevoir un code de coordinateur. La Réunion existe toujours, sous l'identifiant « re ».
const PAYS_DEFAUT = [{ id: "re", iso: "RE", name: "La Réunion", en: "Réunion", indicatif: "262" }];
async function chargePays(kv) {
  let arr = null;
  try { arr = await kv.get("pays", "json"); } catch (e) { arr = null; }
  if (!Array.isArray(arr) || !arr.length) arr = PAYS_DEFAUT.map((x) => Object.assign({}, x));
  arr = arr.filter((x) => x && x.id && x.name);
  // Ancienne fiche de La Réunion (avant la liste mondiale) : on complète le nom anglais.
  for (const x of arr) if (x.id === "re" && !x.en) { x.en = "Réunion"; if (!x.iso) x.iso = "RE"; }
  return arr;
}
function vuePays(x) { return { id: x.id, iso: x.iso || "", name: x.name, en: x.en || x.name, indicatif: x.indicatif || "", resp: x.resp || "", tel: x.tel || "", aCode: !!x.hash, depuis: x.depuis || "" }; }
async function trouvePays(pays, given) {
  const g = norm(given);
  if (g.length < 6) return null;
  for (const x of pays) if (x && x.hash && x.salt && sameCode(await empreinte(x.salt, g), x.hash)) return x;
  return null;
}
function newPaysId() { return "p" + sel().slice(0, 8); }
function cleanIndicatif(v) { return digits(v).slice(0, 4); }
// « Autre (Maurice) » : une femme dont l'église n'est pas dans la liste, dans un pays donné.
function autreDe(eglise) { const m = String(eglise || "").match(/^Autre \((.+)\)$/); return m ? m[1] : ""; }
// Le numéro WhatsApp de l'animatrice : sert seulement à lui envoyer son code en privé.
function cleanTel(v) { return clean(v).replace(/[^0-9+ ]/g, "").replace(/\s+/g, " ").trim().slice(0, 20); }

// ---------- Les essais ratés ----------
const ESSAIS_MAX = 8, ATTENTE = 900; // 8 essais ratés, puis 15 minutes
async function bloque(kv, cle) { const n = +(await kv.get(cle)) || 0; return n >= ESSAIS_MAX; }
async function rate(kv, cle) {
  const n = (+(await kv.get(cle)) || 0) + 1;
  try { await kv.put(cle, String(n), { expirationTtl: ATTENTE }); } catch (e) {}
}
function pause(ms) { return new Promise((r) => setTimeout(r, ms)); }

// --- Téléphone : clé de dédoublonnage (9 derniers chiffres, ignore espaces/points/+262) ---
function digits(s) { return String(s == null ? "" : s).replace(/\D+/g, ""); }
function phoneKey(s) { return digits(s).slice(-9); }

// --- Envoi Telegram (gratuit). N'échoue jamais l'inscription : tout est try/catch + timeout. ---
async function tgSend(env, chatId, text) {
  if (!env.TG_TOKEN || !chatId) return false;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    const r = await fetch("https://api.telegram.org/bot" + env.TG_TOKEN + "/sendMessage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: text, disable_web_page_preview: true }),
      signal: ctrl.signal,
    });
    clearTimeout(t);
    return r.ok;
  } catch (e) { return false; }
}

async function listByPrefix(kv, prefix) {
  const out = [];
  let cursor;
  do {
    const res = await kv.list({ prefix, cursor });
    for (const k of res.keys) {
      const v = await kv.get(k.name, "json");
      if (v) out.push(v);
    }
    if (res.list_complete) break;
    cursor = res.cursor;
  } while (cursor);
  out.sort((a, b) => (+a.ts || 0) - (+b.ts || 0));
  return out;
}

async function handleApi(request, env) {
  const kv = env.CAPTEUR_KV;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method;

  if (method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!kv) return json({ error: "kv_not_bound" }, 500);

  // PORTE PUBLIQUE : la liste des églises, rangée par pays, pour le formulaire d'inscription
  // de la page publique. Rien d'autre : ni code, ni numéro, ni nom de responsable.
  if (method === "GET" && path.endsWith("/eglises")) {
    const pays = await chargePays(kv);
    const ch = await chargeEglises(kv);
    const out = pays.map((x) => ({ name: x.name, en: x.en || x.name, eglises: ch.filter((c) => (c.pays || "re") === x.id).map((c) => c.name) })).filter((x) => x.eglises.length);
    const r = json({ pays: out });
    r.headers.set("cache-control", "public, max-age=120");
    return r;
  }

  // PORTE PUBLIQUE : dépôt d'une inscription (jeton d'ingestion)
  if (method === "POST" && path.endsWith("/inscription")) {
    if (!env.INGEST_TOKEN) return json({ error: "ingest_not_configured" }, 500);
    if ((request.headers.get("x-ingest-token") || "") !== env.INGEST_TOKEN) return json({ error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return json({ error: "bad_json" }, 400); }
    if (!body || !clean(body.eglise).trim()) return json({ error: "missing_eglise" }, 400);
    const rec = {};
    for (const f of INSCR_FIELDS) rec[f] = clean(body[f]);
    rec.id = newId(); rec.ts = String(Date.now());

    // Dédoublonnage : même église + même téléphone (ou, faute de tel, même prénom+nom).
    // Un double clic ou un rafraîchissement ne crée plus une seconde inscription ni une seconde alerte.
    const existing = (await listByPrefix(kv, "inscr:")).filter((x) => x.eglise === rec.eglise);
    const pk = phoneKey(rec.telephone);
    const nameKey = (clean(rec.prenom) + "|" + clean(rec.nom)).toLowerCase().trim();
    const isDup = existing.some((x) => {
      if (pk && pk.length >= 6) return phoneKey(x.telephone) === pk;
      return nameKey !== "|" && (clean(x.prenom) + "|" + clean(x.nom)).toLowerCase().trim() === nameKey;
    });
    if (isDup) return json({ ok: true, duplicate: true });

    await kv.put("inscr:" + rec.id, JSON.stringify(rec));

    // Notification Telegram privée à la responsable de l'église. Si l'église n'est pas liée
    // (ou « Autre »), repli sur le pasteur pour qu'il relaie. L'envoi ne bloque jamais la réponse.
    // Ordre : la responsable de l'église ; sinon le coordinateur de son pays ; sinon le pasteur.
    let chatId = await kv.get("tgchat:" + rec.eglise);
    let head = "🕊️ Nouvelle inscription au suivi · New sign-up";
    if (!chatId) {
      const listeP = await chargePays(kv);
      const egl = (await chargeEglises(kv)).find((c) => c.name === rec.eglise);
      const nomAutre = autreDe(rec.eglise);
      const p = egl ? listeP.find((x) => x.id === (egl.pays || "re")) : (nomAutre ? listeP.find((x) => x.name === nomAutre) : null);
      if (p) chatId = await kv.get("tgpays:" + p.id);
      if (!chatId) chatId = await kv.get("tgpasteur");
      head = "⚠️ Inscription à relayer — église « " + (rec.eglise || "?") + " » non liée · Sign-up to pass on: church not linked";
    }
    if (chatId) {
      const lines = [head, "", "Église / Church : " + (rec.eglise || "—"), (clean(rec.prenom) + " " + clean(rec.nom)).trim()];
      if (clean(rec.telephone)) lines.push("📞 " + rec.telephone);
      if (clean(rec.email)) lines.push("✉️ " + rec.email);
      if (clean(rec.remarques)) lines.push("« " + rec.remarques + " »");
      lines.push("", "Recontacte-la : donne-lui la date, mets-la en binôme. Elle ne repart pas seule.", "Get back to her: give her the date, pair her with a partner. She does not leave alone.");
      await tgSend(env, chatId, lines.join("\n"));
    }

    // Message « au complet » : une seule fois, quand l'église atteint tout juste la cible (6 sœurs inscrites).
    // On compte l'inscription qu'on vient d'ajouter ; on ne renvoie rien au-delà de la cible.
    const total = existing.length + 1;
    if (total === CIBLE && chatId) {
      await tgSend(env, chatId, [
        "🎉 Ton groupe est au complet · Your group is complete",
        "",
        "Église / Church : " + (rec.eglise || "—"),
        "La cible est atteinte : " + CIBLE + " sœurs inscrites (l'animatrice en plus).",
        "The target is reached: " + CIBLE + " sisters signed up (plus the leader).",
        "",
        "Tu peux lancer quand tu le sens : fixe la date, le lieu, l'heure. C'est une invitation, pas une obligation.",
        "You can start whenever you feel ready: set the date, the place, the time. It is an invitation, not an obligation.",
      ].join("\n"));
    }
    return json({ ok: true });
  }

  // PORTE TELEGRAM : webhook appelé par Telegram. Une responsable envoie le CODE de son église
  // au bot → on mémorise son chat_id pour lui pousser les inscriptions. Le pasteur lie via le code admin.
  if (method === "POST" && path.endsWith("/tg")) {
    if (!env.TG_TOKEN) return json({ ok: true });
    if (env.TG_SECRET && (request.headers.get("x-telegram-bot-api-secret-token") || "") !== env.TG_SECRET) return json({ ok: true });
    let upd;
    try { upd = await request.json(); } catch { return json({ ok: true }); }
    const msg = upd && (upd.message || upd.edited_message);
    const chatId = msg && msg.chat && msg.chat.id;
    const text = clean(msg && msg.text).trim();
    if (chatId && text) {
      const rk = "rltg:" + chatId;
      if (text !== "/start" && await bloque(kv, rk)) {
        await tgSend(env, chatId, "Trop d'essais. Attends 15 minutes avant de renvoyer un code.\n\nToo many attempts. Wait 15 minutes before sending a code again.");
        return json({ ok: true });
      }
      if (text === "/start") {
        await tgSend(env, chatId, "Bienvenue 🌿\nEnvoie-moi le code de ton église pour recevoir ici chaque inscription de tes sœurs.\n(Le coordinateur d’un pays envoie son code de coordinateur ; le pasteur, son code administrateur.)\n\nWelcome 🌿\nSend me your church’s code to receive every sign-up from your sisters here.\n(A country coordinator sends their coordinator code; the pastor sends the admin code.)");
      } else if (sameCode(text, await adminCodeOf(kv, env))) {
        await kv.put("tgpasteur", String(chatId));
        await tgSend(env, chatId, "✅ Lié comme pasteur. Tu recevras en secours les inscriptions des églises non liées.\n\n✅ Linked as pastor. As a backup, you will receive sign-ups from churches that are not linked.");
      } else {
        const churches = await chargeEglises(kv);
        const found = await trouveEglise(churches, text);
        const fp = found ? null : await trouvePays(await chargePays(kv), text);
        if (found) {
          await kv.put("tgchat:" + found.name, String(chatId));
          const bonj = found.resp ? found.resp + ", c" : "C";
          const hi = found.resp ? found.resp + ", y" : "Y";
          await tgSend(env, chatId, "✅ " + bonj + "'est lié : « " + found.name + " ».\nTu recevras ici chaque nouvelle inscription pour ton église.\n\n✅ " + hi + "ou are linked: “" + found.name + "”.\nYou will receive every new sign-up for your church here.");
        } else if (fp) {
          await kv.put("tgpays:" + fp.id, String(chatId));
          await tgSend(env, chatId, "✅ Lié comme coordinateur : « " + fp.name + " ».\nTu recevras ici les inscriptions des églises de ton pays qui ne sont pas encore liées.\n\n✅ Linked as coordinator: “" + fp.name + "”.\nYou will receive here the sign-ups from churches in your country that are not linked yet.");
        } else {
          await rate(kv, rk);
          await tgSend(env, chatId, "Code non reconnu. Envoie le code de ton église, le même que pour entrer dans le suivi.\n\nCode not recognised. Send your church’s code, the same one you use to enter the follow-up.");
        }
      }
    }
    return json({ ok: true });
  }

  // PORTE PUBLIQUE : code d'admin oublié. On prouve qui on est avec le code de secours.
  if (method === "POST" && path.endsWith("/adminreset")) {
    const rk0 = "rl:" + (request.headers.get("cf-connecting-ip") || "inconnue");
    if (await bloque(kv, rk0)) return json({ error: "trop_d_essais", attente: ATTENTE / 60 }, 429);
    let body;
    try { body = await request.json(); } catch { return json({ error: "bad_json" }, 400); }
    const sec = await lisSecours(kv);
    const donne = clean(body && body.secours), nouveau = clean(body && body.nouveau).trim();
    if (!sec || !sec.hash || !norm(donne) || !sameCode(await empreinte(sec.salt, donne), sec.hash)) {
      if (donne) { await rate(kv, rk0); await pause(400); }
      return json({ error: sec ? "secours_faux" : "pas_de_secours" }, 403);
    }
    if (nouveau.length < CODE_MIN) return json({ error: "trop_court", mini: CODE_MIN }, 400);
    const ch = await chargeEglises(kv);
    if (await trouveEglise(ch, nouveau) || await trouvePays(await chargePays(kv), nouveau)) return json({ error: "deja_utilise" }, 400);
    if (norm(nouveau) === norm(donne)) return json({ error: "identique" }, 400);
    await kv.put("admin_code", nouveau);
    const suivant = await creeSecours(kv); // l'ancien code de secours a servi : il est remplacé
    const r = json({ ok: true, secours: suivant });
    r.headers.append("set-cookie", "capteur_code=" + encodeURIComponent(nouveau) + "; Path=/; Max-Age=43200; SameSite=Lax; HttpOnly");
    return r;
  }

  // --- Authentification par RÔLE ---
  // Admin (env CAPTEUR_CODE) = voit tout. Sinon, le code d'une église = ne voit QUE cette église.
  if (!env.CAPTEUR_CODE) return json({ error: "server_not_configured" }, 500);
  // Le code arrive par en-tête (fetch de l'app) OU par cookie (ouverture directe d'un PDF dans le cadre).
  const given = request.headers.get("x-capteur-code") || getCookie(request, "capteur_code") || "";
  // Trop d'essais ratés depuis cette adresse : on n'examine même pas le code.
  const rk = "rl:" + (request.headers.get("cf-connecting-ip") || "inconnue");
  if (await bloque(kv, rk)) return json({ error: "trop_d_essais", attente: ATTENTE / 60 }, 429);
  let churches = await chargeEglises(kv); // [{id, name, salt, hash, ancien, depuis}]
  const adminCode = await adminCodeOf(kv, env);
  const isAdmin = sameCode(given, adminCode);
  let paysListe = await chargePays(kv);
  let myEglise = "", monPays = "";
  if (!isAdmin) {
    const found = await trouveEglise(churches, given);
    if (found) myEglise = found.name;
    else { const fp = await trouvePays(paysListe, given); if (fp) monPays = fp.id; }
  }
  // gestion = l'admin général OU un coordinateur de pays
  const gestion = isAdmin || !!monPays;
  const nomPays = (id) => ((paysListe.find((x) => x.id === id) || {}).name || "");
  const dansPortee = (c) => isAdmin || (monPays ? (c.pays || "re") === monPays : c.name === myEglise);
  if (!isAdmin && !myEglise && !monPays) {
    if (given) { await rate(kv, rk); await pause(400); }
    return json({ error: "unauthorized" }, 401);
  }
  const portee = () => churches.filter(dansPortee);
  const churchNames = portee().map((c) => c && c.name).filter(Boolean);
  const mine = (arr) => {
    if (isAdmin) return arr;
    if (monPays) { const noms = new Set(churchNames); const autre = "Autre (" + nomPays(monPays) + ")"; return arr.filter((x) => noms.has(x.eglise) || x.eglise === autre); }
    return arr.filter((x) => x.eglise === myEglise);
  };

  if (method === "GET" && path.endsWith("/state")) {
    const entries = mine(await listByPrefix(kv, "entry:"));
    const r = json({
      role: isAdmin ? "admin" : (monPays ? "pays" : "church"),
      eglise: myEglise,
      monPays: monPays ? vuePays(paysListe.find((x) => x.id === monPays)) : undefined,
      eglises: churchNames,
      churches: gestion ? portee().map(vueEglise) : [], // jamais les codes : ils ne sont pas gardés en clair
      pays: isAdmin ? paysListe.map(vuePays) : (monPays ? paysListe.filter((x) => x.id === monPays).map(vuePays) : undefined),
      // L'indicatif téléphonique de chaque église visible (et de « Autre (pays) ») : pour ouvrir WhatsApp
      // avec le bon numéro, quel que soit le pays de la femme.
      indicatifs: (() => {
        const m = {}; const ind = (id) => ((paysListe.find((x) => x.id === (id || "re")) || {}).indicatif || "262");
        for (const c of portee()) m[c.name] = ind(c.pays);
        for (const x of paysListe) if (isAdmin || x.id === monPays) m["Autre (" + x.name + ")"] = x.indicatif || "262";
        return m;
      })(),
      secours: isAdmin ? (((await lisSecours(kv)) || {}).depuis || "") : undefined,
      entries,
    });
    // Le serveur pose lui-même le cookie du code : ainsi l'ouverture d'un PDF dans un
    // nouvel onglet (qui n'envoie pas d'en-tête) est authentifiée sans dépendre du navigateur.
    r.headers.append("set-cookie", "capteur_code=" + encodeURIComponent(given) + "; Path=/; Max-Age=43200; SameSite=Lax; HttpOnly");
    return r;
  }
  if (method === "GET" && path.endsWith("/inscriptions")) {
    const inscriptions = mine(await listByPrefix(kv, "inscr:"));
    return json({ inscriptions, role: isAdmin ? "admin" : (monPays ? "pays" : "church"), eglise: myEglise });
  }

  // Les documents du pasteur : sur hinneni-fichiers, ils ne sont plus que des fichiers chiffrés
  // (.enc), illisibles pour qui les trouverait. Seul ce serveur détient la clé (secret DOCKEY) et
  // ne rend le PDF en clair qu'au code admin. Pastor documents: stored encrypted, decrypted here
  // for the admin only.
  if (method === "GET" && path.endsWith("/pastordoc")) {
    // Ouvert dans le cadre du lecteur : en cas d'échec, une page lisible plutôt que du code.
    const page = (fr, en, st) => new Response('<!doctype html><meta charset="utf-8"><body style="font:17px/1.5 Georgia,serif;color:#3a2a2a;padding:28px;max-width:34em"><p>' + fr + '</p><p style="color:#7a6a5a"><i>' + en + '</i></p>', { status: st, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    if (!gestion) return page("Ce document est réservé au code admin.", "This document is for the admin code only.", 403);
    const lang = url.searchParams.get("lang") === "en" ? "en" : "fr";
    const name = (PASTOR[lang] || {})[url.searchParams.get("f") || ""];
    if (!name) return page("Document introuvable.", "Document not found.", 404);
    if (!env.DOCKEY) return page("La clé des documents du pasteur n'est pas encore enregistrée dans Cloudflare (secret DOCKEY).", "The key for the pastor's documents is not yet saved in Cloudflare (secret DOCKEY).", 503);
    const base = env.FICHIERS_URL || "https://hinneni-fichiers.pages.dev/";
    const src = await fetch(base + (lang === "en" ? "en/" : "") + "reserve-3f9k2p/" + name + ".enc");
    if (!src.ok) return page("Le fichier chiffré est introuvable sur hinneni-fichiers. Le dossier a-t-il été redéposé ?", "The encrypted file cannot be found on hinneni-fichiers. Has the folder been uploaded again?", 404);
    const buf = new Uint8Array(await src.arrayBuffer());
    let pdf;
    try {
      const raw = Uint8Array.from(atob(String(env.DOCKEY).trim()), (c) => c.charCodeAt(0));
      const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
      pdf = await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(0, 12) }, key, buf.slice(12));
    } catch (e) { return page("La clé DOCKEY enregistrée dans Cloudflare ne correspond pas aux fichiers.", "The DOCKEY key saved in Cloudflare does not match the files.", 500); }
    const dl = url.searchParams.get("dl") === "1";
    return new Response(pdf, { headers: {
      "content-type": "application/pdf",
      "content-disposition": (dl ? "attachment" : "inline") + '; filename="' + name + '.pdf"',
      "cache-control": "private, no-store",
    } });
  }

  // Téléchargement d'un document du kit — gardé par le code, filtré par rôle.
  if (method === "GET" && path.endsWith("/doc")) {
    const f = url.searchParams.get("f") || "";
    if (!docAllowed(f, gestion)) return json({ error: "forbidden" }, 403);
    const assetUrl = new URL(request.url);
    assetUrl.pathname = "/docs/" + f;
    assetUrl.search = "";
    const res = await env.ASSETS.fetch(new Request(assetUrl.toString()));
    if (!res.ok) return json({ error: "not_found" }, 404);
    const h = new Headers(res.headers);
    const dl = url.searchParams.get("dl") === "1";
    h.set("content-disposition", (dl ? "attachment" : "inline") + '; filename="' + f + '"');
    for (const [k, v] of Object.entries(CORS)) h.set(k, v);
    return new Response(res.body, { status: res.status, headers: h });
  }

  if (method === "POST" && path.endsWith("/inscription/delete")) {
    let body;
    try { body = await request.json(); } catch { return json({ error: "bad_json" }, 400); }
    const id = clean(body && body.id);
    if (!id) return json({ error: "missing_id" }, 400);
    if (!isAdmin) {
      const rec = await kv.get("inscr:" + id, "json");
      if (!rec || !mine([rec]).length) return json({ error: "forbidden" }, 403);
    }
    await kv.delete("inscr:" + id);
    return json({ ok: true });
  }
  if (method === "POST" && path.endsWith("/entry")) {
    let body;
    try { body = await request.json(); } catch { return json({ error: "bad_json" }, 400); }
    const entry = {};
    for (const f of FIELDS) entry[f] = clean(body[f]);
    if (myEglise) entry.eglise = myEglise; // une responsable remonte forcément pour SON église
    if (!clean(entry.eglise).trim()) return json({ error: "missing_eglise" }, 400);
    if (monPays && !churchNames.includes(entry.eglise)) return json({ error: "forbidden" }, 403);
    entry.id = newId(); entry.ts = String(Date.now());
    await kv.put("entry:" + entry.id, JSON.stringify(entry));
    const entries = mine(await listByPrefix(kv, "entry:"));
    return json({ ok: true, state: { eglises: churchNames, entries } });
  }
  // Gestion des églises (noms, numéro de l'animatrice, ordre, retraits) — ADMIN uniquement. Les codes n'y passent pas :
  // chaque église garde le sien, repérée par son identifiant.
  if (method === "POST" && path.endsWith("/roster")) {
    // L'admin général gère toutes les églises ; un coordinateur, seulement celles de son pays
    // (les églises des autres pays restent telles quelles, il ne les voit même pas).
    if (!gestion) return json({ error: "forbidden" }, 403);
    let body;
    try { body = await request.json(); } catch { return json({ error: "bad_json" }, 400); }
    const avant = new Map(churches.map((c) => [c.id, c]));
    const idsPays = new Set(paysListe.map((x) => x.id));
    const vus = new Set();
    const arr = [];
    for (const x of (Array.isArray(body.churches) ? body.churches : []).slice(0, 300)) {
      const name = clean(x && x.name).trim().slice(0, 80);
      if (!name) continue;
      if (/^autre\b/i.test(name)) return json({ error: "nom_reserve" }, 400);
      const id = clean(x && x.id).trim();
      const tel = cleanTel(x && x.tel);
      const resp = clean(x && x.resp).trim().slice(0, 60);
      let pays = monPays || clean(x && x.pays).trim() || "re";
      if (!idsPays.has(pays)) return json({ error: "pays_inconnu" }, 400);
      const old = id && avant.get(id);
      if (old && !dansPortee(old)) return json({ error: "forbidden" }, 403);
      const c = old && !vus.has(id) ? Object.assign({}, old, { name, tel, resp, pays }) : { id: newChurchId(), name, tel, resp, pays };
      vus.add(c.id); arr.push(c);
    }
    // Les églises hors de sa portée sont gardées telles quelles.
    const garde = churches.filter((c) => !dansPortee(c));
    const tout = isAdmin ? arr : garde.concat(arr);
    const noms = tout.map((c) => c.name.toLowerCase());
    if (new Set(noms).size !== noms.length) return json({ error: "nom_en_double" }, 400);
    for (const c of churches) {
      if (!dansPortee(c)) continue;
      const n = tout.find((o) => o.id === c.id);
      if (!n) { try { await kv.delete("tgchat:" + c.name); } catch (e) {} } // église retirée : plus de lien Telegram
      else if (n.name !== c.name) { // église renommée : le lien Telegram la suit
        try { const t = await kv.get("tgchat:" + c.name); if (t) { await kv.put("tgchat:" + n.name, t); await kv.delete("tgchat:" + c.name); } } catch (e) {}
      }
    }
    await kv.put("churches", JSON.stringify(tout));
    churches = tout;
    const vue = portee();
    return json({ ok: true, churches: vue.map(vueEglise), eglises: vue.map((c) => c.name) });
  }
  // Un nouveau code ne doit être ni celui de l'admin, ni celui d'une autre église, ni celui d'un pays.
  async function codeLibre(exclus) {
    const nadmin = norm(adminCode);
    let code;
    do { code = nouveauCode(); } while (exclus.has(norm(code)) || norm(code) === nadmin
      || (await trouveEglise(churches, code)) || (await trouvePays(paysListe, code)));
    exclus.add(norm(code));
    return code;
  }
  // Créer (ou remplacer) le code d'une église, ou de toutes celles de sa portée — admin ou coordinateur.
  // Le code n'est renvoyé qu'ici, une seule fois. L'ancien cesse aussitôt de marcher,
  // et le lien Telegram de l'église est coupé : la nouvelle titulaire du code le refera.
  if (method === "POST" && path.endsWith("/churchcode")) {
    if (!gestion) return json({ error: "forbidden" }, 403);
    let body;
    try { body = await request.json(); } catch { return json({ error: "bad_json" }, 400); }
    const tous = !!(body && body.tous);
    const id = clean(body && body.id);
    const cibles = portee().filter((c) => tous || c.id === id);
    if (!cibles.length) return json({ error: "eglise_inconnue" }, 404);
    const jour = new Date().toISOString().slice(0, 10);
    const pris = new Set(), donnes = [];
    for (const c of cibles) { c.hash = ""; c.salt = ""; } // les anciens codes des cibles ne comptent plus
    for (const c of cibles) {
      const code = await codeLibre(pris);
      c.salt = sel(); c.hash = await empreinte(c.salt, code); c.ancien = false; c.depuis = jour;
      try { await kv.delete("tgchat:" + c.name); } catch (e) {}
      donnes.push({ id: c.id, name: c.name, resp: c.resp || "", tel: c.tel || "", pays: c.pays || "re", code });
    }
    await kv.put("churches", JSON.stringify(churches));
    return json({ ok: true, codes: donnes, churches: portee().map(vueEglise) });
  }
  // Les pays (nom, indicatif, coordinateur) — ADMIN GÉNÉRAL uniquement.
  if (method === "POST" && path.endsWith("/pays")) {
    if (!isAdmin) return json({ error: "forbidden" }, 403);
    let body;
    try { body = await request.json(); } catch { return json({ error: "bad_json" }, 400); }
    const avant = new Map(paysListe.map((x) => [x.id, x]));
    const vus = new Set(), arr = [];
    for (const x of (Array.isArray(body.pays) ? body.pays : []).slice(0, 40)) {
      const name = clean(x && x.name).trim().slice(0, 60);
      if (!name) continue;
      const id = clean(x && x.id).trim();
      const indicatif = cleanIndicatif(x && x.indicatif);
      if (!indicatif) return json({ error: "indicatif_manquant", pays: name }, 400);
      const prec = (id && avant.get(id)) || {};
      const iso = String((x && x.iso) || prec.iso || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 2);
      const en = clean(x && x.en).trim().slice(0, 60) || (prec.name === name && prec.en) || name;
      const champs = { name, en, iso, indicatif, resp: clean(x && x.resp).trim().slice(0, 60), tel: cleanTel(x && x.tel) };
      const p = id && avant.get(id) && !vus.has(id) ? Object.assign({}, avant.get(id), champs) : Object.assign({ id: newPaysId() }, champs);
      vus.add(p.id); arr.push(p);
    }
    if (!arr.length) return json({ error: "aucun_pays" }, 400);
    const noms = arr.map((x) => x.name.toLowerCase());
    if (new Set(noms).size !== noms.length) return json({ error: "nom_en_double" }, 400);
    for (const x of paysListe) if (!vus.has(x.id)) {
      if (churches.some((c) => (c.pays || "re") === x.id)) return json({ error: "pays_non_vide", pays: x.name }, 400);
      try { await kv.delete("tgpays:" + x.id); } catch (e) {}
    }
    await kv.put("pays", JSON.stringify(arr));
    paysListe = arr;
    return json({ ok: true, pays: arr.map(vuePays) });
  }
  // Créer (ou remplacer) le code d'un coordinateur de pays — ADMIN GÉNÉRAL uniquement. Montré une seule fois.
  if (method === "POST" && path.endsWith("/payscode")) {
    if (!isAdmin) return json({ error: "forbidden" }, 403);
    let body;
    try { body = await request.json(); } catch { return json({ error: "bad_json" }, 400); }
    const x = paysListe.find((o) => o.id === clean(body && body.id));
    if (!x) return json({ error: "pays_inconnu" }, 404);
    x.hash = ""; x.salt = "";
    const code = await codeLibre(new Set());
    x.salt = sel(); x.hash = await empreinte(x.salt, code); x.depuis = new Date().toISOString().slice(0, 10);
    try { await kv.delete("tgpays:" + x.id); } catch (e) {}
    await kv.put("pays", JSON.stringify(paysListe));
    return json({ ok: true, code, pays: vuePays(x), tous: paysListe.map(vuePays) });
  }
  // L'état du bot Telegram : son nom, son branchement, et quelles églises sont liées.
  if (method === "GET" && path.endsWith("/tginfo")) {
    if (!gestion) return json({ error: "forbidden" }, 403);
    const out = { actif: !!env.TG_TOKEN, bot: "", webhook: "", branche: false, erreur: "" };
    if (env.TG_TOKEN) {
      const appel = async (m) => {
        try {
          const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 5000);
          const r = await fetch("https://api.telegram.org/bot" + env.TG_TOKEN + "/" + m, { signal: ctrl.signal });
          clearTimeout(t); const j = await r.json(); return j && j.ok ? j.result : null;
        } catch (e) { return null; }
      };
      const me = await appel("getMe");
      if (me && me.username) out.bot = me.username;
      const wh = await appel("getWebhookInfo");
      if (wh) {
        out.webhook = wh.url || "";
        out.branche = /\/api\/tg$/.test(out.webhook);
        out.erreur = wh.last_error_message || "";
      }
    }
    out.eglises = [];
    for (const c of portee()) out.eglises.push({ id: c.id, name: c.name, lie: !!(await kv.get("tgchat:" + c.name)) });
    if (isAdmin) {
      out.pasteur = !!(await kv.get("tgpasteur"));
      out.pays = [];
      for (const x of paysListe) out.pays.push({ id: x.id, name: x.name, en: x.en || x.name, lie: !!(await kv.get("tgpays:" + x.id)) });
    } else if (monPays) {
      out.pays = [{ id: monPays, name: nomPays(monPays), en: ((paysListe.find((o) => o.id === monPays) || {}).en) || nomPays(monPays), lie: !!(await kv.get("tgpays:" + monPays)) }];
    }
    return json(out);
  }
  // Créer (ou remplacer) le code de secours — ADMIN uniquement. Montré une seule fois.
  if (method === "POST" && path.endsWith("/secours")) {
    if (!isAdmin) return json({ error: "forbidden" }, 403);
    const code = await creeSecours(kv);
    return json({ ok: true, secours: code, depuis: new Date().toISOString().slice(0, 10) });
  }
  // Changer le code d'admin depuis l'application — ADMIN uniquement.
  // Le nouveau code est rangé dans le KV ; à partir de là, lui seul ouvre.
  if (method === "POST" && path.endsWith("/admincode")) {
    if (!isAdmin) return json({ error: "forbidden" }, 403);
    let body;
    try { body = await request.json(); } catch { return json({ error: "bad_json" }, 400); }
    const actuel = clean(body && body.actuel);
    const nouveau = clean(body && body.nouveau).trim();
    if (!sameCode(actuel, adminCode)) return json({ error: "code_actuel_faux" }, 403);
    if (nouveau.length < CODE_MIN) return json({ error: "trop_court", mini: CODE_MIN }, 400);
    if (sameCode(nouveau, adminCode)) return json({ error: "identique" }, 400);
    // Un code d'admin ne doit pas être aussi celui d'une église : sa responsable
    // deviendrait administratrice sans que personne l'ait voulu.
    if (await trouveEglise(churches, nouveau) || await trouvePays(paysListe, nouveau)) return json({ error: "deja_utilise" }, 400);
    await kv.put("admin_code", nouveau);
    const r = json({ ok: true });
    // Le cookie suit, sinon l'ouverture d'un PDF juste après resterait sur l'ancien code.
    r.headers.append("set-cookie", "capteur_code=" + encodeURIComponent(nouveau) + "; Path=/; Max-Age=43200; SameSite=Lax; HttpOnly");
    return r;
  }
  return json({ error: "not_found" }, 404);
}

// La page du suivi habite désormais sur le site Me voici (un seul dépôt pour tout ce qui se voit).
// Ce projet ne garde que le moteur : /api/... (codes, fiches, inscriptions, Telegram, documents).
const PAGE_SUIVI = "https://me-voici.connaitre-et-partager.fr/suivi/";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      // La page appelle le moteur depuis une autre adresse : chaque réponse porte les en-têtes CORS.
      // Le code voyage dans l'en-tête x-capteur-code, jamais dans un cookie tiers.
      const res = await handleApi(request, env);
      const h = new Headers(res.headers);
      for (const [k, v] of Object.entries(CORS)) h.set(k, v);
      h.set("access-control-expose-headers", "content-disposition");
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
    }
    // Accès direct aux documents bloqué : ils ne sortent que par /api/doc, après le code.
    if (url.pathname.startsWith("/docs/")) return new Response("Not found", { status: 404 });
    // Les anciens liens (messages WhatsApp, favoris) mènent à la nouvelle adresse de la page.
    if (request.method === "GET" || request.method === "HEAD") {
      return Response.redirect(PAGE_SUIVI + url.search, 301);
    }
    return new Response("Not found", { status: 404 });
  },
};
