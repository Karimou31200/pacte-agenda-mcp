'use strict';

const express = require('express');
const zlib    = require('zlib');
const { randomUUID } = require('crypto');

// ── Config ─────────────────────────────────────────────────────────────────

const PORT   = process.env.PORT       || 3000;
const SECRET = process.env.MCP_SECRET || '';  // set in Render env vars

// ── Firebase Admin SDK ─────────────────────────────────────────────────────

const { Firestore } = require('@google-cloud/firestore');
let db;
try {
  const sa = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!sa) throw new Error('FIREBASE_SERVICE_ACCOUNT manquant');
  const serviceAccount = JSON.parse(sa);
  db = new Firestore({
    projectId: serviceAccount.project_id,
    credentials: {
      client_email: serviceAccount.client_email,
      private_key:  serviceAccount.private_key
    }
  });
  console.log('[Firebase] Firestore initialisé (projet:', serviceAccount.project_id + ')');
} catch (err) {
  console.error('[Firebase] Erreur init Firestore:', err.message);
  process.exit(1);
}

async function readPendingTodos() {
  try {
    const doc = await db.collection('pacte').doc('todos_pending').get();
    if (!doc.exists) return [];
    return JSON.parse(doc.data().todos || '[]');
  } catch { return []; }
}

async function writePendingTodos(arr) {
  await db.collection('pacte').doc('todos_pending').set({ todos: JSON.stringify(arr) });
}

let dataCache = null;
let cacheTime = 0;
const CACHE_TTL = 60_000; // 1 min

async function readData() {
  const now = Date.now();
  if (dataCache && now - cacheTime < CACHE_TTL) return dataCache;

  const metaDoc = await db.collection('pacte').doc('agenda').get();
  const nChunks = metaDoc.data()?.chunks || 1;

  let b64 = '';
  for (let i = 0; i < nChunks; i++) {
    const chunkDoc = await db.collection('pacte').doc(`chunk_${i}`).get();
    b64 += chunkDoc.data()?.data || '';
  }

  const buf = await new Promise((resolve, reject) => {
    zlib.gunzip(Buffer.from(b64, 'base64'), (err, r) => err ? reject(err) : resolve(r));
  });

  const data = JSON.parse(buf.toString('utf-8'));
  dataCache = {
    items:      Array.isArray(data.items)      ? data.items      : [],
    todos:      Array.isArray(data.todos)       ? data.todos      : [],
    organismes: Array.isArray(data.organismes)  ? data.organismes : [],
    listes:     data.listes && typeof data.listes === 'object' ? data.listes : {}
  };
  cacheTime = now;
  return dataCache;
}

// ── Todo categories (synced with mcp-server.js) ────────────────────────────

const TODO_CATS = {
  pro: {
    label: 'Pro',
    categories: [
      { id: 'idees_applis',      label: "Idées d'applis" },
      { id: 'prospection',       label: 'Prospection' },
      { id: 'formations',        label: 'Formations' },
      { id: 'administratif_pro', label: 'Administratif' },
      { id: 'autres_pro',        label: 'Autres pro' }
    ]
  },
  perso: {
    label: 'Perso',
    categories: [
      { id: 'maison',              label: 'Maison' },
      { id: 'courses_generales',   label: 'Courses générales', type: 'liste' },
      { id: 'courses_action',      label: 'Courses Action',    type: 'liste' },
      { id: 'administratif_perso', label: 'Administratif' },
      { id: 'famille',             label: 'Famille' }
    ]
  }
};

const LISTE_CATS = new Set(['courses_generales', 'courses_action']);

function getCatLabel(categorie) {
  if (!categorie) return 'À classer';
  for (const dom of Object.values(TODO_CATS)) {
    const c = dom.categories.find(x => x.id === categorie);
    if (c) return c.label;
  }
  return categorie;
}

function migrateTodo(t) {
  if (t.domaine) return t;
  const OLD_MAP = {
    idee_pro:    { domaine: 'pro',   categorie: 'idees_applis' },
    prospection: { domaine: 'pro',   categorie: 'prospection'  },
    quotidien:   { domaine: 'perso', categorie: ''             }
  };
  const m = OLD_MAP[t.categorie] || { domaine: 'perso', categorie: '' };
  return { ...t, domaine: m.domaine, categorie: m.categorie };
}

