import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export const KEY_LIFETIMES_DAYS = [7, 30, 90, 180, 365] as const;

export class CreateApiKeyDto {
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  name!: string;

  /** Scope keys, or ["*"] for every permission. Checked against the catalogue in the service. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(30)
  @IsString({ each: true })
  scopes!: string[];

  /** Days until the key stops working; null = never expires. */
  @IsOptional()
  @IsIn([...KEY_LIFETIMES_DAYS, null])
  expiresInDays?: number | null;

  /** Optional IP / CIDR allowlist. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  allowedIps?: string[];

  /** Step-up: the account password, re-entered to create a credential. */
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  password!: string;
}

export class UpdateApiKeyDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  name?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  allowedIps?: string[];
}
