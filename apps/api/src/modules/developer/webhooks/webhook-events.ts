// Events a webhook endpoint can subscribe to. Like API scopes, an event is
// only ever delivered if the endpoint's owner can read the object right now
// (module active, role grants `action`, object on a site they can see).

export interface WebhookEventDef {
  key: string;
  group: string;
  label: string;
  module: string;
  action: string;
}

export const WEBHOOK_EVENTS: WebhookEventDef[] = [
  { key: 'order.created', group: 'Commandes', label: 'Une commande ou un devis est créé', module: 'sales', action: 'sales.order.read' },
  {
    key: 'order.updated',
    group: 'Commandes',
    label: 'Une commande change (statut, confirmation, annulation, livraison, facturation, ligne supprimée)',
    module: 'sales',
    action: 'sales.order.read',
  },
  { key: 'order.deleted', group: 'Commandes', label: 'Une commande ou un devis est supprimé', module: 'sales', action: 'sales.order.read' },
  { key: 'delivery.created', group: 'Livraisons', label: 'Un bon de livraison est émis', module: 'sales', action: 'sales.order.read' },
  { key: 'delivery.cancelled', group: 'Livraisons', label: 'Un bon de livraison est annulé', module: 'sales', action: 'sales.order.read' },
  { key: 'invoice.created', group: 'Factures', label: 'Une facture client est créée (brouillon ou définitive)', module: 'invoicing', action: 'invoicing.invoice.read' },
  { key: 'invoice.finalized', group: 'Factures', label: 'Une facture client est validée (numérotée)', module: 'invoicing', action: 'invoicing.invoice.read' },
  { key: 'invoice.updated', group: 'Factures', label: 'Une facture change (paiement, annulation)', module: 'invoicing', action: 'invoicing.invoice.read' },
];

export const WEBHOOK_EVENT_KEYS = new Set(WEBHOOK_EVENTS.map((e) => e.key));
export const WEBHOOK_EVENT_BY_KEY = new Map(WEBHOOK_EVENTS.map((e) => [e.key, e]));

export const MAX_WEBHOOKS_PER_USER = 5;
/** Delay before attempt n+1 after a failed attempt n (n = 1..). After the last one, the delivery is failed. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000, 12 * 3_600_000, 24 * 3_600_000];
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
/** An endpoint whose deliveries keep failing for good is switched off (and its owner emailed). */
export const DISABLE_AFTER_FAILED_DELIVERIES = 10;
