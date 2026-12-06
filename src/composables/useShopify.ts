/**
 * SHOPIFY — the whole integration in one composable module.
 *
 * One file per master entity is the rule in this app, and Shopify is one entity: the shops, what
 * hangs off them (locations, type mappings, carrier shipments), and the two sync functions that run
 * against them (products and orders). Splitting those into separate composables made a screen import
 * three modules to describe one connection, so they are merged here.
 *
 * Sections, in order:
 *   1. Shops, locations, type mappings, carrier shipments   — cached reads + shop-scoped writes
 *   2. Sync features                                        — the descriptor that makes 3 generic
 *   3. Sync core                                            — the reads product sync and order sync share
 *   4. Product sync                                         — the run join (message ⋈ bulk op ⋈ MDM log)
 *   5. Order sync                                           — entities, derivations, view model, mutations
 *   6. Order sync schedule                                  — cron validation/preview (pure)
 *   7. Order sync session                                   — worker activation, not main-thread polling
 *
 * Everything reads from IndexedDB through `useLiveEntity`; the sync worker owns all cadence. The only
 * live reads left are the ones that cannot be cached — Shopify GraphQL, webhook subscriptions, the
 * order-sync history projection, and landmark system properties.
 */


import { api, commonUtil, logger, translate, useLiveEntity, useSolrSearch } from "@common";
import { companyDb } from "@/db/companyDb";
import { onIonViewDidEnter, onIonViewDidLeave } from "@ionic/vue";
import {
  type ComputedRef, type MaybeRefOrGetter, type Ref, computed, onBeforeUnmount, reactive, ref,
  toRefs, toValue, watch,
} from "vue";
import Actions from "@/authorization/actions";
import { type InventoryEventSourceRoot, sourceRootFor } from "@/utils/inventoryEventSourceRoots";
import { INVENTORY_AT_LOCATION_QUERY, inventoryGid, parseInventorySnapshot } from "@/utils/shopifyInventorySnapshot";
import { activateSyncDomains, createSyncDomainOwner, deactivateSyncDomains, refreshAfterMutation, syncDomainsError as workerError, syncNow } from "@/db/appDbSync";
import {
  METAFIELD_DEFINITIONS_QUERY, SHOPIFY_METAFIELD_OWNER_TYPES, type ShopifyMetafieldDefinition, parseMetafieldDefinitionsPage,
} from "@/utils/shopifyMetafieldDefinitions";
import { parseDateTimeValue } from "@/utils";
import { isShopifyLocationMapping } from "@/utils/shopifyShop";
import {
  logState as dataManagerLogState,
  isTerminal as isDataManagerLogTerminal,
} from "@/utils/dataManagerLog";
import {
  getReferencedBulkOperationSystemMessageIds,
  getSystemMessageBulkOperationId,
} from "@/utils/shopifyBulkOperation";
import { shopRemoteCandidates, sortRemotesByAccess } from "@/utils/systemMessage";
import type { ActiveDomain } from "@common/db";
import { serviceState } from "@common/db";
import { onSessionCleared } from "./sessionScope";
import { useDataManager } from "./useDataManager";
import { useMaargConfig, useStatuses } from "./useSeed";
import { useServiceJob } from "./useServiceJobs";
import { useSystemMessage } from "./useSystemMessage";

// The summary is retained while the Ionic view is cached, so the remote count must refresh both
// when the cached sync cursor changes and when the operator re-enters the page. The sequence guard
// prevents a slower Shopify response from replacing a newer count.
export interface ShopifyUnsyncedProductCountOptions {
  remoteId: MaybeRefOrGetter<string | null | undefined>;
  lastSyncedAt: MaybeRefOrGetter<string | number | null | undefined>;
  load: (remoteId: string, lastSyncedAt?: string | number) => Promise<number>;
  onError?: (error: unknown) => void;
}

export function useShopifyUnsyncedProductCount(options: ShopifyUnsyncedProductCountOptions) {
  const count = ref(0);
  const isLoading = ref(false);
  let requestSequence = 0;

  const refresh = async (): Promise<number> => {
    const sequence = ++requestSequence;
    const remoteId = String(toValue(options.remoteId) ?? "").trim();
    const lastSyncedAt = toValue(options.lastSyncedAt) || undefined;

    if (!remoteId) {
      if (sequence === requestSequence) {
        count.value = 0;
        isLoading.value = false;
      }
      return 0;
    }

    isLoading.value = true;
    try {
      const nextCount = await options.load(remoteId, lastSyncedAt);
      const numericCount = Number(nextCount);
      if (sequence === requestSequence) {
        count.value = Number.isFinite(numericCount) ? numericCount : 0;
      }
      return Number.isFinite(numericCount) ? numericCount : 0;
    } catch (error) {
      if (sequence === requestSequence) {
        count.value = 0;
        options.onError?.(error);
      }
      throw error;
    } finally {
      if (sequence === requestSequence) {
        isLoading.value = false;
      }
    }
  };

  watch(
    () => [String(toValue(options.remoteId) ?? "").trim(), toValue(options.lastSyncedAt) ?? ""],
    () => { void refresh().catch(() => undefined); },
  );

  return { count, isLoading, refresh };
}

// =============================================================================================
// 1. Shops, locations, type mappings, carrier shipments
// =============================================================================================

/**
 * Shopify master entity — connections (shops) and everything scoped to a shop: inventory
 * locations, type mappings, and carrier/shipment mappings.
 *
 * Reads come from the cache (`shopifyShops`, `shopifyLocations`, `shopifyTypeMappings`,
 * `shopifyCarrierShipments`), so the connection pages open instantly with no request. Writes call
 * the REST endpoints directly and then resync the affected domain so the UI updates.
 */

// ---------------------------------------------------------------------------------------------
// Shops (connections)
// ---------------------------------------------------------------------------------------------

export function useShopifyShops() {
  const { records, hydrated } = useLiveEntity<any>(companyDb.tables.shopifyShops);

  return { shops: records, records, hydrated };
}

/** Every cached inventory channel, across shops; screens narrow by shop and effective dates. */
export function useInventoryChannels() {
  const { records, hydrated } = useLiveEntity<any>(companyDb.tables.inventoryChannels);

  return { channels: records, records, hydrated };
}

/** The cached Moqui data feeds (the inventory event feeds among them). */
export function useDataFeeds() {
  const { records, hydrated } = useLiveEntity<any>(companyDb.tables.dataFeeds);

  return { feeds: records, records, hydrated };
}

export const SHOPIFY_INVENTORY_EVENT_FEED_ID = "ShopifyInventoryChannelEventFeed";
export const SHOPIFY_LOCATION_INVENTORY_EVENT_FEED_ID = "ShopifyShopLocationInventoryEventFeed";
export const SHOPIFY_INVENTORY_EVENT_FEED_MANUAL = "DTFDTP_MAN_PULL";
export const SHOPIFY_INVENTORY_EVENT_FEED_PUSH = "DTFDTP_RT_PUSH";

/**
 * Switch the OMS-wide Shopify inventory event feed between manual and real-time push.
 *
 * This is intentionally global rather than shop-scoped: all ten Shopify inventory event
 * DataDocuments currently belong to one Moqui DataFeed. The view makes that scope explicit before
 * allowing the mutation.
 */
export async function updateShopifyInventoryEventFeedType(dataFeedTypeEnumId: string): Promise<void> {
  const allowedTypes = [SHOPIFY_INVENTORY_EVENT_FEED_MANUAL, SHOPIFY_INVENTORY_EVENT_FEED_PUSH];
  if(!allowedTypes.includes(dataFeedTypeEnumId)) {
    throw new Error(`Unsupported Shopify inventory event feed type: ${dataFeedTypeEnumId}`);
  }

  const resp: any = await api({
    url: `admin/dataFeeds/${SHOPIFY_INVENTORY_EVENT_FEED_ID}`,
    method: "put",
    data: {
      dataFeedId: SHOPIFY_INVENTORY_EVENT_FEED_ID,
      dataFeedTypeEnumId,
    },
  });
  if(commonUtil.hasError(resp)) {
    throw new Error("The OMS rejected the inventory event feed update.");
  }
  await refreshAfterMutation("shopifyInventoryEventFeed", {
    dataFeedId: SHOPIFY_INVENTORY_EVENT_FEED_ID,
  });
}

/**
 * Switch the OMS-wide Shopify shop location inventory event feed between manual and real-time push.
 */
export async function updateShopifyLocationInventoryEventFeedType(dataFeedTypeEnumId: string): Promise<void> {
  const allowedTypes = [SHOPIFY_INVENTORY_EVENT_FEED_MANUAL, SHOPIFY_INVENTORY_EVENT_FEED_PUSH];
  if (!allowedTypes.includes(dataFeedTypeEnumId)) {
    throw new Error(`Unsupported Shopify location inventory event feed type: ${dataFeedTypeEnumId}`);
  }

  const resp: any = await api({
    url: `admin/dataFeeds/${SHOPIFY_LOCATION_INVENTORY_EVENT_FEED_ID}`,
    method: "put",
    data: {
      dataFeedId: SHOPIFY_LOCATION_INVENTORY_EVENT_FEED_ID,
      dataFeedTypeEnumId,
    },
  });
  if (commonUtil.hasError(resp)) {
    throw new Error("The OMS rejected the location inventory event feed update.");
  }
  await refreshAfterMutation("shopifyInventoryEventFeed", {
    dataFeedId: SHOPIFY_LOCATION_INVENTORY_EVENT_FEED_ID,
  });
}

/**
 * The OMS-wide feed that records pre-order and back-order supply changes (FutureInventoryItemDetail)
 * for every shop's future channels. It ships real-time; while it is on manual pull, a future channel
 * only changes on Shopify when its reset runs.
 */
export const SHOPIFY_FUTURE_INVENTORY_EVENT_FEED_ID = "ShopifyFutureInventoryEventFeed";

/** A failure message followed by what the OMS said, when it said anything. */
function withServerMessage(message: string, response: unknown): string {
  return [message, commonUtil.getErrorMessage(response)].filter(Boolean).join(" ");
}

export async function updateShopifyFutureInventoryEventFeedType(dataFeedTypeEnumId: string): Promise<void> {
  if(![SHOPIFY_INVENTORY_EVENT_FEED_MANUAL, SHOPIFY_INVENTORY_EVENT_FEED_PUSH].includes(dataFeedTypeEnumId)) {
    throw new Error(`Unsupported future inventory event feed type: ${dataFeedTypeEnumId}`);
  }
  const resp: any = await api({
    url: `admin/dataFeeds/${SHOPIFY_FUTURE_INVENTORY_EVENT_FEED_ID}`,
    method: "put",
    data: { dataFeedId: SHOPIFY_FUTURE_INVENTORY_EVENT_FEED_ID, dataFeedTypeEnumId },
  });
  if(commonUtil.hasError(resp)) {
    throw new Error(withServerMessage("The OMS rejected the future inventory event feed update.", resp));
  }
  await refreshAfterMutation("shopifyInventoryEventFeed", { dataFeedId: SHOPIFY_FUTURE_INVENTORY_EVENT_FEED_ID });
}


/**
 * The DataDocuments this feature ships, in the order the pipeline reads best.
 *
 * Listed rather than discovered so a document that is NOT attached is visibly missing instead of
 * simply absent - "why did no POS event fire?" is the question this screen exists to answer, and a
 * discovered list answers it with silence. Mirrors data/DA_ExtSeed_ShopifyDocumentData.xml in the
 * connector; a document added there needs adding here to become visible.
 */
export const SHOPIFY_INVENTORY_EVENT_DOCUMENT_IDS = [
  "ShopifyShipmentReceiptEvent",
  "ShopifyPosItemIssuanceEvent",
  "ShopifyPhysicalInventoryEvent",
  "ShopifyExternalInventoryResetEvent",
  "ShopifyReservationCreatedEvent",
  "ShopifyReservationReleaseEvent",
  "ShopifyProductFacilityAuditEvent",
  "ShopifyProductStoreFacilityAuditEvent",
  "ShopifyFacilityGroupMemberEvent",
  "ShopifyInventoryChannelAuditEvent",
] as const;

/**
 * Physical-location inventory events are deliberately a smaller surface than the aggregate
 * channel feed. The connector seeds these six documents on ShopifyShopLocationInventoryEventFeed;
 * the audit and facility-configuration documents belong only to the aggregate feed.
 */
export const SHOPIFY_LOCATION_INVENTORY_EVENT_DOCUMENT_IDS = [
  "ShopifyShipmentReceiptEvent",
  "ShopifyPosItemIssuanceEvent",
  "ShopifyPhysicalInventoryEvent",
  "ShopifyExternalInventoryResetEvent",
  "ShopifyReservationCreatedEvent",
  "ShopifyReservationReleaseEvent",
] as const;

export interface InventoryEventDocument {
  dataDocumentId: string;
  documentName: string;
  primaryEntityName: string;
  /** Whether this document is attached to the OMS-wide aggregate/channel feed. */
  channelAttached: boolean;
  /** Whether this document is attached to the OMS-wide physical-location feed. */
  locationAttached: boolean;
  /** False for documents that are valid only for aggregate/channel inventory events. */
  locationSupported: boolean;
  /** true when the OMS has no DataDocument by this id at all - the seed data never loaded. */
  missing: boolean;
}

/** Collapse (document, feed) rows into one entry per document this feature ships. */
function toInventoryEventDocuments(rows: any[]): InventoryEventDocument[] {
  const byId = new Map<string, { row: any; channelAttached: boolean; locationAttached: boolean }>();
  for(const row of rows) {
    const id = String(row?.dataDocumentId ?? "");
    if(!id) {continue;}
    const feedId = String(row?.dataFeedId ?? "");
    const seen = byId.get(id);
    // A document can appear once per feed it belongs to. Preserve both independent switches when
    // the same document is attached to channel and physical-location feeds.
    byId.set(id, {
      row: seen?.row ?? row,
      channelAttached: (seen?.channelAttached ?? false) || feedId === SHOPIFY_INVENTORY_EVENT_FEED_ID,
      locationAttached: (seen?.locationAttached ?? false) || feedId === SHOPIFY_LOCATION_INVENTORY_EVENT_FEED_ID,
    });
  }

  return SHOPIFY_INVENTORY_EVENT_DOCUMENT_IDS.map((id) => {
    const found = byId.get(id);

    return {
      dataDocumentId: id,
      documentName: found?.row?.documentName || id,
      primaryEntityName: found?.row?.primaryEntityName || "",
      channelAttached: found?.channelAttached ?? false,
      locationAttached: found?.locationAttached ?? false,
      locationSupported: SHOPIFY_LOCATION_INVENTORY_EVENT_DOCUMENT_IDS.includes(id as typeof SHOPIFY_LOCATION_INVENTORY_EVENT_DOCUMENT_IDS[number]),
      missing: !found,
    };
  });
}

/**
 * Every inventory event document with its attachment state, from the cache.
 *
 * The cached table holds one row per (document, feed) because `DataDocumentAndFeed` left-joins:
 * unattached documents arrive with no feed, and a document on two feeds arrives twice. Both shapes
 * are collapsed here rather than in the projection, so the stored rows stay a faithful copy of what
 * the OMS returned.
 */
export function useInventoryEventDocuments() {
  const { records, hydrated } = useLiveEntity<any>(companyDb.tables.inventoryEventDocuments);
  const documents = computed(() => toInventoryEventDocuments(records.value));

  return { documents, hydrated };
}

/**
 * Attach or detach one document from the inventory event feed.
 *
 * Not cosmetic: for a real-time feed Moqui derives which entity writes fire the feed from the
 * documents attached to it, so detaching one stops that class of inventory event being recorded at
 * all. The change lands when the entity cache behind that lookup expires, not immediately.
 */
export async function setInventoryEventDocumentAttachedForFeed(
  dataFeedId: string,
  dataDocumentId: string,
  attached: boolean,
): Promise<void> {
  if (![SHOPIFY_INVENTORY_EVENT_FEED_ID, SHOPIFY_LOCATION_INVENTORY_EVENT_FEED_ID].includes(dataFeedId)) {
    throw new Error("Unsupported Shopify inventory event feed.");
  }
  const base = `admin/dataFeeds/${dataFeedId}/documents`;
  const resp: any = attached
    ? await api({
      url: base,
      method: "post",
      data: { dataFeedId, dataDocumentId },
    })
    : await api({ url: `${base}/${dataDocumentId}`, method: "delete" });
  if(commonUtil.hasError(resp)) {
    throw new Error(attached
      ? "The OMS rejected attaching the document to the feed."
      : "The OMS rejected detaching the document from the feed.");
  }
  // Write-through. The domain re-lists just this document and snapshot-replaces its slice, so the
  // row for the feed it just left is pruned rather than left behind as a phantom attachment.
  await refreshAfterMutation("inventoryEventDocument", { dataDocumentId });
}

/** Backwards-compatible shorthand for callers that control the aggregate/channel feed. */
export async function setInventoryEventDocumentAttached(
  dataDocumentId: string,
  attached: boolean,
): Promise<void> {
  return setInventoryEventDocumentAttachedForFeed(
    SHOPIFY_INVENTORY_EVENT_FEED_ID,
    dataDocumentId,
    attached,
  );
}

/**
 * Point a pre-order or back-order channel at a parking facility: map the facility to the channel's Shopify
 * location for this shop (a facility maps to one location per shop, so a previous mapping moves), then make
 * it the store's only active parking purpose of the channel's type. Both are what the connector's order
 * location projection reads.
 */
export async function configureFutureChannelParking(params: {
  shopId: string;
  productStoreId: string;
  channelTypeEnumId: string;
  shopifyLocationId: string;
  facilityId: string;
  locationByFacility: Record<string, string>;
  activePurposes: any[];
}): Promise<void> {
  const parking = FUTURE_CHANNEL_PARKING[params.channelTypeEnumId];
  if(!parking) {throw new Error(translate("Only pre-order and back-order channels use a parking facility."));}
  if(!params.productStoreId) {throw new Error(translate("This Shopify connection has no product store."));}
  if(params.locationByFacility[params.facilityId] !== String(params.shopifyLocationId)) {
    const resp: any = await useShopifyShopMutations(params.shopId).saveLocation({
      facilityId: params.facilityId,
      shopifyLocationId: String(params.shopifyLocationId),
    });
    if(commonUtil.hasError(resp)) {throw new Error(withServerMessage(translate("The OMS rejected mapping the parking facility to the Shopify location."), resp));}
  }
  await setStoreParkingFacility({
    productStoreId: params.productStoreId,
    facilityId: params.facilityId,
    purposeEnumId: parking.purposeEnumId,
    activePurposes: params.activePurposes,
  });
}

/**
 * ShopifyInventoryChannelType. A physical channel publishes its facility group's ATP; a pre-order or
 * back-order channel publishes that type of future inventory at the group's facilities, and its orders
 * show at the store's matching parking facility.
 */
export const CHANNEL_TYPE = {
  physical: "SICT_PHYSICAL",
  preOrder: "SICT_PRE_ORDER",
  backOrder: "SICT_BACK_ORDER",
} as const;
export type InventoryChannelType = typeof CHANNEL_TYPE[keyof typeof CHANNEL_TYPE];

/** The store facility purpose each future channel type needs, and the facility type its parking uses. */
export const FUTURE_CHANNEL_PARKING: Record<string, { purposeEnumId: string; facilityTypeId: string }> = {
  [CHANNEL_TYPE.preOrder]: { purposeEnumId: "FP_PRE_ORDER_PARK", facilityTypeId: "PRE_ORDER" },
  [CHANNEL_TYPE.backOrder]: { purposeEnumId: "FP_BACKORDER_PARK", facilityTypeId: "BACKORDER" },
};

/** A channel row from before the type existed reads as physical, as the server defaults it. */
export function channelTypeOf(channel: any): InventoryChannelType {
  return (channel?.channelTypeEnumId || CHANNEL_TYPE.physical) as InventoryChannelType;
}

/** Every store's facility purposes (class B), for the parking half of the future channel checks. */
export function useProductStoreFacilityPurposes() {
  const { records, hydrated } = useLiveEntity<any>(companyDb.tables.productStoreFacilityPurposes);

  return { purposes: records, hydrated };
}

/**
 * Make `facilityId` the store's only active parking facility for `purposeEnumId`. The purpose is "(One)":
 * the connector refuses to project a future channel when the store has two active rows, so any other
 * active row of that purpose is ended (PUT thruDate) after the new one is created.
 */
export async function setStoreParkingFacility(params: {
  productStoreId: string;
  facilityId: string;
  purposeEnumId: string;
  activePurposes: any[];
}): Promise<void> {
  const { productStoreId, facilityId, purposeEnumId } = params;
  const current = params.activePurposes.filter((row: any) =>
    row.productStoreId === productStoreId && row.facilityPurposeEnumId === purposeEnumId);
  if(current.length === 1 && current[0].facilityId === facilityId) {return;}
  const now = Date.now();
  let writeError: unknown;
  try {
    if(!current.some((row: any) => row.facilityId === facilityId)) {
      const created: any = await api({
        url: "oms/productStoreFacilityPurposes",
        method: "post",
        data: { productStoreId, facilityId, facilityPurposeEnumId: purposeEnumId, fromDate: now },
      });
      if(commonUtil.hasError(created)) {throw new Error(withServerMessage(translate("The OMS rejected the parking facility."), created));}
    }
    for(const row of current.filter((row: any) => row.facilityId !== facilityId)) {
      const ended: any = await api({
        url: "oms/productStoreFacilityPurposes",
        method: "put",
        data: {
          productStoreId, facilityId: row.facilityId, facilityPurposeEnumId: purposeEnumId,
          fromDate: row.fromDate, thruDate: now,
        },
      });
      if(commonUtil.hasError(ended)) {throw new Error(withServerMessage(translate("The new parking facility was added, but the previous one could not be ended."), ended));}
    }
  } catch(error) {
    writeError = error;
  }

  // A created row is committed even when ending the previous one fails, so the cache is reconciled on
  // every path; a retry then sees the new row and never POSTs it again.
  try {
    await refreshAfterMutation("productStoreFacilityPurpose", { productStoreId });
  } catch(reconcileError) {
    if(!writeError) {throw reconcileError;}
  }
  if(writeError) {throw writeError;}
}

/**
 * Map one facility group to one Shopify location as an aggregate inventory channel.
 */
export async function createInventoryChannel(params: {
  shopId: string;
  facilityGroupId: string;
  shopifyLocationId: string;
  channelTypeEnumId?: InventoryChannelType;
  description?: string;
  fromDate?: number | string;
}): Promise<string | undefined> {
  const resp: any = await api({
    url: "sob/shopify/inventoryChannels",
    method: "post",
    data: {
      shopId: params.shopId,
      facilityGroupId: params.facilityGroupId,
      shopifyLocationId: params.shopifyLocationId,
      channelTypeEnumId: params.channelTypeEnumId ?? CHANNEL_TYPE.physical,
      fromDate: params.fromDate ?? Date.now(),
      ...(params.description ? { description: params.description } : {}),
    },
  });
  if(commonUtil.hasError(resp)) {
    throw new Error("The OMS rejected the inventory channel mapping.");
  }
  const inventoryChannelId = resp?.data?.inventoryChannelId;
  if(inventoryChannelId) {await refreshAfterMutation("inventoryChannel", { inventoryChannelId });}

  return inventoryChannelId;
}

/**
 * Edit an existing channel: its description, the Shopify location it feeds, or its thruDate.
 *
 * shopId and facilityGroupId are deliberately not editable. Either one changing makes this a mapping
 * between different things rather than an edit of this one, and the pending deltas already recorded
 * against the channel were calculated for the old pair.
 *
 * Moving shopifyLocationId is a real inventory operation, not a label change: the OMS records a
 * clearing delta against the location being left so it does not keep the stock forever, and the new
 * location is seeded by a full aggregate ATP reset. Expiring a channel (thruDate) clears its location
 * the same way.
 */
export async function updateInventoryChannel(params: {
  inventoryChannelId: string;
  description?: string;
  shopifyLocationId?: string;
  thruDate?: string | null;
}): Promise<void> {
  const { inventoryChannelId, ...changes } = params;
  const resp: any = await api({
    url: `sob/shopify/inventoryChannels/${inventoryChannelId}`,
    method: "put",
    data: { inventoryChannelId, ...changes },
  });
  if(commonUtil.hasError(resp)) {
    throw new Error("The OMS rejected the inventory channel change.");
  }
  // The PUT returns nothing useful and the sync screen reads the cached row.
  await refreshAfterMutation("inventoryChannel", { inventoryChannelId });
}

const EVENT_PUBLISHER_TEMPLATE_JOB = "publish_PendingShopifyInventoryAdjustments";
/** Shared by every `queue_*` feed job on this OMS; the message type is what differentiates them. */
export const FEED_SYSTEM_MESSAGE_SERVICE =
  "co.hotwax.shopify.system.ShopifySystemMessageServices.queue#FeedSystemMessage";
/** Must match the sync panel's physicalResetJob matcher. */
export const PHYSICAL_RESET_MESSAGE_TYPE = "ResetInventoryQoh";
export const ABSOLUTE_CHANNEL_RESET_SERVICE =
  "co.hotwax.sob.product.InventoryServices.generate#InventoryChannelInventoryFeed";

/** Existence probe so both ensure* helpers are safe to call twice. */
async function serviceJobExists(jobName: string): Promise<boolean> {
  try {
    const resp: any = await api({ url: `admin/serviceJobs/${encodeURIComponent(jobName)}`, method: "get" });
    if(commonUtil.hasError(resp)) {return false;}

    return !!(resp?.data?.jobDetail?.jobName ?? resp?.data?.jobName);
  } catch {
    return false;
  }
}

/**
 * One event publisher per CHANNEL.
 *
 * `publish#PendingShopifyInventoryAdjustments` takes a required inventoryChannelId and holds its
 * semaphore on that same value, so publishing is per channel, not per shop. The seeded
 * `publish_PendingShopifyInventoryAdjustments` row is a TEMPLATE that must stay paused - it carries
 * no inventoryChannelId, and unpausing it only produces failed runs. Each channel gets its own clone.
 * Created paused: activation is a separate reviewed step, per the release runbook.
 *
 * This was previously keyed by shopId and passed a `shopId` parameter. The service no longer accepts
 * that, so a clone provisioned the old way could never run - it failed on the missing required
 * inventoryChannelId, and one publisher per shop could not serve two channels on the same shop.
 */
export async function ensureChannelEventPublisherJob(inventoryChannelId: string): Promise<string> {
  const jobName = `${EVENT_PUBLISHER_TEMPLATE_JOB}_${inventoryChannelId}`;
  if(await serviceJobExists(jobName)) {return jobName;}

  await api({
    url: `admin/serviceJobs/${EVENT_PUBLISHER_TEMPLATE_JOB}/clone`,
    method: "POST",
    data: { newJobName: jobName },
  });
  await api({
    url: `admin/serviceJobs/${jobName}`,
    method: "PUT",
    data: {
      jobName,
      // The clone copies the template's "TEMPLATE (clone per inventory channel)" description otherwise.
      description: `Publish pending Shopify inventory events for channel ${inventoryChannelId}`,
      paused: "Y",
      serviceJobParameters: [
        { parameterName: "inventoryChannelId", parameterValue: inventoryChannelId },
        { parameterName: "maxChangeCount", parameterValue: "100" },
        { parameterName: "staleSendingMinutes", parameterValue: "60" },
      ],
    },
  });
  await refreshAfterMutation("serviceJob", { jobName });

  return jobName;
}

export const DISCARD_PENDING_EVENTS_SERVICE =
  "co.hotwax.sob.product.InventoryServices.cancel#PendingShopifyInventoryAdjustmentEvents";
export const PRODUCED_SENDER_SERVICE =
  "org.moqui.impl.SystemMessageServices.send#AllProducedSystemMessages";
export const INVENTORY_ADJUSTMENT_MESSAGE_TYPE = "ShopifyInventoryAdjustment";
const DISCARD_PENDING_EVENTS_JOB = "cancel_PendingShopifyInventoryAdjustmentEvents";
const INVENTORY_ADJUSTMENT_SENDER_JOB = "send_ShopifyInventoryAdjustmentProducedSystemMessages";

/**
 * A MANUAL, run-on-demand handle on `cancel#PendingShopifyInventoryAdjustmentEvents`.
 *
 * The service takes the channel as a parameter, so ONE job serves every channel: the operator points
 * it at a channel by editing `inventoryChannelId`, then runs it. That is why this is created with NO
 * cron expression - a schedule would silently discard a channel's unbatched events every few minutes,
 * which is the opposite of what a discard tool is for. Created paused as well, so the only way it ever
 * runs is a deliberate Run now.
 *
 * `reason` is required by the service and lands verbatim in the cancelled System Message's messageText,
 * so it seeds to something that names the app rather than an empty string.
 */
export async function ensureChannelEventDiscardJob(params: {
  inventoryChannelId?: string;
  reason?: string;
} = {}): Promise<string> {
  const jobName = DISCARD_PENDING_EVENTS_JOB;
  if(await serviceJobExists(jobName)) {return jobName;}

  await api({
    url: "admin/serviceJobs",
    method: "POST",
    data: {
      jobName,
      serviceName: DISCARD_PENDING_EVENTS_SERVICE,
      description: "Discard unbatched aggregate inventory events for one inventory channel",
      paused: "Y",
    },
  });
  await api({
    url: `admin/serviceJobs/${jobName}`,
    method: "PUT",
    data: {
      jobName,
      paused: "Y",
      serviceJobParameters: [
        { parameterName: "inventoryChannelId", parameterValue: params.inventoryChannelId ?? "" },
        {
          parameterName: "reason",
          parameterValue: params.reason ||
            "Discarded from the Company app inventory event history.",
        },
      ],
    },
  });
  await refreshAfterMutation("serviceJob", { jobName });

  return jobName;
}

/**
 * A sender dedicated to ShopifyInventoryAdjustment messages.
 *
 * The aggregate inventory flow deliberately leaves its batch at SmsgProduced and relies on a scheduled
 * `send#AllProducedSystemMessages` to deliver it - see the comment in
 * createShopifyInventoryAdjustmentSystemMessage.groovy. The seeded `send_AllProducedSystemMessages_frequent`
 * is UNSCOPED, so inventory delivery shares a queue with every other outgoing message type on the OMS
 * and is held up by whatever else is backed up or erroring. `systemMessageTypeIds` restricts this clone
 * to inventory adjustments only, so this flow cannot get stuck behind another queue.
 *
 * `mode: sync` sends each message inline instead of dispatching it on a worker thread. That is the point
 * for this type: Shopify rate-limits per shop, and a throttled adjustment mutation freezes its rejection
 * into messageText and replays verbatim, so parallel sends risk storing a permanently wrong adjustment.
 *
 * Created paused: activating a sender is a deliberate step, per the release runbook.
 */
export async function ensureInventoryAdjustmentSenderJob(): Promise<string> {
  const jobName = INVENTORY_ADJUSTMENT_SENDER_JOB;
  if(await serviceJobExists(jobName)) {return jobName;}

  await api({
    url: "admin/serviceJobs",
    method: "POST",
    data: {
      jobName,
      serviceName: PRODUCED_SENDER_SERVICE,
      description: "Send produced Shopify inventory adjustment system messages",
      // Matches the per-channel publisher cadence: delivery should keep pace with batching rather
      // than lag it by the 15 minutes the unscoped seeded sender uses.
      cronExpression: "0 0/5 * * * ?",
      paused: "Y",
    },
  });
  await api({
    url: `admin/serviceJobs/${jobName}`,
    method: "PUT",
    data: {
      jobName,
      paused: "Y",
      serviceJobParameters: [
        // A plain comma-free string for a List parameter, the way the OMS's own
        // send_BulkProductAndVariantsByIdQueryProducedSystemMessages job passes it.
        { parameterName: "systemMessageTypeIds", parameterValue: INVENTORY_ADJUSTMENT_MESSAGE_TYPE },
        { parameterName: "mode", parameterValue: "sync" },
      ],
    },
  });
  await refreshAfterMutation("serviceJob", { jobName });

  return jobName;
}

/**
 * One absolute reconciliation job per CHANNEL. No template ships for this one, so it is created
 * outright. The sync panel finds it by serviceName plus the inventoryChannelId parameter, never by
 * name, so the parameter is what makes it belong to the channel.
 */
export async function ensureChannelResetJob(params: {
  inventoryChannelId: string;
  description?: string;
}): Promise<string> {
  const jobName = `reset_InventoryChannelInventory_${params.inventoryChannelId}`;
  let existing: any;
  if (await serviceJobExists(jobName)) {
    const response: any = await api({ url: `admin/serviceJobs/${encodeURIComponent(jobName)}`, method: "get" });
    if (commonUtil.hasError(response)) throw new Error(translate("Could not verify the existing reset job."));
    existing = response?.data?.jobDetail ?? response?.data;
    if (!existing?.jobName) throw new Error(translate("Could not verify the existing reset job."));
  }
  if (existing?.jobName) {
    if (existing.serviceName === ABSOLUTE_CHANNEL_RESET_SERVICE) return jobName;
    if (existing.serviceName !== "co.hotwax.sob.product.InventoryServices.post#InventoryChannelInventory") {
      throw new Error(translate("The existing reset job uses an unexpected service. Review its configuration before changing it."));
    }
    // Repair only the retired service name. Keep the operator's cadence and channel parameters.
    const response: any = await api({
      url: `admin/serviceJobs/${jobName}`, method: "PUT",
      data: { jobName, serviceName: ABSOLUTE_CHANNEL_RESET_SERVICE, paused: "Y" },
    });
    if (commonUtil.hasError(response)) throw new Error(translate("The OMS rejected the reset job repair."));
    await refreshAfterMutation("serviceJob", { jobName });
    return jobName;
  }


  await api({
    url: "admin/serviceJobs",
    method: "POST",
    data: {
      jobName,
      serviceName: ABSOLUTE_CHANNEL_RESET_SERVICE,
      description: params.description || `Full aggregate ATP reset for ${params.inventoryChannelId}`,
      cronExpression: "0 0 */4 * * ?",
      paused: "Y",
    },
  });
  await api({
    url: `admin/serviceJobs/${jobName}`,
    method: "PUT",
    data: {
      jobName,
      paused: "Y",
      serviceJobParameters: [
        { parameterName: "inventoryChannelId", parameterValue: params.inventoryChannelId },
      ],
    },
  });
  await refreshAfterMutation("serviceJob", { jobName });

  return jobName;
}

/**
 * One physical-location QOH reset per SHOP REMOTE. No template ships, so it is created outright,
 * mirroring the other `queue_*` feed jobs on this OMS (same service, same three parameters).
 *
 * The sync panel finds this job by parameter, never by name: systemMessageRemoteId must be the
 * shop's remote, systemMessageTypeId must be ResetInventoryQoh, and runAsBatch must be "true".
 * Miss any of the three and the panel reports "Not configured" - which is what it did before this
 * existed, leaving a cold-start connection with no way to create the job from the UI at all.
 */
export async function ensureShopPhysicalInventoryResetJob(params: {
  systemMessageRemoteId: string;
  description?: string;
}): Promise<string> {
  const jobName = `queue_ResetInventoryQoh_${params.systemMessageRemoteId}`;
  if(await serviceJobExists(jobName)) {return jobName;}

  await api({
    url: "admin/serviceJobs",
    method: "POST",
    data: {
      jobName,
      serviceName: FEED_SYSTEM_MESSAGE_SERVICE,
      description: params.description ||
        `Reset physical location QOH for ${params.systemMessageRemoteId}`,
      cronExpression: "0 0 * * * ?",
      paused: "Y",
    },
  });
  await api({
    url: `admin/serviceJobs/${jobName}`,
    method: "PUT",
    data: {
      jobName,
      paused: "Y",
      serviceJobParameters: [
        { parameterName: "systemMessageTypeId", parameterValue: PHYSICAL_RESET_MESSAGE_TYPE },
        { parameterName: "systemMessageRemoteId", parameterValue: params.systemMessageRemoteId },
        { parameterName: "runAsBatch", parameterValue: "true" },
      ],
    },
  });
  await refreshAfterMutation("serviceJob", { jobName });

  return jobName;
}

export const PHYSICAL_ATP_RESET_SERVICE = "co.hotwax.sob.product.InventoryServices.generate#PhysicalLocationInventoryFeed";

/** Provision paused; never confuse an unsuccessful lookup with an absent job. */
export async function ensureShopPhysicalAtpResetJob(shopId: string): Promise<string> {
  if (!shopId.trim()) throw new Error(translate("A Shopify connection is required."));
  const jobName = `generate_PhysicalLocationInventoryFeed_${shopId}`;
  const response: any = await api({ url: "admin/serviceJobs", method: "get", params: { jobName, pageSize: 2 } });
  if (commonUtil.hasError(response) || !(Array.isArray(response?.data?.serviceJobList) || response?.data?.serviceJobCount === 0)) {
    throw new Error(translate("Could not verify the physical ATP reset job."));
  }
  const jobs = response.data.serviceJobList || [];
  if (jobs.some((job: any) => job.jobName !== jobName) || jobs.length > 1) {
    throw new Error(translate("Could not verify the physical ATP reset job."));
  }
  if (jobs.length) {
    const job = jobs[0];
    const parameters = job.serviceJobParameters || [];
    if (job.serviceName !== PHYSICAL_ATP_RESET_SERVICE || !parameters.some((parameter: any) => parameter.parameterName === "shopId" && parameter.parameterValue === shopId)) {
      throw new Error(translate("The physical ATP reset job has a different scope. Review its configuration."));
    }
    return jobName;
  }
  let config: any;
  try {
    config = await api({ url: "admin/dataManager/RESET_PHYSICAL_LOC_INV", method: "get" });
  } catch {
    throw new Error(translate("Could not read physical ATP reset configuration. Check access and connector upgrade setup before retrying."));
  }
  if (commonUtil.hasError(config) || config?.data?.configId !== "RESET_PHYSICAL_LOC_INV" || config.data.importServiceName !== "co.hotwax.sob.product.InventoryServices.import#PhysicalLocationInventory") {
    throw new Error(translate("Physical ATP reset setup is missing. Load the connector upgrade configuration before creating this job."));
  }
  const created: any = await api({ url: "admin/serviceJobs", method: "POST", data: {
    jobName, serviceName: PHYSICAL_ATP_RESET_SERVICE,
    description: `Physical location ATP reset for ${shopId}`, cronExpression: "0 0 * * * ?", paused: "Y",
  } });
  if (commonUtil.hasError(created)) throw new Error(translate("The OMS rejected the physical ATP reset job."));
  try {
    const configured: any = await api({ url: `admin/serviceJobs/${jobName}`, method: "PUT", data: {
      jobName, paused: "Y", serviceJobParameters: [{ parameterName: "shopId", parameterValue: shopId }],
    } });
    if (commonUtil.hasError(configured)) throw new Error("configuration rejected");
    await refreshAfterMutation("serviceJob", { jobName });
  } catch {
    throw new Error(translate("The physical ATP reset job was created paused, but its configuration could not be confirmed. Review the existing job before retrying setup."));
  }
  return jobName;
}

/**
 * One shop by shopId. Replaces the old `shopifyStore.getShopById` getter.
 *
 * Takes a ref or getter as well as a plain string: `:id` routes reuse the component instance when
 * only the param changes, so a view that reads this from a raw `props.id` stays pinned to the shop
 * it first mounted with while everything else on the page re-scopes.
 */
export const useShopifyShop = (shopId: MaybeRefOrGetter<string | undefined>) => {
  const { first: record, hydrated } = useLiveEntity<any>(companyDb.tables.shopifyShops, () => {
    const id = toValue(shopId);
    return id ? { equals: { shopId: id } } : { filter: () => false };
  });
  return { record, hydrated };
};

export function useShopsForProductStore(productStoreId: string | undefined) {
  const { records, hydrated } = useLiveEntity<any>(
    companyDb.tables.shopifyShops,
    productStoreId ? { scope: { field: "productStoreId", value: productStoreId } } : {},
  );

  return { shops: records, hydrated };
}

// ---------------------------------------------------------------------------------------------
// Inventory locations
// ---------------------------------------------------------------------------------------------

/**
 * Stable ordering for a shop-scoped table read WITHOUT a shop scope.
 *
 * ⚠️ Several pages read these tables across every shop on purpose — the NetSuite mapping screens have
 * no shop context and show Shopify values as reference. That is fine. What is NOT fine is that they then
 * `find(...)` or `reduce(...)` a single winner out of rows from several shops, so the value displayed
 * depends on IndexedDB iteration order: nondeterministic between reloads, not merely arbitrary.
 *
 * Sorting by `shopId` makes the winner STABLE. It does not make it right — where more than one shop maps
 * the same thing, the honest display is the set, and callers that care should use the `*ByKey` grouping
 * a composable exposes alongside its collapsed map. This removes the flakiness; the product question of
 * what to show is left visible at the call site.
 */
function stableByShop<T extends Record<string, any>>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => String(a?.shopId ?? "").localeCompare(String(b?.shopId ?? "")));
}

export function useShopifyLocations(shopId: string | undefined) {
  const { records: unordered, hydrated } = useLiveEntity<any>(
    companyDb.tables.shopifyLocations,
    shopId
      ? { scope: { field: "shopId", value: shopId }, filter: isShopifyLocationMapping }
      : { filter: isShopifyLocationMapping },
  );

  // Stable order so an unscoped read's `find`/`reduce` winner does not vary — see `stableByShop`.
  const records = computed(() => stableByShop(unordered.value));

  /**
   * facilityId → shopifyLocationId, for screens that list facilities and show each one's mapped
   * Shopify id. Provided as a map because callers otherwise index the records array by facilityId,
   * which silently yields undefined and renders every row as unmapped.
   *
   * There is deliberately no single-valued inverse: several facilities may share one Shopify
   * location, so a location → facility map would silently keep only one of them. A caller that needs
   * the reverse lookup should group into `Record<string, string[]>`.
   */
  const locationByFacility = computed<Record<string, string>>(() =>
    records.value.reduce((map: Record<string, string>, row: any) => {
      if(row.facilityId) {map[row.facilityId] = row.shopifyLocationId ?? "";}

      return map;
    }, {}));

  return { locations: records, locationByFacility, records, hydrated };
}

// ---------------------------------------------------------------------------------------------
// Type mappings — one table backs every mapping page, sliced by shop + mappedTypeId
// ---------------------------------------------------------------------------------------------

export function useShopifyTypeMappings(shopId: string | undefined, mappedTypeId: string) {
  const { records: unordered, hydrated } = useLiveEntity<any>(
    companyDb.tables.shopifyTypeMappings,
    shopId ? { scope: { field: "shopId", value: shopId } } : {},
  );

  // Stable order so an unscoped read's `find` returns the same row every reload — see `stableByShop`.
  const records = computed(() => stableByShop(unordered.value));

  const mappings = computed(() => records.value.filter((row: any) => row.mappedTypeId === mappedTypeId));

  /** OMS value → Shopify key, the direction mapping editors read. */
  const keyByValue = computed<Record<string, string>>(() =>
    mappings.value.reduce((map: Record<string, string>, row: any) => {
      if(row.mappedValue) {map[row.mappedValue] = row.mappedKey ?? "";}

      return map;
    }, {}));

  return { mappings, keyByValue, hydrated };
}

export function useShopifyCarrierShipments(shopId: string | undefined) {
  const { records: unordered, hydrated } = useLiveEntity<any>(
    companyDb.tables.shopifyCarrierShipments,
    shopId ? { scope: { field: "shopId", value: shopId } } : {},
  );

  // Stable order so the collapsed map below picks the same row every reload — see `stableByShop`.
  const records = computed(() => stableByShop(unordered.value));

  /**
   * `${carrierPartyId}_${shipmentMethodTypeId}` → row.
   *
   * The shipment-method screens index this map directly (matching a shipping method's `partyId`
   * to a carrier), so the keyed shape is part of their contract — an array would break the
   * lookups silently.
   */
  const byCarrierAndMethod = computed<Record<string, any>>(() =>
    records.value.reduce((map: Record<string, any>, row: any) => {
      if(row.carrierPartyId && row.shipmentMethodTypeId) {
        map[`${row.carrierPartyId}_${row.shipmentMethodTypeId}`] = row;
      }

      return map;
    }, {}));

  /**
   * The SAME key → EVERY matching row, not one winner.
   *
   * ⚠️ `byCarrierAndMethod` has no shop in its key, so on an unscoped read two shops mapping the same
   * carrier + method collapse into one entry and one of them is silently dropped. That is invisible in
   * the UI — a map collapse renders as a normal single value. Callers reading across shops should use
   * this and decide what to show; `length > 1` is the signal that a single value would be a lie.
   */
  const allByCarrierAndMethod = computed<Record<string, any[]>>(() =>
    records.value.reduce((map: Record<string, any[]>, row: any) => {
      if(row.carrierPartyId && row.shipmentMethodTypeId) {
        (map[`${row.carrierPartyId}_${row.shipmentMethodTypeId}`] ||= []).push(row);
      }

      return map;
    }, {}));

  return { carrierShipments: records, byCarrierAndMethod, allByCarrierAndMethod, hydrated };
}


/**
 * Shopify mappings for ONE facility — the local equivalent of `oms/ShopFacilityMappings`.
 *
 * That endpoint returns `ShopifyShopLocationView`, which is simply `ShopifyShop ⋈
 * ShopifyShopLocation` with every field of both aliased. Both sides are already cached, so this
 * is a client-side join instead of a request: no new domain, no extra sync.
 */
export function useShopifyFacilityMappings(facilityId: string | undefined) {
  const { records: locations, hydrated } = useLiveEntity<any>(
    companyDb.tables.shopifyLocations,
    facilityId
      ? { scope: { field: "facilityId", value: facilityId }, filter: isShopifyLocationMapping }
      : { filter: isShopifyLocationMapping },
  );
  const { records: shops } = useLiveEntity<any>(companyDb.tables.shopifyShops);

  const mappings = computed(() => {
    const shopById = shops.value.reduce((map: Record<string, any>, shop: any) => {
      map[shop.shopId] = shop;

      return map;
    }, {});

    return locations.value.map((location: any) => ({
      ...(shopById[location.shopId] ?? {}),
      ...location,
    }));
  });

  return { mappings, hydrated };
}

// ---------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------

/**
 * Locations as SHOPIFY reports them — remote truth, never cached.
 *
 * Used by the location audit, which compares what Shopify has against the cached OMS mappings to
 * find locations that exist on one side only. The OMS half comes from `useShopifyLocations`, so this
 * is the only request the audit needs.
 */
export async function fetchLocationsFromShopify(shopId: string, params?: { includeLegacy?: boolean }): Promise<any[]> {
  const resp: any = await api({
    url: `shopify/shops/${encodeURIComponent(shopId)}/shopify-locations`,
    method: "get",
    params,
  });

  return (resp?.data?.locations?.edges ?? []).map((edge: any) => edge?.node).filter(Boolean);
}

export interface WriteOptions {
  /**
   * Refresh the affected cache after this write. Default true.
   *
   * Pass `false` in a "save all" loop and call the matching `refresh*` method once afterwards:
   * refreshing per row turns one user action into N scoped re-lists.
   */
  refresh?: boolean;
}

/**
 * Every write scoped to one Shopify shop.
 *
 * The cache consequence lives here rather than at the call site, which is the whole point: these
 * five writes had 30 call sites across 8 screens, 13 of which hand-wrote their own
 * `refreshAfterMutation(...)` with the scope spelled out inline. Spelling a scope out 13 times is
 * 13 chances to pass the wrong key — and that had already happened for shops (see the
 * `shopifyShop` domain note in referenceDomains.ts).
 *
 * Type mappings are the subtle one: the table holds EVERY mapping type for the shop, so a refresh
 * must carry `mappedTypeId` as well or a payment-method save re-lists under the wrong slice.
 */
/**
 * The Shopify shop id for a product store, keyed by `shopifyShopId` (NOT `shopId`).
 *
 * The distinction matters: `shopId` is the local record id (e.g. "10000") while `shopifyShopId` is
 * Shopify's own id (e.g. "6973849727"), and it is the latter that doubles as the facility group id
 * in `primaryFacilityGroupId`.
 */
export function useShopifyShopIdForProductStore() {
  const { shops } = useShopifyShops();
  const shopifyShopIdFor = (productStoreId: string) =>
    shops.value.find((shop: any) => shop.productStoreId === productStoreId)?.shopifyShopId ?? "";

  return { shopifyShopIdFor };
}

export function useShopifyShopQueries(shopId: string) {
  const fetchTypeMappingsForShop = async (mappedTypeId: string) => {
    let mappings: any[] = [];
    let pageIndex = 0;
    let resp: any;
    do {
      resp = await api({
        url: "oms/shopifyShops/typeMappings",
        method: "get",
        params: { shopId, mappedTypeId, pageSize: 100, pageIndex }
      });
      if(!commonUtil.hasError(resp) && resp.data) {
        mappings = [...mappings, ...resp.data];
      } else {
        break;
      }
      pageIndex++;
    } while(resp.data && resp.data.length >= 100);

    return mappings;
  };

  const fetchCarrierShipmentsForShop = async () => {
    let shipments: any[] = [];
    let pageIndex = 0;
    let resp: any;
    do {
      resp = await api({
        url: "oms/shopifyShops/carrierShipments",
        method: "get",
        params: { shopId, pageSize: 100, pageIndex }
      });
      if(!commonUtil.hasError(resp) && resp.data) {
        shipments = [...shipments, ...resp.data];
      } else {
        break;
      }
      pageIndex++;
    } while(resp.data && resp.data.length >= 100);

    return shipments;
  };

  return {
    fetchTypeMappingsForShop,
    fetchCarrierShipmentsForShop
  };
}

export function useShopifyShopMutations(shopId: string) {
  const shop = () => encodeURIComponent(shopId);
  const wants = (options?: WriteOptions) => options?.refresh !== false;

  /**
   * Re-read the affected slice. Exposed so batch callers can refresh exactly once.
   *
   * Type mappings refresh SHOP-WIDE, deliberately — takes no `mappedTypeId`. The cache prunes by a
   * single scope field (`shopId`), so a per-type refresh would delete the shop's other mapping
   * types; see the domain note in referenceDomains.ts.
   */
  const refreshTypeMappings = () => refreshAfterMutation("shopifyTypeMapping", { shopId });
  const refreshLocations = () => refreshAfterMutation("shopifyLocation", { shopId });
  const refreshCarrierShipments = () => refreshAfterMutation("shopifyCarrierShipment", { shopId });

  /**
   * DELETE one mapping row by its full PK. Moqui's entity-auto delete reads a PK value of `*` as a
   * wildcard and deletes every matching row, so a key of `*` would wipe the shop's whole table —
   * refuse it, and an empty key, before the request goes out.
   */
  const deleteMapping = async (url: string, pk: Record<string, string>, refresh: () => Promise<unknown>, options?: WriteOptions) => {
    if(Object.values(pk).some((value) => !value || value === "*")) {throw new Error(`Refusing to delete ${url} without an exact key`);}
    const resp: any = await api({ url, method: "delete", data: { ...pk, shopId } });
    if(!commonUtil.hasError(resp) && wants(options)) {await refresh();}

    return resp;
  };

  return {
    refreshTypeMappings,
    refreshLocations,
    refreshCarrierShipments,

    async updateShop(payload: Record<string, any>, options?: WriteOptions) {
      const resp: any = await api({
        url: `oms/shopifyShops/shops/${shop()}`,
        method: "put",
        data: { ...payload, shopId },
      });
      if(!commonUtil.hasError(resp) && wants(options)) {await refreshAfterMutation("shopifyShop", { shopId });}

      return resp;
    },

    /**
     * Upsert a type mapping. The endpoint is `store`, and the entity PK is
     * (shopId, mappedKey) — so re-saving the same key overwrites its value, while a NEW key inserts
     * a new row and leaves the old key behind (see `deleteTypeMapping`).
     */
    async saveTypeMapping(
      payload: { mappedTypeId: string; mappedKey: string; mappedValue?: string },
      options?: WriteOptions,
    ) {
      const resp: any = await api({
        url: "oms/shopifyShops/typeMappings",
        method: "post",
        data: { ...payload, shopId },
      });
      if(!commonUtil.hasError(resp) && wants(options)) {await refreshTypeMappings();}

      return resp;
    },

    /**
     * Delete a mapping key. The PK is (shopId, mappedKey), so this is how a RENAME drops its old key
     * and how clearing an input unmaps a row.
     *
     * `DELETE oms/shopifyShops/typeMappings` exists from oms v3.1.0. Before that it answered 405 and
     * clearing re-posted the key with an empty `mappedValue`, so databases still hold value-less rows
     * from that workaround — which is why every reader keeps skipping them.
     */
    deleteTypeMapping(payload: { mappedKey: string }, options?: WriteOptions) {
      return deleteMapping("oms/shopifyShops/typeMappings", { mappedKey: payload.mappedKey }, refreshTypeMappings, options);
    },

    async saveCarrierShipment(payload: Record<string, any>, options?: WriteOptions) {
      const resp: any = await api({
        url: "oms/shopifyShops/carrierShipments",
        method: "post",
        data: { ...payload, shopId },
      });
      if(!commonUtil.hasError(resp) && wants(options)) {await refreshCarrierShipments();}

      return resp;
    },

    /**
     * Delete a carrier-shipment mapping. The PK is (shopId, shopifyShippingMethod) and the POST is
     * `create`, so neither a rename nor a clear can update the row in place: both delete it. Posting an
     * empty name instead makes Moqui generate a sequenced key and insert a junk row.
     */
    deleteCarrierShipment(payload: { shopifyShippingMethod: string }, options?: WriteOptions) {
      return deleteMapping("oms/shopifyShops/carrierShipments", { shopifyShippingMethod: payload.shopifyShippingMethod }, refreshCarrierShipments, options);
    },

    /** Upsert a location↔facility mapping (`ShopifyShopLocation` `store`). */
    async saveLocation(payload: Record<string, any>, options?: WriteOptions) {
      const resp: any = await api({
        url: "oms/shopifyShops/locations",
        method: "post",
        data: { ...payload, shopId },
      });
      if(!commonUtil.hasError(resp) && wants(options)) {await refreshLocations();}

      return resp;
    },

    /** Unmap a facility from this shop — deletes its `ShopifyShopLocation` row, PK (shopId, facilityId). */
    deleteLocation(payload: { facilityId: string }, options?: WriteOptions) {
      return deleteMapping("oms/shopifyShops/locations", { facilityId: payload.facilityId }, refreshLocations, options);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// 1.5 Inventory event sources — the artifact behind a ShopifyInventoryAdjustmentDetail row
// ---------------------------------------------------------------------------------------------
/**
 * Turns an inventory event's `eventReferenceId` into the artifact a person recognises: the order it
 * came from, the operator who logged a variance, the name of the cycle count that produced it.
 *
 * The ledger row carries none of this. `ShopifyInventoryAdjustmentDetail` names a remote Shopify target
 * and a delta, and the reference is the SOURCE ROW'S natural key -- a receiptId, an itemIssuanceId, an
 * inventoryItemId plus a detail sequence. Which lookup resolves it therefore depends on the event type,
 * and there is no single endpoint that covers all of them. One resolver per family, dispatched on
 * eventTypeId, is the shape the data forces.
 *
 * Every path here was read from the live Swagger catalogs on this OMS
 * (rest/service.swagger/{oms,poorti,inventory-cycle-count}). Where a family has no path, it is recorded
 * as unresolved with the reason rather than left blank -- an operator asking "which order was that"
 * deserves "the OMS does not expose it" over silence.
 */

/** What a caller knows about one row before any lookup. */
export interface InventoryEventSourceLookup {
  eventTypeId: string;
  eventReferenceId: string;
}

export interface InventoryEventSource {
  /** The artifact, named. "Sales order SO-10042", "Weekly cycle count 42". */
  label: string;
  /** The person, where one is knowable. */
  actor?: string;
  /** One more fact worth a line: a reason, an outcome, a source system. */
  note?: string;
  /** Set instead of `label` when the OMS exposes no path. Explains why, never blank. */
  unresolved?: string;
  /**
   * This answer depended on something that was not loaded yet (a cold cache), not on a fact about the
   * data. Stored like any other answer so the row says something now, but re-asked on a later pass.
   * Without it, a row opened in the first second after view entry kept "no cached member facilities"
   * for the rest of the session.
   */
  retryable?: boolean;
}

/**
 * Results are keyed by type plus reference, not by ledger row: one receipt or one cycle count fans out
 * to a row per inventory item, and they all resolve to the same artifact. Keying on the row would make
 * the same call once per fan-out branch.
 */
function inventoryEventSourceKey(eventTypeId: string, eventReferenceId: string): string {
  return `${eventTypeId}|${eventReferenceId}`;
}

const eventSources = ref(new Map<string, InventoryEventSource>());

/**
 * What has been asked, and how it went.
 *
 * A bare "already requested" set was not enough to be both quiet and correct. A THROWN failure has to
 * be retried (a blip must not mark a row permanently unresolvable), but retrying it forever is a
 * request storm: the caller re-fires on every cache tick, so an endpoint this OMS does not expose was
 * re-asked every ten seconds for as long as the page stayed open. And a RETURNED soft answer has to be
 * re-asked too, but only until the cache it depended on is warm.
 *
 * So each key carries its attempt count and its in-flight promise instead.
 */
interface InventoryEventSourceAttempt {
  /** A pass is resolving this key right now, so a concurrent pass must not queue it again. */
  pending: boolean;
  /** Thrown failures so far. At the cap the key is answered with the failure and left alone. */
  failures: number;
  /** The stored answer was cache-dependent; ask again on a later pass. */
  retryable: boolean;
}

const eventSourceAttempts = new Map<string, InventoryEventSourceAttempt>();
/**
 * Bumped by the logout sweep. A lookup already awaiting `api()` when the session is cleared captures
 * this first and drops its answer if it moved, so the previous tenant's orders and operator names can
 * never land in the next session's maps.
 */
let eventSourceGeneration = 0;
/** How many times a thrown lookup is retried before the page stops asking. */
const MAX_SOURCE_LOOKUP_FAILURES = 3;
/** Independent lookups run together, but not unboundedly: this is a shared OMS. */
const SOURCE_LOOKUP_CONCURRENCY = 6;

/** Names per userLoginId. Only a SUCCESSFUL lookup is cached, and the in-flight promise is shared. */
const eventSourceActors = new Map<string, string>();
const eventSourceActorRequests = new Map<string, Promise<string>>();

// Module state survives an SPA logout: without this, user B reads user A's resolved artifacts.
onSessionCleared(() => {
  eventSourceGeneration += 1;
  eventSources.value = new Map();
  eventSourceAttempts.clear();
  eventSourceActors.clear();
  eventSourceActorRequests.clear();
  // Re-probed per session: the next tenant may be on an OMS that does have the movement root.
  movementRootAvailable = null;
  movementRootProbe = null;
  movementOrders.clear();
});

async function readEventSource(url: string, params?: Record<string, unknown>): Promise<any> {
  const response: any = await api({ url, method: "get", params });
  if(commonUtil.hasError(response)) {throw response;}

  return response?.data;
}

/** Entity-list mounts on this OMS return a bare array, which is why the domain unwraps with a null key. */
function asEventSourceRows(data: unknown): any[] {
  return Array.isArray(data) ? data : [];
}

/** The order as a person cites it, falling back to the id when the header carries no name. */
function eventSourceOrderLabel(row: any): string {
  const name = String(row?.orderName ?? "").trim();
  const orderId = String(row?.orderId ?? "").trim();
  if(!name && !orderId) {return "";}
  const order = name || orderId;
  if(row?.orderTypeId === "TRANSFER_ORDER") {return translate("Transfer order {order}", { order });}
  if(row?.orderTypeId === "PURCHASE_ORDER") {return translate("Purchase order {order}", { order });}

  return translate("Sales order {order}", { order });
}

/**
 * The person behind a login id, resolved once per session.
 *
 * Only a successful answer is cached. Caching the fallback would let ONE failed `oms/users` call
 * pin the raw login id as that operator's name for every later row that shares it, with no retry --
 * the row is displayed as "recorded by mfadmin" forever because of a single blip. The in-flight
 * promise is shared so two concurrent resolvers do not both ask for the same person.
 */
async function eventSourceActorName(userLoginId: string): Promise<string> {
  const id = String(userLoginId ?? "").trim();
  if(!id) {return "";}
  if(eventSourceActors.has(id)) {return eventSourceActors.get(id) as string;}

  const existing = eventSourceActorRequests.get(id);
  if(existing) {return existing;}

  const requestGeneration = eventSourceGeneration;
  const request = (async () => {
    try {
      const row = asEventSourceRows(await readEventSource("oms/users", { userLoginId: id, pageSize: 1 }))[0];
      const full = [row?.firstName, row?.lastName].filter(Boolean).join(" ").trim();
      const name = full || String(row?.groupName ?? "").trim() || id;
      // A logout landed while this was in flight: the name belongs to the previous session.
      if(requestGeneration === eventSourceGeneration) {eventSourceActors.set(id, name);}

      return name;
    } catch (error) {
      // Fall back to the id for THIS row, but do not remember it: the next row retries.
      logger.warn(`User [${id}] - Could not resolve a name for the login`, error);

      return id;
    } finally {
      eventSourceActorRequests.delete(id);
    }
  })();

  eventSourceActorRequests.set(id, request);

  return request;
}

/**
 * The four reservation families -- generic and transfer, create and release -- one call, no scan.
 *
 * The reference is `inventoryItemId:inventoryItemDetailSeqId`, which is exactly the path id plus the
 * filter this mount takes, so the row it describes is addressable directly. The only family where that
 * is true.
 */
async function resolveReservationSource(lookup: InventoryEventSourceLookup): Promise<InventoryEventSource> {
  const [inventoryItemId, detailSeqId] = lookup.eventReferenceId.split(":");
  if(!inventoryItemId || !detailSeqId) {
    return { label: "", unresolved: translate("The reference is not an inventory item plus a detail sequence.") };
  }
  const row = asEventSourceRows(await readEventSource(
    `oms/inventoryItem/${encodeURIComponent(inventoryItemId)}/detail`,
    { inventoryItemDetailSeqId: detailSeqId, pageSize: 1 }
  ))[0];
  const label = eventSourceOrderLabel(row);
  if(!label) {
    return { label: "", unresolved: translate("This reservation movement carries no order.") };
  }

  return { label, note: row?.orderStatusId ? translate("Order status {status}", { status: row.orderStatusId }) : undefined };
}

/**
 * SIE_PHYSICAL_INVENTORY / SIE_CYCLE_COUNT -- who, and which count.
 *
 * `varianceDecisions` is the one enrichment resource on this OMS that needs no path scope: it takes the
 * physicalInventoryId straight off the ledger reference. Its own contract describes it as bridging a
 * cycle-count variance to the decision that produced it, which is precisely the question here.
 *
 * A SIE_PHYSICAL_INVENTORY row is a MANUAL variance and has no count decision behind it, so an empty result
 * is the expected answer for half this family rather than a failure. The fallback -- the manual-variance
 * audit trail on inventoryItem/{id}/variances -- needs an inventoryItemId that only the decision would
 * have supplied, so a manual variance stops here and says so.
 */
async function resolvePhysicalSource(lookup: InventoryEventSourceLookup): Promise<InventoryEventSource> {
  const decision = asEventSourceRows(await readEventSource(
    "inventory-cycle-count/varianceDecisions",
    { physicalInventoryId: lookup.eventReferenceId, pageSize: 1 }
  ))[0];

  if(!decision) {
    return {
      label: "",
      unresolved: translate("No cycle count decision recorded, so this is a manual variance. Naming its operator needs the inventory item, which only a count decision carries."),
    };
  }

  const countName = String(decision.workEffortName ?? "").trim();
  const actor = decision.decidedByUserLoginId ? await eventSourceActorName(String(decision.decidedByUserLoginId)) : "";
  const counted = decision.countedQuantity;
  const system = decision.systemQuantity;
  const note = counted !== undefined && counted !== null && system !== undefined && system !== null
    ? translate("Counted {counted} against a system quantity of {system}", { counted, system })
    : String(decision.reasonEnumName ?? decision.outcomeEnumName ?? "").trim() || undefined;

  return {
    label: translate("Cycle count {name}", { name: countName || decision.workEffortId || "" }).trim(),
    actor: actor || undefined,
    note,
  };
}

/** SIE_EXTERNAL_RESET -- a direct read by primary key, the only family whose reference is a REST id. */
async function resolveExternalResetSource(lookup: InventoryEventSourceLookup): Promise<InventoryEventSource> {
  const reset = await readEventSource(`poorti/externalInventoryResets/${encodeURIComponent(lookup.eventReferenceId)}`);
  if(!reset?.resetItemId) {
    return { label: "", unresolved: translate("The OMS has no external reset with this id.") };
  }
  const source = String(reset.sourceSystemMessageRemoteId ?? "").trim();
  const external = String(reset.externalFacilityId ?? "").trim();

  return {
    label: translate("External reset {id}", { id: reset.resetItemId }),
    note: [source && translate("from {source}", { source }), external && translate("external facility {facility}", { facility: external })]
      .filter(Boolean).join(", ") || undefined,
  };
}

/**
 * SIE_RECEIPT / SIE_TRANSFER_RECEIPT / SIE_RETURN_RESTOCK / SIE_POS_ISSUANCE -- the families that need a scan.
 * The document behind a movement is resolved in one GraphQL call for a whole page.
 *
 * These four are the families the REST catalog could not reach from what the ledger carries.
 * `InventoryItemDetailAndOrder` holds the order behind each of them, but both of its mounts are scoped
 * by a path -- product + facility, or inventory item -- and the ledger carries neither, because the
 * event is aggregate over a facility GROUP. Walking the group's member facilities one call at a time
 * was the old workaround and cost a request per facility per row: fine on a two-store channel, fifteen
 * per row on `RetailAggregate`.
 *
 * The OMS GraphQL layer now exposes the movement rows with no path scope at all, filtered on the
 * movement id itself (hotwax/moqui-gql#101). That turns the walk inside out: instead of N facilities x
 * M rows requests, a page of rows is ONE request, because `receiptId:` takes a comma list. The ledger's
 * reference and the column filtered on are the same value by construction -- the connector creates the
 * event by querying InventoryItemDetail on that very column (resolveShopifyInventoryEventContext.groovy,
 * `detailRowsFor`) -- so a hit is exact, never a heuristic match.
 *
 * The configuration families still name no document at all. Their references decode locally to ids the
 * app already holds, and the audit-keyed ones cannot be looked up: entityAuditLogs filters on the
 * changed entity and its PK values, neither of which the ledger keeps.
 */
type MovementFamily = "receipt" | "issuance";

const MOVEMENT_FAMILIES: Partial<Record<InventoryEventSourceRoot, MovementFamily>> = {
  shipmentReceipts: "receipt",
  itemIssuances: "issuance",
};

/**
 * Which root answers each family, and on which key.
 *
 * ShipmentReceipt and ItemIssuance are the AUTHORITATIVE sources: both are 1:1 on their primary key,
 * so one id names exactly one document. The `receiptId` column on the movement ledger looks like it
 * would do the same job and does not -- it is a denormalised stamp, and on a real OMS 70 of 1,278
 * receipt ids had ledger rows disagreeing about the order, one id carrying both a return-item receipt
 * and an unrelated shipment receipt. Reading the document from the ledger would pick between them at
 * random; reading it from the receipt cannot.
 */
const MOVEMENT_ROOTS: Record<MovementFamily, { root: string; searchKey: string }> = {
  receipt: { root: "shipmentReceipts", searchKey: "receiptId" },
  issuance: { root: "itemIssuances", searchKey: "itemIssuanceId" },
};

/**
 * How many ids go into one query.
 *
 * These roots are 1:1 on their PK, so `first` is simply the number of ids asked about -- no headroom,
 * and nothing to truncate. The chunk is sized against the COST GOVERNOR rather than the page: measured
 * on a live instance the charge is 4 per row, against a 1000 bucket that refills at 50/s, so 25 rows
 * costs 100 and a scroll cannot outrun the bucket. Naming the order through a nested `order` edge
 * instead would cost 9 per row -- `first: 100` came back at 900, a single call for nine tenths of the
 * budget -- which is why the order is fetched separately and cached below.
 */
const MOVEMENT_LOOKUP_CHUNK = 25;

const MOVEMENT_DOCUMENT_QUERIES: Record<MovementFamily, string> = {
  receipt: `query MovementDocuments($q: String!, $first: Int!) {
  shipmentReceipts(query: $q, first: $first) {
    edges { node { receiptId orderId returnId } }
    pageInfo { hasNextPage }
  }
}`,
  issuance: `query MovementDocuments($q: String!, $first: Int!) {
  itemIssuances(query: $q, first: $first) {
    edges { node { itemIssuanceId orderId } }
    pageInfo { hasNextPage }
  }
}`,
};

const MOVEMENT_ORDER_QUERY = `query MovementOrders($q: String!, $first: Int!) {
  orders(query: $q, first: $first) {
    edges { node { orderId orderName orderTypeId statusId } }
  }
}`;

/**
 * Orders already named, for the session.
 *
 * Movements share documents heavily -- on a real transfer, 91 receipts resolved to ONE order -- so
 * after the first chunk this is usually a full hit and the second call disappears entirely.
 */
const movementOrders = new Map<string, any>();

/** Name the orders these movement rows point at, reusing anything already known. */
async function loadMovementOrders(orderIds: string[]): Promise<void> {
  const wanted = [...new Set(orderIds.filter((id) => id && !movementOrders.has(id)))];
  if(!wanted.length) {return;}

  const response: any = await api({
    url: "graphql",
    method: "post",
    data: {
      query: MOVEMENT_ORDER_QUERY,
      variables: { q: `orderId:${wanted.join(",")}`, first: wanted.length },
      operationName: "MovementOrders",
    },
  });
  const errors: any[] = Array.isArray(response?.data?.errors) ? response.data.errors : [];
  if(errors.length) {throw response;}

  const edges: any[] = response?.data?.data?.orders?.edges ?? [];
  for(const edge of edges) {
    const orderId = String(edge?.node?.orderId ?? "").trim();
    if(orderId) {movementOrders.set(orderId, edge.node);}
  }
  // Remember the misses too, so a deleted or out-of-scope order is not re-asked on every chunk.
  for(const id of wanted) {if(!movementOrders.has(id)) {movementOrders.set(id, null);}}
}

/**
 * Whether this deployment can answer a movement lookup at all.
 *
 * `null` until the first query comes back. Three things make the answer a permanent NO for the
 * session, and all three are about the deployment rather than the data, so re-asking is pure waste:
 *
 *  - the OMS predates moqui-gql#101 and rejects the query at VALIDATION time, naming the undefined
 *    field -- the remote schema is fixed at startup, so it will not appear mid-session;
 *  - `/graphql` is not mounted at all (404), because the component is not deployed there;
 *  - the signed-in user is not authorized for it (401/403). The component seeds `/graphql` for the
 *    ADMIN group only (GqlSetupData.xml), so an app user gets
 *    "User <id> is not authorized for Create on REST Path /graphql" until a deployment grants it.
 *
 * Latched to false, every movement row falls back to the bare reference -- exactly what this page
 * showed before the root existed -- at a cost of ONE request for the session instead of one per row
 * per retry. Getting this wrong is not a cosmetic bug: the caller re-fires on every cache tick and on
 * every scroll, so an un-latched permanent failure is a request storm.
 */
let movementRootAvailable: boolean | null = null;

/**
 * The first movement query of the session, shared.
 *
 * Passes overlap -- the watch re-fires as rows scroll in, well before the first answer lands -- and
 * each pass holds keys the others have not claimed, so without this every pass in flight would issue
 * its own query and only then learn the deployment cannot answer any of them. Gating only while the
 * answer is still unknown costs the happy path nothing: once the flag is set, queries run in parallel
 * again, which is the whole point of asking for fifty ids at a time.
 */
let movementRootProbe: Promise<unknown> | null = null;

/** A validation error naming our field means the schema lacks it, not that the data is missing. */
function isMovementRootUndefined(errors: any[]): boolean {
  return errors.some((error: any) => {
    const message = String(error?.message ?? "");
    if(!message.includes("Validation error") && !message.includes("FieldUndefined")) {return false;}

    return message.includes("shipmentReceipts") || message.includes("itemIssuances")
      || message.includes("ShipmentReceipt") || message.includes("ItemIssuance")
      || message.includes("orderTypeId");
  });
}

/** Not mounted, or not ours to call. Either way it will not start working later in this session. */
function movementRootDenialOf(error: any): string {
  const status = Number(error?.response?.status ?? error?.status ?? 0);
  if(status === 403) {
    return translate("This app is not authorized to read inventory movements from the OMS.");
  }
  if(status === 404) {
    return translate("This OMS does not expose the document behind a movement.");
  }

  return "";
}

/** The reason a row shows its bare reference instead of a document. Never blank. */
function movementUnresolved(reason: string): InventoryEventSource {
  return { label: "", unresolved: reason };
}

/**
 * One GraphQL call for one family's ids. Returns an answer for every id asked about, so a caller never
 * has to guess whether a missing key means "no document" or "never asked".
 */
async function readMovementDocuments(
  family: MovementFamily, references: string[]
): Promise<Map<string, InventoryEventSource>> {
  const requestGeneration = eventSourceGeneration;
  const answers = new Map<string, InventoryEventSource>();
  const { root, searchKey } = MOVEMENT_ROOTS[family];
  // Still unknown, and someone is already finding out: wait for them rather than asking in parallel.
  if(movementRootAvailable === null && movementRootProbe) {
    await movementRootProbe.catch(() => undefined);
    if(requestGeneration !== eventSourceGeneration) {return answers;}
  }
  if(movementRootAvailable === false) {
    for(const reference of references) {
      answers.set(reference, movementUnresolved(
        translate("This OMS does not expose the document behind a movement.")));
    }

    return answers;
  }
  let response: any;
  try {
    const request = api({
      url: "graphql",
      method: "post",
      data: {
        query: MOVEMENT_DOCUMENT_QUERIES[family],
        variables: { q: `${searchKey}:${references.join(",")}`, first: references.length },
        operationName: "MovementDocuments",
      },
    });
    if(movementRootAvailable === null) {movementRootProbe = request;}
    response = await request;
    if(requestGeneration !== eventSourceGeneration) {return answers;}
  } catch (error) {
    if(requestGeneration !== eventSourceGeneration) {return answers;}
    // A 401/403/404 is about the deployment, not this request: retrying it per row is the storm.
    const denial = movementRootDenialOf(error);
    if(!denial) {throw error;}
    movementRootAvailable = false;
    logger.info(`Inventory event sources - movement lookups are unavailable on this OMS: ${denial}`);
    for(const reference of references) {answers.set(reference, movementUnresolved(denial));}

    return answers;
  }

  // GraphQL answers 200 with an `errors` array, so the transport-level check cannot see a rejection.
  const errors: any[] = Array.isArray(response?.data?.errors) ? response.data.errors : [];
  if(errors.length) {
    if(isMovementRootUndefined(errors)) {
      movementRootAvailable = false;
      logger.info("Inventory event sources - this OMS has no unscoped movement lookup; rows will show their reference");
      for(const reference of references) {
        answers.set(reference, movementUnresolved(
          translate("This OMS does not expose the document behind a movement.")));
      }

      return answers;
    }
    // A real failure: let the caller's retry budget see it rather than storing a wrong answer.
    throw response;
  }

  movementRootAvailable = true;
  const connection = response?.data?.data?.[root];
  const rows: any[] = Array.isArray(connection?.edges) ? connection.edges.map((edge: any) => edge?.node) : [];
  // Second half of the two-step: name the orders these rows point at, minus the ones already known.
  await loadMovementOrders(rows.map((row: any) => String(row?.orderId ?? "").trim()));

  for(const row of rows) {
    const reference = String(row?.[searchKey] ?? "").trim();
    if(!reference || answers.has(reference)) {continue;}
    const order = movementOrders.get(String(row?.orderId ?? "").trim());
    const label = eventSourceOrderLabel(order);
    if(label) {
      answers.set(reference, { label,
        note: order?.statusId ? translate("Order status {status}", { status: order.statusId }) : undefined });
      continue;
    }
    // A return receipt belongs to a return, not an order, and naming it is a better answer than
    // "carries no order" -- which is the truth only for a receipt that belongs to neither.
    const returnId = String(row?.returnId ?? "").trim();
    answers.set(reference, returnId
      ? { label: translate("Return {id}", { id: returnId }) }
      : movementUnresolved(translate("This movement carries no order.")));
  }

  // Anything not in the page: either the OMS holds no such movement, or the page truncated. Both are
  // worth saying out loud on the row instead of leaving it blank.
  const truncated = Boolean(connection?.pageInfo?.hasNextPage);
  for(const reference of references) {
    if(answers.has(reference)) {continue;}
    answers.set(reference, movementUnresolved(truncated
      ? translate("Too many movements came back at once to name this one.")
      : translate("The OMS has no inventory movement with this reference.")));
  }
  if(truncated) {
    logger.warn(`Inventory event sources - a ${family} lookup filled its page; some rows could not be named`);
  }

  return answers;
}

/**
 * The one-call-per-row resolvers. The movement roots are absent on purpose: they answer in bulk below,
 * and `readMovementDocuments` returns an entry for every reference it is asked about, so a movement row
 * never falls through to a per-row resolver. The configuration families have no root and no resolver.
 */
function eventSourceResolverFor(eventTypeId: string) {
  switch(sourceRootFor(eventTypeId)) {
    case "inventoryItemDetails": return resolveReservationSource;
    case "varianceDecisions": return resolvePhysicalSource;
    case "externalInventoryResets": return resolveExternalResetSource;
    default: return null;
  }
}

/** Families answered in bulk rather than one call per row. Skipped once the OMS says it cannot. */
function movementFamilyFor(eventTypeId: string): MovementFamily | null {
  const root = sourceRootFor(eventTypeId);

  return (root && MOVEMENT_FAMILIES[root]) ?? null;
}

/**
 * Resolve what is not already known. Safe to call on every render: it filters against `eventSourcesRequested` first,
 * so a stable set of rows is one round of calls and a background cache sync is none.
 */
/** Has this key been answered in a way that does not need asking again? */
function isEventSourceSettled(key: string): boolean {
  const attempt = eventSourceAttempts.get(key);
  if(!attempt) {return false;}
  // Being resolved right now: claimed, not yet answered. Queuing it again would duplicate the work.
  if(attempt.pending) {return true;}
  // Out of attempts: the row carries the failure and the page stops asking.
  if(attempt.failures >= MAX_SOURCE_LOOKUP_FAILURES) {return true;}
  // A cache-dependent answer, or a failure with attempts left: worth asking again.
  if(attempt.retryable) {return false;}

  return eventSources.value.has(key);
}

/**
 * Resolve what is not already known. Safe to call on every render and on every cache tick.
 *
 * Three things this has to get right, each of which was wrong when the lookups lived inline:
 *
 * - Keys are claimed SYNCHRONOUSLY, before the first await. Claiming them one at a time inside the
 *   loop let a second call (a scroll, or the ten-second cache tick) re-queue every key the first pass
 *   had not reached yet, and a duplicate is a duplicate request.
 * - A thrown failure is retried, but only up to a cap. Un-marking it unconditionally turned an
 *   endpoint this OMS does not expose into a permanent request storm, once per tick, forever.
 * - Independent lookups run concurrently in bounded batches, and the ref is reassigned ONCE per batch.
 *   Reassigning per result re-rendered every row on the page for each artifact resolved.
 */
async function resolveEventSources(lookups: InventoryEventSourceLookup[]): Promise<void> {
  const pending = new Map<string, InventoryEventSourceLookup>();
  for(const lookup of lookups) {
    const key = inventoryEventSourceKey(lookup.eventTypeId, lookup.eventReferenceId);
    if(pending.has(key) || isEventSourceSettled(key)) {continue;}
    if(!eventSourceResolverFor(lookup.eventTypeId) && !movementFamilyFor(lookup.eventTypeId)) {continue;}
    pending.set(key, lookup);
  }
  if(!pending.size) {return;}

  const entries = [...pending.entries()];
  const requestGeneration = eventSourceGeneration;
  // Claimed up front: nothing below this line can be re-queued by a concurrent caller.
  for(const [key] of entries) {
    const attempt = eventSourceAttempts.get(key) ?? { pending: false, failures: 0, retryable: false };
    attempt.pending = true;
    attempt.retryable = false;
    eventSourceAttempts.set(key, attempt);
  }

  /*
   * The movement families go first and go in bulk. Everything below this loop is one call per key; a
   * whole page of receipts or POS sales is one call per FIFTY keys, which is the entire point of the
   * unscoped root. Their keys were claimed with the rest, so a concurrent pass cannot duplicate them.
   */
  const movementEntries = entries.filter(([, lookup]) => movementFamilyFor(lookup.eventTypeId));
  const singleEntries = entries.filter(([, lookup]) => !movementFamilyFor(lookup.eventTypeId));
  for(const family of ["receipt", "issuance"] as MovementFamily[]) {
    const familyEntries = movementEntries.filter(([, lookup]) => movementFamilyFor(lookup.eventTypeId) === family);
    for(let index = 0; index < familyEntries.length; index += MOVEMENT_LOOKUP_CHUNK) {
      const chunk = familyEntries.slice(index, index + MOVEMENT_LOOKUP_CHUNK);
      // One reference can carry two event types (a receipt that is also a restock), so the ids are
      // de-duplicated for the query while every claimed KEY still gets its own answer back.
      const references = [...new Set(chunk.map(([, lookup]) => lookup.eventReferenceId))];
      let answers = new Map<string, InventoryEventSource>();
      let failure: unknown = null;
      try {
        answers = await readMovementDocuments(family, references);
      } catch (error) {
        failure = error;
        logger.warn(`Inventory event sources - a ${family} document lookup failed`, error);
      }

      if(requestGeneration !== eventSourceGeneration) {return;}

      const next = new Map(eventSources.value);
      let changed = false;
      for(const [key, lookup] of chunk) {
        const attempt = eventSourceAttempts.get(key) as InventoryEventSourceAttempt;
        attempt.pending = false;
        if(failure) {
          attempt.failures += 1;
          // Attempts left: store nothing and let a later pass re-ask, same budget as a single lookup.
          if(attempt.failures < MAX_SOURCE_LOOKUP_FAILURES) {continue;}
          next.set(key, movementUnresolved(
            translate("This lookup failed repeatedly and is no longer being retried.")));
          changed = true;
          continue;
        }
        attempt.failures = 0;
        attempt.retryable = false;
        // `readMovementDocuments` answers every reference it was given, on every path including its
        // denials, so the `??` is a belt-and-braces guard rather than a second lookup strategy.
        next.set(key, answers.get(lookup.eventReferenceId)
          ?? movementUnresolved(translate("The OMS has no inventory movement with this reference.")));
        changed = true;
      }
      if(changed) {eventSources.value = next;}
    }
  }

  for(let index = 0; index < singleEntries.length; index += SOURCE_LOOKUP_CONCURRENCY) {
    const batch = singleEntries.slice(index, index + SOURCE_LOOKUP_CONCURRENCY);
    const resolved = await Promise.all(batch.map(async ([key, lookup]) => {
      const attempt = eventSourceAttempts.get(key) as InventoryEventSourceAttempt;
      const resolver = eventSourceResolverFor(lookup.eventTypeId);
      if(!resolver) {
        eventSourceAttempts.delete(key);

        return null;
      }

      try {
        const source = await resolver(lookup);
        attempt.pending = false;
        attempt.failures = 0;
        attempt.retryable = !!source.retryable;

        return [key, source] as const;
      } catch (error) {
        attempt.pending = false;
        attempt.failures += 1;
        logger.warn(`Inventory event source [${key}] - Could not resolve the source artifact`, error);
        if(attempt.failures < MAX_SOURCE_LOOKUP_FAILURES) {
          // Attempts left: store no answer, and leave the count behind so the cap can be reached.
          // Deleting the attempt here is what made the cap unreachable and the retries unbounded.
          return null;
        }

        // Out of attempts. Say so on the row rather than retrying this endpoint for the session.
        return [key, {
          label: "",
          unresolved: translate("This lookup failed repeatedly and is no longer being retried."),
        }] as const;
      }
    }));

    // A logout landed mid-batch: these answers describe the previous session's data.
    if(requestGeneration !== eventSourceGeneration) {return;}

    const next = new Map(eventSources.value);
    let changed = false;
    for(const entry of resolved) {
      if(!entry) {continue;}
      next.set(entry[0], entry[1]);
      changed = true;
    }
    // One reassignment per batch: every row's source line depends on this ref.
    if(changed) {eventSources.value = next;}
  }
}

export function useInventoryEventSources() {
  return { sources: eventSources, resolve: resolveEventSources, sourceKeyOf: inventoryEventSourceKey };
}

// =============================================================================================
// 2. Sync features — the generic core both product sync and order sync run on
// =============================================================================================

/**
 * What makes one Shopify sync feature different from another.
 *
 * Everything else about a sync — which shop, which remote, which job, which messages, which import
 * logs, how progress is derived, how the worker is activated — is identical between product sync and
 * order sync. Only these values differ, so they are declared once per feature and the machinery below
 * is shared.
 *
 * Deliberately NOT here: whether a run has a Shopify bulk operation. That is discoverable from the
 * message itself (`remoteMessageId` holds the operation gid), so it needs no configuration.
 */
export interface ShopifySyncFeature {
  id: "product" | "order";
  /** Message types the feature's screens read; also what the worker is told to sync. */
  messageTypeIds: string[];
  /** DataManagerLog `configId`s the feature's imports land under. */
  importConfigIds: string[];
  /** The template job clones are made from. */
  templateJobName: string;
  /**
   * How a job is matched to a shop.
   *
   * ALWAYS by job PARAMETER, never by job name. `queue_ShopifyOrderSync_10010` carries
   * `systemMessageRemoteId=HCDemoShopifyConfig`, which belongs to shop 10000 — matching on the name
   * picks the wrong job silently. `matchOn` says which id the parameter is compared against.
   */
  jobMatch: {
    parameterKeys: string[];
    matchOn: "remoteId" | "shopId";
    /** Extra parameter equality the job must satisfy, e.g. order sync's `runAsBatch=true`. */
    requiredParameters?: Array<{ keys: string[]; equals?: string; truthy?: boolean }>;
  };
  /** Additional jobs a screen watches (product sync's bulk-op send/poll pair). */
  auxJobNames?: string[];
  adminPermission: string;
  activePollMs: number;
  idlePollMs: number;
}

/** The message that REQUESTS a product pull; `BulkOperationsFinish` is the completion signal. */
export const PRODUCT_SYNC_REQUEST_MESSAGE_TYPE = "BulkQueryShopifyProductUpdates";

/**
 * How deep the product-sync run window goes — ONE number for the fetch and the read.
 *
 * ⚠️ These must not drift. The worker window and the composable's read limit are the same window seen
 * from two ends: if the read is shallower than the fetch, rows the cache holds are invisible to the
 * join. Measured live with a 200-row window and a 100-row read: 15 messages had matching imports and
 * every one of them sat in rows 101–200, so the summary still reported "no completed sync" from a
 * cache that held the answer.
 *
 * Depth matters because the newest runs frequently import nothing — the pick is "newest run that
 * actually imported", which can be a long way back.
 */
export const PRODUCT_SYNC_RUN_WINDOW = 200;

export const PRODUCT_SYNC_FEATURE: ShopifySyncFeature = {
  id: "product",
  messageTypeIds: ["BulkQueryShopifyProductUpdates", "BulkOperationsFinish"],
  importConfigIds: ["SYNC_SHOPIFY_PRODUCT"],
  templateJobName: "sync_ShopifyProductUpdates",
  jobMatch: { parameterKeys: ["shopId", "shopifyShopId"], matchOn: "shopId" },
  auxJobNames: [
    "send_ProducedBulkOperationSystemMessage_ShopifyBulkQuery",
    "poll_ShopifyBulkOperationResult",
  ],
  adminPermission: Actions.APP_SHOPIFY_SYNC_ADMIN,
  activePollMs: 10_000,
  idlePollMs: 60_000,
};


/** Is this job a clone of the feature's template (and not the template itself)? */
function isFeatureJobClone(job: ServiceJobLike, feature: ShopifySyncFeature): boolean {
  const jobName = valueText(job?.jobName);
  if(!jobName || jobName === feature.templateJobName) {return false;}

  const declaredTemplate = firstText(job, [
    "parentJobName", "templateJobName", "sourceJobName", "clonedFromJobName",
  ]);
  if(declaredTemplate) {return declaredTemplate === feature.templateJobName;}

  // Clones predating persisted provenance are named `<template>_<something>`.
  return jobName.startsWith(`${feature.templateJobName}_`);
}

/**
 * Does this job belong to the given shop, for this feature?
 *
 * Generic replacement for the per-feature matchers. Parameter-based by construction — see the
 * `jobMatch` note on why names are never trusted.
 */
export function isSuitableSyncJob(
  job: ServiceJobLike | null | undefined,
  feature: ShopifySyncFeature,
  expected: { remoteId?: string; shopId?: string },
): job is ServiceJobLike {
  if(!job || !isFeatureJobClone(job, feature)) {return false;}

  const wanted = feature.jobMatch.matchOn === "remoteId" ? expected.remoteId : expected.shopId;
  if(!wanted) {return false;}
  if(parameterText(job, feature.jobMatch.parameterKeys) !== String(wanted)) {return false;}

  for(const rule of feature.jobMatch.requiredParameters ?? []) {
    const actual = parameterText(job, rule.keys);
    if(rule.equals !== undefined && normalizeToken(actual) !== normalizeToken(rule.equals)) {return false;}
    if(rule.truthy && !isTruthy(actual)) {return false;}
  }

  return true;
}

/** `null`, not `undefined`, when nothing matches — "this shop has no job" is a state screens render. */
export function findSuitableSyncJob(
  jobs: readonly ServiceJobLike[],
  feature: ShopifySyncFeature,
  expected: { remoteId?: string; shopId?: string },
): ServiceJobLike | null {
  return jobs.find((job) => isSuitableSyncJob(job, feature, expected)) ?? null;
}

// =============================================================================================
// 3. Sync core — the reads both sync features share
// =============================================================================================

/**
 * PRODUCT SYNC AND ORDER SYNC ARE THE SAME SCREEN WITH DIFFERENT IDS.
 *
 * Both resolve a shop to its remote, find that shop's clone of a template job, list the SystemMessages
 * of their type, group the DataManagerLogs their import wrote, and roll the three up into a status.
 * Everything that actually differs — message types, import config ids, template job name, how a job is
 * matched to a shop, poll cadence — is data, and lives on `ShopifySyncFeature`.
 *
 * So the reads below take a descriptor and are shared verbatim between the two features. A
 * feature-level composable (`useShopifyOrderSync`, `useShopifyProductSync`) is then an assembly of
 * these plus whatever is genuinely unique to it, which for order sync is three live endpoints and for
 * product sync is the bulk-operation join.
 *
 * Every function here is a projection over `liveQuery`: no fetch, no loading state, no refresh entry
 * point. Values re-derive themselves when the sync worker commits, which is what lets these screens
 * show progress without a main-thread poll.
 */

/** A shop id as a plain string, a ref, or a getter — screens hold it in all three shapes. */
export type ShopIdSource = MaybeRefOrGetter<string | undefined>;

export interface ShopifySyncContext {
  /** The selected shop, or null before one is chosen / before the cache hydrates. */
  shop: ComputedRef<any>;
  productStore: ComputedRef<any>;
  /** The shop's SystemMessageRemote — best access scope first. */
  remote: ComputedRef<any>;
  /** That remote's `systemMessageRemoteId`, or "". The scope key for messages and job matching. */
  remoteId: ComputedRef<string>;
  /**
   * EVERY remote this shop owns, best access scope first.
   *
   * A shop can have more than one remote (different access scopes against the same Shopify store),
   * and a history view wants messages from all of them, not just the best one. `remoteId` is simply
   * the head of this list.
   */
  remoteIds: ComputedRef<string[]>;
  shopId: ComputedRef<string>;
  /** True once shops, remotes AND product stores have all emitted — see the note in the body. */
  hydrated: ComputedRef<boolean>;
}

/**
 * Resolve a shop id to the records every sync screen starts from.
 *
 * The shop↔remote link lives on the REMOTE (`remoteId` holds the shop's `shopifyShopId`, `internalId`
 * its `shopId`) and never on the shop row — reading `shop.systemMessageRemoteId` returns undefined,
 * which is precisely the bug that left the systemMessage worker domain fetching nothing. This uses the
 * same rule the worker uses (`shopRemoteCandidates`), so a screen and the worker cannot disagree about
 * which remote a shop owns.
 */
export function useShopifySyncContext(shopIdSource: ShopIdSource): ShopifySyncContext {
  const { records: shops, hydrated: shopsHydrated } = useLiveEntity<any>(companyDb.tables.shopifyShops);
  const { records: productStores, hydrated: storesHydrated } = useLiveEntity<any>(companyDb.tables.productStores);
  const { records: remotes, hydrated: remotesHydrated } = useLiveEntity<any>(companyDb.tables.systemMessageRemotes);

  /**
   * Hydrated means EVERY table this context joins has emitted, not just the shop table.
   *
   * The join is shops ⋈ remotes ⋈ productStores, and those three subscriptions settle independently.
   * A caller that waited on the shop table alone would run while `remoteIds` was still empty and
   * conclude the shop has no remote — which is exactly how the product sync history page failed with
   * "Could not resolve systemMessageRemoteIds" on a cold entry.
   */
  const hydrated = computed(() => shopsHydrated.value && storesHydrated.value && remotesHydrated.value);

  const shopId = computed(() => String(toValue(shopIdSource) ?? ""));

  const shop = computed<any>(() =>
    shopId.value ? shops.value.find((row: any) => String(row.shopId) === shopId.value) ?? null : null);

  const productStore = computed<any>(() => {
    const id = shop.value?.productStoreId;

    return id
      ? productStores.value.find((row: any) => String(row.productStoreId) === String(id)) ?? null
      : null;
  });

  const candidates = computed<any[]>(() =>
    shop.value ? sortRemotesByAccess(shopRemoteCandidates(remotes.value as any[], shop.value)) : []);

  const remote = computed<any>(() => candidates.value[0] ?? null);
  const remoteId = computed(() => String(remote.value?.systemMessageRemoteId ?? ""));

  const remoteIds = computed<string[]>(() => {
    const seen = new Set<string>();
    for(const row of candidates.value) {
      const id = String(row?.systemMessageRemoteId ?? "").trim();
      if(id) {seen.add(id);}
    }

    return [...seen];
  });

  return { shop, productStore, remote, remoteId, remoteIds, shopId, hydrated };
}

/**
 * The shop's job for one sync feature, plus the state a configuration screen renders.
 *
 * ⚠️ The job is matched on PARAMETERS, never on name. Live proof that names lie:
 * `queue_ShopifyOrderSync_10010` carries `systemMessageRemoteId=HCDemoShopifyConfig`, whose shop is
 * 10000 — the numeric suffix is not the shop id, so a `_${shopId}` convention would hand one shop
 * another shop's job. `findSuitableSyncJob` reads `serviceJobParameters` straight off the cached row
 * (the LIST endpoint returns them for 144 of 156 jobs, so matching costs no request) and compares the
 * keys the descriptor names.
 */
export function useShopifySyncJob(
  feature: ShopifySyncFeature,
  ctx: Pick<ShopifySyncContext, "remoteId" | "shopId">,
  options: {
    loading?: MaybeRefOrGetter<boolean | undefined>;
    error?: MaybeRefOrGetter<string | undefined>;
  } = {},
) {
  const { records: jobs, hydrated } = useLiveEntity<any>(companyDb.tables.serviceJobs);

  const templateJob = computed<any>(() =>
    jobs.value.find((row: any) => String(row.jobName) === feature.templateJobName) ?? null);

  const job = computed<any>(() =>
    findSuitableSyncJob(jobs.value as any[], feature, {
      remoteId: ctx.remoteId.value,
      shopId: ctx.shopId.value,
    }) ?? null);

  /** Helper jobs the feature depends on but does not own — pollers, message producers. */
  const auxJobs = computed<any[]>(() => {
    const wanted = new Set(feature.auxJobNames ?? []);

    return wanted.size ? jobs.value.filter((row: any) => wanted.has(String(row.jobName))) : [];
  });

  const jobName = computed(() => String(job.value?.jobName ?? ""));
  const isConfigured = computed(() => Boolean(job.value));
  const isPaused = computed(() => (job.value ? isServiceJobPaused(job.value as any) : false));
  const cronExpression = computed(() => String(job.value?.cronExpression ?? ""));

  const configurationState = computed(() => deriveSyncConfigurationState({
    job: job.value as any,
    loading: Boolean(toValue(options.loading)),
    // Passed raw: `deriveSyncConfigurationState` now treats a blank error as no error, so the local
    // `|| undefined` that used to be needed here (and was missing everywhere else) is gone.
    error: toValue(options.error),
  }));

  return {
    jobs, templateJob, job, auxJobs, jobName,
    isConfigured, isPaused, cronExpression, configurationState, hydrated,
  };
}

/**
 * This feature's SystemMessages for this shop's remote, newest first.
 *
 * Scoped by remote AND by the descriptor's message types, which is what keeps one feature's screen from
 * rendering the other's traffic — the cache holds every type for every remote in one table.
 */
export function useShopifySyncMessages(
  feature: ShopifySyncFeature,
  ctx: Pick<ShopifySyncContext, "remoteId"> & Partial<Pick<ShopifySyncContext, "remoteIds">>,
  options: { limit?: number; types?: readonly string[] } = {},
) {
  const { records: messages, hydrated } = useLiveEntity<any>(companyDb.tables.systemMessages, { dateField: "initDate" });

  const wantedTypes = computed(() =>
    new Set((options.types?.length ? options.types : feature.messageTypeIds).map(String)));

  /**
   * ALL of the shop's remotes, not just the best one.
   *
   * A shop can own several `SystemMessageRemote` rows (different access scopes against the same
   * store) and its traffic is spread across them — scoping to the head of the list silently hides
   * messages that belong to this shop. `remoteId` remains the fallback for callers that only have it.
   */
  const scopedRemoteIds = computed<Set<string>>(() => {
    const all = ctx.remoteIds?.value ?? [];
    const ids = all.length ? all : [ctx.remoteId.value];

    return new Set(ids.filter(Boolean).map(String));
  });

  const records = computed<any[]>(() => {
    const remoteIds = scopedRemoteIds.value;
    if(!remoteIds.size) {return [];}
    const types = wantedTypes.value;
    const rows = messages.value.filter((row: any) =>
      remoteIds.has(String(row.systemMessageRemoteId)) && types.has(String(row.systemMessageTypeId)));

    return options.limit ? rows.slice(0, options.limit) : rows;
  });

  /** Same rows, split by type — for a screen that renders more than one of the feature's types. */
  const byType = computed<Record<string, any[]>>(() => {
    const grouped: Record<string, any[]> = {};
    for(const row of records.value) {(grouped[String(row.systemMessageTypeId)] ||= []).push(row);}

    return grouped;
  });

  const newest = computed<any>(() => records.value[0] ?? null);

  return { records, byType, newest, hydrated };
}

/**
 * This shop's sync runs — SPINE from `syncRuns`, DETAIL from the message and import tables.
 *
 * The read contract, in order:
 *   1. `syncRuns` says which runs this shop has and which import each became. It is the only
 *      shop-scoped source of that pairing, so it decides membership.
 *   2. The full SystemMessage and DataManagerLog come from their own cached tables.
 *   3. Anything still missing once those tables have loaded is requested by id from its domain, and
 *      appears through the live read when stored — so a miss resolves once and never again
 *      (terminal records are immutable).
 *
 * Step 3 exists because the worker's enrichment is bounded per tick: a screen opened seconds after a
 * new run appears would otherwise render a hole. It is deduplicated and bounded here too, so a run
 * whose records genuinely do not exist is attempted once per session rather than on every re-render.
 */
export function useShopifySyncRuns(
  ctx: Pick<ShopifySyncContext, "shopId">,
  systemMessageTypeIds: readonly string[],
  options: { limit?: number; hydrateMax?: number } = {},
) {
  const { requestSystemMessage } = useSystemMessage();
  const { requestDataManagerLog } = useDataManager();

  // `records`, not `rows`: `shopId` is renamed from the document's `remoteInternalId` and so exists
  // only after projection. Filtering `records` by it compares against undefined and matches nothing.
  const { records: runRows, hydrated } = useLiveEntity<any>(companyDb.tables.syncRuns, { dateField: "initDate" });
  const { records: messages, hydrated: messagesHydrated } = useLiveEntity<any>(companyDb.tables.systemMessages, { dateField: "initDate" });
  const { records: logs, hydrated: logsHydrated } = useLiveEntity<any>(companyDb.tables.dataManagerLogs, { dateField: "createdDate" });

  const wantedTypes = computed(() => new Set(systemMessageTypeIds.map(String)));

  /** Membership: this shop's runs of these types, newest first. */
  const spine = computed<any[]>(() => {
    const shopId = ctx.shopId.value;
    if(!shopId) {return [];}
    const types = wantedTypes.value;
    const matched = runRows.value.filter((row: any) =>
      String(row.shopId) === shopId && types.has(String(row.systemMessageTypeId)));

    return options.limit ? matched.slice(0, options.limit) : matched;
  });

  const messagesById = computed(() => {
    const byId: Record<string, any> = {};
    for(const row of messages.value) {byId[String(row?.systemMessageId ?? "")] = row;}

    return byId;
  });

  const logsById = computed(() => {
    const byId: Record<string, any> = {};
    for(const row of logs.value) {byId[String(row?.logId ?? "")] = row;}

    return byId;
  });

  /**
   * Spine ⋈ detail. Run fields win where they overlap: they came from the document that established
   * this run belongs to this shop, and the enriched records are only ever additive.
   */
  const runs = computed<any[]>(() => spine.value.map(({ raw, cachedAt, ...run }: any) => ({
    ...(raw as object),
    ...run,
    systemMessage: messagesById.value[String(run.systemMessageId)] ?? null,
    mdmLog: run.logId ? logsById.value[String(run.logId)] ?? null : null,
  })));

  /** Attempted ids, so a genuinely absent record is not re-requested on every render. */
  const attempted = new Set<string>();

  watch([runs, messagesHydrated, logsHydrated], ([current, messagesReady, logsReady]) => {
    // Before a table's first read every row looks missing; deciding then would request them all.
    if(!messagesReady || !logsReady) {return;}
    const limit = options.hydrateMax ?? 5;
    let budget = limit;

    for(const run of current) {
      if(budget <= 0) {break;}

      const messageId = String(run.systemMessageId ?? "");
      if(messageId && !run.systemMessage && !attempted.has(`m:${messageId}`)) {
        attempted.add(`m:${messageId}`);
        budget -= 1;
        void requestSystemMessage(messageId);
      }

      const logId = String(run.logId ?? "");
      if(logId && !run.mdmLog && !attempted.has(`l:${logId}`)) {
        attempted.add(`l:${logId}`);
        budget -= 1;
        void requestDataManagerLog(logId);
      }
    }
  }, { immediate: true });

  return { records: runs, spine, hydrated };
}

/** An import failed if its own status says so, or if any record inside it did. */
function isFailedImport(log: any): boolean {
  const status = String(log?.statusId ?? "").toLowerCase();

  return status.includes("fail") || status.includes("crash") || status.includes("cancel") ||
    Number(log?.failedRecordCount ?? 0) > 0;
}

/**
 * The DataManagerLogs this feature's import wrote, grouped by the message that produced them.
 *
 * Grouped rather than filtered per message because a history list needs every group at once, and one
 * pass over the cached table is cheaper than N filters — the join key is `systemMessageId`.
 */
export function useShopifySyncImports(feature: ShopifySyncFeature) {
  const { records: logs, hydrated } = useLiveEntity<any>(companyDb.tables.dataManagerLogs, { dateField: "createdDate" });

  const records = computed<any[]>(() => logs.value.filter(row => feature.importConfigIds.includes(row.configId)));

  const bySystemMessageId = computed<Record<string, any[]>>(() => {
    const grouped: Record<string, any[]> = {};
    for(const log of records.value) {
      const id = String(log?.systemMessageId ?? "");
      if(!id) {continue;}
      (grouped[id] ||= []).push(log);
    }

    return grouped;
  });

  const failed = computed<any[]>(() => records.value.filter(isFailedImport));

  return { records, bySystemMessageId, failed, hydrated };
}

/** The `mappedTypeId` values the order pipeline needs mapped before it can place an order. */
export const SHOPIFY_SALES_CHANNEL_MAPPED_TYPE = "SHOPIFY_ORDER_SOURCE";
export const SHOPIFY_PAYMENT_METHOD_MAPPED_TYPE = "SHOPIFY_PAYMENT_TYPE";

/**
 * Mapping readiness for a shop — a composable function over cached mappings, with no state anywhere.
 *
 * The three families live in two different tables (type mappings for sales channel and payment method,
 * carrier shipments for shipping), which is why this exists rather than each screen filtering twice.
 */
export function useShopifySyncMappings(shopIdSource: ShopIdSource) {
  const { records: typeMappings } = useLiveEntity<any>(companyDb.tables.shopifyTypeMappings);
  const { records: carrierShipments, hydrated } = useLiveEntity<any>(companyDb.tables.shopifyCarrierShipments);

  const shopId = computed(() => String(toValue(shopIdSource) ?? ""));
  const forShop = (rows: any[]) => rows.filter((row: any) => String(row.shopId) === shopId.value);

  /**
   * A row with no `mappedValue` is a RETIRED key, not a mapping — left by the value-clearing write that
   * stood in for a delete before oms v3.1.0 (see `deleteTypeMapping`). Counting those rows would report
   * a family as ready after its only mapping was cleared.
   */
  const isMapped = (row: any) => Boolean(row?.mappedValue);
  const salesChannelMappings = computed(() =>
    forShop(typeMappings.value).filter((row: any) => row.mappedTypeId === SHOPIFY_SALES_CHANNEL_MAPPED_TYPE && isMapped(row)));
  const paymentMethodMappings = computed(() =>
    forShop(typeMappings.value).filter((row: any) => row.mappedTypeId === SHOPIFY_PAYMENT_METHOD_MAPPED_TYPE && isMapped(row)));
  const shippingMethodMappings = computed(() => forShop(carrierShipments.value));

  const readiness = computed(() => deriveOrderSyncMappingReadiness({
    salesChannelMappings: salesChannelMappings.value as any,
    paymentMethodMappings: paymentMethodMappings.value as any,
    shippingMethodMappings: shippingMethodMappings.value as any,
  }));

  return { salesChannelMappings, paymentMethodMappings, shippingMethodMappings, readiness, hydrated };
}

/** Window depths for one feature's domain set. Split out so both callers name the same options. */
export interface SyncFeatureDomainOptions {
  /** Window depth per (remote, type) for messages. Honoured via the domain's backfill pass. */
  messageTotal?: number;
  /**
   * Window depth for the import (DataManagerLog) feed.
   *
   * ⚠️ This window is per `configId` and SHARED ACROSS SHOPS, unlike messages. No endpoint keys logs
   * to a shop: `admin/dataManager/details` ignores shop filters outright (verified — a nonexistent
   * shop id returns the full unfiltered set) and `DATA_MANAGER_LOG_AND_PARAMETER`, which does scope by
   * shop, does not return `systemMessageId` and so cannot be joined to a message. Depth is therefore
   * the only control: it must be deep enough that a quiet shop's logs still land inside the window
   * when a busy shop dominates recent traffic.
   *
   * It is per `configId`, so two features composed into one session do NOT share a budget — product
   * sync's `SYNC_SHOPIFY_PRODUCT` and order sync's `SYNC_SHOPIFY_ORDER` each get their own window.
   */
  importTotal?: number;
}

export interface ShopifySyncSessionOptions extends SyncFeatureDomainOptions {
  /** True while work is in flight — selects the worker's fast cadence over its idle one. */
  active: () => boolean;
  /** Reload the pieces that genuinely cannot be cached. Omit if the feature has none. */
  refresh?: () => Promise<void>;
  /** Force the active worker domains during manual refresh. */
  refreshWorker?: boolean;
  onError?: (error: unknown) => void;
  /** Worker domains this feature needs beyond its messages and imports (job runs, and so on). */
  extraDomains?: (intervalMs: number) => ActiveDomain[];
  /**
   * Exact message remotes for a selected-shop view. When supplied but unresolved, the session
   * activates no domains rather than falling back to every Shopify remote in the cache.
   */
  systemMessageRemoteIds?: () => string[];
}

/**
 * The class-A domains ONE sync feature needs — its messages and the imports they produce.
 *
 * Exported because a page can render more than one feature (connection details shows both product
 * sync and order sync) and there is ONE worker with ONE active domain set. Two features each
 * calling `activateSyncDomains` would overwrite each other's scope, so composing their domain
 * lists into a single activation is what lets both run.
 *
 * ⚠️ The message domain is scoped to THIS feature's types. The app config lists every type any screen
 * might want, and syncing all of them costs one request per (type × remote) per tick — twelve for a
 * screen that renders one type. Declaring the types here is what keeps a tick at two requests.
 *
 * `intervalMs` is stamped per domain, and `effectiveInterval` prefers the active domain's value over
 * the registered default, so features composed into one session keep their own cadences.
 */
export function syncFeatureDomains(
  feature: ShopifySyncFeature,
  intervalMs: number,
  options: SyncFeatureDomainOptions = {},
): ActiveDomain[] {
  return [
    ...feature.messageTypeIds.map((systemMessageTypeId) => ({
      name: "systemMessage",
      intervalMs,
      args: { types: [{ systemMessageTypeId, total: options.messageTotal ?? 50 }] },
    })),
    // Every import config, because an import is matched to its message by `systemMessageId` and a
    // missing log makes a finished run look like it never imported.
    ...feature.importConfigIds.map((configId) => ({
      name: "dataManagerLog",
      intervalMs,
      args: { configId, ...(options.importTotal ? { total: options.importTotal } : {}) },
    })),
  ];
}

/** The active/idle cadence choice for one feature, in one place. */
export function syncFeatureInterval(feature: ShopifySyncFeature, active: boolean): number {
  return active ? feature.activePollMs : feature.idlePollMs;
}

/**
 * A sync screen's worker session — activation and cadence, NOT a main-thread poller.
 *
 * Nothing here fetches on this thread. It tells the worker which domains to run and how often, and
 * the screen's entity reads are `liveQuery` subscriptions that update themselves as the worker
 * commits. Cadence is the one live decision: the feature's `activePollMs` while work is moving,
 * `idlePollMs` when it is not.
 */
export function useShopifySyncSession(
  feature: ShopifySyncFeature,
  options: ShopifySyncSessionOptions,
) {
  const isPageActive = ref(false);
  /** True only during a manual/live refresh — never for observing cached progress. */
  const isRefreshing = ref(false);
  /**
   * A distinct owner per SESSION instance, not the shared feature id: both the polling session and
   * the history session activate under `ORDER_SYNC_FEATURE`, so two simultaneously live sessions
   * would otherwise share one owner string and defeat the teardown guard in `setupAppDbSync`.
   */
  const SYNC_OWNER = createSyncDomainOwner(feature.id);

  /**
   * The domain set, as a COMPUTED over everything that can change it.
   *
   * Deliberately not `watch(() => options.active())`, which was the previous trigger: that re-scopes
   * only when this feature's own predicate flips and is blind to anything `extraDomains` depends on.
   * Two live consequences — a screen whose `jobNames()` resolved after activation never picked up its
   * `serviceJobRun` domain, and a page composing a SECOND feature's domains (connection details, which
   * runs product sync and order sync on one worker) could never escalate that feature's cadence.
   *
   * Tracking the assembled list instead makes any reactive input a re-scope trigger, which is what a
   * caller assembling domains from live state already assumes.
   */
  const activeDomainSet = computed<ActiveDomain[]>(() => {
    const intervalMs = syncFeatureInterval(feature, options.active());
    const exactRemoteIds = options.systemMessageRemoteIds?.().map(String).filter(Boolean);
    if(options.systemMessageRemoteIds && !exactRemoteIds?.length) {return [];}

    return [
      ...syncFeatureDomains(feature, intervalMs, options).map((domain) =>
        domain.name === "systemMessage" && exactRemoteIds?.length
          ? { ...domain, args: { ...domain.args, systemMessageRemoteIds: exactRemoteIds } }
          : domain),
      ...(options.extraDomains?.(intervalMs) ?? []),
    ];
  });

  async function activate() {
    isPageActive.value = true;
    if(!activeDomainSet.value.length) {
      void deactivateSyncDomains(SYNC_OWNER);

      return;
    }
    try {
      await activateSyncDomains(activeDomainSet.value, SYNC_OWNER);
    } catch (error) {
      logger.error(`Failed to activate ${feature.id} sync domains`, error);
      options.onError?.(error);
    }
  }

  function deactivate() {
    isPageActive.value = false;
    void deactivateSyncDomains(SYNC_OWNER);
  }

  /** `activateSyncDomains` swaps the domain set on the running worker rather than respawning it. */
  watch(activeDomainSet, (domains) => {
    if(!isPageActive.value) {return;}
    if(!domains.length) {
      void deactivateSyncDomains(SYNC_OWNER);

      return;
    }
    void activateSyncDomains(domains, SYNC_OWNER).catch((error) => {
      logger.error(`Failed to re-scope ${feature.id} sync domains`, error);
    });
  });

  async function manualRefresh(): Promise<void> {
    if((!options.refresh && !options.refreshWorker) || isRefreshing.value) {return;}
    isRefreshing.value = true;
    try {
      if(options.refreshWorker) {
        await syncNow();
        if(workerError.value) {throw new Error(workerError.value);}
      }
      if(options.refresh) {await options.refresh();}
    } catch (error) {
      options.onError?.(error);
    } finally {
      isRefreshing.value = false;
    }
  }

  /**
   * Self-activating on the Ionic view lifecycle: a view constructs this and expects monitoring to run.
   *
   * The initial `manualRefresh` covers the live-only pieces. Cached entities need no initial fetch —
   * they are already in IndexedDB and render on the first frame.
   */
  onIonViewDidEnter(() => { void activate().then(() => manualRefresh()); });
  onIonViewDidLeave(() => deactivate());
  onBeforeUnmount(() => deactivate());

  /**
   * `syncedAt` is passed through because a cached projection cannot tell "this shop has nothing"
   * from "the worker has not fetched this shop yet" on its own. `useLiveEntity`'s `hydrated` answers
   * that only for the app-wide seed (`bootstrapState.running`), which is long finished by the time a
   * screen activates its own domains -- so a screen that needs the distinction reads
   * `serviceState.syncedAt` here instead.
   *
   * `workerError` goes with it, and a screen waiting on `syncedAt` must read both: a failed start
   * or a failed pass never records a sync-end timestamp, so a screen watching only for success waits
   * forever. A failure is a real answer -- "we looked and could not tell" -- not a longer wait.
   */
  return {
    isPageActive, isRefreshing, manualRefresh, activate, deactivate,
    syncedAt: serviceState.syncedAt, workerError,
  };
}

// =============================================================================================
// 4. Product sync — the feature composable and the run join
// =============================================================================================

/** One product-sync run as the summary cards read it: the message, plus its import's counts. */
export interface ProductSyncRunSummaryRow extends Record<string, any> {
  systemMessageId?: string;
  statusId?: string;
  initDate?: string | number;
  /** Present only once an import actually ran — the field callers test for "did this import". */
  logId?: string;
  totalRecordCount?: number;
  failedRecordCount?: number;
  successRecordCount?: number;
}

export interface ProductSyncRunState {
  systemMessages: ProductSyncRunSummaryRow[];
  latestSystemMessage: ProductSyncRunSummaryRow | null;
  latestConfirmedSystemMessage: ProductSyncRunSummaryRow | null;
  latestConsumedSystemMessage: ProductSyncRunSummaryRow | null;
  lastSyncedAt: string | number | "";
}

const CONSUMED_STATUSES = new Set(["smsgconsumed", "consumed", "smsgconfirmed", "confirmed"]);

/**
 * The product-sync run state, DERIVED from cache — a local reproduction of the
 * `SYSTEM_MESSAGE_DATA_MANAGER_LOG` DataDocument.
 *
 * That DataDocument is a server-side join of SystemMessage ⋈ DataManagerLog scoped by message type
 * and by the remote's internal id. Both sides are class-A cached domains and the shop→remote link is
 * cached too, so the whole document is a local computation. It was the single largest cluster of
 * requests across the Shopify screens: the connection details page alone asked for it three times per
 * entry, in three slightly different shapes.
 *
 * REACTIVE, so a screen binds to it once and new runs appear as the worker commits — there is nothing
 * to re-invoke and no loading state between states. The screen must activate the `systemMessage` and
 * `dataManagerLog` domains (see `useShopifyConnectionSyncSession`), otherwise this is legitimately empty.
 */
export function useShopifyProductSyncRunState(shopIdSource: ShopIdSource) {
  const ctx = useShopifySyncContext(shopIdSource);

  /**
   * Runs from the SPINE — `syncRuns` decides membership (it is the only shop-scoped source of the
   * message↔import pairing), and the message and import records come from their own tables, fetched by
   * id on a miss.
   *
   * Depth is `PRODUCT_SYNC_RUN_WINDOW`, the same constant the worker fetches with, so the read can
   * never be shallower than the cache.
   */
  const { records: runs, hydrated: runsHydrated } = useShopifySyncRuns(ctx, [PRODUCT_SYNC_REQUEST_MESSAGE_TYPE], { limit: PRODUCT_SYNC_RUN_WINDOW });

  /**
   * Flattened to the shape the summary reads.
   *
   * `logId` comes off the SPINE, not off the joined record: the run knows an import exists the moment
   * the document reports it, whereas the log row may still be a tick behind. Treating a pending
   * enrichment as "no import" is what would report a completed sync as never having run.
   */
  const systemMessages = computed<ProductSyncRunSummaryRow[]>(() => runs.value.map((run: any) => ({
    ...(run.systemMessage ?? {}),
    systemMessageId: run.systemMessageId,
    statusId: run.statusId ?? run.systemMessage?.statusId,
    initDate: run.initDate ?? run.systemMessage?.initDate,
    logId: run.logId,
    // The import's own status, off the SPINE first for the same reason as `logId`: the document
    // reports it the moment the import exists, while the enriched log row can be a tick behind.
    // `normalizeProductSyncStatus` (the wizard FSM) keys on this — omitting it made every completed
    // import look "in progress" to the progress card.
    logStatusId: run.logStatusId ?? run.mdmLog?.statusId,
    finishDateTime: run.mdmLog?.finishDateTime,
    totalRecordCount: run.totalRecordCount ?? run.mdmLog?.totalRecordCount,
    failedRecordCount: run.failedRecordCount ?? run.mdmLog?.failedRecordCount,
    successRecordCount: run.mdmLog?.successRecordCount,
  })));

  const latestSystemMessage = computed(() => systemMessages.value[0] ?? null);

  const latestConfirmedSystemMessage = computed(() =>
    systemMessages.value.find((row) =>
      row.statusId === "SmsgConfirmed" || row.statusId === "SmsgConsumed") ?? null);

  /**
   * "Consumed" means the message reached a terminal status AND produced an import. A confirmed
   * message with no `logId` synced nothing, so treating it as the last sync would report a sync that
   * never moved a record.
   */
  const latestConsumedSystemMessage = computed(() =>
    systemMessages.value.find((row) =>
      CONSUMED_STATUSES.has(String(row.statusId ?? "").toLowerCase()) && row.logId) ?? null);

  const runState = computed<ProductSyncRunState>(() => ({
    systemMessages: systemMessages.value,
    latestSystemMessage: latestSystemMessage.value,
    latestConfirmedSystemMessage: latestConfirmedSystemMessage.value,
    latestConsumedSystemMessage: latestConsumedSystemMessage.value,
    lastSyncedAt: latestConsumedSystemMessage.value?.initDate ?? "",
  }));

  /**
   * ⚠️ WINDOW LIMITATION, stated rather than papered over.
   *
   * This join sees the overlap of two independent windows: the newest N messages for the shop and the
   * newest N imports for the config. If a shop's most recent import predates its message window,
   * `latestConsumedSystemMessage` is null and the summary reads "no completed sync" even though one
   * happened further back.
   *
   * There is deliberately NO automatic server fallback. Two attempts at one were removed after live
   * measurement: `dataManagerLog` rows are fetched by `configId` GLOBALLY, with no shop on the row and
   * no way to attribute one to a shop without its message. An unmatched import therefore says nothing
   * about THIS shop, so any gap test built on it fires for every shop that shares the config — it
   * turned one request into five on the product sync page and four on connection details, and in
   * every case the server returned exactly the answer the cache already had (verified live on shops
   * 10000 and 10010).
   *
   * The fix is to key the LOG fetch to (shop, config) the way the message fetch is already keyed to
   * (remote, type), so 100 logs means 100 per shop. `DATA_MANAGER_LOG_AND_PARAMETER` supports it via
   * `parameterName: "shopId"`. Not a guess per render.
   */

  /** Requests produced but not yet processed — the "pending requests" count. */
  const pendingRequests = computed(() =>
    systemMessages.value.filter((row) => row.statusId === "SmsgProduced"));

  const hydrated = computed(() => ctx.hydrated.value && runsHydrated.value);

  return { ...ctx, runState, systemMessages, pendingRequests, hydrated };
}

/**
 * Normalise a cached date to the ISO 8601 form Shopify's search syntax accepts.
 *
 * Cached date fields are millis (the projection's `date` coercion), API payloads are ISO strings, and
 * a few carry `yyyy-MM-dd HH:mm:ss`. All three reach here, so all three are handled; anything
 * unparseable returns "" so the caller omits the filter rather than sending a malformed query.
 */
function toShopifyTimestamp(value: string | number | undefined | null): string {
  if(value === undefined || value === null || value === "") {return "";}

  const millis = typeof value === "number" ? value : Number(value);
  if(Number.isFinite(millis) && millis > 0) {return new Date(millis).toISOString();}

  const parsed = new Date(String(value).replace(" ", "T"));

  return Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString();
}

/** Escapes a value for interpolation into a Shopify GraphQL string literal. */
const escapeShopifyQueryValue = (value: string) => String(value).replace(/(["\\])/g, "\\$1");

/**
 * How many products changed in Shopify since the last completed sync.
 *
 * The ONE part of the old product-sync dashboard that is genuinely a request: only Shopify knows what
 * changed on its side. `lastSyncedAt` comes from the cached run state, so the caller supplies it
 * rather than this re-deriving it with another round trip.
 *
 * Returns 0 rather than throwing when there is no remote or no prior sync — a count is a display
 * value and a failure to obtain it must not take a page down.
 */
export async function fetchUnsyncedProductUpdateCount(
  systemMessageRemoteId: string,
  lastSyncedAt?: string | number,
): Promise<number> {
  if(!systemMessageRemoteId) {return 0;}

  /**
   * ⚠️ Shopify needs an ISO 8601 timestamp here, NOT epoch millis.
   *
   * The cache projection coerces every date field to millis, so passing a cached `initDate` straight
   * through produced `updated_at:>'1784618182975'` and Shopify answered 400
   * `INTERNAL_SERVER_ERROR` — which this function's own catch turned into a count of 0. A wrong
   * number that looks like a real one, with a swallowed error behind it.
   */
  const isoLastSyncedAt = toShopifyTimestamp(lastSyncedAt);
  const filter = isoLastSyncedAt
    ? `(query: "updated_at:>'${escapeShopifyQueryValue(isoLastSyncedAt)}'")`
    : "";
  const resp: any = await api({
    url: "shopify/graphql",
    method: "post",
    data: {
      systemMessageRemoteId,
      queryText: `query UnsyncedProductUpdatesCount { productsCount${filter} { count precision } }`,
    },
  });

  const payload = resp?.data?.response ?? resp?.data?.data ?? resp?.data ?? resp;
  const errors = resp?.data?.errors ?? payload?.errors;
  // Reported, not swallowed: a failed count is indistinguishable from a genuine zero otherwise, which
  // is how a 400 sat unnoticed behind "Unsynced events 0".
  if(errors) {throw new Error(`Shopify unsynced product count failed: ${JSON.stringify(errors)}`);}

  const count = payload?.data?.productsCount?.count ?? payload?.productsCount?.count;

  return Number(count ?? 0) || 0;
}

/**
 * Product sync's domains BEYOND its messages and imports.
 *
 * Used by the connection details session. `ShopifyProductSync.vue` still hand-rolls its own
 * equivalent list (see the tracker) rather than calling this, which runs this feature
 * alongside order sync on one worker — so the run cursor and job-run watch are defined once.
 */
export interface ConfigureProductSyncJobInput {
  shopId: string;
  productStoreId?: string;
  productIdentifierEnumId?: string;
}

/**
 * Give a shop its own product-sync job by cloning the template.
 *
 * Two GENERIC `admin/serviceJobs` calls — clone, then set the shop's parameters — so this needs none
 * of the bespoke Shopify surface. It moved off `store/shopifyProductSync.configureSyncJob` unchanged
 * except for the two things the store version lacked:
 *
 *  - it REFRESHES the cached `serviceJob` row. `serviceJob` is class B and snapshots once per login,
 *    so without this the new job is invisible to every cached read — the Upgrade Assistant would
 *    schedule a job and then still render "no job configured" until the next login.
 *  - it returns the resolved job rather than the raw `AxiosResponse`, so a caller can verify what
 *    landed instead of reading `undefined` off an axios envelope.
 *
 * The job is created PAUSED, which is deliberate: activation is a separate, reviewed step.
 */
export async function configureProductSyncJob(input: ConfigureProductSyncJobInput) {
  const { shopId, productStoreId, productIdentifierEnumId } = input;
  if(!shopId) {throw new Error("A shop is required to configure the product sync job.");}

  const jobName = `${PRODUCT_SYNC_FEATURE.templateJobName}_${shopId}`;

  await api({
    url: `admin/serviceJobs/${PRODUCT_SYNC_FEATURE.templateJobName}/clone`,
    method: "POST",
    data: { newJobName: jobName },
  });

  const serviceJobParameters: Array<{ parameterName: string; parameterValue: string }> = [
    { parameterName: "shopId", parameterValue: shopId },
  ];
  if(productStoreId) {
    serviceJobParameters.push({ parameterName: "productStoreIds", parameterValue: productStoreId });
  }
  if(productIdentifierEnumId) {
    serviceJobParameters.push({
      parameterName: "shopifyProductIdentifier",
      parameterValue: productIdentifierEnumId,
    });
  }

  const resp: any = await api({
    url: `admin/serviceJobs/${jobName}`,
    method: "PUT",
    data: { jobName, paused: "Y", serviceJobParameters },
  });

  await refreshAfterMutation("serviceJob", { jobName });

  const body = resp?.data?.jobDetail ?? resp?.data ?? {};

  return { shopId, jobName, paused: "Y", serviceJobParameters, ...body };
}

/**
 * Give a shop its own ORDER sync job by cloning the template — the generic-API alternate to the
 * broken bespoke route.
 *
 * `POST shopify/order-sync/{shopId}/job` 400s (`Cannot get property 'hotwax' on null object`,
 * verified live 2026-07-26) and is a backend contract we do not control. But the job it was meant to
 * create is an ordinary ServiceJob clone, and the exact same two generic calls that
 * `configureProductSyncJob` uses are proven live. Parameter set copied from the working clone
 * (`queue_ShopifyOrderSync_10010`, read from the cache):
 *
 *   systemMessageRemoteId=<the shop's remote>   systemMessageTypeId=ShopifyOrderSync   runAsBatch=true
 *
 * The job is matched to its shop by these PARAMETERS (`findSuitableSyncJob`), never by name, so the
 * `_${shopId}` suffix is only a human-readable convention. Created PAUSED: activation is a separate,
 * reviewed step on the configure screen, same as product sync.
 */
export async function configureOrderSyncJob(input: { shopId: string; systemMessageRemoteId: string }) {
  const { shopId, systemMessageRemoteId } = input;
  if(!shopId) {throw new Error("A shop is required to configure the Order Sync job.");}
  if(!systemMessageRemoteId) {
    throw new Error("The shop's SystemMessageRemote must exist before Order Sync can be configured.");
  }

  const jobName = `${ORDER_SYNC_FEATURE.templateJobName}_${shopId}`;

  await api({
    url: `admin/serviceJobs/${ORDER_SYNC_FEATURE.templateJobName}/clone`,
    method: "POST",
    data: { newJobName: jobName },
  });

  const serviceJobParameters = [
    { parameterName: "systemMessageRemoteId", parameterValue: systemMessageRemoteId },
    { parameterName: "systemMessageTypeId", parameterValue: SHOPIFY_ORDER_SYNC_MESSAGE_TYPE },
    // String "true", not "Y" — copied from the live working clone; `isTruthy` accepts both.
    { parameterName: "runAsBatch", parameterValue: "true" },
  ];

  const resp: any = await api({
    url: `admin/serviceJobs/${jobName}`,
    method: "PUT",
    data: { jobName, paused: "Y", serviceJobParameters },
  });

  await refreshAfterMutation("serviceJob", { jobName });

  const body = resp?.data?.jobDetail ?? resp?.data ?? {};

  return { shopId, jobName, paused: "Y", serviceJobParameters, ...body };
}

export function productSyncExtraDomains(intervalMs: number, jobNames: readonly string[] = []): ActiveDomain[] {
  const names = jobNames.filter(Boolean);

  return [
    /**
     * The shop-scoped cursor. It decides WHICH runs this shop has and enriches the message and log
     * records they name, so the message⋈log join no longer depends on two shared windows lining up.
     */
    {
      name: "syncRun",
      intervalMs,
      args: {
        systemMessageTypeIds: [PRODUCT_SYNC_REQUEST_MESSAGE_TYPE],
        total: PRODUCT_SYNC_RUN_WINDOW,
      },
    },
    ...(names.length ? [{ name: "serviceJobRun", intervalMs, args: { jobNames: names } }] : []),
  ];
}

/**
 * A Shopify product sync RUN — the join of the three records that describe one sync attempt.
 *
 *     systemMessage ──remoteMessageId──▶ shopifyBulkOperation   (what Shopify did)
 *           │
 *           └────systemMessageId────▶ dataManagerLog            (what the OMS imported)
 *
 * LOCAL-FIRST AND REACTIVE. Every read is a `liveQuery` over IndexedDB, so the run re-derives itself
 * whenever the sync worker commits — the UI updates seamlessly with no main-thread refresh, no
 * re-fetch to observe a status change, and therefore no loading state between states.
 *
 * That replaces a main-thread refresh architecture: the previous version awaited three fetches per
 * run and had to be re-invoked (on a timer, on visibility, after every action) to show progress,
 * flashing a loader each time. A history of N runs cost 3N requests. As a join it costs none, and
 * progress simply appears as the worker writes.
 *
 * The returned SHAPE is unchanged (`systemMessage` / `bulkOperation` / `mdmLog` / `status` /
 * `statusColor` / `completed`) and `fetchSyncRun(id)` remains the entry point, because three views
 * bind to that contract. What changed is that it is now a projection of cached state rather than the
 * result of a fetch cascade.
 *
 * Two pieces stay ON DEMAND (class C) because they only matter for a run being inspected: the
 * message's ERRORS and the Shopify BULK OPERATION. `fetchSyncRun` requests whichever the live rows
 * lack; each domain stores what it fetches, after which they are read reactively like everything else.
 */
export function useShopifyProductSyncRun() {
  const { requestSystemMessage, requestSystemMessageErrors, requestShopifyBulkOperation } = useSystemMessage();
  const { labelFor } = useStatuses();

  /** Which run is displayed. Set by `fetchSyncRun`; everything below derives from it. */
  const targetMessageId = ref("");
  const targetSummary = ref<any>();
  /** True only while the two on-demand primes are in flight — never for observing progress. */
  const loading = ref(false);

  // One live subscription per table. Whole-table reads because the lookup key is reactive, and
  // re-subscribing on every id change would churn subscriptions for no gain at these volumes.
  const { records: messages, hydrated: messagesHydrated } = useLiveEntity<any>(companyDb.tables.systemMessages, { dateField: "initDate" });
  const { records: bulkOperations, hydrated: bulkOperationsHydrated } = useLiveEntity<any>(companyDb.tables.shopifyBulkOperations);
  const { records: mdmLogs } = useLiveEntity<any>(companyDb.tables.dataManagerLogs, { dateField: "createdDate" });
  const { records: messageErrors, hydrated: messageErrorsHydrated } = useLiveEntity<any>(companyDb.tables.systemMessageErrors, { dateField: "errorDate" });

  /**
   * Status → colour, by string matching rather than a status-id map, because the three sources speak
   * different vocabularies: SystemMessage uses `Smsg*` ids, DataManagerLog uses `Dml*`, and a Shopify
   * bulk operation uses its own GraphQL enum (COMPLETED / FAILED / CANCELED).
   */
  const getStatusColor = (status: string) => {
    if(!status) {return "medium";}
    const s = status.toLowerCase();
    if(s.includes("success") || s.includes("completed") || s.includes("consumed") || s.includes("confirmed") || s.includes("finished") || s === "dmlsuccess") {return "success";}
    if(s.includes("error") || s.includes("failed") || s.includes("rejected") || s === "dmlerror") {return "danger";}
    if(s.includes("running") || s.includes("sent") || s.includes("produced") || s.includes("smsg")) {return "primary";}
    if(s === "skipped") {return "warning";}

    return "medium";
  };

  /** Label from the CACHED status catalog, falling back to the vocabularies above. */
  const getStatusLabel = (status: string) => {
    if(!status) {return translate("Pending");}

    const cached = labelFor(status);
    if(cached && cached !== status) {return cached;}

    const s = status.toLowerCase();
    if(s === "running") {return translate("Running");}
    if(s === "completed") {return translate("Complete");}
    if(s === "failed") {return translate("Error");}
    if(s === "canceled" || s === "cancelled") {return translate("Canceled");}
    if(s === "skipped") {return translate("Skipped");}

    return status;
  };

  const systemMessage = computed<any>(() =>
    targetMessageId.value
      ? messages.value.find((row: any) => String(row.systemMessageId) === targetMessageId.value)
      : undefined);

  const systemMessageErrors = computed<any[]>(() =>
    targetMessageId.value
      ? messageErrors.value.filter((row: any) => String(row.systemMessageId) === targetMessageId.value)
      : []);

  const errorText = computed<string>(() => {
    for(const error of systemMessageErrors.value) {
      const text = String(error?.errorText ?? "").trim();
      if(text) {return text;}
    }

    return "";
  });

  const bulkOperationId = computed<string>(() => getSystemMessageBulkOperationId(systemMessage.value) || "");

  const bulkOperation = computed<any>(() =>
    bulkOperationId.value
      ? bulkOperations.value.find((row: any) => row.id === bulkOperationId.value)
      : undefined);

  /**
   * The MDM log for this run. A bulk-operation run can span a parent message and its children, so
   * the referenced ids are tried too — the same rule the imperative version used.
   */
  const mdmLog = computed<any>(() => {
    if(!targetMessageId.value) {return undefined;}
    if (targetSummary.value?.logId) return mdmLogs.value.find(row => row.logId === targetSummary.value.logId);
    const referenced = getReferencedBulkOperationSystemMessageIds(systemMessage.value) ?? [];
    const candidates = new Set([targetMessageId.value, ...referenced].filter(Boolean).map(String));

    return mdmLogs.value.find((row: any) => candidates.has(String(row.systemMessageId)));
  });

  /**
   * "Completed but imported nothing" is reported as skipped.
   *
   * A bulk operation that finishes with `objectCount: 0` produces no MDM log at all, so without this
   * the run would sit on "pending" forever with nothing to wait for.
   */
  const skippedEmptyImport = computed<boolean>(() =>
    String(bulkOperation.value?.status ?? "").toUpperCase() === "COMPLETED" &&
    bulkOperation.value?.objectCount != null && Number(bulkOperation.value.objectCount) === 0);

  const effectiveStatus = computed<string>(() =>
    mdmLog.value?.statusId ||
    (skippedEmptyImport.value ? "skipped" : bulkOperation.value?.status) ||
    systemMessage.value?.statusId ||
    "");

  /** The run view model — the contract the views already bind to, now fully derived. */
  const currentSyncRun = computed(() => {
    if(!targetMessageId.value) {return {} as Record<string, any>;}

    const message = systemMessage.value ?? targetSummary.value ?? {};
    const operation = bulkOperation.value;
    const log = mdmLog.value;
    const mdmStatus = log?.statusId || (skippedEmptyImport.value ? "skipped" : undefined);

    return {
      systemMessageId: targetMessageId.value,
      systemMessage: {
        ...message,
        systemMessageErrors: systemMessageErrors.value,
        errorText: errorText.value,
        messageText: String(message?.messageText ?? "").trim(),
        statusLabel: getStatusLabel(message?.statusId),
        statusColor: getStatusColor(message?.statusId),
      },
      bulkOperation: {
        id: operation?.id || bulkOperationId.value,
        status: operation?.status || message?.statusId,
        // With no operation record the message's own status is the best available signal.
        isStatusUnavailable: !operation,
        statusLabel: getStatusLabel(operation?.status || message?.statusId),
        statusColor: getStatusColor(operation?.status || message?.statusId),
        objectCount: operation?.objectCount,
        rootObjectCount: operation?.rootObjectCount,
        createdAt: operation?.createdAt,
        completedAt: operation?.completedAt,
        query: operation?.query,
      },
      mdmLog: {
        id: log?.logId,
        statusId: mdmStatus,
        statusLabel: getStatusLabel(mdmStatus),
        statusColor: getStatusColor(mdmStatus),
        startDate: log?.startDateTime,
        endDate: log?.finishDateTime,
        finishDateTime: log?.finishDateTime,
        createdDate: log?.createdDate,
        createdStamp: log?.createdStamp,
        lastUpdatedStamp: log?.lastUpdatedStamp,
        totalRecordCount: log?.totalRecordCount,
        failedRecordCount: log?.failedRecordCount,
        successRecordCount: log?.successRecordCount,
        configId: log?.configId,
        logContentId: log?.logContentId,
        fileName: log?.fileName,
      },
      status: getStatusLabel(effectiveStatus.value),
      statusColor: getStatusColor(effectiveStatus.value),
      completed: isDataManagerLogTerminal(log) || skippedEmptyImport.value,
    } as Record<string, any>;
  });

  /**
   * Point this composable at a run and request what its live rows lack.
   *
   * Callers do NOT need to call this again to see progress — `currentSyncRun` keeps updating from the
   * cache on its own. It returns the derived run so existing `await fetchSyncRun(id)` sites keep
   * working, but the returned object is a snapshot of a computed value, not the live source.
   */
  const fetchSyncRun = async (systemMessageId: string, systemMessageData?: any) => {
    const id = String(systemMessageId || systemMessageData?.systemMessageId || "");
    if(!id) {return null;}

    targetMessageId.value = id;
    targetSummary.value = systemMessageData;
    loading.value = true;
    try {
      // Decide from loaded tables only: before its first read every row looks missing.
      const loaded = () => messagesHydrated.value && messageErrorsHydrated.value && bulkOperationsHydrated.value;
      if(!loaded()) {
        await new Promise<void>((resolve) => {
          const stop = watch(loaded, (ready) => { if(ready) { stop(); resolve(); } });
        });
      }
      if(targetMessageId.value !== id) {return currentSyncRun.value;}

      // An exact deep link can target a run outside the current shop spine window: request that one
      // message by id, the same way spine enrichment does.
      if (!systemMessage.value) await requestSystemMessage(id);
      if (systemMessageData?.logId && !mdmLog.value) await refreshAfterMutation("dataManagerLog", { logId: systemMessageData.logId });
      if (targetMessageId.value !== id) return currentSyncRun.value;

      // Stored after the first look, so this asks nothing on revisit.
      if(!systemMessageErrors.value.length) {await requestSystemMessageErrors(id).catch(() => undefined);}

      // Only when it is not stored yet: once a run has an operation, opening it does not ask Shopify.
      if (targetMessageId.value !== id) return currentSyncRun.value;
      const message = systemMessage.value ?? systemMessageData;
      const operationId = getSystemMessageBulkOperationId(message);
      const remoteId = message?.systemMessageRemoteId;
      if(operationId && remoteId && !bulkOperation.value) {
        await requestShopifyBulkOperation(operationId, remoteId).catch(() => undefined);
      }

      return currentSyncRun.value;
    } finally {
      if (targetMessageId.value === id) loading.value = false;
    }
  };

  /**
   * Stop showing a run.
   *
   * `currentSyncRun` is derived, so it cannot be assigned to — clearing means pointing at nothing.
   */
  const clearSyncRun = () => { targetMessageId.value = ""; loading.value = false; };

  return { currentSyncRun, loading, fetchSyncRun, clearSyncRun, systemMessage, bulkOperation, mdmLog };
}

// =============================================================================================
// 5. Order sync — entities, derivations, view model, mutations
// =============================================================================================

export const SHOPIFY_ORDER_SYNC_TEMPLATE_JOB = "queue_ShopifyOrderSync";
export const SHOPIFY_ORDER_SYNC_MESSAGE_TYPE = "ShopifyOrderSync";
export const SHOPIFY_ORDER_SYNC_ADMIN_PERMISSION = Actions.APP_SHOPIFY_SYNC_ADMIN;
export const SHOPIFY_ORDER_SYNC_ACTIVE_POLL_MS = 10_000;
export const SHOPIFY_ORDER_SYNC_IDLE_POLL_MS = 60_000;
export const SHOPIFY_ORDER_SYNC_RESULT_LIMIT = 100;

/** Order sync's slice of the generic sync core (see `ShopifySyncFeature`). */
export const ORDER_SYNC_FEATURE: ShopifySyncFeature = {
  id: "order",
  messageTypeIds: [SHOPIFY_ORDER_SYNC_MESSAGE_TYPE],
  importConfigIds: ["SYNC_SHOPIFY_ORDER", "UPDATE_SHOPIFY_ORDER"],
  templateJobName: SHOPIFY_ORDER_SYNC_TEMPLATE_JOB,
  jobMatch: {
    parameterKeys: ["systemMessageRemoteId", "remoteId", "shopifyRemoteId"],
    matchOn: "remoteId",
    requiredParameters: [
      { keys: ["systemMessageTypeId", "messageTypeId", "typeId"], equals: SHOPIFY_ORDER_SYNC_MESSAGE_TYPE },
      { keys: ["runAsBatch", "batch", "isBatch"], truthy: true },
    ],
  },
  adminPermission: SHOPIFY_ORDER_SYNC_ADMIN_PERMISSION,
  activePollMs: SHOPIFY_ORDER_SYNC_ACTIVE_POLL_MS,
  idlePollMs: SHOPIFY_ORDER_SYNC_IDLE_POLL_MS,
};

type UnknownRecord = Record<string, unknown>;
type ValueSource = UnknownRecord | null | undefined;

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function valueText(value: unknown): string {
  return value == null ? "" : String(value).trim();
}

function firstValue(source: ValueSource, keys: readonly string[]): unknown {
  if(!source) {return undefined;}
  for(const key of keys) {
    const value = source[key];
    if(value !== undefined && value !== null && valueText(value)) {return value;}
  }

  return undefined;
}

function firstText(source: ValueSource, keys: readonly string[]): string {
  return valueText(firstValue(source, keys));
}

function normalizeToken(value: unknown): string {
  return valueText(value).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isTruthy(value: unknown): boolean {
  if(value === true) {return true;}

  return ["true", "y", "yes", "1"].includes(valueText(value).toLowerCase());
}

function numberValue(source: ValueSource, keys: readonly string[]): number {
  const value = Number(firstValue(source, keys));

  return Number.isFinite(value) && value > 0 ? value : 0;
}

function timestampValue(value: unknown): number {
  if(value instanceof Date) {return Number.isFinite(value.getTime()) ? value.getTime() : 0;}
  if(typeof value === "number" && Number.isFinite(value)) {
    return value > 0 && value < 100_000_000_000 ? value * 1000 : value;
  }

  const text = valueText(value);
  if(!text) {return 0;}
  if(/^\d+(\.\d+)?$/.test(text)) {return timestampValue(Number(text));}
  const parsed = Date.parse(text);

  return Number.isFinite(parsed) ? parsed : 0;
}

function timestampFrom(source: ValueSource, keys: readonly string[]): number {
  return timestampValue(firstValue(source, keys));
}

function originalTimestamp(source: ValueSource, keys: readonly string[]): string | number | undefined {
  const value = firstValue(source, keys);

  return typeof value === "string" || typeof value === "number" ? value : undefined;
}

function boundedLimit(limit: unknown): number {
  const parsed = Math.trunc(Number(limit));
  if(!Number.isFinite(parsed) || parsed < 1) {return SHOPIFY_ORDER_SYNC_RESULT_LIMIT;}

  return Math.min(parsed, SHOPIFY_ORDER_SYNC_RESULT_LIMIT);
}

export interface ServiceJobParameterLike {
  parameterName?: string;
  name?: string;
  parameterValue?: unknown;
  value?: unknown;
  [key: string]: unknown;
}

export interface ServiceJobLike {
  jobName?: string;
  parentJobName?: string;
  templateJobName?: string;
  sourceJobName?: string;
  clonedFromJobName?: string;
  paused?: unknown;
  isPaused?: unknown;
  isActive?: unknown;
  systemMessageRemoteId?: string;
  remoteId?: string;
  systemMessageTypeId?: string;
  messageTypeId?: string;
  parameters?: UnknownRecord | ServiceJobParameterLike[];
  serviceJobParameters?: ServiceJobParameterLike[];
  [key: string]: unknown;
}

export interface SystemMessageRemoteLike {
  systemMessageRemoteId?: string;
  remoteId?: string;
  shopifyRemoteId?: string;
  id?: string;
  internalId?: string;
  shopId?: string;
  [key: string]: unknown;
}

export function getServiceJobParameterMap(job: ServiceJobLike | null | undefined): Record<string, unknown> {
  const parameters: Record<string, unknown> = {};
  if(!job) {return parameters;}

  if(isRecord(job.parameters)) {Object.assign(parameters, job.parameters);}

  const parameterRows = [
    ...(Array.isArray(job.parameters) ? job.parameters : []),
    ...(Array.isArray(job.serviceJobParameters) ? job.serviceJobParameters : [])
  ];
  parameterRows.forEach((parameter) => {
    const name = firstText(parameter, ["parameterName", "name"]);
    if(name) {parameters[name] = firstValue(parameter, ["parameterValue", "value"]);}
  });

  return parameters;
}

function parameterText(job: ServiceJobLike, aliases: readonly string[]): string {
  const parameters = getServiceJobParameterMap(job);

  return firstText(parameters, aliases) || firstText(job, aliases);
}

export type SyncConfigurationStateKind =
  | "loading" |
  "error" |
  "missing" |
  "configured-paused" |
  "configured-active";

export interface SyncConfigurationState {
  kind: SyncConfigurationStateKind;
  configured: boolean;
  paused: boolean | null;
  error: unknown | null;
}

export function isServiceJobPaused(job: ServiceJobLike): boolean {
  if(job.isPaused !== undefined) {return isTruthy(job.isPaused);}
  if(job.paused !== undefined) {return isTruthy(job.paused);}
  if(job.isActive !== undefined) {return !isTruthy(job.isActive);}

  return false;
}

export function deriveSyncConfigurationState(input: {
  loading?: boolean;
  error?: unknown;
  job?: ServiceJobLike | null;
}): SyncConfigurationState {
  /**
   * An API failure is never collapsed into the actionable "missing" state — but the ABSENCE of a
   * failure has to be recognised, and the sync sessions spell that as `error: ""` (a string field
   * reset on every load), not `undefined`.
   *
   * The old guard was `!== undefined && !== null`, which an empty string passes. Every caller that
   * forwarded a session's `error` straight through therefore got `kind: "error"` permanently — so on
   * the Order Sync configure screen the create-job button, the schedule editor and the activation
   * review were dead code, and a fully configured active shop rendered as "Waiting for setup".
   * Found by QA driving the page live; one caller had been masking it locally with `|| undefined`.
   */
  const hasError = input.error !== undefined && input.error !== null &&
    !(typeof input.error === "string" && input.error.trim() === "");
  if(hasError) {
    return { kind: "error", configured: false, paused: null, error: input.error };
  }
  if(input.loading) {return { kind: "loading", configured: false, paused: null, error: null };}
  if(!input.job) {return { kind: "missing", configured: false, paused: null, error: null };}

  const paused = isServiceJobPaused(input.job);

  return {
    kind: paused ? "configured-paused" : "configured-active",
    configured: true,
    paused,
    error: null
  };
}

export type OrderSyncMappingFamilyId = "sales-channel" | "payment-method" | "shipping-method";

export interface OrderSyncMappingFamilyReadiness {
  id: OrderSyncMappingFamilyId;
  mappedTypeId: "SHOPIFY_ORDER_SOURCE" | "SHOPIFY_PAYMENT_TYPE" | null;
  label: string;
  ready: boolean;
  count: number;
  blocking: false;
  warning: string | null;
}

export interface OrderSyncMappingReadiness {
  families: readonly [
    OrderSyncMappingFamilyReadiness,
    OrderSyncMappingFamilyReadiness,
    OrderSyncMappingFamilyReadiness
  ];
  allReady: boolean;
  hasWarnings: boolean;
  blocking: false;
  warnings: string[];
}

export interface OrderSyncMappingInput {
  selectedShopId?: string;
  typeMappings?: readonly UnknownRecord[];
  salesChannelMappings?: readonly unknown[] | number | boolean;
  paymentMethodMappings?: readonly unknown[] | number | boolean;
  shippingMethodMappings?: readonly unknown[] | number | boolean;
  shipmentMethodMappings?: readonly unknown[] | number | boolean;
}

function selectedShopRecords(records: readonly UnknownRecord[], selectedShopId?: string): UnknownRecord[] {
  const shopId = valueText(selectedShopId);
  if(!shopId) {return [...records];}

  return records.filter((record) => firstText(record, ["shopId", "internalId", "shopifyShopId"]) === shopId);
}

function readinessCount(value: readonly unknown[] | number | boolean | undefined): number {
  if(Array.isArray(value)) {return value.length;}
  if(value === true) {return 1;}
  const count = Number(value);

  return Number.isFinite(count) && count > 0 ? count : 0;
}

export function deriveOrderSyncMappingReadiness(input: OrderSyncMappingInput): OrderSyncMappingReadiness {
  const typeMappings = selectedShopRecords(input.typeMappings || [], input.selectedShopId);
  // A value-less row is a retired key, not a mapping — see `deleteTypeMapping`.
  const mappedRowsOfType = (mappedTypeId: string) => typeMappings.filter((record) =>
    firstText(record, ["mappedTypeId", "mappingTypeId"]) === mappedTypeId && Boolean(firstText(record, ["mappedValue"])));
  const salesCount = input.salesChannelMappings === undefined
    ? mappedRowsOfType("SHOPIFY_ORDER_SOURCE").length
    : readinessCount(input.salesChannelMappings);
  const paymentCount = input.paymentMethodMappings === undefined
    ? mappedRowsOfType("SHOPIFY_PAYMENT_TYPE").length
    : readinessCount(input.paymentMethodMappings);
  const shippingInput = input.shippingMethodMappings ?? input.shipmentMethodMappings;
  const shippingRecords = Array.isArray(shippingInput)
    ? selectedShopRecords(shippingInput.filter(isRecord), input.selectedShopId)
    : shippingInput;
  const shippingCount = readinessCount(shippingRecords);

  const makeFamily = (
    id: OrderSyncMappingFamilyId,
    label: string,
    count: number,
    mappedTypeId: OrderSyncMappingFamilyReadiness["mappedTypeId"]
  ): OrderSyncMappingFamilyReadiness => ({
    id,
    label,
    mappedTypeId,
    ready: count > 0,
    count,
    blocking: false,
    warning: count > 0 ? null : `${label} mapping is missing.`
  });

  const families = [
    makeFamily("sales-channel", "Sales Channel", salesCount, "SHOPIFY_ORDER_SOURCE"),
    makeFamily("payment-method", "Payment Method", paymentCount, "SHOPIFY_PAYMENT_TYPE"),
    makeFamily("shipping-method", "Shipping Method", shippingCount, null)
  ] as const;
  const warnings = families.flatMap((family) => family.warning ? [family.warning] : []);

  return {
    families,
    allReady: warnings.length === 0,
    hasWarnings: warnings.length > 0,
    blocking: false,
    warnings
  };
}

export interface SystemMessageLike extends UnknownRecord {
  systemMessageId?: string;
  statusId?: string;
}

export interface DataManagerLogLike extends UnknownRecord {
  logId?: string;
  configId?: string;
  statusId?: string;
  totalRecordCount?: number | string;
  failedRecordCount?: number | string;
  successRecordCount?: number | string;
}

export type SyncProgressState = "pending" | "active" | "completed" | "partial" | "failed";

export interface SyncProgressRow {
  id: "batch-request" | "hotwax-import";
  label: string;
  state: SyncProgressState;
  stateLabel: string;
  totalRecords: number;
  successfulRecords: number;
  failedRecords: number;
  logCount: number;
  configIds: string[];
}

const SYSTEM_MESSAGE_COMPLETE = new Set(["smsgsent", "sent", "smsgconsumed", "consumed", "smsgconfirmed", "confirmed"]);
const FAILURE_TOKENS = ["fail", "error", "reject", "cancel", "crash"];
const COMPLETE_TOKENS = ["complete", "success", "finish", "processed", "consumed", "confirmed"];
// "active" means a transfer is in progress (Sending/Consuming). Staged states
// (Triggered/Produced/Received) intentionally fall through to "pending".
const ACTIVE_TOKENS = ["active", "running", "inprogress", "started", "processing", "sending", "consuming"];

function tokenIncludes(token: string, fragments: readonly string[]): boolean {
  return fragments.some((fragment) => token.includes(fragment));
}

function systemMessageProgressState(message: SystemMessageLike | null | undefined): SyncProgressState {
  if(!message) {return "pending";}
  const status = normalizeToken(firstValue(message, ["statusId", "status", "messageStatusId"]));
  if(tokenIncludes(status, FAILURE_TOKENS)) {return "failed";}
  if(SYSTEM_MESSAGE_COMPLETE.has(status) || tokenIncludes(status, ["consumed", "confirmed"])) {return "completed";}
  if(tokenIncludes(status, ACTIVE_TOKENS)) {return "active";}

  return "pending";
}

interface NormalizedLogOutcome {
  key: string;
  configId: string;
  state: SyncProgressState;
  total: number;
  successful: number;
  failed: number;
}

export function normalizeLogOutcome(log: DataManagerLogLike): NormalizedLogOutcome {
  const configId = firstText(log, ["configId", "dataManagerConfigId", "configName"]);
  const logId = firstText(log, ["logId", "dataManagerLogId", "id"]);
  const total = numberValue(log, ["totalRecordCount", "recordCount", "totalRecords"]);
  const failed = numberValue(log, ["failedRecordCount", "errorRecordCount", "failedRecords"]);
  const reported = firstValue(log, ["successRecordCount", "successfulRecordCount", "processedRecordCount"]);
  const status = normalizeToken(firstValue(log, ["statusId", "status", "runStatusId"]));
  const hasFinish = Boolean(firstValue(log, ["finishDateTime", "finishedDateTime", "completedDate", "processedDate"]));
  const finished = tokenIncludes(status, COMPLETE_TOKENS) || (!status && hasFinish);
  const successful = reported != null ? Number(reported) : (finished ? Math.max(total - failed, 0) : 0);
  let state: SyncProgressState;

  if(tokenIncludes(status, ACTIVE_TOKENS)) {state = "active";} else if(tokenIncludes(status, FAILURE_TOKENS)) {state = successful > 0 ? "partial" : "failed";} else if(failed > 0) {state = successful > 0 ? "partial" : "failed";} else if(tokenIncludes(status, COMPLETE_TOKENS) || hasFinish) {state = "completed";} else if(tokenIncludes(status, ACTIVE_TOKENS) || total > 0) {state = "active";} else {state = "pending";}

  return {
    key: logId || [
      configId || "unknown",
      firstText(log, ["systemMessageId", "createdByJobRunId", "jobRunId"]),
      firstText(log, ["contentId", "logContentId", "errorLogContentId"]),
      status,
      total,
      failed,
      firstText(log, ["finishDateTime", "finishedDateTime", "completedDate", "processedDate"])
    ].join(":"),
    configId,
    state,
    total: Math.max(total, successful + failed),
    successful,
    failed
  };
}

function progressLabel(state: SyncProgressState, successful: number, failed: number): string {
  if(state === "completed") {return `Completed, ${successful} ${successful === 1 ? "order" : "orders"}`;}
  if(state === "partial") {return `Partially completed, ${successful} processed, ${failed} failed`;}
  if(state === "failed") {return failed ? `Failed, ${failed} ${failed === 1 ? "record" : "records"}` : "Failed";}
  if(state === "active") {return "In progress";}

  return "Waiting";
}

export function deriveSyncProgress(
  systemMessage: SystemMessageLike | null | undefined,
  logs: readonly DataManagerLogLike[]
): readonly [SyncProgressRow, SyncProgressRow] {
  const batchState = systemMessageProgressState(systemMessage);
  const seenLogs = new Set<string>();
  const normalizedLogs = logs
    .map(normalizeLogOutcome)
    .filter((log) => {
      if(seenLogs.has(log.key)) {return false;}
      seenLogs.add(log.key);

      return true;
    });

  const totals = normalizedLogs.reduce((result, log) => ({
    total: result.total + log.total,
    successful: result.successful + log.successful,
    failed: result.failed + log.failed
  }), { total: 0, successful: 0, failed: 0 });

  let importState: SyncProgressState;
  if(!normalizedLogs.length) {
    importState = batchState === "completed" ? "completed" : batchState === "failed" ? "failed" : "pending";
  } else {
    const states = normalizedLogs.map((log) => log.state);
    const hasFailed = states.some((state) => state === "failed" || state === "partial");
    const hasActive = states.some((state) => state === "active" || state === "pending");
    const hasCompleted = states.some((state) => state === "completed" || state === "partial");

    if(hasActive) {importState = "active";} else if(hasFailed && (hasCompleted || totals.successful > 0)) {importState = "partial";} else if(hasFailed) {importState = "failed";} else {importState = "completed";}
  }

  const batchRow: SyncProgressRow = {
    id: "batch-request",
    label: "Shopify order batch request",
    state: batchState,
    stateLabel: progressLabel(batchState, 0, 0),
    totalRecords: 0,
    successfulRecords: 0,
    failedRecords: 0,
    logCount: 0,
    configIds: []
  };
  const importRow: SyncProgressRow = {
    id: "hotwax-import",
    label: "HotWax order import",
    state: importState,
    stateLabel: progressLabel(importState, totals.successful, totals.failed),
    totalRecords: totals.total,
    successfulRecords: totals.successful,
    failedRecords: totals.failed,
    logCount: normalizedLogs.length,
    configIds: [...new Set(normalizedLogs.map((log) => log.configId).filter(Boolean))]
  };

  return [batchRow, importRow];
}

export function deriveSyncOverallState(
  batchRow: Pick<SyncProgressRow, "state">,
  importRow: Pick<SyncProgressRow, "state">
): SyncProgressState {
  if(batchRow.state === "active" || batchRow.state === "pending") {return batchRow.state;}
  if(importRow.state === "active" || importRow.state === "pending") {return "active";}
  if(batchRow.state === "failed") {
    return importRow.state === "completed" || importRow.state === "partial" ? "partial" : "failed";
  }

  return importRow.state;
}

export interface ShopifyOrderSyncRecentOrder {
  shopId: string;
  shopifyOrderId: string;
  orderId?: string;
  orderName?: string;
  historyUpdatedAt?: string | number;
  orderDate?: string;
  importedAt?: string;
}

const ERROR_TIMESTAMPS = [
  "errorDate",
  "failedDate",
  "processedDate",
  "finishDateTime",
  "finishedDateTime",
  "createdDate",
  "createdStamp",
  "lastUpdatedStamp"
] as const;

export interface OrderErrorSourceLike extends UnknownRecord {
  records?: readonly UnknownRecord[];
  errorRecords?: readonly UnknownRecord[];
  rows?: readonly UnknownRecord[];
}

export interface RecentOrderError {
  id: string;
  shopId: string;
  shopifyOrderId: string;
  orderName: string;
  errorText: string;
  occurredAt?: string | number;
  occurredAtMillis: number;
  configId: string;
  logId: string;
  systemMessageId: string;
  batchId: string;
  retryable: boolean;
}

function errorText(row: ValueSource): string {
  const value = firstValue(row, ["errorText", "errorMessage", "message", "errors", "error"]);
  if(Array.isArray(value)) {return value.map(valueText).filter(Boolean).join(", ");}
  if(isRecord(value)) {
    try {
      return JSON.stringify(value);
    } catch (_error) {
      return valueText(value);
    }
  }

  return valueText(value);
}

function childRecords(source: OrderErrorSourceLike): readonly UnknownRecord[] | null {
  if(Array.isArray(source.records)) {return source.records;}
  if(Array.isArray(source.errorRecords)) {return source.errorRecords;}
  if(Array.isArray(source.rows)) {return source.rows;}

  return null;
}

function explicitShopifyOrderId(record: ValueSource): string {
  return firstText(record, [
    "shopifyOrderId",
    "orderShopifyId",
    "Shopify order ID",
    "Shopify Order ID"
  ]);
}

function isResolvableShopifyOrderId(value: string): boolean {
  const match = /^(?:gid:\/\/shopify\/Order\/)?(\d{1,30})$/.exec(value);

  return Boolean(match && !/^0+$/.test(match[1]));
}

function stableErrorId(parts: readonly string[]): string {
  return parts.map((part) => encodeURIComponent(part || "-")).join("|");
}

export function normalizeRecentOrderErrors(
  sources: readonly OrderErrorSourceLike[],
  options: { limit?: number; shopId?: string } = {}
): RecentOrderError[] {
  const selectedShopId = valueText(options.shopId);
  const normalized: RecentOrderError[] = [];

  sources.forEach((source, sourceIndex) => {
    const records = childRecords(source) || [source];
    records.forEach((record, recordIndex) => {
      const shopId = firstText(record, ["shopId", "shopifyShopId", "internalId"]) || firstText(source, ["shopId", "shopifyShopId", "internalId"]);
      if(selectedShopId && shopId !== selectedShopId) {return;}

      const configId = firstText(record, ["configId", "dataManagerConfigId"]) || firstText(source, ["configId", "dataManagerConfigId"]);
      const logId = firstText(record, ["logId", "dataManagerLogId"]) || firstText(source, ["logId", "dataManagerLogId"]);
      const systemMessageId = firstText(record, ["systemMessageId", "messageId"]) || firstText(source, ["systemMessageId", "messageId"]);
      const batchId = firstText(record, ["batchId", "jobRunId", "createdByJobRunId"]) || firstText(source, ["batchId", "jobRunId", "createdByJobRunId"]);
      const shopifyOrderId = explicitShopifyOrderId(record);
      const message = errorText(record) || errorText(source);
      const occurredAtMillis = timestampFrom(record, ERROR_TIMESTAMPS) || timestampFrom(source, ERROR_TIMESTAMPS);
      const explicitId = firstText(record, ["errorId", "recordId", "id"]);
      const sourceRecordId = explicitId || [
        shopifyOrderId,
        message,
        occurredAtMillis || `${sourceIndex}.${recordIndex}`
      ].join(":");
      const id = stableErrorId([
        shopId,
        configId,
        logId,
        batchId,
        systemMessageId,
        sourceRecordId
      ]);

      normalized.push({
        id,
        shopId,
        shopifyOrderId,
        orderName: firstText(record, ["orderName", "shopifyOrderName", "name"]),
        errorText: message,
        occurredAt: originalTimestamp(record, ERROR_TIMESTAMPS) || originalTimestamp(source, ERROR_TIMESTAMPS),
        occurredAtMillis,
        configId,
        logId,
        systemMessageId,
        batchId,
        retryable: isResolvableShopifyOrderId(shopifyOrderId)
      });
    });
  });

  normalized.sort((a, b) => b.occurredAtMillis - a.occurredAtMillis || a.id.localeCompare(b.id));
  const seen = new Set<string>();

  return normalized.filter((row) => {
    if(seen.has(row.id)) {return false;}
    seen.add(row.id);

    return true;
  }).slice(0, boundedLimit(options.limit));
}

function matchesQuery(values: readonly unknown[], query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if(!needle) {return true;}

  return values.some((value) => valueText(value).toLocaleLowerCase().includes(needle));
}

export function searchLoadedOrderErrors(rows: readonly RecentOrderError[], query: string): RecentOrderError[] {
  return rows.filter((row) => matchesQuery([
    row.shopifyOrderId,
    row.orderName,
    row.errorText,
    row.systemMessageId,
    row.configId,
    row.logId,
    row.batchId
  ], query));
}

export type PermissionInput =
  | readonly string[] |
  ReadonlySet<string> |
  { permissions?: readonly string[] | ReadonlySet<string>; hasPermission?: (permissionId: string) => boolean } |
  null |
  undefined;

function hasPermission(input: PermissionInput, permissionId: string): boolean {
  if(!input) {return false;}
  if(Array.isArray(input)) {return input.some((permission) => permission === permissionId);}
  if(input instanceof Set) {return input.has(permissionId);}
  if(typeof input === "object" && "hasPermission" in input && typeof input.hasPermission === "function") {
    return input.hasPermission(permissionId);
  }
  if(typeof input === "object" && "permissions" in input) {return hasPermission(input.permissions, permissionId);}

  return false;
}

export interface SyncCapabilities {
  canMonitor: true;
  canConfigure: boolean;
  canActivate: boolean;
  canEditSchedule: boolean;
  canRunNow: boolean;
  canRetryIndividualOrder: boolean;
}

/**
 * The feature decides which permission grants admin, so a future feature can gate on its own id
 * without a second copy of this. Order sync stays the default because it is what every existing
 * caller means.
 */
export function getSyncCapabilities(
  permissions: PermissionInput,
  feature: ShopifySyncFeature = ORDER_SYNC_FEATURE,
): SyncCapabilities {
  const isAdmin = hasPermission(permissions, feature.adminPermission);

  return {
    canMonitor: true,
    canConfigure: isAdmin,
    canActivate: isAdmin,
    canEditSchedule: isAdmin,
    canRunNow: isAdmin,
    canRetryIndividualOrder: isAdmin
  };
}

/**
 * VIEW-MODEL layer for Order Sync — pure functions that turn raw entities into what a screen binds.
 *
 * Deliberately thin: every judgement about sync state is made by the derivations ABOVE in this same
 * file (`deriveSyncProgress`, `deriveSyncOverallState`), which are
 * unit-tested. These functions only compose those results and shape them for the template, so there
 * is exactly one place where "is this sync healthy" is decided.
 *
 * Nothing in this section touches a store, the network, or the cache — it takes entities and returns
 * view state, which is what lets the same derivations serve a cached read and a unit test unchanged.
 */

/** A batch request — one `ShopifyOrderSync` system message and the run that produced it. */
export interface OrderSyncBatchLike extends SystemMessageLike {
  systemMessageId?: string;
  createdByJobRunId?: string;
  initDate?: string | number;
  statusId?: string;
}

export interface OrderSyncSummary {
  /** The newest batch request, or undefined before the first one exists. */
  latestBatch?: OrderSyncBatchLike;
  /** The newest batch whose import finished — what "last completed" reports. */
  latestCompletedBatch?: OrderSyncBatchLike;
  /** [batch request, HotWax import] for the latest batch. */
  progressRows: readonly [SyncProgressRow, SyncProgressRow];
  /** State of the batch-request half. */
  batchStatus: SyncProgressState;
  /** Rolled-up state across both halves. */
  overallStatus: SyncProgressState;
  /** Batch requests not yet complete — the queue depth a user watches. */
  pendingBatchRequests: number;
  /** Orders successfully imported across the latest batch's logs. */
  processedOrderCount: number;
  lastCompletedAt?: string | number;
  nextRunTime?: Date | null;
}

const TERMINAL_STATES = new Set<SyncProgressState>(["completed", "partial", "failed"]);

/** Newest first by `initDate`; the entity carries no other ordering signal. */
function byInitDateDesc(a: OrderSyncBatchLike, b: OrderSyncBatchLike): number {
  return getTimestampValue(b?.initDate) - getTimestampValue(a?.initDate);
}

/**
 * The Order Sync monitoring summary.
 *
 * `importsBySystemMessageId` maps a batch to the DataManagerLogs it produced — the join the cached
 * reads perform locally. A batch with no logs yet is normal, not an error: the request exists before
 * the import starts, which is exactly the state the progress rows are designed to show.
 */
export function orderSyncSummary(
  batches: readonly OrderSyncBatchLike[] | null | undefined,
  importsBySystemMessageId: Record<string, readonly DataManagerLogLike[]> | null | undefined,
  job: ServiceJobLike | null | undefined,
  productStore: { defaultTimeZone?: string; timeZone?: string } | null | undefined,
): OrderSyncSummary {
  const ordered = [...(batches ?? [])].sort(byInitDateDesc);
  const imports = importsBySystemMessageId ?? {};
  const logsFor = (batch: OrderSyncBatchLike | undefined) =>
    (batch?.systemMessageId ? imports[String(batch.systemMessageId)] : undefined) ?? [];

  const latestBatch = ordered[0];
  const progressRows = deriveSyncProgress(latestBatch, logsFor(latestBatch));
  const [batchRow, importRow] = progressRows;
  const overallStatus = deriveSyncOverallState(batchRow, importRow);

  // A batch is "pending" until BOTH halves reach a terminal state — an imported-but-unconfirmed
  // batch is still work in flight from the operator's point of view.
  const pendingBatchRequests = ordered.filter((batch) => {
    const [batchHalf, importHalf] = deriveSyncProgress(batch, logsFor(batch));

    return !(TERMINAL_STATES.has(batchHalf.state) && TERMINAL_STATES.has(importHalf.state));
  }).length;

  const latestCompletedBatch = ordered.find((batch) => {
    const logs = logsFor(batch);
    if(!logs.length) {return false;}
    const [batchHalf, importHalf] = deriveSyncProgress(batch, logs);

    return TERMINAL_STATES.has(batchHalf.state) && TERMINAL_STATES.has(importHalf.state);
  });

  const completedLogs = logsFor(latestCompletedBatch);
  const lastCompletedAt = completedLogs
    .map((log: any) => log?.finishDateTime ?? log?.completedDate ?? log?.processedDate)
    .filter(Boolean)
    .sort((a: any, b: any) => getTimestampValue(b) - getTimestampValue(a))[0];

  /**
   * "Orders processed" describes the last COMPLETED batch, not the newest one.
   *
   * Reading it off `importRow` (the newest batch) makes the headline number collapse to 0 the moment
   * a new request is produced, then climb back when its import lands — so on a shop syncing every few
   * minutes the card shows 0 most of the time. The number must stay on the last batch that actually
   * finished, which is what the deleted store did.
   */
  const completedProgress = deriveSyncProgress(latestCompletedBatch, completedLogs);

  return {
    latestBatch,
    latestCompletedBatch,
    progressRows,
    batchStatus: batchRow.state,
    overallStatus,
    pendingBatchRequests,
    processedOrderCount: completedProgress[1].successfulRecords,
    lastCompletedAt,
    nextRunTime: job?.cronExpression
      ? getNextSyncRun(job.cronExpression, {
        timeZone: productStore?.defaultTimeZone || productStore?.timeZone,
      })
      : null,
  };
}


/** True while the latest batch is still moving — drives the live/idle polling cadence and spinners. */
export function isOrderSyncBatchActive(summary: OrderSyncSummary | null | undefined): boolean {
  /**
   * NO BATCH IS NOT AN ACTIVE BATCH.
   *
   * `"pending"` is ambiguous: `deriveSyncProgress(undefined, [])` yields it for a shop that has never
   * run, exactly as it does for a genuinely queued request. Reading the state alone therefore called
   * every never-synced shop "active" — and since this drives the worker's cadence, the connection
   * page pinned order sync at its 10s poll permanently for every such shop, which is every shop that
   * has not yet used order sync. It also made "Run now" report "a batch request is already in
   * progress" when none existed.
   */
  if(!summary?.latestBatch) {return false;}
  const state = summary.overallStatus;

  return state === "active" || state === "pending";
}

/**
 * Whether "Run now" is available.
 *
 * Blocked when there is no job, the job is paused, or a batch is already in flight — triggering a
 * second run while one is active produces overlapping imports of the same orders.
 */
export function canRunOrderSyncNow(
  job: ServiceJobLike | null | undefined,
  batches: readonly OrderSyncBatchLike[] | null | undefined,
): boolean {
  if(!job?.jobName) {return false;}
  if(isServiceJobPaused(job)) {return false;}

  return !(batches ?? []).some((batch) => {
    const status = String(batch?.statusId ?? "").toLowerCase();

    return status.includes("produced") || status.includes("sending") || status.includes("triggered");
  });
}

/** Why "Run now" is unavailable — shown as the button's tooltip, so it must name one clear cause. */
export function orderSyncRunNowDisabledReason(
  capabilities: SyncCapabilities | null | undefined,
  job: ServiceJobLike | null | undefined,
  summary: OrderSyncSummary | null | undefined,
): string {
  if(!capabilities?.canRunNow) {return "You do not have permission to run Order Sync.";}
  if(!job?.jobName) {return "Order Sync is not configured yet.";}
  if(isServiceJobPaused(job)) {return "Order Sync is paused.";}
  if(isOrderSyncBatchActive(summary)) {return "A batch request is already in progress.";}

  return "";
}

/** Client-side order search over the already-loaded rows. */
export function filterRecentOrders(orders: ShopifyOrderSyncRecentOrder[], query: string) {
  return orders.filter(row => matchesQuery([row.shopifyOrderId, row.orderName, row.orderId], query));
}

/**
 * The Order Sync summary card, as rendered on the Shopify connection details page.
 *
 * THE CONTRACT IS THE COMPONENT'S. `ShopifyOrderSyncCard.vue` imports this type rather than declaring
 * its own copy, so a field rename here is a compile error there instead of a silently blank row.
 */
export interface ShopifyOrderSyncCardSnapshot {
  shopId: string;
  configurationState: "missing" | "configured-paused" | "configured-active";
  subtitle?: string;
  processedCount: number;
  pendingCount: number;
  nextRunLabel?: string;
  lastCompletedLabel?: string;
  actionable: boolean;
  batchStatus: string;
  batchDetail: string;
  importStatus: string;
  importDetail: string;
  loading: boolean;
  error: string | null;
}

/**
 * Badge text per progress state.
 *
 * NOT `SyncProgressRow.stateLabel`, which the deleted store used: that reads
 * `"Completed, 5 orders"`, which is too long for a badge. The counts belong on the detail line, which is
 * where they already are.
 *
 * The wording is also load-bearing for COLOUR: the card resolves a badge colour by matching this text
 * (`failed|error` → danger, `partial|paused` → warning, `completed|success` → success,
 * `active|processing|running` → primary). "Partially completed" must therefore keep the word
 * "partial", and is tested against exactly that.
 */
export const ORDER_SYNC_PROGRESS_BADGE_LABELS: Record<SyncProgressState, string> = {
  pending: "Waiting",
  active: "Processing",
  completed: "Completed",
  partial: "Partially completed",
  failed: "Failed",
};

export interface OrderSyncCardInput {
  shopId: string;
  summary: OrderSyncSummary;
  job?: ServiceJobLike | null;
  /** False until every cached table the summary joins has emitted — drives the card's skeleton. */
  hydrated?: boolean;
  error?: string | null;
  /**
   * Whether the shop itself resolved from the cache.
   *
   * Separate from `shopId`, which is only the ROUTE parameter. A route id with no matching cached
   * shop row still yields a non-empty `shopId`, so gating `actionable` on that alone produced a card
   * rendered as a button whose click handler — which reads the resolved row — silently returned.
   */
  shopResolved?: boolean;
}

/**
 * Build the card snapshot from an already-computed summary. PURE — no Vue, no cache, no requests.
 *
 * Reproduces the shape the card was built against when `store/shopifyOrderSync` still fed it
 * (`cardFromSummary`), so the two detail strings the component special-cases —
 * `"No batch request yet"` / `"No import yet"` and the `"N imports"` form — are emitted verbatim.
 */
export function orderSyncCardSnapshot(input: OrderSyncCardInput): ShopifyOrderSyncCardSnapshot {
  const { summary, job } = input;
  const [batchRow, importRow] = summary.progressRows;
  const paused = job ? isServiceJobPaused(job) : false;

  return {
    shopId: input.shopId,
    configurationState: !job ? "missing" : paused ? "configured-paused" : "configured-active",
    processedCount: summary.processedOrderCount,
    pendingCount: summary.pendingBatchRequests,
    nextRunLabel: paused
      ? "Paused"
      : summary.nextRunTime
        ? String(summary.nextRunTime)
        : undefined,
    lastCompletedLabel: summary.lastCompletedAt === undefined
      ? undefined
      : String(summary.lastCompletedAt),
    // The order-sync routes exist for every state — `missing` opens the configure screen, the rest
    // open monitoring — so the card is actionable once there is a RESOLVED shop to open it for.
    // `shopResolved` defaults to "the id is enough" only when the caller does not know better.
    actionable: Boolean(input.shopId) && input.shopResolved !== false,
    batchStatus: ORDER_SYNC_PROGRESS_BADGE_LABELS[batchRow.state],
    batchDetail: summary.latestBatch?.systemMessageId || "No batch request yet",
    importStatus: ORDER_SYNC_PROGRESS_BADGE_LABELS[importRow.state],
    importDetail: importRow.logCount
      ? `${importRow.logCount} import${importRow.logCount === 1 ? "" : "s"}`
      : "No import yet",
    loading: input.hydrated === false,
    error: input.error ?? null,
  };
}

/**
 * The Order Sync card for ONE shop, live from the cache — the order-sync twin of
 * `useShopifyProductSyncRunState`.
 *
 * SHOP-SCOPED AND STATELESS, which is the whole reason it exists rather than the card reusing
 * `useShopifyOrderSync()`. That composable is a module-level singleton keyed on `state.selectedShopId`,
 * written by the three order-sync screens through `resetForShop`; a card rendering `props.id` on the
 * connection details page cannot drive it without fighting whichever screen owns the session. Every
 * input below is already shop-parameterised, so the card just composes them itself and owns nothing.
 *
 * REACTIVE, so the card follows a shop switch and a new batch arriving with nothing to re-invoke and
 * no loading state between states. The page must activate order sync's class-A domains (see
 * `useShopifyConnectionSyncSession`), otherwise these tables are legitimately empty and the card
 * would report "no batch request yet" for a shop with a long history.
 *
 * Reads the same two windows `useShopifyOrderSync()` does — messages by remote, imports by config —
 * deliberately, rather than the shop-scoped `syncRun` spine that product sync uses. The card links
 * straight to the monitoring screen, and a card reporting "3 pending" over a page reporting "1" is a
 * worse failure than the shared-window limitation both then share. Moving order sync onto the spine
 * should move the card and the screen together.
 */
export function useShopifyOrderSyncCard(
  shopIdSource: ShopIdSource,
  options: { error?: MaybeRefOrGetter<string | null | undefined> } = {},
) {
  const ctx = useShopifySyncContext(shopIdSource);

  const { job, isPaused, isConfigured, hydrated: jobsHydrated } =
    useShopifySyncJob(ORDER_SYNC_FEATURE, ctx);

  const { records: batches, hydrated: messagesHydrated } =
    useShopifySyncMessages(ORDER_SYNC_FEATURE, ctx, { limit: SHOPIFY_ORDER_SYNC_RESULT_LIMIT });

  const { bySystemMessageId: importsBySystemMessageId, hydrated: importsHydrated } =
    useShopifySyncImports(ORDER_SYNC_FEATURE);

  /** Every table the join touches, for the same reason `useShopifySyncContext` gates on all three. */
  const hydrated = computed(() =>
    ctx.hydrated.value && jobsHydrated.value && messagesHydrated.value && importsHydrated.value);

  const summary = computed(() => orderSyncSummary(
    batches.value,
    importsBySystemMessageId.value,
    job.value,
    ctx.productStore.value,
  ));

  /** Drives the worker's fast cadence while a batch is moving. */
  const batchActive = computed(() => isOrderSyncBatchActive(summary.value));

  const snapshot = computed<ShopifyOrderSyncCardSnapshot>(() => orderSyncCardSnapshot({
    shopId: ctx.shopId.value,
    summary: summary.value,
    job: job.value,
    hydrated: hydrated.value,
    // Only once the tables have settled — before that "not found" is indistinguishable from
    // "not emitted yet", and treating it as unresolved would make the card briefly inert.
    shopResolved: !hydrated.value || Boolean(ctx.shop.value),
    error: toValue(options.error) ?? null,
  }));

  return {
    ...ctx,
    job, isPaused, isConfigured,
    batches, importsBySystemMessageId,
    summary, batchActive, snapshot, hydrated,
  };
}


/**
 * Shopify Order Sync — the local-first replacement for the 1,959-line `shopifyOrderSync` Pinia store.
 *
 * WHAT COMES FROM INDEXEDDB (reactive, zero requests): the shop, its product store, its
 * SystemMessageRemote, the sync ServiceJob and its template, the three mapping families, the batch
 * requests (`ShopifyOrderSync` system messages) and the imports those batches produced
 * (DataManagerLogs). Monitoring used to cost `admin/systemMessages` + a
 * `SYSTEM_MESSAGE_DATA_MANAGER_LOG` DataDocument + several context reads on every poll; all of it is
 * now a join over cached tables that the worker keeps current.
 *
 * WHAT STAYS LIVE (per-visit, uncacheable): Shopify order search (`shopify/graphql` — remote truth),
 * the `shopify/order-sync/{id}/history` projection, and the landmark dates in `admin/systemProperties`.
 *
 * MUTATIONS use GENERIC Moqui endpoints, not the bespoke `shopify/order-sync/*` surface. That whole
 * surface except `/history` is server-broken by one `hotwax`-null bug — `GET/PUT /job` and
 * `POST /retry` all return 400 `Cannot get property 'hotwax' on null object` (verified live
 * 2026-07-25/26 on shops 10000 and 10010). Schedule, status and run-now therefore go through
 * `admin/serviceJobs`, which is proven; `configure` and the retry/request paths remain blocked on a
 * backend contract and are documented as such at their call sites rather than silently failing.
 *
 * State is MODULE-LEVEL because three views and several modals share one monitoring session, which
 * is the semantic the store provided.
 */

const ORDER_SYNC_LANDMARK_PROPERTY_IDS = {
  launchDate: "newOrderSync.launchDate",
  historyLastSyncDate: "orderSyncHistory.lastSyncDate",
} as const;

export type LandmarkDateKey = keyof typeof ORDER_SYNC_LANDMARK_PROPERTY_IDS;

export type LandmarkDatesStatus = "idle" | "loading" | "ready" | "error";

export interface ShopLandmarkDates {
  status: LandmarkDatesStatus;
  launchDate: string;
  historyLastSyncDate: string;
  error: string | null;
}

const EMPTY_LANDMARK_DATES: ShopLandmarkDates = {
  status: "idle", launchDate: "", historyLastSyncDate: "", error: null,
};

/**
 * ⚠️ LANDMARK DATES ARE PER SHOP.
 *
 * `SystemProperty`'s primary key is (`systemResourceId`, `systemPropertyId`), and for these two
 * properties the resource id IS the shop id. Live on this instance:
 *
 *     10000  newOrderSync.launchDate        2026-06-11 01:40:57
 *     10000  orderSyncHistory.lastSyncDate  2026-04-14 03:12:45
 *     10010  newOrderSync.launchDate        2026-06-11 02:04:04
 *
 * The previous reader took `rows.find(r => r.systemPropertyId === id)` — the FIRST row with that
 * property id, whichever shop it belonged to. On shop 10010's page that displayed shop 10000's launch
 * date, and the writer sent no `systemResourceId` at all, so saving from one shop's screen did not
 * address that shop's row. Both are fixed by keying everything on the shop.
 */
const landmarkState = reactive({
  status: "idle" as LandmarkDatesStatus,
  error: null as string | null,
  /** shopId → that shop's two dates. Every shop arrives in the one request. */
  byShopId: {} as Record<string, { launchDate: string; historyLastSyncDate: string }>,
});

/**
 * The in-flight promise is memoised, not just the result, so two screens mounting in the same tick
 * share ONE request rather than racing. A successful load is never repeated; a failed one is
 * retryable. Only a write invalidates it, and a write updates the state directly rather than
 * re-reading — see `saveLandmarkDate`.
 */
let landmarkDatesRequest: Promise<void> | null = null;

// Module state survives an SPA logout — without this, user B reads user A's landmark dates.
onSessionCleared(() => {
  landmarkDatesRequest = null;
  landmarkState.status = "idle";
  landmarkState.error = null;
  landmarkState.byShopId = {};
});

async function fetchLandmarkDates(): Promise<void> {
  landmarkState.status = "loading";
  try {
    const resp: any = await api({
      url: "admin/systemProperties",
      method: "get",
      params: {
        systemPropertyId: Object.values(ORDER_SYNC_LANDMARK_PROPERTY_IDS),
        systemPropertyId_op: "in",
        pageSize: 100,
      },
    });
    const rows: any[] = Array.isArray(resp?.data) ? resp.data : resp?.data?.systemPropertyList ?? [];

    // One pass, grouped by the shop the row belongs to. Every shop's dates land in one request, which
    // is why switching shops never costs another.
    const byShopId: Record<string, { launchDate: string; historyLastSyncDate: string }> = {};
    for(const row of rows) {
      const shopId = String(row?.systemResourceId ?? "").trim();
      if(!shopId) {continue;}
      const bucket = (byShopId[shopId] ||= { launchDate: "", historyLastSyncDate: "" });
      const value = String(row?.systemPropertyValue ?? "");
      if(row?.systemPropertyId === ORDER_SYNC_LANDMARK_PROPERTY_IDS.launchDate) {bucket.launchDate = value;}
      if(row?.systemPropertyId === ORDER_SYNC_LANDMARK_PROPERTY_IDS.historyLastSyncDate) {bucket.historyLastSyncDate = value;}
    }

    landmarkState.byShopId = byShopId;
    landmarkState.status = "ready";
    landmarkState.error = null;
  } catch (error: any) {
    landmarkState.status = "error";
    landmarkState.error = error?.message ?? "failed";
    landmarkDatesRequest = null; // retryable
    throw error;
  }
}

/** Idempotent: the first caller fetches, everyone after reuses the resolved state. */
function ensureLandmarkDates(): Promise<void> {
  landmarkDatesRequest ||= fetchLandmarkDates().catch(() => undefined);

  return landmarkDatesRequest;
}

/** Fold a write performed by another Shopify setup surface into the shared session state. */
function recordLandmarkDates(
  shopId: string,
  dates: Partial<Pick<ShopLandmarkDates, "launchDate" | "historyLastSyncDate">>,
): void {
  if(!shopId) {return;}
  if(!landmarkState.byShopId[shopId]) {
    landmarkState.byShopId[shopId] = { launchDate: "", historyLastSyncDate: "" };
  }
  const bucket = landmarkState.byShopId[shopId];
  if(dates.launchDate !== undefined) {bucket.launchDate = dates.launchDate;}
  if(dates.historyLastSyncDate !== undefined) {bucket.historyLastSyncDate = dates.historyLastSyncDate;}
  landmarkState.status = "ready";
  landmarkState.error = null;
}

/**
 * Write one shop's landmark date, then fold the new value into local state.
 *
 * `systemResourceId` is REQUIRED: without it the write does not address this shop's row. On success
 * the state is updated in place rather than re-fetched — the server was just told the value, so
 * asking it back is a wasted round trip.
 */
async function saveLandmarkDate(shopId: string, key: LandmarkDateKey, value: string): Promise<void> {
  const systemPropertyId = ORDER_SYNC_LANDMARK_PROPERTY_IDS[key];
  if(!systemPropertyId) {throw new Error("Unknown landmark date.");}
  if(!shopId) {throw new Error("Select a Shopify shop before setting a landmark date.");}

  await api({
    url: "admin/systemProperties",
    method: "put",
    data: { systemResourceId: shopId, systemPropertyId, systemPropertyValue: value },
  });

  const bucket = (landmarkState.byShopId[shopId] ||= { launchDate: "", historyLastSyncDate: "" });
  bucket[key] = value;
  landmarkState.status = "ready";
  landmarkState.error = null;
}

/**
 * One shop's landmark dates — fetched once per session, served from state thereafter.
 *
 * A composable function with its own state: no store, no props threading, and no per-screen copy.
 * Both order-sync screens call this and share the single load.
 */
export function useOrderSyncLandmarkDates(shopIdSource: ShopIdSource) {
  const shopId = computed(() => String(toValue(shopIdSource) ?? ""));

  const landmarkDates = computed<ShopLandmarkDates>(() => {
    const dates = landmarkState.byShopId[shopId.value];

    return {
      status: landmarkState.status,
      error: landmarkState.error,
      launchDate: dates?.launchDate ?? "",
      historyLastSyncDate: dates?.historyLastSyncDate ?? "",
    };
  });

  return {
    landmarkDates,
    /** Load once for the whole session. Safe to call on every view entry. */
    load: () => ensureLandmarkDates(),
    save: (key: LandmarkDateKey, value: string) => saveLandmarkDate(shopId.value, key, value),
    record: (dates: Partial<Pick<ShopLandmarkDates, "launchDate" | "historyLastSyncDate">>) =>
      recordLandmarkDates(shopId.value, dates),
    EMPTY_LANDMARK_DATES,
  };
}

export interface ShopifyOrderSyncBatch extends Record<string, any> {
  systemMessageId?: string;
  systemMessageTypeId?: string;
  systemMessageRemoteId?: string;
  statusId?: string;
  initDate?: string | number;
  createdByJobRunId?: string;
}

export interface ShopifyOrderSyncImport extends Record<string, any> {
  logId?: string;
  configId?: string;
  statusId?: string;
  systemMessageId?: string;
  totalRecordCount?: number;
  failedRecordCount?: number;
  successRecordCount?: number;
  startDateTime?: string | number;
  finishDateTime?: string | number;
}

/** Fetch all files for these exact runs, including logs outside the recent per-config window. */
export async function fetchOrderRunImports(ids: string | string[]) {
  const requested = new Set(typeof ids === "string" ? [ids] : ids);
  if (!requested.size) return [];
  const systemMessageId = [...requested].join(",");
  const logs: ShopifyOrderSyncImport[] = [];
  const pageSize = 100;
  for (let pageIndex = 0; ; pageIndex++) {
    const response = await api({ url: "admin/dataManager/details", method: "get",
      params: { systemMessageId, ...(requested.size > 1 ? { systemMessageId_op: "in" } : {}), pageIndex, pageSize, orderByField: "logId" } });
    const page: ShopifyOrderSyncImport[] = response.data?.dataManagerLogs;
    if (!Array.isArray(page) || page.some(log => !log.systemMessageId || !requested.has(log.systemMessageId))) throw new Error("Import logs unavailable");
    logs.push(...page);
    if (page.length < pageSize || logs.length >= response.data.dataManagerLogsCount) return logs;
  }
}

export interface ShopifyOrderSyncSearchResult extends Record<string, any> {}

/** Shared monitoring session state — the store's non-entity fields. */
const state = reactive({
  importConfigIds: [...ORDER_SYNC_FEATURE.importConfigIds],
  importConfigsAvailable: false,
  selectedShopId: "",
  runtimeTimeZone: "",
  loading: false,
  monitoringRefreshing: false,
  monitoringLoadedAt: null as number | null,
  monitoringError: "" as string,
  error: "" as string,
  activeMutation: "" as string,
  lastRunResult: null as any,
  historyError: false,
  recentOrders: [] as ShopifyOrderSyncRecentOrder[],
  historyLoading: false,
  historySource: null as "history" | "orders" | null,
});

const shopImportFeature = {
  ...ORDER_SYNC_FEATURE,
  get importConfigIds() { return state.importConfigIds; },
};

let orderHistoryRequest = 0;

export function useShopifyOrderSync() {
  const { updateJob, runNow: runJobNow } = useServiceJob();

  // ---------------------------------------------------------------------------------------------
  // Cached entity reads — every one of these comes from the shared sync core (section 3)
  // ---------------------------------------------------------------------------------------------

  const ctx = useShopifySyncContext(() => state.selectedShopId);
  const { shop, productStore, remote, remoteId } = ctx;

  const {
    templateJob, job, configurationState,
    /**
     * Use THESE, never `job.paused`. The cached row carries the Moqui string `"N"`, which is
     * JS-truthy — `job.paused ? "Paused" : "Active"` reports an active job as paused, which is
     * exactly what the monitoring screen did. `isServiceJobPaused` handles the `Y`/`N`/`isActive`
     * spellings and is unit-tested.
     */
    isPaused, isConfigured,
  } = useShopifySyncJob(ORDER_SYNC_FEATURE, ctx, {
    loading: () => state.loading,
    error: () => state.monitoringError || undefined,
  });

  /** Batch requests = this remote's `ShopifyOrderSync` messages, newest first. */
  const { records: batches, hydrated: messagesHydrated } = useShopifySyncMessages(ORDER_SYNC_FEATURE, ctx, {
    limit: SHOPIFY_ORDER_SYNC_RESULT_LIMIT,
  });

  /** Historical alias: order sync's only message type IS its batch request. */
  const systemMessages = batches;

  const imports = useShopifySyncImports(shopImportFeature);
  const hydrated = computed(() => ctx.hydrated.value && messagesHydrated.value && imports.hydrated.value);
  const importsBySystemMessageId = computed<Record<string, ShopifyOrderSyncImport[]>>(() => Object.fromEntries(batches.value.map(batch => [
    batch.systemMessageId, imports.bySystemMessageId.value[batch.systemMessageId] ?? [],
  ])));
  const failedDataManagerLogs = computed(() => imports.failed.value.filter(log => log.systemMessageId in importsBySystemMessageId.value));

  const {
    salesChannelMappings, paymentMethodMappings, shippingMethodMappings,
    readiness: mappingReadiness,
  } = useShopifySyncMappings(() => state.selectedShopId);

  // Landmark dates own their own state and their own load-once rule; this screen just reads them.
  const { landmarkDates, load: loadLandmarkDates, save: saveLandmark } =
    useOrderSyncLandmarkDates(() => state.selectedShopId);

  // ---------------------------------------------------------------------------------------------
  // Session control
  // ---------------------------------------------------------------------------------------------

  function resetForShop(shopId: string) {
    state.selectedShopId = shopId;
    state.monitoringError = "";
    state.error = "";
    state.lastRunResult = null;
    state.monitoringLoadedAt = null;
    state.historyError = false;
    state.importConfigIds = [...ORDER_SYNC_FEATURE.importConfigIds];
    state.importConfigsAvailable = false;
    state.historySource = null;
    state.recentOrders = [];
    orderHistoryRequest++;
    state.historyLoading = false;
  }

  /**
   * Bind the session to a shop.
   *
   * The entity reads above are reactive cache queries, so there is nothing to fetch here — this only
   * records which shop is selected and pulls the two genuinely live pieces. The screen renders from
   * cache immediately, which is why no skeleton is needed on a revisit.
   */
  async function loadMonitoring(shopId: string) {
    if(state.selectedShopId !== shopId) {resetForShop(shopId);}
    state.loading = !state.monitoringLoadedAt;
    state.monitoringRefreshing = true;
    try {
      await Promise.all([loadHistory(shopId), loadLandmarkDates(), loadImportConfigs(shopId)]);
      if (shopId !== state.selectedShopId) return;
      state.monitoringLoadedAt = Date.now();
      state.monitoringError = "";
    } catch (error: any) {
      if (shopId !== state.selectedShopId) return;
      state.monitoringError = error?.message || "Failed to load Order Sync monitoring.";
      logger.error("Order Sync monitoring failed", error);
    } finally {
      if (shopId === state.selectedShopId) {
        state.loading = false;
        state.monitoringRefreshing = false;
      }
    }
  }

  /** Configuration needs no fetch: job, template, remote and mappings are all cached. */
  async function loadConfiguration(shopId: string) {
    if(state.selectedShopId !== shopId) {resetForShop(shopId);}
    await loadLandmarkDates();
  }

  async function loadImportConfigs(shopId: string) {
    const types = ["SHPFY_CRT_ORDER", "SHPFY_UPD_ORDER"];
    try {
      const response = await api({ url: "sob/shopify/shopSetting", method: "get", params: {
        shopId, settingTypeEnumId: types.join(","), settingTypeEnumId_op: "in", pageSize: types.length,
      } });
      if (shopId !== state.selectedShopId) return;
      const settings: { shopId: string; settingTypeEnumId: string; settingValue: string }[] = response.data;
      const ids = types.map((type, i) => settings.find(row => row.shopId === shopId && row.settingTypeEnumId === type)?.settingValue
        || ORDER_SYNC_FEATURE.importConfigIds[i]);
      if (ids.some((id, i) => id !== state.importConfigIds[i])) state.importConfigIds = ids;
      state.importConfigsAvailable = true;
    } catch {
      if (shopId === state.selectedShopId) state.importConfigsAvailable = false;
    }
  }

  async function readMappedOrders(shopId: string) {
    // A direct link can enter the page before the shop table has emitted its first row.
    if (!ctx.hydrated.value) {
      await new Promise<void>(resolve => watch(ctx.hydrated, () => resolve(), { once: true }));
    }
    const storeId = shop.value?.shopId === shopId && shop.value.productStoreId;
    if (!storeId) throw new Error("Product store unavailable");
    const response = await api({
      url: "graphql", method: "post",
      data: {
        query: `query RecentMappedOrders($filter: String!, $limit: Int!) {
          orders(query: $filter, first: $limit, sortKey: ORDER_DATE, reverse: true) {
            edges { node { orderId orderName orderDate shopifyOrder { shopId shopifyOrderId } } }
          }
        }`,
        variables: { filter: `productStoreId:${JSON.stringify(storeId)} orderTypeId:SALES_ORDER`, limit: SHOPIFY_ORDER_SYNC_RESULT_LIMIT },
      },
    });
    const edges = response.data?.data?.orders?.edges;
    if (response.data?.errors?.length || !Array.isArray(edges)) throw new Error("OMS order history unavailable");
    const rows: ShopifyOrderSyncRecentOrder[] = [];
    for (const { node } of edges) {
      const mapping = node.shopifyOrder;
      if (mapping?.shopId === shopId && mapping.shopifyOrderId && node.orderId) {
        rows.push({ shopId, shopifyOrderId: mapping.shopifyOrderId, orderId: node.orderId, orderName: node.orderName, orderDate: node.orderDate });
      }
    }
    return rows;
  }

  async function addImportDates(rows: ShopifyOrderSyncRecentOrder[]) {
    const ids = rows.flatMap(row => row.orderId ? [row.orderId] : []);
    if (!ids.length) return;
    // ORDER search documents repeat by line. Read one header per mapped order in a single request.
    const response = await useSolrSearch().runSolrQuery({ json: {
      query: "*:*", filter: ["docType:ORDER", "{!terms f=orderId}" + ids.join(",")],
      params: { fl: "orderId,orderDate,entryDate", rows: ids.length, group: true, "group.field": "orderId", "group.limit": 1 },
    } });
    const groups = response.data?.grouped?.orderId?.groups;
    if (!Array.isArray(groups)) throw new Error("Order dates unavailable");
    const dates = new Map<string, { orderDate?: string; entryDate?: string }>();
    for (const group of groups) {
      const doc = group.doclist?.docs?.[0];
      if (doc?.orderId) dates.set(doc.orderId, doc);
    }
    for (const row of rows) {
      const doc = row.orderId && dates.get(row.orderId);
      if (!doc) continue;
      row.orderDate ??= doc.orderDate;
      row.importedAt = doc.entryDate;
    }
  }

  async function loadHistory(shopId: string) {
    if (shopId !== state.selectedShopId) return;
    const request = ++orderHistoryRequest;
    state.historyLoading = true;
    try {
      const maarg = useMaargConfig();
      await maarg.load();
      if (request !== orderHistoryRequest) return;
      const version = maarg.componentVersion("shopify-connector").value || "";
      const [major, minor] = version.replace(/^v/, "").split(".").map(Number);
      // The shop-scoped history resource first shipped in connector 4.4.
      const nativeHistory = major > 4 || (major === 4 && minor >= 4);
      let rows: ShopifyOrderSyncRecentOrder[];
      if (nativeHistory) {
        const response = await api({
          url: `sob/shopify/syncHistory/${encodeURIComponent(shopId)}/order`, method: "get",
          params: { pageSize: SHOPIFY_ORDER_SYNC_RESULT_LIMIT, orderByField: "-lastUpdatedStamp,shopifyOrderId" },
        });
        if (!Array.isArray(response.data) || commonUtil.hasError(response)) throw new Error("Order sync history unavailable");
        rows = response.data.filter(row => row.shopId === shopId && row.shopifyOrderId).map(row => ({
          shopId, shopifyOrderId: row.shopifyOrderId, orderName: row.shopifyOrderName,
          orderId: row.primaryOrder?.orderId, historyUpdatedAt: row.lastUpdatedStamp,
        }));
      } else {
        rows = await readMappedOrders(shopId);
      }
      if (request !== orderHistoryRequest) return;
      try {
        await addImportDates(rows);
      } catch {
        logger.warn("Could not load order import dates.");
      }
      if (request !== orderHistoryRequest) return;
      state.recentOrders = rows;
      state.historySource = nativeHistory ? "history" : "orders";
      state.historyError = false;
    } catch {
      if (request === orderHistoryRequest) state.historyError = true;
    } finally {
      if (request === orderHistoryRequest) state.historyLoading = false;
    }
  }

  async function refresh() {
    if(state.selectedShopId) {await loadMonitoring(state.selectedShopId);}
  }

  // ---------------------------------------------------------------------------------------------
  // Mutations — GENERIC endpoints only (see the module note on the broken bespoke surface)
  // ---------------------------------------------------------------------------------------------

  async function withMutation<T>(kind: string, run: () => Promise<T>): Promise<T> {
    if(state.activeMutation) {throw new Error("Another Order Sync change is already in progress.");}
    state.activeMutation = kind;
    state.error = "";
    try {
      return await run();
    } catch (error: any) {
      state.error = error?.message || `Failed to ${kind}.`;
      throw error;
    } finally {
      state.activeMutation = "";
    }
  }

  /**
   * Resolve the job a mutation must target, for an EXPLICIT shop when the caller names one.
   *
   * The callers all capture a `targetShopId` before awaiting and re-check it afterwards, because the
   * user can switch shops mid-request. Without honouring that id here the mutation would apply to
   * whatever `state.selectedShopId` happens to be when it runs — a wrong-shop write in exactly the
   * race the caller is guarding against.
   */
  function resolveJobName(shopId?: string): string {
    // REFUSE rather than guess. An order-sync job is matched by REMOTE, not by shop id, so resolving
    // one for a shop other than the bound session's would need that shop's remote resolved too —
    // and getting it wrong means writing a cron or a pause to another shop's job. Callers pass their
    // captured target id precisely to detect this race, so surfacing it is the intended outcome.
    if(shopId && shopId !== state.selectedShopId) {
      throw new Error("The selected Shopify shop changed before the Order Sync change completed.");
    }
    const jobName = job.value?.jobName;
    if(!jobName) {throw new Error("Configure the selected shop's Order Sync job first.");}

    return String(jobName);
  }

  /**
   * The job as the CALLER needs to see it after a write.
   *
   * `api()` resolves to a raw `AxiosResponse`, so returning it directly gave every caller
   * `resp.jobName === undefined`. The configure screen verifies a write landed on the job it meant to
   * change (`String(updatedJob?.jobName || "") !== targetJobName`), so an undefined name made that
   * guard fire on EVERY successful save — the schedule was written and the screen still reported
   * "the selected Order Sync job changed before the update completed". Returning the merged job makes
   * the guard test what it was written to test.
   */
  function jobResultFrom(resp: any, jobName: string, applied: Record<string, unknown>) {
    const payload = resp?.data ?? {};
    const body = payload?.jobDetail ?? payload;

    return { shopId: state.selectedShopId, jobName, ...body, ...applied };
  }

  /**
   * `PUT admin/serviceJobs/{jobName}` — proven live; the bespoke `/job` PUT returns 400.
   *
   * Refreshes the cached `serviceJob` row afterwards. `serviceJob` is a class-B domain that snapshots
   * ONCE per login, so without this the write lands on the server while every screen reading cached
   * job state — this one, the monitoring screen, the connection card — keeps rendering the old cron
   * and paused flag until the next login.
   */
  const updateSchedule = (cronExpression: string, shopId?: string) => withMutation("schedule", async () => {
    const jobName = resolveJobName(shopId);
    const cron = cronExpression.trim();
    if(!cron) {throw new Error("A cron expression is required.");}
    const resp = await updateJob({ jobName, cronExpression: cron });
    await refreshAfterMutation("serviceJob", { jobName });

    return jobResultFrom(resp, jobName, { cronExpression: cron });
  });

  /** Same generic mechanism, same cache refresh, as the schedule change. */
  const updateJobStatus = (paused: boolean, shopId?: string) => withMutation("status", async () => {
    const jobName = resolveJobName(shopId);
    const resp = await updateJob({ jobName, paused: paused ? "Y" : "N" });
    await refreshAfterMutation("serviceJob", { jobName });

    // `paused` is echoed as the BOOLEAN the caller passed, not Moqui's "Y"/"N" — the activation guard
    // tests `updatedJob?.paused !== false`, which "N" (truthy) would fail.
    return jobResultFrom(resp, jobName, { paused });
  });

  /** `POST admin/serviceJobs/{jobName}/runNow` — already generic. */
  const runNow = (options: { shopId?: string } = {}) => withMutation("run-now", async () => {
    const jobName = resolveJobName(options.shopId);
    const resp: any = await runJobNow(jobName);
    // Unwrapped for the same reason as the job writes: the caller reads `systemMessageId`/`jobRunId`
    // off this to link the queued run, and both live under `data`.
    const result = { jobName, ...(resp?.data ?? {}) };
    state.lastRunResult = result;

    return result;
  });

  /** `shopId` is the caller's captured target — checked, not used, for the reason in `assertShop`. */
  const setLandmarkDate = (input: { key: LandmarkDateKey; value: string; shopId?: string }) =>
    withMutation("landmark", () => {
      assertShop(input.shopId);

      return saveLandmark(input.key, input.value);
    });

  /** Same shop-race check the job mutations make, for the reads and writes that are not job-scoped. */
  function assertShop(shopId?: string) {
    if(shopId && shopId !== state.selectedShopId) {
      throw new Error("The selected Shopify shop changed before the Order Sync request completed.");
    }
  }

  /**
   * Shopify order search — remote truth, never cached.
   *
   * `pageInfo` is SPREAD into the result as well as nested. Callers read `hasNextPage`/`endCursor`
   * straight off the returned object to drive their paging loop, and nesting them only under
   * `pageInfo` left both undefined — a search silently stopped after its first page.
   */
  async function searchShopifyOrders(input: { queryString: string; after?: string; pageSize?: number; shopId?: string; idsOnly?: boolean }) {
    assertShop(input.shopId);
    const systemMessageRemoteId = remoteId.value;
    if(!systemMessageRemoteId) {throw new Error("The selected Shopify shop remote is unavailable.");}
    const resp: any = await api({
      url: "shopify/graphql",
      method: "post",
      data: {
        systemMessageRemoteId,
        queryText: input.idsOnly ? `query ReplayOrderIds($query:String!, $first:Int!, $after:String) {
          orders(query:$query, first:$first, after:$after, sortKey:UPDATED_AT) {
            edges { node { legacyResourceId } } pageInfo { hasNextPage endCursor }
          }
        }` : ORDER_SEARCH_QUERY,
        variables: { query: input.queryString, first: input.pageSize ?? 25, after: input.after ?? null },
      },
    });
    // The live proxy wraps the GraphQL body under `response` (same envelope as
    // `fetchUnsyncedProductUpdateCount`); a raw GraphQL reply nests it under `data`. Missing the
    // `response` branch made every search return [] against the real backend — found by QA driving
    // the modal live, while the `data`-shaped unit fixtures kept passing.
    const payload = resp?.data?.response ?? resp?.data?.data ?? resp?.data ?? {};
    const edges = payload?.orders?.edges;
    if (resp?.data?.errors?.length || payload.errors?.length || !Array.isArray(edges) || (input.idsOnly && typeof payload.orders?.pageInfo?.hasNextPage !== "boolean")) throw new Error("Shopify order search is unavailable.");
    if (input.idsOnly && edges.some((edge: any) => !edge?.node?.legacyResourceId)) throw new Error("Shopify returned an order without an ID.");
    const pageInfo = payload?.orders?.pageInfo ?? null;

    return {
      orders: edges.map((edge: any) => edge?.node).filter(Boolean) as any[],
      pageInfo,
      hasNextPage: Boolean(pageInfo?.hasNextPage),
      endCursor: (pageInfo?.endCursor ?? null) as string | null,
    };
  }

  async function importOrderIds(shopId: string, ids: Iterable<string>) {
    const failed: string[] = [];
    let imported = 0;
    for (const shopifyOrderId of new Set(ids)) {
      try {
        const response: any = await api({
          url: "sob/orders/import", method: "post", data: { shopId, shopifyOrderId },
        });
        if (commonUtil.hasError(response) || !response?.data?.orderId) failed.push(shopifyOrderId);
        else imported++;
      } catch {
        failed.push(shopifyOrderId);
      }
    }
    return { imported, failed };
  }

  const requestSelectedOrders = (input: { ids: string[]; shopId: string }) => withMutation("request-orders", () => {
    assertShop(input.shopId);
    return importOrderIds(input.shopId, input.ids);
  });

  const replayOrdersFromDate = (input: { fromDate: string; shopId: string }) => withMutation("replay-orders", async () => {
    assertShop(input.shopId);
    const from = new Date(input.fromDate);
    const through = new Date();
    if (!Number.isFinite(from.getTime()) || from > through) throw new Error("Choose a valid replay start date.");
    const queryString = `updated_at:>='${from.toISOString()}' updated_at:<='${through.toISOString()}'`;
    const ids = new Set<string>();
    let after: string | undefined;
    do {
      const page = await searchShopifyOrders({ shopId: input.shopId, queryString, after, pageSize: 100, idsOnly: true });
      for (const order of page.orders) ids.add(String(order.legacyResourceId));
      if (!page.hasNextPage) break;
      if (!page.endCursor || after === page.endCursor) throw new Error("Shopify did not return the next order page.");
      after = page.endCursor;
    } while (after);
    assertShop(input.shopId);
    return importOrderIds(input.shopId, ids);
  });

  /** ⚠️ Also blocked: wraps the same broken `/job` resource. See the module note. */
  const configure = (input: { shopId?: string } = {}) => withMutation("configure", async () => {
    assertShop(input.shopId);
    const shopId = state.selectedShopId;

    // Generic clone + parameters — the bespoke `POST shopify/order-sync/{id}/job` is broken on the
    // backend (400, verified live). See `configureOrderSyncJob` for the full story.
    return configureOrderSyncJob({ shopId, systemMessageRemoteId: remoteId.value });
  });

  async function suggestOldestOrderDate(): Promise<string> {
    return landmarkDates.value.launchDate || "";
  }


  /**
   * Returned as ONE `reactive` object so callers keep store-style access — `orderSync.job`,
   * `orderSync.loading` — with reactivity intact.
   *
   * `reactive()` unwraps refs and computeds on property access, which `{ ...state }` does NOT: a
   * spread copies primitives by value and the caller would silently read a frozen snapshot of
   * `loading`/`error`. `toRefs` keeps the session fields live through the wrapper.
   */
  return reactive({
    // session state
    ...toRefs(state),
    hydrated,
    // cached entities
    shop, productStore, remote, remoteIds: ctx.remoteIds, job, templateJob, isPaused, isConfigured, landmarkDates,
    batches, systemMessages, importsBySystemMessageId, failedDataManagerLogs,
    latestImportChange: computed(() => {
      const log = imports.records.value[0];
      return log && [log.logId, log.statusId, log.finishDateTime].join("/");
    }),
    salesChannelMappings, paymentMethodMappings, shippingMethodMappings,
    mappingReadiness, configurationState,
    // session control
    resetForShop, loadImportConfigs, loadMonitoring, loadConfiguration, loadHistory, refresh, suggestOldestOrderDate,
    // mutations
    updateSchedule, updateJobStatus, runNow, setLandmarkDate,
    searchShopifyOrders, requestSelectedOrders, replayOrdersFromDate, configure,
  });
}



const ORDER_SEARCH_QUERY = `
  query OrderSyncOrderSearch($query: String!, $first: Int!, $after: String) {
    orders(query: $query, first: $first, after: $after, sortKey: CREATED_AT, reverse: true) {
      edges {
        node { id legacyResourceId name createdAt updatedAt displayFulfillmentStatus displayFinancialStatus
          customer { displayName } totalPriceSet { shopMoney { amount currencyCode } } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

interface IndexedOrder {
  orderId: string;
  orderName?: string;
  orderDate?: string;
  entryDate: string;
}

interface Arrival extends IndexedOrder {
  shopId: string;
  shopifyOrderId: string;
}

interface ArrivalMetrics {
  asOf: number;
  orders: Arrival[];
  latest?: Arrival;
}

const ARRIVAL_HOUR_MS = 3_600_000;
const ARRIVAL_PAGE_SIZE = 100;

// Exchange orders can share the original Shopify ID. Exclude them using the same
// association direction as the connector's ShopifyShopPrimaryOrder view.
async function primaryOrders(docs: IndexedOrder[], shopId: string): Promise<Arrival[]> {
  const filter = "orderId:" + docs.map(doc => JSON.stringify(doc.orderId)).join(",");
  const response = await api({ url: "graphql", method: "post", data: {
    query: `query OrderArrivalMappings($orders: String!, $exchanges: String!, $first: Int!) {
      orders(query: $orders, first: $first) { edges { node { orderId shopifyOrder { shopId shopifyOrderId } } } }
      orderItemAssocs(query: $exchanges, first: $first) { edges { node { orderId } } pageInfo { hasNextPage } }
    }`,
    variables: { orders: filter, exchanges: filter + " orderItemAssocTypeId:EXCHANGE", first: ARRIVAL_PAGE_SIZE },
  } });
  const data = response.data?.data;
  if (response.data?.errors?.length || !data?.orders?.edges || !data?.orderItemAssocs?.edges) throw new Error("Order mappings unavailable");
  const exchanges = new Set(data.orderItemAssocs.edges.map(({ node }: { node: { orderId: string } }) => node.orderId));
  const candidates = docs.filter(doc => !exchanges.has(doc.orderId));
  if (data.orderItemAssocs.pageInfo.hasNextPage && candidates.length) return primaryOrders(candidates, shopId);
  const ids = new Map<string, string>();
  for (const { node } of data.orders.edges) {
    if (node.shopifyOrder?.shopId === shopId && node.shopifyOrder.shopifyOrderId) ids.set(node.orderId, node.shopifyOrder.shopifyOrderId);
  }
  return candidates.filter(doc => ids.has(doc.orderId)).map(doc => ({ ...doc, shopId, shopifyOrderId: ids.get(doc.orderId)! }));
}

export async function readOrderArrivals(shopId: string, storeId: string, asOf: number, current: () => boolean, previous?: ArrivalMetrics) {
  const since = asOf - ARRIVAL_HOUR_MS;
  const cached = previous && previous.asOf >= since ? previous : undefined;
  const dates = new Map<string, Arrival>();
  let latest = cached?.latest;
  const { runSolrQuery } = useSolrSearch();
  // Page the fixed hour first. Only a quiet shop with no prior snapshot needs an older lookup.
  async function scan(lower: string, upper: string, latestOnly: boolean) {
    const filter = ["docType:ORDER", "orderTypeId:SALES_ORDER", "productStoreId:" + JSON.stringify(storeId),
      `entryDate:[${lower} TO ${upper}]`];
    for (let start = 0; current(); start += ARRIVAL_PAGE_SIZE) {
      const response = await runSolrQuery({ json: { query: "*:*", filter, params: {
        fl: "orderId,orderName,orderDate,entryDate", sort: "entryDate desc,orderId asc",
        start, rows: ARRIVAL_PAGE_SIZE, group: true, "group.field": "orderId", "group.limit": 1,
      } } });
      const groups = response.data?.grouped?.orderId?.groups;
      if (!Array.isArray(groups)) throw new Error("OMS import dates unavailable");
      if (!groups.length || !current()) return;
      const docs: IndexedOrder[] = groups.map(group => group.doclist.docs[0]);
      for (const order of await primaryOrders(docs, shopId)) {
        if (!latest || Date.parse(order.entryDate) > Date.parse(latest.entryDate)) latest = order;
        if (!latestOnly) dates.set(order.shopifyOrderId, order);
      }
      if (groups.length < ARRIVAL_PAGE_SIZE || (latestOnly && latest)) return;
    }
  }
  await scan(new Date(since).toISOString(), new Date(asOf).toISOString(), false);
  if (!latest && !cached) await scan("*", new Date(since - 1).toISOString(), true);
  return { orders: [...dates.values()], latest, asOf };
}

export function summarizeArrivals(snapshot: ArrivalMetrics, now: number) {
  const orders = snapshot.orders.filter(order => Date.parse(order.entryDate) >= now - ARRIVAL_HOUR_MS);
  const delays = orders.map(row => Date.parse(row.entryDate) - Date.parse(row.orderDate || ""))
    .filter(Number.isFinite).sort((a, b) => a - b);
  const mid = Math.floor(delays.length / 2);
  const medianMs = delays.length ? (delays[mid] + delays[Math.floor((delays.length - 1) / 2)]) / 2 : undefined;
  return { count: orders.length, latest: snapshot.latest, medianMs };
}

export function useOrderArrivalMetrics(shop: () => string, store: () => string, active: Ref<boolean>, revision: () => unknown) {
  const snapshot = ref<ArrivalMetrics>();
  const failed = ref(false);
  const now = ref(Date.now());
  let refresh = async () => {};
  watch([shop, store, active], ([shopId, storeId, visible], _, onCleanup) => {
    snapshot.value = undefined;
    failed.value = false;
    refresh = async () => {};
    if (!visible || !shopId || !storeId) return;
    let current = true;
    let busy = false;
    let queued = false;
    refresh = async () => {
      if (busy) { queued = true; return; }
      queued = false;
      busy = true;
      now.value = Date.now();
      try {
        const result = await readOrderArrivals(shopId, storeId, now.value, () => current, snapshot.value);
        if (current) { snapshot.value = result; failed.value = false; }
      } catch {
        if (current) failed.value = true;
      } finally {
        busy = false;
        if (current && queued) void refresh();
      }
    };
    void refresh();
    const timer = window.setInterval(() => { now.value = Date.now(); }, 15_000);
    onCleanup(() => { current = false; window.clearInterval(timer); });
  }, { immediate: true, flush: "sync" });
  watch(revision, () => void refresh());
  const metrics = computed(() => snapshot.value && summarizeArrivals(snapshot.value, now.value));
  return { metrics, failed, now, refresh: () => refresh() };
}

// =============================================================================================
// 6. Order sync — schedule (cron) logic
// =============================================================================================

/**
 * Order Sync SCHEDULE logic — cron validation, presets, previews and dirty-checking.
 *
 * Lives in `composables/` with the rest of the Order Sync function rather than in a `utils/` module:
 * this app centralises domain logic per composable, so a screen imports one place for a domain.
 * Everything here is pure and Vue-free, which is what lets the schedule editor and its unit tests
 * share it unchanged.
 */
import { CronExpressionParser } from "cron-parser";
import cronstrue from "cronstrue";

export const SYNC_SCHEDULE_PRESETS = [
  { id: "every-15-minutes", label: "Every 15 minutes", expression: "0 */15 * ? * *" },
  { id: "every-30-minutes", label: "Every 30 minutes", expression: "0 */30 * ? * *" },
  { id: "every-hour", label: "Every hour", expression: "0 0 * ? * *" },
  { id: "daily-at-midnight", label: "Every day at midnight", expression: "0 0 0 ? * *" }
] as const;

export type SyncSchedulePreset = typeof SYNC_SCHEDULE_PRESETS[number];

export type SyncCronValidationCode =
  | "required" |
  "field-count" |
  "invalid-time-zone" |
  "invalid-expression";

export interface SyncCronOptions {
  timeZone?: string;
}

export interface SyncNextRunOptions extends SyncCronOptions {
  currentDate?: Date;
}

export interface SyncCronValidation {
  valid: boolean;
  normalizedExpression: string;
  timeZone: string;
  code: SyncCronValidationCode | null;
  message: string | null;
  /**
   * Whether cron-parser can calculate a local next-run preview for this
   * structurally valid Quartz expression. OMS still validates every saved
   * expression with Moqui's cron-utils Quartz parser.
   */
  previewSupported: boolean;
}

export interface SyncScheduleState {
  cronExpression: string | null | undefined;
  active: boolean;
}

const QUARTZ_CRON_MIN_FIELD_COUNT = 6;
const QUARTZ_CRON_MAX_FIELD_COUNT = 7;

const MONTH_ALIASES: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12
};

const DAY_OF_WEEK_ALIASES: Readonly<Record<string, number>> = {
  SUN: 1,
  MON: 2,
  TUE: 3,
  WED: 4,
  THU: 5,
  FRI: 6,
  SAT: 7
};

interface QuartzFieldDefinition {
  min: number;
  max: number;
  aliases?: Readonly<Record<string, number>>;
  strictRangeOrder?: boolean;
}

const QUARTZ_FIELD_DEFINITIONS = [
  { min: 0, max: 59 },
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, aliases: MONTH_ALIASES },
  { min: 1, max: 7, aliases: DAY_OF_WEEK_ALIASES },
  { min: 1970, max: 2099, strictRangeOrder: true }
] as const satisfies readonly QuartzFieldDefinition[];

function getDefaultTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function getTimeZone(timeZone?: string): string {
  return timeZone?.trim() || getDefaultTimeZone();
}

function isValidTimeZone(timeZone: string): boolean {
  try {
    Intl.DateTimeFormat("en-US", { timeZone }).format(new Date(0));

    return true;
  } catch (_error) {
    return false;
  }
}

function parseQuartzFieldValue(value: string, definition: QuartzFieldDefinition): number | null {
  const alias = definition.aliases?.[value.toUpperCase()];
  if(alias !== undefined) {return alias;}
  if(!/^\d+$/.test(value)) {return null;}

  const numericValue = Number(value);

  return Number.isSafeInteger(numericValue) &&
    numericValue >= definition.min &&
    numericValue <= definition.max
    ? numericValue
    : null;
}

function isValidQuartzStep(value: string, definition: QuartzFieldDefinition): boolean {
  if(!/^\d+$/.test(value)) {return false;}

  const step = Number(value);
  // Mirrors cron-utils FieldConstraints.isPeriodInRange().
  const maxStep = Math.min(definition.max, definition.max - definition.min + 1);

  return Number.isSafeInteger(step) && step > 0 && step <= maxStep;
}

function isValidQuartzRange(value: string, definition: QuartzFieldDefinition): boolean {
  const rangeParts = value.split("-");
  if(rangeParts.length !== 2) {return false;}

  const start = parseQuartzFieldValue(rangeParts[0], definition);
  const end = parseQuartzFieldValue(rangeParts[1], definition);
  if(start === null || end === null) {return false;}

  // cron-utils configures a strict range only for the optional Quartz year.
  return !definition.strictRangeOrder || start <= end;
}

function isValidStandardQuartzListItem(value: string, definition: QuartzFieldDefinition): boolean {
  const stepParts = value.split("/");
  if(stepParts.length > 2 || !stepParts[0]) {return false;}

  const base = stepParts[0];
  if(stepParts.length === 2 && !isValidQuartzStep(stepParts[1], definition)) {return false;}

  return base === "*" ||
    parseQuartzFieldValue(base, definition) !== null ||
    isValidQuartzRange(base, definition);
}

function isValidDayOfMonthListItem(value: string): boolean {
  const definition = QUARTZ_FIELD_DEFINITIONS[3];
  const normalized = value.toUpperCase();

  if(normalized === "L" || normalized === "LW") {return true;}

  const lastOffsetMatch = normalized.match(/^L-(\d+)$/);
  if(lastOffsetMatch) {return parseQuartzFieldValue(lastOffsetMatch[1], definition) !== null;}

  const nearestWeekdayMatch = normalized.match(/^(\d+)W$/);
  if(nearestWeekdayMatch) {return parseQuartzFieldValue(nearestWeekdayMatch[1], definition) !== null;}

  // cron-utils accepts a numeric value before L for this field as well.
  const lastMatch = normalized.match(/^(\d+)L$/);
  if(lastMatch) {return parseQuartzFieldValue(lastMatch[1], definition) !== null;}

  return isValidStandardQuartzListItem(value, definition);
}

function isValidDayOfWeekListItem(value: string): boolean {
  const definition = QUARTZ_FIELD_DEFINITIONS[5];
  const normalized = value.toUpperCase();

  if(normalized === "L") {return true;}

  const lastOffsetMatch = normalized.match(/^L-(\d+)$/);
  if(lastOffsetMatch) {return parseQuartzFieldValue(lastOffsetMatch[1], definition) !== null;}

  const lastMatch = normalized.match(/^([A-Z]+|\d+)L$/);
  if(lastMatch) {return parseQuartzFieldValue(lastMatch[1], definition) !== null;}

  const nthMatch = normalized.match(/^([A-Z]+|\d+)#(\d+)$/);
  if(nthMatch) {
    const occurrence = Number(nthMatch[2]);

    return parseQuartzFieldValue(nthMatch[1], definition) !== null &&
      // Quartz defines the nth weekday occurrence as 1-5. cron-utils 9.2.1
      // accidentally reuses the day-of-week 1-7 range here, which can create
      // schedules that never have a matching date.
      Number.isSafeInteger(occurrence) &&
      occurrence >= 1 &&
      occurrence <= 5;
  }

  return isValidStandardQuartzListItem(value, definition);
}

function isValidQuartzFieldList(
  value: string,
  validateItem: (item: string) => boolean
): boolean {
  const items = value.split(",");

  return items.length > 0 && items.every((item) => item.length > 0 && validateItem(item));
}

/**
 * Performs a conservative structural check against the Quartz definition used
 * by Moqui cron-utils 9.2.1. This deliberately does not claim to replace the
 * authoritative server parser used when the job is saved.
 */
function isStructurallyValidQuartzExpression(fields: string[]): boolean {
  const [seconds, minutes, hours, dayOfMonth, month, dayOfWeek, year] = fields;

  if(!isValidQuartzFieldList(seconds, (item) => isValidStandardQuartzListItem(item, QUARTZ_FIELD_DEFINITIONS[0]))) {
    return false;
  }
  if(!isValidQuartzFieldList(minutes, (item) => isValidStandardQuartzListItem(item, QUARTZ_FIELD_DEFINITIONS[1]))) {
    return false;
  }
  if(!isValidQuartzFieldList(hours, (item) => isValidStandardQuartzListItem(item, QUARTZ_FIELD_DEFINITIONS[2]))) {
    return false;
  }
  if(!isValidQuartzFieldList(month, (item) => isValidStandardQuartzListItem(item, QUARTZ_FIELD_DEFINITIONS[4]))) {
    return false;
  }
  if(year !== undefined &&
      !isValidQuartzFieldList(year, (item) => isValidStandardQuartzListItem(item, QUARTZ_FIELD_DEFINITIONS[6]))) {
    return false;
  }

  const dayOfMonthUnspecified = dayOfMonth === "?";
  const dayOfWeekUnspecified = dayOfWeek === "?";
  if(dayOfMonthUnspecified === dayOfWeekUnspecified) {return false;}

  return (dayOfMonthUnspecified || isValidQuartzFieldList(dayOfMonth, isValidDayOfMonthListItem)) &&
    (dayOfWeekUnspecified || isValidQuartzFieldList(dayOfWeek, isValidDayOfWeekListItem));
}

function supportsLocalCronPreview(expression: string, timeZone: string): boolean {
  try {
    CronExpressionParser.parse(expression, { tz: timeZone });

    return true;
  } catch (_error) {
    return false;
  }
}

/**
 * Normalizes only the whitespace that the save contract ignores. Internal
 * spacing is deliberately retained so an inherited expression is not
 * rewritten merely by opening the setup page.
 */
export function normalizeSyncCronExpression(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Creates the initial setup draft without normalizing the inherited schedule.
 * A newly cloned job therefore retains the template expression byte-for-byte
 * until an administrator explicitly edits and saves it.
 */
export function createSyncScheduleDraft(
  inheritedCronExpression: string | null | undefined,
  active = false
): SyncScheduleState {
  return {
    cronExpression: inheritedCronExpression ?? "",
    active
  };
}

export function validateSyncCronExpression(
  value: unknown,
  options: SyncCronOptions = {}
): SyncCronValidation {
  const normalizedExpression = normalizeSyncCronExpression(value);
  const timeZone = getTimeZone(options.timeZone);

  if(!normalizedExpression) {
    return {
      valid: false,
      normalizedExpression,
      timeZone,
      code: "required",
      message: "A cron expression is required.",
      previewSupported: false
    };
  }

  const fields = normalizedExpression.split(/\s+/);
  if(fields.length < QUARTZ_CRON_MIN_FIELD_COUNT || fields.length > QUARTZ_CRON_MAX_FIELD_COUNT) {
    return {
      valid: false,
      normalizedExpression,
      timeZone,
      code: "field-count",
      message: "Use a six- or seven-field Quartz cron expression.",
      previewSupported: false
    };
  }

  if(!isValidTimeZone(timeZone)) {
    return {
      valid: false,
      normalizedExpression,
      timeZone,
      code: "invalid-time-zone",
      message: "Use a valid IANA timezone.",
      previewSupported: false
    };
  }

  if(isStructurallyValidQuartzExpression(fields)) {
    return {
      valid: true,
      normalizedExpression,
      timeZone,
      code: null,
      message: null,
      previewSupported: supportsLocalCronPreview(normalizedExpression, timeZone)
    };
  }

  return {
    valid: false,
    normalizedExpression,
    timeZone,
    code: "invalid-expression",
    message: "Use a valid Quartz cron expression. OMS validates the expression when you save.",
    previewSupported: false
  };
}

export function isValidSyncCronExpression(
  value: unknown,
  options: SyncCronOptions = {}
): boolean {
  return validateSyncCronExpression(value, options).valid;
}

export function describeSyncCronExpression(
  value: unknown,
  options: SyncCronOptions = {}
): string | null {
  const validation = validateSyncCronExpression(value, options);
  if(!validation.valid) {return null;}

  try {
    return cronstrue.toString(validation.normalizedExpression);
  } catch (_error) {
    return null;
  }
}

export function getNextSyncRun(
  value: unknown,
  options: SyncNextRunOptions = {}
): Date | null {
  const validation = validateSyncCronExpression(value, options);
  if(!validation.valid || !validation.previewSupported) {return null;}

  try {
    const interval = CronExpressionParser.parse(validation.normalizedExpression, {
      tz: validation.timeZone,
      ...(options.currentDate ? { currentDate: options.currentDate } : {})
    });

    return interval.next().toDate();
  } catch (_error) {
    return null;
  }
}

export function isSyncScheduleDirty(
  original: SyncScheduleState,
  draft: SyncScheduleState
): boolean {
  return normalizeSyncCronExpression(original.cronExpression) !==
      normalizeSyncCronExpression(draft.cronExpression) ||
    original.active !== draft.active;
}

// =============================================================================================
// 7. Order sync — monitoring session
// =============================================================================================

/**
 * Order Sync monitoring session — worker-driven, NOT a main-thread poller.
 *
 * The name is kept because the view imports it, but nothing here polls on this thread any more. It
 * activates the class-A sync domains the Order Sync screen reads and lets the worker own the cadence;
 * the screen's entity reads are `liveQuery` subscriptions, so new batches and imports appear
 * reactively with no refresh call and no loading state.
 *
 * `batchActive` still matters, and this is the interesting part: instead of choosing how often a
 * main-thread timer fires, it now chooses the WORKER's interval — 10s while a batch is moving, 60s
 * when idle. Same intent as the original adaptive cadence, one thread removed, and the tab no longer
 * does network work at all.
 *
 * `manualRefresh` exists for the pieces that genuinely cannot be cached — the
 * `shopify/order-sync/{id}/history` projection and the landmark system properties — plus the explicit
 * refresh button. It does not need to be called to observe sync progress.
 */
export interface OrderSyncSessionOptions {
  /** True while a batch request is in flight; selects the worker's polling interval. */
  batchActive: () => boolean;
  /** Reloads the live-only pieces (history + landmark dates). */
  refresh: () => Promise<void>;
  onError?: (error: unknown) => void;
  /** Message-remote ids to scope the message sync to. */
  remoteIds?: () => string[];
}

/** The DataManagerLog configs an order import writes under. */

export function useShopifyOrderSyncPolling(options: OrderSyncSessionOptions) {
  return useShopifySyncSession(shopImportFeature, {
    active: options.batchActive,
    refresh: options.refresh,
    onError: options.onError,
    systemMessageRemoteIds: options.remoteIds,
  });
}

/** The one-off import contract used by Product Store onboarding's Order history load. */
export const SHOPIFY_ORDER_HISTORY_MESSAGE_TYPE = "BulkOrderHistoryQuery";
export const SHOPIFY_ORDER_HISTORY_CONFIG_ID = "BULK_ORDER_HISTORY";
export const ORDER_HISTORY_SYNC_FEATURE: ShopifySyncFeature = {
  ...ORDER_SYNC_FEATURE,
  messageTypeIds: [SHOPIFY_ORDER_HISTORY_MESSAGE_TYPE],
  importConfigIds: [SHOPIFY_ORDER_HISTORY_CONFIG_ID],
  templateJobName: "sync_ShopifyOrderHistory",
};

/**
 * History can be opened from regular Order Sync or from Product Store onboarding. Keep both message
 * contracts live on one worker, scoped to this shop's exact remotes. An unresolved shop context
 * activates nothing, so this can never degrade into an unscoped tenant-wide poll.
 */
export function useShopifyOrderSyncHistorySession(options: {
  remoteIds: () => string[];
  jobName?: () => string;
  refresh?: () => Promise<void>;
  onError?: (error: unknown) => void;
}) {
  return useShopifySyncSession(shopImportFeature, {
    active: () => true,
    refresh: options.refresh,
    refreshWorker: true,
    onError: options.onError,
    systemMessageRemoteIds: options.remoteIds,
    messageTotal: SHOPIFY_ORDER_SYNC_RESULT_LIMIT,
    importTotal: 300,
    extraDomains: (intervalMs) => [
      {
        name: "systemMessage",
        intervalMs,
        args: {
          systemMessageRemoteIds: options.remoteIds(),
          types: [{
            systemMessageTypeId: SHOPIFY_ORDER_HISTORY_MESSAGE_TYPE,
            total: SHOPIFY_ORDER_SYNC_RESULT_LIMIT,
          }],
        },
      },
      {
        name: "dataManagerLog",
        intervalMs,
        args: { configId: SHOPIFY_ORDER_HISTORY_CONFIG_ID, total: 100 },
      },
      ...(options.jobName?.() ? [{
        name: "serviceJobRun",
        intervalMs,
        args: { jobNames: [options.jobName()], total: 25 },
      }] : []),
    ],
  });
}

/** Merge regular Order Sync and onboarding-history rows without duplicating one SystemMessage. */
// eslint-disable-next-line no-restricted-syntax -- pure collection helper, not a Vue composable
export function mergeOrderSyncHistoryBatches(
  regularBatches: readonly ShopifyOrderSyncBatch[],
  onboardingBatches: readonly ShopifyOrderSyncBatch[],
): ShopifyOrderSyncBatch[] {
  const seen = new Set<string>();

  return [...onboardingBatches, ...regularBatches].filter((batch) => {
    const id = String(batch.systemMessageId || "");
    if(!id || seen.has(id)) {return false;}
    seen.add(id);

    return true;
  }).sort((left, right) => {
    const leftTime = parseDateTimeValue(left.initDate)?.toMillis() ?? 0;
    const rightTime = parseDateTimeValue(right.initDate)?.toMillis() ?? 0;

    return rightTime - leftTime;
  });
}

export interface ConnectionSyncSessionOptions {
  /** Job names whose runs the product-sync column needs. */
  productSyncJobNames?: () => string[];
  /** True while an order-sync batch is moving — selects order sync's fast cadence only. */
  orderSyncActive?: () => boolean;
  onError?: (error: unknown) => void;
}

/**
 * The Shopify connection details page's session — BOTH sync features on ONE activation.
 *
 * Why this exists instead of the page composing two separate sessions and
 * `useShopifyOrderSyncPolling` side by side: there is one worker with one active domain set, so two
 * sessions would each call `activateSyncDomains` and the second would silently drop the first's
 * domains. This composes the two features' domain lists and activates them once instead.
 *
 * Cadence stays PER FEATURE. `intervalMs` is stamped on each `ActiveDomain` and `effectiveInterval`
 * prefers it over the registered default, so order sync can run its 10s active cadence while product
 * sync — which this page only summarises — stays on its 60s idle one. The page never needs product
 * sync live, so its `active` is fixed false; only order sync escalates.
 *
 * Import windows do not collide: they are keyed per `configId`, and the two features write under
 * different ones (`SYNC_SHOPIFY_PRODUCT` vs `SYNC_SHOPIFY_ORDER`/`UPDATE_SHOPIFY_ORDER`).
 */
export function useShopifyConnectionSyncSession(options: ConnectionSyncSessionOptions = {}) {
  const orderSyncActive = options.orderSyncActive ?? (() => false);

  return useShopifySyncSession(PRODUCT_SYNC_FEATURE, {
    // Product sync is a summary on this page — never the reason to poll fast.
    active: () => false,
    onError: options.onError,
    // 200 to match what the card reads: the summary picks the newest run that actually imported, and
    // the newest few frequently imported nothing.
    messageTotal: PRODUCT_SYNC_RUN_WINDOW,
    // Logs are NOT keyable by shop — no endpoint offers it — so this window is shared across shops
    // and depth is the only lever. 300 keeps a quiet shop's logs inside it when a busy shop dominates.
    importTotal: 300,
    extraDomains: (productIntervalMs) => [
      ...productSyncExtraDomains(productIntervalMs, options.productSyncJobNames?.() ?? []),
      // Order sync's own messages and imports, on order sync's own cadence.
      ...syncFeatureDomains(
        ORDER_SYNC_FEATURE,
        syncFeatureInterval(ORDER_SYNC_FEATURE, orderSyncActive()),
        { messageTotal: SHOPIFY_ORDER_SYNC_RESULT_LIMIT, importTotal: 300 },
      ),
    ],
  });
}


// =============================================================================================
// 7b. Shop connection — creation, credentials, access scopes, location import
// =============================================================================================

/**
 * Everything `store/shopify.ts` did, relocated. The store held four kinds of thing:
 *   - shop/mapping/location LISTS — already cached tables here (`useShopifyShops`,
 *     `useShopifyTypeMappings`, `useShopifyCarrierShipments`, `useShopifyLocations`), so those
 *     actions map to reads that already exist and are not re-ported;
 *   - connection mutations (create shop+remote, rotate credentials, import locations) — moved here
 *     with write-through, which the store versions lacked entirely: they pushed into their own
 *     `shops` array and every cached read stayed stale until relogin;
 *   - access scopes — `persist: true` state, reproduced below with explicit localStorage persistence;
 *   - `clearShopifyState` — replaced by the `sessionScope` registry.
 */

const ACCESS_SCOPES_STORAGE_KEY = "company.shopifyAccessScopes";

interface StoredAccessScopes {
  scopes: string[];
  lastRefreshed: number;
}

function readStoredAccessScopes(): Record<string, StoredAccessScopes> {
  try {
    return JSON.parse(localStorage.getItem(ACCESS_SCOPES_STORAGE_KEY) ?? "{}");
  } catch {
    return {};
  }
}

/**
 * Last-known Shopify access scopes per remote.
 *
 * Persisted (the store was `persist: true`) so the config UI can show the scopes granted at the last
 * refresh without hitting Shopify on every page load — a scope refresh is a real Shopify round trip.
 * The stored copy is only ever a display cache; `refreshAccessScopes` is the sole writer.
 */
const accessScopesState = reactive<{ byRemoteId: Record<string, StoredAccessScopes> }>({
  byRemoteId: readStoredAccessScopes(),
});

onSessionCleared(() => {
  accessScopesState.byRemoteId = {};
  localStorage.removeItem(ACCESS_SCOPES_STORAGE_KEY);
});

export function useShopifyAccessScopes() {
  const scopesFor = (systemMessageRemoteId: string | undefined) =>
    systemMessageRemoteId ? accessScopesState.byRemoteId[systemMessageRemoteId] ?? null : null;

  /** Ask Shopify (via the OMS bridge) what is currently granted, and persist the answer. */
  const refreshAccessScopes = async (systemMessageRemoteId: string): Promise<string[]> => {
    const resp: any = await api({
      url: `sob/shop/remote/${systemMessageRemoteId}/accessScopes`,
      method: "post",
    });
    if(commonUtil.hasError(resp)) {throw resp;}
    const scopes: string[] = resp.data?.accessScopes ?? [];
    accessScopesState.byRemoteId = {
      ...accessScopesState.byRemoteId,
      [systemMessageRemoteId]: { scopes, lastRefreshed: Date.now() },
    };
    localStorage.setItem(ACCESS_SCOPES_STORAGE_KEY, JSON.stringify(accessScopesState.byRemoteId));

    return scopes;
  };

  /**
   * Set the connection's read/write scope — `SystemMessageRemote.accessScopeEnumId`, an enum of type
   * `ShopifyShopAccessScope`.
   *
   * NOT the same thing as the Shopify OAuth scopes above, despite the shared name: those are what
   * Shopify granted the app, this is the OMS-side master shutoff that decides whether this OMS is
   * allowed to write back at all. Services gate on it directly - `post#InventoryChannelInventory`
   * refuses with "Shop [x] has no write-capable Shopify remote connection" unless it reads
   * SHOP_RW_ACCESS - and nothing in this app could set it, so a shop could be fully configured for
   * inventory sync and still fail every push with no field anywhere to explain why.
   */
  const setConnectionAccessScope = async (
    systemMessageRemoteId: string,
    accessScopeEnumId: string,
  ): Promise<void> => {
    const resp: any = await api({
      url: `oms/systemMessageRemotes/${systemMessageRemoteId}`,
      method: "put",
      data: { systemMessageRemoteId, accessScopeEnumId },
    });
    if(commonUtil.hasError(resp)) {throw resp;}
    // The PUT echoes nothing useful, and the screens read the cached remote row.
    await refreshAfterMutation("systemMessageRemote", { systemMessageRemoteId });
  };

  return { scopesFor, refreshAccessScopes, setConnectionAccessScope };
}

/**
 * Create a Shopify connection: the ShopifyShop, then its credentials via the OMS's own install service.
 *
 * Two rows are not enough. Every publishing service resolves a shop's credentials through
 * `ShopifyHelper.getShopRemote(shopId, 'SsctShopifyDefaultApp')`, which reads `ShopifyShopRemote` — a
 * third, link row. This function used to create the `SystemMessageRemote` with a raw entity POST and
 * never that link, so the app showed a healthy, fully-credentialed connection while the publisher
 * resolved nothing: the absolute inventory reset failed with "no write-capable Shopify remote
 * connection" and the real-time event fan-out recorded nothing at all.
 *
 * So the credential half is no longer ours to assemble. `POST sob/shop` (`store#ShopifyShop`) is the
 * same entry point Keychain calls when a merchant installs the app, and it owns creating the remote,
 * the link row and the purpose in one transaction. Manual creation now takes the automatic path, which
 * is what stops the two from drifting apart again.
 *
 * The shop is created FIRST, and deliberately by us: given no existing shop for the domain,
 * `store#ShopifyShop` runs its first-install branch, which assigns its own sequenced `shopId` and has
 * nowhere to put `productStoreId`. Creating the shop up front means the caller's chosen id and product
 * store survive, and the service takes its "shop exists, no remote yet" branch instead — which creates
 * exactly the remote and link row that were missing.
 *
 * Write-through refreshes both cached sides: the store used to push the new shop into its own array,
 * which no cached read ever saw, so a freshly created connection was invisible on every converted page
 * until the next login snapshot.
 */
export async function createShopifyConnection(payload: {
  shopId: string;
  shopifyShopId: string;
  myshopifyDomain: string;
  shopAccessToken: string;
  clientId: string;
  clientSecret: string;
  name?: string;
  productStoreId?: string;
}) {
  const name = payload.name || payload.myshopifyDomain.split(".")[0];

  const shopResp: any = await api({
    url: "oms/shopifyShops/shops",
    method: "post",
    data: {
      shopId: payload.shopId,
      shopifyShopId: payload.shopifyShopId,
      myshopifyDomain: payload.myshopifyDomain,
      name,
      productStoreId: payload.productStoreId || undefined,
      isEnabled: "Y",
    },
  });
  if(commonUtil.hasError(shopResp)) {throw shopResp;}

  // Creates the SystemMessageRemote, the ShopifyShopRemote link for SsctShopifyDefaultApp, and syncs
  // live shop metadata (currency, timezone, primaryLocationId) that the inventory-channel setup reads.
  // It is idempotent: re-running with the same credentials updates in place rather than duplicating,
  // which also makes it the repair path for a connection left without a link row.
  const remoteResp: any = await api({
    url: "sob/shop",
    method: "post",
    data: {
      name,
      shopifyShopId: payload.shopifyShopId,
      myshopifyDomain: payload.myshopifyDomain,
      clientId: payload.clientId,
      clientSecret: payload.clientSecret,
      shopAccessToken: payload.shopAccessToken,
      accessScope: "SHOP_READ_WRITE",
    },
  });
  if(commonUtil.hasError(remoteResp)) {
    // The shop row is committed but has no usable credentials. Say so, because the failure the caller
    // must act on is a rejected token, not a missing shop — and re-submitting the same form completes it.
    logger.error("createShopifyConnection: shop created but credentials were rejected", remoteResp);
    throw remoteResp;
  }

  const systemMessageRemoteId = remoteResp?.data?.systemMessageRemoteId;
  if(systemMessageRemoteId) {
    await refreshAfterMutation("systemMessageRemote", { systemMessageRemoteId });
  }
  await refreshAfterMutation("shopifyShop", { shopId: payload.shopId });

  return {
    shopId: payload.shopId,
    shopifyShopId: payload.shopifyShopId,
    myshopifyDomain: payload.myshopifyDomain,
    name,
    productStoreId: payload.productStoreId || null,
    isEnabled: "Y",
    systemMessageRemoteId: systemMessageRemoteId || null,
  };
}

/** Rotate/replace a shop remote's Shopify credentials. Returns the server's response data. */
export async function updateShopifyRemote(payload: {
  myshopifyDomain: string;
  shopifyShopId: string;
  shopAccessToken: string;
  clientId: string;
  clientSecret: string;
  oldClientSecret?: string;
  name?: string;
}) {
  const resp: any = await api({
    url: "sob/shop",
    method: "post",
    data: { ...payload, accessScope: "SHOP_READ_WRITE" },
  });
  if (commonUtil.hasError(resp)) throw resp;
  return resp.data;
}

/**
 * One shop's ShopifyLocation↔facility mapping rows, fetched live.
 *
 * The cached `shopifyLocations` table holds the same rows, but the import modal reads this
 * immediately BEFORE and AFTER a mutation to diff what changed — a read-your-own-write it cannot
 * get from a cache the worker refreshes asynchronously.
 */
export async function fetchShopifyShopLocations(shopId: string, pageSize = 100): Promise<any[]> {
  const resp: any = await api({
    url: "oms/shopifyShops/locations",
    method: "get",
    params: { shopId, pageSize },
  });
  if(commonUtil.hasError(resp)) {throw resp;}

  return Array.isArray(resp.data) ? resp.data : [];
}

/**
 * One shop's type mappings / carrier shipments, fetched LIVE.
 *
 * For WIZARD DECISIONS immediately after a mutation ("does this shop have a product-type mapping yet,
 * or do I create the starter one?"), not for display — display reads the cached tables. A decision
 * must read its own write; the cache commits through the worker and a liveQuery emission later, so a
 * synchronous read straight after `await mutation()` can still be one tick stale, and acting on that
 * staleness would re-create mappings that already exist.
 */
export async function fetchShopifyTypeMappings(shopId: string, mappedTypeId: string): Promise<any[]> {
  const rows: any[] = [];
  let pageIndex = 0;
  let page: any[] = [];
  do {
    const resp: any = await api({
      url: "oms/shopifyShops/typeMappings",
      method: "get",
      params: { shopId, mappedTypeId, pageSize: 100, pageIndex },
    });
    if(commonUtil.hasError(resp)) {throw resp;}
    page = Array.isArray(resp.data) ? resp.data : [];
    rows.push(...page);
    pageIndex += 1;
  } while(page.length >= 100);

  return rows;
}

/** See `fetchShopifyTypeMappings` — the carrier-shipment sibling, same read-your-own-write purpose. */
export async function fetchShopifyCarrierShipments(shopId: string): Promise<any[]> {
  const rows: any[] = [];
  let pageIndex = 0;
  let page: any[] = [];
  do {
    const resp: any = await api({
      url: "oms/shopifyShops/carrierShipments",
      method: "get",
      params: { shopId, pageSize: 100, pageIndex },
    });
    if(commonUtil.hasError(resp)) {throw resp;}
    page = Array.isArray(resp.data) ? resp.data : [];
    rows.push(...page);
    pageIndex += 1;
  } while(page.length >= 100);

  return rows;
}

/**
 * Import Shopify locations as facilities (POST) and write-through the shop's cached location rows,
 * so the mapping pages see the import without waiting for the next login snapshot.
 */
export async function importShopifyFacilities(shopId: string, locations: any[]): Promise<any> {
  const resp: any = await api({
    url: `shopify/shops/${shopId}/shopify-locations`,
    method: "post",
    data: locations,
  });
  if(commonUtil.hasError(resp)) {throw resp;}
  await refreshAfterMutation("shopifyLocation", { shopId });

  return resp;
}

// =============================================================================================
// 8. Product sync — live Shopify/OMS calls and mutations
// =============================================================================================

/**
 * Everything the product sync screens do that is NOT a cached read.
 *
 * Moved here verbatim from `store/shopifyProductSync.ts`, which was a Pinia store in name only — it
 * held no state (`state: () => ({})`) and its actions were one-line delegates to these module
 * functions. So this is a relocation, not a rewrite: the views stop importing a store and Shopify
 * logic lives in the Shopify composable, per the one-composable-per-master-entity rule.
 *
 * Most of what follows is permanently live and that is correct — Shopify GraphQL, webhook
 * subscription state, and the product-store count documents are remote truth with no cacheable
 * equivalent. The cached reads they used to be bundled with (`syncRuns`, job config, the shop remote)
 * now come from sections 2–4; what is left here is the part that must ask a server.
 */
export interface ShopifyProductSyncSetupState {
  hasLinkedOmsProducts: boolean;
  productStoreLocked: boolean;
  identifierLocked: boolean;
  selectedProductStoreId: string;
  selectedIdentifierEnumId: string;
  shopifyAccessState?: ShopifyProductSyncAccessState;
  syncJobId?: string;
  completed?: boolean;
}

export interface ShopifyProductSyncAccessState {
  systemMessageRemoteId: string;
  accessScopeEnumId: string;
  hasWriteAccess: boolean;
  status: "write" | "read-only" | "unavailable" | "update-required";
  label: string;
}

export interface ShopifyProductSyncReviewStats {
  shopifyProductCount: number;
  shopifyVariantCount: number;
  omsProductCount?: number;
  omsVariantCount?: number;
  linkedShopCount: number;
  loaded: boolean;
}

export interface ShopifyProductSyncPreflightResult {
  matched: number;
  sampled: number;
  status: "matched" | "warning" | "conflict";
  items: any[];
}

export interface ShopifyProductSyncProgressState {
  syncJobId: string;
  status: "queued" | "sent" | "running" | "waiting" | "completed" | "cancelled" | "error";
  systemMessageState: string;
  completed: boolean;
  bulkOperationId?: string;
  bulkOperationStatus?: string;
  objectCount?: number;
  rootObjectCount?: number;
  queuedJobsAhead?: number;
}

export interface ShopifyShopProductCount {
  count: number;
  atLeast?: boolean;
  lastSyncedAt?: string;
}

export interface ShopifyRunningBulkOperation {
  id: string;
  status: string;
  type: string;
  createdAt: string;
  objectCount: number;
}

export interface ShopifyUnsyncedProductUpdate {
  id: string;
  legacyResourceId?: string;
  title: string;
  handle: string;
  updatedAt: string;
  vendor: string;
  productType: string;
  status: string;
  totalInventory?: number;
  imageUrl?: string;
  imageAltText?: string;
  variantsCount: number;
}

export interface ShopifyProductSyncProductSearchResult {
  id: string;
  legacyResourceId: string;
  title: string;
  handle: string;
  updatedAt: string;
  vendor: string;
  productType: string;
  status: string;
  totalInventory?: number;
  imageUrl?: string;
  imageAltText?: string;
  variantsCount: number;
  cursor: string;
}

export interface ShopifyProductSyncProductSearchState {
  products: ShopifyProductSyncProductSearchResult[];
  hasNextPage: boolean;
  endCursor: string;
}

export interface ShopifyProductSyncOnDemandResult {
  systemMessageId?: string;
  syncedProductId?: string[];
  missingProductId?: string[];
  failedProductId?: string[];
  rejectedProductId?: string[];
  acceptedCount?: number;
  syncedCount?: number;
  failedCount?: number;
  rejectedCount?: number;
}

export interface ShopifyProductSyncActionResult {
  jobOutput?: string;
  message?: string;
  systemMessageId?: string;
}

export interface ShopifyProductSyncHistoryOperation {
  id: string;
  title: string;
  subtitle: string;
  status: string;
  statusLabel: string;
  metricValue?: number | string;
  metricLabel?: string;
  actionLabel?: string;
  detailType: string;
}

export interface ShopifyProductSyncHistoryRun {
  id: string;
  systemMessageId: string;
  createdTime: string;
  bulkOperationStatus: string;
  bulkOperationStatusLabel: string;
  mdmStatus: string;
  mdmStatusLabel: string;
  bulkOperationId: string;
  objectCount: number;
  mdmImportId: string;
  totalRecordCount: number;
  failedRecordCount: number;
  operations: ShopifyProductSyncHistoryOperation[];
}

export type { ShopifyProductSyncRun } from "@/types/shopifyProductSync";

export interface ShopifyProductSyncHistoryState {
  runs: ShopifyProductSyncHistoryRun[];
}

interface ShopifyGraphqlResponse {
  response?: any;
  data?: any;
  errors?: any[];
}

interface SystemMessagesResponse {
  systemMessages?: any[];
  systemMessagesCount?: number;
}

const PRODUCT_UPDATE_SYNC_MESSAGE_TYPE_ID = "BulkQueryShopifyProductUpdates";
const SHOPIFY_NO_ACCESS_SCOPE_ENUM_ID = "SHOP_NO_ACCESS";
// SHOP_RW_ACCESS is the official read-write access scope. SHOP_READ_WRITE_ACCESS is the
// deprecated full-form enum and requires updating (it is being phased out / force-replaced).
const SHOPIFY_LEGACY_READ_WRITE_ACCESS_SCOPE_ENUM_ID = "SHOP_READ_WRITE_ACCESS";
const SHOPIFY_READ_WRITE_ACCESS_SCOPE_ENUM_ID = "SHOP_RW_ACCESS";
const LIVE_CATALOG_COUNTS_QUERY = `
query WizardLiveCatalogCounts {
  productsCount {
    count
    precision
  }
  productVariantsCount {
    count
    precision
  }
}
`;

const RUNNING_BULK_OPERATIONS_QUERY = `
query RunningBulkOperations {
  bulkOperations(first: 1, query: "status:running operation_type:query", sortKey: CREATED_AT, reverse: true) {
    nodes {
      id
      status
      type
      createdAt
      objectCount
    }
  }
}
`;

function buildProductUpdatesCountQuery(fromDate?: string | number) {
  // Normalised HERE so every caller is safe: the spine's `lastSyncedAt` is epoch millis (the cache
  // projection's `date` coercion), and interpolating millis raw produced `updated_at:>'178461…'`,
  // which Shopify answers with 400 — the exact bug `fetchUnsyncedProductUpdateCount` already fixed
  // on its own path.
  const iso = toShopifyTimestamp(fromDate);
  const filterQuery = iso ? `(query: "updated_at:>'${escapeGraphqlString(iso)}'")` : "";

  return `
query UnsyncedProductUpdatesCount {
  productsCount${filterQuery} {
    count
    precision
  }
}
`;
}

function buildProductUpdatesListQuery(fromDate?: string | number, first = 100) {
  const pageSize = Math.min(Math.max(Number(first) || 100, 1), 100);
  // Same millis→ISO normalisation as the count query above.
  const iso = toShopifyTimestamp(fromDate);
  const filterQuery = iso ? `, query: "updated_at:>'${escapeGraphqlString(iso)}'"` : "";

  return `
query UnsyncedProductUpdates {
  products(first: ${pageSize}${filterQuery}, sortKey: UPDATED_AT, reverse: true) {
    nodes {
      id
      legacyResourceId
      title
      handle
      updatedAt
      vendor
      productType
      status
      totalInventory
      variantsCount {
        count
      }
      featuredMedia {
        ... on MediaImage {
          image {
            url
            altText
          }
        }
      }
    }
  }
}
`;
}

function buildProductSearchQuery(queryString: string, first = 20, after?: string) {
  const pageSize = Math.min(Math.max(Number(first) || 20, 1), 50);
  const afterQuery = after ? `, after: "${escapeGraphqlString(after)}"` : "";

  return `
query ProductSyncProductSearch {
  products(first: ${pageSize}, query: "${escapeGraphqlString(queryString)}", sortKey: TITLE${afterQuery}) {
    edges {
      cursor
      node {
        id
        legacyResourceId
        title
        handle
        updatedAt
        vendor
        productType
        status
        totalInventory
        variantsCount {
          count
        }
        featuredMedia {
          ... on MediaImage {
            image {
              url
              altText
            }
          }
        }
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}
`;
}

function buildProductByIdQuery(productGid: string) {
  return `
query ProductSyncProductById {
  product(id: "${escapeGraphqlString(productGid)}") {
    id
    legacyResourceId
    title
    handle
    updatedAt
    vendor
    productType
    status
    totalInventory
    variantsCount {
      count
    }
    featuredMedia {
      ... on MediaImage {
        image {
          url
          altText
        }
      }
    }
  }
}
`;
}

function getExactShopifyProductGid(queryString: string) {
  const normalizedQuery = queryString.trim();
  if(/^gid:\/\/shopify\/Product\/\d+$/.test(normalizedQuery)) {
    return normalizedQuery;
  }
  if(/^\d{8,}$/.test(normalizedQuery)) {
    return `gid://shopify/Product/${normalizedQuery}`;
  }

  return "";
}

function getShopifyProductLegacyId(productGid: string) {
  return productGid.split("/").pop() || "";
}

function mapShopifyProductNode(product: any, cursor = ""): ShopifyProductSyncProductSearchResult {
  return {
    id: product.id,
    legacyResourceId: String(product.legacyResourceId || ""),
    title: product.title,
    handle: product.handle,
    updatedAt: product.updatedAt,
    vendor: product.vendor,
    productType: product.productType,
    status: product.status,
    totalInventory: product.totalInventory,
    imageUrl: product.featuredMedia?.image?.url,
    imageAltText: product.featuredMedia?.image?.altText,
    variantsCount: Number(product.variantsCount?.count || 0),
    cursor
  };
}

async function requestBackend<T>(request: any, context = "Shopify product sync backend request"): Promise<T> {
  try {
    const resp = await api(request) as any;
    if(typeof resp?.data === "undefined" || resp.data === null) {
      throw new Error(`${context} returned no response data.`);
    }

    return resp.data as T;
  } catch (error) {
    const details = getApiErrorDetails(error);
    throw new Error(`${context} failed${details ? ` (${details})` : ""}.`);
  }
}

function getApiErrorDetails(error: any): string {
  const status = error?.response?.status;
  const responseMessage = error?.response?.data?.message || error?.response?.data?.error;
  const message = responseMessage || error?.message || "";

  return [status ? `status ${status}` : "", message].filter(Boolean).join(": ");
}

function assertPlainObject(value: any, context: string): asserts value is Record<string, any> {
  if(!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${context} returned an invalid response shape.`);
  }
}

function assertBooleanField(value: any, fieldName: string, context: string) {
  if(typeof value !== "boolean") {
    throw new Error(`${context} response must include boolean ${fieldName}.`);
  }
}

function assertStringField(value: any, fieldName: string, context: string) {
  if(typeof value !== "string") {
    throw new Error(`${context} response must include string ${fieldName}.`);
  }
}

function validateSetupState(response: any): ShopifyProductSyncSetupState {
  const context = "Product sync setup state";
  assertPlainObject(response, context);
  assertBooleanField(response.hasLinkedOmsProducts, "hasLinkedOmsProducts", context);
  assertBooleanField(response.productStoreLocked, "productStoreLocked", context);
  assertBooleanField(response.identifierLocked, "identifierLocked", context);
  assertStringField(response.selectedProductStoreId, "selectedProductStoreId", context);
  assertStringField(response.selectedIdentifierEnumId, "selectedIdentifierEnumId", context);
  if(typeof response.syncJobId !== "undefined") {assertStringField(response.syncJobId, "syncJobId", context);}
  if(typeof response.completed !== "undefined") {assertBooleanField(response.completed, "completed", context);}

  return response as ShopifyProductSyncSetupState;
}



function getRequiredCount(payload: any, key: string, context: string): number {
  const value = payload?.[key]?.count ?? payload?.response?.[key]?.count ?? payload?.data?.[key]?.count;
  if(typeof value === "undefined" || value === null || Number.isNaN(Number(value))) {
    throw new Error(`${context} response is missing ${key}.count.`);
  }

  return Number(value);
}

function escapeGraphqlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
}

function getTimestampValue(value: any): number {
  return parseDateTimeValue(value)?.toMillis() || 0;
}

function getTimestampDate(value: any): string | undefined {
  return parseDateTimeValue(value)?.toISO() || undefined;
}

function getEntityValueList(response: any, context: string): any[] {
  if(Array.isArray(response?.entityValueList)) {return response.entityValueList;}
  if(response?.entityValueListCount != null && Number(response.entityValueListCount) === 0) {return [];}
  throw new Error(`${context} response must include array entityValueList.`);
}

function resolveSystemMessageRemoteId(payload: any): string {
  if(typeof payload === "string") {return payload;}

  return payload.systemMessageRemoteId ||
    payload.shop?.systemMessageRemoteId ||
    payload.shopId ||
    "";
}

/**
 * Shop → its remotes. Delegates to the shared rule in `@/utils/systemMessage`, which the sync
 * WORKER also uses — the match must not exist twice, because a drift between the two would mean the
 * screen and the poller disagree about which remote a shop owns.
 */
function getShopRemoteCandidates(systemMessageRemoteList: any[], payload: any) {
  return shopRemoteCandidates(systemMessageRemoteList as any[], {
    shopId: String(payload.shopId || payload.shop?.shopId || ""),
    shopifyShopId: String(payload.shopifyShopId || payload.shop?.shopifyShopId || ""),
  }) as any[];
}

const sortShopRemoteCandidates = (candidates: any[]) => sortRemotesByAccess(candidates as any[]) as any[];

function hasShopifyWriteAccess(accessScopeEnumId: string) {
  const normalizedScope = String(accessScopeEnumId || "").trim().toUpperCase();

  return normalizedScope === SHOPIFY_READ_WRITE_ACCESS_SCOPE_ENUM_ID;
}

function getShopifyAccessStateFromCandidate(candidate: any): ShopifyProductSyncAccessState {
  const accessScopeEnumId = String(candidate?.accessScopeEnumId || "").trim();
  const hasWriteAccess = hasShopifyWriteAccess(accessScopeEnumId);

  if(!candidate?.systemMessageRemoteId) {
    return {
      systemMessageRemoteId: "",
      accessScopeEnumId: "",
      hasWriteAccess: false,
      status: "unavailable",
      label: "Unavailable"
    };
  }

  return {
    systemMessageRemoteId: String(candidate.systemMessageRemoteId || "").trim(),
    accessScopeEnumId,
    hasWriteAccess,
    status: hasWriteAccess ? "write" : (
      accessScopeEnumId === SHOPIFY_LEGACY_READ_WRITE_ACCESS_SCOPE_ENUM_ID ? "update-required"
        : accessScopeEnumId === SHOPIFY_NO_ACCESS_SCOPE_ENUM_ID ? "unavailable" : "read-only"
    ),
    label: hasWriteAccess ? "Write access" : (
      accessScopeEnumId === SHOPIFY_LEGACY_READ_WRITE_ACCESS_SCOPE_ENUM_ID ? "Update required"
        : accessScopeEnumId === SHOPIFY_NO_ACCESS_SCOPE_ENUM_ID ? "Unavailable" : "Read only"
    )
  };
}

/** A shop's remotes out of a remote list, best access first. Screens pass their live remote rows. */
export function shopRemoteCandidatesFor(remotes: any[], payload: any) {
  return sortShopRemoteCandidates(getShopRemoteCandidates(remotes, payload));
}

/** The Shopify access a shop has, from its best remote — "unavailable" while it has none. */
export function shopifyAccessStateFor(remotes: any[], payload: any): ShopifyProductSyncAccessState {
  const [candidate] = shopRemoteCandidatesFor(remotes, payload);
  if(!candidate) {
    return {
      systemMessageRemoteId: "",
      accessScopeEnumId: "",
      hasWriteAccess: false,
      status: "unavailable",
      label: "Unavailable"
    };
  }

  return getShopifyAccessStateFromCandidate(candidate);
}

/**
 * The remote a shop's product sync runs on: the first candidate with product-sync history on the
 * server. `remotes` is the caller's live remote rows.
 */
export const fetchShopSystemMessageRemoteId = async (payload: any): Promise<any> => {
  const shopifyShopId = payload.shopifyShopId || payload.shop?.shopifyShopId;
  if(!shopifyShopId) {
    throw new Error("Shopify shop id is required to resolve SystemMessageRemote.remoteId.");
  }

  const candidates = shopRemoteCandidatesFor(Array.isArray(payload.remotes) ? payload.remotes : [], payload);
  if(!candidates.length) {
    throw new Error(`No SystemMessageRemote found with remoteId ${shopifyShopId}.`);
  }

  if(payload.returnAllSystemMessageRemoteIds) {
    return candidates
      .map((candidate: any) => String(candidate.systemMessageRemoteId || "").trim())
      .filter((systemMessageRemoteId: string, index: number, list: string[]) => {
        return systemMessageRemoteId && list.indexOf(systemMessageRemoteId) === index;
      });
  }

  // Extract unique remote IDs from candidates
  const remoteIds = candidates
    .map((candidate: any) => candidate.systemMessageRemoteId)
    .filter((id: string, index: number, self: any[]) => id && self.indexOf(id) === index);

  if(!remoteIds.length) {return candidates[0]?.systemMessageRemoteId;}

  const remoteChecks = await Promise.all(remoteIds.map(async (systemMessageRemoteId: string) => {
    try {
      const response = await requestBackend<SystemMessagesResponse>({
        url: "admin/systemMessages",
        method: "get",
        params: {
          systemMessageTypeId: PRODUCT_UPDATE_SYNC_MESSAGE_TYPE_ID,
          systemMessageRemoteId,
          pageSize: 1
        }
      });

      const matchesRemote = response?.systemMessages?.some((message: any) =>
        String(message?.systemMessageRemoteId || "") === systemMessageRemoteId);

      return matchesRemote ? systemMessageRemoteId : "";
    } catch (error) {
      logger.warn(`Failed to check product-sync history for remote ${systemMessageRemoteId}`, error);

      return "";
    }
  }));

  // `Promise.all` preserves candidate order, so access-priority remains deterministic.
  const firstValid = remoteChecks.find(Boolean);
  if(firstValid) {return firstValid;}

  return candidates[0].systemMessageRemoteId;
};


const getSystemMessageRank = (systemMessage: any) => {
  const statusId = String(systemMessage?.statusId || "").toLowerCase();
  const logStatusId = String(systemMessage?.logStatusId || "");
  const logId = systemMessage?.logId;
  const logState = logId
    ? dataManagerLogState(logStatusId, {
      total: Number(systemMessage?.totalRecordCount || 0),
      success: Number(systemMessage?.successRecordCount || 0),
      failed: Number(systemMessage?.failedRecordCount || 0),
    })
    : undefined;

  // Terminal status:
  // 1. mdm logId is present AND its canonical DataManager status is terminal
  // 2. mdm logId is NOT present AND statusId is SmsgConsumed (handles empty Shopify runs)
  const isTerminal = (logId && (logState === "completed" || logState === "partial" || logState === "failed")) ||
                     (!logId && (statusId === "smsgconsumed" || statusId === "consumed"));

  if(isTerminal) {
    return 1;
  }

  // Any other case is considered "In Progress" and gets a higher rank (>= 2)
  if(logState === "active") {return 5;}
  if(logState === "pending" || statusId === "smsgconsumed" || statusId === "consumed") {return 4.5;}
  if(statusId === "smsgreceived") {return 3.5;}
  if(statusId === "msgsent" || statusId === "smsgsent" || statusId === "sent") {return 3;}
  if(statusId === "msgproduced" || statusId === "smsgproduced" || statusId === "produced") {return 2.5;}

  // Default for any unknown in-progress status
  return 0;
};

function getLatestSystemMessage(systemMessages: any[]) {
  return systemMessages.reduce((latest: any, current: any) => {
    if(!latest) {return current;}

    const latestRank = getSystemMessageRank(latest);
    const currentRank = getSystemMessageRank(current);

    if(currentRank > latestRank) {
      return current;
    }
    if(currentRank < latestRank) {
      return latest;
    }

    const currentTimestamp = getTimestampValue(current.lastUpdatedStamp);
    const latestTimestamp = getTimestampValue(latest.lastUpdatedStamp);

    if(currentTimestamp > latestTimestamp) {
      return current;
    }

    return latest;
  }, undefined);
}

/** A pin outside the local window must prove membership through the same scoped data document. */
export function useSelectedProductSyncMessage(
  shopId: () => string, pinnedId: ComputedRef<string | undefined>, messages: () => ProductSyncRunSummaryRow[],
) {
  const cached = computed(() => pinnedId.value !== undefined
    ? messages().find(row => String(row.systemMessageId) === pinnedId.value)
    : messages()[0]);
  const historical = ref<ProductSyncRunSummaryRow>();
  const resolving = ref(false);
  watch([shopId, pinnedId, () => Boolean(cached.value)], async ([shop, id, found], _, onCleanup) => {
    let current = true;
    onCleanup(() => { current = false; });
    historical.value = undefined;
    resolving.value = Boolean(shop && id && !found);
    if (!resolving.value) return;
    try {
      const rows = await fetchServerProductSyncMessages(shop, 1, id);
      if (current) historical.value = rows.find(row => String(row.systemMessageId) === id &&
        String(row.remoteInternalId) === shop && row.systemMessageTypeId === PRODUCT_UPDATE_SYNC_MESSAGE_TYPE_ID);
    } catch (error) {
      logger.error("Failed to resolve the requested product sync run", error);
    } finally {
      if (current) resolving.value = false;
    }
  }, { immediate: true, flush: "sync" });
  return { selectedMessage: computed(() => cached.value ?? historical.value), resolving };
}

/**
 * This shop's product-sync messages as the server's history document joins them, newest first.
 *
 * Only for what the live spine cannot answer yet: its rows land per shop, so mid-hydration a table
 * holding OTHER shops' runs is "loaded" while this shop's are not. Observed live on a cold profile —
 * a shop with months of sync history read as never synced and dropped into the first-time wizard.
 * So an empty spine is confirmed here, which costs a request only for shops that truly have no runs.
 */
async function fetchServerProductSyncMessages(shopId: string, pageSize: number, systemMessageId?: string): Promise<any[]> {
  if(!shopId) {
    throw new Error("Shop ID is required to find product update sync system messages.");
  }

  return getEntityValueList(
    await requestBackend<any>({
      url: "oms/dataDocumentView",
      method: "post",
      data: {
        dataDocumentId: "SYSTEM_MESSAGE_DATA_MANAGER_LOG",
        customParametersMap: {
          systemMessageTypeId: PRODUCT_UPDATE_SYNC_MESSAGE_TYPE_ID,
          remoteInternalId: shopId,
          ...(systemMessageId && { systemMessageId }),
          remoteInternalIdType: "HOTWAX_SHOP_ID",
          orderByField: "-lastUpdatedStamp"
        },
        pageSize,
        pageIndex: 0
      }
    }),
    "Product sync system message history",
  );
}

/**
 * When this shop last synced products: the caller's live date, else the server's.
 *
 * Counting with no date counts every product in the shop, so an empty live date — the last import
 * outside the stored window, or not stored yet — is confirmed with the server first.
 */
async function resolveLastSyncedAt(payload: any) {
  const live = payload.lastSyncedAt || payload.syncRunState?.lastSyncedAt;
  if(live) {return live;}

  const messages = await fetchServerProductSyncMessages(String(payload.shopId || payload.shop?.shopId || ""), 100);
  const consumed = messages.filter((systemMessage: any) =>
    CONSUMED_STATUSES.has(String(systemMessage.statusId || "").toLowerCase()) && systemMessage.logId);

  return getTimestampDate(getLatestSystemMessage(consumed)?.initDate);
}

export const fetchLiveCatalogCounts = async (payload: any): Promise<ShopifyProductSyncReviewStats> => {
  const systemMessageRemoteId = resolveSystemMessageRemoteId(payload);
  if(!systemMessageRemoteId) {
    throw new Error("Shopify systemMessageRemoteId is required to fetch live catalog counts.");
  }

  const response = await requestBackend<ShopifyGraphqlResponse>({
    url: "shopify/graphql",
    method: "post",
    data: {
      systemMessageRemoteId,
      queryText: LIVE_CATALOG_COUNTS_QUERY
    }
  });

  const graphQlPayload = response?.response || response?.data || response;
  if(response?.errors?.length || graphQlPayload?.errors?.length) {
    throw new Error(`Shopify live catalog count query returned errors: ${JSON.stringify(response?.errors || graphQlPayload.errors)}`);
  }

  return {
    shopifyProductCount: getRequiredCount(graphQlPayload, "productsCount", "Shopify live catalog count query"),
    shopifyVariantCount: getRequiredCount(graphQlPayload, "productVariantsCount", "Shopify live catalog count query"),
    linkedShopCount: payload.linkedShopCount || 0,
    loaded: true
  };
};

export const fetchRunningBulkOperation = async (payload: any): Promise<ShopifyRunningBulkOperation | null> => {
  const systemMessageRemoteId = resolveSystemMessageRemoteId(payload);
  if(!systemMessageRemoteId) {
    throw new Error("Shopify systemMessageRemoteId is required to fetch running bulk operations.");
  }

  const response = await requestBackend<ShopifyGraphqlResponse>({
    url: "shopify/graphql",
    method: "post",
    data: {
      systemMessageRemoteId,
      queryText: RUNNING_BULK_OPERATIONS_QUERY
    }
  });

  const graphQlPayload = response?.response || response?.data || response;
  if(response?.errors?.length || graphQlPayload?.errors?.length) {
    throw new Error(`Shopify running bulk operation query returned errors: ${JSON.stringify(response?.errors || graphQlPayload.errors)}`);
  }

  const runningOperation = graphQlPayload?.bulkOperations?.nodes?.[0];
  if(!runningOperation) {return null;}

  return {
    id: runningOperation.id,
    status: runningOperation.status,
    type: runningOperation.type,
    createdAt: runningOperation.createdAt,
    objectCount: Number(runningOperation.objectCount || 0)
  }
}

/**
 * The wizard's starting point. `syncRunState` and `shopifyAccessState` are the page's live reads,
 * taken once its tables have loaded; a shop with no stored runs is confirmed with the server before
 * it is treated as never synced.
 */
export const fetchSetupState = async (payload: any): Promise<ShopifyProductSyncSetupState> => {
  const shopifyAccessState: ShopifyProductSyncAccessState = payload.shopifyAccessState ?? {
    systemMessageRemoteId: "",
    accessScopeEnumId: "",
    hasWriteAccess: false,
    status: "unavailable",
    label: "Unavailable"
  };
  const hasLinkedOmsProducts = !!payload.syncRunState?.latestSystemMessage ||
    (await fetchServerProductSyncMessages(String(payload.shopId || payload.shop?.shopId || ""), 1)).length > 0;

  return validateSetupState({
    hasLinkedOmsProducts,
    shopifyAccessState,
    productStoreLocked: hasLinkedOmsProducts,
    identifierLocked: hasLinkedOmsProducts,
    selectedProductStoreId: payload.shop?.productStoreId || payload.productStore?.productStoreId || "",
    selectedIdentifierEnumId: payload.productStore?.productIdentifierEnumId || ""
  });
};

export const fetchShopifyShopProductCount = async (payload: any): Promise<ShopifyShopProductCount> => {
  const systemMessageRemoteId = resolveSystemMessageRemoteId(payload);
  if(!systemMessageRemoteId) {
    throw new Error("Shopify systemMessageRemoteId is required to fetch unsynced product update counts.");
  }

  const lastSyncedAt = await resolveLastSyncedAt(payload);
  const response = await requestBackend<ShopifyGraphqlResponse>({
    url: "shopify/graphql",
    method: "post",
    data: {
      systemMessageRemoteId,
      queryText: buildProductUpdatesCountQuery(lastSyncedAt)
    }
  });

  const graphQlPayload = response?.response || response?.data || response;
  if(response?.errors?.length || graphQlPayload?.errors?.length) {
    throw new Error(`Shopify unsynced product update count query returned errors: ${JSON.stringify(response?.errors || graphQlPayload.errors)}`);
  }

  return {
    count: getRequiredCount(graphQlPayload, "productsCount", "Shopify unsynced product update count query"),
    ...(graphQlPayload?.productsCount?.precision === "AT_LEAST" && { atLeast: true }),
    lastSyncedAt
  };
}

export const fetchUnsyncedProductUpdates = async (payload: any): Promise<ShopifyUnsyncedProductUpdate[]> => {
  const systemMessageRemoteId = resolveSystemMessageRemoteId(payload);
  if(!systemMessageRemoteId) {
    throw new Error("Shopify systemMessageRemoteId is required to fetch unsynced product updates.");
  }

  const lastSyncedAt = await resolveLastSyncedAt(payload);
  const response = await requestBackend<ShopifyGraphqlResponse>({
    url: "shopify/graphql",
    method: "post",
    data: {
      systemMessageRemoteId,
      queryText: buildProductUpdatesListQuery(lastSyncedAt, payload.pageSize || 100)
    }
  });

  const graphQlPayload = response?.response || response?.data || response;
  if(response?.errors?.length || graphQlPayload?.errors?.length) {
    throw new Error(`Shopify unsynced product update list query returned errors: ${JSON.stringify(response?.errors || graphQlPayload.errors)}`);
  }
  if(!Array.isArray(graphQlPayload?.products?.nodes)) {
    throw new Error("Shopify unsynced product update list query response is missing products.nodes.");
  }

  return graphQlPayload.products.nodes.map((product: any) => ({
    id: product.id,
    legacyResourceId: String(product.legacyResourceId || ""),
    title: product.title,
    handle: product.handle,
    updatedAt: product.updatedAt,
    vendor: product.vendor,
    productType: product.productType,
    status: product.status,
    totalInventory: product.totalInventory,
    imageUrl: product.featuredMedia?.image?.url,
    imageAltText: product.featuredMedia?.image?.altText,
    variantsCount: Number(product.variantsCount?.count || 0)
  }));
};

export const fetchRecentlyUpdatedShopifyProducts = async (payload: any): Promise<ShopifyProductSyncProductSearchState> => {
  const systemMessageRemoteId = resolveSystemMessageRemoteId(payload);
  if(!systemMessageRemoteId) {
    throw new Error("Shopify systemMessageRemoteId is required to fetch recently updated products.");
  }

  const response = await requestBackend<ShopifyGraphqlResponse>({
    url: "shopify/graphql",
    method: "post",
    data: {
      systemMessageRemoteId,
      queryText: buildProductUpdatesListQuery(undefined, payload.pageSize || 15)
    }
  }, "Shopify recently updated products query");

  const graphQlPayload = response?.response || response?.data || response;
  if(response?.errors?.length || graphQlPayload?.errors?.length) {
    throw new Error(`Shopify recently updated products query returned errors: ${JSON.stringify(response?.errors || graphQlPayload.errors)}`);
  }
  if(!Array.isArray(graphQlPayload?.products?.nodes)) {
    throw new Error("Shopify recently updated products query response is missing products.nodes.");
  }

  return {
    products: graphQlPayload.products.nodes.map((product: any) => mapShopifyProductNode(product)),
    hasNextPage: false,
    endCursor: ""
  };
};

export const searchShopifyProducts = async (payload: any): Promise<ShopifyProductSyncProductSearchState> => {
  const systemMessageRemoteId = resolveSystemMessageRemoteId(payload);
  if(!systemMessageRemoteId) {
    throw new Error("Shopify systemMessageRemoteId is required to search products.");
  }

  const queryString = String(payload.queryString || "").trim();
  if(!queryString) {
    return {
      products: [],
      hasNextPage: false,
      endCursor: ""
    };
  }

  const exactProductGid = !payload.after ? getExactShopifyProductGid(queryString) : "";
  if(exactProductGid) {
    const response = await requestBackend<ShopifyGraphqlResponse>({
      url: "shopify/graphql",
      method: "post",
      data: {
        systemMessageRemoteId,
        queryText: buildProductByIdQuery(exactProductGid)
      }
    }, "Shopify product ID lookup query");

    const graphQlPayload = response?.response || response?.data || response;
    if(response?.errors?.length || graphQlPayload?.errors?.length) {
      throw new Error(`Shopify product ID lookup query returned errors: ${JSON.stringify(response?.errors || graphQlPayload.errors)}`);
    }
    const productNode = graphQlPayload?.product || graphQlPayload?.data?.product || graphQlPayload?.response?.product || graphQlPayload?.response?.data?.product;
    if(productNode) {
      return {
        products: [mapShopifyProductNode(productNode)],
        hasNextPage: false,
        endCursor: ""
      };
    }
  }

  const searchQueryString = exactProductGid ? `id:${getShopifyProductLegacyId(exactProductGid)}` : queryString;
  const response = await requestBackend<ShopifyGraphqlResponse>({
    url: "shopify/graphql",
    method: "post",
    data: {
      systemMessageRemoteId,
      queryText: buildProductSearchQuery(searchQueryString, payload.pageSize || 20, payload.after)
    }
  }, "Shopify product search query");

  const graphQlPayload = response?.response || response?.data || response;
  if(response?.errors?.length || graphQlPayload?.errors?.length) {
    throw new Error(`Shopify product search query returned errors: ${JSON.stringify(response?.errors || graphQlPayload.errors)}`);
  }
  if(!Array.isArray(graphQlPayload?.products?.edges)) {
    throw new Error("Shopify product search query response is missing products.edges.");
  }

  return {
    products: graphQlPayload.products.edges.map((edge: any) => {
      return mapShopifyProductNode(edge.node || {}, edge.cursor);
    }),
    hasNextPage: !!graphQlPayload.products.pageInfo?.hasNextPage,
    endCursor: graphQlPayload.products.pageInfo?.endCursor || ""
  };
};

export const syncShopifyProductsOnDemand = async (payload: any): Promise<ShopifyProductSyncOnDemandResult> => {
  if(!payload.shopId) {
    throw new Error("Shopify shop id is required to sync products on demand.");
  }
  if(!payload.shopifyProductId) {
    throw new Error("Shopify product id is required to sync products on demand.");
  }

  const data: any = {
    shopId: payload.shopId,
    shopifyProductId: payload.shopifyProductId
  };
  if(payload.namespace) {data.namespace = payload.namespace;}
  if(payload.additionalParameters) {data.additionalParameters = payload.additionalParameters;}

  return requestBackend<ShopifyProductSyncOnDemandResult>({
    url: "sob/shopify/syncShopifyProductsOnDemand",
    method: "post",
    data
  }, "Shopify product sync on demand endpoint");
};

export const syncShopifyProducts = async (payload: any): Promise<ShopifyProductSyncOnDemandResult> => {
  if(!payload.shopId) {
    throw new Error("Shopify shop id is required to sync products.");
  }

  const data: any = {
    shopId: payload.shopId,
    includeAll: payload.includeAll || false
  };

  if(payload.fromDate) {data.fromDate = payload.fromDate;}
  if(payload.thruDate) {data.thruDate = payload.thruDate;}
  if(payload.namespace) {data.namespace = payload.namespace;}
  if(payload.filterQuery) {data.filterQuery = payload.filterQuery;}

  return requestBackend<ShopifyProductSyncOnDemandResult>({
    url: "shopify/products/sync",
    method: "post",
    data
  }, "Shopify product sync endpoint");
};

export const cancelSystemMessage = async (systemMessageId: string): Promise<ShopifyProductSyncActionResult> => {
  if(!String(systemMessageId || "").trim()) {
    throw new Error("System message id is required to cancel a Shopify product sync message.");
  }

  return requestBackend<ShopifyProductSyncActionResult>({
    url: `admin/systemMessages/${encodeURIComponent(systemMessageId)}`,
    method: "put",
    data: {
      systemMessageId,
      statusId: "SmsgCancelled"
    }
  }, "System message status update endpoint");
};
;

export const fetchReviewStats = async (payload: any): Promise<ShopifyProductSyncReviewStats> => {
  const stats = await fetchLiveCatalogCounts(payload);

  try {
    const omsProductResp = await requestBackend<any>({
      url: "oms/dataDocumentView",
      method: "post",
      data: {
        dataDocumentId: "PRODUCT_STORE_PRODUCT",
        pageIndex: 0,
        pageSize: 1,
        customParametersMap: {
          productStoreId: payload.productStoreId,
          isVirtual: "Y"
        },
        fieldsToSelect: "productCount,productStoreId"
      }
    });

    const omsVariantResp = await requestBackend<any>({
      url: "oms/dataDocumentView",
      method: "post",
      data: {
        dataDocumentId: "PRODUCT_STORE_PRODUCT",
        pageIndex: 0,
        pageSize: 1,
        customParametersMap: {
          productStoreId: payload.productStoreId,
          isVariant: "Y"
        },
        fieldsToSelect: "productCount,productStoreId"
      }
    });

    logger.info("Oms product and variant counts", { omsProductResp, omsVariantResp });

    stats.omsProductCount = omsProductResp?.entityValueList?.[0]?.productCount || 0;
    stats.omsVariantCount = omsVariantResp?.entityValueList?.[0]?.productCount || 0;
  } catch (error) {
    logger.warn("Failed to fetch OMS counts using dataDocumentView", error);
  }

  return stats;
};

export const fetchPreflight = async (payload: any): Promise<any[]> => {
  const { systemMessageRemoteId, productStoreId, productIdentifierEnumId } = payload;

  try {
    const shopifyResp = await api({
      url: "shopify/graphql",
      method: "post",
      data: {
        systemMessageRemoteId,
        queryText: `
          query WizardVariantSample($first: Int!) {
            productVariants(first: $first) {
              nodes {
                id
                sku
                barcode
                legacyResourceId
              }
            }
          }
        `,
        variables: { first: 10 }
      }
    }) as any;

    const graphQlPayload = shopifyResp?.data;
    const shopifyVariants = graphQlPayload?.response?.productVariants?.nodes || [];
    if(shopifyVariants.length === 0) {return [];}

    const shopifyVariantIds = shopifyVariants.map((v: any) => v.legacyResourceId);

    const omsResp = await api({
      url: "oms/dataDocumentView",
      method: "post",
      data: {
        dataDocumentId: "PRODUCT_STORE_PRODUCT",
        customParametersMap: {
          productStoreId,
          shopifyProductId: shopifyVariantIds
        },
        fieldsToSelect: "shopifyProductId,internalName"
      }
    }) as any;

    const omsProducts = omsResp?.data?.entityValueList || [];

    return shopifyVariants.map((v: any) => {
      const omsProduct = omsProducts.find((p: any) => p.shopifyProductId === v.legacyResourceId);

      let shopifyValue = "";
      switch (productIdentifierEnumId) {
        case "SHOPIFY_PRODUCT_SKU":
          shopifyValue = v.sku;
          break;
        case "SHOPIFY_BARCODE":
          shopifyValue = v.barcode;
          break;
        case "SHOPIFY_PRODUCT_ID":
          shopifyValue = v.legacyResourceId;
          break;
      }

      return {
        shopifyVariantId: v.id,
        shopifyProductId: v.legacyResourceId,
        shopifyValue,
        omsValue: omsProduct ? omsProduct.internalName : null,
        isMatched: omsProduct ? (omsProduct.internalName === shopifyValue) : false
      };
    });
  } catch (error) {
    logger.error("Failed to fetch preflight data", error);
    throw error;
  }
};


export const fetchSyncJobConfig = async (payload: any): Promise<{ isConfigured: boolean; jobName: string }> => {
  const shopId = payload.shopId;

  try {
    const resp = await api({
      url: "oms/dataDocumentView",
      method: "post",
      data: {
        dataDocumentId: "SERVICE_JOB_PARAMETER",
        pageIndex: 0,
        pageSize: 1,
        customParametersMap: {
          parameterName: "shopId",
          parameterValue: shopId,
          parentJobName: "sync_ShopifyProductUpdates"
        }
      }
    }) as any;

    const entityValueList = resp?.data?.entityValueList || [];
    if(entityValueList.length > 0) {
      return { isConfigured: true, jobName: entityValueList[0].jobName };
    }
  } catch (error) {
    logger.warn("Failed to fetch sync job config using dataDocumentView", error);
  }

  return { isConfigured: false, jobName: "" };
};


// `configureSyncJob` from the store is NOT ported here: `configureProductSyncJob` (section 2)
// already replaces it and additionally refreshes the cached `serviceJob` row, which the store version
// did not — without that the new job stays invisible to every cached read until the next login.


export const fetchWebhookSubscriptions = async (payload: any): Promise<any> => {
  const response = await requestBackend<any>({
    url: "shopify/webhook-subscription",
    method: "get",
    params: {
      systemMessageRemoteId: payload.systemMessageRemoteId,
      queryParams: {
        topics: payload.topic
      }
    }
  });

  return response?.webhookList || [];
}

export const subscribeWebhook = async (payload: any): Promise<any> => {
  return await requestBackend<any>({
    url: "shopify/webhook-subscription",
    method: "post",
    data: {
      systemMessageRemoteId: payload.systemMessageRemoteId,
      topic: payload.topic
    }
  });
};

export const unsubscribeWebhook = async (payload: any): Promise<any> => {
  return await requestBackend<any>({
    url: "shopify/webhook-subscription",
    method: "delete",
    data: {
      systemMessageRemoteId: payload.systemMessageRemoteId,
      webhookSubscriptionId: payload.webhookSubscriptionId
    }
  });
};

/** Explicit live check for one item at its exact Shopify location. */
export async function fetchCurrentShopifyInventory(payload: {systemMessageRemoteId: string; inventoryItemId: string; locationId: string}) {
  if (!payload.systemMessageRemoteId) throw new Error("Shopify connection is unavailable.");
  const itemId = inventoryGid(payload.inventoryItemId, "InventoryItem");
  const locationId = inventoryGid(payload.locationId, "Location");
  const response = await requestBackend<any>({url: "shopify/graphql", method: "post", data: {
    systemMessageRemoteId: payload.systemMessageRemoteId,
    queryText: INVENTORY_AT_LOCATION_QUERY, variables: {itemId, locationId},
  }});
  return parseInventorySnapshot(response, itemId, locationId);
}

/** Live read of every product and variant metafield definition on the shop; Shopify owns these, so nothing caches them. */
export async function fetchShopifyMetafieldDefinitions(systemMessageRemoteId: string): Promise<ShopifyMetafieldDefinition[]> {
  if (!systemMessageRemoteId) throw new Error("Shopify connection is unavailable.");
  const byOwner = await Promise.all(SHOPIFY_METAFIELD_OWNER_TYPES.map(async (ownerType) => {
    const definitions: ShopifyMetafieldDefinition[] = [];
    const cursors = new Set<string>();
    let after: string | null = null;
    do {
      const response = await requestBackend<any>({url: "shopify/graphql", method: "post", data: {
        systemMessageRemoteId, queryText: METAFIELD_DEFINITIONS_QUERY, variables: {ownerType, after},
      }}, "Shopify metafield definition lookup");
      const page = parseMetafieldDefinitionsPage(response, ownerType);
      definitions.push(...page.definitions);
      after = page.endCursor;
      if (after && cursors.has(after)) throw new Error("Shopify metafield definition pagination did not advance.");
      if (after) cursors.add(after);
    } while (after);
    return definitions;
  }));
  return byOwner.flat();
}

/** Rebuild one mapped OMS product's local search document; does not write Shopify. */
export async function refreshMappedProductSearchIndex(productId: string) {
  if (!productId?.trim()) throw new Error(translate('OMS product ID is required'));
  const response: any = await api({url: 'oms/search/index/product', method: 'post', data: {productId, indexVariants: false}});
  if (!response || response.data == null || commonUtil.hasError(response)) {
    throw new Error(translate('Search index refresh was not confirmed'));
  }
}

export interface ShopifyProductMappingChoice {
  productId: string;
  variantId: string;
  inventoryItemId: string;
  title?: string;
  variantTitle?: string;
  sku?: string;
  barcode?: string;
  status?: string;
  shopifyProductId?: string;
  imageUrl?: string;
  /** The Online Store is the one sales channel the app token can read; other channels need read_publications. */
  onlineStorePublished?: boolean;
  available: boolean;
}

/** One mapped variant's recent Shopify orders. */
export interface VariantOrderActivity {
  orders: number;
  units: number;
  lastOrderAt?: string;
  /** Order count per Shopify `sourceName` (web, pos, shopify_draft_order, or an app's id). */
  channels: Record<string, number>;
  /** More orders exist than were read; `orders` is a lower bound. */
  capped: boolean;
}

/** Current shop-scoped mappings, independent of a historical staging diagnostic. */
const fetchTransferProductMappings = async (shopId: string, productId: string): Promise<ShopifyProductMappingChoice[]> => {
  if(!shopId || !productId) {throw new Error(translate("Shop and OMS product are required."));}
  const mappings: ShopifyProductMappingChoice[] = [];
  for(let pageIndex = 0; ; pageIndex++) {
    const page = await requestBackend<any>({
      url: `sob/products/${encodeURIComponent(productId)}/shopifyShopProducts`, method: "GET",
      params: { shopId, pageIndex, pageSize: 100, fieldsToSelect: "shopId,productId,shopifyProductId,shopifyInventoryItemId" },
    });
    if(!Array.isArray(page) || page.some(row => String(row.shopId) !== shopId || String(row.productId) !== productId)) {
      throw new Error(translate("Current product mappings could not be verified."));
    }
    mappings.push(...page.map(row => ({ productId, variantId: String(row.shopifyProductId), inventoryItemId: String(row.shopifyInventoryItemId || ""), available: false })));
    if(page.length < 100) {break;}
  }

  return mappings;
};

/** Resolve the actual variants; Solr's OMS name cannot distinguish duplicate Shopify mappings. */
const fetchTransferMappingChoices = async (shopId: string, productId: string): Promise<ShopifyProductMappingChoice[]> => {
  const mappings = await fetchTransferProductMappings(shopId, productId);
  for(let offset = 0; offset < mappings.length; offset += 100) {
    const batch = mappings.slice(offset, offset + 100);
    const result = await requestBackend<any>({ url: "shopify/graphql", method: "POST", data: {
      shopId,
      queryText: "query TransferMappingChoices($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id title sku barcode image { url } inventoryItem { id } product { id title status onlineStoreUrl } } } }",
      variables: { ids: batch.map(row => `gid://shopify/ProductVariant/${row.variantId}`) },
    } });
    if((result.statusCode && result.statusCode !== 200) || result.graphqlErrors?.length || result.response?.errors?.length || !Array.isArray(result.response?.nodes)) {
      throw new Error(translate("Shopify variants could not be loaded. Recheck before changing mappings."));
    }
    for(const row of batch) {
      const variant = result.response.nodes.find((node: any) => node?.id === `gid://shopify/ProductVariant/${row.variantId}`);
      if(!variant) {continue;}
      Object.assign(row, { title: variant.product?.title, variantTitle: variant.title, sku: variant.sku, barcode: variant.barcode,
        status: variant.product?.status, shopifyProductId: variant.product?.id?.split("/").pop(), imageUrl: variant.image?.url,
        onlineStorePublished: Boolean(variant.product?.onlineStoreUrl),
        available: variant.inventoryItem?.id === `gid://shopify/InventoryItem/${row.inventoryItemId}` });
    }
  }

  return mappings;
};

const RECENT_ORDER_PAGES = 5;
const RECENT_ORDERS_QUERY = "query TransferMappingRecentOrders($query: String!, $after: String) { orders(first: 100, after: $after, sortKey: CREATED_AT, reverse: true, query: $query) { pageInfo { hasNextPage endCursor } nodes { id createdAt sourceName lineItems(first: 50) { pageInfo { hasNextPage endCursor } nodes { sku quantity variant { id } } } } } }";
const ORDER_LINE_ITEMS_QUERY = "query TransferMappingOrderLines($id: ID!, $after: String) { node(id: $id) { ... on Order { lineItems(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { sku quantity variant { id } } } } } }";

function assertShopifyRead(result: any, data: any) {
  if((result.statusCode && result.statusCode !== 200) || result.graphqlErrors?.length || result.response?.errors?.length || !data) {
    throw new Error(translate("Recent Shopify orders could not be loaded."));
  }
}

/** Every line item of one order: the first page came with the order search, the rest are paged here. */
async function allOrderLines(shopId: string, order: any): Promise<any[]> {
  const lines = [...(order.lineItems?.nodes ?? [])];
  let pageInfo = order.lineItems?.pageInfo;
  while(pageInfo?.hasNextPage) {
    const result: any = await requestBackend<any>({ url: "shopify/graphql", method: "POST", data: {
      shopId, queryText: ORDER_LINE_ITEMS_QUERY, variables: { id: order.id, after: pageInfo.endCursor },
    } });
    const page = result?.response?.node?.lineItems;
    assertShopifyRead(result, Array.isArray(page?.nodes) ? page : undefined);
    lines.push(...page.nodes);
    pageInfo = page.pageInfo;
  }

  return lines;
}

/**
 * Recent orders for each mapped variant, read from Shopify. Orders can only be searched by SKU, and
 * duplicate listings usually share one, so each order is credited to the variant on its line item.
 * Reads at most RECENT_ORDER_PAGES pages of 100 orders per SKU and marks the result capped beyond that.
 * A variant without a SKU cannot be searched, so it gets no entry: its activity is unknown, not zero.
 */
const fetchRecentVariantOrders = async (shopId: string, choices: ShopifyProductMappingChoice[], days = 30): Promise<Record<string, VariantOrderActivity>> => {
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const searchable = choices.filter(choice => choice.sku);
  const activity: Record<string, VariantOrderActivity> = Object.fromEntries(searchable.map(choice =>
    [choice.variantId, { orders: 0, units: 0, channels: {}, capped: false } as VariantOrderActivity]));
  const counted = new Set<string>();
  for(const sku of new Set(searchable.map(choice => choice.sku as string))) {
    let after: string | null = null;
    for(let page = 0; page < RECENT_ORDER_PAGES; page++) {
      const result: any = await requestBackend<any>({ url: "shopify/graphql", method: "POST", data: {
        shopId, queryText: RECENT_ORDERS_QUERY, variables: { query: `sku:${JSON.stringify(sku)} created_at:>=${since}`, after },
      } });
      const orders = result?.response?.orders;
      assertShopifyRead(result, Array.isArray(orders?.nodes) ? orders : undefined);
      for(const order of orders.nodes) {
        for(const line of await allOrderLines(shopId, order)) {
          const variantId = String(line.variant?.id ?? "").split("/").pop() as string;
          const entry = activity[variantId];
          if(line.sku !== sku || !entry) {continue;}
          entry.units += Number(line.quantity) || 0;
          // One order can carry the same variant on several lines; count the order once.
          if(counted.has(`${variantId}|${order.id}`)) {continue;}
          counted.add(`${variantId}|${order.id}`);
          entry.orders++;
          const channel = String(order.sourceName || "unknown");
          entry.channels[channel] = (entry.channels[channel] ?? 0) + 1;
          if(!entry.lastOrderAt || order.createdAt > entry.lastOrderAt) {entry.lastOrderAt = order.createdAt;}
        }
      }
      if(!orders.pageInfo?.hasNextPage) {break;}
      after = orders.pageInfo.endCursor;
      if(page === RECENT_ORDER_PAGES - 1) {
        searchable.filter(choice => choice.sku === sku).forEach(choice => { activity[choice.variantId].capped = true; });
      }
    }
  }

  return activity;
};

/** The OMS side of an unmapped product, read from the product itself; the search index may not have it. */
export interface OmsProductSummary {
  productId: string;
  name?: string;
  internalName?: string;
  productTypeId?: string;
  sku?: string;
  upc?: string;
  imageUrl?: string;
  createdDate?: number;
}

const fetchOmsProductSummary = async (productId: string): Promise<OmsProductSummary> => {
  const [product, identifications] = await Promise.all([
    requestBackend<any>({ url: `oms/products/${encodeURIComponent(productId)}`, method: "GET" }),
    requestBackend<any>({ url: `oms/products/${encodeURIComponent(productId)}/identifications`, method: "GET", params: { pageSize: 100 } }),
  ]);
  if(!product || String(product.productId) !== productId) {throw new Error(translate("The OMS product could not be loaded."));}
  const idValue = (type: string) => (Array.isArray(identifications) ? identifications : [])
    .find((row: any) => row.goodIdentificationTypeId === type && row.idValue)?.idValue as string | undefined;

  return {
    productId, name: product.productName, internalName: product.internalName, productTypeId: product.productTypeId,
    sku: idValue("SKU") || idValue("SHOPIFY_PROD_SKU"), upc: idValue("UPCA"),
    imageUrl: product.mainImageUrl || product.smallImageUrl, createdDate: product.createdDate,
  };
};

/** One Shopify variant offered as a mapping target, with the OMS products already mapped to it. */
export interface ShopifyVariantCandidate {
  variantId: string;
  inventoryItemId: string;
  shopifyProductId: string;
  title?: string;
  variantTitle?: string;
  sku?: string;
  barcode?: string;
  status?: string;
  imageUrl?: string;
  tracked: boolean;
  onlineStorePublished: boolean;
  /** OMS products already mapped to this variant in the shop's product store. */
  mappedProductIds: string[];
}

const VARIANT_SEARCH_QUERY = "query TransferMappingVariantSearch($query: String!) { productVariants(first: 20, query: $query) { nodes { id title sku barcode image { url } inventoryItem { id tracked } product { id title status onlineStoreUrl featuredMedia { preview { image { url } } } } } } }";

/**
 * Existing OMS mappings for these variants. PRODUCT_STORE_PRODUCT is the only reverse lookup by
 * Shopify variant, and it is scoped by product store rather than shop, so it can over-report in a
 * store with several shops. That only blocks a mapping, which is the safe direction.
 */
const fetchVariantMappings = async (productStoreId: string, variantIds: string[]): Promise<Map<string, string[]>> => {
  const byVariant = new Map<string, string[]>();
  if(!variantIds.length) {return byVariant;}
  const response: any = await requestBackend<any>({ url: "oms/dataDocumentView", method: "POST", data: {
    dataDocumentId: "PRODUCT_STORE_PRODUCT", pageIndex: 0, pageSize: 250,
    customParametersMap: { productStoreId, shopifyProductId: variantIds }, fieldsToSelect: "productId,shopifyProductId",
  } });
  if(!Array.isArray(response?.entityValueList)) {throw new Error(translate("Existing product mappings could not be checked."));}
  for(const row of response.entityValueList) {
    const variantId = String(row.shopifyProductId);
    byVariant.set(variantId, [...new Set([...(byVariant.get(variantId) ?? []), String(row.productId)])]);
  }

  return byVariant;
};

/** Search the shop's Shopify catalog for variants to map an OMS product to. */
const searchShopifyVariants = async (shopId: string, productStoreId: string, query: string): Promise<ShopifyVariantCandidate[]> => {
  if(!query.trim()) {return [];}
  const result: any = await requestBackend<any>({ url: "shopify/graphql", method: "POST", data: {
    shopId, queryText: VARIANT_SEARCH_QUERY, variables: { query: query.trim() },
  } });
  const nodes = result?.response?.productVariants?.nodes;
  if((result.statusCode && result.statusCode !== 200) || result.graphqlErrors?.length || result.response?.errors?.length || !Array.isArray(nodes)) {
    throw new Error(translate("Shopify could not be searched. Try again."));
  }
  const candidates: ShopifyVariantCandidate[] = nodes.filter(Boolean).map((node: any) => ({
    variantId: String(node.id).split("/").pop() as string,
    inventoryItemId: String(node.inventoryItem?.id ?? "").split("/").pop() as string,
    shopifyProductId: String(node.product?.id ?? "").split("/").pop() as string,
    title: node.product?.title, variantTitle: node.title, sku: node.sku, barcode: node.barcode, status: node.product?.status,
    imageUrl: node.image?.url || node.product?.featuredMedia?.preview?.image?.url,
    tracked: node.inventoryItem?.tracked === true, onlineStorePublished: Boolean(node.product?.onlineStoreUrl),
    mappedProductIds: [],
  }));
  const mappings = await fetchVariantMappings(productStoreId, candidates.map(row => row.variantId));
  candidates.forEach(row => { row.mappedProductIds = mappings.get(row.variantId) ?? []; });

  return candidates;
};

/**
 * Map an unmapped OMS product to one Shopify variant. The store endpoint upserts on
 * (shopId, shopifyProductId), so a variant already mapped to another OMS product would be silently
 * re-pointed; every precondition is re-read from the server immediately before the write.
 */
const addTransferProductMapping = async (shopId: string, productId: string, productStoreId: string, variantId: string) => {
  if((await fetchTransferProductMappings(shopId, productId)).length) {
    throw new Error(translate("This product was mapped since you opened this page. Recheck before changing it."));
  }
  if((await fetchVariantMappings(productStoreId, [variantId])).get(variantId)?.length) {
    throw new Error(translate("That Shopify variant is already mapped to another OMS product. Resolve that mapping first."));
  }
  const result: any = await requestBackend<any>({ url: "shopify/graphql", method: "POST", data: {
    shopId, queryText: "query TransferMappingVariant($id: ID!) { productVariant(id: $id) { id inventoryItem { id tracked } } }",
    variables: { id: `gid://shopify/ProductVariant/${variantId}` },
  } });
  const variant = result?.response?.productVariant;
  const inventoryItemId = String(variant?.inventoryItem?.id ?? "").split("/").pop();
  if(!variant || !inventoryItemId) {throw new Error(translate("That Shopify variant no longer exists. Search again."));}
  if(variant.inventoryItem?.tracked !== true) {
    throw new Error(translate("Shopify doesn't track inventory for that variant, so it can't be on a transfer. Turn on tracking in Shopify first."));
  }
  try {
    const response: any = await api({ url: `sob/products/${encodeURIComponent(productId)}/shopifyShopProducts`, method: "POST",
      data: { shopId, productId, shopifyProductId: variantId, shopifyInventoryItemId: inventoryItemId } });
    if(!response || response.data == null || commonUtil.hasError(response)) {throw new Error("Mapping creation was rejected");}
    const mappings = await fetchTransferProductMappings(shopId, productId);
    if(mappings.length !== 1 || mappings[0].variantId !== variantId || mappings[0].inventoryItemId !== inventoryItemId) {
      throw new Error("Unverified mapping change");
    }
  } catch {
    // A lost response may follow a committed write; never invite blind replay of this action.
    throw new Error(translate("The mapping could not be verified. Recheck the current mapping before trying again."));
  }
};

const mappingFingerprint = (rows: ShopifyProductMappingChoice[]): string => {
  return rows.map(row => `${row.productId}:${row.variantId}:${row.inventoryItemId}`).sort().join("|");
};

/** Explicit catalog repair. Recheck before writing and verify the retained mapping after writing. */
const keepTransferProductMapping = async (shopId: string, productId: string, keepVariantId: string, expected: ShopifyProductMappingChoice[]) => {
  const current = await fetchTransferMappingChoices(shopId, productId);
  if(mappingFingerprint(current) !== mappingFingerprint(expected) || !current.some(row => row.variantId === keepVariantId && row.available)) {
    throw new Error(translate("Mappings changed since you opened this page. Recheck and choose again."));
  }
  try {
    for(const row of current.filter(row => row.variantId !== keepVariantId)) {
      const response: any = await api({ url: `sob/products/${encodeURIComponent(productId)}/shopifyShopProducts`, method: "DELETE",
        params: { shopId, shopifyProductId: row.variantId } });
      if(!response || response.data == null || commonUtil.hasError(response)) {throw new Error("Mapping removal was rejected");}
    }
    const remaining = await fetchTransferProductMappings(shopId, productId);
    if(remaining.length !== 1 || remaining[0].variantId !== keepVariantId || remaining[0].inventoryItemId !== current.find(row => row.variantId === keepVariantId)?.inventoryItemId) {
      throw new Error("Unverified mapping change");
    }
  } catch {
    // A lost response may follow a committed delete; never invite blind replay of this action.
    throw new Error(translate("The mapping change could not be fully verified. Some mappings may have changed. Recheck the current mappings before trying again."));
  }
};

/** On-demand catalog evidence and explicit mapping corrections for transfer diagnostics. */
export function useTransferMappingResolution() {
  return {
    fetchChoices: fetchTransferMappingChoices, keepMapping: keepTransferProductMapping, fetchRecentOrders: fetchRecentVariantOrders,
    fetchOmsProduct: fetchOmsProductSummary, searchVariants: searchShopifyVariants, addMapping: addTransferProductMapping,
  };
}

/** Read every variant and its existing OMS mapping without re-running an import. */
export async function fetchProductMappings(payload: {productId: string; systemMessageRemoteId: string; productStoreId: string}) {
  const productId = getExactShopifyProductGid(payload.productId);
  if (!productId || !payload.systemMessageRemoteId || !payload.productStoreId) throw new Error('Product, Shopify connection and product store are required.');
  const result: any[] = [];
  let after: string | null = null;
  const cursors = new Set<string>();
  do {
    const response: any = await requestBackend<any>({url: 'shopify/graphql', method: 'post', data: {
      systemMessageRemoteId: payload.systemMessageRemoteId,
      queryText: `query ProductMappings($id: ID!, $after: String) { product(id: $id) { variants(first: 100, after: $after) { nodes { id legacyResourceId title sku inventoryItem { id tracked } } pageInfo { hasNextPage endCursor } } } }`,
      variables: {id: productId, after}
    }});
    const data: any = response?.response || response?.data || response;
    if (response?.errors?.length || data?.errors?.length) throw new Error('Shopify could not return product mappings.');
    const variants: any = data?.product?.variants;
    if (!Array.isArray(variants?.nodes)) throw new Error('Shopify product variants were not returned.');
    const ids = variants.nodes.map((v: any) => String(v.legacyResourceId));
    let mappings: any[] = [];
    if (ids.length) {
      let pageIndex = 0;
      let page: any[];
      do {
        const response: any = await requestBackend<any>({url: 'oms/dataDocumentView', method: 'post', data: {
          dataDocumentId: 'PRODUCT_STORE_PRODUCT', pageIndex, pageSize: 100,
          customParametersMap: {productStoreId: payload.productStoreId, shopifyProductId: ids},
          fieldsToSelect: 'productId,shopifyProductId,internalName'
        }});
        if (!Array.isArray(response?.entityValueList)) throw new Error('HotWax product mappings were not returned.');
        page = response.entityValueList;
        mappings.push(...page);
        pageIndex++;
      } while (page.length === 100);
    }
    result.push(...variants.nodes.map((v: any) => ({id: String(v.legacyResourceId), title: v.title, sku: v.sku,
      inventoryItemId: v.inventoryItem?.id?.split('/').pop(), tracked: v.inventoryItem?.tracked === true,
      mappings: mappings.filter(m => String(m.shopifyProductId) === String(v.legacyResourceId))
    })));
    if (!variants.pageInfo?.hasNextPage) break;
    after = variants.pageInfo.endCursor;
    if (!after || cursors.has(after)) throw new Error('Shopify variant pagination did not advance.');
    cursors.add(after);
  } while (after);
  return result;
}


/** Repair the retired reset importer only; never requeue an existing import. */
export async function repairInventoryResetImportConfig(): Promise<void> {
  const configId = "RESET_INV_CHANNEL";
  const expected = "co.hotwax.sob.product.InventoryServices.push#InventoryChannelInventory";
  const legacy = "co.hotwax.sob.product.InventoryServices.import#InventoryChannelInventory";
  const read = async () => {
    const response: any = await api({ url: `admin/dataManager/${configId}`, method: "GET" });
    if (commonUtil.hasError(response) || response?.data?.configId !== configId) {
      throw new Error(translate("Could not verify the reset import configuration."));
    }
    return response.data;
  };
  const current = await read();
  if (current.importServiceName === expected) return;
  if (current.importServiceName !== legacy) {
    throw new Error(translate("The reset importer has an unexpected configuration. Review it before changing it."));
  }
  const response: any = await api({
    url: `admin/dataManager/${configId}`, method: "PUT",
    data: { configId, importServiceName: expected },
  });
  if (commonUtil.hasError(response)) throw new Error(translate("The OMS rejected the reset importer update."));
  try {
    if ((await read()).importServiceName !== expected) throw new Error("not updated");
  } catch {
    throw new Error(translate("The update was submitted, but its saved value could not be verified. Check again before making another change."));
  }
}


/** Paged live history projection: current activation confirmations are not an append-only cache.
 * Fetch only on entry, filtering, pagination or explicit refresh; no competing polling loop.
 *
 * An entity resource, like the transfer-sync segments: rows come back as a bare array and the
 * unpaged total in `x-total-count`. `activationStatus` is a real column on the OMS view, so it is
 * both the filter value sent up and the status read back per row.
 */
export async function fetchProductFacilityActivations(shopId: string, params: {
  activationStatus: string; productId?: string; facilityId?: string; pageIndex: number; pageSize: number;
}): Promise<{
  activations: import("@/utils/shopifyActivation").ProductFacilityActivation[];
  totalCount: number;
}> {
  if (!shopId) throw new Error("A Shopify connection is required.");
  const { activationStatus, ...rest } = params;
  const response: any = await api({
    url: "sob/shopify/productFacilityActivations",
    method: "get",
    params: {
      ...rest,
      shopId,
      // Paging is only stable under an explicit order; this is the order the OMS activation
      // query itself uses.
      orderByField: "productId,facilityId,shopifyProductId",
      // "all" is the page's own idea of no filter; the resource has no such value.
      ...(activationStatus === "all" ? {} : { activationStatus }),
    },
  });
  if (commonUtil.hasError(response)) throw new Error("The OMS could not read product activation records.");
  const activations = Array.isArray(response?.data) ? response.data : [];
  const headerTotal = Number(response?.headers?.["x-total-count"] ?? NaN);
  return { activations, totalCount: Number.isFinite(headerTotal) ? headerTotal : activations.length };
}

// Shopify is the owning composable for all Shopify-facing screen APIs. The fulfillment reader
// implementation remains split into a focused submodule, but callers import it through this owner
// so a screen does not assemble Shopify state from unrelated composable entry points.
export {
  useFulfillmentDiagnosis,
  useFulfillmentSyncHealth,
  useOmsShipmentContext,
  usePendingFulfillments,
  useQueuedFulfillments,
  useShopifyFulfillmentDetails,
  useShopOrderSearch,
  useSyncedFulfillments,
} from "./useShopifyFulfillment";
export type {
  FulfillmentDiagnosisQuery,
  FulfillmentHoldRelease,
  OmsShipmentContext,
  QueuedFulfillmentRow,
  SyncedFulfillmentRow,
} from "./useShopifyFulfillment";
