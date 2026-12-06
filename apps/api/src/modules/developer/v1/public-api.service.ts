import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { computeThresholdStatus } from '@org/domain-stock';
import { PrismaService } from '../../../prisma/prisma.service';
import { SiteAccessService } from '../../tenancy/services/site-access.service';
import { assertPermission } from '../../tenancy/guards/permission-check';
import { SalesService } from '../../sales/sales.service';
import { TradeService } from '../../trade/trade.service';
import { TradePrintService } from '../../trade/trade-print.service';
import { InvoicingService } from '../../invoicing/invoicing.service';
import { LedgerService } from '../../invoicing/ledger.service';
import type { AuthenticatedApiKey } from '../api-keys.service';
import { API_RATE_LIMIT } from '../api-scopes';
import {
  CreateCustomerV1,
  CreateOrderV1,
  DeliverOrderV1,
  InvoiceOrderV1,
  ListCustomersQuery,
  ListInvoicesQuery,
  ListOrdersQuery,
  ListProductsQuery,
  PageQuery,
} from './public-api.dto';

const n = (v: unknown) => (v == null ? 0 : Number(v));
const r3 = (v: number) => Math.round(v * 1000) / 1000;
const r2 = (v: number) => Math.round(v * 100) / 100;
const EPS = 1e-9;

export interface Caller {
  orgId: string;
  userId: string;
}

function pageOf(q: PageQuery, defaultLimit = 50) {
  const page = q.page ?? 1;
  const limit = q.limit ?? defaultLimit;
  return { page, limit, skip: (page - 1) * limit };
}

