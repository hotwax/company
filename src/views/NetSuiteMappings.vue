<template>
  <ion-page>
    <ion-header :translucent="true">
      <ion-toolbar>
        <ion-back-button slot="start" default-href="/netsuite" />
        <ion-title>{{ translate("NetSuite mappings") }}</ion-title>
      </ion-toolbar>
    </ion-header>

    <ion-content>
      <ion-card>
        <ion-card-header>
          <ion-card-title>{{ translate("NetSuite mappings") }}</ion-card-title>
        </ion-card-header>

        <ion-list v-if="isLoadingKinds" lines="full">
          <ion-item v-for="n in 5" :key="`sk-${n}`">
            <ion-label><ion-skeleton-text animated style="width: 45%" /></ion-label>
          </ion-item>
        </ion-list>

        <ion-item v-else-if="kindsFailed" color="danger" lines="none">
          <ion-label class="ion-text-wrap">{{ translate("The kinds of mapping could not be read.") }}</ion-label>
          <ion-button slot="end" fill="outline" color="light" @click="load()">{{ translate("Retry") }}</ion-button>
        </ion-item>

        <ion-list v-else lines="full">
          <ion-item v-for="row in rows" :key="row.group.groupId" button detail @click="openKind(row.group)">
            <template v-if="row.state === 'loading'">
              <ion-label><ion-skeleton-text animated style="width: 45%" /></ion-label>
            </template>
            <template v-else-if="row.state === 'failed'">
              <ion-icon slot="start" :icon="alertCircleOutline" color="danger" />
              <ion-label class="ion-text-wrap">
                {{ translate(row.group.title) }}
                <p class="mapping-warning">{{ translate("This mapping could not be read.") }}</p>
              </ion-label>
            </template>
            <template v-else>
              <ion-icon slot="start" :icon="row.missing ? alertCircleOutline : checkmarkCircleOutline" :color="row.missing ? 'warning' : 'success'" />
              <ion-label class="ion-text-wrap">
                {{ translate(row.group.title) }}
                <p v-if="row.missing">{{ translate("{missing} of {total} not mapped", { missing: row.missing, total: row.total }) }}</p>
                <p v-else>{{ translate("{total} of {total} mapped", { total: row.total }) }}</p>
              </ion-label>
              <ion-badge slot="end" :color="row.missing ? 'warning' : 'success'">
                {{ row.missing ? translate("Missing") : translate("Ready") }}
              </ion-badge>
            </template>
          </ion-item>
        </ion-list>
      </ion-card>
    </ion-content>
  </ion-page>
</template>

<script setup lang="ts">
import { IonBackButton, IonBadge, IonButton, IonCard, IonCardHeader, IonCardTitle, IonContent, IonHeader, IonIcon, IonItem, IonLabel, IonList, IonPage, IonSkeletonText, IonTitle, IonToolbar, onIonViewWillEnter } from "@ionic/vue";
import { alertCircleOutline, checkmarkCircleOutline } from "ionicons/icons";
import { logger, translate } from "@common";
import { ref } from "vue";
import { useRouter } from "vue-router";
import { useNetSuiteMappings } from "@/composables/useNetSuiteMappings";
import { buildRowViews, groupsOfKinds, mappedCount, type MappingGroup } from "@/utils/netSuiteMappings";

interface KindRow {
  group: MappingGroup;
  state: "loading" | "loaded" | "failed";
  total: number;
  missing: number;
}

const router = useRouter();
const { fetchKinds, fetchGroupData } = useNetSuiteMappings();

const rows = ref<KindRow[]>([]);
const isLoadingKinds = ref(true);
const kindsFailed = ref(false);

async function load() {
  isLoadingKinds.value = true;
  kindsFailed.value = false;
  try {
    const kinds = await fetchKinds();
    rows.value = groupsOfKinds(kinds).map(group => ({ group, state: "loading", total: 0, missing: 0 }));
    isLoadingKinds.value = false;
    await Promise.all(rows.value.map(async row => {
      try {
        const views = buildRowViews(row.group, await fetchGroupData(row.group, kinds));
        row.total = views.length;
        row.missing = views.length - mappedCount(row.group, views);
        row.state = "loaded";
      } catch(error) {
        logger.error(error);
        row.state = "failed";
      }
    }));
  } catch(error) {
    logger.error(error);
    kindsFailed.value = true;
    isLoadingKinds.value = false;
  }
}

function openKind(group: MappingGroup) {
  router.push(`/netsuite/mappings/${group.groupId}`);
}

onIonViewWillEnter(load);
</script>

<style scoped>
.mapping-warning {
  color: var(--ion-color-danger-shade);
}
</style>
