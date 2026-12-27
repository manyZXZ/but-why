/** A request of this page. The first one in the list is the page itself. */
export interface PageRequest { id: string | null; method: string; path: string; status: number | null; clickId: string | null; label: string | null; json: unknown }  // id null: no answer came

declare global {
  interface Window { __BUT_WHY_PAGE__: { tab: string; requests: PageRequest[] } }
}
