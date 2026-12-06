import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CreateWebhookDto {
  @Transform(trim)
  @IsString()
  @MinLength(8)
  @MaxLength(2048)
  url!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  description?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @IsString({ each: true })
  events!: string[];

  /** Step-up: the account password. */
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  password!: string;
}

export class UpdateWebhookDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(8)
  @MaxLength(2048)
  url?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  description?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @IsString({ each: true })
  events?: string[];

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class WebhookPasswordDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  password!: string;
}
