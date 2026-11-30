import { appendAlertInboxPage, fetchAlertInbox } from "@/lib/api/alertsFeed";

export const ALERT_INBOX_PAGE_SIZE = 50;

export async function fetchAlertWindow(userId: string, pageCount: number) {
  let data = await fetchAlertInbox(userId, ALERT_INBOX_PAGE_SIZE);
  let pages = 1;
  while (pages < pageCount && data.next_offset != null) {
    data = appendAlertInboxPage(data, await fetchAlertInbox(userId, ALERT_INBOX_PAGE_SIZE, data.next_offset));
    pages++;
  }
  return { data, pages };
}
