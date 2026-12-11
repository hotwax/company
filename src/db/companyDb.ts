/**
 * Company Dexie database instance.
 *
 * Scoped per OMS instance, so switching instances lands on a different IndexedDB database
 * instead of reading the previous tenant's rows.
 *
 * Deep imports, never the `@common/db` barrel: the barrel re-exports modules that import
 * `vue`, and the sync worker imports this file — Vite must emit that chunk as a single iife.
 * This module must likewise never import `commonUtil`; `main.ts` registers the resolver.
 */

import { defineAppDb } from "@common/db/model/defineAppDb";
import { mergeSchemas } from "@common/db/model/defineSchema";
import { commonSchema } from "@common/db/schema/commonSchema";
import { companySchema } from "./companySchema";

/**
 * The 17 seed tables Company takes wholesale from the framework. Each was verified field-by-field
 * against Company's pre-adoption config to be a genuine drop-in equivalent.
 */
const COMPANY_SEED_TABLES = [
  "productStores",
  "statuses",
  "enums",
  "enumTypes",
  "facilities",
  "facilityTypes",
  "facilityGroups",
  "geos",
  "geoAssocs",
  "carriers",
  "shipmentMethodTypes",
  "paymentMethodTypes",
  "roleTypes",
  "shopifyShops",
  "groupFacilities",
  "carrierShipmentMethods",
  "productStoreFacilities",
] as const;

export const companyDb = defineAppDb({
  suffix: "CompanyDB",
  // v2: added the two shopifyLocationInventory* stores.
  // v3: main's inventory ledger, fulfillment sync and Shopify location re-key (`shopId|facilityId`).
  //     Every `eventTypeId` also gained an `SIE_` prefix, so pre-release ledger rows must not survive.
  // v4: restored fields screens read (seed tables and several own tables), re-keyed
  //     facilityIdentifications on fromDate and shopifyTransferPending on its artifact.
  // v5: re-keyed enumGroupMembers on fromDate, so an expired membership and its re-added
  //     replacement are two rows rather than one.
  // v6: added dataManagerErrorRecords (the DataManager error files ShopifySyncDB used to hold).
  // v7: inventoryChannels gained channelTypeEnumId (physical, pre-order, back-order) and both
  //     inventory ledgers gained resetInventoryLevel (Y = an absolute quantity, not a delta);
  //     added productStoreFacilityPurposes (the stores' pre-order and back-order parking).
  // v8: added shopifyMetafieldAdjustments (inventory events that carry only a metafield revision).
  // v9: added documentTemplates (packing slip and pick list templates, fetched when opened).
  // v10: documentTemplates gained sourceParameter (what a document type prints from).
  // v11: shopifyCarrierShipments keyed by shopId + shopifyShippingMethod (several Shopify names per method).
  version: 11,
  schema: mergeSchemas(commonSchema.pick([...COMPANY_SEED_TABLES]), companySchema),
});

// Default resolver for unit tests / fallback before main.ts or worker harness registers the live resolver.
companyDb.setOmsInstanceResolver(() => "default");

