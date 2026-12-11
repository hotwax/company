// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { computed, ref, toValue } from "vue";

/**
 * A Shopify connection can hydrate after this route mounts. The rendered shipment methods must
 * follow that shop's eventual productStoreId and must never leak rows from another store.
 */

const harness = vi.hoisted(() => ({
  shop: undefined as any,
  allMethods: undefined as any,
  carrierShipments: undefined as any,
  addShipmentMethod: vi.fn(),
  createShipmentMethodType: vi.fn(),
  saveCarrierShipment: vi.fn(),
  deleteCarrierShipment: vi.fn(),
  refreshCarrierShipments: vi.fn(),
  resyncDomain: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock("@common", () => ({
  api: vi.fn(),
  commonUtil: { hasError: () => false, showToast: harness.showToast, getErrorMessage: vi.fn((err: any) => err?.message || "") },
  emitter: { emit: vi.fn() },
  logger: { error: vi.fn() },
  translate: (key: string) => key,
}));

vi.mock("@/composables/useProductStores", () => ({
  useProductStoreShippingMethods: (productStoreId?: any) => ({
    shippingMethods: computed(() => {
      const selectedId = toValue(productStoreId);

      return selectedId
        ? harness.allMethods.value.filter((row: any) => row.productStoreId === selectedId)
        : [];
    }),
    hydrated: ref(true),
  }),
  useProductStoreMutations: () => ({ addShipmentMethod: harness.addShipmentMethod }),
}));

vi.mock("@/composables/useShopify", () => ({
  useShopifyShop: () => ({ record: harness.shop, hydrated: ref(true) }),
  useShopifyCarrierShipments: () => ({ allByCarrierAndMethod: harness.carrierShipments, hydrated: ref(true) }),
  useShopifyShopMutations: () => ({
    saveCarrierShipment: harness.saveCarrierShipment,
    deleteCarrierShipment: harness.deleteCarrierShipment,
    refreshCarrierShipments: harness.refreshCarrierShipments,
  }),
}));

vi.mock("@/composables/useSeed", () => ({
  useShipmentMethodTypes: () => ({ shipmentMethodTypes: ref([]), hydrated: ref(true) }),
  useShipmentMethodTypeMutations: () => ({
    createShipmentMethodType: harness.createShipmentMethodType,
  }),
}));

vi.mock("@/db/appDbSync", () => ({
  refreshAfterMutation: vi.fn(),
  resyncDomain: harness.resyncDomain,
}));

vi.mock("@/utils/navigation", () => ({
  shouldPopHistoryOnBack: () => false,
}));

vi.mock("vue-router", () => ({
  onBeforeRouteLeave: vi.fn(),
  useRouter: () => ({
    back: vi.fn(),
    replace: vi.fn(),
    options: { history: { state: {} } },
  }),
}));

async function mountView() {
  const ShopifyShipmentMethods = (await import("@/views/ShopifyShipmentMethods.vue")).default;
  const wrapper = mount(ShopifyShipmentMethods, {
    props: { id: "SHOP_A" },
    global: {
      stubs: {
        IonModal: { template: "<div><slot /></div>" },
      },
    },
  });
  await flushPromises();

  return wrapper;
}

describe("Shopify shipment-method product-store scope", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    harness.shop = ref();
    harness.carrierShipments = ref({});
    harness.allMethods = ref([
      {
        productStoreShipMethId: "PSM_A",
        productStoreId: "STORE_A",
        partyId: "FEDEX",
        shipmentMethodTypeId: "METHOD_FROM_STORE_A",
      },
      {
        productStoreShipMethId: "PSM_B",
        productStoreId: "STORE_B",
        partyId: "FEDEX",
        shipmentMethodTypeId: "METHOD_FROM_STORE_B",
      },
    ]);
    harness.addShipmentMethod.mockResolvedValue({ data: {} });
    harness.createShipmentMethodType.mockResolvedValue({ data: {} });
    harness.saveCarrierShipment.mockResolvedValue({ data: {} });
    harness.deleteCarrierShipment.mockResolvedValue({ data: {} });
    harness.refreshCarrierShipments.mockResolvedValue(undefined);
    harness.resyncDomain.mockResolvedValue(undefined);
  });

  it("renders nothing while the shop is cold, then only rows from its resolved product store", async () => {
    const wrapper = await mountView();

    expect(wrapper.text()).not.toContain("METHOD_FROM_STORE_A");
    expect(wrapper.text()).not.toContain("METHOD_FROM_STORE_B");

    harness.shop.value = { shopId: "SHOP_A", productStoreId: "STORE_A" };
    await flushPromises();

    expect(wrapper.text()).toContain("METHOD_FROM_STORE_A");
    expect(wrapper.text()).not.toContain("METHOD_FROM_STORE_B");
  });

  it("does not replay committed create stages when a later stage is retried", async () => {
    harness.shop.value = { shopId: "SHOP_A", productStoreId: "STORE_A" };
    const committedRefreshError = () => Object.assign(new Error("cache unavailable"), {
      name: "CacheReconciliationError",
      mutationCommitted: true,
    });
    harness.createShipmentMethodType.mockRejectedValueOnce(committedRefreshError());
    harness.addShipmentMethod.mockRejectedValueOnce(committedRefreshError());
    harness.saveCarrierShipment
      .mockRejectedValueOnce(new Error("mapping rejected"))
      .mockResolvedValueOnce({ data: {} });
    const wrapper = await mountView();

    await wrapper.find("ion-button[aria-label=\"Create shipment method\"]").trigger("click");
    const inputs = wrapper.findAllComponents({ name: "IonInput" });
    expect(inputs).toHaveLength(2);
    await inputs[0].setValue("Next day");
    await inputs[1].setValue("Next-day delivery");
    await flushPromises();

    const save = wrapper.find("ion-fab-button");
    await save.trigger("click");
    await flushPromises();
    expect(harness.saveCarrierShipment).toHaveBeenCalledTimes(1);

    await save.trigger("click");
    await flushPromises();

    expect(harness.createShipmentMethodType).toHaveBeenCalledTimes(1);
    expect(harness.addShipmentMethod).toHaveBeenCalledTimes(1);
    expect(harness.saveCarrierShipment).toHaveBeenCalledTimes(2);
    expect(harness.showToast).toHaveBeenLastCalledWith("Shipment method created successfully");
  });

  async function mountWithNames(names: string[]) {
    const mapping = (shopifyShippingMethod: string) =>
      ({ shopId: "SHOP_A", carrierPartyId: "FEDEX", shipmentMethodTypeId: "METHOD_FROM_STORE_A", shopifyShippingMethod });
    harness.carrierShipments.value = { FEDEX_METHOD_FROM_STORE_A: names.map(mapping) };
    const wrapper = await mountView();
    harness.shop.value = { shopId: "SHOP_A", productStoreId: "STORE_A" };
    await flushPromises();

    return wrapper;
  }

  const pageSave = (wrapper: any) => wrapper.findAll("ion-fab-button").at(-1);

  it("shows every Shopify name and saves a rename only from the page's save button", async () => {
    const wrapper = await mountWithNames(["Employee flat rate shipping", "Employee Local Pickup"]);

    const chips = wrapper.findAll("ion-chip");
    expect(chips.map((chip) => chip.text())).toEqual(["Employee Local Pickup", "Employee flat rate shipping"]);

    // Renaming the stray name to the one the method already has leaves one name, unsaved.
    await chips[1].trigger("click");
    await flushPromises();
    await wrapper.findComponent({ name: "IonInput" }).setValue("Employee Local Pickup");
    await wrapper.find(".edit-controls ion-button").trigger("click");
    await flushPromises();

    expect(wrapper.findAll("ion-chip:not(.removed-name)").map((chip) => chip.text())).toEqual(["Employee Local Pickup"]);
    expect(harness.deleteCarrierShipment).not.toHaveBeenCalled();

    await pageSave(wrapper).trigger("click");
    await flushPromises();

    expect(harness.deleteCarrierShipment).toHaveBeenCalledWith({ shopifyShippingMethod: "Employee flat rate shipping" }, { refresh: false });
    expect(harness.saveCarrierShipment).not.toHaveBeenCalled();
    expect(harness.refreshCarrierShipments).toHaveBeenCalledTimes(1);
  });

  it("stages a removal from the chip, can undo it, and sends it on save", async () => {
    const wrapper = await mountWithNames(["Employee flat rate shipping", "Employee Local Pickup"]);
    expect((pageSave(wrapper).element as any).disabled).toBe(true);

    await wrapper.findAll("ion-chip")[1].find("ion-icon").trigger("click");
    await flushPromises();

    expect(harness.deleteCarrierShipment).not.toHaveBeenCalled();
    expect(wrapper.find(".edit-controls").exists()).toBe(false);
    expect(wrapper.find(".removed-name").text()).toBe("Employee flat rate shipping");
    expect((pageSave(wrapper).element as any).disabled).toBe(false);

    await wrapper.find(".removed-name ion-icon").trigger("click");
    await flushPromises();
    expect(wrapper.find(".removed-name").exists()).toBe(false);
    expect((pageSave(wrapper).element as any).disabled).toBe(true);

    await wrapper.findAll("ion-chip")[1].find("ion-icon").trigger("click");
    await pageSave(wrapper).trigger("click");
    await flushPromises();

    expect(harness.deleteCarrierShipment).toHaveBeenCalledTimes(1);
    expect(harness.deleteCarrierShipment).toHaveBeenCalledWith({ shopifyShippingMethod: "Employee flat rate shipping" }, { refresh: false });
    expect(harness.saveCarrierShipment).not.toHaveBeenCalled();
  });
});
