import type { SyncContext } from "@common/db/types";
import { workerPost } from "@common/core/workerRemoteApi";
import { NETSUITE_STEP_LIST_PAGE } from "@/config/appSyncConfig";
import type { NetSuiteSyncGraphql } from "@/config/netSuiteOrderSteps";

export const searchValue = (value: string) => {
  if (value.includes("\"")) throw new Error(`A GraphQL search value cannot hold a double quote: ${value}`);
  return `"${value}"`;
};

const scopeSearch = (sync: NetSuiteSyncGraphql, productStoreId: string, serviceAnswer: Record<string, any>) => {
  const serviceValue = sync.serviceSearchField ? serviceAnswer?.[sync.serviceSearchField] : undefined;
  if (sync.serviceSearchField && !serviceValue) return undefined;
  return [
    sync.stepSearch,
    serviceValue ? `${sync.serviceSearchField}:${searchValue(serviceValue)}` : "",
    `productStoreId:${searchValue(productStoreId)}`,
  ].filter(Boolean).join(" ");
};

export const failedSyncSearch = (sync: NetSuiteSyncGraphql, productStoreId: string, errorMessage: string, serviceAnswer: Record<string, any>) => {
  const scope = scopeSearch(sync, productStoreId, serviceAnswer);
  return scope && `-${sync.doneField}:* errorMessage:${errorMessage ? searchValue(errorMessage) : "*"} ${scope}`;
};

export const stuckSyncSearch = (sync: NetSuiteSyncGraphql, productStoreId: string, sentBefore: Date, serviceAnswer: Record<string, any>) => {
  const scope = scopeSearch(sync, productStoreId, serviceAnswer);
  return scope && `-${sync.doneField}:* -errorMessage:* batchInitDate:<${sentBefore.toISOString()} ${scope}`;
};

const toMillis = (row: Record<string, any>, dateFields: string[]) =>
  Object.fromEntries(Object.entries(row).map(([field, value]) =>
    [field, dateFields.includes(field) && typeof value === "string" ? Date.parse(value) : value]));

export async function fetchSyncRows(
  ctx: SyncContext,
  sync: NetSuiteSyncGraphql,
  search: { query: string; sortKey: string; reverse: boolean; limit: number },
): Promise<Record<string, any>[]> {
  const queryText = `query NetSuiteSyncRows($query: String!, $sortKey: ${sync.sortKeyType}, $reverse: Boolean, $first: Int!, $after: String) {
    rows: ${sync.root}(query: $query, sortKey: $sortKey, reverse: $reverse, first: $first, after: $after) {
      edges { node { ${sync.fields} } }
      pageInfo { hasNextPage endCursor }
    }
  }`;
  const rows: Record<string, any>[] = [];
  let after: string | undefined;
  while (rows.length < search.limit) {
    const response = await workerPost(ctx, "graphql", {
      query: queryText,
      operationName: "NetSuiteSyncRows",
      variables: { query: search.query, sortKey: search.sortKey, reverse: search.reverse, first: Math.min(NETSUITE_STEP_LIST_PAGE, search.limit - rows.length), after },
    });
    const connection = response?.data?.rows;
    if (response?.errors?.length || !Array.isArray(connection?.edges)) {
      throw new Error(`${sync.root} gave no rows: ${JSON.stringify(response?.errors ?? response)}`);
    }
    const toRow = sync.toRow ?? ((node: Record<string, any>) => node);
    rows.push(...connection.edges.map((edge: any) => toRow(toMillis(edge.node, sync.dateFields))));
    if (!connection.pageInfo?.hasNextPage) break;
    after = connection.pageInfo.endCursor;
  }
  return rows;
}
