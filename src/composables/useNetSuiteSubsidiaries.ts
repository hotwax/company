import { computed } from "vue";
import { useLiveEntity } from "@common";
import { serviceState } from "@common/db";
import { companyDb } from "@/db/companyDb";
import { NETSUITE_COMPANY_SETUP_DOMAIN, NETSUITE_SUBSIDIARIES_DOMAIN } from "@/config/appSyncConfig";
import { isPhysicalFacility } from "@/utils/netSuiteMappings";

const NETSUITE_REST_REMOTE_ID = "NETSUITE_REST_API";

export function readableError(error: unknown): string | undefined {
  if (!error) return undefined;
  const text = String(error);
  const jsonStart = text.indexOf("{");
  if (jsonStart < 0) return text;
  try {
    const parsed = JSON.parse(text.slice(jsonStart));
    return String(parsed.errors ?? parsed.errorMessage ?? text).trim();
  } catch {
    return text;
  }
}

function subsidiarySetUpStatus(subsidiary: any): string {
  if (subsidiary.isElimination === "Y") return "SKIPPED";
  if (!subsidiary.organizationPartyIds.length) return "NOT_SET_UP";
  if (subsidiary.organizationPartyIds.length > 1) return "DUPLICATE";
  return subsidiary.changes.length || subsidiary.refusals.length ? "DIFFERS" : "SET_UP";
}

export function useNetSuiteSubsidiaries() {
  const { records, hydrated } = useLiveEntity<any>(companyDb.tables.netSuiteSubsidiaries);
  const { records: facilityRecords } = useLiveEntity<any>(companyDb.tables.netSuiteReviewFacilities);

  const loadError = computed(() => readableError(serviceState.errors[NETSUITE_SUBSIDIARIES_DOMAIN]));
  const isFirstPassPending = computed(() =>
    !serviceState.syncedAt[NETSUITE_SUBSIDIARIES_DOMAIN] && !loadError.value && !serviceState.errors.__start);

  const physicalLocationCountByParty = computed(() => {
    const counts: Record<string, number> = {};
    facilityRecords.value.filter(isPhysicalFacility).forEach((facility: any) => {
      if (facility.ownerPartyId) counts[facility.ownerPartyId] = (counts[facility.ownerPartyId] ?? 0) + 1;
    });
    return counts;
  });

  const subsidiaries = computed(() => [...records.value]
    .sort((first, second) => Number(first.subsidiaryId) - Number(second.subsidiaryId))
    .map((subsidiary: any) => {
      const partyId: string | undefined = subsidiary.organizationPartyIds.length === 1 ? subsidiary.organizationPartyIds[0] : undefined;
      return { ...subsidiary, partyId, status: subsidiarySetUpStatus(subsidiary), locationCount: partyId ? physicalLocationCountByParty.value[partyId] ?? 0 : 0 };
    }));

  const companyNameByParty = computed(() => Object.fromEntries(subsidiaries.value
    .flatMap((subsidiary: any) => subsidiary.organizationPartyIds.map((partyId: string) => [partyId, `${subsidiary.name} (${subsidiary.subsidiaryId})`]))));
  const subsidiaryNameById = computed(() => Object.fromEntries(subsidiaries.value
    .map((subsidiary: any) => [subsidiary.subsidiaryId, `${subsidiary.name} (${subsidiary.subsidiaryId})`])));

  return {
    subsidiaries,
    loadError,
    isLoading: computed(() => !hydrated.value || (!records.value.length && isFirstPassPending.value)),
    companyName: (partyId?: string) => (partyId ? companyNameByParty.value[partyId] ?? partyId : undefined),
    subsidiaryName: (subsidiaryId?: string) => (subsidiaryId ? subsidiaryNameById.value[subsidiaryId] ?? subsidiaryId : undefined),
  };
}

export function useNetSuiteConnection() {
  const { first: remote, hydrated } = useLiveEntity<any>(
    companyDb.tables.systemMessageRemotes,
    () => ({ equals: { systemMessageRemoteId: NETSUITE_REST_REMOTE_ID } }),
  );

  const accountId = computed<string | undefined>(() => remote.value?.remoteId || undefined);

  return {
    isLoading: computed(() => !hydrated.value),
    accountId,
    isSandbox: computed(() => /-sb\d*$/i.test(accountId.value ?? "")),
  };
}

