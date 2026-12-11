<template>
  <ion-page>
    <ion-header :translucent="true">
      <ion-toolbar>
        <ion-buttons slot="start">
          <ion-button aria-label="Back" @click="navigateBack">
            <ion-icon slot="icon-only" :icon="arrowBackOutline" />
          </ion-button>
        </ion-buttons>
        <ion-title>{{ translate("Shipment methods") }}</ion-title>
        <ion-buttons slot="end">
          <ion-button aria-label="Create shipment method" :disabled="!carriers.length" @click="openCreateModal()">
            <ion-icon slot="icon-only" :icon="addOutline" />
          </ion-button>
        </ion-buttons>
      </ion-toolbar>
    </ion-header>

    <ion-content class="methods-content">
      <div class="header ion-margin-top">
        <ion-item lines="none">
          <ion-icon slot="start" :icon="shieldCheckmarkOutline" />
          <ion-label>
            {{ translate("Map shipment methods") }}
            <p>{{ translate("For synchronization to work correctly, shipment methods from Shopify must be mapped to Hotwax shipment method types.") }}</p>
          </ion-label>
        </ion-item>
      </div>

      <ion-segment v-if="carriers.length" v-model="selectedCarrierPartyId" scrollable>
        <ion-segment-button v-for="carrier in carriers" :key="carrier.partyId" :value="carrier.partyId">
          <ion-label>{{ carrier.groupName || carrier.partyId }}</ion-label>
        </ion-segment-button>
      </ion-segment>

      <div v-if="isLoading">
        <div class="list-item ion-padding-end" v-for="i in 5" :key="i">
          <ion-item lines="none">
            <ion-icon slot="start" :icon="airplaneOutline" />
            <ion-label>
              <ion-skeleton-text animated style="width: 60%" />
              <p><ion-skeleton-text animated style="width: 40%" /></p>
            </ion-label>
          </ion-item>
          <div class="ion-text-center">
            <ion-skeleton-text animated style="width: 80px; height: 32px; border-radius: 16px;" />
          </div>
        </div>
      </div>

      <div v-else class="list-item ion-padding-end" v-for="shipmentMethod in filteredShipmentMethods" :key="shipmentMethod.productStoreShipMethId">
        <ion-item lines="none">
          <ion-icon slot="start" :icon="airplaneOutline" />
          <ion-label>
            {{ getShipmentMethodDesc(shipmentMethod.shipmentMethodTypeId) }}
            <p>{{ shipmentMethod.shipmentMethodTypeId }}</p>
          </ion-label>
        </ion-item>

        <!-- Shopify names: changes stay a draft until the page's save button -->
        <div class="ion-text-end mapping-container">
          <ion-chip outline v-for="name in getShopifyNames(shipmentMethod.shipmentMethodTypeId)" :key="name" :color="isUnsavedName(shipmentMethod.shipmentMethodTypeId, name) ? 'primary' : undefined" @click="startEdit(shipmentMethod.shipmentMethodTypeId, name)">
            <ion-label>{{ name }}</ion-label>
            <ion-icon :icon="closeCircleOutline" :aria-label="translate('Remove')" @click.stop="removeName(shipmentMethod.shipmentMethodTypeId, name)" />
          </ion-chip>
          <ion-chip outline color="medium" class="removed-name" v-for="name in getRemovedNames(shipmentMethod.shipmentMethodTypeId)" :key="`removed-${name}`">
            <ion-label>{{ name }}</ion-label>
            <ion-icon :icon="arrowUndoOutline" :aria-label="translate('Undo')" @click.stop="undoRemove(shipmentMethod.shipmentMethodTypeId, name)" />
          </ion-chip>
          <div v-if="editing?.key === methodKey(shipmentMethod.shipmentMethodTypeId)" class="edit-controls">
            <ion-input autofocus :placeholder="translate('Shopify Name')" v-model="editText" class="inline-input" @keyup.enter="applyEdit()" />
            <ion-button fill="clear" :aria-label="translate('Done')" @click.stop="applyEdit()">
              <ion-icon slot="icon-only" :icon="checkmarkOutline" />
            </ion-button>
          </div>
          <ion-button v-else size="small" fill="outline" @click="startEdit(shipmentMethod.shipmentMethodTypeId, '')">
            <ion-icon :icon="addOutline" slot="start"/>
            <ion-label>{{ translate("Shopify name") }}</ion-label>
          </ion-button>
        </div>
      </div>

      <ion-modal :is-open="showCreateShipmentMethodModal" @didDismiss="closeCreateShipmentMethodModal">
        <ion-header>
          <ion-toolbar>
            <ion-buttons slot="start">
              <ion-button @click="closeCreateShipmentMethodModal()">
                <ion-icon slot="icon-only" :icon="closeOutline" />
              </ion-button>
            </ion-buttons>
            <ion-title>{{ translate("Create shipment method") }}</ion-title>
          </ion-toolbar>
        </ion-header>

        <ion-content>
          <ion-list>
            <ion-item v-if="carriers.length > 1">
              <ion-select :label="translate('Carrier')" :placeholder="translate('Select')" v-model="createShipmentCarrierPartyId" interface="popover">
                <ion-select-option v-for="carrier in carriers" :key="carrier.partyId" :value="carrier.partyId">
                  {{ carrier.groupName || carrier.partyId }}
                </ion-select-option>
              </ion-select>
            </ion-item>

            <ion-item>
              <ion-input v-model="description" :label="translate('Shipment method name')" label-placement="stacked" :placeholder="translate('e.g. Standard Shipping')" :maxlength="60" @ionInput="onDescriptionInput" />
            </ion-item>
            <ion-item lines="none">
              <ion-label class="ion-text-wrap">
                <p>{{ translate("Hotwax ID") }}: <ion-text color="primary">{{ derivedId || "—" }}</ion-text></p>
              </ion-label>
            </ion-item>

            <ion-item>
              <ion-input v-model="shopifyShippingMethod" :label="translate('Shopify name')" label-placement="stacked" :placeholder="translate('Shopify shipping method name')" />
            </ion-item>
          </ion-list>
        </ion-content>

        <ion-fab slot="fixed" vertical="bottom" horizontal="end">
          <ion-fab-button :disabled="!canSave" @click="createShipmentMethod()">
            <ion-icon :icon="saveOutline" />
          </ion-fab-button>
        </ion-fab>
      </ion-modal>

      <ion-fab vertical="bottom" horizontal="end" slot="fixed">
        <ion-fab-button :disabled="!isDirty" :aria-label="translate('Save')" @click="saveAllDirtyMappings()">
          <ion-icon :icon="saveOutline" />
        </ion-fab-button>
      </ion-fab>
    </ion-content>
  </ion-page>
