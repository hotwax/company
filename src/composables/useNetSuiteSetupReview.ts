import { computed, ref } from "vue";
import { alertController } from "@ionic/vue";
import { api, commonUtil, emitter, logger, translate, useLiveEntity } from "@common";
import { serviceState } from "@common/db";
import { companyDb } from "@/db/companyDb";
import { resyncDomain } from "@/db/appDbSync";
import {
  NETSUITE_REVIEW_DEPARTMENTS_DOMAIN, NETSUITE_REVIEW_LOCATIONS_DOMAIN, NETSUITE_REVIEW_SHARING_DOMAIN, NETSUITE_SUBSIDIARIES_DOMAIN,
} from "@/config/appSyncConfig";
import { readableError, useNetSuiteConnection, useNetSuiteSubsidiaries } from "@/composables/useNetSuiteSubsidiaries";
import { isPhysicalFacility } from "@/utils/netSuiteMappings";

const SUBSIDIARY_REFUSALS_FIXED_BY_HAND = ["MORE_THAN_ONE_ORGANIZATION", "ELIMINATION_HAS_ORGANIZATION"];
const DEPARTMENT_REFUSALS_FIXED_BY_HAND = ["MORE_THAN_ONE_ORGANIZATION", "COMPANY_NOT_SET_UP"];

const ROLE_NAMES: Record<string, string> = {
  INTERNAL_ORGANIZATIO: "Internal Organization",
  SUBSIDIARY: "Subsidiary",
  PARENT_ORGANIZATION: "Parent Organization",
  DEPARTMENT: "Department",
};

export type ReviewStatus = "MATCHES" | "NEW" | "DIFFERS" | "CANNOT_SAVE";

export const REVIEW_STATUS_LABELS: Record<ReviewStatus, string> = {
  MATCHES: "Matches", NEW: "New", DIFFERS: "Differs", CANNOT_SAVE: "Cannot save",
};
export const REVIEW_STATUS_COLORS: Record<ReviewStatus, string> = {
  MATCHES: "success", NEW: "primary", DIFFERS: "warning", CANNOT_SAVE: "danger",
};

interface CheckedRow {
  changes: any[];
  refusals: { reason: string; message: string }[];
}

const byNumericId = (field: string) => (first: any, second: any) => Number(first[field]) - Number(second[field]);
export const bySequence = (first: any, second: any) => first.sequence - second.sequence;
const hasRefusal = (row: CheckedRow, reasons: string[]) => row.refusals.some((refusal) => reasons.includes(refusal.reason));
const waitsForParent = (row: CheckedRow) => row.refusals.length > 0 && row.refusals.every((refusal) => refusal.reason === "PARENT_NOT_SET_UP");
const isSaveable = (row: CheckedRow) => row.changes.length > 0 || waitsForParent(row);
const sameName = (first?: string, second?: string) => (first ?? "").trim().toLowerCase() === (second ?? "").trim().toLowerCase();

export function reviewStatus(row: CheckedRow, hasHolder: boolean): ReviewStatus {
  if (isSaveable(row)) return hasHolder ? "DIFFERS" : "NEW";
  if (row.refusals.length) return "CANNOT_SAVE";
  return "MATCHES";
}

function reviewList(table: any, domain: string, idField: string) {
  const { records, hydrated } = useLiveEntity<any>(table);
  const loadError = computed(() => readableError(serviceState.errors[domain]));
  const isFirstPassPending = computed(() => !serviceState.syncedAt[domain] && !loadError.value && !serviceState.errors.__start);
  return {
    rows: computed(() => [...records.value].sort(byNumericId(idField))),
    hydrated,
    loadError,
    isLoading: computed(() => !hydrated.value || (!records.value.length && isFirstPassPending.value)),
  };
}

