import { companyDb } from "@/db/companyDb";
import { NETSUITE_COMPANY_SETUP_DOMAIN } from "@/config/appSyncConfig";
import { defineSyncDomain } from "@common/db/sync/defineSyncDomain";
import { searchValue } from "./netSuiteSyncRows";
import { liveRows, readOmsNodes, readOmsNodesByKeys } from "./netSuiteSetupReviewReads";

const netSuiteCompanySetupEntity = companyDb.entity(companyDb.tables.netSuiteCompanySetup);

export interface NetSuiteCompanySetupArgs {
  partyId?: string;
}

export const netSuiteCompanySetupDomain = defineSyncDomain({
  name: NETSUITE_COMPANY_SETUP_DOMAIN,
  table: companyDb.tables.netSuiteCompanySetup,
  label: "NetSuite company setup",
  syncClass: "A",
  intervalMs: 300_000,
  async sync(ctx, args: NetSuiteCompanySetupArgs = {}) {
    const partyId = String(args.partyId ?? "").trim();
    if (!partyId) return 0;

    const facilities = await readOmsNodes(
      ctx,
      "facilities",
      "facilityId facilityName externalId facilityType { facilityTypeId parentTypeId }",
      `ownerPartyId:${searchValue(partyId)}`,
    );
    const storeLinks = liveRows(await readOmsNodesByKeys(
      ctx,
      "productStoreFacilities",
      "productStoreId facilityId fromDate thruDate productStore { storeName }",
      "facilityId",
      facilities.map((facility: any) => facility.facilityId),
    ));

    return netSuiteCompanySetupEntity.upsertMany([{
      partyId,
      locations: facilities.map((facility: any) => ({
        facilityId: facility.facilityId,
        facilityName: facility.facilityName,
        externalId: facility.externalId,
        facilityTypeId: facility.facilityType?.facilityTypeId,
        parentTypeId: facility.facilityType?.parentTypeId,
      })),
      storeFacilities: storeLinks.map((link: any) => ({
        productStoreId: link.productStoreId,
        storeName: link.productStore.storeName,
        facilityId: link.facilityId,
      })),
    }]);
  },
});
