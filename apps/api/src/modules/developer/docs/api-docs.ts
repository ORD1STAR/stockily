import { API_RATE_LIMIT, API_SCOPES } from '../api-scopes';
import { WEBHOOK_EVENTS } from '../webhooks/webhook-events';

// The developer documentation, in ONE place: Espace client > Développeurs
// renders it (GET /developer/docs) and the downloadable PDF is generated from
// it (GET /developer/docs/pdf), so the two can't drift apart.
//
// Text conventions: `backticks` = code (monospace in both renderers), and
// {{BASE}} = the API's base URL (the browser substitutes its own; the PDF uses
// PUBLIC_APP_URL).

export interface DocSection {
  title: string;
  text: string;
}

export interface DocEndpoint {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  scope: string;
  desc: string;
  params?: string;
  body?: string;
}

export interface DeveloperDocs {
  version: string;
  general: DocSection[];
  examples: string[];
  scopes: { key: string; group: string; label: string }[];
  endpoints: { group: string; items: DocEndpoint[] }[];
  webhooks: {
    intro: string;
    sections: DocSection[];
    events: { key: string; group: string; label: string }[];
    samples: { label: string; code: string }[];
  };
}

const ENDPOINTS: DeveloperDocs['endpoints'] = [
  {
    group: 'Compte',
    items: [{ method: 'GET', path: '/me', scope: '(toute clé)', desc: 'Organisation, propriétaire, permissions et limite de la clé.' }],
  },
  {
    group: 'Sites',
    items: [{ method: 'GET', path: '/sites', scope: 'sites:read', desc: 'Sites (dépôts, magasins) visibles par le propriétaire de la clé.' }],
  },
  {
    group: 'Produits',
    items: [
      {
        method: 'GET',
        path: '/products',
        scope: 'products:read',
        desc: 'Liste paginée des produits avec prix et stock par site.',
        params:
          'siteId, search (nom, référence, code-barres), ids (a,b,c), sku (a,b,c), barcode, categoryId (famille), type (sellable par défaut, simple, variant, model, all), stockStatus (ok, low, out), page, limit (max 100)',
      },
      { method: 'GET', path: '/products/{id}', scope: 'products:read', desc: 'Un produit : prix, stock total et par site, variantes.' },
      { method: 'GET', path: '/categories', scope: 'products:read', desc: 'Familles de produits.' },
    ],
  },
  {
    group: 'Clients',
    items: [
      { method: 'GET', path: '/customers', scope: 'customers:read', desc: 'Liste paginée des clients.', params: 'search, page, limit' },
      { method: 'GET', path: '/customers/{id}', scope: 'customers:read', desc: 'Un client.' },
      {
        method: 'POST',
        path: '/customers',
        scope: 'customers:write',
        desc: 'Crée un client (code C0001… attribué automatiquement).',
        body: '{\n  "name": "Supérette Nour",\n  "phone": "0555 12 34 56",\n  "email": "contact@nour.dz",\n  "address": "Bab Ezzouar, Alger",\n  "priceTier": 1\n}',
      },
    ],
  },
  {
    group: 'Commandes',
    items: [
      {
        method: 'GET',
        path: '/orders',
        scope: 'orders:read',
        desc: 'Liste paginée des commandes et devis, du plus récent au plus ancien.',
        params:
          'kind (order, quote), status (draft, confirmed, partially_delivered, delivered, partially_invoiced, invoiced, cancelled ; plusieurs séparés par des virgules), siteId, customerId, number, createdFrom, createdTo, page, limit',
      },
      {
        method: 'POST',
        path: '/orders',
        scope: 'orders:write',
        desc: 'Crée une commande (réserve le stock) ou un devis. Chaque ligne : productId ou sku, ou une ligne libre (description + unitPrice). Prix omis = prix du client.',
        body: '{\n  "siteId": "…",\n  "customerId": "…",\n  "kind": "order",\n  "notes": "Commande web #1001",\n  "lines": [\n    { "sku": "HUILE-5L", "quantity": 4 },\n    { "productId": "…", "quantity": 1, "unitPrice": 950 }\n  ]\n}',
      },
      { method: 'GET', path: '/orders/{id}', scope: 'orders:read', desc: 'Suivi : statut, quantités commandées / livrées / facturées / restantes par ligne, livraisons et factures.' },
      { method: 'POST', path: '/orders/{id}/confirm', scope: 'orders:write', desc: 'Transforme un devis en commande (réserve le stock).', body: '{ "allowBackorder": false }' },
      { method: 'POST', path: '/orders/{id}/cancel', scope: 'orders:write', desc: 'Annule la commande et libère le stock réservé.' },
      { method: 'DELETE', path: '/orders/{id}', scope: 'orders:delete', desc: 'Supprime une commande ni livrée ni facturée (réponse 204).' },
      { method: 'GET', path: '/orders/{id}/pdf', scope: 'orders:read', desc: 'PDF de la commande ou du devis.' },
    ],
  },
  {
    group: 'Livraisons',
    items: [
      {
        method: 'POST',
        path: '/orders/{id}/deliver',
        scope: 'deliveries:write',
        desc: 'Livre la commande : crée un bon de livraison et sort le stock. Sans corps = tout ce qui reste à livrer.',
        body: '{\n  "lines": [{ "lineId": "…", "quantity": 2 }],\n  "notes": "Livré par Yassine"\n}',
      },
      { method: 'GET', path: '/orders/{id}/deliveries', scope: 'orders:read', desc: 'Bons de livraison de la commande.' },
      { method: 'GET', path: '/deliveries/{id}', scope: 'orders:read', desc: 'Un bon de livraison.' },
      { method: 'GET', path: '/deliveries/{id}/pdf', scope: 'orders:read', desc: 'PDF du bon de livraison.' },
      { method: 'POST', path: '/deliveries/{id}/cancel', scope: 'deliveries:write', desc: 'Annule un bon non facturé (le stock revient).' },
    ],
  },
  {
    group: 'Factures',
    items: [
      {
        method: 'POST',
        path: '/orders/{id}/invoice',
        scope: 'invoices:write',
        desc: 'Facture la commande. Sans corps : ses livraisons non facturées (facture finalisée), sinon ce qui reste non livré (brouillon, ou finalisée avec "finalize": true).',
        body: '{ "deliveryIds": ["…"] }\n// ou\n{ "lines": [{ "lineId": "…", "quantity": 1 }], "finalize": true }',
      },
      {
        method: 'GET',
        path: '/invoices',
        scope: 'invoices:read',
        desc: 'Liste paginée des factures clients.',
        params: 'status (draft, unpaid, partially_paid, paid, void), customerId, orderId, issuedFrom, issuedTo, page, limit',
      },
      { method: 'GET', path: '/invoices/{id}', scope: 'invoices:read', desc: 'Une facture : lignes, totaux, payé, reste à payer.' },
      { method: 'GET', path: '/invoices/{id}/pdf', scope: 'invoices:read', desc: 'PDF de la facture (conforme Décret 05-468).' },
      { method: 'GET', path: '/tax-rates', scope: 'orders:read', desc: 'Taux de TVA (pour taxRateId sur une ligne).' },
    ],
  },
];

