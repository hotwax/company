/* eslint-disable require-await -- mocks intentionally model async worker/cache boundaries */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  domains: [] as any[],
  /** Rows each endpoint should return, keyed by url. */
  pages: {} as Record<string, any[]>,
  /** Per url: an error to throw, or "hang" for a request the server never answers. */
  failures: {} as Record<string, any>,
  /** Per url: answers a request left hanging by a "hang" failure. */
  release: {} as Record<string, (rows: any[]) => void>,
  fetched: [] as Array<{ url: string; params: any }>,
  snapshots: [] as Array<{ rows: any[]; scope: any }>,
}));

vi.mock("@common/core/workerRemoteApi", () => ({
  // One page of the url's rows, the way the entity resource pages them.
  workerGet: vi.fn(async (_ctx: any, url: string, params: any) => {
    state.fetched.push({ url, params });
    const failure = state.failures[url];
    if(failure === "hang") {return new Promise((resolve) => { state.release[url] = resolve; });}
    if(failure) {throw failure;}
    const start = Number(params.pageIndex) * Number(params.pageSize);

    return (state.pages[url] ?? []).slice(start, start + Number(params.pageSize));
  }),
}));

vi.mock("@/db/companyDb", () => ({
  companyDb: { tables: new Proxy({}, { get: (_target, table) => table }) as any,
    entity: () => ({
      snapshotReplace: vi.fn(async (rows: any[], scope: any) => {
        state.snapshots.push({ rows, scope });

        return { written: rows.length, pruned: 0 };
      }),
    }),
  },
}));

async function loadDomain() {
  // A fresh module per test: per-segment failures and their backoff are worker-lifetime state.
  vi.resetModules();
  const { shopifyTransferSyncDomain } = await import("@/workers/domains/shopifyTransferSyncDomain");
  return shopifyTransferSyncDomain;
}

const CTX = { maargUrl: "https://example.test", token: "token" };

