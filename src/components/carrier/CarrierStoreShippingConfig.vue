<template>
  <section data-testid="carrier-store-config-section">
    <ion-list-header>
      <ion-label>{{ translate("Shipping settings") }}</ion-label>
    </ion-list-header>

    <ion-list v-if="loading" data-testid="carrier-store-config-loading">
      <ion-item v-for="index in 2" :key="index">
        <ion-label><ion-skeleton-text animated style="width: 60%" /></ion-label>
      </ion-item>
    </ion-list>

    <ion-item v-else-if="failed" lines="none" data-testid="carrier-store-config-error">
      <ion-label color="danger" class="ion-text-wrap">{{ translate("Unable to load shipping settings.") }}</ion-label>
      <ion-button slot="end" fill="outline" @click="load()">{{ translate("Retry") }}</ion-button>
    </ion-item>

    <template v-else>
      <ion-item v-if="!matchingAuths.length" lines="full" data-testid="carrier-store-config-no-credentials">
        <ion-label class="ion-text-wrap">
          {{ translate("No credentials for this carrier") }}
          <p>{{ translate("Shipping settings are only needed for carriers that create labels through Unigate.") }}</p>
        </ion-label>
        <ion-button slot="end" fill="outline" :disabled="disabled" @click="openCredentialModal()" data-testid="carrier-store-config-add-credential-btn">
          {{ translate("Add credentials") }}
        </ion-button>
      </ion-item>

      <ion-list>
        <ion-item lines="full" data-testid="carrier-store-default-row">
          <ion-label class="ion-text-wrap">
            {{ translate("Store default") }}
            <p>{{ translate("Optional. Setting this enables the carrier for all facilities of this store; a facility's own settings take priority.") }}</p>
            <p v-if="storeDefault">{{ summary(storeDefault) }}</p>
            <p v-if="storeDefaults.length > 1">
              <ion-text color="warning">{{ translate("More than one store default exists. Only one of them is used.") }}</ion-text>
            </p>
          </ion-label>
          <ion-button
            slot="end"
            fill="outline"
            :disabled="disabled || busy"
            @click="openConfigModal(storeDefault)"
            data-testid="carrier-store-default-btn"
          >
            {{ storeDefault ? translate("Edit") : translate("Set up") }}
          </ion-button>
          <ion-spinner v-if="deletingDefault" slot="end" />
          <ion-button
            v-else-if="storeDefault"
            slot="end"
            fill="clear"
            color="danger"
            :disabled="disabled || busy"
            :aria-label="translate('Delete store default')"
            @click="confirmDeleteDefault()"
            data-testid="carrier-store-default-delete-btn"
          >
            <ion-icon slot="icon-only" :icon="trashOutline" />
          </ion-button>
        </ion-item>
      </ion-list>

      <ion-list>
        <ion-list-header>
          <ion-label>
            {{ translate("Facilities") }}
            <p>{{ translate("Select a facility to give it custom settings.") }}</p>
          </ion-label>
        </ion-list-header>

        <ion-searchbar
          v-if="facilities.length"
          v-model="query"
          :placeholder="translate('Search facilities')"
          data-testid="carrier-store-facility-search"
        />

        <ion-item v-if="!facilities.length" lines="none" data-testid="carrier-store-config-facilities-empty">
          <ion-label class="ion-text-wrap">{{ translate("No facilities are associated with this product store.") }}</ion-label>
        </ion-item>

        <ion-item v-else-if="!facilityRows.length" lines="none">
          <ion-label>{{ translate("No facilities found") }}</ion-label>
        </ion-item>

        <ion-item v-for="facility in facilityRows" :key="facility.facilityId" :data-testid="`carrier-store-facility-row-${facility.facilityId}`">
          <ion-checkbox
            slot="start"
            :aria-label="translate('Custom settings for {facility}', { facility: facility.facilityName })"
            :checked="Boolean(facility.config)"
            :disabled="disabled || busy"
            @click.capture.prevent.stop="toggleFacility(facility)"
            @keydown.space.capture.prevent.stop="toggleFacility(facility)"
            :data-testid="`carrier-store-facility-checkbox-${facility.facilityId}`"
          />
          <ion-label class="ion-text-wrap">
            {{ facility.facilityName }}
            <p v-if="facility.config">{{ summary(facility.config) }}</p>
            <p v-else-if="storeDefault">{{ translate("Uses store default") }}</p>
            <p v-else>{{ translate("Not configured") }}</p>
          </ion-label>
          <ion-spinner v-if="pendingFacilityId === facility.facilityId" slot="end" />
          <ion-button
            v-else-if="facility.config"
            slot="end"
            fill="clear"
            :disabled="disabled || busy"
            @click="openConfigModal(facility.config, facility)"
            :data-testid="`carrier-store-facility-edit-btn-${facility.facilityId}`"
          >
            {{ translate("Edit") }}
          </ion-button>
        </ion-item>
      </ion-list>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import {
  alertController,
  IonButton,
  IonCheckbox,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonListHeader,
  IonSearchbar,
  IonSkeletonText,
  IonSpinner,
  IonText,
  modalController,
} from "@ionic/vue";
import { trashOutline } from "ionicons/icons";
import { commonUtil, logger, translate } from "@common";
import ShippingCarrierConfigModal from "@/components/unigate/ShippingCarrierConfigModal.vue";
import CreateShippingGatewayAuthModal from "@/components/unigate/CreateShippingGatewayAuthModal.vue";
import {
  deleteShippingCarrierConfig,
  fetchShippingCarrierConfigs,
  fetchShippingGatewayAuths,
  fetchShippingGatewayConfigs,
  saveCarrierStoreConfig,
  type ShippingCarrierConfig,
  useCarrierUnigateReadiness,
  useUnigate,
} from "@/composables/useUnigate";
import { useStoreShippingFacilities } from "@/composables/useCarrierShippingFacilities";
import { carrierConfigsFor } from "@/utils/shippingGateway";
import { translateMutationError } from "@/utils/errorPresentation";
import { isCacheReconciliationError } from "@/utils/db/cacheReconciliationError";

