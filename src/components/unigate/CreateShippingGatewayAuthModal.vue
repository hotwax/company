<template>
  <ion-header>
    <ion-toolbar>
      <ion-buttons slot="start">
        <ion-button @click="dismiss()">
          <ion-icon slot="icon-only" :icon="closeOutline" />
        </ion-button>
      </ion-buttons>
      <ion-title>{{ isEdit ? translate("Edit carrier credentials") : translate("Add carrier credentials") }}</ion-title>
    </ion-toolbar>
  </ion-header>

  <ion-content class="ion-padding">
    <form @submit.prevent="save">
      <ion-note v-if="inUse" color="warning" data-testid="gateway-auth-shared-note">
        {{ translate("These credentials are in use. Saving changes every store and facility using them.") }}
      </ion-note>

      <ion-list>
        <ion-item>
          <ion-select
            interface="popover"
            v-model="formData.shippingGatewayConfigId"
            :label="translate('Gateway provider')"
            label-placement="floating"
            :disabled="isEdit"
            required
            data-testid="gateway-provider-select"
          >
            <ion-select-option
              v-for="cfg in shippingGatewayConfigs"
              :key="cfg.shippingGatewayConfigId"
              :value="cfg.shippingGatewayConfigId"
            >
              {{ cfg.description || cfg.shippingGatewayConfigId }} ({{ cfg.shippingGatewayConfigId }})
            </ion-select-option>
          </ion-select>
        </ion-item>
        <ion-item v-if="status.gatewayConfigs === 'error'" lines="none">
          <ion-label color="danger" class="ion-text-wrap">{{ translate("Unable to load gateway providers.") }}</ion-label>
        </ion-item>

        <ion-item>
          <ion-input
            :value="authId"
            :label="translate('Auth ID')"
            label-placement="floating"
            :readonly="true"
            data-testid="gateway-auth-id-input"
          />
        </ion-item>

        <ion-item>
          <ion-input
            v-model="formData.username"
            :label="translate(profile?.credential.keyLabel || 'Account username / Key')"
            label-placement="floating"
            autocomplete="off"
            data-testid="gateway-auth-username-input"
          />
        </ion-item>

        <ion-item v-if="!profile">
          <ion-input
            v-model="formData.password"
            :label="translate('Account password / Secret')"
            label-placement="floating"
            :type="showPassword ? 'text' : 'password'"
            autocomplete="new-password"
            data-testid="gateway-auth-password-input"
          />
          <ion-button
            slot="end"
            fill="clear"
            @click="showPassword = !showPassword"
            :title="showPassword ? translate('Hide secret') : translate('Show secret')"
          >
            <ion-icon slot="icon-only" :icon="showPassword ? eyeOffOutline : eyeOutline" />
          </ion-button>
        </ion-item>

        <ion-item>
          <ion-input
            v-model="formData.publicKey"
            :label="translate(profile?.credential.secretLabel || 'Public key / Token')"
            label-placement="floating"
            :type="showPublicKey ? 'text' : 'password'"
            autocomplete="new-password"
            data-testid="gateway-auth-publickey-input"
          />
          <ion-button
            slot="end"
            fill="clear"
            @click="showPublicKey = !showPublicKey"
            :title="showPublicKey ? translate('Hide secret') : translate('Show secret')"
          >
            <ion-icon slot="icon-only" :icon="showPublicKey ? eyeOffOutline : eyeOutline" />
          </ion-button>
        </ion-item>

        <ion-item v-if="profile">
          <ion-select
            interface="popover"
            v-model="formData.baseUrl"
            :label="translate('Environment')"
            label-placement="floating"
            data-testid="gateway-auth-environment-select"
          >
            <ion-select-option v-for="environment in environmentOptions" :key="environment.value" :value="environment.value">
              {{ environment.label }}
            </ion-select-option>
          </ion-select>
        </ion-item>

        <template v-else>
          <ion-item>
            <ion-input
              v-model="formData.baseUrl"
              :label="translate('Gateway URL')"
              label-placement="floating"
              required
              data-testid="gateway-auth-baseurl-input"
            />
          </ion-item>

          <ion-item>
            <ion-input
              v-model="formData.authHeaderName"
              :label="translate('Auth header name')"
              label-placement="floating"
              placeholder="Authorization"
            />
          </ion-item>
        </template>
      </ion-list>

      <ion-note v-if="isEdit">
        {{ translate("Saved secrets are never shown. Enter them again; a secret left blank may be cleared.") }}
      </ion-note>
      <ion-note v-if="blocker" color="danger">{{ translate(blocker) }}</ion-note>

      <div class="ion-padding-top">
        <ion-button
          expand="block"
          type="submit"
          :disabled="isSaving || !isValid"
          data-testid="save-gateway-auth-btn"
        >
          <ion-spinner v-if="isSaving" slot="start" />
          {{ isEdit ? translate("Update credentials") : translate("Save credentials") }}
        </ion-button>
      </div>
    </form>
  </ion-content>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from "vue";
