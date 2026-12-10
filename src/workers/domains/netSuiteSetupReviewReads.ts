import type { SyncContext } from "@common/db/types";
import { workerGet, workerPost } from "@common/core/workerRemoteApi";
import { searchValue } from "./netSuiteSyncRows";
import { isInForce } from "@/utils/netSuiteMappings";

const PAGE_SIZE = 100;
const MAX_PAGES = 50;
const KEY_CHUNK_SIZE = 50;

const AUDIT_ENTITY_NAMES = {
  facility: "org.apache.ofbiz.product.facility.Facility",
  facilityParty: "org.apache.ofbiz.product.facility.FacilityParty",
  facilityIdentification: "co.hotwax.facility.FacilityIdentification",
  partyRole: "org.apache.ofbiz.party.party.PartyRole",
  partyGroup: "org.apache.ofbiz.party.party.PartyGroup",
  partyRelationship: "org.apache.ofbiz.party.party.PartyRelationship",
};

export interface LastChange {
  changedByUserId?: string;
  changedDate: number;
  changeReason?: string;
}

interface AuditSource {
  entityName: string;
  keyField: "pkPrimaryValue" | "pkSecondaryValue";
}

export const FACILITY_AUDIT_SOURCES: AuditSource[] = [{ entityName: AUDIT_ENTITY_NAMES.facility, keyField: "pkPrimaryValue" }];
export const FACILITY_MAPPING_AUDIT_SOURCES: AuditSource[] = [
  { entityName: AUDIT_ENTITY_NAMES.facilityIdentification, keyField: "pkPrimaryValue" },
  { entityName: AUDIT_ENTITY_NAMES.facilityParty, keyField: "pkPrimaryValue" },
];
export const ORGANIZATION_AUDIT_SOURCES: AuditSource[] = [
  { entityName: AUDIT_ENTITY_NAMES.partyRole, keyField: "pkPrimaryValue" },
  { entityName: AUDIT_ENTITY_NAMES.partyGroup, keyField: "pkPrimaryValue" },
  { entityName: AUDIT_ENTITY_NAMES.partyRelationship, keyField: "pkSecondaryValue" },
];

export const yesNo = (value: unknown) => (value ? "Y" : "N");

export const unique = <T>(values: T[]) => [...new Set(values)];

const inList = (values: string[]) => values.map(searchValue).join(",");

function inChunks<T>(values: T[]): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < values.length; start += KEY_CHUNK_SIZE) chunks.push(values.slice(start, start + KEY_CHUNK_SIZE));
  return chunks;
}

export async function readNetSuiteList(ctx: SyncContext, url: string, listName: string): Promise<any[]> {
  const response = await workerGet(ctx, url, {});
  if (!Array.isArray(response?.[listName])) throw new Error(`${url} gave no ${listName} list`);
  return response[listName];
}

export async function readNetSuiteSharing(ctx: SyncContext) {
  const url = "netsuite/inventoryRelationships";
  const response = await workerGet(ctx, url, {});
  if (!Array.isArray(response?.relationships)) throw new Error(`${url} gave no relationships list`);
  return { sharingEnabled: Boolean(response.sharingEnabled), relationships: response.relationships as any[] };
}

export async function readOmsNodes(ctx: SyncContext, root: string, fields: string, query?: string): Promise<any[]> {
  const queryText = `query SetupReviewRows($query: String, $first: Int!, $after: String) {
    rows: ${root}(query: $query, first: $first, after: $after) {
      edges { node { ${fields} } }
      pageInfo { hasNextPage endCursor }
    }
  }`;
  const nodes: any[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const response = await workerPost(ctx, "graphql", {
      query: queryText,
      operationName: "SetupReviewRows",
      variables: { query, first: PAGE_SIZE, after },
    });
    const connection = response?.data?.rows;
    if (response?.errors?.length || !Array.isArray(connection?.edges)) {
      throw new Error(`${root} gave no rows: ${JSON.stringify(response?.errors ?? response)}`);
    }
    nodes.push(...connection.edges.map((edge: any) => edge.node));
    if (!connection.pageInfo?.hasNextPage) return nodes;
    after = connection.pageInfo.endCursor;
  }
  throw new Error(`${root} has more than ${MAX_PAGES * PAGE_SIZE} rows`);
}

export async function readOmsNodesByKeys(ctx: SyncContext, root: string, fields: string, keyField: string, keys: string[], otherTerms = ""): Promise<any[]> {
  const rowsByChunk = await Promise.all(inChunks(unique(keys)).map((keyChunk) =>
    readOmsNodes(ctx, root, fields, `${otherTerms} ${keyField}:${inList(keyChunk)}`.trim())));
  return rowsByChunk.flat();
}

export async function readPartyGroupNames(ctx: SyncContext, partyIds: string[]): Promise<Record<string, string>> {
  const parties = await readOmsNodesByKeys(ctx, "partyNames", "partyId groupName", "partyId", partyIds);
  return Object.fromEntries(parties.map((party: any) => [party.partyId, party.groupName]));
}

export async function readLastChanges(ctx: SyncContext, sources: AuditSource[], keys: string[]): Promise<Record<string, LastChange>> {
  const newest: Record<string, LastChange> = {};
  for (const source of sources) {
    const auditRows = await readOmsNodesByKeys(
      ctx,
      "entityAuditLogs",
      `${source.keyField} changedByUserId changedDate changeReason`,
      source.keyField,
      keys,
      `changedEntityName:${searchValue(source.entityName)}`,
    );
    for (const auditRow of auditRows) {
      const changedDate = Date.parse(auditRow.changedDate);
      const key = auditRow[source.keyField];
      if (!newest[key] || changedDate > newest[key].changedDate) {
        newest[key] = { changedByUserId: auditRow.changedByUserId, changedDate, changeReason: auditRow.changeReason };
      }
    }
  }
  return newest;
}

export function newestLastChange(partyIds: string[], lastChanges: Record<string, LastChange>): LastChange | undefined {
  return partyIds
    .map((partyId) => lastChanges[partyId])
    .filter(Boolean)
    .sort((first, second) => second.changedDate - first.changedDate)[0];
}

export const liveRows = <Row extends { fromDate?: string | null; thruDate?: string | null }>(rows: Row[]) => {
  const now = Date.now();
  return rows.filter((row) => isInForce(row, now));
};

export const newestFirst = <Row extends { fromDate?: string | null }>(rows: Row[]) =>
  [...rows].sort((first, second) => Date.parse(second.fromDate ?? "") - Date.parse(first.fromDate ?? ""));
