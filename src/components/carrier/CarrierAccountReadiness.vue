<template>
  <section data-testid="carrier-account-readiness">
    <ion-item v-if="!loaded" lines="none" data-testid="carrier-account-loading">
      <ion-label><ion-skeleton-text animated style="width: 60%" /></ion-label>
    </ion-item>

    <ion-item v-else-if="failed" lines="none" data-testid="carrier-account-credentials-error">
      <ion-label color="danger" class="ion-text-wrap">{{ translate("Unable to load carrier credentials.") }}</ion-label>
      <ion-button slot="end" fill="outline" @click="load()">{{ translate("Retry") }}</ion-button>
    </ion-item>

    <template v-else>
    <ion-list data-testid="carrier-account-checklist">
      <ion-list-header>
        <ion-label>{{ translate("Setup") }}</ion-label>
      </ion-list-header>

      <ion-item>
        <ion-label class="ion-text-wrap">
          {{ translate("Unigate connection") }}
          <p v-if="isConfigured">{{ translate("Tenant ID") }}: {{ tenantId }}</p>
          <p v-else>{{ translate("Connect Unigate before adding credentials.") }}</p>
        </ion-label>
        <ion-badge slot="end" :color="isConfigured ? 'success' : 'warning'">
          {{ isConfigured ? translate("Configured") : translate("Action required") }}
        </ion-badge>
        <ion-button slot="end" fill="clear" :disabled="disabled" @click="openConnectionModal()" data-testid="carrier-account-connection-btn">
          {{ isConfigured ? translate("Edit") : translate("Connect") }}
        </ion-button>
      </ion-item>

      <ion-item>
        <ion-label>{{ translate("Carrier credentials") }}</ion-label>
        <ion-badge slot="end" :color="matchingAuths.length ? 'success' : 'warning'">
          {{ matchingAuths.length ? translate("Saved") : translate("Action required") }}
        </ion-badge>
      </ion-item>

      <ion-item>
        <ion-label class="ion-text-wrap">
          {{ translate("Product stores") }}
          <p>{{ translate("In each product store tab, set a store default to cover all its facilities, or set up facilities individually.") }}</p>
        </ion-label>
        <ion-note slot="end">
          {{ configurationCount }}
        </ion-note>
      </ion-item>
    </ion-list>

    <ion-list>
      <ion-list-header>
        <ion-label>{{ translate("Credentials") }}</ion-label>
        <ion-button :disabled="disabled || !isConfigured" @click="openAuthModal()" data-testid="add-carrier-auth-btn">
          <ion-icon slot="start" :icon="addOutline" />
          {{ translate("Add credentials") }}
        </ion-button>
      </ion-list-header>

      <ion-item v-if="!matchingAuths.length" lines="none" data-testid="carrier-account-credentials-empty">
        <ion-label class="ion-text-wrap">{{ translate("No credentials for this carrier") }}</ion-label>
      </ion-item>

      <ion-item v-for="auth in matchingAuths" v-else :key="auth.shippingGatewayAuthId" :data-testid="`carrier-account-auth-row-${auth.shippingGatewayAuthId}`">
        <ion-label class="ion-text-wrap">
          {{ auth.description || auth.shippingGatewayAuthId }}
          <p>{{ auth.shippingGatewayConfigId }}</p>
        </ion-label>
        <ion-button slot="end" fill="clear" :disabled="disabled" :aria-label="translate('Edit')" @click="openAuthModal(auth)">
          <ion-icon slot="icon-only" :icon="pencilOutline" />
        </ion-button>
        <ion-button slot="end" fill="clear" color="danger" :disabled="disabled" :aria-label="translate('Delete')" @click="confirmDelete(auth)">
          <ion-icon slot="icon-only" :icon="trashOutline" />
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
  IonBadge,
  IonButton,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonListHeader,
  IonNote,
  IonSkeletonText,
  modalController,
} from "@ionic/vue";
import { addOutline, pencilOutline, trashOutline } from "ionicons/icons";
import { commonUtil, logger, translate } from "@common";
import {
  deleteShippingGatewayAuth,
  fetchShippingCarrierConfigs,
  fetchShippingGatewayAuths,
  fetchShippingGatewayConfigs,
  fetchUnigateRemoteConfig,
  type ShippingGatewayAuth,
  useCarrierUnigateReadiness,
  useUnigate,
} from "@/composables/useUnigate";
import UnigateConnectionModal from "@/components/unigate/UnigateConnectionModal.vue";
import CreateShippingGatewayAuthModal from "@/components/unigate/CreateShippingGatewayAuthModal.vue";