</template>

<script setup lang="ts">
import { useShopifyCarrierShipments, useShopifyShop, useShopifyShopMutations } from "@/composables/useShopify";
import { useShipmentMethodTypeMutations, useShipmentMethodTypes } from "@/composables/useSeed";
import { useProductStoreMutations, useProductStoreShippingMethods } from "@/composables/useProductStores";
import { resyncDomain } from "@/db/appDbSync";
import {
  CACHE_RECONCILIATION_ERROR_MESSAGE,
  isCacheReconciliationError,
} from "@/utils/db/cacheReconciliationError";
import { alertController, IonButton, IonButtons, IonChip, IonContent, IonFab, IonFabButton, IonHeader, IonIcon, IonInput, IonItem, IonLabel, IonList, IonModal, IonPage, IonSegment, IonSegmentButton, IonSelect, IonSelectOption, IonSkeletonText, IonText, IonTitle, IonToolbar, onIonViewWillEnter } from "@ionic/vue";
import { addOutline, airplaneOutline, arrowBackOutline, arrowUndoOutline, checkmarkOutline, closeCircleOutline, closeOutline, saveOutline, shieldCheckmarkOutline } from 'ionicons/icons'
import { commonUtil, emitter, logger, translate } from '@common'
import { computed, nextTick, ref, watch } from "vue";
import { onBeforeRouteLeave, useRouter } from "vue-router";
import { shouldPopHistoryOnBack } from "@/utils/navigation";

