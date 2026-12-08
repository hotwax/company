// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.fn();

vi.mock("@common", () => ({
  api: (args: any) => apiMock(args),
  commonUtil: {
    hasError: (res: any) => Boolean(res?.data?.error),
    showToast: vi.fn(),
    getErrorMessage: vi.fn((err: any) => err?.message || ""),
  },
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  },
  showToast: vi.fn(),
  translate: (k: string) => k,
  useLiveEntity: () => ({ records: { value: [] }, first: { value: undefined }, count: { value: 0 }, hydrated: { value: true }, error: { value: null } }),
}));

vi.mock("@ionic/vue", async () => {
  const actual = await vi.importActual<any>("@ionic/vue");
  return {
    ...actual,
    modalController: {
      dismiss: vi.fn(),
    },
  };
});

describe("Unigate Modals", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.mockResolvedValue({ data: [] });
  });

  it("renders UnigateConnectionModal with initial values and inputs", async () => {
    const UnigateConnectionModal = (await import("@/components/unigate/UnigateConnectionModal.vue")).default;
    const wrapper = mount(UnigateConnectionModal, {
      props: {
        initialSendUrl: "https://unigate.test",
        initialTenantId: "STORE_1",
      },
    });

    expect(wrapper.find("[data-testid='unigate-send-url-input']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='unigate-tenant-id-input']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='save-unigate-connection-btn']").exists()).toBe(true);
  });

  it("renders CreateShippingGatewayAuthModal with gateway select and credential fields", async () => {
    const CreateShippingGatewayAuthModal = (await import("@/components/unigate/CreateShippingGatewayAuthModal.vue")).default;
    const wrapper = mount(CreateShippingGatewayAuthModal, {
      props: {
        defaultConfigId: "FEDEX",
      },
    });

    expect(wrapper.find("[data-testid='gateway-provider-select']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='gateway-auth-id-input']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='gateway-auth-baseurl-input']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='gateway-auth-desc-input']").exists()).toBe(false);
    expect(wrapper.find("[data-testid='save-gateway-auth-btn']").exists()).toBe(true);
  });

  it("takes the next credential id when another session saved the first one meanwhile", async () => {
    const auths: any[] = [];
    apiMock.mockImplementation(async ({ url, method }: any) => {
      if (method === "post") return { data: {} };
      if (url === "oms/systemMessageRemotes") {
        return { data: { systemMessageRemoteList: [{ systemMessageRemoteId: "UNIGATE_CONFIG", internalId: "T", sendUrl: "https://unigate.test" }] } };
      }
      if (url === "oms/shipping/gatewayConfigs") return { data: { shipGatewayConfigList: [{ shippingGatewayConfigId: "FEDEX" }] } };
      return { data: { shipAuthList: [...auths] } };
    });
    const Modal = (await import("@/components/unigate/CreateShippingGatewayAuthModal.vue")).default;
    const wrapper = mount(Modal, { props: { defaultConfigId: "FEDEX" } });
    await flushPromises();
    for (const [testId, value] of [["username", "key"], ["publickey", "secret"], ["baseurl", "https://apis.fedex.test"]]) {
      wrapper.findComponent(`[data-testid='gateway-auth-${testId}-input']`).vm.$emit("update:modelValue", value);
    }
    auths.push({ shippingGatewayAuthId: "T_FEDEX", shippingGatewayConfigId: "FEDEX" });

    await wrapper.find("form").trigger("submit");
    await flushPromises();

    const post = apiMock.mock.calls.map(([request]) => request).find((request) => request.method === "post");
    expect(post.data.shippingGatewayAuthId).toBe("T_FEDEX_2");
  });

  it("renders ShippingCarrierConfigModal with carrier, store, and auth selects", async () => {
    const ShippingCarrierConfigModal = (await import("@/components/unigate/ShippingCarrierConfigModal.vue")).default;
    const wrapper = mount(ShippingCarrierConfigModal, {
      props: {
        defaultCarrierPartyId: "FEDEX",
      },
    });

    expect(wrapper.find("[data-testid='carrier-party-select']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='carrier-product-store-select']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='carrier-gateway-auth-select']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='save-carrier-config-btn']").exists()).toBe(true);
  });

  it("renders ShippingCarrierBillingConfigModal with billing account fields", async () => {
    const ShippingCarrierBillingConfigModal = (await import("@/components/unigate/ShippingCarrierBillingConfigModal.vue")).default;
    const wrapper = mount(ShippingCarrierBillingConfigModal);

    expect(wrapper.find("[data-testid='billing-carrier-party-select']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='billing-product-store-select']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='billing-account-number-input']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='save-billing-config-btn']").exists()).toBe(true);
  });
});
