# Removing an account

`<tool> <profile> account remove --keep-data|--delete-data` signs a profile out and forgets it on this computer.
cli-core builds the command once (`src/cli/account-remove.ts`); a tool opts in by handing it hooks. This page is for a
tool's author: what the command does, and what each hook must do.

## What the command does

In this order, and stopping at the first failure:

1. **Refuses** without exactly one of `--keep-data` and `--delete-data` (`account-remove.no-choice`): the tool never
   decides for the owner what happens to the data. A profile neither this computer nor the store has is `not_found`
   (`account-remove.unknown-profile`); its message names the profiles here and, apart, those only in the store. A
   profile only the store knows (a run with moved tool folders wrote its account into the shared store) is removed
   without a sign-out and without the `account`, `secrets` and `forgetConfig` hooks: its account is the one the store
   maps it to, and keyring entries a tool names may be shared with its other profiles. With `--keep-data` it only
   forgets that mapping (`store` entry `profile <app>:<profile>`). A `serve` running for the profile (its lock in `state/serve/<profile>.lock`),
   an active serve unit, an `mcp serve --http` for the profile, or whatever the tool's `busy` hook names, is
   `conflict` (`account-remove.busy`).
2. **Plans** every keyring entry, config section, file and store account it would remove, and every one it keeps.
   A path a hook names outside the tool's own config, state or cache folder, or the folders its `ownFolders` hook
   names, stops the command before anything is removed (`account-remove.path-outside`); an `ownFolders` folder that is
   not absolute and inside the home folder stops it too (`account-remove.folder-outside`). In a run with moved
   folders (WC-SECR-24), what lies in the tool's folders as the owner's own run has them is kept, with its reason
   under `kept`: with only `<PREFIX>_CONFIG_DIR` moved, the state folder, the WireCat store and the serve unit and
   schedules are still the owner's, so none of them is touched. `--dry-run` answers the plan and changes nothing.
3. **Asks**, or takes `--yes`. Under `--json` without `--yes` it answers `confirmation_required`
   (`account-remove.unconfirmed`); nobody is signed out.
4. **Signs out** with the tool's `signOut`. If it throws, nothing is forgotten.
5. **Forgets**: the keyring entries from `secrets`, the profile's sections in the config file, the tool's
   `stateFiles`, and what cli-core itself keeps for the profile, so no tool lists it:
   - files: `accounts/`, `flood/`, `pace/`, `provider-log/`, `mcp-http/` (with its lock), `serve/<profile>.log`, a
     stale serve lock, `profiles/<profile>.recipients.json` and `.moderation.json`, `<profile>.replies-state.json`, the
     replies rules and consents in the config folder, the `--new` points (`inbox`, `review`, `mentions`, their `mcp-`
     and `schedule-<name>-` copies) and `checkpoints/<profile>/`;
   - the profile's serve unit, by its exact name, disabled and deleted as `server uninstall` does;
   - every schedule whose environment names the profile, as `schedule remove` does: its timer and its file go, its past
     output stays.

   The sends journal `sends/<profile>.jsonl` always stays, under `kept`: it is the record of what was sent. Other
   profiles are never touched.
6. **With `--delete-data`**: purges the account from the shared store (`store.accounts.purge`, which keeps people
   another account also saw) and forgets which account the profile was (`store.accounts.forgetProfile`), then deletes
   the account's rows in the tool's `sharedData`, and its `dataFiles`. **With `--keep-data`** the store is not touched: the account's messages stay, and search
   still finds them; the answer lists them under `kept`.

   People the account alone brought go with it. An identity the owner or an agent linked stays while its person
   stays. Without such a decision, an identity stays only as the owner's own, or as the one identity of a person
   something else points at. A merge by a name, an address or an account goes with the account, and a person's own
   search chunk never keeps the person. This is how a user fixes a bad import, such as an export that gave colleagues
   the owner's name:
   `<cli> <profile> account remove --delete-data --yes`, then import the corrected export again. The names are matched
   afresh. Importing a corrected export over the old one updates the names but does not undo a merge (CORE-75).

The command is a remote write that logs out (`logsInOrOut`): `<PREFIX>_READ_ONLY` refuses it, serve never relays it,
and it is not an MCP tool (`mcp: false`).

## The answer

`--json` answers the entity `account_removal`:

```json
{
  "item": {
    "profile": "personal",
    "data": "kept",
    "dry_run": false,
    "account": { "provider": "telegram", "account": "500" },
    "revoked": null,
    "config_file": "/home/owner/.config/tg-cli/config.json",
    "removed": [
      { "kind": "sign_in", "target": "the Telegram session" },
      { "kind": "keyring", "target": "app-keys:personal" },
      { "kind": "config", "target": "profiles.personal" },
      { "kind": "file", "target": "/home/owner/.local/state/tg-cli/accounts/personal.json" }
    ],
    "kept": [
      { "kind": "store", "target": "telegram:500", "reason": "--keep-data: its messages stay in the store, and search still finds them" }
    ]
  }
}
```

`kind` is one of `sign_in`, `keyring`, `config`, `file`, `store`, `unit` (a path), `schedule` (a name). Under `--dry-run`, `removed` is what would go.
With `--delete-data`, or for a profile only the store knows, `holds` counts what the store has of the account
(`chats`, `messages`, `emails`, `documents`, `meetings`). A
keyring entry a run with moved folders could not remove is under `kept` with its reason.

## Adopting it

A messenger sets `accountRemoval` on its `Messenger`; `accountCommand` then adds `account remove`. Any other CLI mounts
the command under its own `account` group, inside `run()`:

