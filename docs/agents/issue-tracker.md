# Issue tracker

Issues and specs live in GitHub Issues for `sokolov-r-u/config-relay`.
Use `gh` from the repository root. Check the target with
`gh repo view --json nameWithOwner` before creating the first issue in a session.

- Publish a spec or ticket with `gh issue create`.
- Read a ticket and its discussion with
  `gh issue view <number> --json number,title,body,labels,comments`.
- List and filter issues with `gh issue list`.
- Use `gh issue comment`, `gh issue edit`, and `gh issue close` for triage.
  Post the reason as a comment before closing an issue.
- Use GitHub sub-issues for parent-child relationships and issue dependencies
  for blockers. If unavailable, record `Part of #<parent>` or
  `Blocked by: #<number>` in the child issue body. A ticket is unblocked
  when every blocker is closed.

**PRs as a request surface: no.**
