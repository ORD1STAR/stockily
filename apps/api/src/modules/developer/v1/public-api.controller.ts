import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, Res, UseGuards, UseInterceptors } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { RequiresModule } from '../../tenancy/decorators/requires-module.decorator';
import { RequiresPermission } from '../../tenancy/decorators/requires-permission.decorator';
import { CurrentUser, AuthenticatedUser } from '../../tenancy/decorators/current-user.decorator';
import { ModuleEntitlementGuard } from '../../tenancy/guards/module-entitlement.guard';
import { PermissionGuard } from '../../tenancy/guards/permission.guard';
import { SiteScopeGuard } from '../../tenancy/guards/site-scope.guard';
import { Audit } from '../../audit/audit.decorator';
import { AuditInterceptor } from '../../audit/audit.interceptor';
import { ApiKeyGuard, ApiScope } from '../api-key.guard';
import type { ApiKeyRequest } from '../api-key.middleware';
import { IdempotencyInterceptor } from '../idempotency.interceptor';
import { PublicApiService } from './public-api.service';
import {
  ConfirmOrderV1,
  CreateCustomerV1,
  CreateOrderV1,
  DeliverOrderV1,
  InvoiceOrderV1,
  ListCustomersQuery,
  ListInvoicesQuery,
  ListOrdersQuery,
  ListProductsQuery,
} from './public-api.dto';

// The developer API, version 1. Every route runs:
//   ApiKeyMiddleware (key valid, not revoked/expired, IP allowed, rate limit, tenant context)
//   → ApiKeyGuard (the key has the route's @ApiScope)
//   → ModuleEntitlementGuard (the org has the module)
//   → PermissionGuard + SiteScopeGuard (the key's OWNER has the role action / site)
// so a key never does more than its owner could do in the app right now.
// Mutations are audited (actor = the owner, with the key id in the log).

function sendPdf(res: Response, pdf: Buffer, name: string) {
  const safe = name.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80) || 'document';
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${safe}.pdf"`, 'Content-Length': String(pdf.length) });
  res.send(pdf);
}

const UUID = new ParseUUIDPipe({ version: undefined });

// The global per-IP throttler is replaced here by ApiKeyMiddleware's own
// limits: per key (120/min, with X-RateLimit-* headers) and per IP for
// failed authentications. Two limiters writing the same headers would
// report contradictory numbers.
@Controller('v1')
@SkipThrottle()
@UseGuards(ApiKeyGuard, ModuleEntitlementGuard, PermissionGuard, SiteScopeGuard)
export class PublicApiController {
  constructor(private readonly api: PublicApiService) {}

  // ───────────── identity ─────────────

  @Get('me')
  @ApiScope(null)
  me(@Req() req: ApiKeyRequest) {
    return this.api.me(req.apiKey as NonNullable<ApiKeyRequest['apiKey']>);
  }

  // ───────────── sites ─────────────

  @Get('sites')
  @ApiScope('sites:read')
  @RequiresPermission('sites', 'sites.site.read')
  sites(@CurrentUser() u: AuthenticatedUser) {
    return this.api.listSites(u);
  }

  // ───────────── products ─────────────

  @Get('categories')
  @ApiScope('products:read')
  @RequiresModule('stock')
  @RequiresPermission('stock', 'stock.product.read')
  categories(@CurrentUser() u: AuthenticatedUser) {
    return this.api.listCategories(u);
  }

  @Get('products')
  @ApiScope('products:read')
  @RequiresModule('stock')
  @RequiresPermission('stock', 'stock.product.read')
  products(@CurrentUser() u: AuthenticatedUser, @Query() q: ListProductsQuery) {
    return this.api.listProducts(u, q);
  }

  @Get('products/:id')
  @ApiScope('products:read')
  @RequiresModule('stock')
  @RequiresPermission('stock', 'stock.product.read')
  product(@CurrentUser() u: AuthenticatedUser, @Param('id', UUID) id: string) {
    return this.api.getProduct(u, id);
  }

  // ───────────── customers ─────────────

