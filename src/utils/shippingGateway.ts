/** Pure helpers for Unigate credentials and carrier configurations. */

/** `shippingGatewayAuthId` is a Moqui `id` column. */
const AUTH_ID_MAX_LENGTH = 40;

const compact = (value?: string | null) => String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const slug = (value?: string | null) => String(value || "").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");

/** A gateway belongs to a carrier when their ids match ignoring case and separators (CANADA_POST / CANADAPOST). */
export const isGatewayForCarrier = (shippingGatewayConfigId?: string, carrierPartyId?: string): boolean =>
  Boolean(compact(shippingGatewayConfigId)) && compact(shippingGatewayConfigId) === compact(carrierPartyId);

/**
 * Unigate keys credentials on the id alone, across tenants, and saving an existing id overwrites it.
 * So the id carries the tenant and is never one already in use.
 */
export function buildGatewayAuthId(
  tenantId: string,
  shippingGatewayConfigId: string,
  existingIds: string[],
): string {
  const base = [slug(tenantId), slug(shippingGatewayConfigId)].filter(Boolean).join("_");
  const taken = new Set(existingIds.map((id) => id.toUpperCase()));
  let candidate = base.slice(0, AUTH_ID_MAX_LENGTH);
  for(let suffix = 2; taken.has(candidate); suffix++) {
    candidate = `${base.slice(0, AUTH_ID_MAX_LENGTH - String(suffix).length - 1)}_${suffix}`;
  }

  return candidate;
}

type CarrierConfigScope = {
  carrierPartyId?: string;
  productStoreId?: string;
  facilityId?: string | null;
};

/** Rows for one carrier and store; an empty facilityId means the store default. */
export const carrierConfigsFor = <T extends CarrierConfigScope>(
  configs: T[],
  carrierPartyId: string,
  productStoreId: string,
  facilityId = "",
): T[] => configs.filter((config) =>
    config.carrierPartyId === carrierPartyId &&
    config.productStoreId === productStoreId &&
    (config.facilityId || "") === facilityId);
