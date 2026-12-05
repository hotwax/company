/**
 * APP-LEVEL SYNC CONFIGURATION — what *this* app wants cached, and how narrowly.
 *
 * The sync machinery (worker harness, snapshot/incremental factories, cache) is generic and knows
 * nothing about Shopify, order sync, or which records matter. Everything app-specific lives here,
 * so a different app reusing the same machinery declares its own seed set and its own filters
 * instead of editing core code.
 *
 * The rule this exists to enforce: **do not poll an arbitrary window of transactional data.**
 * Polling "the newest 100 system messages" caches whatever happens to be recent, which is usually
 * not what any screen needs. Instead a live domain declares a SCOPE — for system messages, the
 * remotes belonging to the shops this app actually manages.
 */

/**
 * A message type this app needs cached, with its OWN window.
 *
 * Per-type windows exist because a single newest-N window per remote does not guarantee coverage of
 * any particular type. Verified on real data: 200 cached messages for one remote spanned just 14
 * hours and were 86% `ShopifyOrderSync`, while the `BulkQueryShopifyProductUpdates` message the
 * product-sync screen needs was seven weeks older and therefore absent. High-volume traffic starves
 * every other type out of a shared window.
 *
 * Declaring types here makes coverage deterministic: each (remote, type) pair gets its own request
 * and its own cursor, served by the `[systemMessageRemoteId+systemMessageTypeId+initDate]` index.
 */
export interface LiveMessageType {
  systemMessageTypeId: string;
  /** Messages to keep for this type per remote. Small — screens show a handful. */
  total?: number;
  batchSize?: number;
}

/** How a live (class A) domain narrows what it pulls. */
export interface LiveDomainScope {
  /**
   * Restrict system messages to the remotes of the Shopify shops in the cache.
   *
   * Resolved at sync time inside the worker by reading the cached `shopifyShops` table, so it
   * follows shops being added or removed without any code change. When no shops are cached yet the
   * domain performs no fetch at all rather than falling back to an unscoped pull.
   */
  scopeToShopifyShopRemotes?: boolean;
  /** Extra server-side query params merged into every request for the domain. */
  filters?: Record<string, unknown>;
  /** Records to keep per sync pass. */
  total?: number;
  batchSize?: number;
  /**
   * The message types this app's screens read. When present the domain syncs PER TYPE rather than
   * taking one shared newest-N window, so a noisy type cannot crowd out a quiet one.
   */
  types?: LiveMessageType[];
}

export interface AppSyncConfig {
  /** Class-A domains and their scopes, keyed by registry name. */
  live: Record<string, LiveDomainScope>;
  /**
   * Class-B seed domains excluded from the login sync for this app.
   *
   * The catalog lists everything the machinery *can* cache; an app opts out of what it does not
   * use, so it never pays for another app's seed data.
   */
  excludeSeedDomains?: string[];
}

export const appSyncConfig: AppSyncConfig = {
  live: {
    /**
     * System messages, scoped to the remotes of the shops this app manages.
     *
     * Replaces an unscoped "newest 100" poll, which pulled messages for remotes the app never
     * shows and still missed the ones a screen asked for.
     */
    systemMessage: {
      scopeToShopifyShopRemotes: true,
      total: 200,
      batchSize: 50,
      /**
       * The types the sync screens actually read. Each gets its own window per remote, so the
       * product-sync page always has its `BulkQueryShopifyProductUpdates` history even though order
       * traffic outnumbers it by ~50:1.
       *
       * Totals are deliberately small: these feed "recent runs" lists, not archives. Six types × two
       * remotes × 25 is ~300 rows, cheaper than the single 200-row window it replaces and correct.
       */
      types: [
        { systemMessageTypeId: "BulkQueryShopifyProductUpdates", total: 25 },
        { systemMessageTypeId: "BulkOperationsFinish", total: 25 },
        { systemMessageTypeId: "GenerateCreatedProductIdsFeed", total: 25 },
        { systemMessageTypeId: "GenerateUpdatedProductIdsFeed", total: 25 },
        { systemMessageTypeId: "GenerateReturnedOrderIdsFeed", total: 25 },
        { systemMessageTypeId: "ShopifyOrderSync", total: 50 },
      ],
    },

    /**
     * DataManager logs. Unscoped for now — the log tables are shared across sync types and the
     * import screens read them by `configId`, which the domain already accepts per activation.
     */
    dataManagerLog: {
      total: 100,
      batchSize: 25,
    },
  },

  excludeSeedDomains: [],
};

/** The scope an app declares for a live domain, or an empty scope when it declares none. */
export function liveScopeFor(domain: string): LiveDomainScope {
  return appSyncConfig.live[domain] ?? {};
}