function inferDomaineCat(categorie, domaine) {
  if (categorie) {
    for (const [dKey, dom] of Object.entries(TODO_CATS)) {
      if (dom.categories.find(c => c.id === categorie)) return { domaine: dKey, categorie };
    }
  }
  return { domaine: domaine || 'perso', categorie: categorie || '' };
}

// ── Tool logic (same as local mcp-server.js) ───────────────────────────────

function itemToText(item) {
  const paid = item.remuPayStatut === 'paye';
  return [
    `ID: ${item.id}`,
    `Titre: ${item.title}`,
    `Date: ${item.date}${item.dateEnd && item.dateEnd !== item.date ? ' → ' + item.dateEnd : ''}`,
    item.time       ? `Heure: ${item.time}${item.timeEnd ? ' – ' + item.timeEnd : ''}` : null,
    item.remuOrganisme ? `Organisme: ${item.remuOrganisme}` : null,
    item.remuStatut    ? `Type: ${item.remuStatut}` : null,
    item.remuBrut      ? `Montant: ${item.remuBrut} €` : null,
    item.remuBrut      ? `Payé: ${paid ? 'Oui' : 'Non'}${item.remuPayDate ? ' (le ' + item.remuPayDate + ')' : ''}` : null,
    item.description   ? `Note: ${item.description}` : null,
  ].filter(Boolean).join('\n');
}

