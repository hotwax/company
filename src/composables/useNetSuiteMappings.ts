import { alertController } from "@ionic/vue";
import { api, commonUtil, emitter, logger, translate } from "@common";
import {
  NETSUITE_LISTS,
  isInForce,
  isPhysicalFacility,
  type GroupData,
  type LoadedRowSet,
  type MappingColumn,
  type MappingGroup,
  type MappingRowSet,
  type MappingKind,
  type NetSuiteListName,
  type NetSuiteRecord,
  type OmsRow,
  type StoredEntry
} from "@/utils/netSuiteMappings";

const PAGE_SIZE = 100;
const MAX_PAGES = 50;
const NETSUITE_FULFILLMENT_GROUP_ID = "NETSUITE_FULFILLMENT";
const TAX_INCLUSIVE_SETTING_ID = "SHPFY_TAX_INCLUSIVE";
const SALES_CHANNEL_TYPE_ID = "ORDER_SALES_CHANNEL";
const RETURN_ITEM_STATUS_TYPE_ID = "INV_SERIALIZED_STTS";
const CARRIER_ROLE_TYPE_ID = "CARRIER";

export interface MappingChange {
  mappingValue: string;
  changeReason: string;
}

export interface MappingSave extends MappingChange {
  kindId: string;
  omsValueId: string;
}

async function allNodes(root: string, fields: string, query?: string, pageSize = PAGE_SIZE): Promise<any[]> {
  const queryText = `query Rows($query: String, $first: Int, $after: String) {
    ${root}(query: $query, first: $first, after: $after) {
      edges { node { ${fields} } }
      pageInfo { hasNextPage endCursor }
    }
  }`;
  const nodes: any[] = [];
  let after: string | null = null;
  for(let page = 0; page < MAX_PAGES; page++) {
    const resp: any = await api({ url: "graphql", method: "post", data: { query: queryText, variables: { query, first: pageSize, after }, operationName: "Rows" } });
    if(commonUtil.hasError(resp) || resp?.data?.errors?.length || !resp?.data?.data) {throw resp;}
    const connection = resp.data.data[root];
    nodes.push(...connection.edges.map((edge: any) => edge.node));
    if(!connection.pageInfo.hasNextPage) {return nodes;}
    after = connection.pageInfo.endCursor;
  }

  throw new Error(`${root} has more than ${MAX_PAGES * pageSize} rows`);
}

const idAndName = (id: string, name: string | null | undefined): OmsRow => ({ id, name: name || id, subtitle: id });

async function kindKeyRows(kindId: string): Promise<OmsRow[]> {
  const kinds = await allNodes("netSuiteMappingKinds", "kindId keys(first: 25) { valueKey description sequenceNum }", `kindId:${kindId}`, 1);
  const keys: any[] = kinds.find(kind => kind.kindId === kindId)?.keys ?? [];

  return [...keys]
    .sort((a, b) => a.sequenceNum - b.sequenceNum)
    .map(key => idAndName(key.valueKey, key.description));
}

async function omsRowsOf(rowSet: MappingRowSet): Promise<OmsRow[]> {
  switch(rowSet.source) {
    case "shipmentMethodTypes":
      return (await allNodes("shipmentMethodTypes", "shipmentMethodTypeId description")).map(row => idAndName(row.shipmentMethodTypeId, row.description));
    case "returnReasons":
      return (await allNodes("returnReasons", "returnReasonId description")).map(row => idAndName(row.returnReasonId, row.description));
    case "salesChannels":
      return (await allNodes("enumerations", "enumId description", `enumTypeId:${SALES_CHANNEL_TYPE_ID}`)).map(row => idAndName(row.enumId, row.description));
    case "returnItemStatuses":
      return (await allNodes("statusItems", "statusId description", `statusTypeId:${RETURN_ITEM_STATUS_TYPE_ID}`)).map(row => idAndName(row.statusId, row.description));
    case "shopsByShopifyShopId":
      return (await allNodes("shopifyShops", "shopifyShopId name")).map(row => idAndName(row.shopifyShopId, row.name));
    case "shopsByShopId":
      return (await allNodes("shopifyShops", "shopId name")).map(row => idAndName(row.shopId, row.name));
    case "kindKeys":
      return kindKeyRows(rowSet.kindIds[0]);
    case "physicalFacilities":
      return (await allNodes("facilities", "facilityId facilityName facilityTypeId facilityType { facilityTypeId parentTypeId }"))
        .filter(isPhysicalFacility)
        .map(row => idAndName(row.facilityId, row.facilityName));
    case "promotions":
      return (await allNodes("productPromos", "productPromoId promoName")).map(row => idAndName(row.productPromoId, row.promoName));
    case "taxRates":
      return (await allNodes("taxAuthorityRateProducts", "taxAuthorityRateSeqId taxAuthGeoId taxAuthPartyId taxPercentage")).map(row => ({
        id: row.taxAuthorityRateSeqId,
        name: `${row.taxAuthGeoId} / ${row.taxAuthPartyId} / ${row.taxPercentage}%`,
        subtitle: row.taxAuthorityRateSeqId
      }));
    case "taxAuthorities":
      return (await allNodes("taxAuthorities", "taxAuthGeoId taxAuthPartyId")).map(row => ({
        id: `${row.taxAuthGeoId}::${row.taxAuthPartyId}`,
        name: `${row.taxAuthGeoId} / ${row.taxAuthPartyId}`,
        subtitle: `${row.taxAuthGeoId}::${row.taxAuthPartyId}`
      }));
    case "serviceProducts":
      return serviceProductRows();
    case "paymentMethodTypes":
      return (await allNodes("paymentMethodTypes", "paymentMethodTypeId description")).map(row => idAndName(row.paymentMethodTypeId, row.description));
    case "savedMappings":
      return [];
  }
}

