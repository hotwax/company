import { companyDb } from "@/db/companyDb";
import { NETSUITE_SUBSIDIARIES_DOMAIN } from "@/config/appSyncConfig";
import { defineSyncDomain } from "@common/db/sync/defineSyncDomain";
import {
  ORGANIZATION_AUDIT_SOURCES, newestLastChange, readLastChanges, readNetSuiteList, readPartyGroupNames, unique, yesNo,
} from "./netSuiteSetupReviewReads";

const netSuiteSubsidiaryEntity = companyDb.entity(companyDb.tables.netSuiteSubsidiaries);

export const netSuiteSubsidiariesDomain = defineSyncDomain({
  name: NETSUITE_SUBSIDIARIES_DOMAIN,
  table: companyDb.tables.netSuiteSubsidiaries,
  label: "NetSuite subsidiaries",
  syncClass: "A",
  intervalMs: 300_000,
  async sync(ctx) {
    const netSuiteSubsidiaries = await readNetSuiteList(ctx, "netsuite/subsidiaries", "subsidiaries");
    const checkedSubsidiaries = await readNetSuiteList(ctx, "netsuite/subsidiaryOrganizations/changes", "subsidiaryOrganizations");
    const holderPartyIds = unique(checkedSubsidiaries.flatMap((checked: any) => checked.organizationPartyIds));
    const groupNames = await readPartyGroupNames(ctx, holderPartyIds);
    const lastChanges = await readLastChanges(ctx, ORGANIZATION_AUDIT_SOURCES, holderPartyIds);
    const netSuiteSubsidiaryById = new Map(netSuiteSubsidiaries.map((subsidiary: any) => [String(subsidiary.subsidiaryId), subsidiary]));

    const subsidiaries = checkedSubsidiaries
      .filter((checked: any) => netSuiteSubsidiaryById.has(String(checked.subsidiaryId)))
      .map((checked: any, sequence: number) => {
        const subsidiary = netSuiteSubsidiaryById.get(String(checked.subsidiaryId));
        return {
          subsidiaryId: String(checked.subsidiaryId),
          name: subsidiary.name,
          parentId: subsidiary.parentId,
          country: subsidiary.country,
          currencyId: subsidiary.currencyId,
          isElimination: yesNo(subsidiary.isElimination),
          isInactive: yesNo(subsidiary.isInactive),
          sequence,
          organizationPartyIds: checked.organizationPartyIds,
          parentPartyId: checked.parentPartyId,
          roleTypeIds: checked.roleTypeIds,
          changes: checked.changes,
          refusals: checked.refusals,
          groupName: checked.organizationPartyIds.length === 1 ? groupNames[checked.organizationPartyIds[0]] : undefined,
          lastChange: newestLastChange(checked.organizationPartyIds, lastChanges),
        };
      });

    const { written } = await netSuiteSubsidiaryEntity.snapshotReplace(subsidiaries);
    return written;
  },
});
