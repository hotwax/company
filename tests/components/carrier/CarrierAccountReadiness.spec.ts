// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

const apiMock = vi.fn(async ({ url }: { url: string }): Promise<any> => {
  if(url === "oms/systemMessageRemotes") {
    return { data: { systemMessageRemoteList: [{ systemMessageRemoteId: "UNIGATE_CONFIG", internalId: "tenant-1", sendUrl: "https://unigate.test" }] } };
  }
  if(url === "oms/shipping/gatewayAuths") {
    return { data: { shipAuthList: [
      { shippingGatewayAuthId: "T_FEDEX_US", shippingGatewayConfigId: "FEDEX", description: "FedEx US", publicKey: "secret" },
      { shippingGatewayAuthId: "T_PUROLATOR", shippingGatewayConfigId: "PUROLATOR", description: "Purolator" },
    ] } };
  }
  if(url === "poorti/carrierConfigs") {
    return { data: [{ carrierConfigId: "C1", carrierPartyId: "FEDEX", productStoreId: "STORE_A", facilityId: "F1", gatewayAuthId: "T_FEDEX_US" }] };
  }

  return { data: {} };
});

vi.mock("@common", () => ({
  api: (args: any) => apiMock(args),
  commonUtil: { hasError: () => false, showToast: vi.fn() },
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  translate: (key: string, values: Record<string, unknown> = {}) =>
    Object.entries(values).reduce((message, [name, value]) => message.replace(`{${name}}`, String(value)), key),
}));
vi.mock("@/db/appDbSync", () => ({ refreshAfterMutation: vi.fn() }));

describe("CarrierAccountReadiness", () => {
  it("lists this carrier's credentials without listing where they are used", async () => {
    const CarrierAccountReadiness = (await import("@/components/carrier/CarrierAccountReadiness.vue")).default;
    const wrapper = mount(CarrierAccountReadiness, {
      props: { carrierPartyId: "FEDEX", productStores: [{ productStoreId: "STORE_A", storeName: "Alpha" }] },
    });
    await flushPromises();

    expect(wrapper.text()).toContain("FedEx US");
    expect(wrapper.text()).not.toContain("Used by");
    expect(wrapper.text()).toContain("Facilities configured: 1");
    expect(wrapper.text()).not.toContain("Purolator");
  });

  it("keeps secrets out of app state", async () => {
    const { fetchShippingGatewayAuths } = await import("@/composables/useUnigate");
    const auths = await fetchShippingGatewayAuths(true);

    expect(auths.every((auth) => !("publicKey" in auth) && !("password" in auth))).toBe(true);
  });

  it("counts product stores once a store default exists", async () => {
    const original = apiMock.getMockImplementation()!;
    apiMock.mockImplementation(async (request: any) => request.url === "poorti/carrierConfigs"
      ? { data: [{ carrierConfigId: "C2", carrierPartyId: "FEDEX", productStoreId: "STORE_A", gatewayAuthId: "T_FEDEX_US" }] }
      : original(request));
    const CarrierAccountReadiness = (await import("@/components/carrier/CarrierAccountReadiness.vue")).default;
    const wrapper = mount(CarrierAccountReadiness, {
      props: { carrierPartyId: "FEDEX", productStores: [{ productStoreId: "STORE_A", storeName: "Alpha" }] },
    });
    await flushPromises();

    expect(wrapper.text()).toContain("1 of 1 configured");
    apiMock.mockImplementation(original);
  });

  it("does not delete a credential that was linked after the page loaded, or when that cannot be checked", async () => {
    const original = apiMock.getMockImplementation()!;
    const { deleteUnusedGatewayAuth } = await import("@/composables/useUnigate");
    const deletes = () => apiMock.mock.calls.filter(([request]: any) => request.method === "delete");

    apiMock.mockImplementation(async (request: any) => request.url === "poorti/carrierConfigs"
      ? { data: [{ carrierConfigId: "C9", gatewayAuthId: "T_PUROLATOR" }] }
      : original(request));
    await expect(deleteUnusedGatewayAuth("T_PUROLATOR")).rejects.toThrow("Choose other credentials");

    apiMock.mockImplementation(async (request: any) => request.url === "poorti/carrierConfigs"
      ? { data: {} }
      : original(request));
    await expect(deleteUnusedGatewayAuth("T_PUROLATOR")).rejects.toThrow("could not be read");

    expect(deletes()).toHaveLength(0);
    apiMock.mockImplementation(original);
  });
});
