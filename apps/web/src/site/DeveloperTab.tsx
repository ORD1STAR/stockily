import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, ApiKeyView, developerApi, DeveloperOverview, DEVELOPER_API_BASE } from '../lib/api';
import { useAuth } from '../lib/auth-context';
import { useConfirm } from '../lib/ConfirmDialog';
import { Icon } from '../lib/Icon';
import { toast } from '../lib/toast';
import { WebhooksCard } from './WebhooksCard';
import './DeveloperTab.css';

// Espace client > Développeurs: API keys (max 5 per user, all or specific
// permissions) and the reference of the developer API. The secret is shown
// once, right after creation, and is never retrievable again.

const LIFETIMES: { days: number | null; label: string }[] = [
  { days: 7, label: '7 jours' },
  { days: 30, label: '30 jours' },
  { days: 90, label: '90 jours (recommandé)' },
  { days: 180, label: '6 mois' },
  { days: 365, label: '1 an' },
  { days: null, label: 'Jamais (déconseillé)' },
];

const STATUS: Record<ApiKeyView['status'], string> = { active: 'Active', expired: 'Expirée', revoked: 'Révoquée' };

const fmtDate = (d: string | null) => (d ? new Date(d).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
const fmtDateTime = (d: string | null) =>
  d ? new Date(d).toLocaleString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Jamais utilisée';

function errorText(err: unknown, fallback: string) {
  return err instanceof ApiError ? err.message : fallback;
}

export function DeveloperTab() {
  const { accessToken } = useAuth();
  const confirm = useConfirm();
  const [data, setData] = useState<DeveloperOverview | null>(null);
  const [orgKeys, setOrgKeys] = useState<ApiKeyView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ key: ApiKeyView; secret: string } | null>(null);
  const [view, setView] = useState<'mine' | 'org'>('mine');

  const load = useCallback(async () => {
    if (!accessToken) return;
    try {
      const d = await developerApi.overview(accessToken);
      setData(d);
      setError(null);
      if (d.canManageOrgKeys) setOrgKeys(await developerApi.orgKeys(accessToken));
    } catch (err) {
      setError(errorText(err, 'Impossible de charger vos clés API.'));
    }
  }, [accessToken]);
  useEffect(() => {
    load();
  }, [load]);

  async function revoke(k: ApiKeyView) {
    if (!accessToken) return;
    const ok = await confirm({
      title: `Révoquer « ${k.name} » ?`,
      message: (
        <>
          La clé <code>{k.display}</code> cessera immédiatement de fonctionner. Les applications qui l’utilisent recevront une erreur 401. Cette action
          est définitive.
        </>
      ),
      confirmLabel: 'Révoquer la clé',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await developerApi.revoke(accessToken, k.id);
      toast.success('Clé révoquée');
      await load();
    } catch (err) {
      toast.error(errorText(err, 'Révocation impossible.'));
    }
  }

  const visibleKeys = view === 'org' && orgKeys ? orgKeys : (data?.keys ?? []);
  const atLimit = !!data && data.activeKeys >= data.maxKeys;

  return (
    <div className="dev">
      <div className="acct-panel-head">
        <div>
          <h2>Développeurs</h2>
          <p>Connectez Stockily à votre site e-commerce, votre ERP ou vos outils : lisez vos produits et stocks, créez et suivez des commandes, livrez et facturez par API, et recevez les changements en direct par webhook.</p>
        </div>
      </div>

      {error && <div className="error-banner">{error}</div>}

      <section className="acct-card dev-keys">
        <div className="acct-card-head">
          <h3>
            Clés API{' '}
            {data && (
              <span className={`dev-count${atLimit ? ' is-full' : ''}`}>
                {data.activeKeys} / {data.maxKeys} actives
              </span>
            )}
          </h3>
          <button type="button" className="btn-primary" disabled={!data || atLimit} onClick={() => setCreating(true)} title={atLimit ? 'Révoquez une clé pour en créer une nouvelle' : undefined}>
            <Icon name="plus" size={16} /> Créer une clé
          </button>
        </div>

        {data?.canManageOrgKeys && (
          <div className="dev-switch" role="tablist" aria-label="Clés affichées">
            <button type="button" role="tab" aria-selected={view === 'mine'} className={view === 'mine' ? 'is-on' : ''} onClick={() => setView('mine')}>
              Mes clés
            </button>
            <button type="button" role="tab" aria-selected={view === 'org'} className={view === 'org' ? 'is-on' : ''} onClick={() => setView('org')}>
              Toute l’organisation ({orgKeys?.filter((k) => k.status === 'active').length ?? 0})
            </button>
          </div>
        )}

        {!data ? (
          !error && (
            <div className="page-loader" style={{ minHeight: 160 }}>
              <span className="spinner" /> Chargement…
            </div>
          )
        ) : visibleKeys.length === 0 ? (
          <div className="acct-empty">
            <Icon name="key" size={22} />
            Aucune clé API pour le moment.
          </div>
        ) : (
          <ul className="dev-key-list">
            {visibleKeys.map((k) => (
              <li key={k.id} className={`dev-key is-${k.status}`}>
                <div className="dev-key-main">
                  <div className="dev-key-title">
                    <b>{k.name}</b>
                    <span className={`dev-status is-${k.status}`}>{STATUS[k.status]}</span>
                    {k.owner && <span className="dev-owner">{k.owner.name}</span>}
                  </div>
                  <code className="dev-key-display">{k.display}</code>
                  <div className="dev-scopes">
                    {k.scopes.includes('*') ? (
                      <span className="dev-scope is-all">Toutes les permissions</span>
                    ) : (
                      k.scopes.map((s) => (
                        <span key={s} className="dev-scope">
                          {s}
                        </span>
                      ))
                    )}
                  </div>
                  <div className="dev-key-meta">
                    <span>Créée le {fmtDate(k.createdAt)}</span>
                    <span>{k.expiresAt ? `${k.status === 'expired' ? 'Expirée' : 'Expire'} le ${fmtDate(k.expiresAt)}` : 'Sans expiration'}</span>
                    <span>
                      Dernière utilisation : {fmtDateTime(k.lastUsedAt)}
                      {k.lastUsedIp ? ` (${k.lastUsedIp})` : ''}
                    </span>
                    {k.allowedIps.length > 0 && <span>IP autorisées : {k.allowedIps.join(', ')}</span>}
                  </div>
                </div>
                {k.status === 'active' && (
                  <button type="button" className="btn-secondary dev-revoke" onClick={() => revoke(k)}>
                    Révoquer
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        <p className="form-hint dev-hint">
          <Icon name="shield" size={14} /> Une clé agit en votre nom : elle ne peut jamais faire plus que ce que votre rôle permet, et cesse de fonctionner si
          votre compte est désactivé. Gardez-la côté serveur (jamais dans une page web ou une application mobile publiée).
        </p>
      </section>

      <WebhooksCard />

      {data && <ApiDocs rateLimit={data.rateLimit} />}

      {creating && data && (
        <CreateKeyModal
          data={data}
          onClose={() => setCreating(false)}
          onCreated={(res) => {
            setCreating(false);
            setCreated(res);
            void load();
          }}
        />
      )}
      {created && <SecretModal created={created} onClose={() => setCreated(null)} />}
    </div>
  );
}

// ───────────────────────── creation ─────────────────────────

function CreateKeyModal({ data, onClose, onCreated }: { data: DeveloperOverview; onClose: () => void; onCreated: (r: { key: ApiKeyView; secret: string }) => void }) {
  const { accessToken } = useAuth();
  const [name, setName] = useState('');
  const [mode, setMode] = useState<'all' | 'custom'>('custom');
  const [scopes, setScopes] = useState<Set<string>>(new Set());
  const [lifetime, setLifetime] = useState<number | null>(90);
  const [ips, setIps] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const groups = useMemo(() => {
    const m = new Map<string, DeveloperOverview['scopes']>();
    for (const s of data.scopes) m.set(s.group, [...(m.get(s.group) ?? []), s]);
    return [...m.entries()];
  }, [data.scopes]);

  const toggle = (k: string) =>
    setScopes((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });

  const chosen = mode === 'all' ? ['*'] : [...scopes];
  const blocked = mode === 'all' ? data.scopes.filter((s) => !s.allowedByRole) : data.scopes.filter((s) => scopes.has(s.key) && !s.allowedByRole);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!accessToken) return;
    setError(null);
    if (!name.trim()) return setError('Donnez un nom à la clé (ex. « Boutique en ligne »).');
    if (chosen.length === 0) return setError('Choisissez au moins une permission.');
    setBusy(true);
    try {
      const allowedIps = ips
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await developerApi.create(accessToken, { name: name.trim(), scopes: chosen, expiresInDays: lifetime, allowedIps, password });
      setPassword('');
      onCreated(res);
    } catch (err) {
      setError(errorText(err, 'Création impossible.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop open" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <form className="modal wide dev-modal" role="dialog" aria-modal="true" aria-labelledby="dev-create-title" onSubmit={submit}>
        <div className="modal-header">
          <div className="modal-header-titles">
            <h3 id="dev-create-title">Nouvelle clé API</h3>
            <p className="modal-sub">Donnez à la clé uniquement les permissions dont votre intégration a besoin.</p>
          </div>
          <button type="button" className="modal-close-btn" onClick={onClose} aria-label="Fermer" disabled={busy}>
            <Icon name="x" size={18} />
          </button>
        </div>
        <div className="modal-body dev-modal-body">
          {error && <div className="error-banner">{error}</div>}
          <div className="field-row">
            <label htmlFor="dev-name">Nom de la clé</label>
            <input id="dev-name" value={name} maxLength={60} autoFocus placeholder="Ex. Boutique en ligne, ERP comptable…" onChange={(e) => setName(e.target.value)} />
          </div>

          <fieldset className="dev-fieldset">
            <legend>Permissions</legend>
            <div className="dev-mode">
              <label className={mode === 'custom' ? 'is-on' : ''}>
                <input type="radio" name="dev-mode" checked={mode === 'custom'} onChange={() => setMode('custom')} />
                <span>
                  <b>Permissions spécifiques</b>
                  <small>Recommandé : seulement ce qui est nécessaire.</small>
                </span>
              </label>
              <label className={mode === 'all' ? 'is-on' : ''}>
                <input type="radio" name="dev-mode" checked={mode === 'all'} onChange={() => setMode('all')} />
                <span>
                  <b>Toutes les permissions</b>
                  <small>Y compris celles ajoutées plus tard.</small>
                </span>
              </label>
            </div>
            {mode === 'custom' && (
              <div className="dev-scope-groups">
                {groups.map(([group, list]) => (
                  <div key={group} className="dev-scope-group">
                    <h4>{group}</h4>
                    {list.map((s) => (
                      <label key={s.key} className={`dev-scope-opt${s.allowedByRole ? '' : ' is-blocked'}`}>
                        <input type="checkbox" checked={scopes.has(s.key)} onChange={() => toggle(s.key)} />
                        <span>
                          <code>{s.key}</code> {s.label}
                          {!s.allowedByRole && <small>Votre rôle ne le permet pas : la clé sera refusée pour cette action.</small>}
                        </span>
                      </label>
                    ))}
                  </div>
                ))}
              </div>
            )}
            {mode === 'all' && blocked.length > 0 && (
              <p className="form-hint">
                Votre rôle ne couvre pas : {blocked.map((s) => s.key).join(', ')}. La clé sera refusée pour ces actions tant que votre rôle ne change pas.
              </p>
            )}
          </fieldset>

          <div className="acct-form-grid">
            <div className="field-row">
              <label htmlFor="dev-life">Expiration</label>
              <select id="dev-life" value={lifetime ?? ''} onChange={(e) => setLifetime(e.target.value ? Number(e.target.value) : null)}>
                {LIFETIMES.map((l) => (
                  <option key={l.label} value={l.days ?? ''}>
                    {l.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field-row">
              <label htmlFor="dev-ips">Adresses IP autorisées (facultatif)</label>
              <input id="dev-ips" value={ips} placeholder="Ex. 41.111.22.33, 10.0.0.0/8" onChange={(e) => setIps(e.target.value)} />
            </div>
          </div>
          <p className="form-hint">Vide = toutes les adresses. Restreindre aux IP de votre serveur protège la clé même si elle fuite.</p>

          <div className="field-row dev-password">
            <label htmlFor="dev-pw">Confirmez avec votre mot de passe</label>
            <input id="dev-pw" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>
            Annuler
          </button>
          <button type="submit" className="btn-primary" disabled={busy || !password || !name.trim() || chosen.length === 0}>
            {busy ? 'Création…' : 'Créer la clé'}
          </button>
        </div>
      </form>
    </div>
  );
}

function SecretModal({ created, onClose }: { created: { key: ApiKeyView; secret: string }; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(created.secret);
      setCopied(true);
      toast.success('Clé copiée');
    } catch {
      toast.error('Copie impossible : sélectionnez la clé et copiez-la à la main.');
    }
  }
  return (
    <div className="modal-backdrop open">
      <div className="modal dev-modal" role="dialog" aria-modal="true" aria-labelledby="dev-secret-title">
        <div className="modal-header">
          <div className="modal-header-titles">
            <h3 id="dev-secret-title">Votre clé « {created.key.name} »</h3>
            <p className="modal-sub">Copiez-la maintenant : pour votre sécurité, elle ne sera plus jamais affichée.</p>
          </div>
        </div>
        <div className="modal-body dev-modal-body">
          <div className="dev-secret">
            <code aria-label="Clé API">{created.secret}</code>
            <button type="button" className="btn-secondary" onClick={copy}>
              <Icon name={copied ? 'check' : 'copy'} size={15} /> {copied ? 'Copiée' : 'Copier'}
            </button>
          </div>
          <div className="bl-note is-warn">
            <Icon name="alert" size={16} /> Conservez-la dans un gestionnaire de secrets ou une variable d’environnement de votre serveur. Ne la collez jamais
            dans un e-mail, un ticket ou du code publié. En cas de doute, révoquez-la et créez-en une autre.
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-primary" onClick={onClose}>
            J’ai copié ma clé
          </button>
        </div>
      </div>
    </div>
  );
}

// ───────────────────────── documentation ─────────────────────────

interface Endpoint {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  scope: string;
  desc: string;
  params?: string;
  body?: string;
}

const ENDPOINTS: { group: string; items: Endpoint[] }[] = [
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
        params: 'kind (order, quote), status (draft, confirmed, partially_delivered, delivered, partially_invoiced, invoiced, cancelled ; plusieurs séparés par des virgules), siteId, customerId, number, createdFrom, createdTo, page, limit',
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

function ApiDocs({ rateLimit }: { rateLimit: { requests: number; perSeconds: number } }) {
  const [open, setOpen] = useState<string | null>(null);
  const curl = `curl ${DEVELOPER_API_BASE}/products?limit=10 \\\n  -H "Authorization: Bearer stk_live_VOTRE_CLE"`;
  const create = `curl -X POST ${DEVELOPER_API_BASE}/orders \\\n  -H "Authorization: Bearer stk_live_VOTRE_CLE" \\\n  -H "Content-Type: application/json" \\\n  -H "Idempotency-Key: commande-web-1001" \\\n  -d '{"siteId":"…","customerId":"…","lines":[{"sku":"HUILE-5L","quantity":4}]}'`;
  return (
    <section className="acct-card dev-docs" id="documentation">
      <h3>
        <Icon name="code" size={17} /> Documentation de l’API
      </h3>

      <div className="dev-doc-grid">
        <div>
          <h4>Adresse</h4>
          <code className="dev-inline">{DEVELOPER_API_BASE}</code>
          <p>JSON en entrée et en sortie, HTTPS uniquement. Montants en DZD, dates ISO 8601.</p>
        </div>
        <div>
          <h4>Authentification</h4>
          <p>
            En-tête <code>Authorization: Bearer stk_live_…</code> (ou <code>X-Api-Key</code>). Chaque appel vérifie la permission de la clé <b>et</b> le rôle
            actuel de son propriétaire, ses sites et les modules de l’organisation.
          </p>
        </div>
        <div>
          <h4>Limite</h4>
          <p>
            {rateLimit.requests} requêtes / {rateLimit.perSeconds} s par clé. En-têtes <code>X-RateLimit-Remaining</code> et <code>X-RateLimit-Reset</code>{' '}
            ; au-delà : <code>429</code> avec <code>Retry-After</code>.
          </p>
        </div>
        <div>
          <h4>Pagination</h4>
          <p>
            <code>?page=1&amp;limit=50</code> (100 max). Réponse : <code>{'{ data: [...], pagination: { page, limit, total, totalPages } }'}</code>.
          </p>
        </div>
        <div>
          <h4>Idempotence</h4>
          <p>
            Envoyez <code>Idempotency-Key: &lt;votre id unique&gt;</code> sur un POST : en cas de nouvel essai (coupure réseau), la même réponse est renvoyée
            pendant 24 h au lieu de créer un doublon.
          </p>
        </div>
        <div>
          <h4>Erreurs</h4>
          <p>
            <code>{'{ statusCode, error, message }'}</code> : 400 données invalides, 401 clé absente / invalide / révoquée / expirée, 402 module non actif, 403
            permission ou IP refusée, 404 introuvable, 409 conflit, 429 limite atteinte.
          </p>
        </div>
      </div>

      <h4>Exemples</h4>
      <pre className="dev-code">{curl}</pre>
      <pre className="dev-code">{create}</pre>

      <h4>Points d’accès</h4>
      <div className="dev-endpoints">
        {ENDPOINTS.map((g) => (
          <div key={g.group} className="dev-ep-group">
            <h5>{g.group}</h5>
            {g.items.map((e) => {
              const id = `${e.method} ${e.path}`;
              const expandable = !!(e.params || e.body);
              const isOpen = open === id;
              return (
                <div key={id} className={`dev-ep${isOpen ? ' is-open' : ''}`}>
                  <button type="button" className="dev-ep-row" onClick={() => expandable && setOpen(isOpen ? null : id)} aria-expanded={expandable ? isOpen : undefined} disabled={!expandable}>
                    <span className={`dev-method is-${e.method.toLowerCase()}`}>{e.method}</span>
                    <code className="dev-path">/v1{e.path}</code>
                    <span className="dev-ep-desc">{e.desc}</span>
                    <span className="dev-scope">{e.scope}</span>
                    {expandable && <Icon name="chevronDown" size={15} />}
                  </button>
                  {isOpen && (
                    <div className="dev-ep-detail">
                      {e.params && (
                        <p>
                          <b>Paramètres :</b> {e.params}
                        </p>
                      )}
                      {e.body && <pre className="dev-code">{e.body}</pre>}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </section>
  );
}