  @Get('customers')
  @ApiScope('customers:read')
  @RequiresModule('invoicing')
  @RequiresPermission('invoicing', 'invoicing.partner.read')
  customers(@CurrentUser() u: AuthenticatedUser, @Query() q: ListCustomersQuery) {
    return this.api.listCustomers(u, q);
  }

  @Get('customers/:id')
  @ApiScope('customers:read')
  @RequiresModule('invoicing')
  @RequiresPermission('invoicing', 'invoicing.partner.read')
  customer(@CurrentUser() u: AuthenticatedUser, @Param('id', UUID) id: string) {
    return this.api.getCustomer(u, id);
  }

  @Post('customers')
  @ApiScope('customers:write')
  @RequiresModule('invoicing')
  @RequiresPermission('invoicing', 'invoicing.partner.write')
  @UseInterceptors(IdempotencyInterceptor, AuditInterceptor)
  @Audit('partner', 'api.customer.created')
  createCustomer(@CurrentUser() u: AuthenticatedUser, @Body() dto: CreateCustomerV1) {
    return this.api.createCustomer(u, dto);
  }

  @Get('tax-rates')
  @ApiScope('orders:read')
  @RequiresModule('invoicing')
  @RequiresPermission('invoicing', 'invoicing.taxrate.read')
  taxRates(@CurrentUser() u: AuthenticatedUser) {
    return this.api.listTaxRates(u);
  }

  // ───────────── orders ─────────────

  @Get('orders')
  @ApiScope('orders:read')
  @RequiresModule('sales')
  @RequiresPermission('sales', 'sales.order.read')
  orders(@CurrentUser() u: AuthenticatedUser, @Query() q: ListOrdersQuery) {
    return this.api.listOrders(u, q);
  }

  @Post('orders')
  @ApiScope('orders:write')
  @RequiresModule('sales')
  @RequiresPermission('sales', 'sales.order.create')
  @UseInterceptors(IdempotencyInterceptor, AuditInterceptor)
  @Audit('sales_order', 'api.order.created')
  createOrder(@CurrentUser() u: AuthenticatedUser, @Body() dto: CreateOrderV1) {
    return this.api.createOrder(u, dto);
  }

  @Get('orders/:id')
  @ApiScope('orders:read')
  @RequiresModule('sales')
  @RequiresPermission('sales', 'sales.order.read')
  order(@CurrentUser() u: AuthenticatedUser, @Param('id', UUID) id: string) {
    return this.api.getOrder(u, id);
  }

  @Post('orders/:id/confirm')
  @HttpCode(200)
  @ApiScope('orders:write')
  @RequiresModule('sales')
  @RequiresPermission('sales', 'sales.order.update')
  @UseInterceptors(IdempotencyInterceptor, AuditInterceptor)
  @Audit('sales_order', 'api.order.confirmed')
  confirm(@CurrentUser() u: AuthenticatedUser, @Param('id', UUID) id: string, @Body() dto: ConfirmOrderV1) {
    return this.api.confirmOrder(u, id, dto.allowBackorder === true);
  }

  @Post('orders/:id/cancel')
  @HttpCode(200)
  @ApiScope('orders:write')
  @RequiresModule('sales')
  @RequiresPermission('sales', 'sales.order.update')
  @UseInterceptors(IdempotencyInterceptor, AuditInterceptor)
  @Audit('sales_order', 'api.order.cancelled')
  cancel(@CurrentUser() u: AuthenticatedUser, @Param('id', UUID) id: string) {
    return this.api.cancelOrder(u, id);
  }

  @Delete('orders/:id')
  @HttpCode(204)
  @ApiScope('orders:delete')
  @RequiresModule('sales')
  @RequiresPermission('sales', 'sales.order.delete')
  @UseInterceptors(AuditInterceptor)
  @Audit('sales_order', 'api.order.deleted')
  async remove(@CurrentUser() u: AuthenticatedUser, @Param('id', UUID) id: string) {
    await this.api.deleteOrder(u, id);
    // AuditInterceptor needs an id to log; the 204 response has no body anyway.
    return { id };
  }