const VERIFY_NODE = `// Node.js / Express : vérifier la signature AVANT de traiter l'événement
import crypto from 'node:crypto';

app.post('/webhooks/stockily', express.raw({ type: 'application/json' }), (req, res) => {
  const header = req.get('Stockily-Signature') ?? '';   // "t=1733490000,v1=5f2b..."
  const { t, v1 } = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  const expected = crypto.createHmac('sha256', process.env.STOCKILY_WEBHOOK_SECRET)
    .update(\`\${t}.\${req.body}\`).digest('hex');
  const ok = v1 && v1.length === expected.length
    && crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(expected))
    && Math.abs(Date.now() / 1000 - Number(t)) < 300;    // refuse les rejeux > 5 min
  if (!ok) return res.status(400).end();

  const event = JSON.parse(req.body);   // { id, type, createdAt, organizationId, data }
  // event.id est unique : ignorez un id déjà traité (un envoi peut être répété).
  res.status(200).end();                // répondez vite (< 10 s), traitez ensuite
});`;

const VERIFY_PHP = `<?php // PHP
$payload = file_get_contents('php://input');
parse_str(str_replace(',', '&', $_SERVER['HTTP_STOCKILY_SIGNATURE'] ?? ''), $sig);
$expected = hash_hmac('sha256', $sig['t'] . '.' . $payload, getenv('STOCKILY_WEBHOOK_SECRET'));
if (!hash_equals($expected, $sig['v1'] ?? '') || abs(time() - (int) $sig['t']) > 300) {
  http_response_code(400); exit;
}
$event = json_decode($payload, true);
http_response_code(200);`;