const props = defineProps(['id']);
const shopMutations = useShopifyShopMutations(props.id);
const { createShipmentMethodType } = useShipmentMethodTypeMutations();
// Unsaved Shopify names of each changed method, by `${carrierPartyId}_${shipmentMethodTypeId}`.
// Adds, renames and removals only change this draft; the page's save button sends it.
const draftNames = ref<Record<string, { carrierPartyId: string; shipmentMethodTypeId: string; names: string[] }>>({});
// The one open text box: `original` is the name being renamed ("" when adding one).
const editing = ref<{ key: string; shipmentMethodTypeId: string; original: string } | null>(null);
const editText = ref("");
const { record: shopRecord, hydrated: shopHydrated } = useShopifyShop(props.id);
const shop = computed<any>(() => shopRecord.value ?? {});
const productStoreId = computed<string | undefined>(() => shop.value.productStoreId);
const selectedCarrierPartyId = ref("");

const { shipmentMethodTypes } = useShipmentMethodTypes();
const {
  shippingMethods: productStoreShipmentMethods,
  hydrated: shipmentMethodsHydrated,
} = useProductStoreShippingMethods(productStoreId);
const {
  allByCarrierAndMethod: shopifyShopsCarrierShipments,
  hydrated: carrierMappingsHydrated,
} = useShopifyCarrierShipments(props.id);
// Skeleton only until every cache needed to resolve and render this shop emits.
const isLoading = computed(() =>
  !shopHydrated.value || !shipmentMethodsHydrated.value || !carrierMappingsHydrated.value);
const backHref = computed(() => {
  const returnTo = new URLSearchParams(window.location.search).get("returnTo")
  return returnTo || `/shopify-connection-details/${props.id}`
})

const carriers = computed(() => {
  const carrierMap: any = {};
  (productStoreShipmentMethods.value || []).forEach((sm: any) => {
    if (sm.partyId) {
      carrierMap[sm.partyId] = sm.groupName || sm.partyId;
    }
  });
  return Object.entries(carrierMap).map(([partyId, groupName]) => ({ partyId, groupName }));
});

const filteredShipmentMethods = computed(() => {
  const now = Date.now();
  return (productStoreShipmentMethods.value || []).filter((sm: any) => 
    sm.partyId === selectedCarrierPartyId.value &&
    (!sm.fromDate || sm.fromDate <= now) &&
    (!sm.thruDate || sm.thruDate > now)
  );
});

const isDirty = computed(() => Object.keys(draftNames.value).length > 0
  || Boolean(editing.value && editText.value.trim() !== editing.value.original));


watch(carriers, (newCarriers) => {
  if (newCarriers.length && !selectedCarrierPartyId.value) {
    selectedCarrierPartyId.value = newCarriers[0].partyId;
  }
})

function getShipmentMethodDesc(shipmentMethodTypeId: string) {
  const shipmentMethodType = shipmentMethodTypes.value.find((type: any) => type.shipmentMethodTypeId === shipmentMethodTypeId);
  return shipmentMethodType ? shipmentMethodType.description : shipmentMethodTypeId;
}

function methodKey(shipmentMethodTypeId: string) {
  return `${selectedCarrierPartyId.value}_${shipmentMethodTypeId}`;
}

function savedNames(key: string): string[] {
  return (shopifyShopsCarrierShipments.value[key] || [])
    .map((mapping: any) => mapping.shopifyShippingMethod)
    .filter(Boolean)
    .sort();
}

function currentNames(key: string): string[] {
  return draftNames.value[key]?.names ?? savedNames(key);
}

// Every Shopify name the method has with the unsaved changes applied; a method can have several.
function getShopifyNames(shipmentMethodTypeId: string): string[] {
  const key = methodKey(shipmentMethodTypeId);
  return currentNames(key).filter((name) => !(editing.value?.key === key && editing.value.original === name));
}

function isUnsavedName(shipmentMethodTypeId: string, name: string) {
  return !savedNames(methodKey(shipmentMethodTypeId)).includes(name);
}

function getRemovedNames(shipmentMethodTypeId: string): string[] {
  const key = methodKey(shipmentMethodTypeId);
  return draftNames.value[key] ? savedNames(key).filter((name) => !draftNames.value[key].names.includes(name)) : [];
}

