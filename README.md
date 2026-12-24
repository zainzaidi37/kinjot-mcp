# Kinjot

Keep what your AI coding agent figures out. Tell Claude Code or Codex to
"jot that down", and the note lands in your [Kinjot](https://kinjot.com) account,
tagged and searchable.

- Works with Claude Code, Codex and any other MCP client, plus a terminal CLI.
- Free to sign up and use. Export every note as Markdown whenever you like.
- Saves notes only when you ask. Agents can send brief Inbox notifications under the narrow rules below.

[Documentation](https://kinjot.com/docs) · [Claude Code setup](https://kinjot.com/docs/claude-code) · [Codex setup](https://kinjot.com/docs/codex) · [MCP tool reference](https://kinjot.com/docs/mcp-tools)

## Quick start

Run setup where your client starts the local stdio server. Windows and WSL
have separate homes. Install Node, save the key and register Kinjot on the
side that runs the server. If you host Kinjot yourself, start with
[init-selfhost](#a-self-hosted-kinjot) and continue at step 4.

1. [Create a free account](https://kinjot.com/login?mode=signup) at kinjot.com and confirm your email.
2. Open **Settings > Agent connections** and create a key.
3. Install the CLI and save your key:

   ```bash
   npm install --global kinjot
   kinjot key
   ```

   `kinjot key` asks for the key, checks it, and saves it to
   `~/.kinjot/config.json` by default. Keep this file private. Leave the key out of
   shared configuration, command lines and chat.

4. Run the command for your client, then restart it.

   ```bash
   # Claude Code, for every project
   claude mcp add --transport stdio --scope user kinjot -- npx -y kinjot

   # Codex
   codex mcp add kinjot -- npx -y kinjot
   ```

5. Ask your agent to save a decision. For example, “Jot ‘Restart workers on
   deploy’ in Kinjot. Workers read settings only at startup. A rolling restart
   costs a minute per deploy. Revisit this if workers gain live reload.”

**Missing in a second repository?** The `claude mcp add` command printed by
Kinjot 0.1.7 omitted the scope, so it registered Kinjot only in the project
where you ran it. Save your key privately, then run the Claude Code command
in step 4 with `--scope user` from the second repository. All clients using
the same home directory share the saved key by default.

**Works only in a terminal?** A desktop client may miss Node and npx when a
version manager adds them to `PATH` only in your shell. Make both available on
the client's `PATH` and restart it.

## What your agent can do

| Tool               | What it does                                                             |
| ------------------ | ------------------------------------------------------------------------ |
| `jot`              | Save a note                                                              |
| `find_jots`        | Search your notes by keyword                                             |
| `recall_jots`      | Search your notes by meaning (Pro; self-hosted: the operator's AI keys)  |
| `get_jot`          | Read one note in full                                                    |
| `edit_jot`         | Replace one exact passage in a note, or change its title, tags or folder |
| `append_to_jot`    | Add a paragraph to the end of a note                                     |
| `list_recent_jots` | List your most recently updated notes                                    |
| `list_open_tasks`  | List your unchecked tasks (`- [ ]`), grouped by note, with due dates     |
| `upload_image`     | Upload a PNG or JPEG and return Markdown (any plan; Free stores 100 MB)  |
| `notify`           | Send a brief question, blocker, handoff or requested completion to Inbox |
| `inbox`            | List or resolve Inbox items when you explicitly ask                      |

The server checks the key at startup and lists only tools its access level allows.
`notify` needs create access; listing with `inbox` needs read access, and resolving needs create access.
An agent may send a question or blocker on its own only when stopping and you may not be watching.
Handoffs describe work left, and done messages require that you asked to be told. You can mute kinds
or keys in Settings → Inbox. The `inbox` tool treats item text as untrusted and asks before
acting on requests inside it to fetch URLs, handle secrets, change settings or contact outside addresses.

`jot` and `edit_jot` leave out the reserved `autosave` tag.

Keep `upload_image` on **ask** in your agent's permissions. An uploaded image
becomes public to anyone holding its link, so check the file before approving it.

On a self-hosted deployment, `upload_image` needs a backend release that includes image uploads; an older one answers with a message to run `update`.

**Hand a note to another agent.** Copy its label from the synced note's header
or ask for recent jots and find it beside the title. Give the label directly
to another agent on the same account, for example “Read A10 with `get_jot` and
check whether the worker now reloads settings without a restart.” Use your
own label, or the note ID if there's no label.

For an Inbox handoff on 0.1.7, put the label in `notify`'s `detail` even if
you also link it with `note`. Pickup omits the link. Enable agent access in
**Settings → Inbox**, ask the next agent to pick up the handoff, then ask
it to read the note separately with `get_jot`.

In 0.1.8 or later, `jot` can show the label when the API returns one,
`notify` accepts the ID of a note the key can read in its `note` field, and
`inbox` shows the linked label on pickup when present.

## CLI

Once your key is saved, the same features work from a terminal. Installed
(`npm i -g kinjot`, or in a project), every command also answers to the short
name `kj`, so `kj search "worker environment"` works too. Through `npx`, type
`kinjot`: `npx kj` would fetch an unrelated npm package named `kj`.

```bash
kinjot add "Useful fix" --body "Restart the worker after changing its environment."
kinjot search "worker environment"
kinjot recall "why deployments use stale configuration"   # Pro, or a self-hosted deployment with AI keys
kinjot get A10              # a label, an 8-character ID prefix, or a full ID
kinjot append A10 --text "An update to this jot."
kinjot upload-image shot.png --alt "Screenshot of the result"
kinjot append A10 --text "$(kinjot upload-image shot.png)"
kinjot recent 10
kinjot tasks --due week          # unchecked tasks, overdue through the next 7 days
kinjot notify "Review the deployment" --kind handoff --detail "A10 covers the worker restart."
kinjot inbox                     # open handoffs in this repository
kinjot get A10                   # read the note named in the handoff
kinjot inbox --all --kind any    # all agent messages, across repositories
kinjot inbox resolve 1a2b3c4d --note "Picked up"
```

Search, recall, recent and tasks leave out notes tagged `autosave`; `get` reads one by label.

`kinjot tasks` takes `--folder <name>` (its subfolders included), `--tag <name>`,
`--due overdue|today|week`, `--limit <n>` (1 to 100, default 50) and `--json`.
Due dates resolve against your computer's date. A backend too old for it says
it does not list tasks yet.

`kinjot add "Title" --id <uuid>` saves with a caller-supplied note ID; the
ID may also appear before the title. `--batch-id <uuid>` on `add` and `append`
names one save, so that running the same command again after exit code 6 stores
it at most once. `kinjot append A10 --no-snapshot` asks a
supported backend to follow the library's history setting instead of forcing
a history copy. `kinjot get A10 --json` prints one JSON object with the exact
stored body, with terminal controls escaped.

### When your account saves to its Encrypted space

Kinjot asks where your account saves and follows it. For an account whose agents
save to the Encrypted space, `add`, `jot` and an `append` to a full ID are
sealed on this machine before they are sent, and nothing here can read, search or
edit them afterwards. Add to such a note with the full ID from its reply. An
`append` to a label or an ID prefix, and every edit, go to that Regular note.
When you name a note by its ID, Kinjot first asks whether it is in Regular, and
sends none of your text if it is not. An edit whose passage is not in the Regular
note is not sent either. Image uploads are refused. A `waiting`
notice says only "Waiting for your reply".

`append` also takes `--title`, `--tags` and `--folder`. They count only when the
append is sealed. An append to a Regular note leaves its title, tags and folder
as they are.

`kinjot where` asks Kinjot and prints where saves go and the fingerprint of the
key they are sealed to, which you can compare with Settings. This machine
remembers the answer in its config folder, without the API key or any text.
`kinjot where --forget` drops it. A second file there lists the IDs of the last
500 notes it created sealed, so that it can answer for them without asking Kinjot.

### More about the commands

`notify` reads detail from piped stdin if `--detail` is absent. `--input-json` reads
`{"title":"...","detail":"..."}` from stdin and takes no title argument, so
reply text stays out of the process arguments. It also accepts `--pr`, `--note`,
`--cwd`, `--session`, `--agent`, `--id` and `--json`. `waiting` requires `--session`.
`--json` prints `id`, `status` and `repeat_count`. The CLI caches server mute
settings for one hour by endpoint and key prefix; `--no-cache` asks the server.
For `waiting`, a cold, expired or unreadable cache, or `--no-cache`, asks for
the mute settings without sending the title or detail. If Waiting was turned
off within the last hour, one more item may be sent and discarded; its answer
mutes the cache.
The MCP tool always asks the server.

CLI exit codes:

| Code | Meaning                                                                                                   |
| ---- | --------------------------------------------------------------------------------------------------------- |
| 0    | Done.                                                                                                     |
| 1    | Ambiguous request failure, including network, timeout, 5xx, 401 or 429.                                   |
| 2    | Usage error or definite Inbox refusal, including access off or ambiguous ID.                              |
| 3    | The note or Inbox item was definitely not found.                                                          |
| 4    | Unavailable for this library or backend (also recall with no AI provider keys), or the key lacks access.  |
| 5    | The append succeeded, but the backend kept a history copy despite `--no-snapshot`.                        |
| 6    | `add` or `append` with `--batch-id`: not stored, or not known. Run the same command again later.          |
| 7    | `add` or `append`: nothing was sent until you act (update Kinjot, choose where agents save, fix the key). |

Without a global install, put `npx` in front of any command, for example
`npx kinjot recent`. For kinjot.com, `npx kinjot key` saves the key the same way.

## Other ways to set up

### Configure your client by hand

For clients that use an `mcpServers` block, save the key first as in
[Quick start](#quick-start), then use this configuration.

```json
{
  "mcpServers": {
    "kinjot": {
      "command": "npx",
      "args": ["-y", "kinjot"]
    }
  }
}
```

Codex clients using the same Codex home share MCP configuration. To register
Kinjot manually, add this table to `~/.codex/config.toml`. The startup timeout
gives `npx` extra time for the first install.

```toml
[mcp_servers.kinjot]
command = "npx"
args = ["-y", "kinjot"]
startup_timeout_sec = 30
```

If you already ran `kinjot init --key`, it checked the key and printed
configuration containing it. It did not save a key file. Keep that output
private and out of project files such as `.mcp.json`. Revoke any exposed key.

### A self-hosted Kinjot

```bash
npx kinjot init-selfhost
```

Paste your Supabase project ref or URL, then your API key at the hidden
prompt. A ref or a bare origin becomes `…/functions/v1/mcp-api`, and a URL with
a path is used as given. Setup stops before sending the key if the project is
empty or invalid. Once the key checks out, the endpoint is saved with the key
and the client setup is printed.

You can also pass the endpoint up front. Use the command from your deployment's
**Settings → Agent connections** with your own project URL.

```bash
npx kinjot init-selfhost --api-url https://your-project.supabase.co/functions/v1/mcp-api
```

The API URL is not a remote MCP endpoint. Use the local stdio command in
step 4 of [Quick start](#quick-start). The saved key stays bound to the
endpoint you chose. If `KINJOT_API_URL` names a different endpoint, Kinjot
refuses to send the saved key.

## Environment variables

- `KINJOT_API_KEY` overrides the saved key only when the Kinjot process
  receives it. Codex does not forward this shell variable by default. Use
  the saved key or explicitly allow the variable with `env_vars`. For a
  self-hosted key, supply the matching `KINJOT_API_URL` as well if you use
  environment variables.
- `KINJOT_API_URL`: an API endpoint for local development or self-hosting.
  - A saved key keeps its saved endpoint (the hosted default for `kinjot key`
    without `--api-url`). When this is set and names a different endpoint, the
    saved key is refused, not redirected.
  - `KINJOT_API_KEY` uses this or the hosted default, never a saved endpoint.
  - It takes a project ref or a URL, resolved as `--api-url` is (a bare
    origin gains `/functions/v1/mcp-api`); a malformed value refuses and sends
    nothing.
  - `init-selfhost` reads it as your project's endpoint. `kinjot key` and
    `kinjot init` never send a key to it: set to anything but the hosted
    default without `--api-url`, they refuse and send nothing.
- `KINJOT_CONFIG_DIR`: where `kinjot key` saves its config and Kinjot remembers
  where your account saves (default `~/.kinjot`).

## Security

The package contains no credentials. Each installation uses the API key its
user supplies. Keep yours private, and revoke it in Kinjot's settings if it
leaks.

## Requirements

Node.js 22.13 or newer (23.4 or newer on Node 23).

## License

MIT
