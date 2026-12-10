<template>
  <ion-page>
    <ion-header :translucent="true">
      <ion-toolbar>
        <ion-back-button slot="start" default-href="/netsuite/mappings" />
        <ion-title>{{ group ? translate(group.title) : translate("NetSuite mappings") }}</ion-title>
        <ion-buttons v-if="group?.create" slot="end">
          <ion-button :aria-label="translate(group.create.title)" @click="openCreateModal()">
            <ion-icon slot="icon-only" :icon="addOutline" />
          </ion-button>
        </ion-buttons>
      </ion-toolbar>
    </ion-header>

    <ion-content>
      <div v-if="group" class="header ion-margin-top">
        <ion-item lines="none">
          <ion-icon slot="start" :icon="shieldCheckmarkOutline" />
          <ion-label>
            {{ translate(group.intro) }}
            <p>{{ translate(group.detail) }}</p>
          </ion-label>
        </ion-item>
      </div>

      <ion-item v-if="isLoaded">
        <ion-label>{{ translate("Mapped") }}</ion-label>
        <ion-note slot="end">{{ mappedTotal }} / {{ rowViews.length }}</ion-note>
      </ion-item>

      <ion-searchbar v-if="group" v-model="searchQuery" :placeholder="translate(group.searchPlaceholder)" />

      <ion-item v-if="loadFailed" color="danger">
        <ion-label class="ion-text-wrap">{{ translate("The mapping could not be read.") }}</ion-label>
        <ion-button slot="end" fill="outline" color="light" @click="load()">{{ translate("Retry") }}</ion-button>
      </ion-item>

      <ion-item v-else-if="listsFailed" color="danger">
        <ion-label class="ion-text-wrap">{{ translate("A NetSuite list could not be read. Warnings are off until it is read again.") }}</ion-label>
        <ion-button slot="end" fill="outline" color="light" @click="loadLists()">{{ translate("Retry") }}</ion-button>
      </ion-item>

      <div v-if="isLoading">
        <div class="list-item ion-padding-end" v-for="n in 4" :key="`sk-${n}`">
          <ion-item lines="none">
            <ion-label><ion-skeleton-text animated style="width: 45%" /></ion-label>
          </ion-item>
        </div>
      </div>

      <template v-else-if="isLoaded">
        <div v-for="row in visibleRows" :key="row.rowKey" class="list-item ion-padding-end" :style="{ '--columns-tablet': row.columns.length + 1, '--columns-desktop': row.columns.length + 1 }">
          <ion-item lines="none">
            <ion-icon v-if="row.warnings.length" slot="start" :icon="alertCircleOutline" color="warning" />
            <ion-label class="ion-text-wrap">
              {{ row.title }}
              <p v-if="row.subtitle">{{ row.subtitle }}</p>
              <p v-for="note in row.notes" :key="note">{{ note }}</p>
              <p v-for="warning in row.warnings" :key="warning" class="mapping-warning">{{ warning }}</p>
            </ion-label>
          </ion-item>

          <template v-for="cell in row.columns" :key="cell.column.kindId">
            <div v-if="cell.setter.type === 'checkbox'" :class="['ion-padding-end', 'ion-text-center', { tablet: !cell.isLast }]">
              <ion-checkbox :checked="cell.value === 'Y'" :aria-label="translate(cell.column.field)" @ion-change="toggleCell(row.view, cell.column, $event)" />
              <ion-label>
                <p>{{ translate(cell.column.field) }}</p>
              </ion-label>
            </div>
            <div v-else-if="cell.value" :class="['ion-text-center', { tablet: !cell.isLast }]">
              <ion-chip outline :class="{ 'ion-no-margin': cell.column.noRemove }" @click="editCell(row.view, cell.column)">
                <ion-label>{{ cell.chipLabel }}</ion-label>
                <ion-icon v-if="!cell.column.noRemove" :icon="closeCircleOutline" @click.stop="removeCell(row.view, cell.column)" />
              </ion-chip>
              <ion-label>
                <p>{{ translate(cell.column.field) }}</p>
              </ion-label>
            </div>
            <div v-else :class="['ion-text-center', { tablet: !cell.isLast }]">
              <ion-button size="small" fill="outline" @click="editCell(row.view, cell.column)">
                <ion-icon :icon="addOutline" />
                <ion-label>{{ translate(cell.addLabel) }}</ion-label>
              </ion-button>
              <ion-label v-if="cell.column.optional">
                <p>{{ translate("Not set") }}</p>
              </ion-label>
            </div>
          </template>
        </div>

        <div v-if="!visibleRows.length" class="empty-state">
          <p>{{ translate(group?.create ? "Nothing is mapped yet. Add one with the add button." : "No values to map") }}</p>
        </div>
      </template>

      <ion-modal v-if="group?.create" :is-open="isCreateModalOpen" @didDismiss="closeCreateModal()">
        <ion-header>
          <ion-toolbar>
            <ion-buttons slot="start">
              <ion-button @click="closeCreateModal()">
                <ion-icon slot="icon-only" :icon="closeOutline" />
              </ion-button>
            </ion-buttons>
            <ion-title>{{ translate(group.create.title) }}</ion-title>
          </ion-toolbar>
        </ion-header>

        <ion-content>
          <ion-list>
            <ion-item>
              <ion-input v-model="createValue" :label="translate(group.create.valueLabel)" label-placement="stacked" :placeholder="translate(group.create.valueLabel)" />
            </ion-item>
            <ion-item>
              <ion-select :label="translate('Carrier')" :placeholder="translate('Select')" v-model="createCarrierId" interface="popover">
                <ion-select-option v-for="carrier in carriers" :key="carrier.id" :value="carrier.id">{{ carrier.name }}</ion-select-option>
              </ion-select>
            </ion-item>
          </ion-list>
        </ion-content>

        <ion-fab slot="fixed" vertical="bottom" horizontal="end">
          <ion-fab-button :disabled="!createValue.trim() || !createCarrierId" @click="createMapping()">
            <ion-icon :icon="saveOutline" />
          </ion-fab-button>
        </ion-fab>
      </ion-modal>
    </ion-content>
  </ion-page>