const props = withDefaults(defineProps<{
  carrierPartyId: string;
  productStores?: Array<Record<string, any>>;
  disabled?: boolean;
}>(), {
  productStores: () => [],
  disabled: false,
});

const { isConfigured, tenantId, shippingCarrierConfigs, status } = useUnigate();
const { matchingAuths, carrierConfigs } = useCarrierUnigateReadiness(computed(() => props.carrierPartyId));

/** Counts stores once any has a store default; with only facility settings, counts those facilities. */
const configurationCount = computed(() => {
  const storeIds = props.productStores.map((store) => store.productStoreId);
  const rows = carrierConfigs.value.filter((config) => storeIds.includes(config.productStoreId));
  const facilityIds = new Set(rows.map((config) => config.facilityId).filter(Boolean));

  return facilityIds.size && rows.every((config) => config.facilityId)
    ? translate("Facilities configured: {count}", { count: facilityIds.size })
    : translate("{count} of {total} configured", {
      count: new Set(rows.map((config) => config.productStoreId)).size,
      total: storeIds.length,
    });
});

/** Counts other carriers' settings too, since a change to the credential affects them all. */
const isInUse = (auth: ShippingGatewayAuth) =>
  shippingCarrierConfigs.value.some((config) => config.gatewayAuthId === auth.shippingGatewayAuthId);

const loaded = ref(false);
const failed = computed(() =>
  [status.value.config, status.value.auths, status.value.carrierConfigs].includes("error"));

async function load() {
  loaded.value = false;
  await Promise.all([
    fetchUnigateRemoteConfig(true),
    fetchShippingGatewayAuths(true),
    fetchShippingGatewayConfigs(),
    fetchShippingCarrierConfigs(true),
  ]);
  loaded.value = true;
}

onMounted(load);

async function openConnectionModal() {
  const modal = await modalController.create({ component: UnigateConnectionModal });
  await modal.present();
}

async function openAuthModal(auth?: ShippingGatewayAuth) {
  const modal = await modalController.create({
    component: CreateShippingGatewayAuthModal,
    componentProps: {
      auth,
      defaultConfigId: props.carrierPartyId,
      inUse: auth ? isInUse(auth) : false,
    },
  });
  await modal.present();
}

async function confirmDelete(auth: ShippingGatewayAuth) {
  const alert = await alertController.create(isInUse(auth)
    ? {
      header: translate("Credentials in use"),
      message: translate("Choose other credentials in the shipping settings that use these before deleting them."),
      buttons: [{ text: translate("Close"), role: "cancel" }],
    }
    : {
      header: translate("Delete carrier credentials?"),
      message: translate("Are you sure you want to delete {id} from Unigate?", { id: auth.shippingGatewayAuthId }),
      buttons: [
        { text: translate("Cancel"), role: "cancel" },
        {
          text: translate("Delete"),
          role: "destructive",
          handler: () => {
            void deleteShippingGatewayAuth(auth.shippingGatewayAuthId)
              .then(() => commonUtil.showToast(translate("Carrier credentials deleted successfully.")))
              .catch((error) => {
                logger.error(error);
                commonUtil.showToast(`${translate("Failed to delete carrier credentials.")} ${commonUtil.getErrorMessage(error)}`);
              });
          },
        },
      ],
    });
  await alert.present();
}
</script>