async function callTool(name, args) {
  const data = await readData();

  if (name === 'agenda_lire_evenements') {
    const { dateDebut, dateFin, limite = 100 } = args || {};
    let items = data.items.filter(item => {
      if (!item.date) return false;
      const end = item.dateEnd || item.date;
      if (dateDebut && end < dateDebut) return false;
      if (dateFin && item.date > dateFin) return false;
      return true;
    });
    items = items.sort((a, b) => a.date < b.date ? -1 : 1).slice(0, limite);
    if (!items.length) return 'Aucun événement trouvé.';
    return `${items.length} événement(s) :\n\n` + items.map(itemToText).join('\n────────────────\n');
  }

  if (name === 'agenda_resume_ca') {
    const { annee, mois } = args || {};
    const y = annee || new Date().getFullYear();
    const items = data.items.filter(item => {
      if (!item.date || !item.remuBrut) return false;
      if (parseInt(item.date.slice(0, 4)) !== y) return false;
      if (mois && parseInt(item.date.slice(5, 7)) !== mois) return false;
      return true;
    });
    if (!items.length) return `Aucun événement rémunéré pour ${mois ? String(mois).padStart(2,'0') + '/' : ''}${y}.`;

    const total     = items.reduce((s, i) => s + (Number(i.remuBrut) || 0), 0);
    const encaisse  = items.filter(i => i.remuPayStatut === 'paye').reduce((s, i) => s + (Number(i.remuBrut) || 0), 0);
    const parOrg    = {};
    for (const item of items) {
      const org = item.remuOrganisme || 'Non renseigné';
      if (!parOrg[org]) parOrg[org] = { total: 0, encaisse: 0, nb: 0 };
      parOrg[org].total += Number(item.remuBrut) || 0;
      if (item.remuPayStatut === 'paye') parOrg[org].encaisse += Number(item.remuBrut) || 0;
      parOrg[org].nb++;
    }
    const orgsLines = Object.entries(parOrg)
      .sort((a, b) => b[1].total - a[1].total)
      .map(([org, s]) => `  • ${org}: ${s.total.toFixed(2)} € (${s.nb} évt, encaissé: ${s.encaisse.toFixed(2)} €)`)
      .join('\n');

    return [
      `📊 Résumé CA – ${mois ? String(mois).padStart(2,'0') + '/' : ''}${y}`,
      ``,
      `Total brut   : ${total.toFixed(2)} €`,
      `Encaissé     : ${encaisse.toFixed(2)} €`,
      `En attente   : ${(total - encaisse).toFixed(2)} €`,
      `Nb événements: ${items.length}`,
      ``,
      `Par organisme :`,
      orgsLines
    ].join('\n');
  }

  if (name === 'agenda_lire_organismes') {
    if (!data.organismes.length) return 'Aucun organisme enregistré.';
    return data.organismes
      .sort((a, b) => a.nom.localeCompare(b.nom))
      .map(o => [
        `Nom  : ${o.nom}`,
        o.siret    ? `SIRET: ${o.siret}` : null,
        o.adresse  ? `Adresse: ${o.adresse}${o.codePostal ? ', ' + o.codePostal : ''}${o.ville ? ' ' + o.ville : ''}` : null,
        o.email    ? `Email: ${o.email}` : null,
        o.telephone ? `Tél: ${o.telephone}` : null,
      ].filter(Boolean).join('\n'))
      .join('\n────────────────\n');
  }

  if (name === 'agenda_lire_todos') {
    const { filtre = 'toutes', domaine: filterDomaine } = args || {};
    const listes = data.listes || {};

    let todos = data.todos.map(migrateTodo);
    if (filtre === 'en_cours')  todos = todos.filter(t => !(t.done || t.completed));
    if (filtre === 'terminees') todos = todos.filter(t =>   t.done || t.completed);
    if (filterDomaine) todos = todos.filter(t => t.domaine === filterDomaine);

    const lines = [];
    for (const [dKey, dom] of Object.entries(TODO_CATS)) {
      if (filterDomaine && dKey !== filterDomaine) continue;
      const domTodos = todos.filter(t => t.domaine === dKey);
      const entries = [];

      for (const cat of dom.categories) {
        if (LISTE_CATS.has(cat.id)) {
          const articles = (listes[cat.id]?.articles) || [];
          if (articles.length > 0) {
            entries.push(`  [LISTE] ${cat.label} (${articles.length} article${articles.length > 1 ? 's' : ''})`);
            for (const a of articles) entries.push(`    ${a.checked ? '✅' : '☐'} [${a.id}] ${a.text}`);
          }
        } else {
          const catTodos = domTodos.filter(t => t.categorie === cat.id);
          if (catTodos.length > 0) {
            entries.push(`  [${cat.label}]`);
            for (const t of catTodos) {
              const s = (t.done || t.completed) ? '✅' : '⬜';
              const p = t.priority === 'high' ? '🔴' : t.priority === 'low' ? '🟢' : '🟡';
              entries.push(`    ${s} ${p} [${t.id}] ${t.title || t.text || '(sans texte)'}`);
            }
          }
        }
      }
      const uncatTodos = domTodos.filter(t => !t.categorie);
      if (uncatTodos.length > 0) {
        entries.push(`  [À classer]`);
        for (const t of uncatTodos) {
          const s = (t.done || t.completed) ? '✅' : '⬜';
          const p = t.priority === 'high' ? '🔴' : t.priority === 'low' ? '🟢' : '🟡';
          entries.push(`    ${s} ${p} [${t.id}] ${t.title || t.text || '(sans texte)'}`);
        }
      }
      if (entries.length > 0) { lines.push(`\n── ${dom.label.toUpperCase()} ──`); lines.push(...entries); }
    }

    if (!lines.length) return 'Aucune tâche ou liste trouvée.';
    const totalEnCours = todos.filter(t => !(t.done || t.completed)).length;
    return `${totalEnCours} tâche(s) en cours :\n` + lines.join('\n');
  }

  if (name === 'agenda_ajouter_todo') {
    const { text, priority = 'medium', domaine: rawDomaine, categorie: rawCategorie } = args || {};
    if (!text) return 'Erreur: le texte de la tâche est obligatoire.';

    const validPrios = ['low', 'medium', 'high'];
    const prio = validPrios.includes(priority) ? priority : 'medium';
    const { domaine, categorie } = inferDomaineCat(rawCategorie, rawDomaine);

    const id = randomUUID();
    const op = { type: 'todo', id, text: String(text).trim(), domaine, categorie, priority: prio, createdAt: new Date().toISOString(), source: 'remote' };

    const pending = await readPendingTodos();
    pending.push(op);
    await writePendingTodos(pending);

    return [
      `Tâche ajoutée en file d'attente ✅`,
      `ID       : ${id}`,
      `Texte    : ${op.text}`,
      `Domaine  : ${TODO_CATS[domaine]?.label || domaine}`,
      `Catégorie: ${getCatLabel(categorie)}`,
      `Priorité : ${prio}`,
      ``,
      `Elle sera intégrée à PACTE Agenda au prochain démarrage de l'application.`
    ].join('\n');
  }

  if (name === 'agenda_ajouter_article') {
    const { categorie, articles } = args || {};
    if (!LISTE_CATS.has(categorie)) return 'Erreur: catégorie doit être "courses_generales" ou "courses_action".';
    if (!Array.isArray(articles) || articles.length === 0) return 'Erreur: au moins un article requis.';

    const newArticles = articles.map(txt => ({
      id: randomUUID(), text: String(txt).trim(), addedAt: new Date().toISOString()
    })).filter(a => a.text);

    const op = { type: 'articles', categorie, articles: newArticles, createdAt: new Date().toISOString() };
    const pending = await readPendingTodos();
    pending.push(op);
    await writePendingTodos(pending);

    return `${newArticles.length} article(s) ajouté(s) à "${getCatLabel(categorie)}" en file d'attente :\n` +
      newArticles.map(a => `  • ${a.text}`).join('\n') +
      `\n\nIls seront intégrés à PACTE Agenda au prochain démarrage.`;
  }

  if (name === 'agenda_cocher_article') {
    const { categorie, article_id, texte, cocher } = args || {};
    if (!LISTE_CATS.has(categorie)) return 'Erreur: catégorie doit être "courses_generales" ou "courses_action".';
    if (!article_id && !texte) return 'Erreur: article_id ou texte requis.';

    const op = { type: 'cocher_article', categorie, article_id, texte, checked: cocher, createdAt: new Date().toISOString() };
    const pending = await readPendingTodos();
    pending.push(op);
    await writePendingTodos(pending);

    return `Opération enregistrée en file d'attente pour "${getCatLabel(categorie)}".\nElle sera appliquée au prochain démarrage de PACTE Agenda.`;
  }

  if (name === 'agenda_lire_categories') {
    const lines = ['Catégories de tâches PACTE :\n'];
    for (const [dKey, dom] of Object.entries(TODO_CATS)) {
      lines.push(`${dom.label} (domaine="${dKey}") :`);
      for (const cat of dom.categories) {
        const type = cat.type === 'liste' ? ' [LISTE DE COURSES]' : '';
        lines.push(`  • ${cat.label} (categorie="${cat.id}")${type}`);
      }
    }
    return lines.join('\n');
  }

  return `Outil inconnu: ${name}`;
}

