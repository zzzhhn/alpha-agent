import { appendAlertInboxPage, fetchAlertInbox } from "@/lib/api/alertsFeed";

export const ALERT_INBOX_PAGE_SIZE = 50;

export async function fetchAlertWindow(pageCount: number) {
  let data = await fetchAlertInbox(ALERT_INBOX_PAGE_SIZE);
  let pages = 1;
  while (pages < pageCount && data.next_offset != null) {
    data = appendAlertInboxPage(data, await fetchAlertInbox(ALERT_INBOX_PAGE_SIZE, data.next_offset));
    pages++;
  }
  return { data, pages };
}
