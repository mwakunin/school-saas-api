import { auth } from "./auth";

/**
 * Accounts set up on the server, for someone whose address is already proven.
 *
 * Through Better Auth's own adapter and hasher, so the rows are exactly what
 * its sign-in expects, on its own connection: the only role that can write a
 * password hash.
 */

/**
 * The account for an address its owner has just proven, by following a link
 * sent to it. `null` means a password is needed and none was given.
 *
 * Anyone can sign up with an address that is not theirs, and that account
 * stays unproven. Its password and sessions belong to whoever made it, so
 * they are all removed here and the owner chooses their own. Leaving them
 * would hand a stranger the access the owner is about to be given.
 *
 * An account already proven keeps its password: someone who works at two
 * schools signs in once.
 *
 * Each step is its own write. One that stops halfway leaves an account with no
 * password, which nobody can sign in to and which running this again finishes.
 */
export async function claimAccount(input: {
  email: string;
  name: string;
  password?: string;
}): Promise<{ userId: string; passwordSet: boolean } | null> {
  const { internalAdapter, password } = await auth.$context;
  const found = await internalAdapter.findUserByEmail(input.email, { includeAccounts: true });

  if (found?.user.emailVerified && found.accounts.length > 0)
    return { userId: found.user.id, passwordSet: false };

  if (!input.password)
    return null;

  const hash = await password.hash(input.password);

  let userId: string;
  if (found) {
    userId = found.user.id;
    await internalAdapter.deleteUserSessions(userId);
    await internalAdapter.deleteAccounts(userId);
  }
  else {
    const created = await internalAdapter.createUser(
      { email: input.email, name: input.name, emailVerified: true },
      { method: "admin" },
    );
    userId = created.id;
  }

  await internalAdapter.linkAccount({
    userId,
    providerId: "credential",
    accountId: userId,
    password: hash,
  });

  if (found && !found.user.emailVerified)
    await internalAdapter.updateUser(userId, { emailVerified: true, name: input.name });

  return { userId, passwordSet: true };
}
