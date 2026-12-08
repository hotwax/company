import { computed, reactive, ref, type Ref, unref } from "vue";
import { api, commonUtil, logger, translate } from "@common";
import { refreshAfterMutation } from "@/db/appDbSync";
import { onSessionCleared } from "./sessionScope";
import { carrierConfigsFor, isGatewayForCarrier } from "@/utils/shippingGateway";
import { CacheReconciliationError } from "@/utils/db/cacheReconciliationError";

const log = {
  error: (...args: any[]) => (typeof logger !== "undefined" && logger?.error ? logger.error(...args) : console.error(...args)),
  warn: (...args: any[]) => (typeof logger !== "undefined" && logger?.warn ? logger.warn(...args) : console.warn(...args)),
};

const safeApi = async (req: any) => {
  if (typeof api === "function") {
    return await api(req);
  }
  return { data: [] };
};

export type UnigateRemoteConfig = {
  systemMessageRemoteId: string;
  internalId?: string;
  description?: string;
  sendUrl?: string;
  hasKey?: boolean;
  authHeaderName?: string;
};

export type ShippingGatewayConfig = {
  shippingGatewayConfigId: string;
  description: string;
};

export type ShippingGatewayAuth = {
  shippingGatewayAuthId: string;
  shippingGatewayConfigId: string;
  tenantPartyId?: string;
  description?: string;
  baseUrl?: string;
  authHeaderName?: string;
  publicKey?: string;
  username?: string | null;
  password?: string | null;
};

export type ShippingCarrierConfig = {
  carrierConfigId?: string;
  carrierPartyId: string;
  productStoreId: string;
  facilityId?: string;
  gatewayAuthId: string;
  carrierAccountId?: string;
  customerNumber?: string;
  packagingType?: string;
  dropoffType?: string;
  labelSize?: string;
  labelImageType?: string;
  zplLabelImageType?: string;
  weightUomId?: string;
  smartPostHub?: string;
  physicalStoreLabelSize?: string;
  distributionCenterLabelSize?: string;
};

export type ShippingCarrierBillingConfig = {
  carrierBillingConfigId?: string;
  carrierPartyId: string;
  productStoreId: string;
  facilityId?: string;
  salesChannelEnumId?: string;
  billingAccountNumber?: string;
};

type FetchStatus = "none" | "pending" | "success" | "error";

const CARRIER_CONFIG_PAGE_SIZE = 250;
const CARRIER_CONFIG_MAX_PAGES = 40;

const unwrapList = (data: any, key?: string): any[] => {
  if (Array.isArray(data)) return data;
  if (key && Array.isArray(data?.[key])) return data[key];
  if (Array.isArray(data?.docs)) return data.docs;
  return [];
};

function assertUnigateMutation(response: any): void {
  if (commonUtil.hasError(response)) {
    throw response;
  }
}

/** Runs reads one after another, so no caller gets the state of a read that is still running. */
function queued<T>(read: (force: boolean) => Promise<T>) {
  let last: Promise<unknown> = Promise.resolve();

  return (force = false): Promise<T> => {
    const next = last.then(() => read(force));
    last = next.catch(() => undefined);

    return next;
  };
}

const state = reactive({
  unigateConfig: null as UnigateRemoteConfig | null,
  shippingGatewayConfigs: [] as ShippingGatewayConfig[],
  shippingGatewayAuths: [] as ShippingGatewayAuth[],
  shippingCarrierConfigs: [] as ShippingCarrierConfig[],
  shippingCarrierBillingConfigs: [] as ShippingCarrierBillingConfig[],
});

const status = reactive({
  config: "none" as FetchStatus,
  gatewayConfigs: "none" as FetchStatus,
  auths: "none" as FetchStatus,
  carrierConfigs: "none" as FetchStatus,
  billingConfigs: "none" as FetchStatus,
});

