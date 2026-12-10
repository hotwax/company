/**
 * What a gateway needs that is not reference data. Every carrier shares the same screens; its option
 * lists are enumerations (`<gateway>_PACKAGING_TYPE`, …), and a gateway listed here also gets named
 * credential fields and starting values.
 */

export interface GatewayOption {
  value: string;
  label: string;
}

export type CarrierConfigOptionField = "packagingType" | "dropoffType" | "labelSize" | "labelImageType";

export interface ShippingGatewayProfile {
  credential: {
    keyLabel: string;
    secretLabel: string;
    environments: GatewayOption[];
  };
  defaults: Record<CarrierConfigOptionField, string>;
}

export const SHIPPING_GATEWAY_PROFILES: Record<string, ShippingGatewayProfile> = {
  FEDEX: {
    credential: {
      // FedEx reads the API key from `username` and the secret from `publicKey`.
      keyLabel: "API key",
      secretLabel: "Secret key",
      environments: [
        { value: "https://apis.fedex.com", label: "Production" },
        { value: "https://apis-sandbox.fedex.com", label: "Sandbox" },
      ],
    },
    defaults: {
      packagingType: "YOUR_PACKAGING",
      dropoffType: "USE_SCHEDULED_PICKUP",
      labelSize: "PAPER_4X6",
      labelImageType: "PNG",
    },
  },
};
