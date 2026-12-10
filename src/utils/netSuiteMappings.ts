export type NetSuiteListName = "shipMethods" | "inventoryStatuses" | "items" | "taxCodes" | "priceLevels" | "departments" | "locations" | "paymentMethods";

export interface NetSuiteRecord {
  id: string;
  name: string;
  isInactive: boolean;
}

export const NETSUITE_LISTS: Record<NetSuiteListName, { url: string; listKey: string; idKey: string }> = {
  shipMethods: { url: "netsuite/shipMethods", listKey: "netSuiteShipMethods", idKey: "netSuiteShipMethodId" },
  inventoryStatuses: { url: "netsuite/inventoryStatuses", listKey: "netSuiteInventoryStatuses", idKey: "netSuiteId" },
  items: { url: "netsuite/items", listKey: "netSuiteItems", idKey: "netSuiteId" },
  taxCodes: { url: "netsuite/taxCodes", listKey: "netSuiteTaxCodes", idKey: "netSuiteId" },
  priceLevels: { url: "netsuite/priceLevels", listKey: "netSuitePriceLevels", idKey: "netSuiteId" },
  departments: { url: "netsuite/departments", listKey: "netSuiteDepartments", idKey: "netSuiteId" },
  locations: { url: "netsuite/locations", listKey: "netSuiteLocations", idKey: "netSuiteId" },
  paymentMethods: { url: "netsuite/paymentMethods", listKey: "netSuitePaymentMethods", idKey: "netSuitePaymentMethodId" }
};

export const NETSUITE_LIST_LABELS: Record<NetSuiteListName, string> = {
  shipMethods: "NetSuite ship method",
  inventoryStatuses: "NetSuite inventory status",
  items: "NetSuite item",
  taxCodes: "NetSuite tax code",
  priceLevels: "NetSuite price level",
  departments: "NetSuite department",
  locations: "NetSuite location",
  paymentMethods: "NetSuite payment method"
};

export type ValueSetter =
  | { type: "pick"; list: NetSuiteListName }
  | { type: "type" }
  | { type: "facility" }
  | { type: "carrier" }
  | { type: "checkbox" };

export type StoredAs = "mappingRows" | "shopSetting" | "warehouseGroup" | "promotionItem" | "taxRateCode" | "taxAuthorityNexus" | "productItem" | "companyPaymentMethod" | "facilityLocation" | { facilityPlaces: { roleTypeId: string; identificationTypeId: string } } | { facilityIdentification: string };

export type RowSource =
  | "shipmentMethodTypes"
  | "returnReasons"
  | "salesChannels"
  | "returnItemStatuses"
  | "shopsByShopifyShopId"
  | "shopsByShopId"
  | "kindKeys"
  | "savedMappings"
  | "physicalFacilities"
  | "promotions"
  | "taxRates"
  | "taxAuthorities"
  | "serviceProducts"
  | "paymentMethodTypes";

export interface MappingColumn {
  kindId: string;
  field: string;
  setter: ValueSetter;
  storedAs: StoredAs;
  optional?: boolean;
  noRemove?: boolean;
  rowSetters?: Record<string, ValueSetter>;
}

export interface MappingRowSet {
  source: RowSource;
  kindIds: string[];
  nameList?: NetSuiteListName;
}

export interface MappingCreate {
  kindId: string;
  title: string;
  valueLabel: string;
}

export interface MappingGroup {
  groupId: string;
  title: string;
  intro: string;
  detail: string;
  searchPlaceholder: string;
  columns: MappingColumn[];
  rowSets: MappingRowSet[];
  create?: MappingCreate;
}

export interface MappingKind {
  kindId: string;
  description: string;
  sequenceNum: number;
  integrationTypeId: string | null;
}

export interface OmsRow {
  id: string;
  name: string;
  subtitle: string;
}

export interface StoredEntry {
  key: string;
  value: string;
  returnValue?: string;
}

