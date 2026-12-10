import { computed } from "vue";
import { useLiveEntity } from "@common";
import { companyDb } from "@/db/companyDb";
import { useFacilities } from "./useFacilities";

/** Physical facilities of one product store, with the parent type that decides which label size applies. */
export function useStoreShippingFacilities(productStoreId: string) {
  const associationRead = useLiveEntity<any>(companyDb.tables.productStoreFacilities, {
    scope: { field: "productStoreId", value: productStoreId },
  });
  const { facilities: physical, hydrated } = useFacilities({ excludeVirtual: true });

  const facilities = computed(() => {
    const byId = new Map(physical.value.map((facility: any) => [facility.facilityId, facility]));

    return associationRead.records.value
      .filter((row) => byId.has(row.facilityId))
      .map((row) => {
        const facility: any = byId.get(row.facilityId);

        return {
          facilityId: row.facilityId as string,
          facilityName: (facility.facilityName || row.facilityName || row.facilityId) as string,
          parentTypeId: facility.parentTypeId as string | undefined,
        };
      })
      .sort((left, right) => left.facilityName.localeCompare(right.facilityName));
  });

  return { facilities, hydrated: computed(() => associationRead.hydrated.value && hydrated.value) };
}