</template>

<script setup lang="ts">
import { IonBackButton, IonButton, IonButtons, IonCheckbox, IonChip, IonContent, IonFab, IonFabButton, IonHeader, IonIcon, IonInput, IonItem, IonLabel, IonList, IonModal, IonNote, IonPage, IonSearchbar, IonSelect, IonSelectOption, IonSkeletonText, IonTitle, IonToolbar, modalController, onIonViewWillEnter } from "@ionic/vue";
import { addOutline, alertCircleOutline, closeCircleOutline, closeOutline, saveOutline, shieldCheckmarkOutline } from "ionicons/icons";
import { emitter, logger, translate } from "@common";
import { computed, ref, shallowRef } from "vue";
import { useNetSuiteMappings, type MappingChange } from "@/composables/useNetSuiteMappings";
import { useFacilities } from "@/composables/useFacilities";
import SelectNetSuiteRecordModal from "@/components/netsuite/SelectNetSuiteRecordModal.vue";
import SelectFacilityModal from "@/components/facility/SelectFacilityModal.vue";
import {
  NETSUITE_LIST_LABELS,
  buildRowViews,
  columnsOfRow,
  groupsOfKinds,
  indexNetSuiteList,
  listsOfGroup,
  mappedCount,
  setterOf,
  sortUnmappedFirst,
  warningsOf,
  type GroupData,
  type MappingColumn,
  type MappingGroup,
  type MappingRowView,
  type MappingWarning,
  type MappingKind,
  type NetSuiteListName,
  type NetSuiteRecord,
  type ValueSetter
} from "@/utils/netSuiteMappings";

const props = defineProps({
  groupId: {
    type: String,
    required: true
  }
});

const {
  fetchKinds,
  fetchGroupData,
  fetchNetSuiteList,
  fetchCarriers,
  askReason,
  askValueAndReason,
  saveMapping
} = useNetSuiteMappings();
const { records: facilityRecords } = useFacilities();

const kinds = ref<MappingKind[]>([]);
const group = ref<MappingGroup>();
const groupData = ref<GroupData>();
const listRecords = shallowRef<Partial<Record<NetSuiteListName, NetSuiteRecord[]>>>({});
const carriers = ref<NetSuiteRecord[]>([]);
const isLoading = ref(true);
const loadFailed = ref(false);
const listsFailed = ref(false);
const searchQuery = ref("");
const isCreateModalOpen = ref(false);
const createValue = ref("");
const createCarrierId = ref("");

const isLoaded = computed(() => !!group.value && !!groupData.value && !isLoading.value);

const listIndexes = computed(() => {
  const indexes: Partial<Record<NetSuiteListName, Map<string, NetSuiteRecord>>> = {};
  for(const [name, records] of Object.entries(listRecords.value)) {
    indexes[name as NetSuiteListName] = indexNetSuiteList(records);
  }

  return indexes;
});

const facilityNameById = computed(() => new Map(facilityRecords.value.map((facility: any) => [facility.facilityId, facility.facilityName])));
const carrierById = computed(() => new Map(carriers.value.map(carrier => [carrier.id, carrier])));

const rowViews = computed<MappingRowView[]>(() =>
  group.value && groupData.value ? sortUnmappedFirst(group.value, buildRowViews(group.value, groupData.value)) : []);

const mappedTotal = computed(() => group.value ? mappedCount(group.value, rowViews.value) : 0);

