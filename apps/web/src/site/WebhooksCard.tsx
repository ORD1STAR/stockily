import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, WebhookDeliveryView, WebhookEndpointView, webhooksApi, WebhooksOverview } from '../lib/api';
import { useAuth } from '../lib/auth-context';
import { useConfirm } from '../lib/ConfirmDialog';
import { Icon } from '../lib/Icon';
import { toast } from '../lib/toast';

// Espace client > Développeurs > Webhooks: Stockily calls the customer's
// server when an order, delivery or invoice changes. Max 5 per user; the
// signing secret is shown once (creation / rotation).

const DELIVERY_STATUS: Record<WebhookDeliveryView['status'], string> = { pending: 'En attente', success: 'Reçu', failed: 'Échec', cancelled: 'Annulé' };

const fmtDateTime = (d: string | null) =>
  d ? new Date(d).toLocaleString('fr-FR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';

function errorText(err: unknown, fallback: string) {
  return err instanceof ApiError ? err.message : fallback;
}

export function WebhooksCard() {
  const { accessToken } = useAuth();
  const confirm = useConfirm();
  const [data, setData] = useState<WebhooksOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<WebhookEndpointView | 'new' | null>(null);
  const [secret, setSecret] = useState<{ title: string; secret: string } | null>(null);
  const [rotating, setRotating] = useState<WebhookEndpointView | null>(null);
  const [history, setHistory] = useState<WebhookEndpointView | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!accessToken) return;
    try {
      setData(await webhooksApi.overview(accessToken));
      setError(null);
    } catch (err) {
      setError(errorText(err, 'Impossible de charger vos webhooks.'));
    }
  }, [accessToken]);
  useEffect(() => {
    load();
  }, [load]);

  async function test(w: WebhookEndpointView) {
    if (!accessToken) return;
    setBusyId(w.id);
    try {
      const d = await webhooksApi.test(accessToken, w.id);
      if (d.status === 'success') toast.success(`Test reçu (HTTP ${d.lastStatusCode})`);
      else toast.error(`Test non reçu : ${d.lastError ?? `HTTP ${d.lastStatusCode}`}`);
    } catch (err) {
      toast.error(errorText(err, 'Test impossible.'));
    } finally {
      setBusyId(null);
    }
  }

  async function toggle(w: WebhookEndpointView) {
    if (!accessToken) return;
    setBusyId(w.id);
    try {
      await webhooksApi.update(accessToken, w.id, { enabled: !w.enabled });
      toast.success(w.enabled ? 'Webhook désactivé' : 'Webhook réactivé');
      await load();
    } catch (err) {
      toast.error(errorText(err, 'Modification impossible.'));
    } finally {
      setBusyId(null);
    }
  }

  async function remove(w: WebhookEndpointView) {
    if (!accessToken) return;
    const ok = await confirm({
      title: 'Supprimer ce webhook ?',
      message: (
        <>
          <code>{w.url}</code> ne recevra plus aucun événement, et l’historique de ses envois sera effacé.
        </>
      ),
      confirmLabel: 'Supprimer',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await webhooksApi.remove(accessToken, w.id);
      toast.success('Webhook supprimé');
      await load();
    } catch (err) {
      toast.error(errorText(err, 'Suppression impossible.'));
    }
  }

  const atLimit = !!data && data.endpoints.length >= data.maxEndpoints;

  return (
    <section className="acct-card dev-webhooks">
      <div className="acct-card-head">
        <h3>
          Webhooks{' '}
          {data && (
            <span className={`dev-count${atLimit ? ' is-full' : ''}`}>
              {data.endpoints.length} / {data.maxEndpoints}
            </span>
          )}
        </h3>
        <button type="button" className="btn-primary" disabled={!data || atLimit} onClick={() => setEditing('new')} title={atLimit ? 'Supprimez un webhook pour en ajouter un autre' : undefined}>
          <Icon name="plus" size={16} /> Ajouter un webhook
        </button>
      </div>
      <p className="form-hint dev-wh-intro">
        Stockily appelle votre serveur (POST HTTPS) dès qu’une commande, une livraison ou une facture change, au lieu que votre intégration interroge l’API en
        boucle.
      </p>

      {error && <div className="error-banner">{error}</div>}

      {!data ? (
        !error && (
          <div className="page-loader" style={{ minHeight: 120 }}>
            <span className="spinner" /> Chargement…
          </div>
        )
      ) : data.endpoints.length === 0 ? (
        <div className="acct-empty">
          <Icon name="refresh" size={22} />
          Aucun webhook pour le moment.
        </div>
      ) : (
        <ul className="dev-key-list">
          {data.endpoints.map((w) => (
            <li key={w.id} className={`dev-key${w.enabled ? '' : ' is-revoked'}`}>
              <div className="dev-key-main">
                <div className="dev-key-title">
                  <code className="dev-wh-url">{w.url}</code>
                  <span className={`dev-status ${w.enabled ? 'is-active' : 'is-revoked'}`}>{w.enabled ? 'Actif' : 'Désactivé'}</span>
                </div>
                {w.description && <span className="dev-wh-desc">{w.description}</span>}
                {w.disabledReason && <span className="dev-wh-warn">{w.disabledReason}</span>}
                <div className="dev-scopes">
                  {w.events.map((e) => (
                    <span key={e} className="dev-scope">
                      {e}
                    </span>
                  ))}
                </div>
                <div className="dev-key-meta">
                  <span>Secret : {w.secretHint}</span>
                  <span>
                    Dernier envoi :{' '}
                    {w.lastDelivery
                      ? `${DELIVERY_STATUS[w.lastDelivery.status as WebhookDeliveryView['status']] ?? w.lastDelivery.status} le ${fmtDateTime(w.lastDelivery.createdAt)}`
                      : 'aucun'}
                  </span>
                  {w.consecutiveFailures > 0 && <span className="dev-wh-warn">{w.consecutiveFailures} envoi(s) en échec de suite</span>}
                </div>
              </div>
              <div className="dev-wh-actions">
                <button type="button" className="btn-secondary" onClick={() => test(w)} disabled={busyId === w.id}>
                  Tester
                </button>
                <button type="button" className="btn-secondary" onClick={() => setHistory(w)}>
                  Envois
                </button>
                <button type="button" className="btn-secondary" onClick={() => setEditing(w)}>
                  Modifier
                </button>
                <button type="button" className="btn-secondary" onClick={() => toggle(w)} disabled={busyId === w.id}>
                  {w.enabled ? 'Désactiver' : 'Réactiver'}
                </button>
                <button type="button" className="btn-secondary" onClick={() => setRotating(w)}>
                  Nouveau secret
                </button>
                <button type="button" className="btn-secondary dev-wh-danger" onClick={() => remove(w)}>
                  Supprimer
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <WebhookDocs />

      {editing && data && (
        <WebhookModal
          data={data}
          endpoint={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(s) => {
            setEditing(null);
            if (s) setSecret({ title: 'Secret de signature du webhook', secret: s });
            void load();
          }}
        />
      )}
      {rotating && (
        <RotateModal
          endpoint={rotating}
          onClose={() => setRotating(null)}
          onDone={(s) => {
            setRotating(null);
            setSecret({ title: 'Nouveau secret de signature', secret: s });
            void load();
          }}
        />
      )}
      {secret && <WebhookSecretModal title={secret.title} secret={secret.secret} onClose={() => setSecret(null)} />}
      {history && <DeliveriesModal endpoint={history} onClose={() => setHistory(null)} />}
    </section>
  );
}

function WebhookModal({
  data,
  endpoint,
  onClose,
  onSaved,
}: {
  data: WebhooksOverview;
  endpoint: WebhookEndpointView | null;
  onClose: () => void;
  onSaved: (secret: string | null) => void;
}) {
  const { accessToken } = useAuth();
  const [url, setUrl] = useState(endpoint?.url ?? 'https://');
  const [description, setDescription] = useState(endpoint?.description ?? '');
  const [events, setEvents] = useState<Set<string>>(new Set(endpoint?.events ?? ['order.created', 'order.updated']));
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const groups = useMemo(() => {
    const m = new Map<string, WebhooksOverview['events']>();
    for (const e of data.events) m.set(e.group, [...(m.get(e.group) ?? []), e]);
    return [...m.entries()];
  }, [data.events]);

  function toggle(k: string) {
    setEvents((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!accessToken) return;
    setBusy(true);
    setError(null);
    try {
      if (endpoint) {
        await webhooksApi.update(accessToken, endpoint.id, { url: url.trim(), description: description.trim(), events: [...events] });
        toast.success('Webhook modifié');
        onSaved(null);
      } else {
        const res = await webhooksApi.create(accessToken, { url: url.trim(), description: description.trim() || undefined, events: [...events], password });
        onSaved(res.secret);
      }
    } catch (err) {
      setError(errorText(err, 'Enregistrement impossible.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop open" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <form className="modal wide dev-modal" role="dialog" aria-modal="true" aria-labelledby="wh-title" onSubmit={submit}>
        <div className="modal-header">
          <div className="modal-header-titles">
            <h3 id="wh-title">{endpoint ? 'Modifier le webhook' : 'Nouveau webhook'}</h3>
            <p className="modal-sub">Choisissez l’adresse de votre serveur et les événements à recevoir.</p>
          </div>
          <button type="button" className="modal-close-btn" onClick={onClose} aria-label="Fermer" disabled={busy}>
            <Icon name="x" size={18} />
          </button>
        </div>
        <div className="modal-body dev-modal-body">
          {error && <div className="error-banner">{error}</div>}
          <div className="field-row">
            <label htmlFor="wh-url">URL de réception (HTTPS)</label>
            <input id="wh-url" type="url" inputMode="url" value={url} maxLength={2048} autoFocus placeholder="https://votre-site.dz/webhooks/stockily" onChange={(e) => setUrl(e.target.value)} />
          </div>
          <div className="field-row">
            <label htmlFor="wh-desc">Description (facultatif)</label>
            <input id="wh-desc" value={description} maxLength={120} placeholder="Ex. Boutique en ligne" onChange={(e) => setDescription(e.target.value)} />
          </div>
          <fieldset className="dev-fieldset">
            <legend>Événements</legend>
            <div className="dev-scope-groups">
              {groups.map(([group, list]) => (
                <div key={group} className="dev-scope-group">
                  <h4>{group}</h4>
                  {list.map((ev) => (
                    <label key={ev.key} className={`dev-scope-opt${ev.allowed ? '' : ' is-blocked'}`}>
                      <input type="checkbox" checked={events.has(ev.key)} onChange={() => toggle(ev.key)} />
                      <span>
                        <code>{ev.key}</code> {ev.label}
                        {!ev.allowed && <small>Votre rôle ou vos modules ne le permettent pas : rien ne sera envoyé.</small>}
                      </span>
                    </label>
                  ))}
                </div>
              ))}
            </div>
          </fieldset>
          {!endpoint && (
            <div className="field-row dev-password">
              <label htmlFor="wh-pw">Confirmez avec votre mot de passe</label>
              <input id="wh-pw" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
          )}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>
            Annuler
          </button>
          <button type="submit" className="btn-primary" disabled={busy || events.size === 0 || !url.trim() || (!endpoint && !password)}>
            {busy ? 'Enregistrement…' : endpoint ? 'Enregistrer' : 'Ajouter le webhook'}
          </button>
        </div>
      </form>
    </div>
  );
}

function RotateModal({ endpoint, onClose, onDone }: { endpoint: WebhookEndpointView; onClose: () => void; onDone: (secret: string) => void }) {
  const { accessToken } = useAuth();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!accessToken) return;
    setBusy(true);
    setError(null);
    try {
      onDone((await webhooksApi.rotate(accessToken, endpoint.id, password)).secret);
    } catch (err) {
      setError(errorText(err, 'Impossible de générer un nouveau secret.'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="modal-backdrop open" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <form className="modal dev-modal" role="dialog" aria-modal="true" aria-labelledby="wh-rot-title" onSubmit={submit}>
        <div className="modal-header">
          <div className="modal-header-titles">
            <h3 id="wh-rot-title">Nouveau secret de signature</h3>
            <p className="modal-sub">L’ancien secret cesse de signer immédiatement : mettez à jour votre serveur juste après.</p>
          </div>
          <button type="button" className="modal-close-btn" onClick={onClose} aria-label="Fermer" disabled={busy}>
            <Icon name="x" size={18} />
          </button>
        </div>
        <div className="modal-body dev-modal-body">
          {error && <div className="error-banner">{error}</div>}
          <div className="field-row">
            <label htmlFor="wh-rot-pw">Confirmez avec votre mot de passe</label>
            <input id="wh-rot-pw" type="password" autoComplete="current-password" autoFocus required value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>
            Annuler
          </button>
          <button type="submit" className="btn-primary" disabled={busy || !password}>
            {busy ? 'Génération…' : 'Générer'}
          </button>
        </div>
      </form>
    </div>
  );
}

function WebhookSecretModal({ title, secret, onClose }: { title: string; secret: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      toast.success('Secret copié');
    } catch {
      toast.error('Copie impossible : sélectionnez le secret et copiez-le à la main.');
    }
  }
  return (
    <div className="modal-backdrop open">
      <div className="modal dev-modal" role="dialog" aria-modal="true" aria-labelledby="wh-secret-title">
        <div className="modal-header">
          <div className="modal-header-titles">
            <h3 id="wh-secret-title">{title}</h3>
            <p className="modal-sub">Copiez-le maintenant : il ne sera plus jamais affiché. Votre serveur s’en sert pour vérifier que l’appel vient bien de Stockily.</p>
          </div>
        </div>
        <div className="modal-body dev-modal-body">
          <div className="dev-secret">
            <code aria-label="Secret de signature">{secret}</code>
            <button type="button" className="btn-secondary" onClick={copy}>
              <Icon name={copied ? 'check' : 'copy'} size={15} /> {copied ? 'Copié' : 'Copier'}
            </button>
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-primary" onClick={onClose}>
            J’ai copié le secret
          </button>
        </div>
      </div>
    </div>
  );
}

function DeliveriesModal({ endpoint, onClose }: { endpoint: WebhookEndpointView; onClose: () => void }) {
  const { accessToken } = useAuth();
  const [rows, setRows] = useState<WebhookDeliveryView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!accessToken) return;
    try {
      setRows(await webhooksApi.deliveries(accessToken, endpoint.id));
      setError(null);
    } catch (err) {
      setError(errorText(err, 'Impossible de charger les envois.'));
    }
  }, [accessToken, endpoint.id]);
  useEffect(() => {
    load();
  }, [load]);

  async function retry(d: WebhookDeliveryView) {
    if (!accessToken) return;
    setBusy(d.id);
    try {
      const r = await webhooksApi.retry(accessToken, d.id);
      if (r.status === 'success') toast.success('Renvoyé et reçu');
      else toast.error(`Renvoi non reçu : ${r.lastError ?? `HTTP ${r.lastStatusCode}`}`);
      await load();
    } catch (err) {
      toast.error(errorText(err, 'Renvoi impossible.'));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="modal-backdrop open" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal wide dev-modal" role="dialog" aria-modal="true" aria-labelledby="wh-hist-title">
        <div className="modal-header">
          <div className="modal-header-titles">
            <h3 id="wh-hist-title">Derniers envois</h3>
            <p className="modal-sub">
              <code>{endpoint.url}</code>
            </p>
          </div>
          <button type="button" className="modal-close-btn" onClick={onClose} aria-label="Fermer">
            <Icon name="x" size={18} />
          </button>
        </div>
        <div className="modal-body dev-modal-body">
          {error && <div className="error-banner">{error}</div>}
          {!rows ? (
            !error && (
              <div className="page-loader" style={{ minHeight: 120 }}>
                <span className="spinner" /> Chargement…
              </div>
            )
          ) : rows.length === 0 ? (
            <div className="acct-empty">Aucun envoi pour le moment.</div>
          ) : (
            <ul className="dev-wh-deliveries">
              {rows.map((d) => (
                <li key={d.id} className={`is-${d.status}`}>
                  <div className="dev-wh-delivery-row">
                    <button type="button" className="dev-wh-delivery-main" onClick={() => setOpen(open === d.id ? null : d.id)} aria-expanded={open === d.id}>
                      <span className={`dev-wh-dot is-${d.status}`} aria-hidden />
                      <code>{d.eventType}</code>
                      <span className="dev-wh-when">{fmtDateTime(d.createdAt)}</span>
                      <span className="dev-wh-result">
                        {DELIVERY_STATUS[d.status]}
                        {d.lastStatusCode ? ` · HTTP ${d.lastStatusCode}` : ''}
                        {d.attempts > 1 ? ` · ${d.attempts} essais` : ''}
                      </span>
                    </button>
                    {d.status !== 'success' && d.status !== 'pending' && (
                      <button type="button" className="btn-secondary dev-revoke" disabled={busy === d.id} onClick={() => retry(d)}>
                        Renvoyer
                      </button>
                    )}
                  </div>
                  {open === d.id && (
                    <div className="dev-wh-detail">
                      {d.lastError && <p className="dev-wh-warn">Erreur : {d.lastError}</p>}
                      {d.status === 'pending' && d.nextAttemptAt && <p>Prochain essai : {fmtDateTime(d.nextAttemptAt)}</p>}
                      <pre className="dev-code">{JSON.stringify(d.payload, null, 2)}</pre>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={() => load()}>
            <Icon name="refresh" size={15} /> Actualiser
          </button>
          <button type="button" className="btn-primary" onClick={onClose}>
            Fermer
          </button>
        </div>
      </div>
    </div>
  );
}

const VERIFY_NODE = `// Node.js / Express : vérifier la signature AVANT de traiter l'événement
import crypto from 'node:crypto';

app.post('/webhooks/stockily', express.raw({ type: 'application/json' }), (req, res) => {
  const header = req.get('Stockily-Signature') ?? '';         // "t=1733490000,v1=5f2b…"
  const { t, v1 } = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  const expected = crypto.createHmac('sha256', process.env.STOCKILY_WEBHOOK_SECRET)
    .update(\`\${t}.\${req.body}\`).digest('hex');
  const ok = v1 && v1.length === expected.length
    && crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(expected))
    && Math.abs(Date.now() / 1000 - Number(t)) < 300;          // refuse les rejeux > 5 min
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

function WebhookDocs() {
  const [lang, setLang] = useState<'node' | 'php'>('node');
  return (
    <details className="dev-wh-docs">
      <summary>Comment recevoir et vérifier les webhooks</summary>
      <div className="dev-doc-grid">
        <div>
          <h4>Requête</h4>
          <p>
            <code>POST</code> JSON vers votre URL, avec les en-têtes <code>Stockily-Event</code>, <code>Stockily-Delivery</code> et{' '}
            <code>Stockily-Signature</code>. Corps : <code>{'{ id, type, createdAt, organizationId, data }'}</code> ; <code>data</code> a le même format que{' '}
            <code>GET /v1/orders/:id</code>, <code>/v1/deliveries/:id</code> ou <code>/v1/invoices/:id</code>.
          </p>
        </div>
        <div>
          <h4>Signature</h4>
          <p>
            <code>t=&lt;horodatage&gt;,v1=&lt;HMAC-SHA256&gt;</code> calculé avec votre secret sur <code>t + "." + corps brut</code>. Vérifiez-la toujours, et
            refusez un horodatage de plus de 5 minutes.
          </p>
        </div>
        <div>
          <h4>Réponse et nouveaux essais</h4>
          <p>
            Répondez <code>2xx</code> en moins de 10 s. Sinon Stockily réessaie après 1 min, 5 min, 30 min, 2 h, 6 h, 12 h et 24 h. Après 10 événements
            perdus de suite, le webhook est désactivé et vous êtes prévenu par e-mail.
          </p>
        </div>
        <div>
          <h4>Sécurité</h4>
          <p>
            HTTPS public uniquement (pas d’adresse interne), aucune redirection suivie. Vous ne recevez que ce que votre rôle permet de voir, sur vos sites. Un
            même événement peut arriver deux fois : dédupliquez sur <code>id</code>.
          </p>
        </div>
      </div>
      <div className="dev-switch" role="tablist" aria-label="Langage de l’exemple">
        <button type="button" role="tab" aria-selected={lang === 'node'} className={lang === 'node' ? 'is-on' : ''} onClick={() => setLang('node')}>
          Node.js
        </button>
        <button type="button" role="tab" aria-selected={lang === 'php'} className={lang === 'php' ? 'is-on' : ''} onClick={() => setLang('php')}>
          PHP
        </button>
      </div>
      <pre className="dev-code">{lang === 'node' ? VERIFY_NODE : VERIFY_PHP}</pre>
    </details>
  );
}