export function useReviewText() {
  const { companyName, subsidiaryName } = useNetSuiteSubsidiaries();
  const none = () => translate("none");
  const roleName = (roleTypeId: string) => translate(ROLE_NAMES[roleTypeId] ?? roleTypeId);

  function describeChange(change: any): string {
    switch (change.change) {
      case "CREATE_ORGANIZATION":
      case "CREATE_DEPARTMENT_ORGANIZATION":
        return translate("Organization: none → new organization {name}", { name: change.toValue ?? "" });
      case "ADD_ROLE":
        return translate("Role: add {role}", { role: roleName(change.roleTypeId) });
      case "SET_NAME":
        return translate("Name: {from} → {to}", { from: change.fromValue ?? none(), to: change.toValue });
      case "LINK_PARENT":
        return translate("Parent: {from} → {to}", { from: none(), to: companyName(change.toValue) ?? none() });
      case "END_PARENT_LINK":
        return translate("Parent: {from} → {to}", { from: companyName(change.fromValue) ?? none(), to: none() });
      case "LINK_COMPANY":
        return translate("Company: add {company}", { company: companyName(change.toValue) ?? none() });
      case "END_COMPANY_LINK":
        return translate("Company: remove {company}", { company: companyName(change.fromValue) ?? none() });
      case "SET_LOCATION_ID":
        return translate("NetSuite ID: {from} → {to}", { from: change.fromValue ?? none(), to: change.toValue });
      case "SET_OWNER":
        return translate("OMS company: {from} → {to}", { from: companyName(change.fromValue) ?? none(), to: companyName(change.toValue) ?? none() });
      case "END_DEPARTMENT_MAPPING":
        return translate("Department: {from} → {to}", { from: change.fromValue ?? none(), to: none() });
      case "MAP_DEPARTMENT":
        return translate("Department: {from} → {to}", { from: change.fromValue ?? none(), to: change.toValue });
      case "SET_RETURN_DEPARTMENT":
        return translate("Return department: {from} → {to}", { from: change.fromValue ?? none(), to: change.toValue });
      default:
        return change.change;
    }
  }

  function lastChangeLine(lastChange?: { changedByUserId?: string; changedDate: number; changeReason?: string }): string | undefined {
    if (!lastChange) return undefined;
    const line = translate("Last changed by {user}, {date}", { user: lastChange.changedByUserId ?? "", date: commonUtil.getDateAndTime(lastChange.changedDate) });
    return lastChange.changeReason ? `${line}. ${lastChange.changeReason}` : line;
  }

  return { describeChange, lastChangeLine, companyName, subsidiaryName };
}