type StoreFacility = { facilityId: string; facilityName: string; parentTypeId?: string };

// The parent keys this component on the store, so the store id never changes within one instance.
const props = withDefaults(defineProps<{
  carrierPartyId: string;
  productStoreId: string;
  disabled?: boolean;
}>(), {
  disabled: false,
});

const { shippingCarrierConfigs, shippingGatewayAuths, status } = useUnigate();
const { matchingAuths } = useCarrierUnigateReadiness(computed(() => props.carrierPartyId));
const { facilities, hydrated } = useStoreShippingFacilities(props.productStoreId);

const loadedOnce = ref(false);
const pendingFacilityId = ref("");
const deletingDefault = ref(false);
const busy = computed(() => deletingDefault.value || Boolean(pendingFacilityId.value));

const loading = computed(() => !hydrated.value || !loadedOnce.value);
const failed = computed(() => status.value.carrierConfigs === "error" || status.value.auths === "error");

const storeDefaults = computed(() =>
  carrierConfigsFor(shippingCarrierConfigs.value, props.carrierPartyId, props.productStoreId));
const storeDefault = computed(() => storeDefaults.value[0]);

const configsFor = (facilityId: string) =>
  carrierConfigsFor(shippingCarrierConfigs.value, props.carrierPartyId, props.productStoreId, facilityId);

const query = ref("");

const facilityRows = computed(() => {
  const term = query.value.trim().toLowerCase();

  return facilities.value
    .filter((facility) => `${facility.facilityName} ${facility.facilityId}`.toLowerCase().includes(term))
    .map((facility) => ({ ...facility, config: configsFor(facility.facilityId)[0] }));
});

async function load() {
  loadedOnce.value = false;
  await Promise.all([fetchShippingCarrierConfigs(true), fetchShippingGatewayAuths(true), fetchShippingGatewayConfigs()]);
  loadedOnce.value = true;
}

onMounted(load);

function summary(config: ShippingCarrierConfig) {
  const auth = shippingGatewayAuths.value.find((row) => row.shippingGatewayAuthId === config.gatewayAuthId);
  const credential = auth ? auth.description || auth.shippingGatewayAuthId : translate("Credentials missing");

  return [
    credential,
    config.carrierAccountId && translate("Account {number}", { number: config.carrierAccountId }),
  ].filter(Boolean).join(" · ");
}

