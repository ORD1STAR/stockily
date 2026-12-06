import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { AdminModule } from '../../admin/admin.module';
import { TenancyModule } from '../tenancy/tenancy.module';
import { AuditModule } from '../audit/audit.module';
import { SalesModule } from '../sales/sales.module';
import { TradeModule } from '../trade/trade.module';
import { InvoicingModule } from '../invoicing/invoicing.module';
import { ApiKeysService } from './api-keys.service';
import { ApiKeyGuard } from './api-key.guard';
import { ApiKeyMiddleware } from './api-key.middleware';
import { DeveloperKeysController } from './developer.controller';
import { IdempotencyInterceptor } from './idempotency.interceptor';
import { PublicApiController } from './v1/public-api.controller';
import { PublicApiService } from './v1/public-api.service';
import { DeveloperDocsController } from './docs/developer-docs.controller';
import { DeveloperDocsPdfService } from './docs/developer-docs-pdf.service';
import { WebhooksController } from './webhooks/webhooks.controller';
import { WebhooksService } from './webhooks/webhooks.service';

// Developer API: key management (Espace client > Développeurs) and the
// public, versioned API under /api/v1. Server-only (like Billing/Admin,
// whose superuser client it reuses for the RLS deny-all api_keys table):
// never loaded on a desktop device.
@Module({
  imports: [AdminModule, TenancyModule, AuditModule, SalesModule, TradeModule, InvoicingModule],
  controllers: [DeveloperKeysController, DeveloperDocsController, WebhooksController, PublicApiController],
  providers: [ApiKeysService, ApiKeyGuard, IdempotencyInterceptor, PublicApiService, WebhooksService, DeveloperDocsPdfService],
})
export class DeveloperModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(ApiKeyMiddleware).forRoutes(PublicApiController);
  }
}
