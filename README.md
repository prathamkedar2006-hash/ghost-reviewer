# 👻 Ghost Reviewer

**A GitHub Action that tells you *why* the code you're changing exists.**

Every codebase has lines that look useless but were added to fix a real bug. Someone deletes one, and two weeks later the bug is back. Ghost Reviewer reads the git history of every line a pull request changes or removes, and comments on the PR with:

- **Who added the line, in which commit and pull request**
- ⚠️ **A warning** when that commit, PR or a linked issue mentions a fix, bug, timeout, incident, etc.
- 📝 **What the original author said**: the first lines of the old PR description (or the commit message)
- 🔗 **Related issues** that the old PR closed or mentioned

It keeps **one comment per pull request** and updates it on every push. It skips pure cleanup commits ("Fix typo", "style: format code", "Run prettier"). It's free: no AI service, no API key, no server.

## Example comment

> ## ⚠️ Ghost Reviewer: careful!
> Some lines you changed were added to **fix a bug**. Removing them may bring the bug back.
>
> - ⚠️ `pay.py` line 4: added in `5f162b8` — "Add pay function with delay" (PR #1: Fix payment timeout bug)
>   ↳ Mentions **"Fix"**. This line may have been added to fix a problem.
>   ↳ 📝 **Original PR said:** "Added sleep(2) because payments were timing out."

## Setup

Add this file to your repository as `.github/workflows/ghost-reviewer.yml`:

```yaml
name: Ghost Reviewer

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write
  issues: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: prathamkedar2006-hash/ghost-reviewer@v1
```

That's it. Open a pull request that changes or deletes an existing line, and the comment appears within a minute.

## Options

| Input | Default | What it does |
|---|---|---|
| `extra-risk-words` | `""` | Comma-separated extra words that mark a line as risky, e.g. `payment, race condition` |
| `max-links` | `3` | Most related issues to link per line |
| `github-token` | workflow token | Token used to read history and post the comment |

```yaml
      - uses: prathamkedar2006-hash/ghost-reviewer@v1
        with:
          extra-risk-words: "payment, race condition"
```

## How it works

1. Gets the list of files the PR changes.
2. Finds the lines that were removed or changed.
3. Runs `git blame` on the PR's base commit (through GitHub's API, no checkout needed) to find the commit and pull request that last touched each line.
4. Checks commit titles, PR titles and linked issue titles for risk words.
5. Posts one comment, or edits its earlier one.

## Limitations

- `git blame` shows the **last** commit that touched a line, so a later reformat can hide the original reason.
- Risk detection is keyword-based, so it can miss risky lines or flag harmless ones.
- PRs from forks get a read-only token from GitHub, so the bot can't comment on them.

## License

MIT
