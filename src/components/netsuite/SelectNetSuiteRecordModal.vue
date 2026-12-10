<template>
  <ion-header>
    <ion-toolbar>
      <ion-buttons slot="start">
        <ion-button @click="closeModal">
          <ion-icon slot="icon-only" :icon="closeOutline" />
        </ion-button>
      </ion-buttons>
      <ion-title>{{ title }}</ion-title>
    </ion-toolbar>
    <ion-toolbar>
      <ion-searchbar v-model="queryString" :placeholder="searchPlaceholder" />
    </ion-toolbar>
  </ion-header>

  <ion-content>
    <ion-item v-if="bannerMessage" class="context-banner" :color="bannerColor" lines="none" role="status">
      <ion-label class="ion-text-wrap">
        <strong v-if="bannerTitle">{{ bannerTitle }}</strong>
        <p>{{ bannerMessage }}</p>
      </ion-label>
    </ion-item>

    <ion-list v-if="filteredRecords.length">
      <ion-radio-group :value="pickedId" @ion-change="pickedId = $event.detail.value">
        <ion-item v-for="record in visibleRecords" :key="record.id">
          <ion-radio :value="record.id">
            <ion-label>
              {{ record.name }}
              <p>{{ record.id }}</p>
            </ion-label>
          </ion-radio>
        </ion-item>
      </ion-radio-group>

      <ion-item v-if="filteredRecords.length > maxVisible" lines="none">
        <ion-button fill="clear" @click="maxVisible += RECORDS_PER_PAGE">
          {{ translate("Show more ({count} remaining)", { count: filteredRecords.length - maxVisible }) }}
        </ion-button>
      </ion-item>
    </ion-list>
    <div v-else class="empty-state">
      <p>{{ translate("No NetSuite records found") }}</p>
    </div>

    <ion-fab slot="fixed" vertical="bottom" horizontal="end" @click="savePickedId()">
      <ion-fab-button>
        <ion-icon :icon="saveOutline" />
      </ion-fab-button>
    </ion-fab>
  </ion-content>
</template>

<script setup lang="ts">
import { IonButton, IonButtons, IonContent, IonFab, IonFabButton, IonHeader, IonIcon, IonItem, IonLabel, IonList, IonRadio, IonRadioGroup, IonSearchbar, IonTitle, IonToolbar, modalController } from "@ionic/vue";
import { computed, ref, watch } from "vue";
import { closeOutline, saveOutline } from "ionicons/icons";
import type { PropType } from "vue";
import { translate } from "@common";

type NetSuiteRecord = { id: string; name: string; isInactive: boolean };

const props = defineProps({
  records: {
    type: Array as PropType<NetSuiteRecord[]>,
    required: true
  },
  currentId: {
    type: String,
    default: ""
  },
  title: {
    type: String,
    required: true
  },
  searchPlaceholder: {
    type: String,
    required: true
  },
  bannerTitle: { type: String, default: "" },
  bannerMessage: { type: String, default: "" },
  bannerColor: { type: String, default: "medium" },
});

const RECORDS_PER_PAGE = 100;

const queryString = ref("");
const pickedId = ref(props.currentId);
const maxVisible = ref(RECORDS_PER_PAGE);

const activeRecords = computed(() => props.records.filter((record) => !record.isInactive));

const filteredRecords = computed(() => {
  const query = queryString.value.trim().toLowerCase();
  if (!query) return activeRecords.value;

  return activeRecords.value.filter((record) =>
    record.id.toLowerCase().includes(query) ||
    record.name.toLowerCase().includes(query));
});

const visibleRecords = computed(() => filteredRecords.value.slice(0, maxVisible.value));

watch(queryString, () => {
  maxVisible.value = RECORDS_PER_PAGE;
});

const closeModal = () => {
  modalController.dismiss({ dismissed: true });
};

const savePickedId = () => {
  modalController.dismiss({ dismissed: true, value: { netSuiteId: pickedId.value } });
};
</script>

<style scoped>
ion-content {
  --padding-bottom: 80px;
}

.context-banner {
  margin: var(--spacer-sm);
}
</style>
