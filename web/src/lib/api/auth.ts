import { tellOtherTabs } from "../session";
import { answer } from "./answer";

/** Better Auth's own routes are not in the API's description, so these four are written out. */
function post(path: string, body: object): Promise<unknown> {
  return answer((async () => {
    const response = await fetch(`/api/auth/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const said: unknown = await response.json().catch(() => null);
    return { data: said, error: said, response };
  })());
}

export async function signIn(email: string, password: string): Promise<void> {
  await post("sign-in/email", { email, password });
  tellOtherTabs();
}

export async function signOut(): Promise<void> {
  await post("sign-out", {});
  tellOtherTabs();
}

export const askForReset = (email: string) => post("request-password-reset", { email });
export const resetPassword = (token: string, newPassword: string) => post("reset-password", { token, newPassword });

/** The API's own limits (src/lib/auth.ts). */
export const PASSWORD = { min: 10, max: 128 };