export function useNetSuiteSetupReview() {
  const subsidiaries = reviewList(companyDb.tables.netSuiteSubsidiaries, NETSUITE_SUBSIDIARIES_DOMAIN, "subsidiaryId");
  const locations = reviewList(companyDb.tables.netSuiteReviewLocations, NETSUITE_REVIEW_LOCATIONS_DOMAIN, "netSuiteLocationId");
  const departments = reviewList(companyDb.tables.netSuiteReviewDepartments, NETSUITE_REVIEW_DEPARTMENTS_DOMAIN, "netSuiteDepartmentId");
  const sharing = reviewList(companyDb.tables.netSuiteReviewSharing, NETSUITE_REVIEW_SHARING_DOMAIN, "relationshipId");
  const { records: facilityRecords } = useLiveEntity<any>(companyDb.tables.netSuiteReviewFacilities);
  const { records: departmentParties } = useLiveEntity<any>(companyDb.tables.netSuiteReviewDepartmentParties);
  const { records: departmentMappings } = useLiveEntity<any>(companyDb.tables.netSuiteReviewDepartmentMappings);
  const { records: accountFeatures } = useLiveEntity<any>(companyDb.tables.netSuiteAccountFeatures);

  const physicalFacilities = computed(() => facilityRecords.value
    .filter(isPhysicalFacility)
    .sort((first: any, second: any) => String(first.facilityName ?? first.facilityId).localeCompare(String(second.facilityName ?? second.facilityId))));
  const facilitiesWithoutId = computed(() => physicalFacilities.value.filter((facility: any) => !facility.externalId));
  const facilitiesWithId = computed(() => physicalFacilities.value.filter((facility: any) => facility.externalId));
  const facilityCountByNetSuiteId = computed(() => {
    const counts: Record<string, number> = {};
    facilitiesWithId.value.forEach((facility: any) => { counts[facility.externalId] = (counts[facility.externalId] ?? 0) + 1; });
    return counts;
  });
  const isSharedNetSuiteId = (facility: any) => facilityCountByNetSuiteId.value[facility.externalId] > 1;

  const locationSections = computed(() => {
    const heldNetSuiteIds = new Set(facilitiesWithId.value.map((facility: any) => facility.externalId));
    return {
      differs: facilitiesWithId.value.filter((facility: any) => isSaveable(facility) && !isSharedNetSuiteId(facility)),
      byHand: facilitiesWithId.value.filter((facility: any) => facility.refusals.length || isSharedNetSuiteId(facility)),
      unused: locations.rows.value.filter((location: any) => location.isInactive !== "Y" && !heldNetSuiteIds.has(location.netSuiteLocationId)),
      matching: facilitiesWithId.value.filter((facility: any) => !isSaveable(facility) && !facility.refusals.length && !isSharedNetSuiteId(facility)),
    };
  });

  const subsidiarySections = computed(() => {
    const rows = subsidiaries.rows.value;
    const byHand = rows.filter((row: any) => hasRefusal(row, SUBSIDIARY_REFUSALS_FIXED_BY_HAND));
    const differs = rows.filter((row: any) => isSaveable(row) && !byHand.includes(row));
    const matching = rows.filter((row: any) => !row.changes.length && !row.refusals.length);
    const unused = rows.filter((row: any) => !differs.includes(row) && !byHand.includes(row) && !matching.includes(row));
    return { differs, byHand, unused, matching };
  });

  const netSuiteDepartmentIds = computed(() => new Set(departments.rows.value.map((department: any) => department.netSuiteDepartmentId)));
  const departmentSections = computed(() => {
    const rows = departments.rows.value;
    const byHand = rows.filter((row: any) => hasRefusal(row, DEPARTMENT_REFUSALS_FIXED_BY_HAND));
    const differs = rows.filter((row: any) => isSaveable(row) && !byHand.includes(row));
    const matching = rows.filter((row: any) => !row.changes.length && !row.refusals.length);
    const unused = rows.filter((row: any) => !differs.includes(row) && !byHand.includes(row) && !matching.includes(row));
    return { differs, byHand, unused, matching };
  });
  const departmentsWithUnknownId = computed(() => departmentParties.value
    .filter((party: any) => !netSuiteDepartmentIds.value.has(party.externalId))
    .sort((first: any, second: any) => String(first.partyId).localeCompare(String(second.partyId))));

  const storeDepartments = computed(() => {
    const mappingByFacilityId = new Map(departmentMappings.value.map((mapping: any) => [mapping.facilityId, mapping]));
    return physicalFacilities.value.map((facility: any) => ({ facility, mapping: mappingByFacilityId.get(facility.facilityId) }));
  });
  const departmentsOpenTo = (ownerPartyId?: string) => departments.rows.value
    .filter((department: any) => department.isInactive !== "Y" && ownerPartyId && department.companyPartyIds.includes(ownerPartyId));

  const actionCounts = computed<Record<string, number>>(() => ({
    subsidiaries: subsidiarySections.value.differs.length + subsidiarySections.value.byHand.length,
    locations: locationSections.value.differs.length + facilitiesWithoutId.value.length,
    departments: departmentSections.value.differs.length + departmentsWithUnknownId.value.length,
  }));

  const { companyName, subsidiaryName } = useNetSuiteSubsidiaries();

  return {
    subsidiaries,
    locations,
    departments,
    sharing,
    isSharingOff: computed(() => accountFeatures.value.some((feature: any) => feature.featureId === "LOCATION_SHARING" && feature.isEnabled === "N")),
    departmentsWithUnknownId,
    facilitiesWithoutId,
    storeDepartments,
    departmentsOpenTo,
    isSharedNetSuiteId,
    locationSections,
    subsidiarySections,
    departmentSections,
    actionCounts,
    companyName,
    subsidiaryName,
    netSuiteLocationName: (netSuiteLocationId: string) => locations.rows.value.find((location: any) => location.netSuiteLocationId === netSuiteLocationId)?.name,
    isNameDifferent: (netSuiteName: string, omsName?: string) => Boolean(omsName) && !sameName(netSuiteName, omsName),
  };
}

