import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import { appUrl } from '../../mail/mail.templates';
import { DocEndpoint, developerDocs } from './api-docs';

type Doc = InstanceType<typeof PDFDocument>;

const MARGIN = 50;
const PAGE_W = 595.28;
const PAGE_H = 841.89;
const W = PAGE_W - MARGIN * 2;
const BOTTOM = PAGE_H - MARGIN - 10;

const BRAND = '#5b3fd6';
const INK = '#1d1b26';
const MUTED = '#6b6878';
const LINE = '#e4e2ec';
const CODE_BG = '#1d1b26';
const CODE_FG = '#ece9ff';
const METHOD_COLORS: Record<DocEndpoint['method'], string> = { GET: '#2563eb', POST: '#15803d', DELETE: '#b91c1c' };

/** The standard PDF fonts are WinAnsi: replace the few characters they can't draw. */
const pdfSafe = (s: string) => s.replace(/\u2192/g, '->').replace(/\u2264/g, '<=').replace(/\u2265/g, '>=').replace(/[\u00a0\u202f]/g, ' ');

/**
 * Downloadable PDF of the developer documentation (Espace client >
 * Développeurs > "Télécharger en PDF"), generated from the same content as
 * the page itself (api-docs.ts).
 */
@Injectable()
export class DeveloperDocsPdfService {
  render(): Promise<Buffer> {
    const docs = developerDocs();
    const base = `${appUrl()}/api/v1`;
    const sub = (s: string) => pdfSafe(s.split('{{BASE}}').join(base));

    const doc: Doc = new PDFDocument({
      size: 'A4',
      margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
      bufferPages: true,
      info: { Title: 'Stockily : documentation de l’API développeur', Author: 'Stockily', Subject: `API ${docs.version}` },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

    const ensure = (h: number) => {
      if (doc.y + h > BOTTOM) doc.addPage();
    };

    /** Paragraph with `inline code` (Courier) and line breaks. */
    const rich = (text: string, opts: { size?: number; color?: string; x?: number; width?: number } = {}) => {
      const size = opts.size ?? 9.5;
      const x = opts.x ?? MARGIN;
      const width = opts.width ?? W;
      for (const para of sub(text).split('\n')) {
        const segs = para
          .split('`')
          .map((t, i) => ({ t, isCode: i % 2 === 1 }))
          .filter((s) => s.t.length > 0);
        ensure(size * 2.4);
        if (!segs.length) {
          doc.moveDown(0.3);
          continue;
        }
        const y = doc.y;
        segs.forEach((s, i) => {
          const o = { width, continued: i < segs.length - 1, lineGap: 2 };
          doc
            .font(s.isCode ? 'Courier' : 'Helvetica')
            .fontSize(s.isCode ? size - 0.5 : size)
            .fillColor(s.isCode ? BRAND : (opts.color ?? INK));
          if (i === 0) doc.text(s.t, x, y, o);
          else doc.text(s.t, o);
        });
        doc.x = MARGIN;
        doc.moveDown(0.3);
      }
    };

    const code = (src: string) => {
      const text = sub(src);
      doc.font('Courier').fontSize(8);
      const h = doc.heightOfString(text, { width: W - 20, lineGap: 1.5 }) + 16;
      ensure(h + 6);
      const y = doc.y;
      doc.roundedRect(MARGIN, y, W, h, 5).fill(CODE_BG);
      doc.fillColor(CODE_FG).font('Courier').fontSize(8).text(text, MARGIN + 10, y + 8, { width: W - 20, lineGap: 1.5 });
      doc.y = y + h + 8;
      doc.x = MARGIN;
    };

    const h1 = (title: string) => {
      ensure(60);
      doc.moveDown(0.6);
      doc.font('Helvetica-Bold').fontSize(15).fillColor(BRAND).text(pdfSafe(title), MARGIN, doc.y, { width: W });
      const y = doc.y + 3;
      doc.moveTo(MARGIN, y).lineTo(MARGIN + W, y).lineWidth(1).strokeColor(BRAND).stroke();
      doc.y = y + 10;
    };
    const h2 = (title: string) => {
      ensure(40);
      doc.moveDown(0.3);
      doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(pdfSafe(title), MARGIN, doc.y, { width: W });
      doc.moveDown(0.25);
    };

    // ── Title ──
    doc.rect(0, 0, PAGE_W, 150).fill(BRAND);
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(26).text('Stockily', MARGIN, 48);
    doc.font('Helvetica').fontSize(15).text('Documentation de l’API développeur', MARGIN, 82);
    doc
      .fontSize(9.5)
      .fillColor('#e2dcff')
      .text(`Version ${docs.version}  ·  ${base}  ·  ${new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeZone: 'Africa/Algiers' }).format(new Date())}`, MARGIN, 108);
    doc.y = 180;
    doc.x = MARGIN;

    rich(
      'Connectez Stockily à votre site e-commerce, votre ERP ou vos outils : lisez vos produits et stocks, créez et suivez des commandes, livrez et facturez par API, et recevez les changements en direct par webhook.',
      { size: 10.5 },
    );

    // ── 1. Getting started ──
    h1('1. Principes');
    for (const s of docs.general) {
      h2(s.title);
      rich(s.text);
    }
    h2('Exemples');
    for (const e of docs.examples) code(e);

    // ── 2. Scopes ──
    h1('2. Permissions des clés');
    rich('Une clé a toutes les permissions (`*`, y compris celles ajoutées plus tard) ou une sélection. Elle ne fait jamais plus que ce que le rôle de son propriétaire permet.');
    doc.moveDown(0.3);
    for (const s of docs.scopes) {
      doc.font('Courier').fontSize(9);
      const h = Math.max(14, doc.font('Helvetica').fontSize(9).heightOfString(pdfSafe(s.label), { width: W - 140 })) + 6;
      ensure(h);
      const y = doc.y;
      doc.font('Courier').fontSize(9).fillColor(BRAND).text(s.key, MARGIN, y + 3, { width: 130 });
      doc.font('Helvetica').fontSize(9).fillColor(INK).text(pdfSafe(s.label), MARGIN + 140, y + 3, { width: W - 140 });
      doc.y = y + h;
      doc.moveTo(MARGIN, doc.y).lineTo(MARGIN + W, doc.y).lineWidth(0.5).strokeColor(LINE).stroke();
    }

    // ── 3. Endpoints ──
    h1('3. Points d’accès');
    rich(`Toutes les adresses sont relatives à \`{{BASE}}\`. Entre parenthèses : la permission requise.`);
    for (const g of docs.endpoints) {
      h2(g.group);
      for (const e of g.items) {
        ensure(48);
        const y = doc.y + 2;
        const color = METHOD_COLORS[e.method];
        doc.roundedRect(MARGIN, y, 44, 14, 3).fill(color);
        doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(7.5).text(e.method, MARGIN, y + 3.5, { width: 44, align: 'center' });
        doc.fillColor(INK).font('Courier-Bold').fontSize(9.5).text(`/v1${e.path}`, MARGIN + 52, y + 2.5, { width: W - 52 - 120 });
        doc.fillColor(MUTED).font('Courier').fontSize(8).text(`(${e.scope})`, MARGIN + W - 120, y + 3.5, { width: 120, align: 'right' });
        doc.y = Math.max(doc.y, y + 18);
        rich(e.desc, { x: MARGIN + 52, width: W - 52, size: 9 });
        if (e.params) rich(`Paramètres : ${e.params}`, { x: MARGIN + 52, width: W - 52, size: 8.5, color: MUTED });
        if (e.body) code(e.body);
        doc.moveDown(0.3);
      }
    }

    // ── 4. Webhooks ──
    h1('4. Webhooks');
    rich(docs.webhooks.intro);
    for (const s of docs.webhooks.sections) {
      h2(s.title);
      rich(s.text);
    }
    h2('Événements');
    for (const e of docs.webhooks.events) {
      const h = Math.max(14, doc.font('Helvetica').fontSize(9).heightOfString(pdfSafe(e.label), { width: W - 140 })) + 6;
      ensure(h);
      const y = doc.y;
      doc.font('Courier').fontSize(9).fillColor(BRAND).text(e.key, MARGIN, y + 3, { width: 130 });
      doc.font('Helvetica').fontSize(9).fillColor(INK).text(pdfSafe(e.label), MARGIN + 140, y + 3, { width: W - 140 });
      doc.y = y + h;
      doc.moveTo(MARGIN, doc.y).lineTo(MARGIN + W, doc.y).lineWidth(0.5).strokeColor(LINE).stroke();
    }
    doc.moveDown(0.5);
    for (const s of docs.webhooks.samples) {
      h2(`Vérifier la signature : ${s.label}`);
      code(s.code);
    }

    // ── Footer on every page ──
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const bottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor(MUTED)
        .text(`Stockily · API ${docs.version}`, MARGIN, PAGE_H - 32, { width: W / 2, lineBreak: false })
        .text(`Page ${i - range.start + 1} / ${range.count}`, MARGIN + W / 2, PAGE_H - 32, { width: W / 2, align: 'right', lineBreak: false });
      doc.page.margins.bottom = bottom;
    }

    doc.end();
    return done;
  }
}