export interface LoadedRowSet {
  kindIds: string[];
  nameList?: NetSuiteListName;
  rows: OmsRow[];
}

export interface GroupData {
  rowSets: LoadedRowSet[];
  stored: Record<string, StoredEntry[]>;
}

export interface MappingCell {
  value: string;
  duplicate: boolean;
  placesDiffer: boolean;
}

export interface MappingRowView extends OmsRow {
  rowKey: string;
  nameList?: NetSuiteListName;
  kindIds: string[];
  cells: Record<string, MappingCell>;
}

export type MappingWarning =
  | { type: "duplicate" }
  | { type: "placesDiffer" }
  | { type: "inactive" | "gone"; list: NetSuiteListName; id: string }
  | { type: "notChecked" };

export const EXCLUDED_KIND_IDS = ["STORE_RETURN_SETTING"];

const pick = (list: NetSuiteListName): ValueSetter => ({ type: "pick", list });
const typed: ValueSetter = { type: "type" };
const checkbox: ValueSetter = { type: "checkbox" };

export const MAPPING_GROUPS: MappingGroup[] = [
  {
    groupId: "shipping-methods",
    title: "Shipping methods",
    intro: "Map shipping methods to NetSuite",
    detail: "The ship method on each sales order.",
    searchPlaceholder: "Search shipping methods",
    columns: [{ kindId: "SHIP_METHOD", field: "NetSuite ship method", setter: pick("shipMethods"), storedAs: "mappingRows" }],
    rowSets: [{ source: "shipmentMethodTypes", kindIds: ["SHIP_METHOD"] }]
  },
  {
    groupId: "payment-methods",
    title: "Payment methods",
    intro: "Map payment methods with NetSuite",
    detail: "The payment method of each deposit and refund. It is kept on the company payment method of the type.",
    searchPlaceholder: "Search payment methods",
    columns: [{ kindId: "PAYMENT_METHOD", field: "NetSuite payment method", setter: pick("paymentMethods"), storedAs: "companyPaymentMethod" }],
    rowSets: [{ source: "paymentMethodTypes", kindIds: ["PAYMENT_METHOD"] }]
  },
  {
    groupId: "line-tags",
    title: "Line tags",
    intro: "Map line tags",
    detail: "The tag on each fulfilled sales order line: one for each shipping method, and one for lines Shopify fulfilled.",
    searchPlaceholder: "Search line tags",
    columns: [
      { kindId: "LINE_TAG_METHOD", field: "Line tag", setter: typed, storedAs: "mappingRows" },
      { kindId: "LINE_TAG_SHOPIFY", field: "Line tag", setter: typed, storedAs: "mappingRows" }
    ],
    rowSets: [
      { source: "shipmentMethodTypes", kindIds: ["LINE_TAG_METHOD"] },
      { source: "kindKeys", kindIds: ["LINE_TAG_SHOPIFY"] }
    ]
  },
  {
    groupId: "return-item-statuses",
    title: "Return item statuses",
    intro: "Map return item statuses to NetSuite",
    detail: "The inventory status on each return receipt. Map all of them or none.",
    searchPlaceholder: "Search return item statuses",
    columns: [{ kindId: "INVENTORY_STATUS", field: "NetSuite inventory status", setter: pick("inventoryStatuses"), storedAs: "mappingRows" }],
    rowSets: [{ source: "returnItemStatuses", kindIds: ["INVENTORY_STATUS"] }]
  },
  {
    groupId: "damage-locations",
    title: "Damage locations",
    intro: "Map return reasons to NetSuite locations",
    detail: "Where a damaged returned piece is booked.",
    searchPlaceholder: "Search return reasons",
    columns: [{ kindId: "DAMAGE_LOCATION", field: "NetSuite location", setter: pick("locations"), storedAs: "mappingRows" }],
    rowSets: [{ source: "returnReasons", kindIds: ["DAMAGE_LOCATION"] }]
  },
  {
    groupId: "shop-selling-facility",
    title: "Shop selling facility",
    intro: "Choose the selling facility of each Shopify shop",
    detail: "The facility, and so the location and customer, of each web order.",
    searchPlaceholder: "Search Shopify shops",
    columns: [{ kindId: "SHOP_FACILITY", field: "Selling facility", setter: { type: "facility" }, storedAs: "mappingRows" }],
    rowSets: [{ source: "shopsByShopifyShopId", kindIds: ["SHOP_FACILITY"] }]
  },
  {
    groupId: "prices-include-tax",
    title: "Prices include tax",
    intro: "Say which Shopify shops have prices that include tax",
    detail: "Whether the prices of a shop already hold the tax.",
    searchPlaceholder: "Search Shopify shops",
    columns: [{ kindId: "SHOP_TAX_INCLUSIVE", field: "Prices include tax", setter: checkbox, storedAs: "shopSetting" }],
    rowSets: [{ source: "shopsByShopId", kindIds: ["SHOP_TAX_INCLUSIVE"] }]
  },
  {
    groupId: "order-sources",
    title: "Order sources",
    intro: "Map sales channels to NetSuite order sources",
    detail: "The order source on each sales order, deposit, refund and return.",
    searchPlaceholder: "Search sales channels",
    columns: [{ kindId: "ORDER_SOURCE", field: "NetSuite order source", setter: typed, storedAs: "mappingRows" }],
    rowSets: [{ source: "salesChannels", kindIds: ["ORDER_SOURCE"] }]
  },
  {
    groupId: "carriers-of-ship-methods",
    title: "Carriers of NetSuite ship methods",
    intro: "Choose the carrier of each NetSuite ship method",
    detail: "The carrier of each shipment that comes back from NetSuite.",
    searchPlaceholder: "Search NetSuite ship methods",
    columns: [{ kindId: "CARRIER_SHIP_METHOD", field: "Carrier", setter: { type: "carrier" }, storedAs: "mappingRows" }],
    rowSets: [{ source: "savedMappings", kindIds: ["CARRIER_SHIP_METHOD"], nameList: "shipMethods" }],
    create: { kindId: "CARRIER_SHIP_METHOD", title: "Add a NetSuite ship method", valueLabel: "NetSuite ship method ID" }
  },
  {
    groupId: "tracking-number-patterns",
    title: "Tracking number patterns",
    intro: "Choose the carrier of each tracking number pattern",
    detail: "The carrier, when the tracking number shows it.",
    searchPlaceholder: "Search tracking number patterns",
    columns: [{ kindId: "CARRIER_TRACKING", field: "Carrier", setter: { type: "carrier" }, storedAs: "mappingRows" }],
    rowSets: [{ source: "savedMappings", kindIds: ["CARRIER_TRACKING"] }],
    create: { kindId: "CARRIER_TRACKING", title: "Add a tracking number pattern", valueLabel: "Tracking number pattern" }
  },
  {
    groupId: "facilities",
    title: "Facilities",
    intro: "Map facilities to NetSuite",
    detail: "The tax on each order and return of a facility, whether NetSuite ships its orders, and its NetSuite location, department and customer. A location, department or customer can be changed, not removed.",
    searchPlaceholder: "Search facilities",
    columns: [
      { kindId: "FACILITY_TAX_CODE", field: "NetSuite tax code", setter: pick("taxCodes"), storedAs: { facilityIdentification: "NETSUITE_DEFAULT_TAX_CODE" }, optional: true },
      { kindId: "TAX_VARIANCE_ITEM", field: "NetSuite tax variance item", setter: pick("items"), storedAs: { facilityIdentification: "NETSUITE_TAX_VARIANCE_ITEM" }, optional: true },
      { kindId: "NETSUITE_WAREHOUSE", field: "Ships in NetSuite", setter: checkbox, storedAs: "warehouseGroup" },
      { kindId: "FACILITY_LOCATION", field: "NetSuite location", setter: pick("locations"), storedAs: "facilityLocation", noRemove: true },
      { kindId: "FACILITY_DEPARTMENT", field: "NetSuite department", setter: pick("departments"), storedAs: { facilityPlaces: { roleTypeId: "DEFAULT_DEPARTMENT", identificationTypeId: "ORDR_ORGN_DPT" } }, optional: true, noRemove: true },
      { kindId: "FACILITY_CUSTOMER", field: "NetSuite customer", setter: typed, storedAs: { facilityPlaces: { roleTypeId: "DEFAULT_B2C_CUSTOMER", identificationTypeId: "FAC_BLKT_CUST" } }, optional: true, noRemove: true }
    ],
    rowSets: [{ source: "physicalFacilities", kindIds: ["FACILITY_TAX_CODE", "TAX_VARIANCE_ITEM", "NETSUITE_WAREHOUSE", "FACILITY_LOCATION", "FACILITY_DEPARTMENT", "FACILITY_CUSTOMER"] }]
  },
  {
    groupId: "promotions",
    title: "Promotions",
    intro: "Map promotions to NetSuite discount items",
    detail: "The discount line of each promotion on a sales order.",
    searchPlaceholder: "Search promotions",
    columns: [{ kindId: "PROMOTION", field: "NetSuite discount item", setter: pick("items"), storedAs: "promotionItem" }],
    rowSets: [{ source: "promotions", kindIds: ["PROMOTION"] }]
  },
  {
    groupId: "tax-rates",
    title: "Tax rates",
    intro: "Map tax rates to NetSuite tax codes",
    detail: "The tax code of each tax rate, shown with its tax area, tax authority and percentage.",
    searchPlaceholder: "Search tax rates",
    columns: [{ kindId: "TAX_RATE", field: "NetSuite tax code", setter: pick("taxCodes"), storedAs: "taxRateCode" }],
    rowSets: [{ source: "taxRates", kindIds: ["TAX_RATE"] }]
  },
  {
    groupId: "tax-authorities",
    title: "Tax authorities",
    intro: "Map tax authorities to NetSuite nexuses",
    detail: "The NetSuite nexus of each tax authority, by its tax area and party.",
    searchPlaceholder: "Search tax authorities",
    columns: [{ kindId: "TAX_AUTHORITY", field: "NetSuite nexus", setter: typed, storedAs: "taxAuthorityNexus" }],
    rowSets: [{ source: "taxAuthorities", kindIds: ["TAX_AUTHORITY"] }]
  },
  {
    groupId: "service-product-items",
    title: "Service product items",
    intro: "Map service products to NetSuite items",
    detail: "The item on each line that is a charge or a credit, not a piece. A mapping can be changed, not removed.",
    searchPlaceholder: "Search service products",
    columns: [{ kindId: "SERVICE_PRODUCT_ITEM", field: "NetSuite item", setter: pick("items"), storedAs: "productItem", noRemove: true }],
    rowSets: [{ source: "serviceProducts", kindIds: ["SERVICE_PRODUCT_ITEM"] }]
  },
  {
    groupId: "gift-card-items",
    title: "Gift card items",
    intro: "Map gift cards to NetSuite items",
    detail: "The line for a gift card used on a return.",
    searchPlaceholder: "Search gift cards",
    columns: [{ kindId: "GIFT_CARD_ITEM", field: "NetSuite item", setter: pick("items"), storedAs: "mappingRows" }],
    rowSets: [{ source: "kindKeys", kindIds: ["GIFT_CARD_ITEM"] }]
  },
  {
    groupId: "tax-codes",
    title: "Tax codes",
    intro: "Map tax to NetSuite tax codes",
    detail: "The tax code on lines that carry tax, and on lines that do not.",
    searchPlaceholder: "Search tax codes",
    columns: [{ kindId: "TAX_CODE", field: "NetSuite tax code", setter: pick("taxCodes"), storedAs: "mappingRows" }],
    rowSets: [{ source: "kindKeys", kindIds: ["TAX_CODE"] }]
  },
  {
    groupId: "default-damage-location",
    title: "Default damage location",
    intro: "Choose the default damage location",
    detail: "Where a damaged return goes when its reason has no location of its own.",
    searchPlaceholder: "Search default damage location",
    columns: [{ kindId: "DEFAULT_DAMAGE_LOC", field: "NetSuite location", setter: pick("locations"), storedAs: "mappingRows" }],
    rowSets: [{ source: "kindKeys", kindIds: ["DEFAULT_DAMAGE_LOC"] }]
  },
  {
    groupId: "price-level",
    title: "Price level",
    intro: "Choose the price level of sales order lines",
    detail: "The price level on each sales order line.",
    searchPlaceholder: "Search price level",
    columns: [{ kindId: "PRICE_LEVEL", field: "NetSuite price level", setter: pick("priceLevels"), storedAs: "mappingRows" }],
    rowSets: [{ source: "kindKeys", kindIds: ["PRICE_LEVEL"] }]
  },
  {
    groupId: "sales-order-form",
    title: "Sales order form",
    intro: "Set the form of sales orders",
    detail: "The NetSuite form each sales order is made with.",
    searchPlaceholder: "Search sales order form",
    columns: [{ kindId: "SALES_ORDER_FORM", field: "NetSuite form ID", setter: typed, storedAs: "mappingRows" }],
    rowSets: [{ source: "kindKeys", kindIds: ["SALES_ORDER_FORM"] }]
  },
  {
    groupId: "return-settings",
    title: "Return settings",
    intro: "Set the items and places the return sync uses",
    detail: "Items and places such as the discount item and the location of a return with no order, and the mapping tree of each return record.",
    searchPlaceholder: "Search return settings",
    columns: [{
      kindId: "RETURN_SETTINGS",
      field: "Setting value",
      setter: typed,
      storedAs: "mappingRows",
      optional: true,
      rowSetters: {
        NoOrderLocationId: pick("locations"),
        NoOrderDepartmentId: pick("departments"),
        DiscountItemId: pick("items"),
        TaxVarianceItemId: pick("items"),
        DefaultReturnFacilityId: { type: "facility" },
        StoreCreditOnMemo: checkbox,
        BookAtReturnFacility: checkbox
      }
    }],
    rowSets: [{ source: "kindKeys", kindIds: ["RETURN_SETTINGS"] }]
  }
];