function warningText(warning: MappingWarning): string {
  if(warning.type === "duplicate") {return translate("Two mappings hold this value");}
  if(warning.type === "placesDiffer") {return translate("Orders and returns hold different ids. Saving one id sets both.");}
  if(warning.type === "notChecked") {return translate("Not checked: not an item of these types; check it in NetSuite");}
  const field = translate(NETSUITE_LIST_LABELS[warning.list]);

  return translate(warning.type === "inactive" ? "{field} {id} is inactive" : "{field} {id} is not in NetSuite", { field, id: warning.id });
}

function chipLabelOf(setter: ValueSetter, value: string): string {
  if(setter.type === "pick") {
    const record = listIndexes.value[setter.list]?.get(value);
    return record ? `${record.name} (${value})` : value;
  }
  if(setter.type === "carrier") {
    const carrier = carrierById.value.get(value);
    return carrier ? `${carrier.name} (${value})` : value;
  }
  if(setter.type === "facility") {
    const name = facilityNameById.value.get(value);
    return name ? `${name} (${value})` : value;
  }

  return value;
}

function addLabelOf(setter: ValueSetter, column: MappingColumn, columnCount: number): string {
  if(setter.type === "facility") {return "Facility";}
  if(setter.type === "carrier") {return "Carrier";}
  if(setter.type === "type" || columnCount > 1) {return column.field;}

  return "NetSuite ID";
}

const displayRows = computed(() => {
  const currentGroup = group.value;
  if(!currentGroup) {return [];}

  return rowViews.value.map(view => {
    const rowWarnings = warningsOf(currentGroup, view, listIndexes.value);
    const nameRecord = view.nameList ? listIndexes.value[view.nameList]?.get(view.id) : undefined;
    return {
      view,
      rowKey: view.rowKey,
      title: nameRecord?.name ?? view.name,
      subtitle: view.subtitle && view.subtitle !== (nameRecord?.name ?? view.name) ? view.subtitle : "",
      notes: rowWarnings.filter(warning => warning.type === "notChecked").map(warningText),
      warnings: rowWarnings.filter(warning => warning.type !== "notChecked").map(warningText),
      columns: columnsOfRow(currentGroup, view).map((column, index, columns) => {
        const setter = setterOf(column, view.id);
        const value = view.cells[column.kindId].value;
        return { column, setter, value, isLast: index === columns.length - 1, chipLabel: chipLabelOf(setter, value), addLabel: addLabelOf(setter, column, columns.length) };
      })
    };
  });
});

const visibleRows = computed(() => {
  const query = searchQuery.value.trim().toLowerCase();
  if(!query) {return displayRows.value;}

  return displayRows.value.filter(row => row.title.toLowerCase().includes(query) || row.view.id.toLowerCase().includes(query));
});

const listRequests = new Map<NetSuiteListName, Promise<NetSuiteRecord[]>>();

function requestList(name: NetSuiteListName): Promise<NetSuiteRecord[]> {
  let request = listRequests.get(name);
  if(!request) {
    request = fetchNetSuiteList(name)
      .then(records => {
        listRecords.value = { ...listRecords.value, [name]: records };
        return records;
      })
      .catch(error => {
        listRequests.delete(name);
        throw error;
      });
    listRequests.set(name, request);
  }

  return request;
}

async function loadLists() {
  if(!group.value) {return;}
  const results = await Promise.allSettled(listsOfGroup(group.value).map(requestList));
  listsFailed.value = results.some(result => result.status === "rejected");
  results.forEach(result => {
    if(result.status === "rejected") {logger.error(result.reason);}
  });
}

async function loadCarriers() {
  if(!group.value?.columns.some(column => column.setter.type === "carrier")) {return;}
  try {
    carriers.value = await fetchCarriers();
  } catch(error) {
    logger.error(error);
    listsFailed.value = true;
  }
}

async function reloadRows() {
  if(!group.value) {return;}
  groupData.value = await fetchGroupData(group.value, kinds.value);
}

async function load() {
  isLoading.value = true;
  loadFailed.value = false;
  try {
    kinds.value = await fetchKinds();
    group.value = groupsOfKinds(kinds.value).find(candidate => candidate.groupId === props.groupId);
    if(!group.value) {throw new Error(`No mapping ${props.groupId}`);}
    await reloadRows();
    isLoading.value = false;
    await Promise.all([loadLists(), loadCarriers()]);
  } catch(error) {
    logger.error(error);
    loadFailed.value = true;
  }
  isLoading.value = false;
}

async function ensureList(name: NetSuiteListName): Promise<NetSuiteRecord[] | undefined> {
  emitter.emit("presentLoader");
  try {
    return await requestList(name);
  } catch(error) {
    logger.error(error);
    return undefined;
  } finally {
    emitter.emit("dismissLoader");
  }
}

