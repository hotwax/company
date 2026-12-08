import { describe, expect, it } from "vitest";
import { buildGatewayAuthId, carrierConfigsFor, isGatewayForCarrier } from "@/utils/shippingGateway";

describe("shippingGateway utils", () => {
  it("matches a gateway to a carrier exactly, ignoring case and separators", () => {
    expect(isGatewayForCarrier("CANADA_POST", "CanadaPost")).toBe(true);
    expect(isGatewayForCarrier("FEDEX", "FEDEX_FREIGHT")).toBe(false);
    expect(isGatewayForCarrier("", "FEDEX")).toBe(false);
  });

  it("builds a tenant-scoped id within 40 characters that is not already taken", () => {
    expect(buildGatewayAuthId("acme", "FEDEX", [])).toBe("ACME_FEDEX");
    expect(buildGatewayAuthId("acme", "FEDEX", ["acme_fedex"])).toBe("ACME_FEDEX_2");

    const tenant = "x".repeat(60);
    const first = buildGatewayAuthId(tenant, "FEDEX", []);
    const second = buildGatewayAuthId(tenant, "FEDEX", [first]);
    expect(first).toHaveLength(40);
    expect(second).toHaveLength(40);
    expect(second.endsWith("_2")).toBe(true);
  });

  it("separates the store default from facility rows", () => {
    const rows = [
      { carrierPartyId: "FEDEX", productStoreId: "S", facilityId: null },
      { carrierPartyId: "FEDEX", productStoreId: "S", facilityId: "F1" },
    ];

    expect(carrierConfigsFor(rows, "FEDEX", "S")).toEqual([rows[0]]);
    expect(carrierConfigsFor(rows, "FEDEX", "S", "F1")).toEqual([rows[1]]);
  });
});