// ── Tool definitions ───────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'agenda_lire_evenements',
    description: 'Lit les événements de l\'agenda PACTE (rendez-vous, formations, activités).',
    inputSchema: {
      type: 'object',
      properties: {
        dateDebut: { type: 'string', description: 'Date début YYYY-MM-DD (optionnel)' },
        dateFin:   { type: 'string', description: 'Date fin YYYY-MM-DD (optionnel)' },
        limite:    { type: 'number', description: 'Nombre max (défaut 100)' }
      }
    }
  },
  {
    name: 'agenda_resume_ca',
    description: 'Résumé du chiffre d\'affaires PACTE par période et organisme.',
    inputSchema: {
      type: 'object',
      properties: {
        annee: { type: 'number', description: 'Année (défaut: année en cours)' },
        mois:  { type: 'number', description: 'Mois 1-12 (optionnel)' }
      }
    }
  },
  {
    name: 'agenda_lire_organismes',
    description: 'Liste les organismes clients PACTE.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'agenda_lire_todos',
    description: 'Lit les tâches PACTE groupées par domaine (pro/perso) et catégorie. Affiche aussi les listes de courses.',
    inputSchema: {
      type: 'object',
      properties: {
        filtre: { type: 'string', enum: ['toutes', 'en_cours', 'terminees'], description: '"toutes" (défaut), "en_cours", "terminees"' },
        domaine: { type: 'string', enum: ['pro', 'perso'], description: 'Filtrer par domaine (optionnel)' }
      }
    }
  },
  {
    name: 'agenda_ajouter_todo',
    description: 'Ajoute une tâche en file d\'attente. Pro: idees_applis, prospection, formations, administratif_pro, autres_pro. Perso: maison, administratif_perso, famille. Pour les listes de courses, utiliser agenda_ajouter_article.',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text:      { type: 'string', description: 'Texte de la tâche' },
        priority:  { type: 'string', enum: ['low', 'medium', 'high'], description: 'Priorité (défaut: medium)' },
        domaine:   { type: 'string', enum: ['pro', 'perso'], description: 'Domaine (infère depuis la catégorie si absent)' },
        categorie: { type: 'string', description: 'Catégorie (voir description). Vide = "À classer"' }
      }
    }
  },
  {
    name: 'agenda_ajouter_article',
    description: 'Ajoute des articles à une liste de courses PACTE (courses_generales ou courses_action).',
    inputSchema: {
      type: 'object',
      required: ['categorie', 'articles'],
      properties: {
        categorie: { type: 'string', enum: ['courses_generales', 'courses_action'], description: 'Liste cible' },
        articles:  { type: 'array', items: { type: 'string' }, description: 'Articles à ajouter' }
      }
    }
  },
  {
    name: 'agenda_cocher_article',
    description: 'Coche ou décoche un article dans une liste de courses PACTE.',
    inputSchema: {
      type: 'object',
      required: ['categorie'],
      properties: {
        categorie:  { type: 'string', enum: ['courses_generales', 'courses_action'] },
        article_id: { type: 'string', description: "ID UUID de l'article (si connu)" },
        texte:      { type: 'string', description: "Texte de l'article (si ID inconnu)" },
        cocher:     { type: 'boolean', description: 'true = cocher, false = décocher (défaut: toggle)' }
      }
    }
  },
  {
    name: 'agenda_lire_categories',
    description: 'Retourne la configuration des catégories de tâches PACTE.',
    inputSchema: { type: 'object', properties: {} }
  }
];