export const setterOf = (column: MappingColumn, rowId: string): ValueSetter => column.rowSetters?.[rowId] ?? column.setter;

export const listsOfGroup = (group: MappingGroup): NetSuiteListName[] => {
  const names = new Set<NetSuiteListName>();
  for(const column of group.columns) {
    for(const setter of [column.setter, ...Object.values(column.rowSetters ?? {})]) {
      if(setter.type === "pick") {names.add(setter.list);}
    }
  }
  for(const rowSet of group.rowSets) {
    if(rowSet.nameList) {names.add(rowSet.nameList);}
  }

  return [...names];
};

export const groupsOfKinds = (kinds: MappingKind[]): MappingGroup[] => {
  const kindById = new Map(kinds.filter(kind => !EXCLUDED_KIND_IDS.includes(kind.kindId)).map(kind => [kind.kindId, kind]));
  const present = MAPPING_GROUPS
    .map(group => {
      const columns = group.columns.filter(column => kindById.has(column.kindId));
      const rowSets = group.rowSets
        .map(rowSet => ({ ...rowSet, kindIds: rowSet.kindIds.filter(kindId => kindById.has(kindId)) }))
        .filter(rowSet => rowSet.kindIds.length);
      const create = group.create && kindById.has(group.create.kindId) ? group.create : undefined;
      return { ...group, columns, rowSets, create };
    })
    .filter(group => group.columns.length);
  const sequenceOf = (group: MappingGroup) => Math.min(...group.columns.map(column => kindById.get(column.kindId)?.sequenceNum ?? Number.MAX_SAFE_INTEGER));

  return present
    .map((group, index) => ({ group, index }))
    .sort((a, b) => sequenceOf(a.group) - sequenceOf(b.group) || a.index - b.index)
    .map(entry => entry.group);
};