export const REFUSAL_REASONS: Record<string, string> = {
  NOT_IN_NETSUITE: "NetSuite no longer has it.",
  ELIMINATION: "It exists only for accounting.",
  ELIMINATION_HAS_ORGANIZATION: "It exists only for accounting, but an organization holds its id. Fix this by hand.",
  MORE_THAN_ONE_ORGANIZATION: "More than one organization holds its id. Fix this by hand.",
  INACTIVE_IN_NETSUITE: "It is inactive in NetSuite.",
  PARENT_NOT_SET_UP: "Its parent company is not set up. Save the parent too.",
  ALREADY_HELD: "An OMS location already has this NetSuite id.",
  FACILITY_NOT_FREE: "The OMS location already has a NetSuite id, or is not a physical location.",
  COMPANY_NOT_SET_UP: "A company it belongs to is not set up yet. Save that company too.",
  NOT_PHYSICAL: "The OMS location is not a physical location.",
  NO_OWNER: "The OMS location has no company. Add its NetSuite location first.",
  OWNER_NOT_SET_UP: "The company of the OMS location is not set up yet. Save that company too.",
  NOT_OPEN_TO_OWNER: "NetSuite does not open this department to the company of the OMS location.",
};

const COMPANY_NOT_SET_UP_STATUSES = ["DIFFERS", "DUPLICATE", "NOT_SET_UP"];

export const SETUP_STATUS_DOMAINS = [{ name: NETSUITE_REVIEW_LOCATIONS_DOMAIN }, { name: NETSUITE_REVIEW_DEPARTMENTS_DOMAIN }];

export function useNetSuiteSetupStatus() {
  const connection = useNetSuiteConnection();
  const { subsidiaries, isLoading: isSubsidiariesLoading } = useNetSuiteSubsidiaries();
  const { locations, actionCounts } = useNetSuiteSetupReview();

  const companiesNotSetUp = computed(() => subsidiaries.value
    .filter((subsidiary: any) => COMPANY_NOT_SET_UP_STATUSES.includes(subsidiary.status) && subsidiary.isInactive !== "Y"));

  const state = computed(() => {
    if (connection.isLoading.value) return "LOADING";
    if (!connection.accountId.value) return "NO_LOGIN";
    if (isSubsidiariesLoading.value || !locations.hydrated.value) return "LOADING";
    if (!subsidiaries.value.length) return "NOT_READ";
    if (companiesNotSetUp.value.length) return "COMPANIES_NOT_SET_UP";
    if (!locations.rows.value.length) return "NOT_CHECKED";
    if (actionCounts.value.locations || actionCounts.value.departments) return "DIFFERS";
    return "MATCHES";
  });

  const FLOW_WARNINGS: Record<string, string> = {
    COMPANIES_NOT_SET_UP: "Set up the companies first.",
    NOT_CHECKED: "Company setup is not checked yet.",
    DIFFERS: "Company setup differs from NetSuite.",
  };

  return {
    state,
    companiesNotSetUp,
    actionCounts,
    tabToFix: computed(() => (state.value === "COMPANIES_NOT_SET_UP" ? "subsidiaries" : actionCounts.value.locations ? "locations" : "departments")),
    flowWarning: computed<string | undefined>(() => FLOW_WARNINGS[state.value]),
    isCompanyNotSetUp: (subsidiary: any) => COMPANY_NOT_SET_UP_STATUSES.includes(subsidiary?.status),
  };
}

export function reviewRoute(tab: string, id?: string) {
  return { path: "/netsuite/setup-review", query: id ? { tab, id } : { tab } };
}

export interface ReviewSave {
  url: string;
  data: Record<string, string>;
  summary: string;
}

const SAVED_REVIEW_DOMAINS = [NETSUITE_SUBSIDIARIES_DOMAIN, NETSUITE_REVIEW_LOCATIONS_DOMAIN, NETSUITE_REVIEW_DEPARTMENTS_DOMAIN];

