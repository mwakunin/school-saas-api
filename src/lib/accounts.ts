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
 * All of it happens or none does. Of two schools' links opened at once, the
 * first to prove the address holds the account until it is done; the second
 * then finds it proven, and leaves the password alone.
 */
export async function claimAccount(input: {
  email: string;
  name: string;
  password?: string;
}): Promise<{ userId: string; passwordSet: boolean } | null> {
  const { adapter, internalAdapter, password } = await auth.$context;
  const found = await internalAdapter.findUserByEmail(input.email, { includeAccounts: true });

  if (found?.user.emailVerified && found.accounts.length > 0)
    return { userId: found.user.id, passwordSet: false };

  if (!input.password)
    return null;

  const hash = await password.hash(input.password);
  const now = new Date();
  const dated = { createdAt: now, updatedAt: now };

  return adapter.transaction(async (tx) => {
    let userId: string;
    if (found) {
      userId = found.user.id;
      if (!found.user.emailVerified) {
        const proved = await tx.updateMany({
          model: "user",
          where: [{ field: "id", value: userId }, { field: "emailVerified", value: false }],
          update: { emailVerified: true, name: input.name, updatedAt: now },
        });
        if (proved === 0)
          return { userId, passwordSet: false };
      }
      await tx.deleteMany({ model: "session", where: [{ field: "userId", value: userId }] });
      await tx.deleteMany({ model: "account", where: [{ field: "userId", value: userId }] });
    }
    else {
      const created = await tx.create({
        model: "user",
        data: { email: input.email, name: input.name, emailVerified: true, ...dated },
      });
      userId = created.id;
    }

    await tx.create({
      model: "account",
      data: { userId, providerId: "credential", accountId: userId, password: hash, ...dated },
    });
    return { userId, passwordSet: true };
  });
}