function setDraft(shipmentMethodTypeId: string, names: string[]) {
  const key = methodKey(shipmentMethodTypeId);
  const next = [...new Set(names)].sort();
  if(next.join("\u0000") === savedNames(key).join("\u0000")) {
    delete draftNames.value[key];
    return;
  }
  draftNames.value[key] = { carrierPartyId: selectedCarrierPartyId.value, shipmentMethodTypeId, names: next };
}

// A Shopify name is one mapping per shop, so it can belong to only one method.
function methodWithName(name: string, exceptKey: string) {
  const keys = new Set([...Object.keys(shopifyShopsCarrierShipments.value), ...Object.keys(draftNames.value)]);
  return [...keys].find((key) => key !== exceptKey && currentNames(key).includes(name));
}

async function startEdit(shipmentMethodTypeId: string, shopifyName: string) {
  editing.value = { key: methodKey(shipmentMethodTypeId), shipmentMethodTypeId, original: shopifyName };
  editText.value = shopifyName;
  await nextTick();
  const input = document.querySelector('ion-input[autofocus]') as any;
  if (input) {
    input.setFocus();
    const nativeInput = await input.getInputElement();
    nativeInput.select();
  }
}

// Puts the open text box into the draft; returns false when the name cannot be used.
function applyEdit() {
  if(!editing.value) {return true;}
  const { key, shipmentMethodTypeId, original } = editing.value;
  const name = editText.value.trim();

  if(name && name !== original && methodWithName(name, key)) {
    commonUtil.showToast(translate("This Shopify name is already mapped to another shipment method"));
    return false;
  }

  editing.value = null;
  if(name !== original) {
    setDraft(shipmentMethodTypeId, [...currentNames(key).filter((existing) => existing !== original), ...(name ? [name] : [])]);
  }
  return true;
}

function removeName(shipmentMethodTypeId: string, name: string) {
  setDraft(shipmentMethodTypeId, currentNames(methodKey(shipmentMethodTypeId)).filter((existing) => existing !== name));
}

function undoRemove(shipmentMethodTypeId: string, name: string) {
  setDraft(shipmentMethodTypeId, [...currentNames(methodKey(shipmentMethodTypeId)), name]);
}

// Returns whether everything saved, so leaving the page waits for a save that did not happen.
async function saveAllDirtyMappings() {
  if(!applyEdit()) {return false;}
  let saved = true;

  const drafts = Object.entries(draftNames.value);
  const removals = drafts.flatMap(([key, draft]) => savedNames(key).filter((name) => !draft.names.includes(name)));
  const additions = drafts.flatMap(([key, draft]) =>
    draft.names.filter((name) => !savedNames(key).includes(name)).map((name) => ({ draft, name })));

  emitter.emit("presentLoader");
  try {
    // Every delete lands before any create, so moving a name from one method to another cannot collide
    // with the name's own row.
    await Promise.all(removals.map(async (shopifyShippingMethod) => {
      const resp = await shopMutations.deleteCarrierShipment({ shopifyShippingMethod }, { refresh: false });
      if(commonUtil.hasError(resp)) {
        throw resp.data;
      }
    }));

    await Promise.all(additions.map(async ({ draft, name }) => {
      const resp = await shopMutations.saveCarrierShipment({
        shipmentMethodTypeId: draft.shipmentMethodTypeId,
        shopifyShippingMethod: name,
        carrierPartyId: draft.carrierPartyId
      }, { refresh: false });
      if(commonUtil.hasError(resp)) {
        throw resp.data;
      }
    }));
    draftNames.value = {};
    commonUtil.showToast(translate("All mappings saved successfully"));
  } catch (error) {
    const serverError = commonUtil.getErrorMessage(error);
    logger.error(error);
    commonUtil.showToast(`${translate("Failed to save some mappings")}. ${serverError}`);
    saved = false;
  }
  // Also after a partial failure: what did save then stops showing as unsaved.
  await shopMutations.refreshCarrierShipments().catch((error: unknown) => logger.error(error));
  emitter.emit("dismissLoader");
  return saved;
}