async function askReason(summaries: string[]): Promise<string | undefined> {
  const alert = await alertController.create({
    header: translate("Reason for this change"),
    message: summaries.join(". "),
    inputs: [{ name: "changeReason", type: "text", placeholder: translate("Enter the reason"), attributes: { maxlength: 255 } }],
    buttons: [
      { text: translate("Cancel"), role: "cancel" },
      { text: translate("Save"), role: "confirm", handler: (data: any) => !!data.changeReason?.trim() },
    ],
  });
  await alert.present();
  const { role, data } = await alert.onDidDismiss();

  return role === "confirm" ? data.values.changeReason.trim() : undefined;
}

async function readCheck(url: string, params: Record<string, string>): Promise<any> {
  const response: any = await api({ url, method: "get", params });
  if (commonUtil.hasError(response)) throw response;
  return response.data;
}

export function useNetSuiteSetupReviewSave() {
  const isSaving = ref(false);
  const { describeChange } = useReviewText();

  const refreshReview = async () => {
    const refreshes = await Promise.allSettled(SAVED_REVIEW_DOMAINS.map((domain) => resyncDomain(domain)));
    refreshes.filter((refresh) => refresh.status === "rejected")
      .forEach((refresh) => logger.error("Could not refresh the NetSuite setup review after saving", (refresh as PromiseRejectedResult).reason));
  };

  const save = async (saves: ReviewSave[], doneMessage: string): Promise<boolean> => {
    const changeReason = await askReason(saves.map((reviewSave) => reviewSave.summary));
    if (!changeReason) return false;
    isSaving.value = true;
    emitter.emit("presentLoader");
    let savedCount = 0;
    try {
      for (const reviewSave of saves) {
        const response: any = await api({ url: reviewSave.url, method: "put", data: { ...reviewSave.data, changeReason } });
        if (commonUtil.hasError(response)) throw response;
        savedCount += 1;
      }
      commonUtil.showToast(doneMessage);
      return true;
    } catch (error) {
      logger.error(error);
      const notSaved = saves[savedCount].summary;
      commonUtil.showToast(`${translate("Not saved: {summary}.", { summary: notSaved })} ${commonUtil.getErrorMessage(error)}`);
      return false;
    } finally {
      await refreshReview();
      emitter.emit("dismissLoader");
      isSaving.value = false;
    }
  };

  const saveAfterCheck = async (checkUrl: string, listName: string | undefined, params: Record<string, string>, saveUrl: string, name: string, doneMessage: string) => {
    try {
      const checkAnswer = await readCheck(checkUrl, params);
      const checked = listName ? checkAnswer[listName][0] : checkAnswer;
      if (checked.refusals.length) {
        commonUtil.showToast(`${translate("Nothing was saved.")} ${checked.refusals.map((refusal: any) => translate(REFUSAL_REASONS[refusal.reason] ?? refusal.message)).join(" ")}`);
        return false;
      }
      const changes = checked.changes.map((change: any) => describeChange(change)).join("; ");
      return await save([{ url: saveUrl, data: params, summary: translate("{name}: {changes}", { name, changes }) }], doneMessage);
    } catch (error) {
      logger.error(error);
      commonUtil.showToast(`${translate("Nothing was saved.")} ${commonUtil.getErrorMessage(error)}`);
      return false;
    }
  };

  const saveFacilityLocation = (facility: { facilityId: string; facilityName?: string }, netSuiteLocationId: string) => saveAfterCheck(
    "netsuite/facilityLocations/changes", "facilityLocations", { facilityId: facility.facilityId, netSuiteLocationId },
    "netsuite/facilityLocations", facility.facilityName ?? facility.facilityId, translate("NetSuite ID updated"),
  );

  const saveFacilityDepartment = (facility: { facilityId: string; facilityName?: string }, netSuiteDepartmentId: string) => saveAfterCheck(
    "netsuite/facilityDepartments/changes", undefined, { facilityId: facility.facilityId, netSuiteDepartmentId },
    "netsuite/facilityDepartments", facility.facilityName ?? facility.facilityId, translate("Department updated"),
  );

  return { isSaving, save, saveFacilityLocation, saveFacilityDepartment };
}
