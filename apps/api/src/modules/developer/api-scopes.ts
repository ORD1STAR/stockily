// What a developer API key may be allowed to do. A scope is only the key's
// own ceiling: every request is ALSO checked against the owner's current
// roles and the organization's active modules (the normal guard chain), so
// ticking a scope never grants an action the user doesn't already have.
//
// `requires` lists the role actions a scope maps onto. It drives the
// "votre rôle ne le permet pas" hint in Espace client > Développeurs; the
// real enforcement is the @RequiresPermission on each /v1 route.

export interface ApiScope {
  key: string;
  label: string;
  group: string;
  requires: { module: string; action: string }[];
}

export const API_SCOPES: ApiScope[] = [
  { key: 'sites:read', group: 'Sites', label: 'Lire la liste des sites (dépôts, magasins)', requires: [{ module: 'sites', action: 'sites.site.read' }] },
  { key: 'products:read', group: 'Produits', label: 'Lire les produits, familles et stocks par site', requires: [{ module: 'stock', action: 'stock.product.read' }] },
  { key: 'customers:read', group: 'Clients', label: 'Lire les clients', requires: [{ module: 'invoicing', action: 'invoicing.partner.read' }] },
  { key: 'customers:write', group: 'Clients', label: 'Créer des clients', requires: [{ module: 'invoicing', action: 'invoicing.partner.write' }] },
  {
    key: 'orders:read',
    group: 'Commandes',
    label: 'Lire et suivre les commandes, devis et livraisons (PDF compris)',
    requires: [{ module: 'sales', action: 'sales.order.read' }],
  },
  {
    key: 'orders:write',
    group: 'Commandes',
    label: 'Créer, confirmer et annuler des commandes et devis',
    requires: [
      { module: 'sales', action: 'sales.order.create' },
      { module: 'sales', action: 'sales.order.update' },
    ],
  },
  { key: 'orders:delete', group: 'Commandes', label: 'Supprimer des commandes et devis', requires: [{ module: 'sales', action: 'sales.order.delete' }] },
  {
    key: 'deliveries:write',
    group: 'Livraisons',
    label: 'Livrer une commande (bon de livraison) et annuler une livraison',
    requires: [
      { module: 'sales', action: 'sales.order.update' },
      { module: 'sales', action: 'sales.order.cancel' },
    ],
  },
  { key: 'invoices:read', group: 'Factures', label: 'Lire les factures clients et télécharger leur PDF', requires: [{ module: 'invoicing', action: 'invoicing.invoice.read' }] },
  {
    key: 'invoices:write',
    group: 'Factures',
    label: 'Facturer une commande ou ses livraisons',
    requires: [
      { module: 'sales', action: 'sales.invoice.create' },
      { module: 'invoicing', action: 'invoicing.invoice.create' },
    ],
  },
];

/** Stored on a key that has every scope (present and future). */
export const ALL_SCOPES = '*';

export const SCOPE_KEYS = new Set(API_SCOPES.map((s) => s.key));

export function keyHasScope(keyScopes: readonly string[], scope: string): boolean {
  return keyScopes.includes(ALL_SCOPES) || keyScopes.includes(scope);
}

/** Per-key request budget (single API instance, in memory). */
export const API_RATE_LIMIT = { limit: 120, windowMs: 60_000 };

/** Maximum number of usable (not revoked, not expired) keys per user. */
export const MAX_KEYS_PER_USER = 5;