const ALWAYS_SERVICE_PRODUCT_IDS = ["APPEASEMENT", "GIFT_CARD"];
const CREDIT_PRODUCT_SETTING_IDS = "NS_RTN_GRP_CRDT_PROD,NS_RTN_ST_CRDT_PROD";
const RETURN_CONFIG_TYPE_ID = "NS_RETURN_CONFIG";
const RESTOCK_FEE_KEY = "RestockFeeProductId";
const FEE_IDENTIFICATION_TYPE_ID = "SHOPIFY_TAX_TITLE";
const ITEM_IDENTIFICATION_TYPE_ID = "NETSUITE_PRODUCT_ID";
const PRODUCT_CHUNK = 50;

const chunksOf = <T>(values: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(values.length / size) }, (_, index) => values.slice(index * size, (index + 1) * size));

async function serviceProductRows(): Promise<OmsRow[]> {
  const now = Date.now();
  const [creditSettings, shipmentMethods, returnConfig, feeIdentifications] = await Promise.all([
    allNodes("productStoreSettings", "settingValue", `settingTypeEnumId:${CREDIT_PRODUCT_SETTING_IDS}`),
    allNodes("productStoreShipmentMeths", "shippingChargeProductId shippingDiscountProductId"),
    allNodes("integrationTypeMappings", "mappingKey mappingValue", `integrationTypeId:${RETURN_CONFIG_TYPE_ID}`),
    allNodes("goodIdentifications", "productId fromDate thruDate", `goodIdentificationTypeId:${FEE_IDENTIFICATION_TYPE_ID}`)
  ]);
  const ids = [...new Set([
    ...ALWAYS_SERVICE_PRODUCT_IDS,
    ...creditSettings.map(row => row.settingValue),
    ...shipmentMethods.flatMap(row => [row.shippingChargeProductId, row.shippingDiscountProductId]),
    ...returnConfig.filter(row => row.mappingKey === RESTOCK_FEE_KEY).map(row => row.mappingValue),
    ...feeIdentifications.filter(row => isInForce(row, now)).map(row => row.productId)
  ].filter(Boolean))] as string[];
  const found = (await Promise.all(chunksOf(ids, PRODUCT_CHUNK).map(chunk =>
    allNodes("products", "productId productName internalName", `productId:${chunk.join(",")}`, PRODUCT_CHUNK)))).flat();

  return found
    .map(product => idAndName(product.productId, product.productName || product.internalName))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function facilityPartyLinkEntries(roleTypeId: string, now: number): Promise<StoredEntry[]> {
  const links = await allNodes("facilityParties", "facilityId fromDate thruDate party { externalId }", `roleTypeId:${roleTypeId}`);

  return links.filter(link => isInForce(link, now)).map(link => ({ key: link.facilityId, value: link.party?.externalId ?? "" }));
}

async function facilityPlaceEntries(roleTypeId: string, identificationTypeId: string, now: number): Promise<StoredEntry[]> {
  const [links, identifications] = await Promise.all([
    allNodes("facilityParties", "facilityId fromDate thruDate party { externalId }", `roleTypeId:${roleTypeId}`),
    allNodes("facilityIdentifications", "facilityId idValue fromDate thruDate", `facilityIdenTypeId:${identificationTypeId}`)
  ]);
  const liveLinks = links.filter(link => isInForce(link, now));
  const liveReturnRows = identifications.filter(row => isInForce(row, now));
  const facilityIds = new Set([...liveLinks.map(link => link.facilityId), ...liveReturnRows.map(row => row.facilityId)]);

  return [...facilityIds].flatMap(facilityId => {
    const orderValues = liveLinks.filter(link => link.facilityId === facilityId).map(link => link.party?.externalId ?? "");
    const returnValues = liveReturnRows.filter(row => row.facilityId === facilityId).map(row => row.idValue ?? "");
    return (orderValues.length ? orderValues : [""]).flatMap(value =>
      (returnValues.length ? returnValues : [""]).map(returnValue => ({ key: facilityId, value, returnValue })));
  });
}

async function storedEntriesOf(column: MappingColumn, kind: MappingKind | undefined, now: number, rowIds: string[]): Promise<StoredEntry[]> {
  if(column.storedAs === "promotionItem") {
    return (await allNodes("productPromos", "productPromoId externalId")).map(row => ({ key: row.productPromoId, value: row.externalId ?? "" }));
  }
  if(column.storedAs === "taxRateCode") {
    return (await allNodes("taxAuthorityRateProducts", "taxAuthorityRateSeqId externalId")).map(row => ({ key: row.taxAuthorityRateSeqId, value: row.externalId ?? "" }));
  }
  if(column.storedAs === "taxAuthorityNexus") {
    return (await allNodes("taxAuthorities", "taxAuthGeoId taxAuthPartyId externalId")).map(row => ({ key: `${row.taxAuthGeoId}::${row.taxAuthPartyId}`, value: row.externalId ?? "" }));
  }
  if(column.storedAs === "companyPaymentMethod") {
    const rows = await allNodes("companyPaymentMethods", "paymentMethodTypeId externalId");
    return rows
      .sort((a, b) => Number(!a.externalId) - Number(!b.externalId))
      .map(row => ({ key: row.paymentMethodTypeId, value: row.externalId ?? "" }));
  }
  if(column.storedAs === "facilityLocation") {
    const rows = await allNodes("facilities", "facilityId externalId");
    return rows.filter(row => row.externalId).map(row => ({ key: row.facilityId, value: row.externalId }));
  }
  if(typeof column.storedAs === "object" && "facilityPartyLink" in column.storedAs) {
    return facilityPartyLinkEntries(column.storedAs.facilityPartyLink, now);
  }
  if(typeof column.storedAs === "object" && "facilityPlaces" in column.storedAs) {
    return facilityPlaceEntries(column.storedAs.facilityPlaces.roleTypeId, column.storedAs.facilityPlaces.identificationTypeId, now);
  }
  if(column.storedAs === "productItem") {
    const identifications = (await Promise.all(chunksOf(rowIds, PRODUCT_CHUNK).map(chunk =>
      allNodes("goodIdentifications", "productId idValue fromDate thruDate", `goodIdentificationTypeId:${ITEM_IDENTIFICATION_TYPE_ID} productId:${chunk.join(",")}`)))).flat();
    return identifications.filter(row => isInForce(row, now)).map(row => ({ key: row.productId, value: row.idValue ?? "" }));
  }
  if(column.storedAs === "mappingRows") {
    if(!kind?.integrationTypeId) {throw new Error(`Kind ${column.kindId} has no integration type`);}
    const rows = await allNodes("integrationTypeMappings", "mappingKey mappingValue", `integrationTypeId:${kind.integrationTypeId}`);
    return rows.map(row => ({ key: row.mappingKey, value: row.mappingValue ?? "" }));
  }
  if(column.storedAs === "shopSetting") {
    const rows = await allNodes("shopifyShopSettings", "shopId settingValue", `settingTypeEnumId:${TAX_INCLUSIVE_SETTING_ID}`);
    return rows.map(row => ({ key: row.shopId, value: row.settingValue ?? "" }));
  }
  if(column.storedAs === "warehouseGroup") {
    const rows = await allNodes("facilityGroupMembers", "facilityId fromDate thruDate", `facilityGroupId:${NETSUITE_FULFILLMENT_GROUP_ID}`);
    return rows.filter(row => isInForce(row, now)).map(row => ({ key: row.facilityId, value: "Y" }));
  }
  const rows = await allNodes("facilityIdentifications", "facilityId idValue fromDate thruDate", `facilityIdenTypeId:${column.storedAs.facilityIdentification}`);

  return rows.filter(row => isInForce(row, now)).map(row => ({ key: row.facilityId, value: row.idValue ?? "" }));
}

const savedMappingRows = (rowSet: MappingRowSet, stored: Record<string, StoredEntry[]>): OmsRow[] =>
  [...new Set((stored[rowSet.kindIds[0]] ?? []).map(entry => entry.key))]
    .sort((a, b) => a.localeCompare(b))
    .map(key => ({ id: key, name: key, subtitle: rowSet.nameList ? key : "" }));

export function useNetSuiteMappings() {
  async function fetchKinds(): Promise<MappingKind[]> {
    return allNodes("netSuiteMappingKinds", "kindId description sequenceNum integrationTypeId");
  }

  async function fetchGroupData(group: MappingGroup, kinds: MappingKind[]): Promise<GroupData> {
    const now = Date.now();
    const kindById = new Map(kinds.map(kind => [kind.kindId, kind]));
    const rowSets: LoadedRowSet[] = await Promise.all(group.rowSets.map(async rowSet => ({
      kindIds: rowSet.kindIds,
      nameList: rowSet.nameList,
      rows: rowSet.source === "savedMappings" ? [] : await omsRowsOf(rowSet)
    })));
    const rowIdsOf = (kindId: string) => rowSets.filter(rowSet => rowSet.kindIds.includes(kindId)).flatMap(rowSet => rowSet.rows.map(row => row.id));
    const storedEntries = await Promise.all(group.columns.map(column => storedEntriesOf(column, kindById.get(column.kindId), now, rowIdsOf(column.kindId))));
    const stored: Record<string, StoredEntry[]> = {};
    group.columns.forEach((column, index) => {stored[column.kindId] = storedEntries[index];});
    group.rowSets.forEach((rowSet, index) => {
      if(rowSet.source === "savedMappings") {rowSets[index].rows = savedMappingRows(rowSet, stored);}
    });

    return { rowSets, stored };
  }

  async function fetchNetSuiteList(name: NetSuiteListName): Promise<NetSuiteRecord[]> {
    const spec = NETSUITE_LISTS[name];
    const resp: any = await api({ url: spec.url, method: "get" });
    if(commonUtil.hasError(resp)) {throw resp;}

    return resp.data[spec.listKey].map((row: any) => ({ id: String(row[spec.idKey]), name: row.name, isInactive: !!row.isInactive }));
  }

  async function fetchCarriers(): Promise<NetSuiteRecord[]> {
    const parties = await allNodes("parties", "partyId groupName", `roleTypeId:${CARRIER_ROLE_TYPE_ID}`);

    return parties.map(party => ({ id: party.partyId, name: party.groupName || party.partyId, isInactive: false }));
  }

  async function askReason(): Promise<string | undefined> {
    const alert = await alertController.create({
      header: translate("Reason for this change"),
      inputs: [{ name: "changeReason", type: "text", placeholder: translate("Enter the reason"), attributes: { maxlength: 255 } }],
      buttons: [
        { text: translate("Cancel"), role: "cancel" },
        { text: translate("Save"), role: "confirm", handler: (data: any) => !!data.changeReason?.trim() }
      ]
    });
    await alert.present();
    const { role, data } = await alert.onDidDismiss();

    return role === "confirm" ? data.values.changeReason.trim() : undefined;
  }

  async function askValueAndReason(header: string, valueLabel: string, currentValue: string): Promise<MappingChange | undefined> {
    const alert = await alertController.create({
      header,
      inputs: [
        { name: "mappingValue", type: "text", label: valueLabel, placeholder: valueLabel, value: currentValue },
        { name: "changeReason", type: "text", placeholder: translate("Reason for this change"), attributes: { maxlength: 255 } }
      ],
      buttons: [
        { text: translate("Cancel"), role: "cancel" },
        { text: translate("Save"), role: "confirm", handler: (data: any) => !!data.mappingValue?.trim() && !!data.changeReason?.trim() }
      ]
    });
    await alert.present();
    const { role, data } = await alert.onDidDismiss();
    if(role !== "confirm") {return undefined;}
    const mappingValue = data.values.mappingValue.trim();

    return mappingValue === currentValue ? undefined : { mappingValue, changeReason: data.values.changeReason.trim() };
  }

  async function saveMapping(save: MappingSave): Promise<boolean> {
    const removing = !save.mappingValue;
    emitter.emit("presentLoader");
    try {
      const resp: any = await api({
        url: "netsuite/mappings",
        method: "put",
        data: { kindId: save.kindId, omsValueId: save.omsValueId, mappingValue: save.mappingValue || undefined, changeReason: save.changeReason }
      });
      if(commonUtil.hasError(resp)) {throw resp;}
      commonUtil.showToast(translate(removing ? "NetSuite ID removed successfully" : "NetSuite ID updated successfully"));
      return true;
    } catch(error) {
      logger.error(error);
      commonUtil.showToast(`${translate(removing ? "Failed to remove NetSuite ID" : "Failed to update NetSuite ID")}. ${commonUtil.getErrorMessage(error)}`);
      return false;
    } finally {
      emitter.emit("dismissLoader");
    }
  }

  return { fetchKinds, fetchGroupData, fetchNetSuiteList, fetchCarriers, askReason, askValueAndReason, saveMapping };
}