export function developerDocs(): DeveloperDocs {
  const per = API_RATE_LIMIT.windowMs / 1000;
  return {
    version: 'v1',
    general: [
      { title: 'Adresse', text: '`{{BASE}}`\nJSON en entrée et en sortie, HTTPS uniquement. Montants en DZD, dates ISO 8601.' },
      {
        title: 'Authentification',
        text: 'En-tête `Authorization: Bearer stk_live_…` (ou `X-Api-Key`). Chaque appel vérifie la permission de la clé et le rôle actuel de son propriétaire, ses sites et les modules de l’organisation. Une clé se crée dans Espace client > Développeurs (5 clés actives au plus par utilisateur).',
      },
      {
        title: 'Limite',
        text: `${API_RATE_LIMIT.limit} requêtes / ${per} s par clé. En-têtes \`X-RateLimit-Remaining\` et \`X-RateLimit-Reset\` ; au-delà : \`429\` avec \`Retry-After\`.`,
      },
      { title: 'Pagination', text: '`?page=1&limit=50` (100 max). Réponse : `{ data: [...], pagination: { page, limit, total, totalPages } }`.' },
      {
        title: 'Idempotence',
        text: 'Envoyez `Idempotency-Key: <votre id unique>` sur un POST : en cas de nouvel essai (coupure réseau), la même réponse est renvoyée pendant 24 h au lieu de créer un doublon.',
      },
      {
        title: 'Erreurs',
        text: '`{ statusCode, error, message }` : 400 données invalides, 401 clé absente / invalide / révoquée / expirée, 402 module non actif, 403 permission ou IP refusée, 404 introuvable, 409 conflit, 429 limite atteinte.',
      },
    ],
    examples: [
      'curl {{BASE}}/products?limit=10 \\\n  -H "Authorization: Bearer stk_live_VOTRE_CLE"',
      'curl -X POST {{BASE}}/orders \\\n  -H "Authorization: Bearer stk_live_VOTRE_CLE" \\\n  -H "Content-Type: application/json" \\\n  -H "Idempotency-Key: commande-web-1001" \\\n  -d \'{"siteId":"…","customerId":"…","lines":[{"sku":"HUILE-5L","quantity":4}]}\'',
    ],
    scopes: API_SCOPES.map((s) => ({ key: s.key, group: s.group, label: s.label })),
    endpoints: ENDPOINTS,
    webhooks: {
      intro:
        'Stockily appelle votre serveur (POST HTTPS) dès qu’une commande, une livraison ou une facture change, au lieu que votre intégration interroge l’API en boucle. Les webhooks se créent dans Espace client > Développeurs (5 au plus par utilisateur).',
      sections: [
        {
          title: 'Requête',
          text: '`POST` JSON vers votre URL, avec les en-têtes `Stockily-Event`, `Stockily-Delivery` et `Stockily-Signature`. Corps : `{ id, type, createdAt, organizationId, data }` ; `data` a le même format que `GET /v1/orders/{id}`, `/v1/deliveries/{id}` ou `/v1/invoices/{id}`.',
        },
        {
          title: 'Signature',
          text: '`t=<horodatage>,v1=<HMAC-SHA256>` calculé avec votre secret `whsec_…` sur `t + "." + corps brut`. Vérifiez-la toujours, et refusez un horodatage de plus de 5 minutes.',
        },
        {
          title: 'Réponse et nouveaux essais',
          text: 'Répondez `2xx` en moins de 10 s. Sinon Stockily réessaie après 1 min, 5 min, 30 min, 2 h, 6 h, 12 h et 24 h. Après 10 événements perdus de suite, le webhook est désactivé et vous êtes prévenu par e-mail.',
        },
        {
          title: 'Sécurité',
          text: 'HTTPS public uniquement (pas d’adresse interne), aucune redirection suivie. Vous ne recevez que ce que votre rôle permet de voir, sur vos sites. Un même événement peut arriver deux fois : dédupliquez sur `id`.',
        },
      ],
      events: WEBHOOK_EVENTS.map((e) => ({ key: e.key, group: e.group, label: e.label })),
      samples: [
        { label: 'Node.js', code: VERIFY_NODE },
        { label: 'PHP', code: VERIFY_PHP },
      ],
    },
  };
}