onSessionCleared(() => {
  state.unigateConfig = null;
  state.shippingGatewayConfigs = [];
  state.shippingGatewayAuths = [];
  state.shippingCarrierConfigs = [];
  state.shippingCarrierBillingConfigs = [];
  status.config = "none";
  status.gatewayConfigs = "none";
  status.auths = "none";
  status.carrierConfigs = "none";
  status.billingConfigs = "none";
});

// =============================================================================================
// Remote Tenant Reads & Writes
// =============================================================================================

export const fetchUnigateRemoteConfig = queued(async (force): Promise<UnigateRemoteConfig | null> => {
  if (!force && status.config === "success" && state.unigateConfig) return state.unigateConfig;

  status.config = "pending";
  try {
    const resp = await safeApi({
      url: "oms/systemMessageRemotes",
      method: "get",
      params: { systemMessageRemoteId: "UNIGATE_CONFIG" },
    });
    const list = unwrapList(resp.data, "systemMessageRemoteList");
    const found = list.find((item: any) => item.systemMessageRemoteId === "UNIGATE_CONFIG");
    if (found) {
      // Discard secrets (publicKey, password) from client state while projecting only safe readiness fields
      state.unigateConfig = {
        systemMessageRemoteId: found.systemMessageRemoteId,
        internalId: found.internalId,
        description: found.description,
        sendUrl: found.sendUrl,
        hasKey: Boolean(found.publicKey || found.password || found.hasKey),
        authHeaderName: found.authHeaderName,
      };
    } else {
      state.unigateConfig = null;
    }
    status.config = "success";
    return state.unigateConfig;
  } catch (err) {
    log.error("Failed to fetch UNIGATE_CONFIG", err);
    status.config = "error";
    return null;
  }
});

export async function updateUnigateConnection(payload: {
  sendUrl: string;
  internalId: string;
  publicKey?: string;
  password?: string;
  description?: string;
}): Promise<void> {
  const data: any = {
    systemMessageRemoteId: "UNIGATE_CONFIG",
    sendUrl: payload.sendUrl.trim(),
    internalId: payload.internalId.trim(),
    description: payload.description?.trim() || "Unigate configuration for shipping and communication integrations",
  };
  if (payload.publicKey?.trim()) {
    data.publicKey = payload.publicKey.trim();
  }
  if (payload.password?.trim()) {
    data.password = payload.password.trim();
  }

  const response: any = await safeApi({
    url: state.unigateConfig ? "oms/systemMessageRemotes/UNIGATE_CONFIG" : "oms/systemMessageRemotes",
    method: state.unigateConfig ? "put" : "post",
    data,
  });
  assertUnigateMutation(response);

  // Reconcile cache and propagate reconciliation errors
  await refreshAfterMutation("systemMessageRemote", { systemMessageRemoteId: "UNIGATE_CONFIG" });

  await fetchUnigateRemoteConfig(true);
}

// =============================================================================================
// Shipping Gateway Configs (Providers)
// =============================================================================================

export const fetchShippingGatewayConfigs = queued(async (force): Promise<ShippingGatewayConfig[]> => {
  if (!force && status.gatewayConfigs === "success" && state.shippingGatewayConfigs.length > 0) {
    return state.shippingGatewayConfigs;
  }

  status.gatewayConfigs = "pending";
  try {
    const resp = await safeApi({
      url: "oms/shipping/gatewayConfigs",
      method: "get",
    });
    assertUnigateMutation(resp);
    state.shippingGatewayConfigs = unwrapList(resp.data, "shipGatewayConfigList");
    status.gatewayConfigs = "success";
  } catch (err) {
    log.error("Failed to fetch shippingGatewayConfigs", err);
    status.gatewayConfigs = "error";
  }
  return state.shippingGatewayConfigs;
});

// =============================================================================================
// Shipping Gateway Auths (Carrier Credentials)
// =============================================================================================

