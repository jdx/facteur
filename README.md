# facteur

Lets GitHub Actions workflows send you mail without storing a key in the repository.

A small Cloudflare Worker checks the token that GitHub signs for each workflow run, and
sends plain text to one fixed address through Cloudflare's own mail binding. There is no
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
Workflow:   octo/hello/.github/workflows/notify.yml@refs/heads/main
Event:      workflow_run
Run:        https://github.com/octo/hello/actions/runs/1001/attempts/1

----------------------------------------

The site is not updating.
```

Everything above the line comes from GitHub's token, not from the workflow.

If the mail can't be sent, the step tries again and then fails. The step needs `bash`,
`curl` and `jq`, which GitHub's runners have.

## Who can send

A run can send if all of this is true:

- its repository belongs to an account in `OWNER_IDS`
- it runs on the branch in `REF`, `refs/heads/main` in the example
- it was started by `push`, `schedule`, `workflow_dispatch` or `workflow_run`

Pull requests can't send. Forks get no token, and `pull_request_target` is refused.

Whoever can push to that branch can send you a text, but only to you. The caller can't
choose the sender or the recipient. A title is cut at 150 characters and a text at 10,000.
Each repository can send about 5 mails a minute.

## Setting up the Worker

1. In Cloudflare, set up a
   [sending domain](https://developers.cloudflare.com/email-service/configuration/domains/).
   A subdomain only for this keeps these mails apart from your own address.
2. Add and verify your address as a
   [destination](https://developers.cloudflare.com/email-service/configuration/destination-addresses/).
   Mail to verified addresses is free.
3. Copy `wrangler.example.jsonc` to `wrangler.jsonc` and fill in your values. Git ignores
   that file.
4. Run `mise run deploy`.

## Development

```bash
mise run test
mise run lint
```