async function confirmLeaveWithDirtyMappings() {
  if (!isDirty.value) {
    return true;
  }

  return new Promise<boolean>((resolve) => {
    alertController.create({
      header: translate("Unsaved changes"),
      message: translate("You have unsaved changes. Would you like to save them before leaving?"),
      buttons: [
        {
          text: translate("Discard"),
          role: "destructive",
          handler: () => {
            resolve(true);
          }
        },
        {
          text: translate("Cancel"),
          role: "cancel",
          handler: () => {
            resolve(false);
          }
        },
        {
          text: translate("Save"),
          handler: async () => {
            resolve(await saveAllDirtyMappings());
          }
        }
      ]
    }).then(alert => alert.present());
  });
}

const router = useRouter();

onBeforeRouteLeave(() => confirmLeaveWithDirtyMappings());

function navigateBack() {
  // POP the entry we came from; do not push. Pushing left this page sitting ahead of the connection
  // detail page in history, so its ion-back-button walked forward into here instead of reaching
  // /shopify — an inescapable loop. See `shouldPopHistoryOnBack`.
  if (shouldPopHistoryOnBack(window.location.search, router.options.history.state?.back)) {
    router.back();
    return;
  }
  router.replace(backHref.value);
}

const showCreateShipmentMethodModal = ref(false);
const description = ref("");
const shopifyShippingMethod = ref("");
const createShipmentCarrierPartyId = ref("");
// A later stage may fail after an earlier POST already committed. Retain those exact identities
// across modal retries so retrying resumes the pipeline instead of replaying a create.
const committedShipmentMethodTypeIds = new Set<string>();
const committedProductStoreAssociations = new Set<string>();
const pendingCreateReconciliationDomains = new Set<string>();

// Auto-derive the shipment method type id from the description (uppercase, non-alphanumeric -> underscore).
const derivedId = computed(() => description.value
  .trim()
  .toUpperCase()
  .replace(/[^A-Z0-9]+/g, "_")
  .replace(/^_+|_+$/g, "")
);

const canSave = computed(() => Boolean(derivedId.value && shopifyShippingMethod.value.trim() && createShipmentCarrierPartyId.value));

function onDescriptionInput() {
  // keep description as typed; derivedId recomputes reactively
}

function openCreateModal() {
  // Seed fresh modal state (formerly the modal's ref initializers via componentProps).
  description.value = "";
  shopifyShippingMethod.value = "";
  createShipmentCarrierPartyId.value = selectedCarrierPartyId.value || (carriers.value[0]?.partyId ?? "");
  showCreateShipmentMethodModal.value = true;
}

function closeCreateShipmentMethodModal() {
  showCreateShipmentMethodModal.value = false;
}

function rememberReconciliationFailure(error: unknown, fallbackDomains: string[]): boolean {
  if(!isCacheReconciliationError(error)) {return false;}

  const reportedDomains = Array.isArray(error.failedDomains) && error.failedDomains.length
    ? error.failedDomains
    : (error.domain ? [error.domain] : fallbackDomains);
  reportedDomains.forEach((domain) => pendingCreateReconciliationDomains.add(domain));

  return true;
}

async function runCommittedCreateStage(
  action: () => Promise<unknown>,
  markCommitted: () => void,
  reconciliationDomains: string[],
) {
  try {
    await action();
  } catch (error) {
    if(!rememberReconciliationFailure(error, reconciliationDomains)) {throw error;}
  }

  markCommitted();
}

async function retryPendingCreateReconciliation() {
  const domains = [...pendingCreateReconciliationDomains];
  const results = await Promise.allSettled(domains.map((domain) => resyncDomain(domain)));
  results.forEach((result, index) => {
    if(result.status === "fulfilled") {
      pendingCreateReconciliationDomains.delete(domains[index]);
    }
  });
}

