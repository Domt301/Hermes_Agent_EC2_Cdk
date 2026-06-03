# PRD: Hermes Agent EC2 Host (AWS CDK)

| Field | Value |
|---|---|
| **Status** | Ready for implementation |
| **Owner** | Dom |
| **Implementer** | Coding agent (e.g. Claude Code) |
| **IaC** | AWS CDK v2, TypeScript |
| **Deliverable** | A deployable CDK app whose `cdk deploy` stands up the network + EC2 host and prints the exact commands to finish Hermes setup |

---

## 1. Objective

Provision a secure, low-cost, always-on AWS host for running the **Hermes Agent** (Nous Research). The implemented stack must deploy a new VPC, subnets, and a single EC2 instance with Hermes' dependencies pre-installed, then emit CloudFormation outputs that let the operator connect and finish configuration (OpenAI model provider + Telegram gateway) in a few commands.

The final mile — picking the OpenAI model and wiring Telegram — is intentionally **interactive** (it involves secrets and OAuth-style prompts) and is documented in the runbook (§9), driven by the stack outputs (§7).

## 2. Goals

- One `cdk deploy` brings up the full network + host.
- Host is reachable **without SSH, key pairs, or any inbound ports** — access is via AWS SSM Session Manager only.
- Hermes Agent and its OS prerequisites are installed automatically via user data, so the operator's only remaining work is interactive configuration.
- The stack outputs give the operator a copy-pasteable path to a running, Telegram-connected agent.

## 3. Non-goals (out of scope)

- GPU / local model inference (the model provider is hosted **OpenAI**, so a CPU instance is sufficient).
- NAT gateways (cost-driven decision — see §5).
- Secrets Manager / Parameter Store integration (the OpenAI key and Telegram token are entered interactively into the Hermes profile on the box).
- Multi-instance, autoscaling, or HA topologies.
- CI/CD pipeline for the stack.

## 4. Background (context for the implementer)

Hermes is an autonomous agent that runs as a long-lived process and reaches the operator over messaging platforms. Two relevant properties drive this design:

- **Telegram connectivity is outbound-only** (the gateway long-polls Telegram's API). No inbound ports are required, which is why an egress-only security group is sufficient and correct.
- **The gateway is a long-running process.** It must survive SSM session disconnects and reboots, so it runs as a systemd service (set up in the runbook).

## 5. Locked decisions (do not re-litigate)

- **Networking:** new VPC across **2 AZs**, **public subnets only**, **0 NAT gateways**. A `PRIVATE_ISOLATED` subnet is also defined but left empty (reserved for future RDS or a hardened host move; costs nothing while empty).
- **Why public + no NAT:** a NAT gateway is ~$32/mo before data. The instance is *not* exposed because the security group has **zero inbound rules**; outbound reaches the internet via a public IP. Security comes from the SG + SSM access + IMDSv2, not from subnet placement.
- **Access:** SSM Session Manager. No SSH, no key pair, no port 22.
- **AMI:** Amazon Linux 2023 (SSM agent is preinstalled).
- **Instance type:** `t3.large` default (CPU; hosted OpenAI model means no GPU needed). Must be overridable via a stack prop.
- **Hardening baseline:** IMDSv2 required, EBS encrypted (gp3), least-privilege IAM.

## 6. Functional requirements

### 6.1 Networking (`HermesVpc`)

| Property | Value |
|---|---|
| AZs | 2 (`maxAzs: 2`) |
| NAT gateways | `0` |
| CIDR | `10.42.0.0/16` |
| Subnet: `public` | `SubnetType.PUBLIC`, `cidrMask: 24` |
| Subnet: `private` | `SubnetType.PRIVATE_ISOLATED`, `cidrMask: 24` (reserved, unused) |

### 6.2 Security group (`HermesSg`)

- Attached to `HermesVpc`.
- `allowAllOutbound: true`.
- **No inbound rules.** Do not add ingress for SSH or anything else.
- Description: `Hermes agent host - egress only, no inbound`.

### 6.3 IAM role (`HermesInstanceRole`)

- Assumed by `ec2.amazonaws.com`.
- Managed policy: **`AmazonSSMManagedInstanceCore`** (and nothing more by default).
- Leave a clearly commented extension point for adding policies if Hermes is later granted AWS API access.

### 6.4 EC2 instance (`HermesHost`)

| Property | Value |
|---|---|
| Subnet placement | `SubnetType.PUBLIC` |
| Instance type | prop `instanceType` ?? `t3.large` |
| Machine image | `MachineImage.latestAmazonLinux2023()` |
| Security group | `HermesSg` |
| Role | `HermesInstanceRole` |
| `requireImdsv2` | `true` |
| `associatePublicIpAddress` | `true` (outbound without NAT) |
| Root volume | prop `volumeSizeGb` ?? `60` GB, gp3, **encrypted**, `deleteOnTermination: true`, device `/dev/xvda` |

**User data (Linux), must run on first boot:**

1. `set -euxo pipefail`
2. `dnf update -y`
3. `dnf install -y git curl tar gzip`
4. Create a non-root `hermes` user if absent.
5. Install Hermes as that user (non-fatal if it hiccups, so cloud-init still completes):
   ```bash
   su - hermes -c 'curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh | bash' || true
   ```

> Note: only the **install** is automated. `hermes model` and `hermes gateway setup` are interactive and are performed by the operator over SSM (§9).

### 6.5 Stack props

```ts
export interface HermesStackProps extends cdk.StackProps {
  readonly instanceType?: ec2.InstanceType; // default t3.large
  readonly volumeSizeGb?: number;            // default 60
}
```

Region/account come from `env` on the stack (e.g. `{ env: { region: 'us-east-1' } }` in `bin/`).

## 7. Required stack outputs (the "what I need" payload)

The stack **must** emit these `CfnOutput`s. They are the handoff into the runbook.

| Output key | Value |
|---|---|
| `InstanceId` | the EC2 instance ID |
| `Region` | the deployment region |
| `SsmConnectCommand` | `aws ssm start-session --target <instanceId>` |
| `QuickStart` | a multi-line string listing the three operator commands: connect via SSM, become the hermes user (`sudo su - hermes`), then `hermes model` and `hermes gateway setup` — see §9 |

## 8. Acceptance criteria

1. `cdk synth` succeeds with no errors and no unresolved tokens.
2. `cdk deploy` creates exactly one VPC (2 public + 2 isolated subnets across 2 AZs), one security group, one IAM role, one EC2 instance.
3. The security group has **zero inbound rules** and allows all egress.
4. The instance enforces IMDSv2 (`HttpTokens: required`) and has an **encrypted** gp3 root volume.
5. No SSH key pair is referenced anywhere in the template.
6. After deploy, running the `SsmConnectCommand` output opens a Session Manager shell on the instance (no inbound SG change needed).
7. On the instance, `sudo su - hermes` then `hermes --version` (or equivalent) confirms Hermes is installed by user data.
8. All four outputs in §7 are present in `cdk deploy` output and in the CloudFormation console.

## 9. Post-deploy runbook (operator steps, fast path)

This runs once after `cdk deploy`. It is driven by the §7 outputs.

### Step 0 — connect via SSM

**Local prerequisites** (one-time):
- AWS CLI configured with credentials that can call `ssm:StartSession`.
- **Session Manager plugin** installed locally. Without it `start-session`
  errors with `SessionManagerPlugin is not found`. On macOS:
  ```bash
  brew install --cask session-manager-plugin
  ```
- A default region set, **or** pass `--region` on every call. The stack
  defaults to `us-east-1`. Either set it once:
  ```bash
  aws configure set region us-east-1
  ```
  or pass it inline:
  ```bash
  aws ssm start-session --target <InstanceId> --region us-east-1
  ```

**Connect and switch to the agent user** (mind the spaces in `su - hermes` —
`-` is its own flag for "login shell"):

```bash
aws ssm start-session --target <InstanceId> --region us-east-1
sudo su - hermes
```

You'll land in `/home/hermes`. The Hermes installer ran during user data and
populated `~/.hermes/` (config, agent code, skills, node, uv). It also
dropped a wrapper at `~/.local/bin/hermes` and a PATH-extension into
`~/.bashrc`. On a **fresh** login shell PATH is correct automatically. If
you opened your shell before the installer finished (rare on a clean deploy,
but possible if you SSM'd in early), reload it:

```bash
source ~/.bashrc
hermes --version    # confirm CLI is on PATH
```

### Step 1 — model provider = OpenAI

```bash
hermes config set OPENAI_API_KEY sk-...   # your OpenAI key
hermes model                              # interactive: choose OpenAI, pick the model
```

- Pick a **current OpenAI model with ≥ 64,000 token context.** Hermes rejects
  smaller windows at startup. Use the `hermes model` interactive list rather
  than hardcoding a model name — model availability shifts.
- The key must match the provider you select.
- All config (including the key) persists in `~/.hermes/.env` on the box.
  This file is `chmod 600` and owned by `hermes`; it is **not** encrypted at
  rest beyond EBS encryption, and is **not** in Secrets Manager (explicitly
  out of scope, see §3).

### Step 2 — Telegram gateway

Get the two values you'll need on your phone:
- DM **@BotFather** → `/newbot` → follow prompts → copy the **bot token**
  (looks like `123456:ABC-DEF...`). Treat it like a password.
- DM **@userinfobot** → it replies with your **numeric Telegram user ID**
  (not your `@username`). You'll add this to the allowed-users list so only
  you can talk to the bot.

On the box:

```bash
hermes gateway setup     # interactive: choose Telegram, paste the bot token,
                         # add your numeric user ID to allowed users
hermes gateway start
```

Verify: open Telegram, DM your bot `/start`, then send a test message. You
should get a reply within a few seconds.

**Keep the allowed-users list tight.** It is the primary guard against
strangers (or scrapers that find your bot username) running up your OpenAI
bill. If you want to add a friend later, you add their numeric ID — not a
username.

### Step 3 — make the gateway persistent

`hermes gateway start` in a shell dies when the SSM session closes. Make it
a systemd service so it survives session disconnects and instance reboots.

If the Hermes installer offers a service-install command (check
`hermes gateway --help` or the upstream README), use that. Otherwise write a
unit by hand:

```bash
sudo tee /etc/systemd/system/hermes-gateway.service >/dev/null <<'UNIT'
[Unit]
Description=Hermes Telegram gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=hermes
WorkingDirectory=/home/hermes
ExecStart=/home/hermes/.local/bin/hermes gateway start
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

sudo systemctl daemon-reload
sudo systemctl enable --now hermes-gateway
sudo systemctl status hermes-gateway
```

Confirm by DMing the bot again, then closing your SSM session and DMing
again — it should still reply.

**Done.** The agent is reachable from any device via Telegram, backed by
OpenAI, on an instance with no inbound network exposure.

## 9a. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `aws ssm start-session ... You must specify a region.` | No default region set. Add `--region us-east-1` or `aws configure set region us-east-1`. |
| `SessionManagerPlugin is not found` | Install the plugin locally: `brew install --cask session-manager-plugin`. |
| `su: user hermes does not exist` right after SSM connect | User data hasn't completed (or errored). Run `sudo cloud-init status --long` and `sudo tail -80 /var/log/cloud-init-output.log`. The known failure mode is dnf's `curl-minimal` conflict — see §13. |
| `hermes: command not found` after `sudo su - hermes` | Your shell predates the installer's PATH change. `source ~/.bashrc` or open a new SSM session. The wrapper is `~/.local/bin/hermes`. |
| `cdk deploy` after editing user data doesn't change the host | User data only runs on first boot. The stack sets `userDataCausesReplacement: true`, so an edit + redeploy replaces the instance — but the deploy must actually detect a change in the rendered user-data. If the script is byte-identical to the previous deploy, nothing happens. |
| Bot doesn't reply on Telegram | Check `sudo systemctl status hermes-gateway` and `sudo journalctl -u hermes-gateway -n 100`. Most common: invalid OpenAI key, model with too-small context window, or your numeric user ID isn't in the allowed list. |

## 10. Cost estimate (rough, us-east-1, 24/7)

- `t3.large` on-demand: ~$60/mo
- 60 GB gp3: ~$5/mo
- No NAT gateway.
- **~$65/mo** for an always-on host, plus OpenAI API usage (variable — watch voice transcription, group chatter, and auxiliary model calls, which all route to OpenAI by default).

## 11. Security notes

- Defense rests on: no inbound rules, SSM-only access, IMDSv2 required, encrypted EBS, least-privilege IAM.
- Secrets (OpenAI key, Telegram token) live in `~/.hermes/.env` on the box. Acceptable given SSM-only access; a future hardening pass could move them to Secrets Manager (explicitly out of scope here).
- To raise the posture later: move `HermesHost` to the `private` subnet, set `natGateways: 1`, and drop `associatePublicIpAddress` — leave a code comment marking this path.

## 12. Suggested project layout

```
hermes-cdk/
  bin/hermes.ts          # instantiates HermesStack with env { region }
  lib/hermes-stack.ts    # the stack per §6
  cdk.json, package.json # from `cdk init app --language typescript`
```
Generate with `cdk init app --language typescript`, then implement `lib/hermes-stack.ts` and `bin/hermes.ts`. Requires `cdk bootstrap` once per account/region before first deploy. The operator also needs the AWS CLI **Session Manager plugin** installed locally for Step 0.

## 13. Operational notes from first deploy

Lessons that shaped the final implementation. Keep them in the user data and
the stack going forward — re-introducing any of these will reproduce a known
failure mode.

### 13.1 AL2023 ships `curl-minimal`, not `curl`

`dnf install -y curl` on a fresh AL2023 box fails with `curl-minimal
conflicts with curl`. With `set -e` in the user-data script, this aborts
**before** `useradd hermes` runs, leaving the box in a half-installed state
where `sudo su - hermes` errors with "user hermes does not exist".

**Fix encoded in the stack:** the user data does **not** install `curl` (the
`curl -fsSL ...` line in the installer works fine against `curl-minimal`),
and `dnf update -y` is run with `--allowerasing` so a future update that
wants to swap `curl-minimal` for `curl` can succeed.

### 13.2 Cloud-init only runs on first boot

Editing the user data and running `cdk deploy` updates the LaunchTemplate
but **does not** re-run the script on the existing instance — cloud-init
records first-boot completion and never re-executes scripts-user. Operators
who hit a user-data bug and "redeploy to fix" will find the box unchanged
unless the instance is replaced.

**Fix encoded in the stack:** `userDataCausesReplacement: true` on the EC2
instance. Any change to the rendered user-data script now triggers full
instance replacement on the next deploy. Cost: the operator re-runs the
runbook (cheap, since pre-runbook the box is stateless). Benefit: edits
actually take effect.

### 13.3 The installer is `git`-based; the binary is a wrapper

`~/.hermes/.install_method` reports `git`. The CLI is **not** at
`~/.hermes/bin/` (that directory holds `uv` and `uvx`, the Python package
manager). The actual command is a wrapper at `~/.local/bin/hermes` that
shells out via `uv`. The installer also extends PATH via a snippet in
`~/.bashrc`.

**Operator consequence:** a shell that was opened **before** the installer
finished writing `.bashrc` will not see `hermes` on PATH. `source ~/.bashrc`
fixes it; a fresh `sudo su - hermes` login also works. This is documented in
§9 Step 0.

### 13.4 SSM CLI needs a region

`aws ssm start-session --target i-...` with no default region errors. The
stack deploys to `us-east-1`; operators must either configure that as their
default or pass `--region us-east-1` explicitly. Reflected in §7's
`SsmConnectCommand` output, which embeds the region-aware command.

### 13.5 `sudo su - hermes` vs `sudo su -hermes`

Missing the space between `-` and `hermes` makes `su` parse `hermes` as
bundled short flags and print its usage. Not a stack bug — operator
gotcha. Called out in §9.