export const fetchShippingGatewayAuths = queued(async (force): Promise<ShippingGatewayAuth[]> => {
  if (!force && status.auths === "success" && state.shippingGatewayAuths.length > 0) {
    return state.shippingGatewayAuths;
  }

  status.auths = "pending";
  try {
    const resp = await safeApi({
      url: "oms/shipping/gatewayAuths",
      method: "get",
    });
    assertUnigateMutation(resp);
    // Unigate returns every column; secrets are dropped here so they never reach app state.
    state.shippingGatewayAuths = unwrapList(resp.data, "shipAuthList")
      .map(({ password: _password, publicKey: _publicKey, ...auth }: any) => auth);
    status.auths = "success";
  } catch (err) {
    log.error("Failed to fetch shippingGatewayAuths", err);
    status.auths = "error";
  }
  return state.shippingGatewayAuths;
});

export async function createShippingGatewayAuth(data: {
  shippingGatewayAuthId?: string;
  shippingGatewayConfigId: string;
  description?: string;
  baseUrl?: string;
  username?: string;
  password?: string;
  publicKey?: string;
  authHeaderName?: string;
}): Promise<void> {
  const response: any = await safeApi({
    url: "oms/shipping/gatewayAuths",
    method: "post",
    data: {
      ...data,
      authHeaderName: data.authHeaderName || "Authorization",
    },
  });
  assertUnigateMutation(response);
  await fetchShippingGatewayAuths(true);
}

export async function updateShippingGatewayAuth(
  shippingGatewayAuthId: string,
  data: Partial<ShippingGatewayAuth>
): Promise<void> {
  const response: any = await safeApi({
    url: `oms/shipping/gatewayAuths/${shippingGatewayAuthId}`,
    method: "put",
    data,
  });
  assertUnigateMutation(response);
  await fetchShippingGatewayAuths(true);
}

export async function deleteShippingGatewayAuth(shippingGatewayAuthId: string): Promise<void> {
  const response: any = await safeApi({
    url: `oms/shipping/gatewayAuths/${shippingGatewayAuthId}`,
    method: "delete",
  });
  assertUnigateMutation(response);
  await fetchShippingGatewayAuths(true);
}

// =============================================================================================
// Shipping Carrier Configurations (OMS Carrier to Unigate Mappings)
// =============================================================================================

export const fetchShippingCarrierConfigs = queued(async (force): Promise<ShippingCarrierConfig[]> => {
  if (!force && status.carrierConfigs === "success" && state.shippingCarrierConfigs.length > 0) {
    return state.shippingCarrierConfigs;
  }

  status.carrierConfigs = "pending";
  try {
    // Read from poorti: the oms/shipping list hides rows without a tenantPartyId, which label
    // generation still uses. Writes stay on oms/shipping so new rows are stamped with the tenant.
    const rows: ShippingCarrierConfig[] = [];
    let complete = false;
    for(let pageIndex = 0; pageIndex < CARRIER_CONFIG_MAX_PAGES; pageIndex++) {
      const resp = await safeApi({
        url: "poorti/carrierConfigs",
        method: "get",
        params: { pageIndex, pageSize: CARRIER_CONFIG_PAGE_SIZE },
      });
      assertUnigateMutation(resp);
      const page: any = Array.isArray(resp.data) ? resp.data : resp.data?.carrierConfigList;
      if(!Array.isArray(page)) {throw new Error("Unsupported carrier configuration response");}
      rows.push(...page);
      if(page.length < CARRIER_CONFIG_PAGE_SIZE) {
        complete = true;
        break;
      }
    }
    if(!complete) {throw new Error("Carrier configuration list is incomplete");}
    state.shippingCarrierConfigs = rows;
    status.carrierConfigs = "success";
  } catch (err) {
    log.error("Failed to fetch shippingCarrierConfigs", err);
    status.carrierConfigs = "error";
  }
  return state.shippingCarrierConfigs;
});

export async function saveShippingCarrierConfig(data: ShippingCarrierConfig): Promise<void> {
  const response: any = await safeApi({
    url: "oms/shipping/carrierConfigs",
    method: "post",
    data,
  });
  assertUnigateMutation(response);
  await fetchShippingCarrierConfigs(true);
  // The row is saved; callers must not offer to create it again.
  if(status.carrierConfigs === "error") {
    throw new CacheReconciliationError("shippingCarrierConfig", { carrierConfigId: data.carrierConfigId });
  }
}

