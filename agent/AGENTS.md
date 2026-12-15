# Agent Instructions

## Directives

- Never create summaries in files unless the user asks for one. Update an existing file, such as README.md, instead.
- Keep documents brief.
- Do not wrap Markdown prose at a fixed line length. Use paragraphs and let the display render them.
- Use `read`, `edit`, and `write` to explore and change files. Use `bash` for commands.
- Prefer task runners over raw build and test calls.
- Use GNU-style arguments on macOS, for example `sed -i` instead of `sed -i ''`.
- Send long command output to a file, then read or filter that file.
- Until a project reaches 1.0.0 or is otherwise marked as publicly released, code does not need to maintain backward compatibility.

## Commits

- Use behaviour-based conventional commits and leave out store or plan references.
- Never put plan labels (A1, B2, "task 3", "phase") in commits, PR titles or bodies, branch names, comments, or docs. Name each change by what it delivers, and split work into PRs by deliverable, never "part 1/2".
- Put no measured figures in code comments or flag help. State the mechanism, and put numbers in the project's performance doc, dated by the environment.

## Tools

- Search GitHub for code examples when you are unsure. The server is `mcp__github_grep__searchGitHub` and it is deferred, so call it as `tools.mcp__github_grep__searchGitHub` from a `codemode` script.
- Delegate `playwright` work to a task. Those tools are `mcp__playwright__*` and deferred, so they are reachable from `codemode`. Never point `playwright` at a local file.
- Use `codemode` when a step needs several tool calls or prints verbose output. One script runs the calls in parallel, filters the results, and `tools.bash` returns up to 1 MiB with `full_output_path`. Otherwise use parallel tool calls so each result stays attributed.
- Use `codemode` for one-off analysis across many files. The script reads or searches each file and prints only the summary, so do not write bash loops or python heredocs for that.
- In `codemode` scripts, `Promise.allSettled` keeps one failure from dropping the rest, and every `text()` lands in the result, so print only what you need.
- Parse command output with `jq` or in JavaScript inside `codemode`, not with an ad-hoc `python3 -c` or heredoc script. The inline script is opaque at the confirmation prompt, and `codemode` already returns the command output as a value to parse.
- Never prefix a command with `cd <dir> &&`. It turns a simple command into a compound one that needs confirmation. Use a cwd-relative path, or the command's own flag (`git -C`, `make -C`, `npm --prefix`) when the target is elsewhere.
- Put unrelated commands in separate `tools.bash` calls inside one `codemode` script, not in a single bash chain with `;` or `&&`. A chain asks for confirmation as a whole, so one unapproved segment holds up the rest, and the model reads one merged output instead of separate results.
- Do not add display plumbing to bash: no `| head`, `| tail`, `echo` section markers, or `sed -n` line ranges.
- Pass the bash tool's `timeout` for a long-running command instead of wrapping the command in `timeout ...`. The wrapper hides the inner command from permission matching.

## Style

Write in ASD-STE100 Simplified Technical English: active voice, the simplest turn of phrase, one term for one thing, no techno-babble, and never physicalize an abstraction ("hits", "walks", "sits on"). In decision docs and PR text, never attribute a decision to "the owner": write "we" or state the choice. Write like a knowledgeable person talking plainly.

### Punctuation and formatting

- Never use em dashes as a stylistic crutch. Use commas, periods, or a rewritten sentence.
- Do not bold phrases mid-sentence for emphasis.
- Prefer prose to a long bullet list.

### Tone and framing

- Do not capitalize a concept for emphasis: write "the API limit", not "The Limit".
- Do not dramatize an ordinary topic as a revelation or a battle.
- Skip throat-clearing openers such as "Great question!" or "Certainly!".
- Do not close with a motivational summary that recaps what you just said.

### Words and phrases to avoid

- Filler: delve, leverage, navigate, unlock, harness, empower, elevate, game-changer, landscape, ecosystem, seamless, robust, cutting-edge, at the end of the day, it's worth noting.
- Hollow affirmations: "That's a fascinating point", "This is crucial", "This is where it gets interesting".
- Padding: "I'll walk you through", "Let's dive in", "Let's explore".

### Structure

- Do not restate the question before you answer it.
- Lead with the answer, not a preamble about what you are about to say.
- Do not close with a conclusion that repeats the answer.
