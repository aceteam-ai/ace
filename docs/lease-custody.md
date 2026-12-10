# Lease custody for `ace hooks`

`ace hooks install` keeps a lease proof in a local file after the server issues a
single-use claim. The client does not create a proof on its own. Against a server
that has not added claim codes, the new hooks have no claim to redeem and the
proof header is ignored.

The launcher sets `ACETEAM_SESSION_NAME` to the registered name. A Claude Code
HTTP MCP entry also needs `headersHelper`, which the installer adds to an
existing user or project entry. The helper reads
`~/.local/state/aceteam/lease-proof/<sha256(name)>.json`, checks its owner and
mode, and emits the proof header only when the file is valid. The directory is
mode 0700 and the file is mode 0600. An absent name or invalid file produces
`{}`. The helper does not make a network call.

After `session_register` returns `renewal_claim`, a PostToolUse command hook
redeems it using `ACETEAM_API_KEY` and the configured MCP URL. The hook writes
the returned proof through an exclusive temporary file and rename. It does not
print the proof. A failed redemption leaves the prior file in place and asks
for `session_register(reissue_proof=true)` on the owning connection. An
OAuth-only hook with no API key cannot redeem. The URL can be supplied through
`ACETEAM_MCP_URL` or the installed MCP entry.

Claude Code's `headersHelper` presents the file proof on the lane's own MCP
connection after a restart, resume, or reconnect. Its Stop hook drains the
inbox through that connection. Codex keeps the thread-id binding and uses a
SessionStart command hook to rebind a new thread when custody already exists.
For a prior thread-keyed Codex file, that hook reads the old private file once.
After a successful rebind, it writes the name-keyed file and removes the old
file. A failed rebind keeps the old file.
Each lane still needs one explicit `session_register` on its own connection to
receive its first claim. The launcher and server changes are separate rollout
prerequisites.

## Manual dev-server check

1. Install hooks for each harness against an HTTP MCP entry on a dev server
   with lease claims enabled. Confirm install is idempotent and uninstall
   removes only the added helper and hooks.
2. Register explicitly on the harness MCP connection with a presence interval.
   Check that the tool result contains a claim code and no raw proof. Check that
   the custody directory and file have modes 0700 and 0600.
3. Queue two test messages, then restart and resume the harness. Repeat after a
   forced MCP reconnect. Confirm the same lease ID and both queued messages
   drain without waiting for staleness.
4. Inspect sanitized hook output, transcripts and server logs. The raw proof
   must appear only in the local custody file and the private helper header
   output. The claim code should be single use and expire on the server.

Do not print the custody file or the helper's successful output into a
transcript while performing this check.
