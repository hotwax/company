import { companyDb } from "@/db/companyDb";
import { defineSnapshotDomain } from "@common/db/sync/defineSnapshotDomain";
import type { SyncDomain } from "@common/db/types";

export const referenceDomains: SyncDomain[] = [
  defineSnapshotDomain({
  name: "organizationRelationship",
  label: "Organization relationships",
  syncClass: "B",
  table: "organizationRelationships",
  projection: companyDb.entities.organizationRelationships,
  listUrl: "oms/partyRelationships",
  collectionKey: null,
  listParams: {
    roleTypeIdFrom: "INTERNAL_ORGANIZATIO",
    roleTypeIdTo: "INTERNAL_ORGANIZATIO",
    partyRelationshipTypeId: "SUB_DIVISION",
  },
  refetchScope: (pk) => ({
    params: { partyIdTo: pk.partyIdTo },
    scope: { field: "partyIdTo", value: pk.partyIdTo },
  }),
}),

/**
 * Class-B (reference/config) sync domains — registration is pure configuration; the snapshot +
 * prune + refetch-by-PK behavior lives in `defineSnapshotDomain.ts`.
 *
 * These have NO cadence: the harness runs each once when activated (app load, per decision D2)
 * and thereafter only when a mutation triggers `refetchOne`.
 *
 * Every endpoint, envelope key, and PK below was VERIFIED live on 2026-07-26 — note that the
 * envelope convention differs per endpoint (bare array vs `{ <name>List }`), which is why
 * `collectionKey` is explicit rather than inferred.
 */

defineSnapshotDomain({
  name: "serviceJob",
  label: "Service jobs",
  syncClass: "B",
  table: "serviceJobs",
  projection: companyDb.entities.serviceJobs,
  listUrl: "admin/serviceJobs",
  collectionKey: "serviceJobList",
  byPk: (pk) => ({ url: `admin/serviceJobs/${encodeURIComponent(String(pk.jobName))}` }),
  /**
   * The by-PK route wraps the job in `jobDetail` (the LIST route uses `serviceJobList`). Without
   * this the refresh stored the envelope, whose `jobName` is undefined, so the row was silently
   * dropped: EVERY serviceJob write-through — configure, schedule save, pause/resume, product-sync
   * setup — left the cache stale until the next login. Verified live: creating
   * `queue_ShopifyOrderSync_99992` left the cache at its pre-write 156 rows.
   */
  byPkRecordKey: "jobDetail",
}),

/**
 * Store facility purposes, for the pre-order and back-order channel checks. `oms/productStoreFacilityPurposes`
 * is a bare array and filters by productStoreId (verified live), so a write re-lists that store.
 */
defineSnapshotDomain({
  name: "productStoreFacilityPurpose",
  label: "Store facility purposes",
  syncClass: "B",
  table: "productStoreFacilityPurposes",
  projection: companyDb.entities.productStoreFacilityPurposes,
  listUrl: "oms/productStoreFacilityPurposes",
  collectionKey: null,
  refetchScope: (pk) => ({
    params: { productStoreId: pk.productStoreId },
    scope: { field: "productStoreId", value: pk.productStoreId },
  }),
}),

defineSnapshotDomain({
  name: "inventoryEventDocument",
  label: "Shopify inventory event sources",
  syncClass: "B",
  table: "inventoryEventDocuments",
  projection: companyDb.entities.inventoryEventDocuments,
  listUrl: "admin/dataDocuments",
  collectionKey: "dataDocuments",
  /**
   * `queryString` bounds the response, it does not define the set - the screen decides that from the
   * documents this feature ships. Without it this would snapshot every DataDocument on the OMS to
   * answer a question about ten of them.
   */
  listParams: { queryString: "Shopify", pageSize: 200 },
  /**
   * Scoped re-list, not `byPk`: there is no by-id route, and the cache row is (document, feed) while
   * a mutation only knows the document. Re-listing that one document and pruning its slice is what
   * makes attach/detach correct - the row for the feed it just left has to disappear, and a plain
   * upsert would leave it behind.
   */
  refetchScope: (pk) => ({
    params: { dataDocumentId: pk.dataDocumentId },
    scope: { field: "dataDocumentId", value: pk.dataDocumentId },
  }),
}),

defineSnapshotDomain({
  name: "systemMessageRemote",
  label: "System message remotes",
  syncClass: "B",
  table: "systemMessageRemotes",
  projection: companyDb.entities.systemMessageRemotes,
  listUrl: "oms/systemMessageRemotes",
  collectionKey: "systemMessageRemoteList",
  /**
   * Scoped re-list, NOT `byPk`: `GET oms/systemMessageRemotes/{id}` does not exist — it answers 405
   * `Method get not supported` for every id, including ones that resolve fine through the list
   * (probed live 2026-07-27). The by-PK route was configured anyway, so every
   * `refreshAfterMutation("systemMessageRemote", …)` failed inside the worker and returned 0: a
   * newly created Shopify connection's remote stayed absent from the cache until the next login, and
   * the sync screens reported "Shopify remote: Unavailable" for a shop whose remote existed on the
   * server. Found by QA setting a shop up from scratch.
   *
   * The list route DOES filter by id, so re-listing that one id and snapshot-replacing its scope
   * gives the same one-row refresh (and still prunes the row if the server no longer returns it).
   */
  refetchScope: (pk) => ({
    params: { systemMessageRemoteId: pk.systemMessageRemoteId },
    scope: { field: "systemMessageRemoteId", value: pk.systemMessageRemoteId },
  }),
}),

/**
 * `carrier` / `carrierShipmentMethod` / `shopifyShop` stay Company's own registration rather than
 * adopting the same-named seed entities: the seed omits `listParams: { roleTypeId: "CARRIER" }`,
 * `refetchScope`, and `strictCollection` for the first two, and `byPk` for the third — see
 * `COMPANY_SEED_ENTITIES`'s comment in `src/db/companyDb.ts` for the full comparison.
 */
defineSnapshotDomain({
  name: "carrier",
  label: "Carriers",
  syncClass: "B",
  table: "carriers",
  projection: companyDb.entities.carriers,
  listUrl: "oms/shippingGateways/carrierParties",
  collectionKey: null,
  strictCollection: true,
  listParams: { roleTypeId: "CARRIER" },
  refetchScope: (pk) => ({
    params: { partyId: pk.partyId },
    scope: { field: "partyId", value: pk.partyId },
  }),
}),

defineSnapshotDomain({
  name: "carrierShipmentMethod",
  label: "Carrier shipment methods",
  syncClass: "B",
  table: "carrierShipmentMethods",
  projection: companyDb.entities.carrierShipmentMethods,
  listUrl: "oms/shippingGateways/carrierShipmentMethods",
  collectionKey: null,
  strictCollection: true,
  listParams: { roleTypeId: "CARRIER" },
  refetchScope: (pk) => ({
    params: { partyId: pk.partyId },
    scope: { field: "partyId", value: pk.partyId },
  }),
}),

/**
 * Carrier ↔ facility associations have no global list. Build the snapshot by walking the cached
 * carrier ids, and use the same parent scope for post-mutation refetch/prune.
 */
defineSnapshotDomain({
  name: "carrierFacility",
  label: "Carrier facilities",
  syncClass: "B",
  table: "carrierFacilities",
  projection: companyDb.entities.carrierFacilities,
  listUrl: "oms/shippingGateways/carrierParties",
  collectionKey: null,
  strictCollection: true,
  fanOut: {
    parentTable: "carriers",
    parentKeyField: "partyId",
    urlFor: (partyId) =>
      `oms/shippingGateways/carrierParties/${encodeURIComponent(partyId)}/facilities`,
  },
}),

defineSnapshotDomain({
  name: "shopifyShop",
  label: "Shopify shops",
  syncClass: "B",
  table: "shopifyShops",
  projection: companyDb.entities.shopifyShops,
  listUrl: "oms/shopifyShops/shops",
  collectionKey: null, // bare array
  /**
   * By-PK re-read on `shopId`. `oms/shopifyShops/shops/{shopId}` is a real route (GET → ShopifyShop
   * `one`), so a single shop refresh costs one request.
   *
   * This replaced a `refetchScope` keyed on `productStoreId`: every caller refreshes after changing
   * ONE shop and so passes `{ shopId }`, which made `pk.productStoreId` undefined — the request
   * dropped the param and re-listed every shop, then snapshot-replaced under the scope
   * `productStoreId: undefined`. Keying on what callers actually pass removes that mismatch.
   */
  byPk: (pk) => ({ url: `oms/shopifyShops/shops/${encodeURIComponent(String(pk.shopId))}` }),
}),

defineSnapshotDomain({
  name: "facilityGroup",
  label: "Facility groups",
  syncClass: "B",
  table: "facilityGroups",
  projection: companyDb.entities.facilityGroups,
  listUrl: "oms/facilityGroups",
  collectionKey: null, // bare array
  // No id-level GET in use — re-list and snapshot the whole (small) set.
  refetchScope: () => ({ params: {} }),
}),

defineSnapshotDomain({
  name: "permission",
  label: "Permissions",
  syncClass: "B",
  table: "permissions",
  projection: companyDb.entities.permissions,
  listUrl: "admin/userPermissions",
  collectionKey: "userPermissionList",
  listParams: { orderByField: "userPermissionId" },
}),

defineSnapshotDomain({
  name: "integrationTypeMapping",
  label: "Integration type mappings",
  syncClass: "B",
  table: "integrationTypeMappings",
  projection: companyDb.entities.integrationTypeMappings,
  listUrl: "admin/integrationTypeMappings",
  collectionKey: null, // bare array
  byPk: (pk) => ({
    url: `admin/integrationTypeMappings/${encodeURIComponent(String(pk.integrationMappingId))}`,
  }),
}),

  // --- Tier 2: lookup / type reference domains. Small, bounded, bare-array endpoints. ---
  ...[
    { name: "status", table: "statuses", label: "Statuses", listUrl: "oms/statuses" },
    { name: "userGroup", table: "userGroups", label: "User groups", listUrl: "admin/userGroups" },
    { name: "productType", table: "productTypes", label: "Product types", listUrl: "oms/products/productTypes" },
    // `admin/uoms` covers every unit of measure; each table takes one type.
    { name: "currency", table: "currencies", label: "Currencies", listUrl: "admin/uoms", listParams: { uomTypeEnumId: "UT_CURRENCY_MEASURE" } },
    { name: "weightUom", table: "weightUoms", label: "Weight units", listUrl: "admin/uoms", listParams: { uomTypeEnumId: "UT_WEIGHT_MEASURE" } },
    { name: "systemMessageType", table: "systemMessageTypes", label: "System message types", listUrl: "admin/systemMessages/types" },
  ].map((lookup) =>
    defineSnapshotDomain({
      name: lookup.name,
      label: lookup.label,
      syncClass: "B",
      table: lookup.table,
      listUrl: lookup.listUrl,
      listParams: lookup.listParams,
      collectionKey: null,
    }),
  ),

// --- Tier 3: shop-scoped tables, fetched unscoped as ONE snapshot (verified: the endpoints
// return every shop and every mappedTypeId). Pages read their slice with a `shopId` scope, so a
// single table serves all four Shopify mapping pages. ---

defineSnapshotDomain({
  name: "shopifyLocation",
  label: "Shopify locations",
  syncClass: "B",
  table: "shopifyLocations",
  projection: companyDb.entities.shopifyLocations,
  listUrl: "oms/shopifyShops/locations",
  collectionKey: null,
  // A mutation affects one shop, so re-list just that shop and prune within it.
  refetchScope: (pk) => ({
    params: { shopId: pk.shopId },
    scope: { field: "shopId", value: pk.shopId },
  }),
}),

defineSnapshotDomain({
  name: "shopifyTypeMapping",
  label: "Shopify type mappings",
  syncClass: "B",
  table: "shopifyTypeMappings",
  projection: companyDb.entities.shopifyTypeMappings,
  listUrl: "oms/shopifyShops/typeMappings",
  collectionKey: null,
  /**
   * Re-list EVERY mapping type for the shop, not just the one that changed.
   *
   * ⚠️ Do not add `mappedTypeId` to `params`. `snapshotReplace` prunes everything inside `scope`
   * and re-inserts what was fetched, and the scope can only be `shopId` (it is a single field), so
   * narrowing the fetch to one type deletes the shop's OTHER types from the cache. That was a live
   * bug: editing product types for shop 10000 dropped its payment-type, order-source, payment-term
   * and weight-unit rows — 45 cached rows fell to 28 — leaving those cache-backed pages blank until
   * the next login sync (verified 2026-07-27).
   *
   * Fetching all types for one shop is a single small request, so matching the fetch to the scope
   * costs nothing.
   */
  refetchScope: (pk) => ({
    params: { shopId: pk.shopId },
    scope: { field: "shopId", value: pk.shopId },
  }),
}),

defineSnapshotDomain({
  name: "productStoreShipmentCount",
  label: "Store shipment counts",
  syncClass: "B",
  table: "productStoreShipmentCounts",
  projection: companyDb.entities.productStoreShipmentCounts,
  listUrl: "oms/productStores/shipmentMethods/counts",
  collectionKey: null, // bare array
}),

defineSnapshotDomain({
  name: "shopifyCarrierShipment",
  label: "Shopify carrier shipments",
  syncClass: "B",
  table: "shopifyCarrierShipments",
  projection: companyDb.entities.shopifyCarrierShipments,
  listUrl: "oms/shopifyShops/carrierShipments",
  collectionKey: null, // bare array
  refetchScope: (pk) => ({
    params: { shopId: pk.shopId },
    scope: { field: "shopId", value: pk.shopId },
  }),
}),


// NetSuite reference sets: the reason group it maps variances to, and the facility identifications
// it uses as departments. Both are filtered server-side to the single id the app cares about.
defineSnapshotDomain({
  name: "enumGroupMember",
  label: "NetSuite reason group",
  syncClass: "B",
  table: "enumGroupMembers",
  projection: companyDb.entities.enumGroupMembers,
  listUrl: "admin/enumGroups/IA_VAR_NETSUITE/members",
  collectionKey: null,
  listParams: { enumerationGroupId: "IA_VAR_NETSUITE" },
}),

/**
 * Every facility's identifications, ALL types — the detail page lists them and the find page will
 * search them. Deliberately unfiltered: a `facilityIdenTypeId: "ORDR_ORGN_DPT"` filter used to sit
 * here (copied from the Departments page, which legitimately wants only that type) and silently
 * reduced this to 0 rows on an instance with no ERP department codes, blanking the detail page's
 * identification cards.
 */
defineSnapshotDomain({
  name: "facilityIdentification",
  label: "Facility identifications",
  syncClass: "B",
  table: "facilityIdentifications",
  projection: companyDb.entities.facilityIdentifications,
  listUrl: "oms/facilities/identifications",
  collectionKey: null,
}),

// Shipping methods configured on every cached product store. The response does not reliably echo
// productStoreId, so the generic fan-out contract stamps the parent scope onto every child row.
defineSnapshotDomain({
  name: "productStoreShippingMethod",
  label: "Store shipping methods",
  syncClass: "B",
  table: "productStoreShippingMethods",
  projection: companyDb.entities.productStoreShippingMethods,
  listUrl: "admin/productStores",
  collectionKey: null, // bare array
  strictCollection: true,
  fanOut: {
    parentTable: "productStores",
    parentKeyField: "productStoreId",
    urlFor: (productStoreId) =>
      `admin/productStores/${encodeURIComponent(productStoreId)}/shippingMethods`,
  },
}),

// --- Facility group <-> product store association. ---

defineSnapshotDomain({
  name: "facilityGroupProductStore",
  label: "Facility group product stores",
  syncClass: "B",
  table: "facilityGroupProductStores",
  projection: companyDb.entities.facilityGroupProductStores,
  listUrl: "oms/groupProductStores",
  collectionKey: null, // bare array
  refetchScope: (pk) => ({
    params: { facilityGroupId: pk.facilityGroupId },
    scope: { field: "facilityGroupId", value: pk.facilityGroupId },
  }),
}),

// --- App registry + version pins (the App Version screen). ---

defineSnapshotDomain({
  name: "app",
  label: "Apps",
  syncClass: "B",
  table: "apps",
  projection: companyDb.entities.apps,
  listUrl: "admin/apps",
  collectionKey: null, // bare array
}),

defineSnapshotDomain({
  name: "appVersion",
  label: "App versions",
  syncClass: "B",
  table: "appVersions",
  projection: companyDb.entities.appVersions,
  // `CommerceAppAndDeployment` list — INNER-joined, so it returns only apps that HAVE a deployment.
  listUrl: "admin/apps/appVersions",
  collectionKey: null, // bare array
  // Composite key and no by-PK route: create/update/delete are path-scoped by appId
  // (`admin/apps/{appId}/appVersions`). The set is tiny, so a mutation re-lists the whole thing and
  // the snapshot prunes any pin the server dropped. Callers trigger this via `resyncDomain("appVersion")`.
  refetchScope: () => ({ params: {} }),
}),
];
