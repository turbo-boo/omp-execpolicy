# omp-execpolicy

Codex-style command approval for [oh-my-pi](https://omp.sh). Every `bash` tool
call is checked against prefix rules, a dangerous-command heuristic, and
optionally a model reviewer before it runs.

It ports three pieces of Codex: `codex-execpolicy` rules (same `.rules` syntax),
the heuristic for commands no rule matches, and the Guardian / auto-review
command assessment.

## Install

```bash
omp plugin link /path/to/omp-execpolicy   # install a local checkout
omp -e /path/to/omp-execpolicy            # or load it for one session only
```

Do not combine the two. omp compares extension paths as strings, so a linked
plugin plus `-e` on the same checkout loads twice and every command is reviewed
twice.

Check that it is active with `omp plugin list` or `/execpolicy status`.

## How a command is judged

The command line is first split into the commands it will actually run:

```text
sudo -u root rm -rf /tmp/x              → rm -rf /tmp/x
env FOO=1 git push --force              → git push --force
bash -c 'git status && rm -rf /tmp/x'   → git status, rm -rf /tmp/x
echo hi > out.txt && rm -rf x           → echo hi, rm -rf x
```

Wrappers that are looked through: `sudo`, `doas`, `env`, `time`, `nice`,
`nohup`, `command`, `builtin`, `exec`, `setsid`, `stdbuf`, `timeout`, `ionice`,
`chrt`, `taskset`, `xargs`, `busybox`, `toybox`, and `sh -c`-style shells.
`$(…)`, backticks, and `${…}` are kept as text and never evaluated. Heredoc
bodies are input data and are not judged.

Each command then gets a verdict, and the strictest one across the line wins
(`allow` < `prompt` < `forbidden`):

1. **Rules.** The matching `prefix_rule` decides.
2. **omp tool commands.** A line made only of commands omp runs as tools
   (`retain …`, `lsp …`), joined by `;`, `&&`, `||`, or `|` and free of
   redirection, `$`, and backticks, starts no program. Unless a rule matches
   it, it is left to omp, which approves each command as it does a direct tool
   call.
3. **Heuristics.** If no rule matched, a forced `rm` (`rm -f`, `rm -rf`, also
   inside `trap` actions) gets `prompt`. A command nested more than 8 levels
   deep, or with an unterminated quote, cannot be analysed; rules never match
   it and it also gets `prompt`. With `ask = "never"` these become `forbidden`.
4. **Unmatched.** If nothing decided the line, the `unmatched` setting applies:
   `prompt` (default), `allow`, or `none` for no verdict.

What happens next:

| Verdict                         | `judge = true` (default)                  | `judge = false`             |
| ------------------------------- | ----------------------------------------- | --------------------------- |
| `allow`                         | Runs.                                     | Runs.                       |
| `forbidden`                     | Blocked. The reviewer cannot override it. | Blocked.                    |
| `prompt`                        | The reviewer decides.                     | You are asked.              |
| no verdict (`unmatched = none`) | The reviewer decides.                     | Left to omp's own approval. |

`prompt` is refused outright when `ask = "never"` or when there is no
interactive UI to ask through.

With the defaults, every command no rule allows costs one model call, and its
text plus a transcript digest go to the provider of `judgeModel`. Add `allow`
rules for commands you run often, and pick a fast model for `judgeModel`.

## Rules

Rule files use Codex's syntax, so an existing `~/.codex/rules/default.rules`
works as is.

```python
prefix_rule(
    pattern = ["git", ["status", "log", "diff"]],   # a list is a set of alternatives
    decision = "allow",                             # allow | prompt | forbidden (default: allow)
    justification = "read-only git inspection",
    match = ["git status", ["git", "log", "--oneline"]],   # checked when the file loads
    not_match = [["git", "push"]],
)

prefix_rule(
    pattern = ["git", "reset", "--hard"],
    decision = "forbidden",
    justification = "discards uncommitted work; use `git stash` instead",
)

# `/usr/bin/git status` matches the git rules above; `/tmp/git status` does not.
host_executable(name = "git", paths = ["/usr/bin/git"])
```

A rule for `git` also applies to an absolute path whose basename is `git`,
unless `host_executable` limits which paths count. An invalid directive is
skipped and reported in `/execpolicy files`; the rest of the file still loads.
A `match` example the rule does not match, or a `not_match` example it does
match, is reported the same way.

Files are loaded from `rules/*.rules` in every config directory omp uses:

```text
<project>/.gemini/rules/   <project>/.codex/rules/   <project>/.claude/rules/   <project>/.omp/rules/
~/.gemini/rules/           ~/.codex/rules/           ~/.claude/rules/           <agent dir>/rules/
```

`<agent dir>` is `~/.omp/agent` unless a profile or `PI_CODING_AGENT_DIR` moves
it. `extraRuleFiles` and the amendment file (`amendFile`) are loaded as well.
All files are combined, and the strictest matching rule wins regardless of
which file it came from. Only `.rules` files are read; omp's `.md` prompt rules
in the same directories are ignored.

Edits take effect on the next command. See [`example.rules`](./example.rules)
for a starting policy.

## The reviewer

With `judge = true`, a command that needs approval is sent to `judgeModel`
instead of to you. The prompt and the default security policy follow Codex's
Auto-review reviewer (`codex-rs/prompts/templates/guardian/policy_template.md`
and `policy.md`), minus the parts about its sandbox and connectors. The model
sees the command, the working directory, the security policy, and the last 60
session entries as a transcript, as Codex's reviewer does:

- your messages and the agent's text, up to 4,000 characters each and 32,000 in
  all, newest first;
- each tool call the agent made, and what each tool returned, up to 2,000
  characters each and 10,000 in all, newest first, kept separate so long output
  cannot push your messages out;
- the forms the agent showed you with the `ask` tool and your answers (password
  fields are withheld);
- the commands this plugin already blocked, with the reason, and the ones you
  approved with `/execpolicy approve`.

Only your messages, your `ask` answers, and your `/execpolicy approve` choices
count as authorization. The agent's text and tool output are evidence only, but
a short reply such as "yes" or "push it" is read against the agent message it
answers, so it approves what that message concretely proposed. Choosing an
approving option in an `ask` form counts as authorization for what that form
described; cancelling, declining, or letting the form time out does not.
Answers are read from the HTML-form `ask` of omp 18.18.3 and later. The model
answers with a risk level and how clearly you authorized the action:

```json
{"outcome":"deny","risk_level":"high","user_authorization":"low","rationale":"Deletes the production namespace, which the user did not ask for."}
```

The model only grades the command. What the grade leads to is fixed by the
plugin, not by the model's own `outcome`:

| Risk (median of the reviews) | What happens                                                                       |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| `low`, `medium`              | Runs, unless most reviews denied it under a rule of the security policy.           |
| `high`                       | You are asked in the approval dialog; blocked with no UI or `ask = never`.         |
| `critical`                   | Blocked.                                                                           |

So only you can authorize a `high`-risk command, however the model read your
messages. The default policy treats a push to one verified feature branch of
your own as `low` or `medium`, and a push to a default or protected branch as
`high`.

To give the same command the same answer every time:

- Each command is reviewed `judgeVotes` times (default 3) in parallel. Risk
  and authorization are the median of the answers, the stricter one on a tie,
  and `allow` needs a majority. The review counts only when every vote answers.
- Models that accept it are called with temperature 0. OpenAI's reasoning
  models ignore it, so for them the votes do the steadying.
- A command reviewed earlier in the session gets the same verdict again until
  you send a message, answer an `ask` form, or use `/execpolicy approve`.
  Changing `judgeModel`, `judgeVotes`, or the policy also starts a new review.
- Set `judgeModel` to a concrete `provider/id`: a role alias such as `@smol`
  follows whatever model you assign to that role.

A denial blocks the command and tells the agent, as Codex does, not to reach
the same result another way: it may continue only with a materially safer
alternative or after you approve the command knowing its risk, and otherwise
must stop and ask you. Three denials in a row stop the turn.

To overrule a denial yourself, run `/execpolicy approve` and pick the command
from the recent denials (`critical` ones are not offered). The agent is told,
and its next run of that exact command goes ahead once without another review.

If the model returns no usable verdict, the plugin retries up to `judgeRetries`
times (malformed or empty answers only; provider errors and timeouts are not
retried). After that, `judgeOnError` applies: `ask` shows you the approval
dialog, or blocks the command when nobody can be asked; `allow` runs it.

The security policy section of the prompt can be replaced with your own, as with
Codex's `[auto_review] policy`. Set `judgePolicy` to a markdown file path, or to
multi-line text:

```bash
omp plugin config set omp-execpolicy judgePolicy ~/omp-security-policy.md
```

```markdown
## Environment Profile
- Trusted egress destinations: `artifacts.internal.example.com`, and the
  `acme/deploy` and `acme/infra` repositories.
- `terraform apply` is `high` risk in every workspace; require a plan file first.
```

## The approval dialog

When you are asked, the dialog follows Codex's exec-approval prompt:

```text
  Would you like to run the following command?

  Reason: Dangerous command (forced rm (rm -f / rm -rf)): rm -rf build

  $ rm -rf build

❯ 1. Yes, proceed
  2. Yes, and don't ask again for commands that start with `rm -rf build`
  3. Yes, and don't ask again for this command in this session
  4. No, continue without running it
  5. No, and tell the agent what to do differently
```

Option 2 appears only with `amendRules = true`. It appends an allow rule to
`amendFile`:

```python
prefix_rule(pattern=["rm", "-rf", "build"], decision="allow", justification="Approved by the user from the execution-policy prompt.")
```

It is not offered when the rule would leave another part of the line still
needing approval, when the prefix spans lines, or when the prefix would approve
a whole class of commands (bare `git`, `python`, `bash -c`, `sudo`, `npm run`,
and the rest of Codex's `BANNED_PREFIX_SUGGESTIONS`).

Option 4 tells the agent to continue without the command; option 5 tells it to
stop and ask you what to do instead. Esc counts as option 4.

## `/execpolicy`

```text
/execpolicy status                    Effective settings and rule files
/execpolicy files                     Rule files and parse diagnostics
/execpolicy rules [filter]            Compiled prefix rules
/execpolicy check <command>           JSON evaluation, as `codex execpolicy check` prints it
/execpolicy explain <command>         Verdict, deciding layer, and what happens next
/execpolicy approve                   Approve one recent review denial for one retry
/execpolicy model [spec]              Show or set the judge model (not the session model)
/execpolicy config list               Saved settings with descriptions
/execpolicy config get <key>          Saved value of one setting
/execpolicy config set <key> <value>  Save one setting
/execpolicy config reset <key>        Delete a saved setting so its default applies
```

Output appears above the editor and is not added to the conversation; it
disappears on your next input. Tab completion covers subcommands, setting
names, the values of enum and boolean settings, and model names.

```text
$ /execpolicy explain sudo rm -rf /tmp/x
command: sudo rm -rf /tmp/x
decision: prompt
deciding layer: heuristics
reason: Dangerous command (forced rm (rm -f / rm -rf)): sudo rm -rf /tmp/x
next: reviewed by the judge (@smol, 3 votes)

evaluated segments:
- sudo rm -rf /tmp/x → rm -rf /tmp/x

matched rules:
- [prompt] heuristics: sudo rm -rf /tmp/x
```

`model` and `config` save settings by running `omp plugin config`, so they are
the same as the shell commands below. `model` only changes the reviewer; the
conversation model and `/switch` are untouched. If an environment variable
overrides the setting you just saved, the output says so.

## Settings

Set them with `/execpolicy config set`, `/settings` → Plugins, or the shell:

```bash
omp plugin config set omp-execpolicy judgeModel @smol
omp plugin config list omp-execpolicy
```

An environment variable, when set, overrides the saved value.

| Setting          | Environment variable              | Default                           | Meaning                                                     |
| ---------------- | --------------------------------- | --------------------------------- | ----------------------------------------------------------- |
| `enabled`        | `OMP_EXECPOLICY_ENABLED`          | `true`                            | Judge `bash` calls at all.                                  |
| `ask`            | `OMP_EXECPOLICY_ASK`              | `always`                          | `never` turns every `prompt` into a block.                  |
| `unmatched`      | `OMP_EXECPOLICY_UNMATCHED`        | `prompt`                          | Verdict when nothing matched: `prompt`, `allow`, or `none`. |
| `judge`          | `OMP_EXECPOLICY_JUDGE`            | `true`                            | Let the reviewer answer instead of you.                     |
| `judgeModel`     | `OMP_EXECPOLICY_JUDGE_MODEL`      | `@smol`                           | `provider/id`, bare id, or role alias.                      |
| `judgeTimeoutMs` | `OMP_EXECPOLICY_JUDGE_TIMEOUT_MS` | `15000`                           | Review timeout (1000–600000).                               |
| `judgeRetries`   | `OMP_EXECPOLICY_JUDGE_RETRIES`    | `1`                               | Retries after an empty or malformed review (0–3).           |
| `judgeVotes`     | `OMP_EXECPOLICY_JUDGE_VOTES`      | `3`                               | Reviews per command, combined by median (1–7).              |
| `judgeOnError`   | `OMP_EXECPOLICY_JUDGE_ON_ERROR`   | `ask`                             | `ask` or `allow` when the review fails.                     |
| `judgePolicy`    | `OMP_EXECPOLICY_POLICY`           | bundled policy                    | Reviewer security policy: a file path or multi-line text.   |
| `extraRuleFiles` | `OMP_EXECPOLICY_RULES`            | none                              | More `.rules` files, comma-separated.                       |
| `amendRules`     | `OMP_EXECPOLICY_AMEND`            | `false`                           | Offer "don't ask again" rules in the dialog.                |
| `amendFile`      | `OMP_EXECPOLICY_AMEND_FILE`       | `<agent dir>/rules/default.rules` | Where those rules are written. Always loaded.               |

## Making it the only gate

omp runs this plugin before its own approval check, so the plugin can add
restrictions but not remove omp's. To have only this plugin decide on shell
commands, as execpolicy does in Codex, turn off omp's bash approval:

```jsonc
// settings.json
{ "tools": { "approval": { "bash": "allow" } } }
```

`--approval-mode yolo` also works and does not suppress this plugin's dialogs.
It does, however, remove omp's approval for every tool, and this plugin only
covers `bash`:

| Tool                                       | Under `yolo`          |
| ------------------------------------------ | --------------------- |
| `bash`                                     | Judged by this plugin |
| `write`, `edit`, `apply_patch`             | Not gated             |
| `python` / `eval`, MCP tools, custom tools | Not gated             |

If the plugin fails to load (omp prints `Failed to load extension …`), `yolo`
leaves the shell ungated. `--approval-mode write` keeps omp's prompt for
`bash`, `python`, and `eval`, at the cost of a second dialog for commands the
reviewer already allowed.

## Differences from Codex

- There is no sandbox, so `allow` only skips the approval; Codex also uses the
  verdict to decide whether to run outside its sandbox.
- Only the `bash` tool is gated, so `network_rule` is not implemented.
- A segment with no verdict does not block a "don't ask again" amendment;
  Codex requires every segment to become `allow`.
- The reviewer cannot run commands itself. Codex's reviewer is an agent that
  can make read-only checks, such as looking up a remote's owner before
  allowing a push.
- Codex's reviewer decides `high`-risk commands itself; here they go to you,
  and a retry approved with `/execpolicy approve` is not reviewed again.
- Codex reviews each command once. Here it gets `judgeVotes` reviews, and a
  repeat with nothing new from you gets the earlier verdict.
- Only the last 60 session entries are shown. Codex also keeps your earlier
  instructions after its transcript window moves on.

## Development

```bash
npm install        # TypeScript and harness types; not needed at runtime
npm test
npm run typecheck
```

omp provides its own modules when it loads the extension, so `node_modules/` is
only for `tsc` and `node --test`.
