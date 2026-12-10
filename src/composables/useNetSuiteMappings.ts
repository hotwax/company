import { alertController } from "@ionic/vue";
import { api, commonUtil, emitter, logger, translate } from "@common";
import {
  NETSUITE_LISTS,
  isLive,
  isPhysicalFacility,
  type GroupData,
  type LoadedRowSet,
  type MappingColumn,
  type MappingGroup,
  type MappingRowSet,
  type MatchedValueKind,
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
  matchedValue: string;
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
  const kinds = await allNodes("netSuiteMatchedValueKinds", "kindId keys(first: 25) { valueKey description sequenceNum }", `kindId:${kindId}`, 1);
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
    case "savedMappings":
      return [];
  }
}

async function storedEntriesOf(column: MappingColumn, kind: MatchedValueKind | undefined, now: number): Promise<StoredEntry[]> {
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
    const rows = await allNodes("facilityGroupMembers", "facilityId thruDate", `facilityGroupId:${NETSUITE_FULFILLMENT_GROUP_ID}`);
    return rows.filter(row => isLive(row, now)).map(row => ({ key: row.facilityId, value: "Y" }));
  }
  const rows = await allNodes("facilityIdentifications", "facilityId idValue thruDate", `facilityIdenTypeId:${column.storedAs.facilityIdentification}`);

  return rows.filter(row => isLive(row, now)).map(row => ({ key: row.facilityId, value: row.idValue ?? "" }));
}

const savedMappingRows = (rowSet: MappingRowSet, stored: Record<string, StoredEntry[]>): OmsRow[] =>
  [...new Set((stored[rowSet.kindIds[0]] ?? []).map(entry => entry.key))]
    .sort((a, b) => a.localeCompare(b))
    .map(key => ({ id: key, name: key, subtitle: rowSet.nameList ? key : "" }));

export function useNetSuiteMappings() {
  async function fetchKinds(): Promise<MatchedValueKind[]> {
    return allNodes("netSuiteMatchedValueKinds", "kindId description sequenceNum integrationTypeId");
  }

  async function fetchGroupData(group: MappingGroup, kinds: MatchedValueKind[]): Promise<GroupData> {
    const now = Date.now();
    const kindById = new Map(kinds.map(kind => [kind.kindId, kind]));
    const storedEntries = await Promise.all(group.columns.map(column => storedEntriesOf(column, kindById.get(column.kindId), now)));
    const stored: Record<string, StoredEntry[]> = {};
    group.columns.forEach((column, index) => {stored[column.kindId] = storedEntries[index];});
    const rowSets: LoadedRowSet[] = await Promise.all(group.rowSets.map(async rowSet => ({
      kindIds: rowSet.kindIds,
      nameList: rowSet.nameList,
      rows: rowSet.source === "savedMappings" ? savedMappingRows(rowSet, stored) : await omsRowsOf(rowSet)
    })));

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
        { name: "matchedValue", type: "text", label: valueLabel, placeholder: valueLabel, value: currentValue },
        { name: "changeReason", type: "text", placeholder: translate("Reason for this change"), attributes: { maxlength: 255 } }
      ],
      buttons: [
        { text: translate("Cancel"), role: "cancel" },
        { text: translate("Save"), role: "confirm", handler: (data: any) => !!data.matchedValue?.trim() && !!data.changeReason?.trim() }
      ]
    });
    await alert.present();
    const { role, data } = await alert.onDidDismiss();
    if(role !== "confirm") {return undefined;}
    const matchedValue = data.values.matchedValue.trim();

    return matchedValue === currentValue ? undefined : { matchedValue, changeReason: data.values.changeReason.trim() };
  }

  async function saveMatchedValue(save: MappingSave): Promise<boolean> {
    const removing = !save.matchedValue;
    emitter.emit("presentLoader");
    try {
      const resp: any = await api({
        url: "netsuite/matchedValues",
        method: "put",
        data: { kindId: save.kindId, omsValueId: save.omsValueId, matchedValue: save.matchedValue || undefined, changeReason: save.changeReason }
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

  return { fetchKinds, fetchGroupData, fetchNetSuiteList, fetchCarriers, askReason, askValueAndReason, saveMatchedValue };
}