async function createShipmentMethod() {
  if(!canSave.value) {return;}

  const shipmentMethodTypeId = derivedId.value;
  const resolvedProductStoreId = String(shop.value.productStoreId ?? "").trim();
  const associationKey =
    `${resolvedProductStoreId}\u0000${createShipmentCarrierPartyId.value}\u0000${shipmentMethodTypeId}`;
  emitter.emit("presentLoader");

  try {
    // 1. Create the shipment method type if it does not already exist.
    const typeExists = shipmentMethodTypes.value.some((type: any) => type.shipmentMethodTypeId === shipmentMethodTypeId);
    if(!typeExists && !committedShipmentMethodTypeIds.has(shipmentMethodTypeId)) {
      await runCommittedCreateStage(
        // Resyncs the shipmentMethodType cache itself.
        () => createShipmentMethodType({
          shipmentMethodTypeId,
          description: description.value.trim(),
        }),
        () => committedShipmentMethodTypeIds.add(shipmentMethodTypeId),
        ["shipmentMethodType"],
      );
    }

    // 2. Associate the shipment method type with the product store + carrier so it appears as a row.
    if(!committedProductStoreAssociations.has(associationKey)) {
      await runCommittedCreateStage(
        () => useProductStoreMutations(resolvedProductStoreId).addShipmentMethod({
          shipmentMethodTypeId,
          partyId: createShipmentCarrierPartyId.value,
          roleTypeId: "CARRIER",
        }),
        () => committedProductStoreAssociations.add(associationKey),
        ["productStoreShippingMethod", "productStoreShipmentCount"],
      );
    }

    // 3. Create the Shopify carrier-shipment mapping (the identification).
    try {
      // Use the mutation's own refresh so a committed mapping whose refetch fails is stage-aware.
      const mappingResp = await shopMutations.saveCarrierShipment({
        shipmentMethodTypeId,
        shopifyShippingMethod: shopifyShippingMethod.value.trim(),
        carrierPartyId: createShipmentCarrierPartyId.value,
      });
      if(commonUtil.hasError(mappingResp)) {
        throw mappingResp.data;
      }
    } catch (error) {
      if(!rememberReconciliationFailure(error, ["shopifyCarrierShipment"])) {throw error;}
    }

    showCreateShipmentMethodModal.value = false;
    if(createShipmentCarrierPartyId.value) {
      selectedCarrierPartyId.value = createShipmentCarrierPartyId.value;
    }
    await retryPendingCreateReconciliation();
    const resultMessage = pendingCreateReconciliationDomains.size
      ? CACHE_RECONCILIATION_ERROR_MESSAGE
      : "Shipment method created successfully";

    commonUtil.showToast(translate(resultMessage));
  } catch (error) {
    const serverError = commonUtil.getErrorMessage(error);
    logger.error(error);
    commonUtil.showToast(`${translate("Failed to create shipment method")}. ${serverError}`);
    // Keep the modal open so the user can correct and retry.

    return;
  } finally {
    emitter.emit("dismissLoader");
  }
}
</script>

<style scoped>
.list-item {
  --columns-desktop: 3;
  border-bottom: var(--border-medium);
}

.mapping-container {
  min-width: 150px;
}

.edit-controls {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
}

.inline-input {
  --padding-start: 0;
  --padding-end: 0;
  text-align: right;
}

.removed-name ion-label {
  text-decoration: line-through;
}

.carrier-label {
  margin: 0;
  font-size: 0.8em;
}

/* Room below the last row so the save button does not cover it. */
.methods-content {
  --padding-bottom: 88px;
}

/* A long Shopify name wraps inside its chip instead of running off the row. */
.mapping-container ion-chip {
  height: auto;
  max-width: 100%;
}

.mapping-container ion-chip ion-label {
  white-space: normal;
}

.mapping-container ion-chip ion-icon {
  flex-shrink: 0;
}

/* Below desktop the shared row grid squeezes the method name to nothing; stack the row instead:
   the method on top, its Shopify names wrapping underneath. */
@media (max-width: 990px) {
  .header {
    grid-template-columns: 1fr;
  }

  .list-item {
    display: block;
  }

  .list-item > ion-item {
    display: block;
  }

  .mapping-container {
    width: 100%;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacer-xs);
    min-width: 0;
    padding: 0 var(--spacer-sm) var(--spacer-sm);
    text-align: start;
  }

  .mapping-container ion-chip {
    margin: 0;
  }

  .mapping-container ion-chip ion-label {
    text-align: start;
  }

  .edit-controls {
    flex-direction: row;
    align-items: center;
    width: 100%;
  }

  .inline-input {
    text-align: start;
  }
}
</style>
