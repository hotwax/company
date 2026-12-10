<template>
  <ion-header>
    <ion-toolbar>
      <ion-buttons slot="start">
        <ion-button @click="dismiss()">
          <ion-icon slot="icon-only" :icon="closeOutline" />
        </ion-button>
      </ion-buttons>
      <ion-title>{{ title || (isEdit ? translate("Edit carrier mapping") : translate("Add carrier mapping")) }}</ion-title>
    </ion-toolbar>
  </ion-header>

  <ion-content class="ion-padding">
    <form @submit.prevent="save">
      <ion-list>
        <!-- Carrier Party -->
        <ion-item>
          <ion-select
            interface="popover"
            v-model="formData.carrierPartyId"
            :label="translate('Carrier')"
            label-placement="floating"
            :disabled="isEdit || Boolean(defaultCarrierPartyId)"
            required
            data-testid="carrier-party-select"
          >
            <ion-select-option
              v-for="c in carriers"
              :key="c.partyId"
              :value="c.partyId"
            >
              {{ c.groupName || c.partyId }} ({{ c.partyId }})
            </ion-select-option>
          </ion-select>
        </ion-item>

        <!-- Product Store -->
        <ion-item>
          <ion-select
            interface="popover"
            v-model="formData.productStoreId"
            :label="translate('Product store')"
            label-placement="floating"
            :disabled="isEdit || Boolean(productStoreId)"
            required
            data-testid="carrier-product-store-select"
          >
            <ion-select-option
              v-for="store in productStores"
              :key="store.productStoreId"
              :value="store.productStoreId"
            >
              {{ store.storeName || store.productStoreId }} ({{ store.productStoreId }})
            </ion-select-option>
          </ion-select>
        </ion-item>

        <!-- Gateway Auth -->
        <ion-item>
          <ion-select
            interface="popover"
            v-model="formData.gatewayAuthId"
            :label="translate('Gateway auth / Credentials')"
            label-placement="floating"
            required
            data-testid="carrier-gateway-auth-select"
          >
            <ion-select-option
              v-for="auth in authOptions"
              :key="auth.shippingGatewayAuthId"
              :value="auth.shippingGatewayAuthId"
            >
              {{ auth.description || auth.shippingGatewayAuthId }} ({{ auth.shippingGatewayConfigId }})
            </ion-select-option>
          </ion-select>
        </ion-item>

        <!-- Facility (Optional) -->
        <ion-item>
          <ion-select
            interface="popover"
            v-model="formData.facilityId"
            :label="translate('Facility (optional)')"
            label-placement="floating"
            :disabled="facilityId !== undefined"
            data-testid="carrier-facility-select"
          >
            <ion-select-option value="">
              {{ translate("All facilities (Store default)") }}
            </ion-select-option>
            <ion-select-option
              v-for="f in facilities"
              :key="f.facilityId"
              :value="f.facilityId"
            >
              {{ f.facilityName || f.facilityId }} ({{ f.facilityId }})
            </ion-select-option>
          </ion-select>
        </ion-item>

        <!-- Carrier Account Number -->
        <ion-item>
          <ion-input
            v-model="formData.carrierAccountId"
            :label="translate('Carrier account number')"
            label-placement="floating"
            placeholder="e.g. 510087780"
            data-testid="carrier-account-id-input"
          />
        </ion-item>

        <!-- Customer Number -->
        <ion-item>
          <ion-input
            v-model="formData.customerNumber"
            :label="translate('Customer number')"
            label-placement="floating"
            placeholder="e.g. 00012345"
            data-testid="carrier-customer-number-input"
          />
        </ion-item>

        <!-- Gateway settings: a list when the gateway's values are known, free text otherwise -->
        <ion-item v-for="field in settingFields" :key="field.name">
          <ion-select
            interface="popover"
            v-if="field.options.length"
            v-model="formData[field.name]"
            :label="translate(field.label)"
            label-placement="floating"
            :data-testid="field.testId"
          >
            <ion-select-option value="">{{ translate("Not set") }}</ion-select-option>
            <ion-select-option v-for="option in field.options" :key="option.value" :value="option.value">
              {{ option.label }}
            </ion-select-option>
          </ion-select>
          <ion-input
            v-else
            v-model="formData[field.name]"
            :label="translate(field.label)"
            label-placement="floating"
            :data-testid="field.testId"
          />
        </ion-item>

        <!-- Weight UOM -->
        <ion-item>
          <ion-select
            interface="popover"
            v-model="formData.weightUomId"
            :label="translate('Weight unit of measure')"
            label-placement="floating"
          >
            <ion-select-option v-for="uom in weightUoms" :key="uom.uomId" :value="uom.uomId">
              {{ uom.description || uom.uomId }}
            </ion-select-option>
          </ion-select>
        </ion-item>
      </ion-list>

      <div class="ion-padding-top">
        <ion-button
          expand="block"
          type="submit"
          :disabled="isSaving || !isValid"
          data-testid="save-carrier-config-btn"
        >
          <ion-spinner v-if="isSaving" slot="start" />
          {{ isEdit ? translate("Update mapping") : translate("Save mapping") }}
        </ion-button>
      </div>
    </form>
  </ion-content>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from "vue";
