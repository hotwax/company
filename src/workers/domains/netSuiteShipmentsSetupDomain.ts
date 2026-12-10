import { companyDb } from "@/db/companyDb";
import { NETSUITE_SHIPMENTS_SETUP_DOMAIN } from "@/config/appSyncConfig";
import { defineSyncDomain } from "@common/db/sync/defineSyncDomain";
import { workerGet } from "@common/core/workerRemoteApi";
import type { SyncContext } from "@common/db/types";
import { isLive } from "@/utils/netSuiteMappings";
import { readOmsNodes, readOmsNodesByKeys } from "./netSuiteSetupReviewReads";

const netSuiteShipmentsSetupEntity = companyDb.entity(companyDb.tables.netSuiteShipmentsSetup);
const NETSUITE_FULFILLMENT_GROUP_ID = "NETSUITE_FULFILLMENT";

async function readWarehouses(ctx: SyncContext) {
  const members = await readOmsNodes(ctx, "facilityGroupMembers", "facilityId thruDate", `facilityGroupId:${NETSUITE_FULFILLMENT_GROUP_ID}`);
  const facilityIds = [...new Set(members.filter((member) => isLive(member, Date.now())).map((member) => member.facilityId))];
  const facilities = await readOmsNodesByKeys(ctx, "facilities", "facilityId facilityName externalId", "facilityId", facilityIds);

  return {
    warehouseCount: facilityIds.length,
    warehousesWithoutId: facilities.filter((facility) => !facility.externalId),
  };
}

export const netSuiteShipmentsSetupDomain = defineSyncDomain({
  name: NETSUITE_SHIPMENTS_SETUP_DOMAIN,
  table: companyDb.tables.netSuiteShipmentsSetup,
  label: "NetSuite shipments setup",
  syncClass: "A",
  intervalMs: 60_000,
  async sync(ctx) {
    const [setup, warehouses] = await Promise.all([
      workerGet(ctx, "netsuite/shipmentsFromNetSuite/setup", {}),
      readWarehouses(ctx),
    ]);
    return netSuiteShipmentsSetupEntity.upsertMany([{
      flow: "shipmentsFromNetSuite",
      warehouseCount: warehouses.warehouseCount,
      warehousesWithoutId: warehouses.warehousesWithoutId,
      readShipmentCount: setup.readShipmentCount,
      unmappedShipMethodIds: setup.unmappedShipMethodIds ?? [],
      shipmentsWithoutCarrierCount: setup.shipmentsWithoutCarrierCount,
      oldFeedJobNames: setup.oldFeedJobNames ?? [],
      oldFeedJobNamesOn: setup.oldFeedJobNamesOn ?? [],
    }]);
  },
});
