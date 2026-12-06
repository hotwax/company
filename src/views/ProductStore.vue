<template>
  <ion-page>
    <ion-header :translucent="true">
      <ion-toolbar>
        <ion-menu-button slot="start" />
        <ion-title>{{ translate("Product Store") }}</ion-title>
        <ion-buttons slot="end">
          <ion-button fill="solid" color="primary" @click="createStore()">
            <ion-icon slot="start" :icon="addOutline" />
            <ion-label class="tablet">{{ translate("Create new product store") }}</ion-label>
          </ion-button>
        </ion-buttons>
      </ion-toolbar>
    </ion-header>

    <ion-content>
      <ion-list v-if="!hydrated">
        <ion-item v-for="n in 3" :key="`sk-${n}`">
          <ion-icon slot="start" :icon="storefrontOutline" />
          <ion-label>
            <ion-skeleton-text animated style="width: 45%" />
            <ion-skeleton-text animated style="width: 25%" />
          </ion-label>
        </ion-item>
      </ion-list>

      <template v-else>
        <ion-list v-if="productStores.length">
          <ion-item
            v-for="store in productStores"
            :key="store.productStoreId"
            button
            detail
            @click="viewProductStoreDetails(store.productStoreId)"
          >
            <ion-icon slot="start" :icon="storefrontOutline" />
            <ion-label class="ion-text-wrap">
              <p class="overline">{{ store.productStoreId }}</p>
              {{ store.storeName ? store.storeName : store.productStoreId }}
            </ion-label>

            <div slot="end" class="store-meta" @click.stop="">
              <ion-chip outline @click.stop="viewFacilities(store.productStoreId)">
                <ion-label>{{ translate((store.facilityCount ?? 0) === 1 ? "facility" : "facilities", { count: store.facilityCount ?? 0 }) }}</ion-label>
                <ion-icon :icon="openOutline" color="primary" />
              </ion-chip>
              <ion-badge color="light">
                {{ translate(store.shipmentMethodCount > 1 ? "shipping methods" : "shipping method", { count: store.shipmentMethodCount }) }}
              </ion-badge>
            </div>
          </ion-item>
        </ion-list>

        <div v-else class="empty-state">
          <p>{{ translate("No product stores configured.") }}</p>
        </div>
      </template>

      <ion-fab slot="fixed" vertical="bottom" horizontal="end" class="mobile-only">
        <ion-fab-button :aria-label="translate('Create new product store')" @click="createStore()">
          <ion-icon :icon="addOutline" />
        </ion-fab-button>
      </ion-fab>
    </ion-content>
  </ion-page>
</template>

<script setup lang="ts">
import { translate } from "@common";
import {
  IonBadge,
  IonButton,
  IonButtons,
  IonChip,
  IonContent,
  IonFab,
  IonFabButton,
  IonHeader,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonMenuButton,
  IonPage,
  IonSkeletonText,
  IonTitle,
  IonToolbar,
} from "@ionic/vue";
import { addOutline, openOutline, storefrontOutline } from "ionicons/icons";
import { useProductStoreOnboardingWizard } from "@/composables/useProductStoreOnboardingWizard";
import { useProductStores } from "@/composables/useProductStores";
import router from "@/router";

const onboardingWizard = useProductStoreOnboardingWizard();
const { productStores, hydrated } = useProductStores();

function viewProductStoreDetails(productStoreId: string) {
  router.push({ path: `/product-store-details/${productStoreId}` });
}

function createStore() {
  onboardingWizard.startNewSetup();
  router.push("/product-store-onboarding");
}

function viewFacilities(productStoreId: string) {
  router.push(`/facilities/find?productStoreId=${productStoreId}`);
}
</script>

<style scoped>
.store-meta {
  display: flex;
  align-items: center;
  gap: var(--spacer-xs);
}

.empty-state {
  padding: var(--spacer-base);
  text-align: center;
}

@media (min-width: 768px) {
  .mobile-only {
    display: none;
  }
}
</style>
