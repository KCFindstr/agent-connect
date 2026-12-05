import type { HistoryPage, PageRequest } from "@acr/shared-types";

/** Reads every page, newest first, up to `maxPages`. `complete` says whether that was everything. */
export async function readAllPages<T>(
  read: (page: Required<Pick<PageRequest, "limit">> & PageRequest) => Promise<HistoryPage<T>>,
  maxPages = 25,
): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await read({ limit: 200, ...(cursor === undefined ? {} : { cursor }) });
    items.push(...result.items);
    if (result.nextCursor === null || result.items.length === 0) return { items, complete: true };
    cursor = result.nextCursor;
  }
  return { items, complete: false };
}