import {
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonInput,
  IonItem,
  IonLabel,
  IonList,
  IonNote,
  IonSelect,
  IonSelectOption,
  IonSpinner,
  IonTitle,
  IonToolbar,
  modalController,
} from "@ionic/vue";
import { closeOutline, eyeOffOutline, eyeOutline } from "ionicons/icons";
import { commonUtil, logger, translate } from "@common";
import {
  createShippingGatewayAuth,
  fetchShippingGatewayAuths,
  fetchShippingGatewayConfigs,
  fetchUnigateRemoteConfig,
  type ShippingGatewayAuth,
  updateShippingGatewayAuth,
  useUnigate,
} from "@/composables/useUnigate";
import { SHIPPING_GATEWAY_PROFILES } from "@/config/shippingGateways";
import { buildGatewayAuthId, isGatewayForCarrier } from "@/utils/shippingGateway";

const props = defineProps<{
  auth?: ShippingGatewayAuth | null;
  /** A gateway or carrier id; the matching provider is preselected. */
  defaultConfigId?: string;
  /** Warns, while editing, that shipping settings already depend on the credential. */
  inUse?: boolean;
}>();

const { shippingGatewayConfigs, shippingGatewayAuths, tenantId, status } = useUnigate();

const isEdit = computed(() => Boolean(props.auth?.shippingGatewayAuthId));

const formData = reactive({
  shippingGatewayConfigId: props.auth?.shippingGatewayConfigId || props.defaultConfigId || "",
  username: props.auth?.username || "",
  password: "",
  publicKey: "",
  baseUrl: props.auth?.baseUrl || "",
  authHeaderName: props.auth?.authHeaderName || "Authorization",
});

const showPassword = ref(false);
const showPublicKey = ref(false);
const isSaving = ref(false);

const profile = computed(() => SHIPPING_GATEWAY_PROFILES[formData.shippingGatewayConfigId]);

const environmentOptions = computed(() => {
  const environments = (profile.value?.credential.environments ?? [])
    .map((row) => ({ value: row.value, label: translate(row.label) }));
  const saved = props.auth?.baseUrl;
  // A custom URL saved elsewhere stays selectable instead of being replaced silently.
  return saved && !environments.some((row) => row.value === saved)
    ? [...environments, { value: saved, label: saved }]
    : environments;
});

/** Another gateway's URL or environment never carries over. */
watch(() => formData.shippingGatewayConfigId, () => {
  if (!isEdit.value) formData.baseUrl = "";
});

const authId = computed(() => props.auth?.shippingGatewayAuthId ||
  (formData.shippingGatewayConfigId
    ? buildGatewayAuthId(
      tenantId.value,
      formData.shippingGatewayConfigId,
      shippingGatewayAuths.value.map((row) => row.shippingGatewayAuthId),
    )
    : ""));

/** A new id is only safe to save once the tenant and the ids already taken are known. */
const blocker = computed(() => {
  if (isEdit.value) return "";
  if (status.value.auths === "error") return "Unable to load carrier credentials.";
  return status.value.config === "success" && !tenantId.value ? "Connect Unigate before adding credentials." : "";
});

const isValid = computed(() => Boolean(
  (isEdit.value || (status.value.auths === "success" && tenantId.value)) &&
  formData.shippingGatewayConfigId &&
  authId.value &&
  formData.baseUrl.trim() &&
  // Saving overwrites the stored secret, so a known gateway needs both values every time.
  (!profile.value || (formData.username.trim() && formData.publicKey.trim()))
));

onMounted(async () => {
  await Promise.all([fetchShippingGatewayConfigs(), fetchShippingGatewayAuths(true), fetchUnigateRemoteConfig()]);
  if (!isEdit.value) {
    const match = shippingGatewayConfigs.value.find((cfg) =>
      isGatewayForCarrier(cfg.shippingGatewayConfigId, formData.shippingGatewayConfigId));
    // Never keep a carrier id that is not a gateway.
    formData.shippingGatewayConfigId = match?.shippingGatewayConfigId || "";
  }
});

function dismiss(saved = false) {
  modalController.dismiss({ saved });
}

async function save() {
  if (!isValid.value || isSaving.value) return;
  isSaving.value = true;
  try {
    const payload = {
      shippingGatewayConfigId: formData.shippingGatewayConfigId,
      // Not edited here; sent back so an update does not clear one saved earlier.
      ...(props.auth?.description && { description: props.auth.description }),
      username: formData.username.trim(),
      ...(formData.password.trim() && { password: formData.password.trim() }),
      ...(formData.publicKey.trim() && { publicKey: formData.publicKey.trim() }),
      baseUrl: formData.baseUrl.trim(),
      authHeaderName: formData.authHeaderName.trim(),
    };
    if (isEdit.value) {
      await updateShippingGatewayAuth(authId.value, payload);
      commonUtil.showToast(translate("Carrier credentials updated successfully."));
    } else {
      await createShippingGatewayAuth({ ...payload, shippingGatewayAuthId: authId.value });
      commonUtil.showToast(translate("Carrier credentials created successfully."));
    }
    dismiss(true);
  } catch (err: any) {
    const serverError = commonUtil.getErrorMessage(err);
    logger.error(err);
    commonUtil.showToast(`${translate("Failed to save carrier credentials.")} ${serverError}`);
  } finally {
    isSaving.value = false;
  }
}
</script>