import {
  alertController,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonInput,
  IonItem,
  IonList,
  IonSelect,
  IonSelectOption,
  IonSpinner,
  IonTitle,
  IonToolbar,
  modalController,
} from "@ionic/vue";
import { closeOutline } from "ionicons/icons";
import { commonUtil, logger, translate } from "@common";
import {
  fetchShippingGatewayAuths,
  saveCarrierStoreConfig,
  type ShippingCarrierConfig,
  useUnigate,
} from "@/composables/useUnigate";
import { useCarriers } from "@/composables/useCarriers";
import { useProductStores } from "@/composables/useProductStores";
import { useFacilities } from "@/composables/useFacilities";
import { type CarrierConfigOptionField, SHIPPING_GATEWAY_PROFILES } from "@/config/shippingGateways";
import { useEnumOptions, useWeightUoms } from "@/composables/useSeed";
import { isGatewayForCarrier } from "@/utils/shippingGateway";
import { translateMutationError } from "@/utils/errorPresentation";
import { isCacheReconciliationError } from "@/utils/db/cacheReconciliationError";

const props = defineProps<{
  config?: ShippingCarrierConfig | null;
  defaultCarrierPartyId?: string;
  /** Locks the store when the modal is opened from one. */
  productStoreId?: string;
  /** Locks the facility; an empty string means the store default. */
  facilityId?: string;
  /** Shows only the label size that applies to this kind of facility. */
  facilityParentTypeId?: string;
  /** Values a new row starts from, such as the store default. */
  template?: ShippingCarrierConfig | null;
  title?: string;
}>();

const { shippingGatewayAuths } = useUnigate();
const { carriers } = useCarriers();
const { productStores } = useProductStores();
const { facilities } = useFacilities();

const isEdit = computed(() => Boolean(props.config?.carrierConfigId));
const source: Partial<ShippingCarrierConfig> = props.config || props.template || {};

const formData = reactive({
  carrierPartyId: props.config?.carrierPartyId || props.defaultCarrierPartyId || "",
  productStoreId: props.config?.productStoreId || props.productStoreId || "",
  facilityId: props.config?.facilityId || props.facilityId || "",
  gatewayAuthId: source.gatewayAuthId || "",
  carrierAccountId: source.carrierAccountId || "",
  customerNumber: source.customerNumber || "",
  packagingType: source.packagingType || "",
  dropoffType: source.dropoffType || "",
  labelSize: source.labelSize || "",
  physicalStoreLabelSize: source.physicalStoreLabelSize || "",
  distributionCenterLabelSize: source.distributionCenterLabelSize || "",
  labelImageType: source.labelImageType || "",
  zplLabelImageType: source.zplLabelImageType || "",
  weightUomId: source.weightUomId || "",
});

const { weightUoms } = useWeightUoms();
const isSaving = ref(false);

/** The carrier's own gateway credentials; all of them when the carrier id matches no gateway. */
const authOptions = computed(() => {
  const own = shippingGatewayAuths.value.filter((auth) =>
    isGatewayForCarrier(auth.shippingGatewayConfigId, formData.carrierPartyId));
  if (!own.length) return shippingGatewayAuths.value;
  const selected = shippingGatewayAuths.value.find((auth) => auth.shippingGatewayAuthId === formData.gatewayAuthId);
  return selected && !own.includes(selected) ? [...own, selected] : own;
});

const gatewayId = computed(() => {
  const auth = shippingGatewayAuths.value.find((row) => row.shippingGatewayAuthId === formData.gatewayAuthId);
  return auth?.shippingGatewayConfigId || formData.carrierPartyId;
});
const profile = computed(() => SHIPPING_GATEWAY_PROFILES[gatewayId.value]);
const enumOptions = useEnumOptions();

type SettingField = CarrierConfigOptionField | "physicalStoreLabelSize" | "distributionCenterLabelSize" | "zplLabelImageType";

