# facteur

Lets GitHub Actions workflows send you mail without storing a key in the repository.

A small Cloudflare Worker checks the token that GitHub signs for each workflow run, and
sends you a mail through Cloudflare's own mail binding. Each repository can have an
address of its own, such as `hello@ci.example.com` for `octo/hello`. There is no
mail provider's key anywhere, neither in your repositories nor in the Worker.

You run the Worker on your own Cloudflare account. There is no shared one.

## Sending a mail

```yaml
jobs:
  notify:
    runs-on: ubuntu-latest
    permissions:
      id-token: write
    steps:
      - uses: jdx/facteur@<sha>
        with:
          url: https://facteur.example.com
          title: The docs didn't build
          text: The site is not updating.
```

That arrives as:

```text
Subject: [octo/hello] The docs didn't build

Repository: octo/hello
Workflow: octo/hello/.github/workflows/notify.yml@refs/heads/main
Event: workflow_run
Run: https://github.com/octo/hello/actions/runs/1001/attempts/1

----------------------------------------

The site is not updating.
```

Everything above the line comes from GitHub's token, not from the workflow.

If the mail can't be sent, the step tries again and then fails. The step needs `bash`,
`curl` and `jq`, which GitHub's runners have.

### Mails with HTML

For a report with tables or charts, write the HTML to a file in an earlier step of the same
job, and name it in `html-file`:

```yaml
      - uses: jdx/facteur@<sha>
        with:
          url: https://facteur.example.com
          title: Weekly report
          text: 12 new users, 3 more than last week.
          html-file: report.html
```

`text` is still what mail programs without HTML show, so fill in both. The facts from the
token stand above the HTML too, but its styles could hide or imitate them. Only the text
version is safe from that. Escape everything in the HTML that you don't control, such as
names and titles.

The file can have at most 100,000 bytes. If it is larger or missing, or if the Worker
doesn't accept the mail with it, the step prints a warning and sends only the text. HTML
needs a Worker from facteur 0.1.1 or later. An older one sends only the text, often without
a warning.

## When a workflow fails

`workflow-failed.yml` sends a mail when another workflow of the same repository fails.
Nobody watches a run on `main` as they watch a pull request, so a site can stop updating
without anyone noticing.

```yaml
name: notify-docs-failure
on:
  workflow_run:
    workflows: [docs]
    types: [completed]
  workflow_dispatch: # started by hand, it sends a test mail

permissions: {}

jobs:
  notify:
    permissions:
      actions: read
      id-token: write
    uses: jdx/facteur/.github/workflows/workflow-failed.yml@<sha>
    with:
      url: https://facteur.example.com
      once: true
      text: The site is not updating.
```

With `once`, only the default branch counts, and after a mail there are no more until the
workflow has passed again. Without it, every failed run sends one, which suits releases.
Failed runs of pull requests never send a mail. Add an `if:` to the job to narrow it down
further, such as `github.event.workflow_run.event == 'release'`.

## Who can send

A run can send if all of this is true:

- its repository belongs to an account in `OWNER_IDS`
- it runs on the branch in `REF`, `refs/heads/main` in the example
- it was started by `push`, `schedule`, `workflow_dispatch` or `workflow_run`

Pull requests can't send. Forks get no token, and `pull_request_target` is refused.

Whoever can push to that branch can send you a text, but to nobody else. The caller can't
choose the sender or the recipient: the Worker fills the repository's name from the token
into the address in `MAIL_TO`. A title is cut at 150 characters and a text at 10,000. Don't
pass more than 100 KB, such as a whole log: the step couldn't start.
Each repository can send about 5 mails a minute.

## Setting up the Worker

1. In Cloudflare, set up a
   [sending domain](https://developers.cloudflare.com/email-service/configuration/domains/).
   Use a subdomain only for this, and not the one that receives the mails: the records
   that Cloudflare adds can stop a wildcard `MX` record from covering it.
2. Make sure the addresses exist at your mail provider. For an address for each repository,
   Cloudflare needs the
   [Workers Paid plan](https://developers.cloudflare.com/email-service/platform/pricing/).
   On the free plan, set `MAIL_TO` to one address and
   [verify it](https://developers.cloudflare.com/email-service/configuration/destination-addresses/).
3. Copy `wrangler.example.jsonc` to `wrangler.jsonc` and fill in your values. Git ignores
   that file.
4. Run `mise run deploy`.

## Development

```bash
mise run test
mise run lint
```

## Releases

facteur makes its own releases with
[communique](https://communique.jdx.dev/guide/release-branches). `start-release` runs every
day and starts one if the last release is a week old and something was fixed or added since.
Run it by hand to release sooner, which is also how the first one starts. It takes a commit
of `main` that passed CI and puts it on `release/VERSION`.
It starts `release.yml` on `main` with that branch as input. The workflow tests one commit,
sends its notes and an advisory review to [the release site](https://releases.jdx.dev),
and waits for passkey confirmation before publishing that commit. It then merges the
tested commit back into `main`. It never deploys a Worker.

Repeat failed jobs to resume a release. After resolving a merge conflict on an already
published release branch, start `release.yml` again on `main` with that branch. An existing
tag skips publication, so the new run only tests and merges back.

Before enabling releases, configure the following.

- Install the [release site App](https://communique.jdx.dev/guide/release-site) and enable
  its deployment protection rule on the `release` environment. Allow only the branch `main`
  and disable administrator bypass. An environment name alone does not require a passkey.
- Set `OCTROI_URL` to the [Octroi](https://github.com/jdx/octroi) Worker with rules
  `release-start` and `release-finish-main`. The latter must require a manual dispatch
  of `release.yml` on `main` in the `octroi` environment. Only the merge job uses it.
- Set the secrets `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`,
  `ANTHROPIC_SERVICE_ACCOUNT_ID` and `ANTHROPIC_WORKSPACE_ID` for
  [signing in to Anthropic without a key](https://communique.jdx.dev/guide/github-actions#anthropic-workload-identity-federation).
  Allow `release.yml` on `main` for both notes and review.
- Allow merge commits so the tag stays in the history of `main`.