export const isLive = (row: { thruDate?: string | null }, now: number): boolean => !row.thruDate || Date.parse(row.thruDate) > now;

export const isInForce = (row: { fromDate?: string | null; thruDate?: string | null }, now: number): boolean =>
  (!row.fromDate || Date.parse(row.fromDate) <= now) && isLive(row, now);

export const isPhysicalFacility = (facility: { facilityTypeId: string; facilityType?: { parentTypeId?: string | null } | null }): boolean =>
  facility.facilityTypeId !== "VIRTUAL_FACILITY" && facility.facilityType?.parentTypeId !== "VIRTUAL_FACILITY";

export const buildRowViews = (group: MappingGroup, data: GroupData): MappingRowView[] =>
  data.rowSets.flatMap(rowSet => rowSet.rows.map(row => {
    const cells: Record<string, MappingCell> = {};
    for(const kindId of rowSet.kindIds) {
      const entries = (data.stored[kindId] ?? []).filter(entry => entry.key === row.id);
      const placesDiffer = entries.some(entry => !!entry.value && !!entry.returnValue && entry.value !== entry.returnValue);
      cells[kindId] = { value: entries[0]?.value ?? "", duplicate: entries.length > 1, placesDiffer };
    }

    return { ...row, rowKey: `${rowSet.kindIds[0]}:${row.id}`, nameList: rowSet.nameList, kindIds: rowSet.kindIds, cells };
  }));