/**
 * Saves one carrier configuration. The entity has no unique key on carrier, store and facility, so a
 * new row first re-reads the list and refuses to add a second, or to replace one it was not shown.
 */
export async function saveCarrierStoreConfig(data: ShippingCarrierConfig): Promise<void> {
  if(!data.carrierConfigId) {
    const rows = await fetchShippingCarrierConfigs(true);
    if(status.carrierConfigs === "error") {
      throw new Error(translate("Existing carrier configurations could not be read."));
    }
    if(carrierConfigsFor(rows, data.carrierPartyId, data.productStoreId, data.facilityId || "").length) {
      throw new Error(translate("These settings already exist. Edit them instead."));
    }
  }
  await saveShippingCarrierConfig(data);
}

export async function deleteShippingCarrierConfig(carrierConfigId: string): Promise<void> {
  const response: any = await safeApi({
    url: `oms/shipping/carrierConfigs/${carrierConfigId}`,
    method: "delete",
  });
  assertUnigateMutation(response);
  await fetchShippingCarrierConfigs(true);
}

/** Deletes a credential only after a fresh read shows that no shipping setting uses it. */
export async function deleteUnusedGatewayAuth(shippingGatewayAuthId: string): Promise<void> {
  const rows = await fetchShippingCarrierConfigs(true);
  if(status.carrierConfigs === "error") {
    throw new Error(translate("Existing carrier configurations could not be read."));
  }
  if(rows.some((row) => row.gatewayAuthId === shippingGatewayAuthId)) {
    throw new Error(translate("Choose other credentials in the shipping settings that use these before deleting them."));
  }
  await deleteShippingGatewayAuth(shippingGatewayAuthId);
}

// =============================================================================================
// Shipping Carrier Billing Configurations
// =============================================================================================

export async function fetchShippingCarrierBillingConfigs(force = false): Promise<ShippingCarrierBillingConfig[]> {
  if (status.billingConfigs === "pending") return state.shippingCarrierBillingConfigs;
  if (!force && status.billingConfigs === "success" && state.shippingCarrierBillingConfigs.length > 0) {
    return state.shippingCarrierBillingConfigs;
  }

  status.billingConfigs = "pending";
  try {
    const resp = await safeApi({
      url: "oms/shipping/carrierBillingConfigs",
      method: "get",
    });
    state.shippingCarrierBillingConfigs = unwrapList(resp.data, "billingConfigList");
    status.billingConfigs = "success";
  } catch (err) {
    log.error("Failed to fetch shippingCarrierBillingConfigs", err);
    status.billingConfigs = "error";
  }
  return state.shippingCarrierBillingConfigs;
}

export async function saveShippingCarrierBillingConfig(data: ShippingCarrierBillingConfig): Promise<void> {
  const response: any = await safeApi({
    url: "oms/shipping/carrierBillingConfigs",
    method: "post",
    data,
  });
  assertUnigateMutation(response);
  await fetchShippingCarrierBillingConfigs(true);
}

export async function deleteShippingCarrierBillingConfig(carrierBillingConfigId: string): Promise<void> {
  const response: any = await safeApi({
    url: `oms/shipping/carrierBillingConfigs/${carrierBillingConfigId}`,
    method: "delete",
  });
  assertUnigateMutation(response);
  await fetchShippingCarrierBillingConfigs(true);
}

// =============================================================================================
// Composable Hook
// =============================================================================================

