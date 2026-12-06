import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { CurrentUser, AuthenticatedUser } from '../tenancy/decorators/current-user.decorator';
import { JwtAuthGuard } from '../tenancy/guards/jwt-auth.guard';
import { ApiKeysService } from './api-keys.service';
import { normalizeIp } from './api-key.util';
import { CreateApiKeyDto, UpdateApiKeyDto } from './developer.dto';

// Espace client > Développeurs: the logged-in user's own API keys (session
// JWT only — an API key can never manage API keys).
@Controller('developer/keys')
@UseGuards(JwtAuthGuard)
export class DeveloperKeysController {
  constructor(private readonly keys: ApiKeysService) {}

  @Get()
  overview(@CurrentUser() user: AuthenticatedUser) {
    return this.keys.overview(user.orgId, user.userId);
  }

  /** Org administrators: every key of the organization (to audit and revoke). */
  @Get('organization')
  orgKeys(@CurrentUser() user: AuthenticatedUser) {
    return this.keys.orgKeys(user.orgId, user.userId);
  }

  @Post()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async create(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateApiKeyDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    // The response carries the secret: no cache may keep it.
    res.setHeader('Cache-Control', 'no-store');
    return this.keys.create(user.orgId, user.userId, dto, normalizeIp(req.ip) || null);
  }

  @Patch(':id')
  update(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateApiKeyDto) {
    return this.keys.update(user.orgId, user.userId, id, dto);
  }

  @Delete(':id')
  revoke(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.keys.revoke(user.orgId, user.userId, id);
  }
}
