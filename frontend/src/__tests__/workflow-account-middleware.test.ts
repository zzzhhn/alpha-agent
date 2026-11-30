import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { expectedUserHeaders } from "@/lib/api/expected-user";
import middleware from "../middleware";

// Exercise the middleware callback with the identity already verified by Auth.js.
vi.mock("next-auth", () => ({ default: () => ({ auth: (callback: unknown) => callback }) }));

async function check(path: string, method: string, displayed: string | null, signedIn: string | null) {
  const request = new NextRequest(new URL(path, "https://workstation.example.test"), {
    method, headers: displayed ? expectedUserHeaders(displayed) : {},
  });
  const session = signedIn ? { user: { id: signedIn }, expires: "2099-01-01" } : null;
  const handle = middleware as unknown as (req: NextRequest & { auth: typeof session }) => Promise<Response>;
  return handle(Object.assign(request, { auth: session }));
}

describe("account-bound workstation operations", () => {
  it.each([
    ["GET", "/api/alerts/inbox"],
    ["POST", "/api/paper/reset"],
  ])("requires the displayed account for %s %s", async (method, path) => {
    const changed = await check(path, method, "41", "42");
    expect(changed.status).toBe(409);
    expect(changed.headers.get("cache-control")).toContain("no-store");
    expect(await changed.json()).toMatchObject({ code: "session_changed" });
    expect((await check(path, method, "41", null)).status).toBe(409);
    expect((await check(path, method, "41", "41")).headers.get("x-middleware-next")).toBe("1");
  });

  it("leaves ordinary public reads on the existing path", async () => {
    expect((await check("/api/_health", "GET", null, null)).headers.get("x-middleware-next")).toBe("1");
  });
});
