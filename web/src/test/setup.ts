import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

afterEach(cleanup);

/** Where the app was sent, for a test to look at. */
export const went = { push: vi.fn(), replace: vi.fn() };

vi.mock("next/navigation", async () => {
  const { went } = await import("./setup");
  return {
    useRouter: () => went,
    usePathname: () => window.location.pathname,
    useSearchParams: () => new URLSearchParams(window.location.search),
  };
});

afterEach(() => {
  went.push.mockReset();
  went.replace.mockReset();
  window.history.replaceState(null, "", "/");
});
