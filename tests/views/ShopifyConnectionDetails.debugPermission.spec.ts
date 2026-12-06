// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";

const harness = vi.hoisted(() => ({
  hasPermission: vi.fn(),
  shopRecord: undefined as any,
}));

vi.mock("@ionic/vue", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  onIonViewWillEnter: vi.fn(),
}));

vi.mock("@common", () => ({
  commonUtil: {
    hasError: () => false,
    getErrorMessage: (err: any) => err?.message ?? "",
    showToast: vi.fn(),
  },
  emitter: { emit: vi.fn() },
  logger: { error: vi.fn(), warn: vi.fn() },
  translate: (key: string) => key,
}));

vi.mock("@/composables/useSecurity", () => ({
  useAuth: () => ({ hasPermission: harness.hasPermission }),
}));

vi.mock("@/utils", () => ({
  formatDateTime: (value: any) => String(value ?? ""),
  parseDateTimeValue: (value: any) => value,
}));

vi.mock("@/router", () => ({
  default: { push: vi.fn() },
}));

vi.mock("@/components/shopify-order-sync/ShopifyOrderSyncCard.vue", () => ({
  default: { template: "<div />" },
}));

vi.mock("@/composables/useShopifyProductSyncMigration", () => ({
  fetchEligibility: vi.fn().mockResolvedValue({ componentRelease: "", minimumComponentRelease: "", isEligible: true }),
  fetchLegacyTeardownState: vi.fn().mockResolvedValue({
    legacySystemMessageTypes: [],
    legacyServiceJobs: [],
    legacySystemMessages: [],
    legacyDynamicServiceJobNames: [],
  }),
  withCatalog: (state: any) => state,
}));

vi.mock("@/composables/useShopify", () => ({
  fetchUnsyncedProductUpdateCount: vi.fn().mockResolvedValue(0),
  useShopifyUnsyncedProductCount: () => ({ count: ref(0), refresh: vi.fn().mockResolvedValue(0) }),
  useShopifyConnectionSyncSession: () => ({ syncedAt: { syncRun: true }, workerError: ref(null) }),
  useShopifyOrderSyncCard: () => ({ snapshot: ref({}), batchActive: ref(false) }),
  useShopifyProductSyncRun: () => ({ currentSyncRun: ref(null), fetchSyncRun: vi.fn(), clearSyncRun: vi.fn() }),
  useShopifyProductSyncRunState: () => ({ runState: ref({ systemMessages: [] }), remoteId: ref("") }),
  useShopifyShop: () => ({ record: harness.shopRecord }),
  useShopifyShopMutations: () => ({}),
  useShopifyShopQueries: () => ({}),
  useShopifyShops: () => ({ shops: ref([]) }),
  shopifyAccessStateFor: () => ({ hasWriteAccess: false }),
  updateShopifyRemote: vi.fn(),
  useShopifyAccessScopes: () => ({}),
}));

vi.mock("@/db/appDbSync", () => ({
  refreshAfterMutation: vi.fn(),
}));

vi.mock("@/composables/useProductStores", () => ({
  useProductStores: () => ({ productStores: ref([]) }),
}));

vi.mock("@/composables/useSystemMessage", () => ({
  useSystemMessageRemotes: () => ({ remotes: ref([]), hydrated: ref(true) }),
}));

vi.mock("@/composables/useSeed", () => ({
  useSystemMessageTypes: () => ({ systemMessageTypes: ref([]), hydrated: ref(true) }),
  useTypedEnums: () => ({ enums: ref([]) }),
}));

vi.mock("@/composables/useServiceJobs", () => ({
  useServiceJobs: () => ({ records: ref([]), hydrated: ref(true) }),
}));

async function mountView() {
  const ShopifyConnectionDetails = (await import("@/views/ShopifyConnectionDetails.vue")).default;
  const wrapper = mount(ShopifyConnectionDetails, {
    props: { id: "SHOP_1" },
    global: {
      stubs: {
        IonBackButton: true,
        IonSelect: { template: "<div class='debug-select'><slot /></div>" },
        IonSelectOption: {
          props: ["value"],
          template: "<div class='debug-option' :data-value='value'><slot /></div>",
        },
      },
    },
  });
  await flushPromises();
  return wrapper;
}

describe("ShopifyConnectionDetails debug state permissions", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    harness.shopRecord = ref({ shopId: "SHOP_1", name: "Example Shop" });
  });

  it("hides the Debug section and loading option when the user lacks COMMON_ADMIN", async () => {
    harness.hasPermission.mockReturnValue(false);

    const wrapper = await mountView();

    expect(harness.hasPermission).toHaveBeenCalledWith("COMMON_ADMIN");
    expect(wrapper.text()).not.toContain("Connection detail state");
    expect(wrapper.find(".debug-select").exists()).toBe(false);
  });

  it("shows the Debug section including the Loading state option for COMMON_ADMIN users", async () => {
    harness.hasPermission.mockReturnValue(true);

    const wrapper = await mountView();

    expect(harness.hasPermission).toHaveBeenCalledWith("COMMON_ADMIN");
    expect(wrapper.text()).toContain("Connection detail state");
    const values = wrapper.findAll(".debug-option").map((node) => node.attributes("data-value"));
    expect(values).toContain("loading");
    expect(values).toContain("live");
  });
});
