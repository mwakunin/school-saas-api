import { PASSWORD } from "@/lib/api/auth";

import { TextField } from "./ui";

/** What is wrong with a password somebody is choosing, or null. */
export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD.min)
    return `Use at least ${PASSWORD.min} letters, numbers or signs. A few words in a row work well.`;
  return password.length > PASSWORD.max ? `Keep it under ${PASSWORD.max} letters.` : null;
}

export function NewPassword({ value, onChange, checked }: { value: string; onChange: (value: string) => void; checked: boolean }) {
  return (
    <TextField
      label="New password"
      hint={`At least ${PASSWORD.min} letters, numbers or signs.`}
      type="password"
      autoComplete="new-password"
      value={value}
      onChange={e => onChange(e.target.value)}
      problem={checked ? passwordProblem(value) : null}
    />
  );
}
