// Ghost Reviewer: comments on a pull request with the history of the lines it changes.
// Runs inside actions/github-script, which provides `github`, `context` and `core`.
module.exports = async function ghostReviewer({ github, context, core }, options = {}) {
  const pr = context.payload.pull_request;
  if (!pr) {
    core.info("Ghost Reviewer only runs on pull_request events. Nothing to do.");
    return;
  }
  const { owner, repo } = context.repo;

  // Hidden tag so the bot can find its own comment later
  const MARKER = "<!-- ghost-reviewer -->";

  // Words that suggest a line was added to fix a problem.
  // Checked in: commit title, PR title, titles of linked issues.
  const BASE_RISK = ["fix", "fixes", "fixed", "bug", "bugs", "hotfix", "incident", "crash", "timeout",
                "outage", "security", "vulnerability", "revert", "patch", "workaround"];
  const extraRisk = (options.extraRiskWords || "")
    .split(",").map(w => w.trim()).filter(Boolean)
    .map(w => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const RISK_WORDS = new RegExp(`\\b(${[...BASE_RISK, ...extraRisk].join("|")})\\b`, "i");

  // Titles that START like a pure cleanup commit (not interesting), e.g.
  // "Fix typo in README", "style: format code", "Run prettier", "Cleanup imports"
  const NOISE_START = /^\W*(?:[\w-]+(?:\([^)]*\))?!?:\s*)?(?:(?:fix(?:es|ed)?|run|apply|ran|applied)\s+)?(?:a\s+|the\s+|some\s+|small\s+|minor\s+)?(?:typos?\b|lint(?:ing)?\b|prettier\b|whitespace\b|indent(?:ation)?\b|clean[\s-]?up\b|format(?:ting|ted)?(?=\s+(?:code|files?|with|using|issues?|errors?)\b|\s*$|\s*[(.,:;]))/i;

  const MAX_LINKS = Math.max(0, parseInt(options.maxLinks ?? "3", 10) || 0);

  const files = await github.paginate(github.rest.pulls.listFiles, {
    owner, repo, pull_number: pr.number
  });

  function getRemovedLines(patch) {
    const lines = [];
    let oldLine = 0;
    for (const row of patch.split("\n")) {
      const hunk = row.match(/^@@ -(\d+)/);
      if (hunk) { oldLine = parseInt(hunk[1]); continue; }
      if (row.startsWith("-")) { lines.push(oldLine); oldLine++; }
      else if (row.startsWith("+")) { }
      else { oldLine++; }
    }
    return lines;
  }

  // First meaningful lines of a PR description or commit body
  function excerpt(text, maxLen = 220) {
    if (!text) return null;
    const lines = text
      .replace(/<!--[\s\S]*?-->/g, "")          // hidden comments
      .split("\n")
      .map(l => l.replace(/^\s*([-*+]|\d+\.)\s+/, "").trim()) // list bullets
      .filter(l => l && !l.startsWith("#") && !l.startsWith("```")
        && !/^🤖|^co-authored-by:|^signed-off-by:|^https?:\/\/\S+$/i.test(l));
    if (lines.length === 0) return null;
    let out = lines.slice(0, 2).join(" ");
    if (out.length > maxLen) out = out.slice(0, maxLen).replace(/\s+\S*$/, "") + "…";
    // don't ping people from old text
    return out.replace(/@/g, "@​").replace(/`/g, "'");
  }

  // Look up an issue/PR title by number (cached, errors ignored)
  const issueCache = new Map();
  async function getIssue(number) {
    if (issueCache.has(number)) return issueCache.get(number);
    let result = null;
    try {
      const { data } = await github.rest.issues.get({ owner, repo, issue_number: number });
      result = { number, title: data.title, url: data.html_url, isPr: !!data.pull_request };
    } catch (e) { /* not found or no access */ }
    issueCache.set(number, result);
    return result;
  }

  // Issues closed by the old PR, plus any #123 mentioned in its text
  async function relatedIssues(commit, oldPr) {
    const found = new Map();
    for (const i of oldPr?.closingIssuesReferences?.nodes || []) {
      found.set(i.number, { number: i.number, title: i.title, url: i.url, isPr: false });
    }
    const text = [commit.message, oldPr?.title, oldPr?.body].filter(Boolean).join("\n");
    for (const m of text.matchAll(/(?:^|[\s(])#(\d+)\b/g)) {
      const n = parseInt(m[1]);
      if (found.size >= MAX_LINKS) break;
      if (found.has(n) || n === oldPr?.number || n === pr.number) continue;
      const issue = await getIssue(n);
      if (issue) found.set(n, issue);
    }
    return [...found.values()].slice(0, MAX_LINKS);
  }

  const risky = [];
  const normal = [];
  let skippedNoise = 0;

  for (const file of files) {
    if (!file.patch || file.status === "added") continue;
    const removed = getRemovedLines(file.patch);
    if (removed.length === 0) continue;

    const result = await github.graphql(`
      query($owner: String!, $repo: String!, $sha: GitObjectID!, $path: String!) {
        repository(owner: $owner, name: $repo) {
          object(oid: $sha) {
            ... on Commit {
              blame(path: $path) {
                ranges {
                  startingLine
                  endingLine
                  commit {
                    oid
                    url
                    message
                    messageHeadline
                    messageBody
                    associatedPullRequests(first: 1) {
                      nodes {
                        number
                        title
                        url
                        body
                        closingIssuesReferences(first: 3) {
                          nodes { number title url }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }`, { owner, repo, sha: pr.base.sha, path: file.filename });

    const ranges = result.repository.object.blame.ranges;
    const seen = new Set();

    for (const line of removed) {
      const r = ranges.find(r => line >= r.startingLine && line <= r.endingLine);
      if (!r || seen.has(r.commit.oid)) continue;
      seen.add(r.commit.oid);

      const commit = r.commit;
      const oldPr = commit.associatedPullRequests.nodes[0];

      // Skip pure cleanup commits (if it came from a PR, the PR title must look like cleanup too)
      const isNoise = NOISE_START.test(commit.messageHeadline) && (!oldPr || NOISE_START.test(oldPr.title));
      if (isNoise) {
        skippedNoise++;
        continue;
      }
      const headline = [commit.messageHeadline, oldPr?.title].filter(Boolean).join(" ");

      const issues = await relatedIssues(commit, oldPr);

      const riskText = [headline, ...issues.map(i => i.title)].join(" ");
      const riskMatch = riskText.match(RISK_WORDS);

      let entry =
        `\`${file.filename}\` line ${line}: added in ` +
        `[${commit.oid.slice(0, 7)}](${commit.url}) — "${commit.messageHeadline}"` +
        (oldPr ? ` (PR [#${oldPr.number}](${oldPr.url}): ${oldPr.title})` : "");

      if (riskMatch) {
        entry += `\n  ↳ Mentions **"${riskMatch[0]}"**. This line may have been added to fix a problem.`;
      }

      // The author's own explanation: PR description, or the commit's longer message
      const said = excerpt(oldPr?.body) || excerpt(commit.messageBody);
      if (said) {
        entry += `\n  ↳ 📝 **${oldPr?.body && excerpt(oldPr.body) ? "Original PR said" : "Commit message said"}:** "${said}"`;
      }

      if (issues.length > 0) {
        const links = issues
          .map(i => `[#${i.number}](${i.url}) ${i.isPr ? "(PR) " : ""}${i.title}`)
          .join(" · ");
        entry += `\n  ↳ 🔗 **Related:** ${links}`;
      }

      if (riskMatch) {
        risky.push(`- ⚠️ ${entry}`);
      } else {
        normal.push(`- ${entry}`);
      }
    }
  }

  // Build the comment
  let body = MARKER + "\n";
  if (risky.length > 0) {
    body += `## ⚠️ Ghost Reviewer: careful!\n\n`;
    body += `Some lines you changed were added to **fix a bug**. Removing them may bring the bug back.\n\n`;
    body += risky.join("\n") + "\n\n";
  } else if (normal.length > 0) {
    body += `## 👻 Ghost Reviewer\n\n`;
  } else {
    body += `## ✅ Ghost Reviewer\n\nNo important history found for the lines you changed.\n\n`;
  }
  if (normal.length > 0) {
    body += `<details><summary>Other history (${normal.length})</summary>\n\n${normal.join("\n")}\n\n</details>\n\n`;
  }
  if (skippedNoise > 0) {
    body += `<sub>Skipped ${skippedNoise} cleanup commit(s) (typo / format / lint).</sub>\n`;
  }
  body += `<sub>Last checked: ${pr.head.sha.slice(0, 7)}</sub>`;

  // Find the bot's old comment on this PR
  const comments = await github.paginate(github.rest.issues.listComments, {
    owner, repo, issue_number: pr.number
  });
  const existing = comments.find(c => c.body && c.body.includes(MARKER));

  const nothingToSay = risky.length === 0 && normal.length === 0;

  if (existing) {
    // Update instead of posting a duplicate
    await github.rest.issues.updateComment({
      owner, repo, comment_id: existing.id, body
    });
  } else if (!nothingToSay) {
    await github.rest.issues.createComment({
      owner, repo, issue_number: pr.number, body
    });
  }
};
