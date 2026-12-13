import { CREDENTIAL_STORAGE_ENV, credentialStorageOf } from "@wirecat/cli-base"
import { type Command, Option } from "commander"

/** Every CLI's `--credential-storage`, on the root so that any command takes it, `setup` and `session start` alike. */
export const credentialStorageOption = (): Option =>
  new Option(
    "--credential-storage <storage>",
    `where sign-ins are kept: keyring only (a locked keyring is an error) or file only; left out, the keyring with a private file behind it; ${CREDENTIAL_STORAGE_ENV} says the same for every tool`,
  ).argParser((raw: string) => credentialStorageOf(raw))

/**
 * The run's env with the option as `WIRECAT_CREDENTIAL_STORAGE`, which every `Credentials` reads, a CLI's own stores
 * included. The root's own value: a command's `--credential-storage` has a default, which must not beat the variable.
 */
export const withCredentialStorage = (program: Command, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined => {
  // Checked here so a typo fails every command the same way, not as "not signed in" where a caller catches a read.
  const chosen = env[CREDENTIAL_STORAGE_ENV]
  if (chosen?.trim()) credentialStorageOf(chosen, CREDENTIAL_STORAGE_ENV)
  const storage = program.getOptionValue("credentialStorage") as "keyring" | "file" | undefined
  return storage === undefined ? undefined : { ...env, [CREDENTIAL_STORAGE_ENV]: storage }
}