function paginated<T>(data: T[], total: number, page: number, limit: number) {
  return { data, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
}

const ORDER_INCLUDE = {
  customer: { select: { id: true, name: true, code: true } },
  site: { select: { id: true, name: true } },
  lines: {
    where: { deletedAt: null },
    include: {
      product: { select: { sku: true } },
      taxRate: { select: { rate: true } },
      invoiceLines: { where: { invoice: { status: 'draft', deletedAt: null } }, select: { quantity: true } },
    },
  },
} satisfies Prisma.SalesOrderInclude;
type OrderRow = Prisma.SalesOrderGetPayload<{ include: typeof ORDER_INCLUDE }>;

/**
 * The developer API (/api/v1). Every method receives the key owner's
 * identity and re-applies the same rules as the app: rows are always scoped
 * to the org (and RLS enforces it again underneath), and to the sites the
 * owner can see — an order, product stock or invoice of a site the user has
 * no role on is reported as not found, exactly like an unknown id.
 *
 * Writes go through the app's own services (SalesService, TradeService,
 * InvoicingService), so stock reservation, numbering, legal checks and
 * audit behave exactly as when the user clicks the same button.
 */
@Injectable()
export class PublicApiService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly siteAccess: SiteAccessService,
    private readonly sales: SalesService,
    private readonly trade: TradeService,
    private readonly tradePrint: TradePrintService,
    private readonly invoicing: InvoicingService,
  ) {}

  // ───────────────────────────── identity ─────────────────────────────

  async me(key: AuthenticatedApiKey) {
    const [org, user] = await Promise.all([
      this.prisma.organization.findUniqueOrThrow({ where: { id: key.orgId }, select: { id: true, name: true } }),
      this.prisma.user.findUniqueOrThrow({ where: { id: key.userId }, select: { id: true, displayName: true, email: true, username: true } }),
    ]);
    return {
      key: { id: key.id, name: key.name, prefix: key.prefix, scopes: key.scopes, expiresAt: key.expiresAt },
      organization: org,
      user: { id: user.id, name: user.displayName ?? user.email ?? user.username },
      rateLimit: { requests: API_RATE_LIMIT.limit, perSeconds: API_RATE_LIMIT.windowMs / 1000 },
    };
  }

  // ───────────────────────────── sites ─────────────────────────────

  /** Sites the caller can see (all of the org's for an org-wide role). */
  private async visibleSites(c: Caller, onlySiteId?: string) {
    const access = await this.siteAccess.getAccessibleSiteIds(c.userId, c.orgId);
    const where: Prisma.SiteWhereInput = { orgId: c.orgId, ...(access === 'all' ? {} : { id: { in: access } }) };
    if (onlySiteId) where.AND = [{ id: onlySiteId }];
    return this.prisma.site.findMany({ where, select: { id: true, name: true, address: true, isActive: true }, orderBy: { name: 'asc' } });
  }

  private async siteFilter(c: Caller): Promise<{ siteId?: { in: string[] } }> {
    const access = await this.siteAccess.getAccessibleSiteIds(c.userId, c.orgId);
    return access === 'all' ? {} : { siteId: { in: access } };
  }

  private async assertSiteVisible(c: Caller, siteId: string, what: string, id: string) {
    const access = await this.siteAccess.getAccessibleSiteIds(c.userId, c.orgId);
    if (access !== 'all' && !access.includes(siteId)) throw new NotFoundException(`${what} inconnu(e) : ${id}`);
  }

  async listSites(c: Caller) {
    return { data: await this.visibleSites(c) };
  }

  // ───────────────────────────── catalogue ─────────────────────────────

  async listCategories(c: Caller) {
    const rows = await this.prisma.productCategory.findMany({ where: { orgId: c.orgId }, select: { id: true, name: true, parentId: true }, orderBy: { name: 'asc' } });
    return { data: rows };
  }

  async listProducts(c: Caller, q: ListProductsQuery) {
    const { page, limit, skip } = pageOf(q);
    const sites = await this.visibleSites(c, q.siteId);
    if (q.siteId && sites.length === 0) throw new NotFoundException(`Site inconnu : ${q.siteId}`);
    const siteIds = sites.map((s) => s.id);

    const noVariantAxes: Prisma.ProductWhereInput = { variantSizes: { isEmpty: true }, variantColors: { isEmpty: true } };
    const type = q.type ?? 'sellable';
    const typeWhere: Prisma.ProductWhereInput =
      type === 'sellable'
        ? noVariantAxes
        : type === 'simple'
          ? { ...noVariantAxes, parentId: null }
          : type === 'variant'
            ? { parentId: { not: null } }
            : type === 'model'
              ? { OR: [{ variantSizes: { isEmpty: false } }, { variantColors: { isEmpty: false } }] }
              : {};
    const where: Prisma.ProductWhereInput = {
      orgId: c.orgId,
      deletedAt: null,
      AND: [
        typeWhere,
        q.ids?.length ? { id: { in: q.ids } } : {},
        q.sku?.length ? { sku: { in: q.sku } } : {},
        q.barcode ? { barcode: q.barcode } : {},
        q.categoryId ? { categoryId: q.categoryId } : {},
        q.search
          ? {
              OR: [
                { name: { contains: q.search, mode: 'insensitive' } },
                { sku: { contains: q.search, mode: 'insensitive' } },
                { barcode: { contains: q.search, mode: 'insensitive' } },
              ],
            }
          : {},
      ],
    };
    const include = this.productInclude(siteIds);
    const orderBy: Prisma.ProductOrderByWithRelationInput[] = [{ name: 'asc' }, { id: 'asc' }];

    if (!q.stockStatus) {
      const [total, rows] = await Promise.all([this.prisma.product.count({ where }), this.prisma.product.findMany({ where, include, orderBy, skip, take: limit })]);
      return paginated(
        rows.map((p) => this.serializeProduct(p, sites)),
        total,
        page,
        limit,
      );
    }
    // The stock status is computed (quantity vs. threshold over the chosen
    // sites), so it is filtered after loading. Bounded to keep a huge
    // catalogue from turning one request into an unbounded scan.
    const rows = await this.prisma.product.findMany({ where, include, orderBy, take: 20_000 });
    const all = rows.map((p) => this.serializeProduct(p, sites)).filter((p) => p.stock.status === q.stockStatus);
    return paginated(all.slice(skip, skip + limit), all.length, page, limit);
  }

  async getProduct(c: Caller, id: string) {
    const sites = await this.visibleSites(c);
    const p = await this.prisma.product.findFirst({ where: { id, orgId: c.orgId, deletedAt: null }, include: this.productInclude(sites.map((s) => s.id)) });
    if (!p) throw new NotFoundException(`Produit inconnu : ${id}`);
    const variants = await this.prisma.product.findMany({
      where: { orgId: c.orgId, parentId: id, deletedAt: null },
      select: { id: true, sku: true, name: true, size: true, color: true, barcode: true },
      orderBy: [{ color: 'asc' }, { size: 'asc' }],
    });
    return { ...this.serializeProduct(p, sites), variants };
  }

  private productInclude(siteIds: string[]) {
    return {
      category: { select: { id: true, name: true } },
      stockLevels: { where: { siteId: { in: siteIds } } },
      variants: { where: { deletedAt: null }, select: { stockLevels: { where: { siteId: { in: siteIds } } } } },
    } satisfies Prisma.ProductInclude;
  }

  private serializeProduct(
    p: Prisma.ProductGetPayload<{ include: ReturnType<PublicApiService['productInclude']> }>,
    sites: { id: string; name: string }[],
  ) {
    const isModel = p.variantSizes.length > 0 || p.variantColors.length > 0;
    const min = p.minThreshold != null ? Number(p.minThreshold) : null;
    const levels = isModel ? p.variants.flatMap((v) => v.stockLevels) : p.stockLevels;
    const perSite = sites.map((s) => {
      const here = levels.filter((l) => l.siteId === s.id);
      const onHand = r3(here.reduce((t, l) => t + n(l.quantityOnHand), 0));
      const reserved = r3(here.reduce((t, l) => t + n(l.quantityReserved), 0));
      const quarantined = r3(here.reduce((t, l) => t + n(l.quantityQuarantined), 0));
      return { siteId: s.id, siteName: s.name, onHand, reserved, quarantined, available: r3(Math.max(0, onHand - reserved)), status: computeThresholdStatus(onHand, min) };
    });
    const onHand = r3(perSite.reduce((t, s) => t + s.onHand, 0));
    const reserved = r3(perSite.reduce((t, s) => t + s.reserved, 0));
    const quarantined = r3(perSite.reduce((t, s) => t + s.quarantined, 0));
    return {
      id: p.id,
      sku: p.sku,
      name: p.name,
      barcode: p.barcode,
      type: isModel ? 'model' : p.parentId ? 'variant' : 'simple',
      parentId: p.parentId,
      size: p.size,
      color: p.color,
      category: p.category,
      unit: p.unitOfMeasure,
      unitsPerCarton: p.unitsPerCarton,
      isLotTracked: p.isLotTracked,
      prices: { retail: p.sellPrice != null ? Number(p.sellPrice) : null, wholesale: p.sellPrice2 != null ? Number(p.sellPrice2) : null },
      minThreshold: min,
      stock: { onHand, reserved, quarantined, available: r3(Math.max(0, onHand - reserved)), status: computeThresholdStatus(onHand, min) },
      sites: perSite,
    };
  }

  // ───────────────────────────── customers ─────────────────────────────

  async listCustomers(c: Caller, q: ListCustomersQuery) {
    const { page, limit, skip } = pageOf(q);
    const where: Prisma.PartnerWhereInput = {
      orgId: c.orgId,
      deletedAt: null,
      isCustomer: true,
      ...(q.search
        ? {
            OR: [
              { name: { contains: q.search, mode: 'insensitive' } },
              { code: { contains: q.search, mode: 'insensitive' } },
              { phone: { contains: q.search } },
              { email: { contains: q.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.partner.count({ where }),
      this.prisma.partner.findMany({ where, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip, take: limit }),
    ]);
    return paginated(rows.map((p) => this.serializeCustomer(p)), total, page, limit);
  }

  async getCustomer(c: Caller, id: string) {
    const p = await this.prisma.partner.findFirst({ where: { id, orgId: c.orgId, deletedAt: null, isCustomer: true } });
    if (!p) throw new NotFoundException(`Client inconnu : ${id}`);
    return this.serializeCustomer(p);
  }

  async createCustomer(c: Caller, dto: CreateCustomerV1) {
    if (dto.code) {
      const taken = await this.prisma.partner.findFirst({ where: { orgId: c.orgId, code: dto.code, deletedAt: null }, select: { id: true } });
      if (taken) throw new ConflictException({ statusCode: 409, error: 'code_taken', message: `Ce code client est déjà utilisé : ${dto.code}` });
    }
    const p = await this.invoicing.createPartner(c.orgId, { ...dto, isCustomer: true, isSupplier: false });
    return this.serializeCustomer(p);
  }

  private serializeCustomer(p: Prisma.PartnerGetPayload<object>) {
    return {
      id: p.id,
      code: p.code,
      name: p.name,
      phone: p.phone,
      email: p.email,
      address: p.address,
      nif: p.nif,
      nis: p.nis,
      rc: p.rc,
      taxArticle: p.taxArticle,
      priceTier: p.priceTier,
      paymentTermsNetDays: p.paymentTermsNetDays,
    };
  }

  // ───────────────────────────── orders ─────────────────────────────

  async listOrders(c: Caller, q: ListOrdersQuery) {
    const { page, limit, skip } = pageOf(q, 25);
    if (q.siteId) await this.assertSiteVisible(c, q.siteId, 'Site', q.siteId);
    const where: Prisma.SalesOrderWhereInput = {
      orgId: c.orgId,
      deletedAt: null,
      ...(await this.siteFilter(c)),
      AND: [
        q.siteId ? { siteId: q.siteId } : {},
        q.kind ? { kind: q.kind } : {},
        q.status?.length ? { status: { in: q.status } } : {},
        q.customerId ? { customerId: q.customerId } : {},
        q.number ? { number: q.number } : {},
        q.createdFrom ? { createdAt: { gte: new Date(q.createdFrom) } } : {},
        q.createdTo ? { createdAt: { lt: new Date(q.createdTo) } } : {},
      ],
    };
    const [total, rows] = await Promise.all([
      this.prisma.salesOrder.count({ where }),
      this.prisma.salesOrder.findMany({ where, include: ORDER_INCLUDE, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip, take: limit }),
    ]);
    return paginated(rows.map((o) => this.serializeOrder(o)), total, page, limit);
  }

  private async loadOrder(c: Caller, id: string): Promise<OrderRow> {
    const o = await this.prisma.salesOrder.findFirst({ where: { id, orgId: c.orgId, deletedAt: null }, include: ORDER_INCLUDE });
    if (!o) throw new NotFoundException(`Commande inconnue : ${id}`);
    await this.assertSiteVisible(c, o.siteId, 'Commande', id);
    return o;
  }

  async getOrder(c: Caller, id: string) {
    const o = await this.loadOrder(c, id);
    const [deliveries, invoices] = await Promise.all([
      this.prisma.tradeDocument.findMany({
        where: { orgId: c.orgId, salesOrderId: id, type: 'delivery_note' },
        select: { id: true, number: true, status: true, issuedAt: true, invoiceId: true },
        orderBy: { issuedAt: 'asc' },
      }),
      this.prisma.invoice.findMany({
        where: {
          orgId: c.orgId,
          deletedAt: null,
          OR: [{ salesOrderId: id }, { tradeDocuments: { some: { salesOrderId: id } } }],
        },
        select: { id: true, number: true, status: true, kind: true, issuedAt: true, finalizedAt: true },
        orderBy: { issuedAt: 'asc' },
      }),
    ]);
    return { ...this.serializeOrder(o), deliveries, invoices };
  }

  private serializeOrder(o: OrderRow) {
    const totals = LedgerService.documentTotal(o.lines.map((l) => ({ id: l.id, quantity: l.quantityOrdered, unitPrice: l.unitPrice, discountPercent: l.discountPercent, taxRate: l.taxRate })));
    return {
      id: o.id,
      number: o.number,
      kind: o.kind,
      status: o.status,
      promotedFromQuoteNumber: o.promotedFromQuoteNumber,
      site: o.site,
      customer: o.customer,
      expectedDate: o.expectedDate,
      notes: o.notes,
      createdAt: o.createdAt,
      lines: o.lines.map((l, i) => {
        const ordered = n(l.quantityOrdered);
        const delivered = n(l.quantityDelivered);
        const invoiced = n(l.quantityInvoiced);
        const inDraftInvoice = l.invoiceLines.reduce((t, il) => t + n(il.quantity), 0);
        return {
          id: l.id,
          productId: l.productId,
          sku: l.product?.sku ?? null,
          description: l.description,
          quantity: ordered,
          delivered,
          invoiced,
          inDraftInvoice: r3(inDraftInvoice),
          // What can still be delivered or invoiced directly on this line.
          remaining: r3(Math.max(0, ordered - delivered - invoiced - inDraftInvoice)),
          unitPrice: n(l.unitPrice),
          discountPercent: l.discountPercent != null ? n(l.discountPercent) : null,
          taxRate: l.taxRate ? n(l.taxRate.rate) : null,
          totalHt: totals.lines[i]?.totalAmount ?? null,
        };
      }),
      totals: { totalHt: totals.totalHt, totalTax: totals.totalTax, totalTtc: totals.totalTtc },
    };
  }

  async createOrder(c: Caller, dto: CreateOrderV1) {
    // The customer and site are re-checked by SalesService; the lines are
    // resolved here so an integration can send SKUs, and so a product that
    // is deleted, foreign or a "modèle" (holds no stock) is refused upfront.
    const skus = [...new Set(dto.lines.map((l) => l.sku).filter((s): s is string => !!s))];
    const ids = [...new Set(dto.lines.map((l) => l.productId).filter((s): s is string => !!s))];
    const products = await this.prisma.product.findMany({
      where: { orgId: c.orgId, deletedAt: null, OR: [{ id: { in: ids } }, { sku: { in: skus } }] },
      select: { id: true, sku: true, variantSizes: true, variantColors: true },
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    const bySku = new Map(products.map((p) => [p.sku, p]));
    const taxIds = [...new Set(dto.lines.map((l) => l.taxRateId).filter((s): s is string => !!s))];
    if (taxIds.length) {
      const found = await this.prisma.taxRate.count({ where: { orgId: c.orgId, id: { in: taxIds } } });
      if (found !== taxIds.length) throw new BadRequestException('taxRateId inconnu.');
    }
    const lines = dto.lines.map((l, i) => {
      if (l.productId && l.sku) throw new BadRequestException(`Ligne ${i + 1} : indiquez productId OU sku, pas les deux.`);
      const ref = l.productId ?? l.sku;
      if (!ref) {
        if (!l.description || l.unitPrice == null) throw new BadRequestException(`Ligne ${i + 1} : une ligne sans produit exige description et unitPrice.`);
        return { description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, discountPercent: l.discountPercent, taxRateId: l.taxRateId };
      }
      const product = l.productId ? byId.get(l.productId) : bySku.get(l.sku as string);
      if (!product) throw new NotFoundException(`Ligne ${i + 1} : produit inconnu (${ref}).`);
      if (product.variantSizes.length || product.variantColors.length) {
        throw new BadRequestException(`Ligne ${i + 1} : ${product.sku} a des tailles/couleurs, commandez une de ses variantes.`);
      }
      return { productId: product.id, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, discountPercent: l.discountPercent, taxRateId: l.taxRateId };
    });
    const created = await this.sales.createSalesOrder(c.orgId, c.userId, {
      kind: dto.kind ?? 'order',
      siteId: dto.siteId,
      customerId: dto.customerId,
      expectedDate: dto.expectedDate,
      notes: dto.notes,
      acknowledgeShortage: dto.allowBackorder === true,
      lines,
    });
    return this.getOrder(c, created.id);
  }

  async confirmOrder(c: Caller, id: string, allowBackorder: boolean) {
    await this.loadOrder(c, id);
    await this.sales.updateSalesOrderStatus(c.orgId, c.userId, id, { action: 'promote', acknowledgeShortage: allowBackorder });
    return this.getOrder(c, id);
  }

  async cancelOrder(c: Caller, id: string) {
    await this.loadOrder(c, id);
    await this.sales.updateSalesOrderStatus(c.orgId, c.userId, id, { action: 'cancelled' });
    return this.getOrder(c, id);
  }

  async deleteOrder(c: Caller, id: string) {
    await this.loadOrder(c, id);
    await this.sales.deleteSalesOrder(c.orgId, c.userId, id);
  }

  async orderPdf(c: Caller, id: string) {
    const o = await this.loadOrder(c, id);
    return { pdf: await this.sales.generateOrderPdf(c.orgId, id), name: o.number ?? id };
  }

  // ───────────────────────────── deliveries ─────────────────────────────

  async deliverOrder(c: Caller, id: string, dto: DeliverOrderV1) {
    const order = this.serializeOrder(await this.loadOrder(c, id));
    if (order.kind !== 'order') throw new BadRequestException('Confirmez d’abord le devis en commande.');
    if (order.status === 'cancelled') throw new BadRequestException('Impossible de livrer une commande annulée.');
    let lines: { salesOrderLineId: string; quantity: number }[];
    if (dto.lines) {
      const ids = new Set<string>();
      lines = dto.lines.map((l) => {
        if (ids.has(l.lineId)) throw new BadRequestException(`Ligne en double : ${l.lineId}`);
        ids.add(l.lineId);
        if (!order.lines.some((x) => x.id === l.lineId)) throw new NotFoundException(`Ligne inconnue pour cette commande : ${l.lineId}`);
        return { salesOrderLineId: l.lineId, quantity: l.quantity };
      });
    } else {
      lines = order.lines.filter((l) => l.remaining > EPS).map((l) => ({ salesOrderLineId: l.id, quantity: l.remaining }));
      if (lines.length === 0) throw new ConflictException({ statusCode: 409, error: 'nothing_to_deliver', message: 'Il ne reste rien à livrer sur cette commande.' });
    }
    const doc = await this.trade.createDocument(c.orgId, c.userId, { type: 'delivery_note', siteId: order.site.id, salesOrderId: id, notes: dto.notes, lines });
    return this.getDelivery(c, doc.id);
  }

  async listOrderDeliveries(c: Caller, orderId: string) {
    await this.loadOrder(c, orderId);
    const docs = await this.prisma.tradeDocument.findMany({ where: { orgId: c.orgId, salesOrderId: orderId, type: 'delivery_note' }, select: { id: true }, orderBy: { issuedAt: 'asc' } });
    return { data: await Promise.all(docs.map((d) => this.getDelivery(c, d.id))) };
  }

  async getDelivery(c: Caller, id: string) {
    const d = await this.trade.getDocument(c.orgId, id, ['delivery_note']).catch(() => null);
    if (!d) throw new NotFoundException(`Livraison inconnue : ${id}`);
    await this.assertSiteVisible(c, d.site.id, 'Livraison', id);
    return {
      id: d.id,
      number: d.number,
      status: d.status,
      issuedAt: d.issuedAt,
      notes: d.notes,
      site: { id: d.site.id, name: d.site.name },
      customer: d.partner ? { id: d.partner.id, name: d.partner.name } : null,
      orderId: d.salesOrder?.id ?? null,
      invoice: d.invoice ? { id: d.invoice.id, number: d.invoice.number, status: d.invoice.status } : null,
      lines: d.lines.map((l) => ({
        id: l.id,
        productId: l.productId,
        sku: l.sku,
        description: l.description,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        discountPercent: l.discountPercent,
        taxRate: l.taxRate,
        totalHt: l.total,
      })),
      totals: d.totals,
      paid: d.paid,
    };
  }

  async cancelDelivery(c: Caller, id: string) {
    await this.getDelivery(c, id);
    await this.trade.cancelDocument(c.orgId, c.userId, id, ['delivery_note']);
    return this.getDelivery(c, id);
  }

  async deliveryPdf(c: Caller, id: string) {
    const d = await this.getDelivery(c, id);
    return { pdf: await this.tradePrint.documentPdf(c.orgId, id, ['delivery_note']), name: d.number };
  }

  // ───────────────────────────── invoices ─────────────────────────────

  async invoiceOrder(c: Caller, id: string, dto: InvoiceOrderV1) {
    const order = this.serializeOrder(await this.loadOrder(c, id));
    if (order.kind !== 'order') throw new BadRequestException('Confirmez d’abord le devis en commande.');
    if (dto.deliveryIds && dto.lines) throw new BadRequestException('Indiquez deliveryIds OU lines, pas les deux.');
    if (dto.deliveryIds && dto.finalize === false) throw new BadRequestException('Une facture de livraisons est toujours finalisée.');

    let deliveryIds = dto.deliveryIds;
    if (!deliveryIds && !dto.lines) {
      // Nothing specified: invoice every delivered-but-not-invoiced bon of
      // the order if there is one, otherwise everything still undelivered.
      const pending = await this.prisma.tradeDocument.findMany({
        where: { orgId: c.orgId, salesOrderId: id, type: 'delivery_note', status: 'validated', OR: [{ invoiceId: null }, { invoice: { OR: [{ deletedAt: { not: null } }, { status: 'void' }] } }] },
        select: { id: true },
        orderBy: { issuedAt: 'asc' },
      });
      if (pending.length) deliveryIds = pending.map((d) => d.id);
    }

    if (deliveryIds) {
      const docs = await this.prisma.tradeDocument.findMany({ where: { orgId: c.orgId, id: { in: deliveryIds }, salesOrderId: id, type: 'delivery_note' }, select: { id: true } });
      if (docs.length !== new Set(deliveryIds).size) throw new NotFoundException('Livraison inconnue pour cette commande.');
      // Same permission the app's "Facturer les bons" button needs.
      await assertPermission(this.prisma, c.userId, 'invoicing', 'invoicing.invoice.create');
      const inv = await this.trade.invoiceDeliveryNotes(c.orgId, c.userId, [...new Set(deliveryIds)]);
      return this.getInvoice(c, inv.id);
    }

    const lines = dto.lines
      ? dto.lines.map((l) => ({ salesOrderLineId: l.lineId, quantity: l.quantity }))
      : order.lines.filter((l) => l.remaining > EPS).map((l) => ({ salesOrderLineId: l.id, quantity: l.remaining }));
    if (lines.length === 0) throw new ConflictException({ statusCode: 409, error: 'nothing_to_invoice', message: 'Il ne reste rien à facturer sur cette commande.' });
    if (dto.finalize) await assertPermission(this.prisma, c.userId, 'invoicing', 'invoicing.invoice.finalize');
    const draft = await this.sales.invoiceSalesOrder(c.orgId, c.userId, id, { lines });
    if (dto.finalize) {
      try {
        await this.invoicing.finalizeInvoice(c.orgId, draft.id, c.userId);
      } catch (err) {
        // e.g. company legal details missing: don't leave a draft behind the integration didn't ask for.
        await this.invoicing.softDeleteInvoice(c.orgId, draft.id).catch(() => undefined);
        throw err;
      }
    }
    return this.getInvoice(c, draft.id);
  }

  async listInvoices(c: Caller, q: ListInvoicesQuery) {
    const { page, limit, skip } = pageOf(q, 25);
    const where: Prisma.InvoiceWhereInput = {
      orgId: c.orgId,
      deletedAt: null,
      type: 'CUSTOMER',
      kind: 'invoice',
      ...(await this.siteFilter(c)),
      AND: [
        q.customerId ? { partnerId: q.customerId } : {},
        q.orderId ? { OR: [{ salesOrderId: q.orderId }, { tradeDocuments: { some: { salesOrderId: q.orderId } } }] } : {},
        // Payment statuses are recomputed live (versements on the bons count), so filter on the stored one loosely and re-check below.
        q.status?.length ? { status: { in: q.status.some((s) => ['unpaid', 'partially_paid', 'paid'].includes(s)) ? [...q.status, 'unpaid', 'partially_paid', 'paid'] : q.status } } : {},
        q.issuedFrom ? { issuedAt: { gte: new Date(q.issuedFrom) } } : {},
        q.issuedTo ? { issuedAt: { lt: new Date(q.issuedTo) } } : {},
      ],
    };
    const needsRecheck = !!q.status?.some((s) => ['unpaid', 'partially_paid', 'paid'].includes(s));
    if (!needsRecheck) {
      const [total, rows] = await Promise.all([
        this.prisma.invoice.count({ where }),
        this.prisma.invoice.findMany({ where, select: { id: true }, orderBy: [{ issuedAt: 'desc' }, { id: 'asc' }], skip, take: limit }),
      ]);
      return paginated(await Promise.all(rows.map((r) => this.getInvoice(c, r.id))), total, page, limit);
    }
    const rows = await this.prisma.invoice.findMany({ where, select: { id: true }, orderBy: [{ issuedAt: 'desc' }, { id: 'asc' }], take: 5_000 });
    const all = (await Promise.all(rows.map((r) => this.getInvoice(c, r.id)))).filter((i) => q.status?.includes(i.status));
    return paginated(all.slice(skip, skip + limit), all.length, page, limit);
  }

  async getInvoice(c: Caller, id: string) {
    const inv = await this.prisma.invoice.findFirst({ where: { id, orgId: c.orgId, deletedAt: null, type: 'CUSTOMER' }, select: { id: true, siteId: true } });
    if (!inv) throw new NotFoundException(`Facture inconnue : ${id}`);
    await this.assertSiteVisible(c, inv.siteId, 'Facture', id);
    const v = await this.invoicing.getInvoiceDetail(c.orgId, id);
    return {
      id: v.id,
      number: v.number,
      kind: v.kind,
      status: v.status,
      issuedAt: v.issuedAt,
      finalizedAt: v.finalizedAt,
      dueDate: v.dueDate,
      paymentMode: v.paymentMode,
      currency: v.currency,
      site: { id: v.site.id, name: v.site.name },
      customer: v.partner ? { id: v.partner.id, name: v.partner.name, nif: v.partner.nif } : null,
      orderId: v.salesOrderId,
      deliveries: v.deliveryNotes.map((d) => ({ id: d.id, number: d.number })),
      lines: v.lines.map((l) => ({
        id: l.id,
        productId: l.productId,
        description: l.description,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        discountPercent: l.discountPercent,
        taxRate: l.taxRate?.rate ?? null,
      })),
      totals: { totalHt: v.totals.totalHt, totalTax: v.totals.totalTax, totalTtc: v.totals.totalTtc, stampDuty: v.totals.stampDuty, netToPay: v.totals.netToPay },
      paid: v.totalPaid,
      balance: r2(v.balance),
    };
  }

  async invoicePdf(c: Caller, id: string) {
    const inv = await this.getInvoice(c, id);
    return { pdf: await this.invoicing.generatePdf(c.orgId, id), name: inv.number ?? `brouillon-${id.slice(0, 8)}` };
  }

  async listTaxRates(c: Caller) {
    const rows = await this.prisma.taxRate.findMany({ where: { orgId: c.orgId }, orderBy: { rate: 'asc' } });
    return { data: rows.map((t) => ({ id: t.id, name: t.name, rate: Number(t.rate), isDefault: t.isDefault })) };
  }
}
