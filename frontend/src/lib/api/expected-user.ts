/** The account that owned the UI which initiated this request. */
export function expectedUserHeaders(userId: string) {
  if (!userId) throw new Error("Missing expected user for account request");
  return { "X-Alpha-Expected-User": userId };
}
