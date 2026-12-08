// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";

const harness = vi.hoisted(() => ({ rows: [] as any[], calls: [] as any[], alerts: [] as any[], modals: [] as any[], failReread: false }));

vi.mock("@common", () => ({
  api: async (request: any) => {
    harness.calls.push(request);
    if(request.url === "poorti/carrierConfigs") {
      if(harness.failReread && harness.calls.some((call) => call.method === "post")) {throw new Error("offline")}

      return { data: [...harness.rows] };
    }
    if(request.url === "oms/shipping/gatewayAuths") {
      return { data: { shipAuthList: [{ shippingGatewayAuthId: "A", shippingGatewayConfigId: "FEDEX", description: "FedEx US" }] } };
    }
    if(request.url === "oms/shipping/carrierConfigs" && request.method === "post") {
      harness.rows.push({ ...request.data, carrierConfigId: "NEW" });
    }
    if(request.method === "delete") {
      harness.rows = harness.rows.filter((row) => !request.url.endsWith(`/${row.carrierConfigId}`));
    }

    return { data: {} };
  },
  commonUtil: { hasError: () => false, showToast: vi.fn() },
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  translate: (key: string) => key,
}));
vi.mock("@/db/appDbSync", () => ({ refreshAfterMutation: vi.fn() }));
vi.mock("@/composables/useCarrierShippingFacilities", () => ({
  useStoreShippingFacilities: () => ({
    facilities: ref([{ facilityId: "F1", facilityName: "Brooklyn", parentTypeId: "PHYSICAL_STORE" }]),
    hydrated: ref(true),
  }),
}));
vi.mock("@/components/unigate/ShippingCarrierConfigModal.vue", () => ({ default: { name: "ConfigModal" } }));
vi.mock("@/components/unigate/CreateShippingGatewayAuthModal.vue", () => ({ default: { name: "AuthModal" } }));
vi.mock("@ionic/vue", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  modalController: { create: async (options: any) => { harness.modals.push(options); return { present: vi.fn() } } },
  alertController: { create: async (options: any) => { harness.alerts.push(options); return { present: vi.fn() } } },
}));

const DEFAULT_ROW = {
  carrierConfigId: "D", carrierPartyId: "FEDEX", productStoreId: "S", gatewayAuthId: "A",
  carrierAccountId: "123", tenantPartyId: "T",
};

async function mountSection() {
  const Component = (await import("@/components/carrier/CarrierStoreShippingConfig.vue")).default;
  const wrapper = mount(Component, { props: { carrierPartyId: "FEDEX", productStoreId: "S" } });
  await flushPromises();

  return wrapper;
}

const checkbox = (wrapper: any) => wrapper.find("[data-testid='carrier-store-facility-checkbox-F1']");

describe("CarrierStoreShippingConfig", () => {
  beforeEach(() => {
    harness.rows = [{ ...DEFAULT_ROW }];
    harness.calls = [];
    harness.alerts = [];
    harness.modals = [];
    harness.failReread = false;
  });

  it("copies the store default when a facility is selected, then opens it", async () => {
    const wrapper = await mountSection();
    expect(wrapper.text()).toContain("Uses store default");

    await checkbox(wrapper).trigger("click");
    await flushPromises();

    const post = harness.calls.find((call) => call.method === "post");
    expect(post.data).toMatchObject({ facilityId: "F1", gatewayAuthId: "A", carrierAccountId: "123" });
    expect(post.data.carrierConfigId).toBeUndefined();
    expect(post.data.tenantPartyId).toBeUndefined();
    expect(harness.modals[0].componentProps).toMatchObject({ facilityId: "F1", config: { carrierConfigId: "NEW" } });
  });

  it("opens no create form when the copy is saved but cannot be re-read", async () => {
    harness.failReread = true;
    const wrapper = await mountSection();

    await checkbox(wrapper).trigger("click");
    await flushPromises();

    expect(harness.calls.some((call) => call.method === "post")).toBe(true);
    expect(harness.modals).toHaveLength(0);
  });

  it("saves nothing before the form when there is no store default", async () => {
    harness.rows = [];
    const wrapper = await mountSection();

    await checkbox(wrapper).trigger("click");
    await flushPromises();

    expect(harness.calls.some((call) => call.method === "post")).toBe(false);
    expect(harness.modals[0].componentProps).toMatchObject({ facilityId: "F1", config: undefined });
  });

  it("deletes the facility's settings only after confirmation", async () => {
    harness.rows.push({ ...DEFAULT_ROW, carrierConfigId: "F", facilityId: "F1" });
    const wrapper = await mountSection();

    await checkbox(wrapper).trigger("click");
    await flushPromises();
    expect(harness.calls.some((call) => call.method === "delete")).toBe(false);

    harness.alerts[0].buttons.find((button: any) => button.role === "destructive").handler();
    await flushPromises();
    expect(harness.calls.find((call) => call.method === "delete").url).toBe("oms/shipping/carrierConfigs/F");
  });

  it("deletes only the store default after confirmation", async () => {
    harness.rows.push({ ...DEFAULT_ROW, carrierConfigId: "F", facilityId: "F1" });
    const wrapper = await mountSection();

    await wrapper.find("[data-testid='carrier-store-default-delete-btn']").trigger("click");
    await flushPromises();
    expect(harness.calls.some((call) => call.method === "delete")).toBe(false);

    harness.alerts[0].buttons.find((button: any) => button.role === "destructive").handler();
    await flushPromises();
    expect(harness.calls.filter((call) => call.method === "delete").map((call) => call.url))
      .toEqual(["oms/shipping/carrierConfigs/D"]);
    expect(wrapper.find("[data-testid='carrier-store-default-delete-btn']").exists()).toBe(false);
  });
});
