import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { CurrentUser, AuthenticatedUser } from '../../tenancy/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../tenancy/guards/jwt-auth.guard';
import { WebhooksService } from './webhooks.service';
import { CreateWebhookDto, UpdateWebhookDto, WebhookPasswordDto } from './webhooks.dto';

// Espace client > Développeurs > Webhooks: the logged-in user's own endpoints
// (session JWT only; an API key can't manage webhooks).
@Controller('developer/webhooks')
@UseGuards(JwtAuthGuard)
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Get()
  overview(@CurrentUser() user: AuthenticatedUser) {
    return this.webhooks.overview(user.orgId, user.userId);
  }

  @Post()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  create(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateWebhookDto, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store'); // carries the signing secret
    return this.webhooks.create(user.orgId, user.userId, dto);
  }

  @Patch(':id')
  update(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateWebhookDto) {
    return this.webhooks.update(user.orgId, user.userId, id, dto);
  }

  @Delete(':id')
  remove(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.webhooks.remove(user.orgId, user.userId, id);
  }

  @Post(':id/rotate-secret')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  rotate(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: WebhookPasswordDto, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return this.webhooks.rotateSecret(user.orgId, user.userId, id, dto.password);
  }

  @Post(':id/test')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  test(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.webhooks.test(user.orgId, user.userId, id);
  }

  @Get(':id/deliveries')
  deliveries(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.webhooks.deliveries(user.orgId, user.userId, id);
  }

  @Post('deliveries/:deliveryId/retry')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  retry(@CurrentUser() user: AuthenticatedUser, @Param('deliveryId', ParseUUIDPipe) deliveryId: string) {
    return this.webhooks.retry(user.orgId, user.userId, deliveryId);
  }
}