/** The inventory sync area's class-A domains, named once for the worker and the area service. */
export const INVENTORY_EVENT_DOMAINS = {
  channelRows: "shopifyInventoryAdjustmentDetail",
  channelMessages: "shopifyInventoryAdjustmentDetailMessage",
  locationRows: "shopifyLocationInventoryAdjustmentDetail",
  locationMessages: "shopifyLocationInventoryAdjustmentDetailMessage",
  metafieldRows: "shopifyMetafieldOnlyAdjustment",
  systemMessages: "inventoryEventSystemMessage",
  products: "inventoryEventProduct",
  bounds: "inventoryEventBounds",
} as const;

/**
 * Status-card text for the inventory sync area's domains (and the monitor's job runs beside them),
 * shared by the worker's domain declarations and the toolbar's `SyncStatusButton`.
 */
export const INVENTORY_SYNC_DOMAIN_LABELS: Record<string, string> = {
  [INVENTORY_EVENT_DOMAINS.channelRows]: "Shopify channel inventory events",
  [INVENTORY_EVENT_DOMAINS.channelMessages]: "Shopify channel inventory event deliveries",
  [INVENTORY_EVENT_DOMAINS.locationRows]: "Shopify location inventory events",
  [INVENTORY_EVENT_DOMAINS.locationMessages]: "Shopify location inventory event deliveries",
  [INVENTORY_EVENT_DOMAINS.metafieldRows]: "Shopify metafield-only inventory events",
  [INVENTORY_EVENT_DOMAINS.systemMessages]: "Unsettled inventory event batches",
  [INVENTORY_EVENT_DOMAINS.products]: "Shopify products for inventory events",
  [INVENTORY_EVENT_DOMAINS.bounds]: "Oldest inventory events on the server",
  serviceJobRun: "Service job runs",
};

/** `bounds` is not polled: each history page asks for it once when it loads. */
export function inventoryEventAreaDomains(shopId: string): Array<{ name: string; args: { shopId: string } }> {
  return Object.values(INVENTORY_EVENT_DOMAINS)
    .filter((name) => name !== INVENTORY_EVENT_DOMAINS.bounds)
    .map((name) => ({ name, args: { shopId } }));
}

/**
 * Each outstanding list holds the first N transfer orders, read whole; "Load more" raises N by this
 * step. Reading every outstanding row instead failed on a shop with thousands of them (gorjana,
 * 2026-10-12: 13,176 creation items and 12,823 receipts).
 */
export const TRANSFER_ORDER_PAGE = 10;

/**
 * How long a downloaded DataManager error file is used before it is downloaded again. The
 * `dataManagerErrorRecord` domain prunes rows past it, and screens hide them until then.
 */
export const ERROR_RECORD_TTL_MS = 2 * 60 * 60 * 1000;

export const NETSUITE_STEP_COUNTS_DOMAIN = "netSuiteStepCounts";
export const NETSUITE_STEP_FAILURES_DOMAIN = "netSuiteStepFailures";
export const NETSUITE_STEP_LIST_DOMAIN = "netSuiteStepList";
export const NETSUITE_STEP_LIST_PAGE = 50;
export const NETSUITE_UNCOUNTED_LIST_REFRESH_MS = 15 * 60_000;
export const NETSUITE_SENDING_COUNTS_DOMAIN = "netSuiteSendingCounts";
export const NETSUITE_SHIPMENT_STEP_COUNTS_DOMAIN = "netSuiteShipmentStepCounts";
export const NETSUITE_SHIPMENT_STEP_LIST_DOMAIN = "netSuiteShipmentStepList";
export const NETSUITE_SHIPMENTS_SETUP_DOMAIN = "netSuiteShipmentsSetup";
export const NETSUITE_SENDING_LIST_DOMAIN = "netSuiteSendingList";
export const NETSUITE_ORDERS_KEY_DATES_DOMAIN = "netSuiteOrdersKeyDates";
export const NETSUITE_ORDERS_SETUP_DOMAIN = "netSuiteOrdersSetup";
export const NETSUITE_ORDERS_SETUP_LIST_DOMAIN = "netSuiteOrdersSetupList";
export const NETSUITE_SUBSIDIARIES_DOMAIN = "netSuiteSubsidiaries";
export const NETSUITE_COMPANY_SETUP_DOMAIN = "netSuiteCompanySetup";
export const NETSUITE_REVIEW_SUBSIDIARIES_DOMAIN = "netSuiteReviewSubsidiaries";
export const NETSUITE_REVIEW_LOCATIONS_DOMAIN = "netSuiteReviewLocations";
export const NETSUITE_REVIEW_DEPARTMENTS_DOMAIN = "netSuiteReviewDepartments";
export const NETSUITE_REVIEW_SHARING_DOMAIN = "netSuiteReviewSharing";
