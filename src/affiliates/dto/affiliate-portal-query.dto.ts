import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';

export const AFFILIATE_REFERRAL_STATES = [
  'signup',
  'active',
  'cancelled',
] as const;
export type AffiliateReferralState = (typeof AFFILIATE_REFERRAL_STATES)[number];

export const AFFILIATE_COMMISSION_STATES = [
  'maturing',
  'available',
  'paid',
] as const;
export type AffiliateCommissionState =
  (typeof AFFILIATE_COMMISSION_STATES)[number];

export const AFFILIATE_REPORT_GROUPS = ['day', 'month'] as const;
export type AffiliateReportGroup = (typeof AFFILIATE_REPORT_GROUPS)[number];

class AffiliatePageQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10_000)
  page: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  perPage: number = 20;
}

export class AffiliateReferralsQueryDto extends AffiliatePageQueryDto {
  @IsOptional()
  @IsIn(['all', ...AFFILIATE_REFERRAL_STATES])
  state: 'all' | AffiliateReferralState = 'all';
}

export class AffiliateCommissionsQueryDto extends AffiliatePageQueryDto {
  @IsOptional()
  @IsIn(['all', ...AFFILIATE_COMMISSION_STATES])
  state: 'all' | AffiliateCommissionState = 'all';
}

export class AffiliateReportsQueryDto {
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from: string;

  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to: string;

  @IsOptional()
  @IsIn(AFFILIATE_REPORT_GROUPS)
  groupBy: AffiliateReportGroup = 'day';
}