describe("Shopify transfer sync worker domain", () => {
  beforeEach(() => {
    state.pages = {};
    state.failures = {};
    state.fetched = [];
    state.snapshots = [];
    state.release = {};
    vi.useRealTimers();
  });

  it("reads all five outstanding-work segments, each scoped to the shop", async () => {
    const domain = await loadDomain();

    await domain.sync(CTX, { shopId: "SHOP_A" });

    expect(state.fetched.map((call) => call.url).sort()).toEqual([
      "sob/shopify/transferSync/pendingCancellation",
      "sob/shopify/transferSync/pendingCreate",
      "sob/shopify/transferSync/pendingItemChange",
      "sob/shopify/transferSync/pendingReceipt",
      "sob/shopify/transferSync/pendingShipment",
    ]);
    // Every read is shop-scoped: an unscoped one would cache another shop's work as this shop's.
    expect(state.fetched.every((call) => call.params.shopId === "SHOP_A")).toBe(true);
  });

  /** `orders` transfer orders of `perOrder` creation items each, in the server's order. */
  function createItems(orders: number, perOrder: number) {
    return Array.from({ length: orders * perOrder }, (_, index) => ({
      shopId: "SHOP_A", orderId: `TO${String(Math.floor(index / perOrder)).padStart(3, "0")}`, orderItemSeqId: String(index % perOrder),
    }));
  }
  const CREATE = "sob/shopify/transferSync/pendingCreate";
  const snapshotOf = (segment: string) => state.snapshots.find((snapshot) => snapshot.scope.value[1] === segment)!;

  it("reads each list only as far as its first ten transfer orders, every item of each", async () => {
    state.pages[CREATE] = createItems(300, 3);
    const domain = await loadDomain();

    await domain.sync(CTX, { shopId: "SHOP_A", batchSize: 7 });

    const orders = new Set(snapshotOf("create").rows.map((row: any) => row.orderId));
    expect([...orders]).toEqual(Array.from({ length: 10 }, (_, index) => `TO${String(index).padStart(3, "0")}`));
    expect(snapshotOf("create").rows).toHaveLength(30);
    // Stops at the page where the eleventh order begins, not at the end of 900 rows.
    expect(state.fetched.filter((call) => call.url === CREATE).map((call) => call.params.pageIndex)).toEqual([0, 1, 2, 3, 4]);
  });

  it("reads a list further when the page asks for more orders", async () => {
    state.pages[CREATE] = createItems(300, 3);
    const domain = await loadDomain();

    await domain.sync(CTX, { shopId: "SHOP_A", orderLimits: { create: 20 } });

    expect(new Set(snapshotOf("create").rows.map((row: any) => row.orderId)).size).toBe(20);
    // Other lists keep the first page.
    expect(state.fetched.filter((call) => call.url.endsWith("pendingShipment"))).toHaveLength(1);
  });

  it("sorts every read so offset pages never repeat or skip a row, and an order's rows stay together", async () => {
    const domain = await loadDomain();

    await domain.sync(CTX, { shopId: "SHOP_A" });

    const orderBy = Object.fromEntries(state.fetched.map((call) => [call.url.split("/").pop(), call.params.orderByField]));
    expect(orderBy).toEqual({
      pendingCreate: "orderEntryDate,orderId,orderItemSeqId",
      pendingShipment: "orderEntryDate,orderId,shipmentStatusId",
      pendingReceipt: "orderEntryDate,orderId,receiptId",
      pendingCancellation: "orderEntryDate,orderId,orderStatusId",
      pendingItemChange: "orderEntryDate,orderId,orderItemChangeId",
    });
  });

  it("keeps only finished orders when one order runs past the page backstop", async () => {
    // Two whole orders, then one too large to finish within 40 pages.
    state.pages[CREATE] = [...createItems(2, 5), ...Array.from({ length: 5000 }, (_, index) => ({
      shopId: "SHOP_A", orderId: "TO_HUGE", orderItemSeqId: String(index),
    }))];
    const domain = await loadDomain();

    await domain.sync(CTX, { shopId: "SHOP_A", batchSize: 100 });

    expect(new Set(snapshotOf("create").rows.map((row: any) => row.orderId))).toEqual(new Set(["TO000", "TO001"]));
  });

  it("tags each row with its segment and normalises the segment's own timestamp", async () => {
    state.pages["sob/shopify/transferSync/pendingShipment"] = [
      { shopId: "SHOP_A", orderId: "ORDER-1", shipmentStatusId: "ST-1", statusDate: 1000 },
    ];
    state.pages["sob/shopify/transferSync/pendingReceipt"] = [
      { shopId: "SHOP_A", orderId: "ORDER-1", receiptId: "R-1", datetimeReceived: 2000 },
    ];
    const domain = await loadDomain();

    await domain.sync(CTX, { shopId: "SHOP_A" });

    const rows = state.snapshots.flatMap((snapshot) => snapshot.rows);
    const shipment = rows.find((row: any) => row.shipmentStatusId === "ST-1");
    const receipt = rows.find((row: any) => row.receiptId === "R-1");

    expect(shipment.segment).toBe("shipment");
    expect(shipment.occurredAt).toBe(1000);
    expect(receipt.segment).toBe("receipt");
    // Each segment carries its own date field; the cache sorts on the normalised one.
    expect(receipt.occurredAt).toBe(2000);
  });

  it("snapshots each segment scoped to the shop and segment, so a drained segment stops rendering as outstanding", async () => {
    const domain = await loadDomain();

    await domain.sync(CTX, { shopId: "SHOP_A" });

    expect(state.snapshots).toHaveLength(5);
    // Scoped, not global: pruning must never reach another shop's rows, or a segment not read this pass.
    expect(state.snapshots.map((snapshot) => snapshot.scope.value[1]).sort())
      .toEqual(["cancellation", "create", "itemChange", "receipt", "shipment"]);
    expect(state.snapshots.every((snapshot) => snapshot.scope.field === "[shopId+segment]" &&
      snapshot.scope.value[0] === "SHOP_A")).toBe(true);
    // Zero rows back from a segment still snapshots, which is what prunes a resolved backlog.
    expect(state.snapshots.every((snapshot) => snapshot.rows.length === 0)).toBe(true);
  });

  it("writes the segments that answered and reports the ones that failed, keeping their cached rows", async () => {
    state.pages["sob/shopify/transferSync/pendingCancellation"] = [
      { shopId: "SHOP_A", orderId: "ORDER-9", orderStatusId: "OS-1", orderStatusDatetime: 10 },
    ];
    state.failures["sob/shopify/transferSync/pendingReceipt"] = {
      errorCode: 500,
      errors: "Error finding list of ShopifyPendingTransferReceipt",
    };
    const domain = await loadDomain();

    const error: any = await domain.sync(CTX, { shopId: "SHOP_A" }).catch((err: any) => err);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain("receipt");
    expect(Object.keys(error.details.failedSegments)).toEqual(["receipt"]);
    expect(error.details.failedSegments.receipt.message).toBe("Error finding list of ShopifyPendingTransferReceipt");
    expect(error.details.loadedSegments.sort()).toEqual(["cancellation", "create", "itemChange", "shipment"]);
    // The failed segment is never snapshotted, so its cached rows are not pruned to nothing.
    expect(state.snapshots.map((snapshot) => snapshot.scope.value[1])).not.toContain("receipt");
    expect(state.snapshots.find((snapshot) => snapshot.scope.value[1] === "cancellation")!.rows).toHaveLength(1);
  });

  it("backs a failed segment off instead of re-reading it every tick, and a forced sync bypasses it", async () => {
    state.failures["sob/shopify/transferSync/pendingCreate"] = { errorCode: 500, errors: "timed out" };
    const domain = await loadDomain();
    const createReads = () => state.fetched.filter((call) => call.url.endsWith("pendingCreate")).length;

    await domain.sync(CTX, { shopId: "SHOP_A" }).catch(() => undefined);
    expect(createReads()).toBe(1);

    // The next scheduled tick skips it, still reporting it as failed with its next retry time.
    const skipped: any = await domain.sync(CTX, { shopId: "SHOP_A" }).catch((err: any) => err);
    expect(createReads()).toBe(1);
    expect(skipped.details.failedSegments.create.retryAt).toBeGreaterThan(Date.now());
    // Healthy segments keep refreshing meanwhile.
    expect(state.fetched.filter((call) => call.url.endsWith("pendingShipment"))).toHaveLength(2);

    // A manual retry reads it at once, and a success clears the backoff.
    delete state.failures["sob/shopify/transferSync/pendingCreate"];
    await expect(domain.sync(CTX, { shopId: "SHOP_A" }, { force: true })).resolves.toBe(0);
    expect(createReads()).toBe(2);
    await domain.sync(CTX, { shopId: "SHOP_A" });
    expect(createReads()).toBe(3);
  });

  it("doubles the backoff on each consecutive failure, up to the cap", async () => {
    const mod: any = await import("@/workers/domains/shopifyTransferSyncDomain");
    state.failures["sob/shopify/transferSync/pendingShipment"] = { errorCode: 500, errors: "slow" };
    const domain = await loadDomain();
    const retryDelay = async () => {
      const before = Date.now();
      const error: any = await domain.sync(CTX, { shopId: "SHOP_A" }, { force: true }).catch((err: any) => err);

      return error.details.failedSegments.shipment.retryAt - before;
    };

    const first = await retryDelay();
    const second = await retryDelay();
    expect(first).toBeGreaterThanOrEqual(mod.SEGMENT_BACKOFF_BASE_MS);
    expect(first).toBeLessThan(mod.SEGMENT_BACKOFF_BASE_MS + 1_000);
    expect(second).toBeGreaterThanOrEqual(mod.SEGMENT_BACKOFF_BASE_MS * 2);
    for(let attempt = 0; attempt < 8; attempt++) {await retryDelay();}
    expect(await retryDelay()).toBeLessThan(mod.SEGMENT_BACKOFF_MAX_MS + 1_000);
  });

  it("stops waiting on a segment the server never answers, so the pass always settles", async () => {
    vi.useFakeTimers();
    state.failures["sob/shopify/transferSync/pendingShipment"] = "hang";
    const domain = await loadDomain();
    const mod: any = await import("@/workers/domains/shopifyTransferSyncDomain");

    const outcome = domain.sync(CTX, { shopId: "SHOP_A" }).catch((err: any) => err);
    await vi.advanceTimersByTimeAsync(mod.SEGMENT_TIMEOUT_MS);
    const error: any = await outcome;

    expect(error.details.failedSegments.shipment.message).toContain("did not answer within 45 seconds");
    expect(error.details.loadedSegments).toHaveLength(4);
    // The abandoned walk stops: a full page answering late requests no further page in the background.
    state.release["sob/shopify/transferSync/pendingShipment"](Array.from({ length: 100 }, (_, index) => ({ orderId: `TO${index}`, shipmentStatusId: String(index) })));
    await vi.advanceTimersByTimeAsync(0);
    expect(state.fetched.filter((call) => call.url.endsWith("pendingShipment"))).toHaveLength(1);
  });

  it("runs its pass to the end after its page leaves, so its own timeout never fires on a stopped read", async () => {
    const domain = await loadDomain();

    expect(domain.stopOnLeave).toBe(false);
  });

  it("rethrows an expired session untouched, so the harness re-authenticates instead of backing off", async () => {
    const expired = { errorCode: 401, errors: "Login key not valid" };
    state.failures["sob/shopify/transferSync/pendingReceipt"] = expired;
    const domain = await loadDomain();

    await expect(domain.sync(CTX, { shopId: "SHOP_A" })).rejects.toBe(expired);
    delete state.failures["sob/shopify/transferSync/pendingReceipt"];
    // No backoff was recorded: the next tick reads it again.
    await expect(domain.sync(CTX, { shopId: "SHOP_A" })).resolves.toBe(0);
    expect(state.fetched.filter((call) => call.url.endsWith("pendingReceipt"))).toHaveLength(2);
  });

  it("maps every segment to a distinct pending and synced resource", async () => {
    const mod: any = await import("@/workers/domains/shopifyTransferSyncDomain");
    const segments = mod.PENDING_SEGMENTS as string[];

    const urls = segments.flatMap((segment) => [
      mod.segmentEndpoint(segment, "pending"),
      mod.segmentEndpoint(segment, "synced"),
    ]);

    // Ten resources, no collisions: a direction is chosen by picking a resource, so a pending
    // list can never be turned into a synced one by dropping a query parameter.
    expect(urls).toHaveLength(10);
    expect(new Set(urls).size).toBe(10);
    expect(mod.segmentEndpoint("receipt", "pending")).toBe("sob/shopify/transferSync/pendingReceipt");
    expect(mod.segmentEndpoint("receipt", "synced")).toBe("sob/shopify/transferSync/syncedReceipt");
  });

  it("gives every segment but creation its own on-hold resource", async () => {
    const mod: any = await import("@/workers/domains/shopifyTransferSyncDomain");
    const held = (mod.PENDING_SEGMENTS as string[]).map((segment) => mod.segmentEndpoint(segment, "onHold"));

    // Creation has no suppression purpose, so nothing there can be on hold.
    expect(held).toEqual([
      undefined,
      "sob/shopify/transferSync/onHoldShipment",
      "sob/shopify/transferSync/onHoldReceipt",
      "sob/shopify/transferSync/onHoldCancellation",
      "sob/shopify/transferSync/onHoldItemChange",
    ]);
  });

  it("does nothing without a shop, rather than pruning on an unscoped read", async () => {
    const domain = await loadDomain();

    const written = await domain.sync(CTX, {});

    expect(written).toBe(0);
    expect(state.fetched).toEqual([]);
    expect(state.snapshots).toEqual([]);
  });
});
