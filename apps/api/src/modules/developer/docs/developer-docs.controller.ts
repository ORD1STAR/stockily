import { Controller, Get, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../tenancy/guards/jwt-auth.guard';
import { developerDocs } from './api-docs';
import { DeveloperDocsPdfService } from './developer-docs-pdf.service';

// The developer documentation: JSON for Espace client > Développeurs, and the
// same content as a downloadable PDF. Nothing secret in it, but it lives
// behind the session like the rest of the tab.
@Controller('developer/docs')
@UseGuards(JwtAuthGuard)
export class DeveloperDocsController {
  constructor(private readonly pdf: DeveloperDocsPdfService) {}

  @Get()
  docs() {
    return developerDocs();
  }

  @Get('pdf')
  async downloadPdf(@Res() res: Response) {
    const pdf = await this.pdf.render();
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="stockily-api-v1.pdf"',
      'Content-Length': String(pdf.length),
    });
    res.send(pdf);
  }
}
