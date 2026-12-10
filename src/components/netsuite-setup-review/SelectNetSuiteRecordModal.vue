<template>
  <ion-header>
    <ion-toolbar>
      <ion-buttons slot="start">
        <ion-button data-testid="select-netsuite-record-close" @click="closeModal()">
          <ion-icon slot="icon-only" :icon="closeOutline" />
        </ion-button>
      </ion-buttons>
      <ion-title>{{ translate(title) }}</ion-title>
    </ion-toolbar>
  </ion-header>
  <ion-content>
    <ion-item lines="none">
      <ion-label class="ion-text-wrap">
        {{ facilityName }}
        <p>{{ translate(note) }}</p>
      </ion-label>
    </ion-item>
    <ion-searchbar data-testid="select-netsuite-record-search" :placeholder="translate(searchPlaceholder)" v-model="queryString"
      @ion-focus="selectSearchBarText($event)" @keyup.enter="queryString = $event.target.value; findRecord()" />
    <ion-radio-group v-model="selectedNetSuiteId">
      <ion-item v-for="record in shownRecords" :key="record.netSuiteId" :data-testid="`select-netsuite-record-${record.netSuiteId}`">
        <ion-radio label-placement="end" justify="start" :value="record.netSuiteId">
          <ion-label>
            {{ record.name }}
            <p>{{ record.netSuiteId }}</p>
          </ion-label>
        </ion-radio>
      </ion-item>
    </ion-radio-group>
    <div v-if="!shownRecords.length" class="empty-state">
      <p>{{ translate(emptyText) }}</p>
    </div>
  </ion-content>

  <ion-fab vertical="bottom" horizontal="end" slot="fixed">
    <ion-fab-button data-testid="select-netsuite-record-save" :disabled="!selectedNetSuiteId" @click="closeModal({ netSuiteId: selectedNetSuiteId })">
      <ion-icon :icon="saveOutline" />
    </ion-fab-button>
  </ion-fab>
</template>

<script setup lang="ts">
import { IonButton, IonButtons, IonContent, IonFab, IonFabButton, IonHeader, IonIcon, IonItem, IonLabel, IonRadio, IonRadioGroup, IonSearchbar, IonTitle, IonToolbar, modalController } from "@ionic/vue";
import { ref } from "vue";
import { closeOutline, saveOutline } from "ionicons/icons";
import { translate } from "@common";

const props = defineProps<{
  title: string;
  facilityName: string;
  note: string;
  searchPlaceholder: string;
  emptyText: string;
  records: { netSuiteId: string; name: string }[];
}>();

const selectedNetSuiteId = ref("");
const queryString = ref("");
const shownRecords = ref(props.records);

function findRecord() {
  const searchedString = queryString.value.trim().toLowerCase();
  shownRecords.value = searchedString
    ? props.records.filter((record) => record.name?.toLowerCase().includes(searchedString) || record.netSuiteId.includes(searchedString))
    : props.records;
}

async function selectSearchBarText(event: any) {
  const element = await event.target.getInputElement();
  element.select();
}

function closeModal(payload = {}) {
  modalController.dismiss({ ...payload });
}
</script>

<style scoped>
ion-content {
  --padding-bottom: 80px;
}
</style>