export function useUnigate() {
  const isConfigured = computed(() => {
    const cfg = state.unigateConfig;
    return Boolean(cfg?.internalId && cfg?.sendUrl);
  });

  const tenantId = computed(() => state.unigateConfig?.internalId || "");
  const sendUrl = computed(() => state.unigateConfig?.sendUrl || "");
  const hasKey = computed(() => Boolean(state.unigateConfig?.hasKey));

  const refreshAll = async () => {
    await Promise.allSettled([
      fetchUnigateRemoteConfig(true),
      fetchShippingGatewayConfigs(true),
      fetchShippingGatewayAuths(true),
      fetchShippingCarrierConfigs(true),
      fetchShippingCarrierBillingConfigs(true),
    ]);
  };

  return {
    unigateConfig: computed(() => state.unigateConfig),
    shippingGatewayConfigs: computed(() => state.shippingGatewayConfigs),
    shippingGatewayAuths: computed(() => state.shippingGatewayAuths),
    shippingCarrierConfigs: computed(() => state.shippingCarrierConfigs),
    shippingCarrierBillingConfigs: computed(() => state.shippingCarrierBillingConfigs),
    status: computed(() => status),
    isConfigured,
    tenantId,
    sendUrl,
    hasKey,
    refreshAll,
    fetchUnigateRemoteConfig,
    updateUnigateConnection,
    fetchShippingGatewayConfigs,
    fetchShippingGatewayAuths,
    createShippingGatewayAuth,
    updateShippingGatewayAuth,
    deleteShippingGatewayAuth,
    fetchShippingCarrierConfigs,
    saveShippingCarrierConfig,
    deleteShippingCarrierConfig,
    fetchShippingCarrierBillingConfigs,
    saveShippingCarrierBillingConfig,
    deleteShippingCarrierBillingConfig,
  };
}

export function useCarrierUnigateReadiness(carrierPartyIdRef: Ref<string | undefined> | string) {
  const { isConfigured, shippingGatewayConfigs, shippingGatewayAuths, shippingCarrierConfigs } = useUnigate();

  const carrierPartyId = computed(() => unref(carrierPartyIdRef));

  const carrierConfigs = computed(() => {
    const party = carrierPartyId.value;
    if (!party) return [];
    return shippingCarrierConfigs.value.filter((cfg) => cfg.carrierPartyId === party);
  });

  const matchingAuths = computed(() => {
    const used = new Set(carrierConfigs.value.map((cfg) => cfg.gatewayAuthId));
    // A carrier that is not a gateway itself (an aggregator labels it) can use any credential.
    const gateways = shippingGatewayConfigs.value;
    if (gateways.length && !gateways.some((cfg) => isGatewayForCarrier(cfg.shippingGatewayConfigId, carrierPartyId.value))) {
      return shippingGatewayAuths.value;
    }
    return shippingGatewayAuths.value.filter((auth) =>
      used.has(auth.shippingGatewayAuthId) || isGatewayForCarrier(auth.shippingGatewayConfigId, carrierPartyId.value));
  });

  const tenantStatus = computed<"ready" | "loading" | "unavailable">(() => {
    if (status.config === "pending") return "loading";
    return isConfigured.value ? "ready" : "unavailable";
  });

  const credentialStatus = computed<"ready" | "loading" | "unavailable">(() => {
    if (status.auths === "pending") return "loading";
    if (!isConfigured.value) return "unavailable";
    return matchingAuths.value.length > 0 ? "ready" : "unavailable";
  });

  const storeLinkStatus = computed<"ready" | "loading" | "unavailable">(() => {
    if (status.carrierConfigs === "pending") return "loading";
    if (!isConfigured.value) return "unavailable";
    return carrierConfigs.value.length > 0 ? "ready" : "unavailable";
  });

  const addressValidationStatus = computed<"ready" | "loading" | "unavailable">(() => {
    const party = (carrierPartyId.value || "").toUpperCase();
    if (party !== "FEDEX" && party !== "_NA_") return "unavailable";
    return isConfigured.value && credentialStatus.value === "ready" ? "ready" : "unavailable";
  });

  return {
    carrierPartyId,
    matchingAuths,
    carrierConfigs,
    tenantStatus,
    credentialStatus,
    storeLinkStatus,
    addressValidationStatus,
  };
}