async function openConfigModal(config?: ShippingCarrierConfig, facility?: StoreFacility) {
  const modal = await modalController.create({
    component: ShippingCarrierConfigModal,
    componentProps: {
      config,
      template: config ? undefined : facility && storeDefault.value,
      defaultCarrierPartyId: props.carrierPartyId,
      productStoreId: props.productStoreId,
      facilityId: facility?.facilityId ?? "",
      facilityParentTypeId: facility?.parentTypeId,
      title: facility ? facility.facilityName : translate("Store default"),
    },
  });
  await modal.present();
}

async function openCredentialModal() {
  const modal = await modalController.create({
    component: CreateShippingGatewayAuthModal,
    componentProps: { defaultConfigId: props.carrierPartyId },
  });
  await modal.present();
}

async function createFacilityConfig(facility: StoreFacility) {
  const source = storeDefault.value;
  // Without a usable default there is nothing to copy; the form saves the first row instead, so a
  // blank row never takes priority over a default added later.
  if (!source?.gatewayAuthId) return openConfigModal(undefined, facility);

  const { carrierConfigId: _id, tenantPartyId: _tenant, lastUpdatedStamp: _updated, createdStamp: _created, ...copy } =
    { ...source, facilityId: facility.facilityId } as Record<string, any>;

  pendingFacilityId.value = facility.facilityId;
  try {
    await saveCarrierStoreConfig(copy as unknown as ShippingCarrierConfig);
  } catch (error) {
    logger.error(error);
    commonUtil.showToast(isCacheReconciliationError(error)
      ? translateMutationError(error, "Failed to save carrier mapping.")
      : `${translate("Failed to save carrier mapping.")} ${commonUtil.getErrorMessage(error)}`);
    return;
  } finally {
    pendingFacilityId.value = "";
  }
  await openConfigModal(configsFor(facility.facilityId)[0], facility);
}

/** Every matching row goes, or a leftover would stay in use. */
async function deleteConfigs(configs: ShippingCarrierConfig[]) {
  try {
    for (const config of configs) {
      await deleteShippingCarrierConfig(config.carrierConfigId as string);
    }
    commonUtil.showToast(translate("Carrier mapping deleted successfully."));
  } catch (error) {
    logger.error(error);
    commonUtil.showToast(`${translate("Failed to delete carrier mapping.")} ${commonUtil.getErrorMessage(error)}`);
  }
}

async function removeFacilityConfigs(facility: StoreFacility) {
  pendingFacilityId.value = facility.facilityId;
  await deleteConfigs(configsFor(facility.facilityId));
  pendingFacilityId.value = "";
}

async function removeStoreDefault() {
  deletingDefault.value = true;
  await deleteConfigs(storeDefaults.value);
  deletingDefault.value = false;
}

async function confirmDeleteDefault() {
  if (props.disabled || busy.value) return;
  const alert = await alertController.create({
    header: translate("Delete store default?"),
    message: translate("The carrier will be disabled for facilities without custom settings. Custom settings are kept."),
    buttons: [
      { text: translate("Cancel"), role: "cancel" },
      { text: translate("Delete"), role: "destructive", handler: () => { void removeStoreDefault(); } },
    ],
  });
  await alert.present();
}

async function toggleFacility(facility: StoreFacility & { config?: ShippingCarrierConfig }) {
  if (props.disabled || busy.value) return;
  if (!facility.config) return createFacilityConfig(facility);

  const alert = await alertController.create({
    header: translate("Remove custom settings?"),
    message: storeDefault.value
      ? translate("{facility} will use the store default.", { facility: facility.facilityName })
      : translate("The carrier will be disabled for {facility}, as there is no store default.", { facility: facility.facilityName }),
    buttons: [
      { text: translate("Cancel"), role: "cancel" },
      { text: translate("Remove"), role: "destructive", handler: () => { void removeFacilityConfigs(facility); } },
    ],
  });
  await alert.present();
}
</script>