export const columnsOfRow = (group: MappingGroup, row: MappingRowView): MappingColumn[] =>
  group.columns.filter(column => row.kindIds.includes(column.kindId));

export const isUnmapped = (group: MappingGroup, row: MappingRowView): boolean =>
  columnsOfRow(group, row).some(column => !column.optional && setterOf(column, row.id).type !== "checkbox" && !row.cells[column.kindId].value);

export const sortUnmappedFirst = (group: MappingGroup, rows: MappingRowView[]): MappingRowView[] =>
  [...rows].sort((a, b) =>
    Number(isUnmapped(group, b)) - Number(isUnmapped(group, a)) || a.name.localeCompare(b.name));

export const mappedCount = (group: MappingGroup, rows: MappingRowView[]): number =>
  rows.filter(row => !isUnmapped(group, row)).length;

export const indexNetSuiteList = (records: NetSuiteRecord[]): Map<string, NetSuiteRecord> =>
  new Map(records.map(record => [record.id, record]));

export const warningsOf = (group: MappingGroup, row: MappingRowView, lists: Partial<Record<NetSuiteListName, Map<string, NetSuiteRecord>>>): MappingWarning[] => {
  const warnings: MappingWarning[] = [];
  for(const column of columnsOfRow(group, row)) {
    const cell = row.cells[column.kindId];
    if(cell.duplicate) {warnings.push({ type: "duplicate" });}
    if(cell.placesDiffer) {warnings.push({ type: "placesDiffer" });}
    const setter = setterOf(column, row.id);
    if(setter.type !== "pick" || !cell.value) {continue;}
    const list = lists[setter.list];
    if(!list) {continue;}
    const record = list.get(cell.value);
    if(!record && setter.list === "items") {warnings.push({ type: "notChecked" });}
    else if(!record) {warnings.push({ type: "gone", list: setter.list, id: cell.value });}
    else if(record.isInactive) {warnings.push({ type: "inactive", list: setter.list, id: cell.value });}
  }

  return warnings;
};
