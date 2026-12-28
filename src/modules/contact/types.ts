export interface ApprovedContactConfig {
  version: string | null;
  approved: boolean;
  phone: string | null;
  url: string | null;
  hours?: string | null;
  valid_until: string | null;
  revoked_at?: string | null;
}