const settingFields = computed(() => {
  // A gateway with no enumerations loaded gets a free-text field.
  const field = (name: SettingField, label: string, enumType: string, testId: string, accepts = (_code: string) => true) => {
    const options = enumOptions(`${gatewayId.value}_${enumType}`).filter((option) => accepts(option.value));
    const current = formData[name];
    return {
      name,
      label,
      testId,
      // A saved value outside the list stays visible so saving cannot drop it unnoticed.
      options: options.length && current && !options.some((row) => row.value === current)
        ? [...options, { value: current, label: current }]
        : options,
    };
  };
  // A facility's own settings show the store label size only when the facility is a physical store.
  const labelSizes = !props.facilityId || props.facilityParentTypeId === "PHYSICAL_STORE"
    ? [field("physicalStoreLabelSize", "Label size for physical stores", "LABEL_SIZE", "carrier-store-label-size-select")]
    : [];

  return [
    field("packagingType", "Packaging type", "PACKAGING_TYPE", "carrier-packaging-type-select"),
    field("dropoffType", "Dropoff type", "DROPOFF_TYPE", "carrier-dropoff-type-select"),
    ...labelSizes,
    field("labelImageType", "Label image type", "LABEL_IMAGE_TYPE", "carrier-label-image-type-select"),
    field("zplLabelImageType", "ZPL image type (overrides label image type)", "LABEL_IMAGE_TYPE", "carrier-zpl-image-type-select", (code) => code.startsWith("ZPL")),
  ];
});

/** A new row starts from the gateway's usual values; saved and copied rows are left as they are. */
watch(profile, (next) => {
  if (!next || props.config || props.template) return;
  for (const [name, value] of Object.entries(next.defaults) as [CarrierConfigOptionField, string][]) {
    if (!formData[name]) formData[name] = value;
  }
  for (const name of ["physicalStoreLabelSize", "distributionCenterLabelSize"] as const) {
    if (!formData[name]) formData[name] = next.defaults.labelSize;
  }
  if (!formData.weightUomId) formData.weightUomId = "WT_lb";
}, { immediate: true });

const isValid = computed(() => {
  return Boolean(
    formData.carrierPartyId &&
    formData.productStoreId &&
    formData.gatewayAuthId
  );
});

onMounted(async () => {
  await fetchShippingGatewayAuths();
  // Preselect only when there is no choice to make, so a store never lands on another's login.
  if (!formData.gatewayAuthId && formData.carrierPartyId && authOptions.value.length === 1) {
    formData.gatewayAuthId = authOptions.value[0].shippingGatewayAuthId;
  }
});

function dismiss(saved = false) {
  modalController.dismiss({ saved });
}

async function confirmCredentialChange(): Promise<boolean> {
  const previous = props.config?.gatewayAuthId;
  if (!previous || previous === formData.gatewayAuthId) return true;

  const alert = await alertController.create({
    header: translate("Change credentials?"),
    message: translate("Labels created with the old credentials may fail to void after this change."),
    buttons: [
      { text: translate("Cancel"), role: "cancel" },
      { text: translate("Change"), role: "confirm" },
    ],
  });
  await alert.present();
  const { role } = await alert.onDidDismiss();
  return role === "confirm";
}

async function save() {
  if (!isValid.value || isSaving.value || !(await confirmCredentialChange())) return;
  isSaving.value = true;
  try {
    const payload: Record<string, string> = {
      carrierPartyId: formData.carrierPartyId,
      productStoreId: formData.productStoreId,
      gatewayAuthId: formData.gatewayAuthId,
    };
    if (props.config?.carrierConfigId) payload.carrierConfigId = props.config.carrierConfigId;
    const optional = [
      "facilityId", "carrierAccountId", "customerNumber", "packagingType", "dropoffType", "labelSize",
      "physicalStoreLabelSize", "distributionCenterLabelSize", "labelImageType", "zplLabelImageType", "weightUomId",
    ] as const;
    for (const name of optional) {
      const value = formData[name].trim();
      // An update sends "" to clear a saved value; leaving the key out would keep it.
      if (value || props.config?.[name]) payload[name] = value;
    }
    // A copied row keeps the settings this form does not show for this kind of facility.
    if (!isEdit.value && props.template?.smartPostHub) payload.smartPostHub = props.template.smartPostHub;

    await saveCarrierStoreConfig(payload as unknown as ShippingCarrierConfig);
    commonUtil.showToast(translate("Carrier mapping saved successfully."));
    dismiss(true);
  } catch (err: any) {
    logger.error(err);
    // Saved but not re-read: close, so the same row is not submitted again.
    if (isCacheReconciliationError(err)) {
      commonUtil.showToast(translateMutationError(err, "Failed to save carrier mapping."));
      dismiss(true);
      return;
    }
    const serverError = commonUtil.getErrorMessage(err);
    commonUtil.showToast(`${translate("Failed to save carrier mapping.")} ${serverError}`);
  } finally {
    isSaving.value = false;
  }
}
</script>