// ── MCP over SSE ───────────────────────────────────────────────────────────

const app = express();
app.use(express.json());

// Optional secret check
function checkSecret(req, res) {
  if (!SECRET) return true;
  const auth = req.headers['authorization'] || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : req.query.token;
  if (token !== SECRET) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  return true;
}

// Active SSE sessions: sessionId → res
const sseClients = new Map();

// GET /sse  — establish SSE connection
app.get('/sse', (req, res) => {
  if (!checkSecret(req, res)) return;

  const sessionId = randomUUID();
  res.writeHead(200, {
    'Content-Type':  'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection':    'keep-alive',
    'Access-Control-Allow-Origin': '*'
  });

  // Send the endpoint URL for this session
  const msgUrl = `/messages?sessionId=${sessionId}${SECRET ? '&token=' + SECRET : ''}`;
  res.write(`event: endpoint\ndata: ${msgUrl}\n\n`);

  sseClients.set(sessionId, res);

  req.on('close', () => sseClients.delete(sessionId));
});

// POST /messages  — receive JSON-RPC from Claude
app.post('/messages', async (req, res) => {
  if (!checkSecret(req, res)) return;

  const { sessionId } = req.query;
  const sse = sseClients.get(sessionId);
  if (!sse) return res.status(404).json({ error: 'Session not found' });

  res.status(202).json({ status: 'accepted' });

  const msg    = req.body;
  const { id, method, params } = msg;

  async function sendSSE(payload) {
    sse.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
  }

  try {
    if (method === 'initialize') {
      await sendSSE({
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'pacte-agenda', version: '1.0.0' }
        }
      });
      return;
    }

    if (method === 'notifications/initialized') return;

    if (method === 'ping') {
      await sendSSE({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      await sendSSE({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const { name, arguments: args } = params || {};
      const text = await callTool(name, args);
      await sendSSE({
        jsonrpc: '2.0', id,
        result: { content: [{ type: 'text', text }] }
      });
      return;
    }

    await sendSSE({
      jsonrpc: '2.0', id,
      error: { code: -32601, message: `Method not found: ${method}` }
    });
  } catch (err) {
    await sendSSE({
      jsonrpc: '2.0', id,
      error: { code: -32603, message: err.message }
    });
  }
});

// Health check
app.get('/', (req, res) => {
  res.json({ status: 'ok', name: 'pacte-agenda-mcp', version: '1.0.0' });
});

app.listen(PORT, () => {
  console.log(`PACTE Agenda MCP server (HTTP/SSE) on port ${PORT}`);
  if (SECRET) console.log('Auth: Bearer token required');
});