async function ensureCarriers(): Promise<NetSuiteRecord[] | undefined> {
  if(carriers.value.length) {return carriers.value;}
  emitter.emit("presentLoader");
  try {
    carriers.value = await fetchCarriers();
    return carriers.value;
  } catch(error) {
    logger.error(error);
    return undefined;
  } finally {
    emitter.emit("dismissLoader");
  }
}

async function pickRecord(records: NetSuiteRecord[], row: MappingRowView, current: string, selectTitle: string, searchPlaceholder: string): Promise<string | undefined> {
  const pickModal = await modalController.create({
    component: SelectNetSuiteRecordModal,
    componentProps: {
      records,
      currentId: current,
      title: selectTitle,
      searchPlaceholder,
      bannerTitle: translate("Value to map"),
      bannerMessage: row.name
    }
  });
  await pickModal.present();
  const { data } = await pickModal.onDidDismiss();

  return data?.value?.netSuiteId || undefined;
}

async function pickFacility(row: MappingRowView, current: string): Promise<string | undefined> {
  const facilityModal = await modalController.create({
    component: SelectFacilityModal,
    componentProps: {
      selectedFacilities: current ? [{ facilityId: current }] : [],
      isFacilityLogin: true,
      bannerTitle: translate("Value to map"),
      bannerMessage: row.name
    }
  });
  await facilityModal.present();
  const { data } = await facilityModal.onDidDismiss();

  return data?.value?.selectedFacilities?.[0]?.facilityId || undefined;
}

async function optionsAvailable(setter: ValueSetter): Promise<boolean> {
  if(setter.type === "pick") {return !!(await ensureList(setter.list));}
  if(setter.type === "carrier") {return !!(await ensureCarriers());}

  return true;
}

async function pickedValue(setter: ValueSetter, column: MappingColumn, row: MappingRowView, current: string): Promise<string | undefined> {
  if(setter.type === "pick") {
    const field = translate(column.field);
    return pickRecord(listRecords.value[setter.list] ?? [], row, current, translate("Select {field}", { field }), translate("Search {field}", { field }));
  }
  if(setter.type === "carrier") {
    return pickRecord(carriers.value, row, current, translate("Select carrier"), translate("Search carriers"));
  }

  return pickFacility(row, current);
}

async function save(row: MappingRowView, column: MappingColumn, mappingValue: string, changeReason: string): Promise<boolean> {
  const saved = await saveMapping({ kindId: column.kindId, omsValueId: row.id, mappingValue, changeReason });
  if(saved) {await reloadRows();}

  return saved;
}

async function requestChange(row: MappingRowView, column: MappingColumn, current: string): Promise<MappingChange | undefined> {
  const setter = setterOf(column, row.id);
  if(setter.type === "type" || !(await optionsAvailable(setter))) {
    return askValueAndReason(translate("Add NetSuite ID"), translate(column.field), current);
  }
  const picked = await pickedValue(setter, column, row, current);
  if(!picked || picked === current) {return undefined;}
  const changeReason = await askReason();

  return changeReason ? { mappingValue: picked, changeReason } : undefined;
}

async function editCell(row: MappingRowView, column: MappingColumn) {
  const change = await requestChange(row, column, row.cells[column.kindId].value);
  if(change) {await save(row, column, change.mappingValue, change.changeReason);}
}

async function removeCell(row: MappingRowView, column: MappingColumn) {
  const changeReason = await askReason();
  if(changeReason) {await save(row, column, "", changeReason);}
}

async function toggleCell(row: MappingRowView, column: MappingColumn, event: CustomEvent) {
  const checkbox = event.target as HTMLIonCheckboxElement;
  const checked = event.detail.checked;
  const changeReason = await askReason();
  const saved = changeReason ? await save(row, column, checked ? "Y" : "N", changeReason) : false;
  if(!saved) {checkbox.checked = !checked;}
}

async function openCreateModal() {
  if(!(await ensureCarriers())) {
    listsFailed.value = true;
    return;
  }
  isCreateModalOpen.value = true;
}

function closeCreateModal() {
  isCreateModalOpen.value = false;
  createValue.value = "";
  createCarrierId.value = "";
}

async function createMapping() {
  const create = group.value?.create;
  if(!create) {return;}
  const changeReason = await askReason();
  if(!changeReason) {return;}
  const saved = await saveMapping({ kindId: create.kindId, omsValueId: createValue.value.trim(), mappingValue: createCarrierId.value, changeReason });
  if(!saved) {return;}
  closeCreateModal();
  await reloadRows();
}

onIonViewWillEnter(load);
</script>

<style scoped>
.mapping-warning {
  color: var(--ion-color-danger-shade);
}
</style>
