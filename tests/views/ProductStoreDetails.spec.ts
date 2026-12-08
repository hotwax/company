// @vitest-environment jsdom
import { IonInput, IonProgressBar, IonToggle } from "@ionic/vue";
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { onMounted, ref } from "vue";

const harness = vi.hoisted(() => ({
  productStore: undefined as any,
  settings: undefined as any,
  load: vi.fn(),
  reloadDetail: vi.fn(),
  reloadSettings: vi.fn(),
  updateStore: vi.fn(),
  saveSettings: vi.fn(),
  emit: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock("@ionic/vue", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  onIonViewWillEnter: (cb: any) => onMounted(cb),
}));

vi.mock("@common", () => ({
  commonUtil: {
    hasError: (resp: any) => Boolean(resp?.data?._ERROR_MESSAGE_),
    getErrorMessage: (err: any) => err?.message ?? "",
    showToast: harness.showToast,
  },
  emitter: { emit: harness.emit },
  logger: { error: vi.fn() },
  translate: (key: string) => key,
}));

vi.mock("@/composables/useProductStores", () => ({
  useProductStoreDetail: () => ({
    current: harness.productStore,
    settings: harness.settings,
    hydrated: ref(true),
    loading: ref(false),
    load: harness.load,
    reloadDetail: harness.reloadDetail,
    reloadSettings: harness.reloadSettings,
  }),
  useProductStoreMutations: () => ({
    updateStore: harness.updateStore,
    saveSettings: harness.saveSettings,
  }),
}));

vi.mock("@/router", () => ({
  default: { push: vi.fn() },
}));

async function mountView() {
  const ProductStoreDetails = (await import("@/views/ProductStoreDetails.vue")).default;
  const wrapper = mount(ProductStoreDetails, {
    props: { productStoreId: "ADOC_STORE" },
    global: {
      stubs: {
        IonBackButton: true,
        IonInput: true,
        IonTextarea: true,
        IonToggle: true,
        IonProgressBar: true,
      },
    },
  });
  await flushPromises();
  return wrapper;
}

describe("ProductStoreDetails", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    harness.productStore = ref({
      productStoreId: "ADOC_STORE",
      storeName: "ADOC Store",
      companyName: "ADOC",
      viewCartOnAdd: "N",
    });
    harness.settings = ref({});
    harness.load.mockResolvedValue(undefined);
    harness.reloadDetail.mockResolvedValue(undefined);
    harness.reloadSettings.mockResolvedValue(undefined);
    harness.updateStore.mockResolvedValue({ data: {} });
    harness.saveSettings.mockResolvedValue({ data: {} });
  });

  it("submits only the changed field, locks the store partition until detail reload finishes, and avoids presentLoader", async () => {
    let resolveUpdate!: (value: any) => void;
    let resolveReload!: () => void;
    harness.updateStore.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveUpdate = resolve;
      }),
    );
    harness.reloadDetail.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        resolveReload = resolve;
      }),
    );

    const wrapper = await mountView();
    harness.emit.mockClear();

    const inputs = wrapper.findAllComponents(IonInput);
    const storeNameInput = inputs.find((input) => input.props("label") === "Store name");
    const companyNameInput = inputs.find((input) => input.props("label") === "Company name");
    const demoToggleItem = wrapper.findAll("ion-item").find((item) => item.text().includes("viewCartOnAdd"));
    const demoToggle = demoToggleItem?.findComponent(IonToggle);

    expect(storeNameInput).toBeDefined();
    expect(companyNameInput).toBeDefined();
    expect(demoToggle).toBeDefined();

    storeNameInput!.vm.$emit("ionBlur", { detail: { value: "ADOC Renamed" } });
    await flushPromises();

    // Only the changed field is sent (no stale sibling fields spread from productStore).
    expect(harness.updateStore).toHaveBeenCalledOnce();
    expect(harness.updateStore).toHaveBeenCalledWith({
      productStoreId: "ADOC_STORE",
      storeName: "ADOC Renamed",
    });
    // Non-blocking save: no modal loader emitted, partition controls locked while pending.
    expect(harness.emit).not.toHaveBeenCalledWith("presentLoader");
    expect(wrapper.findComponent(IonProgressBar).exists()).toBe(true);
    expect(companyNameInput!.props("readonly")).toBe(true);
    expect(demoToggle!.props("disabled")).toBe(true);

    // Concurrent edit attempt on another field/toggle while write+reload is pending is ignored.
    companyNameInput!.vm.$emit("ionBlur", { detail: { value: "Changed Co" } });
    await demoToggle!.trigger("click");
    expect(harness.updateStore).toHaveBeenCalledTimes(1);

    resolveUpdate({ data: {} });
    await flushPromises();
    // Partition remains locked until reloadDetail() reconciles the store record.
    expect(wrapper.findComponent(IonProgressBar).exists()).toBe(true);
    expect(demoToggle!.props("disabled")).toBe(true);

    resolveReload();
    await flushPromises();
    expect(wrapper.findComponent(IonProgressBar).exists()).toBe(false);
    expect(demoToggle!.props("disabled")).toBe(false);
  });
});
