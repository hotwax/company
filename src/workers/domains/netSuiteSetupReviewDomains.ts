import { companyDb } from "@/db/companyDb";
import { isPhysicalFacility } from "@/utils/netSuiteMappings";
import { NETSUITE_REVIEW_DEPARTMENTS_DOMAIN, NETSUITE_REVIEW_LOCATIONS_DOMAIN, NETSUITE_REVIEW_SHARING_DOMAIN } from "@/config/appSyncConfig";
import { defineSyncDomain } from "@common/db/sync/defineSyncDomain";
import {
  FACILITY_AUDIT_SOURCES, ORGANIZATION_AUDIT_SOURCES, liveRows, newestLastChange, readLastChanges,
  readNetSuiteList, readNetSuiteSharing, readOmsNodes, unique, yesNo,
} from "./netSuiteSetupReviewReads";

const reviewLocationEntity = companyDb.entity(companyDb.tables.netSuiteReviewLocations);
const reviewFacilityEntity = companyDb.entity(companyDb.tables.netSuiteReviewFacilities);
const reviewDepartmentEntity = companyDb.entity(companyDb.tables.netSuiteReviewDepartments);
const reviewDepartmentPartyEntity = companyDb.entity(companyDb.tables.netSuiteReviewDepartmentParties);
const reviewSharingEntity = companyDb.entity(companyDb.tables.netSuiteReviewSharing);
const accountFeatureEntity = companyDb.entity(companyDb.tables.netSuiteAccountFeatures);

export const netSuiteReviewLocationsDomain = defineSyncDomain({
  name: NETSUITE_REVIEW_LOCATIONS_DOMAIN,
  table: companyDb.tables.netSuiteReviewLocations,
  label: "NetSuite setup review: locations",
  syncClass: "A",
  intervalMs: 600_000,
  async sync(ctx) {
    const netSuiteLocations = await readNetSuiteList(ctx, "netsuite/locations", "netSuiteLocations");
    const checkedFacilities = await readNetSuiteList(ctx, "netsuite/facilityLocations/changes", "facilityLocations");
    const facilities = await readOmsNodes(ctx, "facilities", "facilityId facilityName externalId ownerPartyId facilityTypeId facilityType { facilityTypeId parentTypeId }");
    const locationFacilityIds = facilities.filter((facility: any) => isPhysicalFacility(facility) && facility.externalId).map((facility: any) => facility.facilityId);
    const lastChanges = await readLastChanges(ctx, FACILITY_AUDIT_SOURCES, locationFacilityIds);
    const checkByFacilityId = new Map(checkedFacilities.map((checked: any) => [checked.facilityId, checked]));

    await reviewFacilityEntity.snapshotReplace(facilities.map((facility: any) => {
      const checked = checkByFacilityId.get(facility.facilityId);
      return {
        facilityId: facility.facilityId,
        facilityName: facility.facilityName,
        externalId: facility.externalId,
        ownerPartyId: facility.ownerPartyId,
        facilityTypeId: facility.facilityTypeId,
        facilityType: facility.facilityType,
        targetOwnerPartyId: checked?.ownerPartyId,
        changes: checked?.changes ?? [],
        refusals: checked?.refusals ?? [],
        lastChange: lastChanges[facility.facilityId],
      };
    }));
    const { written } = await reviewLocationEntity.snapshotReplace(netSuiteLocations.map((location: any) => ({
      netSuiteLocationId: String(location.netSuiteId),
      name: location.name,
      subsidiaryId: location.subsidiaryId,
      isInactive: yesNo(location.isInactive),
    })));
    return written;
  },
});

export const netSuiteReviewDepartmentsDomain = defineSyncDomain({
  name: NETSUITE_REVIEW_DEPARTMENTS_DOMAIN,
  table: companyDb.tables.netSuiteReviewDepartments,
  label: "NetSuite setup review: departments",
  syncClass: "A",
  intervalMs: 600_000,
  async sync(ctx) {
    const checkedDepartments = await readNetSuiteList(ctx, "netsuite/departmentOrganizations/changes", "departmentOrganizations");
    const departmentRoleParties = await readOmsNodes(ctx, "parties", "partyId externalId groupName", "roleTypeId:DEPARTMENT");
    const departmentLinks = liveRows(await readOmsNodes(
      ctx, "facilityParties", "facilityId fromDate thruDate party { partyId externalId groupName }", "roleTypeId:DEFAULT_DEPARTMENT",
    ));

    const departmentParties = [...departmentRoleParties, ...departmentLinks.map((link: any) => link.party)];
    const departmentPartyById = new Map(departmentParties.map((party: any) => [party.partyId, party]));
    const holderPartyIds = unique(checkedDepartments.flatMap((checked: any) => checked.organizationPartyIds));
    const organizationChanges = await readLastChanges(ctx, ORGANIZATION_AUDIT_SOURCES, holderPartyIds);

    await reviewDepartmentPartyEntity.snapshotReplace([...departmentPartyById.values()].map((party: any) => ({
      partyId: party.partyId,
      externalId: party.externalId,
      groupName: party.groupName,
    })));
    const { written } = await reviewDepartmentEntity.snapshotReplace(checkedDepartments.map((checked: any) => ({
      netSuiteDepartmentId: String(checked.netSuiteDepartmentId),
      name: checked.departmentName,
      isInactive: yesNo(checked.isInactive),
      organizationPartyIds: checked.organizationPartyIds,
      companyPartyIds: checked.companyPartyIds,
      changes: checked.changes,
      refusals: checked.refusals,
      groupName: checked.organizationPartyIds.length === 1 ? departmentPartyById.get(checked.organizationPartyIds[0])?.groupName : undefined,
      lastChange: newestLastChange(checked.organizationPartyIds, organizationChanges),
    })));
    return written;
  },
});

export const netSuiteReviewSharingDomain = defineSyncDomain({
  name: NETSUITE_REVIEW_SHARING_DOMAIN,
  table: companyDb.tables.netSuiteReviewSharing,
  label: "NetSuite setup review: location sharing",
  syncClass: "A",
  intervalMs: 600_000,
  async sync(ctx) {
    const { sharingEnabled, relationships } = await readNetSuiteSharing(ctx);
    await accountFeatureEntity.upsertMany([{ featureId: "LOCATION_SHARING", isEnabled: yesNo(sharingEnabled) }]);
    const { written } = await reviewSharingEntity.snapshotReplace(relationships.map((relationship: any) => ({
      relationshipId: String(relationship.netSuiteId),
      originatingSubsidiaryId: relationship.originatingSubsidiaryId,
      originatingSubsidiaryName: relationship.originatingSubsidiaryName,
      inventorySubsidiaryId: relationship.inventorySubsidiaryId,
      inventorySubsidiaryName: relationship.inventorySubsidiaryName,
      allowsFulfillment: yesNo(relationship.allowsFulfillment),
      allowsCustomerReturn: yesNo(relationship.allowsCustomerReturn),
      allLocationsForFulfillment: yesNo(relationship.allLocationsForFulfillment),
      allLocationsForCustomerReturn: yesNo(relationship.allLocationsForCustomerReturn),
      isInactive: yesNo(relationship.isInactive),
    })));
    return written;
  },
});