```ts
import { accountRemoveCommand, type AccountRemoval } from "@wirecat/cli-core"

const removal: AccountRemoval = {
  signOut: async (profile, { mayRevoke }) => {
    const { revoked } = await keeperFor(profile).signOut({ revoke: mayRevoke })
    return { revoked, removed: ["the Google sign-in"] }
  },
}

new Command("account").addCommand(accountRemoveCommand(app, removal, { provider: "google" }))
```

## The hooks

Every hook gets `{ env, keyring, mayRevoke }`. `keyring` is the run's (a test's `memoryKeyring()`); `mayRevoke` is
false in a run with moved folders, which shares the owner's keyring entry and must not take back the owner's sign-in
at the provider ([WC-SECR-24](https://github.com/WireCatLabs/cli-base/blob/main/docs/standards/security.md#wc-secr-24--a-run-with-moved-folders-shares-the-owners-keyring-entry-and-never-deletes-it)).

| Hook | Required | What it does |
| --- | --- | --- |
| `signOut(profile, context)` | yes | The tool's own sign-out: end the session at the provider, delete the token or device keys, revoke when `mayRevoke`. Answers `{ revoked, removed }`: `revoked` is `null` when the tool does not revoke, `removed` names what went in words the owner knows. A throw stops the removal. |
| `account(profile, context)` | no | The profile's `AccountKey` in the store. Unset: what `rememberAccount` recorded, read with the `provider` option. Without either, `--delete-data` keeps the store and says why. |
| `secrets(profile, context)` | no | Keyring entries the sign-out leaves, as `{ credentials, accounts }`: the `CredentialsOptions` the tool reads them with, and the account names. Removed through cli-base's `Credentials`, which never removes the owner's entry in a moved run. |
| `signIn(profile, context)` | no | Where the sign-in itself lives, as `{ secrets?, files? }` in the shapes of `secrets` and `stateFiles`, for `account rename` to move it. Unset: the tool has no `account rename`. A tool whose sign-in is cli-core's `token:<profile>`, or already among `secrets` or `stateFiles`, answers `{}`. |
| `stateFiles(profile, context)` | no | The tool's own per-profile files and folders that hold no messages: cursors, device ids, a recipient list. Always removed. |
| `dataFiles(profile, context)` | no | Per-profile files and folders that hold the account's data outside the store: downloads, an archive. Removed only with `--delete-data`. |
| `otherAccounts(account, context)` | no | Further accounts of the profile in the shared store, such as the Google Meet calls beside a calendar. Those the store holds are deleted with `--delete-data` and listed under `kept` with `--keep-data`. |
| `sharedData(account, context)` | no | Databases beside the store that several accounts of the tool share, as `{ path, forget }`: `forget` deletes this account's rows. `dataFiles` would delete the other accounts' too. Name only files that exist. Run only with `--delete-data`; with `--keep-data` they are listed under `kept`. |
| `forgetConfig(profile, context)` | no | For a tool that keeps its own config file: removes the profile there and answers what it removed. Unset: cli-core removes `personal.profiles.<profile>` and `profiles.<profile>` from the file `settingsFor` reads, keeping `profiles.<profile>` while a bot section uses it. |
| `busy(profile, context)` | no | What holds this profile now beyond a serve, such as a sync, in words for the refusal. |
| `ownFolders(context)` | no | Folders the tool keeps outside the ones its cli-core identity names, where its hooks' paths may also lie: zoom's `~/.config/zm` and `~/.local/share/zm`. Each must be absolute and inside the home folder. |

Every path but those of `sharedData` must lie inside the tool's config, state or cache folder (`resolvePaths`), or a folder `ownFolders` names. Media the owner moved to a folder
of their own is not the tool's to delete.

## Renaming a profile

`<tool> <profile> account rename <new> [--dry-run] [--yes]` (`src/cli/account-rename.ts`) gives a profile another name
and signs nothing out. It reuses the removal hooks: each one is asked for the old name and for the new one, and the
answers are paired in order, so a tool writes no rename code of its own. A hook that answers a different number of
paths or entries for the two names stops the command (`account-rename.unpaired`).

It moves, writing every new keyring entry before the old one goes:

- keyring entries: cli-core's `token:<profile>`, then the entries of `signIn` and `secrets`;
- config: `profiles.<profile>` and `personal.profiles.<profile>`;
- files: the ones of `signIn`, `stateFiles` and `dataFiles`, the account file, the sends journal and the files cli-core
  keeps per profile (the list in step 5 above);
- the store: which account the profile is (`store.accounts.saveProfile` / `forgetProfile`) and the profile's entry in
  every account group. The account's messages are keyed by the account, not the profile, and stay where they are.

It refuses (`conflict`) when the new name is taken, by a profile, a file or a keyring entry (`account-rename.taken`); while
a serve, an `mcp serve --http`, the profile's serve unit, a schedule naming the profile or the tool's `busy` holds it
(`account-rename.busy`); and for a profile that is also a bot (`account-rename.bot`). A run with moved folders never
renames (`account-rename.moved-run`). Without `--yes` under `--json` it answers `account-rename.unconfirmed`.

A messenger gets the command with `accountRemoval.signIn` set. Any other CLI mounts it beside `account remove`:

```ts
new Command("account")
  .addCommand(accountRemoveCommand(app, removal, { provider: "google" }))
  .addCommand(accountRenameCommand(app, removal))
```

`--json` answers the entity `account_rename`: `{ profile, renamed_to, dry_run, config_file, moved: [{ kind, from, to }] }`,
`kind` one of `keyring`, `config`, `file`, `store`.
