import { companyDb } from "@/db/companyDb";
import { NETSUITE_SHIPMENTS_SETUP_DOMAIN } from "@/config/appSyncConfig";
import { defineSyncDomain } from "@common/db/sync/defineSyncDomain";
import { workerGet } from "@common/core/workerRemoteApi";
import type { SyncContext } from "@common/db/types";
import { isInForce } from "@/utils/netSuiteMappings";
import { readOmsNodes, readOmsNodesByKeys } from "./netSuiteSetupReviewReads";

const netSuiteShipmentsSetupEntity = companyDb.entity(companyDb.tables.netSuiteShipmentsSetup);
const NETSUITE_FULFILLMENT_GROUP_ID = "NETSUITE_FULFILLMENT";
const NETSUITE_LOCATION_ID_PATTERN = /^\d+$/;

async function readWarehouses(ctx: SyncContext) {
  const members = await readOmsNodes(ctx, "facilityGroupMembers", "facilityId fromDate thruDate", `facilityGroupId:${NETSUITE_FULFILLMENT_GROUP_ID}`);
  const facilityIds = [...new Set(members.filter((member) => isInForce(member, Date.now())).map((member) => member.facilityId))];
  const facilities = await readOmsNodesByKeys(ctx, "facilities", "facilityId facilityName externalId", "facilityId", facilityIds);

  return {
    warehouseCount: facilityIds.length,
    warehousesWithoutId: facilities
      .filter((facility) => !NETSUITE_LOCATION_ID_PATTERN.test(facility.externalId ?? ""))
      .sort((first, second) => first.facilityId.localeCompare(second.facilityId)),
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
    if(typeof setup?.readShipmentCount !== "number") {
      throw new Error("netsuite/shipmentsFromNetSuite/setup gave no shipment count");
    }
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