export function useNetSuiteSubsidiary(subsidiaryId: () => string) {
  const { subsidiaries, isLoading: isSubsidiariesLoading, loadError, companyName, subsidiaryName } = useNetSuiteSubsidiaries();
  const subsidiary = computed(() => subsidiaries.value.find((row: any) => row.subsidiaryId === subsidiaryId()));
  const partyId = computed<string | undefined>(() => subsidiary.value?.partyId || undefined);

  const { first: companySetup, hydrated: companySetupHydrated } = useLiveEntity<any>(
    companyDb.tables.netSuiteCompanySetup,
    () => (partyId.value ? { equals: { partyId: partyId.value } } : { filter: () => false }),
  );
  const { records: reviewLocations } = useLiveEntity<any>(companyDb.tables.netSuiteReviewLocations);
  const { records: reviewFacilities } = useLiveEntity<any>(companyDb.tables.netSuiteReviewFacilities);

  const reviewLocationById = computed(() => new Map(reviewLocations.value.map((location: any) => [location.netSuiteLocationId, location])));
  const hasReview = computed(() => reviewLocations.value.length > 0);

  const physicalOwnedLocations = computed(() => (companySetup.value?.locations ?? [])
    .filter((location: any) => isPhysicalFacility({ facilityTypeId: location.facilityTypeId, facilityType: { parentTypeId: location.parentTypeId } })));

  const ownedLocations = computed(() => physicalOwnedLocations.value.map((location: any) => {
    if (!location.externalId) return { ...location, state: "NO_ID" };
    if (!hasReview.value) return { ...location, state: "NOT_CHECKED" };
    const reviewLocation = reviewLocationById.value.get(location.externalId);
    if (!reviewLocation) return { ...location, state: "NOT_IN_NETSUITE" };
    if (reviewLocation.subsidiaryId === subsidiaryId()) return { ...location, state: "MATCHES" };
    return { ...location, state: "OTHER_SUBSIDIARY", netSuiteCompanyName: subsidiaryName(reviewLocation.subsidiaryId) };
  }));

  const ownedFacilityIds = computed(() => new Set(ownedLocations.value.map((location: any) => location.facilityId)));
  const netSuiteLocationIdsOfSubsidiary = computed(() => new Set(reviewLocations.value
    .filter((location: any) => location.subsidiaryId === subsidiaryId())
    .map((location: any) => location.netSuiteLocationId)));
  const locationsOwnedElsewhere = computed(() => reviewFacilities.value
    .filter(isPhysicalFacility)
    .filter((facility: any) => netSuiteLocationIdsOfSubsidiary.value.has(facility.externalId) && !ownedFacilityIds.value.has(facility.facilityId))
    .map((facility: any) => ({
      facilityId: facility.facilityId,
      facilityName: facility.facilityName,
      externalId: facility.externalId,
      state: "OTHER_OWNER",
      ownerName: companyName(facility.ownerPartyId),
    })));

  const stores = computed(() => {
    const ownedFacilityIdSet = new Set(physicalOwnedLocations.value.map((location: any) => location.facilityId));
    const storeById = new Map<string, { productStoreId: string; storeName: string; locationCount: number }>();
    (companySetup.value?.storeFacilities ?? []).filter((link: any) => ownedFacilityIdSet.has(link.facilityId)).forEach((link: any) => {
      const store = storeById.get(link.productStoreId) ?? { productStoreId: link.productStoreId, storeName: link.storeName, locationCount: 0 };
      store.locationCount += 1;
      storeById.set(link.productStoreId, store);
    });
    return [...storeById.values()];
  });

  const companySetupError = computed(() => readableError(serviceState.errors[NETSUITE_COMPANY_SETUP_DOMAIN]));

  return {
    subsidiary,
    partyId,
    loadError,
    companySetupError,
    isLoading: computed(() => isSubsidiariesLoading.value
      || Boolean(partyId.value && !companySetupError.value && (!companySetupHydrated.value || !companySetup.value))),
    locations: computed(() => [...ownedLocations.value, ...locationsOwnedElsewhere.value]),
    stores,
    hasReview,
  };
}
