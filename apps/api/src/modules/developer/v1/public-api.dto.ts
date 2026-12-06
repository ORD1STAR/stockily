import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

// Public, versioned contract of the developer API (/api/v1). Kept separate
// from the app's internal DTOs on purpose: the web app can evolve its own
// payloads freely without breaking integrations, and every field an
// integration may send is listed (and bounded) here. Unknown fields are
// rejected (global ValidationPipe: whitelist + forbidNonWhitelisted).

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
/** "a,b,c" (or repeated ?x=a&x=b) → ["a","b","c"] */
const csv = ({ value }: { value: unknown }) =>
  (Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [])
    .map((v) => String(v).trim())
    .filter(Boolean);

export class PageQuery {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100_000)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class ListProductsQuery extends PageQuery {
  /** Only this site's stock (default: every site the key's owner can see). */
  @IsOptional()
  @IsUUID()
  siteId?: string;

  /** Text search in name, SKU and barcode. */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Transform(csv)
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  ids?: string[];

  @IsOptional()
  @Transform(csv)
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  sku?: string[];

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  barcode?: string;

  /** Famille. */
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  /** sellable (default) = simple products + variants, i.e. what can be put on an order. */
  @IsOptional()
  @IsIn(['sellable', 'simple', 'variant', 'model', 'all'])
  type?: 'sellable' | 'simple' | 'variant' | 'model' | 'all';

  /** Stock status over the selected site(s): ok | low | out. */
  @IsOptional()
  @IsIn(['ok', 'low', 'out'])
  stockStatus?: 'ok' | 'low' | 'out';
}

export class ListCustomersQuery extends PageQuery {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  search?: string;
}

export const ORDER_STATUSES = ['draft', 'confirmed', 'partially_delivered', 'delivered', 'partially_invoiced', 'invoiced', 'cancelled'] as const;

export class ListOrdersQuery extends PageQuery {
  @IsOptional()
  @IsIn(['order', 'quote'])
  kind?: 'order' | 'quote';

  @IsOptional()
  @Transform(csv)
  @IsArray()
  @IsIn(ORDER_STATUSES, { each: true })
  status?: string[];

  @IsOptional()
  @IsUUID()
  siteId?: string;

  @IsOptional()
  @IsUUID()
  customerId?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(40)
  number?: string;

  /** Created at or after (ISO 8601). */
  @IsOptional()
  @IsISO8601()
  createdFrom?: string;

  /** Created strictly before (ISO 8601). */
  @IsOptional()
  @IsISO8601()
  createdTo?: string;
}

export class ListInvoicesQuery extends PageQuery {
  @IsOptional()
  @Transform(csv)
  @IsArray()
  @IsIn(['draft', 'unpaid', 'partially_paid', 'paid', 'void'], { each: true })
  status?: string[];

  @IsOptional()
  @IsUUID()
  customerId?: string;

  @IsOptional()
  @IsUUID()
  orderId?: string;

  @IsOptional()
  @IsISO8601()
  issuedFrom?: string;

  @IsOptional()
  @IsISO8601()
  issuedTo?: string;
}

export class CreateOrderLineV1 {
  /** Product id, or `sku` — exactly one, or neither for a free (service) line. */
  @IsOptional()
  @IsUUID()
  productId?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  sku?: string;

  /** Required for a line without product; defaults to the product name. */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(300)
  description?: string;

  @IsNumber({ maxDecimalPlaces: 3 })
  @IsPositive()
  @Max(10_000_000)
  quantity!: number;

  /** HT. Omitted = the customer's price (negotiated price, else tier price). */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000_000)
  unitPrice?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  discountPercent?: number;

  @IsOptional()
  @IsUUID()
  taxRateId?: string;
}

export class CreateOrderV1 {
  /** order (default) reserves stock at once; quote is a non-binding devis. */
  @IsOptional()
  @IsIn(['order', 'quote'])
  kind?: 'order' | 'quote';

  @IsUUID()
  siteId!: string;

  @IsUUID()
  customerId!: string;

  @IsOptional()
  @IsISO8601()
  expectedDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  /** Accept the order even if a product is short at the site (backorder). Default false: refused. */
  @IsOptional()
  @IsBoolean()
  allowBackorder?: boolean;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => CreateOrderLineV1)
  lines!: CreateOrderLineV1[];
}

export class ConfirmOrderV1 {
  @IsOptional()
  @IsBoolean()
  allowBackorder?: boolean;
}

export class LineQuantityV1 {
  @IsUUID()
  lineId!: string;

  @IsNumber({ maxDecimalPlaces: 3 })
  @IsPositive()
  @Max(10_000_000)
  quantity!: number;
}

export class DeliverOrderV1 {
  /** Lines and quantities to deliver. Omitted = everything still to deliver. */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => LineQuantityV1)
  lines?: LineQuantityV1[];

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

export class InvoiceOrderV1 {
  /** Invoice these delivery notes of the order (the invoice is finalized at once, like in the app). */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  deliveryIds?: string[];

  /** Invoice these not-yet-delivered quantities directly. */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => LineQuantityV1)
  lines?: LineQuantityV1[];

  /** Direct invoice only: finalize it (legal number, stock out) instead of leaving a draft. */
  @IsOptional()
  @IsBoolean()
  finalize?: boolean;
}

export class CreateCustomerV1 {
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Matches(/^[A-Za-z0-9_\-.]{1,30}$/, { message: 'code : 1 à 30 caractères (lettres, chiffres, _ - .)' })
  code?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(40)
  phone?: string;

  @IsOptional()
  @Transform(trim)
  @IsEmail()
  @MaxLength(200)
  email?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  address?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(40)
  nif?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(40)
  nis?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(40)
  rc?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(40)
  taxArticle?: string;

  /** 1 = prix détail, 2 = prix gros. */
  @IsOptional()
  @IsIn([1, 2])
  priceTier?: 1 | 2;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  paymentTermsNetDays?: number;
}
