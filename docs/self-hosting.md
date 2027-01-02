# Self-hosting Opengeni

This guide installs Opengeni on your own infrastructure, on AWS, Azure, GCP or
your own hardware, with one Helm chart. You end up with the console at an
https address, sign-in with email and password, and agents that run commands
in sandboxes on machines you choose.

Everything not covered here is in the [deployment guide](deployment.md).

## Choose: one VM or a Kubernetes cluster

| | One VM | Your Kubernetes cluster |
| --- | --- | --- |
| Choose it when | A team of up to a few dozen people, a pilot, or you have no cluster | You already run Kubernetes, or need several nodes and managed databases |
| Runs | k3s, with Postgres, Temporal, NATS and file storage on the same machine | Opengeni on your cluster; for production, your managed Postgres and object storage |
| Machine | 4 vCPU, 16 GB memory, 60 GB disk, Ubuntu 24.04 | About 1 vCPU and 4 GB free for the evaluation install |
| Availability | A reboot or upgrade interrupts it for a minute or two | Same for the evaluation install; [production](#production-on-kubernetes) keeps serving through node changes |

Rule of thumb: start on one VM. Move to a cluster when you need more than one
machine's worth of capacity or uptime through maintenance.

Agents run their commands in sandboxes, which are separate from the machine
that runs Opengeni (see [Sandboxes](#sandboxes)).

## What you need

- A host name, such as `opengeni.example.com`, with a DNS record pointing at
  the machine's (or the cluster ingress's) public IP address.
- Ports 80 and 443 open from the internet. Port 80 is needed for the
  Let's Encrypt certificate.
- A model to run agents with: an OpenAI or Anthropic API key, Claude on
  Amazon Bedrock, or a ChatGPT subscription.
- The Opengeni version to install, from the
  [releases page](https://github.com/Cloudgeni-ai/opengeni/releases).

To set up the machines on AWS or Azure with Terraform instead, see
[cloud setup](../deploy/README.md#cloud-setup).

## Install on one VM

Run these on the VM, as a user that can use `sudo`.

1. Install k3s (Kubernetes for one machine, with the Traefik ingress) and Helm:

   ```bash
   curl -sfL https://get.k3s.io | INSTALL_K3S_VERSION=v1.36.1+k3s1 \
     INSTALL_K3S_EXEC="--node-name $(hostname -s)" sh -
   mkdir -p ~/.kube
   sudo cp /etc/rancher/k3s/k3s.yaml ~/.kube/config
   sudo chown "$USER" ~/.kube/config
   export KUBECONFIG=~/.kube/config
   curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 | bash

   # Let Traefik see each visitor's own address, so sign-in limits count
   # attempts per person rather than for everyone together.
   kubectl apply -f - <<'EOF'
   apiVersion: helm.cattle.io/v1
   kind: HelmChartConfig
   metadata:
     name: traefik
     namespace: kube-system
   spec:
     valuesContent: |-
       service:
         spec:
           externalTrafficPolicy: Local
   EOF
   ```

   In a new shell, run `export KUBECONFIG=~/.kube/config` again (or add it to
   `~/.bashrc`).

2. Install cert-manager, which gets the https certificate, and tell it to use
   Let's Encrypt. Put your email address in place of `you@example.com`; Let's
   Encrypt writes to it about certificate problems.

   ```bash
   kubectl apply -f https://github.com/cert-manager/cert-manager/releases/download/v1.21.1/cert-manager.yaml
   kubectl -n cert-manager wait deploy --all --for condition=Available --timeout 5m

   kubectl apply -f - <<'EOF'
   apiVersion: cert-manager.io/v1
   kind: ClusterIssuer
   metadata:
     name: letsencrypt
   spec:
     acme:
       server: https://acme-v02.api.letsencrypt.org/directory
       email: you@example.com
       privateKeySecretRef:
         name: letsencrypt-account
       solvers:
         - http01:
             ingress:
               ingressClassName: traefik
   EOF
   ```

   If the ClusterIssuer is refused with a webhook error, cert-manager is still
   starting: wait a minute and apply it again.

3. Download the newest canary chart, which is built from the main branch. It
   contains the profiles used below. The newest stable chart (0.23.21)
   predates this guide and doesn't have them.

   ```bash
   helm pull oci://ghcr.io/cloudgeni-ai/charts/opengeni/opengeni --devel \
     --untar --untardir opengeni-chart
   CHART=opengeni-chart/opengeni
   helm show chart "$CHART" | grep '^version'   # note it for upgrades
   ls "$CHART/values.self-host.yaml"
   ```

4. Write your settings to `my-values.yaml`. These two are the only required
   ones:

   ```yaml
   # The address people open.
   publicUrl: https://opengeni.example.com
   config:
     # Who may create an account: your own address for now. Add colleagues
     # once email is on (see Email).
     OPENGENI_ALLOWED_USER_EMAILS: you@example.com
   ```

   The [settings table](#settings) lists the optional ones, such as models.

5. Install:

   ```bash
   helm upgrade --install opengeni "$CHART" \
     --namespace opengeni --create-namespace \
     -f "$CHART/values.single-node.example.yaml" \
     -f "$CHART/values.self-host.yaml" \
     -f my-values.yaml \
     --timeout 20m
   ```

   The first install downloads the images and starts the database, so it
   takes a while. Pods restarting a few times while Postgres starts is normal.
   The chart creates every password and key it needs in Kubernetes Secrets
   (see [Back up](#back-up)).

6. Get the install's setup code, which the first account needs (the install
   prints this command too):

   ```bash
   kubectl -n opengeni get secret opengeni-runtime \
     -o jsonpath='{.data.OPENGENI_FIRST_ACCOUNT_SETUP_CODE}' | base64 -d; echo
   ```

   Open `https://opengeni.example.com`, choose **Sign up**, and create your
   account with an address from `OPENGENI_ALLOWED_USER_EMAILS` and the setup
   code. Later accounts don't need it. When asked how you will use Opengeni, choose
   **For engineering**: the other choice hides the settings this guide uses
   (turn **Simplified interface** off under **Settings → Preferences** to get
   them back).

7. Connect a model: right after sign-up Opengeni offers **Use your own
   provider account**, or see [Models](#models). Then connect a sandbox
   machine (see [Sandboxes](#sandboxes)) and
   [check that it works](#check-that-it-works).

## Install on an existing Kubernetes cluster

The same install runs on any cluster with an ingress controller, cert-manager
and a default storage class, using Helm 3.19 or later. Follow the VM steps
from step 2, with your
cluster's ingress class in place of `traefik` in the ClusterIssuer (skip
step 2 if cert-manager and an issuer already run), and add this to
`my-values.yaml`:

```yaml
ingress:
  className: <class>   # your ingress class: kubectl get ingressclass
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt   # your ClusterIssuer
```

The profile trusts one proxy in front of the API (your ingress controller) for
the visitor's address, which sign-in limits count by. Make sure the controller
sees real client addresses, for example with `externalTrafficPolicy: Local` on
its load balancer Service or with proxy protocol; otherwise everyone shares one
sign-in limit.

This runs Postgres, Temporal, NATS and file storage inside the release, one
replica each, which suits a pilot. For production, see
[Production on Kubernetes](#production-on-kubernetes).

## Settings

Put these in `my-values.yaml`, then run the install command again. Secret
values (API keys) go in the `opengeni-runtime` Secret instead, as shown
below the table.

| Setting | Where | What it does |
| --- | --- | --- |
| `publicUrl` | values | The https address people open. Required. |
| `OPENGENI_ALLOWED_USER_EMAILS` | `config` | Addresses that may sign up and sign in, comma-separated. Required. While email is off, only one address is accepted (see [Email](#email)). |
| `OPENGENI_MANAGED_AUTH_NEW_SIGNUPS_ENABLED` | `config` | `"false"` stops new sign-ups; existing accounts keep working. |
| Email (verification, invitations, password reset) | `config` | Off by default. To send email, see [Email](#email). |
| Google or GitHub sign-in | Secret | `OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_ID` and `_CLIENT_SECRET`, likewise `GITHUB`. Register the redirect URL `<publicUrl>/v1/auth/callback/google` (or `github`) with the provider. |
| Microsoft sign-in and Entra ID single sign-on | Secret and `config` | See [Sign in with Microsoft / Entra ID](#sign-in-with-microsoft--entra-id). |
| `OPENGENI_OPENAI_API_KEY` | Secret | OpenAI API key for the built-in OpenAI models. |
| `OPENGENI_BEDROCK_REGION` | `config` | Turns on Claude on Amazon Bedrock in this region (see [Models](#models)). |
| `OPENGENI_OPENAI_MODEL` | `config` | The model new chats use when the organization has not chosen one. |
| `OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS` | `config` | `"true"` lets model connections use private addresses, such as Ollama on your network. Off by default: anyone who can add a model connection could then reach services inside the cluster. |
| Object storage | values | Files are kept in the built-in Garage storage on the machine. To use S3, GCS or Azure Blob instead, set `garage.enabled: false` and the `OPENGENI_OBJECT_STORAGE_*` settings from the chart's example for your cloud (`values.aws-managed.example.yaml`, `values.gcp-managed.example.yaml`, `values.azure-managed.example.yaml`). |
| `OPENGENI_SANDBOX_BACKEND` | `config` | Where agents run commands: `selfhosted` (default, your Connected Machines), `compute`, or `none` (chat only). See [Sandboxes](#sandboxes). |

Add or change a secret value, then restart Opengeni to pick it up:

```bash
kubectl -n opengeni patch secret opengeni-runtime --type merge \
  -p '{"stringData":{"OPENGENI_OPENAI_API_KEY":"sk-..."}}'
kubectl -n opengeni rollout restart deployment \
  -l 'app.kubernetes.io/component in (api,web,worker-turns,worker-control)'
```

The chart never overwrites keys you add to this Secret.

### Models

Pick one; you can add more later.

**OpenAI API key.** Add `OPENGENI_OPENAI_API_KEY` to the Secret as shown
above. New chats use OpenAI's default model.

**Anthropic API key**, or OpenRouter, Vercel AI Gateway, Azure OpenAI or an
OpenAI key kept in the database instead of the Secret. Open **Settings** (the
gear next to your name) **→ Organization → Models → Connect provider**, choose
the provider and paste the key. The first provider you connect becomes the
default for new chats; change it under **New chats → Default model** on the
same page.

**ChatGPT subscription.** Under **Connect provider**, choose **Codex** and
sign in with ChatGPT; no key is stored in the deployment.

**Claude on Amazon Bedrock**, with the AWS identity of the machine or pod and
no stored keys. Add to `my-values.yaml`:

```yaml
config:
  OPENGENI_BEDROCK_REGION: eu-west-1
  OPENGENI_OPENAI_MODEL: bedrock/eu.anthropic.claude-opus-5-5
  OPENGENI_OPENAI_ALLOWED_MODELS: bedrock/eu.anthropic.claude-opus-5-5,bedrock/eu.anthropic.claude-sonnet-5-5
```

On an EC2 VM, attach an instance role with the
[Bedrock policy](amazon-bedrock.md#aws-identity-on-eks) and set the instance
metadata hop limit to 2 so pods can reach it:

```bash
aws ec2 modify-instance-metadata-options --instance-id <instance id> \
  --http-put-response-hop-limit 2 --http-tokens required
```

On EKS, use IRSA or EKS Pod Identity as in [Amazon Bedrock](amazon-bedrock.md).
With IRSA the chart gives the pod role one stable STS session name (the
release's full name; `config.AWS_ROLE_SESSION_NAME` changes it). To see each
person's Bedrock costs in AWS billing, see
[per-user cost attribution](amazon-bedrock.md#per-user-cost-attribution).

More providers (Azure OpenAI, OpenRouter, your own OpenAI-compatible server):
[model providers](model-providers.md).

### Email

With email off, nobody gets a verification email, an invitation or a
password reset link. To send them, use Amazon SES with the machine's AWS
identity (no stored key), or Resend with an API key.

Email also proves that whoever signs up owns the address. Without it, anyone
who knows a listed address and your URL could sign up as that person first.
With the allowlist on, the setup code protects your own first account; for
everyone else, the install accepts only one address in
`OPENGENI_ALLOWED_USER_EMAILS`.
Turn email on, with `OPENGENI_MANAGED_AUTH_REQUIRE_EMAIL_VERIFICATION: "true"`
as below, before you add colleagues. To list several addresses without email
anyway, set `selfHost.unverifiedSignUps: true` in `my-values.yaml` and have
each person sign up right away.

**Amazon SES.** Verify your sender domain (or address) in SES, then add to
`my-values.yaml`:

```yaml
config:
  OPENGENI_MANAGED_EMAIL_DELIVERY: ses
  OPENGENI_SES_REGION: eu-west-1             # where the identity is verified
  OPENGENI_EMAIL_FROM: Opengeni <opengeni@example.com>
  OPENGENI_MANAGED_AUTH_REQUIRE_EMAIL_VERIFICATION: "true"
```

The AWS identity Opengeni runs with (EC2 instance role with metadata hop
limit 2, as for Bedrock above, or IRSA or EKS Pod Identity) needs:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "ses:SendEmail",
      "Resource": "arn:aws:ses:eu-west-1:<account id>:identity/example.com"
    }
  ]
}
```

A new SES account is in the sandbox: it only sends to verified addresses
until you request production access in the SES console. Optional:
`OPENGENI_SES_CONFIGURATION_SET` for bounce and delivery tracking (add its
ARN to the policy's resources), and `OPENGENI_SES_ENDPOINT_URL` for a VPC
endpoint.

**Your own SMTP relay.** Set `OPENGENI_MANAGED_EMAIL_DELIVERY: smtp`,
`OPENGENI_SMTP_HOST` and `OPENGENI_EMAIL_FROM` in `config`, and add
`OPENGENI_SMTP_PASSWORD` (when the relay needs one) to the Secret. See
[Email delivery over SMTP](deployment.md#email-delivery-over-smtp) for the TLS
and port settings.

**Resend.** Set `OPENGENI_MANAGED_EMAIL_DELIVERY: resend` and
`OPENGENI_EMAIL_FROM` (a sender on a domain verified in Resend) and
`OPENGENI_MANAGED_AUTH_REQUIRE_EMAIL_VERIFICATION: "true"` in `config`, and
add `OPENGENI_RESEND_API_KEY` to the Secret.

A failed email is logged by the API with the provider's error and what to
change: `kubectl -n opengeni logs -l app.kubernetes.io/component=api --tail=-1 | grep ManagedEmail`.

### Sign in with Microsoft / Entra ID

People can sign in with their work Microsoft account, and an organization
can connect its Entra ID tenant for single sign-on.

1. In the Microsoft Entra admin center, open **App registrations → New
   registration**:

   | Field | Value |
   | --- | --- |
   | Supported account types | **Accounts in this organizational directory only** for your own tenant, or **Accounts in any organizational directory and personal Microsoft accounts** for anyone |
   | Redirect URI (Web) | `https://opengeni.example.com/v1/auth/callback/microsoft`, then under **Authentication** add `https://opengeni.example.com/v1/sso/microsoft/callback` |
   | API permissions | Microsoft Graph, delegated: `openid`, `profile`, `email`, `offline_access`, `User.Read` |
   | Token configuration | Optional ID token claims `email`, `acct`, `xms_edov`; groups claim **Directory roles** |
   | Certificates & secrets | **New client secret** (or upload a certificate, see [Sign in with Microsoft](deployment.md#sign-in-with-microsoft)) |

2. Add the app to Opengeni. For an app in your tenant only, also set its
   **Directory (tenant) ID** in `my-values.yaml`:

   ```bash
   kubectl -n opengeni patch secret opengeni-runtime --type merge -p '{"stringData":{
     "OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_ID":"<Application (client) ID>",
     "OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_SECRET":"<client secret value>"}}'
   ```

   ```yaml
   config:
     OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID: <Directory (tenant) ID>
   ```

   Run the install command (step 5) again, then restart Opengeni so it reads
   the new Secret values:

   ```bash
   kubectl -n opengeni rollout restart deployment \
     -l 'app.kubernetes.io/component in (api,web,worker-turns,worker-control)'
   ```

   The sign-in page then offers **Sign in with Microsoft**. New accounts still
   need an address in `OPENGENI_ALLOWED_USER_EMAILS`. To let everyone at your
   company sign up instead, list its domain (an exact match); Microsoft proves
   they own the address with a work account of your company. A personal
   Microsoft account made with a work address can't sign up by domain, since
   it keeps working after its owner leaves. You can also make Microsoft the
   only way to create an account:

   ```yaml
   config:
     OPENGENI_ALLOWED_USER_EMAIL_DOMAINS: example.com
     OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY: "true"
   ```

   Your own first account still uses the setup code, and people who already
   have an account sign in as before.

3. Optional, single sign-on: an organization admin opens **Settings →
   Organization → Security & data → Single sign-on**, chooses **Connect** next
   to **Microsoft Entra ID** and approves with a Global Administrator of the
   tenant. People with the tenant's domains then sign in with Microsoft, and
   **Require SSO** can turn other sign-in methods off for them. The self-host
   profile offers this to every organization
   (`OPENGENI_ENTRA_SSO_FOR_ALL_ORGANIZATIONS`).

### GitHub on a self-hosted install

The GitHub **Install** button in Opengeni installs a GitHub App that calls
back to this deployment, so create your own App once (the hosted Opengeni App
calls back to the hosted service and can't be used).

The quick way, as an organization owner or admin: in a chat's composer, open
the repository picker, type your GitHub organization's login under
**Organization** (leave it empty for an App on your own GitHub account) and
choose **Create app**. GitHub opens with every setting filled in; create it,
and Opengeni shows a command that adds the App to the `opengeni-runtime`
Secret and restarts Opengeni. Run it, reload Opengeni and choose
**Install** in the same picker. The button is there only until an App is set
up (`OPENGENI_GITHUB_APP_MANIFEST_SETUP_ENABLED`, on in the self-host profile).

To create it by hand instead, open **Settings → Developer settings → GitHub
Apps → New GitHub App** on GitHub (under your organization's settings for an
organization App) and set:

| Field | Value |
| --- | --- |
| Homepage URL | `https://opengeni.example.com` |
| Callback URL | `https://opengeni.example.com/v1/github/oauth/callback` |
| Request user authorization (OAuth) during installation | Off |
| Setup URL | `https://opengeni.example.com/v1/github/setup`, with **Redirect on update** on |
| Webhook URL | `https://opengeni.example.com/v1/webhooks/github`, with a random **Webhook secret** (`openssl rand -hex 32`) |
| Repository permissions | Contents, Issues, Pull requests: Read and write; Metadata: Read |
| Organization permissions | Members: Read |
| Events | Issues, Issue comment, Pull request, Pull request review, Pull request review comment, Push, Release, Repository |

Create it, then on its page note the **App ID**, **Client ID** and the slug
in its public link (`github.com/apps/<slug>`), generate a **client secret**
and a **private key** (a `.pem` file), and add them to the Secret:

```bash
kubectl -n opengeni patch secret opengeni-runtime --type merge -p "$(jq -n \
  --arg id '<App ID>' --arg client '<Client ID>' --arg secret '<client secret>' \
  --arg slug '<slug>' --arg hook '<webhook secret>' --rawfile key app.private-key.pem \
  '{stringData: {OPENGENI_GITHUB_APP_ID: $id, OPENGENI_GITHUB_CLIENT_ID: $client,
    OPENGENI_GITHUB_CLIENT_SECRET: $secret, OPENGENI_GITHUB_APP_SLUG: $slug,
    OPENGENI_GITHUB_WEBHOOK_SECRET: $hook, OPENGENI_GITHUB_APP_PRIVATE_KEY: $key}}')"
kubectl -n opengeni rollout restart deployment \
  -l 'app.kubernetes.io/component in (api,web,worker-turns,worker-control)'
```

Then open the repository picker in a chat's composer, expand **GitHub App**
and choose **Connect GitHub** to install the App on the repositories you
choose. Make the App public only if accounts outside its owner should
install it.

### Slack on a self-hosted install

The Opengeni Slack bot needs your own Slack app, which calls back to this
deployment. Slack must be able to reach `https://opengeni.example.com/v1/integrations/slack/`
from the internet (the VM stacks limited to `allowed_cidrs` can't use it).

1. Turn on integrations in `my-values.yaml` and run the install command
   (step 5) again; the chart adds the key it needs to the Secret:

   ```yaml
   config:
     OPENGENI_INTEGRATIONS_ENABLED: "true"
   ```

2. Create the app. The quick way, as a workspace admin who also
   administers the organization: open **Capabilities → Connections → Slack** and choose
   **Create Slack app**. Slack opens with this deployment's manifest filled
   in (or choose **Copy manifest** and paste it under **Create New App → From
   a manifest** on <https://api.slack.com/apps>). By hand, run
   `OPENGENI_PUBLIC_BASE_URL=https://opengeni.example.com bun run slack:manifest`
   in a checkout of this repository and paste its output instead. Slack
   warns that the Request URL isn't verified yet; that's expected.
3. On the app's **Basic Information** page, copy the **Client ID**,
   **Client Secret** and **Signing Secret** into the Secret and restart:

   ```bash
   kubectl -n opengeni patch secret opengeni-runtime --type merge -p "$(jq -n \
     --arg id '<Client ID>' --arg secret '<Client Secret>' --arg signing '<Signing Secret>' \
     '{stringData: {OPENGENI_SLACK_CLIENT_ID: $id, OPENGENI_SLACK_CLIENT_SECRET: $secret,
       OPENGENI_SLACK_SIGNING_SECRET: $signing}}')"
   kubectl -n opengeni rollout restart deployment \
     -l 'app.kubernetes.io/component in (api,web,worker-turns,worker-control)'
   ```

4. In Slack, open **Event Subscriptions** and choose **Retry** next to the
   Request URL. Then choose **Add Slack workspace** on Opengeni's Slack page to
   install the bot in your Slack workspace. **Create Slack app** goes away once the
   app is set (`OPENGENI_SLACK_APP_MANIFEST_SETUP_ENABLED`, on in the
   self-host profile).

### Sandboxes

The machine that runs Opengeni never runs agents' commands. They run in a
sandbox, chosen with `OPENGENI_SANDBOX_BACKEND`:

- **Connected Machines** (`selfhosted`, the default here). Any Linux, macOS
  or Windows machine you connect: open **Settings → Workspace → Machines →
  Connect a machine**. For a server, choose **Connect a server instead** and
  run the command it shows on that machine. Agents in the workspace can then
  use it. The machine connects out to `publicUrl` over https, so it needs no
  open ports. Use a separate machine (or VM) for this: agents can do anything
  on it that its user can.
- **Opengeni compute** (`compute`): Opengeni's own Firecracker sandboxes on
  hosts you run, one fresh sandbox per chat. Set up the hosts as
  [compute hosts](../deploy/README.md#compute-hosts) describes; see also
  [compute operations](../compute/docs/operations.md).
- **None** (`none`): chat only; agents cannot run commands.

Use compute whenever the machine has `/dev/kvm` (bare metal, or a cloud VM
with nested virtualization). Use Connected Machines when KVM isn't available
or agents must work on an existing machine or desktop.

## Check that it works

The chart includes a check that signs in, runs a chat and has the agent run
a command in a sandbox. Give it an account to sign in with (create a separate
one for this if you like, with an allowed address):

```bash
kubectl -n opengeni create secret generic opengeni-smoke-test \
  --from-literal=email=you@example.com --from-literal=password='<password>'
```

On a deployment that uses an access key instead of sign-in, use
`--from-literal=accessKey='<key>'` instead.

Add it to `my-values.yaml`, run the install command (step 5) again, then run
the check:

```yaml
smokeTest:
  existingSecret: opengeni-smoke-test
```

```bash
helm test opengeni --namespace opengeni --logs --timeout 15m
```

Each check prints `PASS`, `FAIL` with what to fix, or `SKIP` with why:

```text
PASS  api       ready (environment self-hosted, revision 9c7a53250764)
PASS  public    https://opengeni.example.com serves the web app and API over valid TLS
PASS  sign-in   signed in as you@example.com
PASS  model     the default model replied (chat 3f2c…)
PASS  sandbox   a selfhosted sandbox (build-01) ran a command (chat 8a41…)

PASSED: 5 passed, 0 failed, 0 skipped
```

The chats it creates are private to that account, named "Smoke check" and
archived afterwards. Without the Secret it still checks the API, the address
and that sign-in refuses a wrong password. Many runs in a row can hit the
sign-in rate limit; wait a few minutes and run it again.

## Upgrade and roll back

The current database upgrade accepts installs from late November 2026 on. It refuses
the database of anything older: every stable release up to 0.23.21, and canary
charts up to `0.23.25-canary.37090755549001`. There is no tested path from
those yet, so stay on your version or set up a new install.

Only an upgrade to the very next release can run while Opengeni is in use. If
you skip releases, the old version can stop answering or misread what the new
one saves. Canary charts are published weeks apart and each holds many
releases, so stop Opengeni for every canary upgrade and plan for the downtime.

Migration 2290 refuses to run while Opengeni is in use unless a release with
migration 2207 has run first, and changes nothing when it refuses. Stop Opengeni
as in step 1 below, or first upgrade every API and worker to a release that has
2207 but not 2290. If the upgrade still refuses after you stopped Opengeni,
something else is connected to the database, such as monitoring. Disconnect it,
or set `OPENGENI_MIGRATION_SERVICES_STOPPED=true` for the migration Job.

Before an upgrade, check the [deployment guide](deployment.md) for notes on
the new version, save the Secrets (see [Back up](#back-up)), and delete
`opengeni-chart` and download the new chart (step 3 of the install; replace
`--devel` with `--version <version>` to pick a given one). Then:

1. Stop Opengeni and wait until it has stopped. Skip this only for an upgrade
   to the very next release whose notes don't ask for it.

   ```bash
   kubectl -n opengeni scale deployment --replicas=0 \
     opengeni-api opengeni-worker-control opengeni-worker-turns
   kubectl -n opengeni wait --for=delete pod --timeout=5m \
     -l 'app.kubernetes.io/component in (api,worker-control,worker-turns)'
   ```

   With [Opengeni compute](#sandboxes) on, also stop its control service,
   which keeps its data in the same database:

   ```bash
   kubectl -n opengeni scale deployment --replicas=0 opengeni-compute-control
   kubectl -n opengeni wait --for=delete pod --timeout=5m \
     -l app.kubernetes.io/component=compute-control
   ```

2. Back up the database to a new file, and read it back to check that it is
   complete. The second command prints nothing if it is:

   ```bash
   backup="opengeni-before-upgrade-$(date +%Y%m%d-%H%M%S).dump"
   kubectl -n opengeni exec opengeni-postgres-0 -c postgres -- \
     pg_dump -U opengeni -Fc opengeni > "$backup"
   kubectl -n opengeni exec -i opengeni-postgres-0 -c postgres -- \
     pg_restore -f /dev/null < "$backup"
   ls -l "$backup"
   ```

   Note which version it belongs to. If the upgrade fails and you try again or
   install a newer version, keep this file: a later backup may already hold
   the new version's data, which the old version can't use.

3. Run the same install command (step 5). It updates the database and then
   starts Opengeni again. Always pass all three values files, in the same
   order: the chart refuses an upgrade that would leave out the profile and
   delete the database. If you turned on autoscaling, also scale the three
   deployments back to 1 afterwards.
4. Run the [check](#check-that-it-works).

If the upgrade fails, Opengeni may be stopped, or running the old or the new
version; `kubectl -n opengeni get pods` shows what runs. Fix the cause and run the
command again, or [restore the backup](#restore-the-backup).

An upgrade that changes the bundled PostgreSQL also restarts it. Opengeni has no
database until it is ready again, usually a short interruption.

### Roll back

`helm rollback` puts the old version back but doesn't undo the database
changes. Use it on its own only to return to the release just before, and only
if the notes for the new version don't rule it out:

```bash
helm history opengeni --namespace opengeni
helm rollback opengeni <revision> --namespace opengeni
kubectl -n opengeni get pods
```

`<revision>` is the number in the first column of `helm history`. Pick the
latest row whose `CHART` is the version you want and whose `STATUS` is
`superseded` or `deployed`.

Helm reports success before the old version has started, so check that its
pods become ready. If they don't, the old version can't use the upgraded
database: roll back to the new version's revision, or restore the backup.

After an upgrade that skipped releases, which includes canary upgrades, don't
run the old version on the upgraded database. Install a newer version that
fixes the problem, or restore the backup from before the upgrade. Don't
install the old chart with `helm upgrade` either: that runs the old version's
database job on the newer database. In versions whose job doesn't log
`Existing Opengeni permissions were kept`, that can leave both versions unable to start.
If it has happened, install the newest version again with `helm upgrade`: its
database job restores the permissions.

### Restore the backup

Restoring discards everything saved in the database since the backup, and
brings back the database only. Files are not rolled back: a file deleted since
the backup stays missing even though the restored database still lists it, and
data you deleted since then comes back. If any chats are archived (by default
after 30 idle days), read
[what a database backup doesn't cover](backups.md#coverage-limits) and make its
checks before you start Opengeni again.

Stop Opengeni as in step 1 of the upgrade, including its compute control
service if you use it. Then check that the backup you made before the upgrade
is complete; go on only if this prints nothing:

```bash
backup=<backup file>
kubectl -n opengeni exec -i opengeni-postgres-0 -c postgres -- \
  pg_restore -f /dev/null < "$backup"
```

Make sure no `helm` command is still running, and remove the upgrade's database
job. It keeps running and retrying after `helm` stops, and would change the
restored database:

```bash
kubectl -n opengeni delete job opengeni-migrate --ignore-not-found
kubectl -n opengeni wait --for=delete pod --timeout=5m \
  -l app.kubernetes.io/component=migration
```

Then replace the database with the backup:

```bash
kubectl -n opengeni exec opengeni-postgres-0 -c postgres -- \
  dropdb -U opengeni --force opengeni
kubectl -n opengeni exec opengeni-postgres-0 -c postgres -- \
  createdb -U opengeni opengeni
kubectl -n opengeni exec -i opengeni-postgres-0 -c postgres -- \
  pg_restore -U opengeni -d opengeni --exit-on-error \
  < "$backup"
```

Then start the version the backup was made with, picking its
[revision](#roll-back) from `helm history`:

```bash
helm rollback opengeni <revision> --namespace opengeni
kubectl -n opengeni get pods
```

If you turned on autoscaling, also scale the three deployments back to 1.

## Back up

Three things hold your data:

- **The Secrets**, above all `opengeni-runtime`: its encryption key protects
  stored model keys and connections. Without it, a restored database is
  unreadable. Save them somewhere safe once, and again after you add keys or
  turn on compute:

  ```bash
  kubectl -n opengeni get secret -o yaml \
    -l app.kubernetes.io/managed-by=opengeni-generated-secrets \
    > opengeni-secrets.yaml
  ```

- **Postgres**: chats, accounts and settings. Use [database backups](backups.md)
  for nightly encrypted dumps, or the `pg_dump` command under
  [Upgrade and roll back](#upgrade-and-roll-back) for a single copy.
- **Files**: on one VM, the Garage volume under `/var/lib/rancher/k3s/storage`.

On a cloud VM, scheduled disk snapshots cover Postgres and files together.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| The install stops with a message naming a setting | Set that setting in `my-values.yaml` and run the install again. |
| The install failed at the `opengeni-generated-secrets` hook | `kubectl -n opengeni logs job/opengeni-generated-secrets` shows why; if the Job was never created, the reason is in the `helm` output. Fix it and run the install again; a successful run removes the hook's temporary access. If you give up instead, remove it: `kubectl -n opengeni delete serviceaccount,role,rolebinding,configmap opengeni-generated-secrets`. |
| The browser warns about the certificate | `kubectl -n opengeni describe certificate`. Let's Encrypt needs the DNS record to point at the machine and port 80 to be open. |
| An upgrade stops with "another operation (install/upgrade/rollback) is in progress" | An earlier upgrade was cut off. Don't use `helm rollback`: it starts the old version on a database that may already be upgraded. Make sure the earlier `helm` command is no longer running, stop Opengeni (step 1 of [the upgrade](#upgrade-and-roll-back)), and find the revision marked `pending-upgrade` with `helm history opengeni -n opengeni`. Delete only that record, `kubectl -n opengeni delete secret sh.helm.release.v1.opengeni.v<revision>`, then run the install command again. Keep the backup you made before the upgrade. |
| Pods keep restarting long after the install | `kubectl -n opengeni get pods`, then `kubectl -n opengeni logs <pod>`. A setting error in the log names the variable to fix. |
| Sign-up says the address is not allowed | Add it to `OPENGENI_ALLOWED_USER_EMAILS` and run the install again. |
| Emails don't arrive | `kubectl -n opengeni logs -l app.kubernetes.io/component=api --tail=-1 \| grep ManagedEmail` names the error and the fix. With SES in the sandbox, verify the recipient or request production access. |
| Bedrock chats fail with "could not get AWS credentials" | On EC2, set the metadata hop limit to 2 (see [Models](#models)) and check the instance role. |
| A chat waits for a sandbox | Connect a machine under **Settings → Machines**, or set `OPENGENI_SANDBOX_BACKEND: none`. |
| Right after an install with compute, chats fail with "no such image: opengeni" | The first sandbox image is still being built on the host. Wait a few minutes and try again. |
| A chat says the model is not available | Connect a provider (see [Models](#models)) and check its key and credit. |
| Anything else | Run the [check](#check-that-it-works); each failure says what to look at. |

## Production on Kubernetes

For several nodes and uptime through node maintenance, run Opengeni with the
chart's highly available defaults and keep its state outside the release:

- Postgres 17 or 18 with pgvector, managed by your cloud (RDS, Cloud SQL,
  Azure Database for PostgreSQL). Use the latest minor release. On versions
  before 17.11 or 18.6, restart the API and worker pods after you change a
  database role's attributes or memberships, so that open connections are
  replaced.
- Object storage: S3, GCS or Azure Blob.
- Temporal and NATS from their official charts, with the production overlays
  in [deploy/stacks](../deploy/stacks): `official-temporal.production.values.yaml`
  and `official-nats.production.values.yaml`. With three or more nodes, add
  `official-nats.ha.values.yaml` last to run three NATS servers, so a node
  drain no longer pauses live updates and machine connections for about a
  minute; it needs the route certificate in `official-nats.ha.route-tls.yaml`
  (cert-manager) applied and issued first, and `OPENGENI_NATS_CLUSTER_SIZE=3`
  on Opengeni.
- An ingress controller your team maintains, cert-manager and, for a cloud
  secret manager, external-secrets, with `cert-manager.production.values.yaml`
  and `external-secrets.production.values.yaml` from the same directory.
  ingress-nginx is retired upstream, so don't pick it for a new cluster;
  `ingress-nginx.production.values.yaml` is there for clusters that already
  run it.

Start from the chart's example for your cloud
(`values.aws-managed.example.yaml`, `values.gcp-managed.example.yaml`,
`values.azure-managed.example.yaml`), or `values.small.yaml` for one replica
of each process. The reference Terraform in `deploy/terraform` creates the
cloud resources; `bun run deployment:stack -- --profile aws-managed` prints
the full plan. Details: [deployment guide](deployment.md). On AKS,
[Running on AKS](aks.md) covers where sandboxes run, autoscaling and a
pilot-sized values file (`values.aks-pilot.example.yaml`).

## Advanced

- [Deployment guide](deployment.md): every chart value, access modes,
  private networks, observability and cloud-specific notes.
- [Model providers](model-providers.md) and [Amazon Bedrock](amazon-bedrock.md).
- [Database backups](backups.md).
- [App runtime](self-hosted-app-runtime.md) for Sites with server code.