  @Get('orders/:id/pdf')
  @ApiScope('orders:read')
  @RequiresModule('sales')
  @RequiresPermission('sales', 'sales.order.read')
  async orderPdf(@CurrentUser() u: AuthenticatedUser, @Param('id', UUID) id: string, @Res() res: Response) {
    const { pdf, name } = await this.api.orderPdf(u, id);
    sendPdf(res, pdf, name);
  }

  // ───────────── deliveries ─────────────

  @Post('orders/:id/deliver')
  @ApiScope('deliveries:write')
  @RequiresModule('sales')
  @RequiresPermission('sales', 'sales.order.update')
  @UseInterceptors(IdempotencyInterceptor, AuditInterceptor)
  @Audit('trade_document', 'api.order.delivered')
  deliver(@CurrentUser() u: AuthenticatedUser, @Param('id', UUID) id: string, @Body() dto: DeliverOrderV1) {
    return this.api.deliverOrder(u, id, dto);
  }

  @Get('orders/:id/deliveries')
  @ApiScope('orders:read')
  @RequiresModule('sales')
  @RequiresPermission('sales', 'sales.order.read')
  orderDeliveries(@CurrentUser() u: AuthenticatedUser, @Param('id', UUID) id: string) {
    return this.api.listOrderDeliveries(u, id);
  }

  @Get('deliveries/:id')
  @ApiScope('orders:read')
  @RequiresModule('sales')
  @RequiresPermission('sales', 'sales.order.read')
  delivery(@CurrentUser() u: AuthenticatedUser, @Param('id', UUID) id: string) {
    return this.api.getDelivery(u, id);
  }

  @Get('deliveries/:id/pdf')
  @ApiScope('orders:read')
  @RequiresModule('sales')
  @RequiresPermission('sales', 'sales.order.read')
  async deliveryPdf(@CurrentUser() u: AuthenticatedUser, @Param('id', UUID) id: string, @Res() res: Response) {
    const { pdf, name } = await this.api.deliveryPdf(u, id);
    sendPdf(res, pdf, name);
  }

  @Post('deliveries/:id/cancel')
  @HttpCode(200)
  @ApiScope('deliveries:write')
  @RequiresModule('sales')
  @RequiresPermission('sales', 'sales.order.cancel')
  @UseInterceptors(IdempotencyInterceptor, AuditInterceptor)
  @Audit('trade_document', 'api.delivery.cancelled')
  cancelDelivery(@CurrentUser() u: AuthenticatedUser, @Param('id', UUID) id: string) {
    return this.api.cancelDelivery(u, id);
  }

  // ───────────── invoices ─────────────

  @Post('orders/:id/invoice')
  @ApiScope('invoices:write')
  @RequiresModule('sales')
  @RequiresPermission('sales', 'sales.invoice.create')
  @UseInterceptors(IdempotencyInterceptor, AuditInterceptor)
  @Audit('invoice', 'api.order.invoiced')
  invoiceOrder(@CurrentUser() u: AuthenticatedUser, @Param('id', UUID) id: string, @Body() dto: InvoiceOrderV1) {
    return this.api.invoiceOrder(u, id, dto);
  }

  @Get('invoices')
  @ApiScope('invoices:read')
  @RequiresModule('invoicing')
  @RequiresPermission('invoicing', 'invoicing.invoice.read')
  invoices(@CurrentUser() u: AuthenticatedUser, @Query() q: ListInvoicesQuery) {
    return this.api.listInvoices(u, q);
  }

  @Get('invoices/:id')
  @ApiScope('invoices:read')
  @RequiresModule('invoicing')
  @RequiresPermission('invoicing', 'invoicing.invoice.read')
  invoice(@CurrentUser() u: AuthenticatedUser, @Param('id', UUID) id: string) {
    return this.api.getInvoice(u, id);
  }

  @Get('invoices/:id/pdf')
  @ApiScope('invoices:read')
  @RequiresModule('invoicing')
  @RequiresPermission('invoicing', 'invoicing.invoice.read')
  async invoicePdf(@CurrentUser() u: AuthenticatedUser, @Param('id', UUID) id: string, @Res() res: Response) {
    const { pdf, name } = await this.api.invoicePdf(u, id);
    sendPdf(res, pdf, name);
  }
}
