<img width="1376" height="683" alt="Screenshot 2026-06-02 at 9 00 40 PM" src="https://github.com/user-attachments/assets/d875915a-d229-4c66-93f0-2b9125c60420" />


# Hermes Agent on AWS (CDK)

A minimal AWS CDK app that stands up an always-on EC2 host running the
[Hermes Agent](https://github.com/NousResearch/hermes-agent) (Nous Research),
backed by hosted OpenAI and reachable over Telegram. One `cdk deploy` brings
up the network and the host; the operator finishes the OpenAI + Telegram
wiring interactively over SSM.

The full design contract lives in [`prd.md`](./prd.md). This README is the
operator's guide.

## What's in the stack

| Resource | Why |
|---|---|
| VPC (`10.42.0.0/16`, 2 AZs) | Isolation; 2 AZs satisfies CDK constraints even though we only use one. |
| 2 public subnets (`/24` each) | Where the host lives. |
| 2 isolated subnets (`/24` each, empty) | Reserved for future RDS or a hardened-host move. Cost nothing while empty. |
| 0 NAT gateways | Saves ~$32/mo. Host has a public IP for egress; security comes from the SG + SSM + IMDSv2. |
| Security group | **Zero inbound rules**, all egress allowed. |
| IAM role | `AmazonSSMManagedInstanceCore` only. No other permissions by default. |
| EC2 instance (`t3.large`, AL2023) | CPU only — OpenAI is hosted, no GPU needed. IMDSv2 required, encrypted gp3 root, no SSH key pair. |
| User data | Installs OS prereqs, creates the `hermes` user, runs the upstream installer. |

**Cost:** ~$65/mo (host + EBS), plus OpenAI usage.

## Prerequisites

- AWS account + credentials with permission to run CloudFormation, EC2, IAM,
  and SSM in your target region.
- Node 18+ and the AWS CDK CLI (`npm i -g aws-cdk` or use `npx cdk`).
- The AWS CLI **Session Manager plugin** installed locally — without it,
  `aws ssm start-session` fails. On macOS:
  ```bash
  brew install --cask session-manager-plugin
  ```
- One-time per account/region: `cdk bootstrap aws://<account>/us-east-1`.

## Deploy

```bash
npm install
npx cdk synth          # sanity check
npx cdk deploy
```

The deploy emits four outputs:

| Output | What it is |
|---|---|
| `InstanceId` | The EC2 instance ID. |
| `Region` | The region you deployed into (defaults to `us-east-1`). |
| `SsmConnectCommand` | Copy-pasteable `aws ssm start-session ...` command. |
| `QuickStart` | The three operator commands in order. |

## Finish setup (post-deploy runbook)

See [`prd.md` §9](./prd.md#9-post-deploy-runbook-operator-steps-fast-path) for
the full, detailed runbook including the gotchas. Short version:

```bash
aws ssm start-session --target <InstanceId> --region us-east-1
sudo su - hermes
source ~/.bashrc                                    # pick up installer's PATH
hermes config set OPENAI_API_KEY sk-...
hermes model                                        # choose an OpenAI model w/ >=64k context
hermes gateway setup                                # paste Telegram bot token, add your numeric user ID
hermes gateway start
```

Then make `hermes gateway` a systemd service so it survives reboots and SSM
disconnects (see PRD §9 step 3).

## Common operations

```bash
npx cdk diff                  # see what would change
npx cdk deploy                # apply changes (note: user data edits now replace the instance)
npx cdk destroy               # tear it all down
```

**Heads-up on user-data edits:** the stack sets `userDataCausesReplacement: true`,
so changing the user-data script triggers EC2 instance replacement on the next
deploy. The host is stateless before Hermes is configured (config and the
OpenAI key live in `~/.hermes/.env` on the box), so a replacement after
first-run setup means you'll re-run the runbook. Don't edit user data after
the agent is configured unless you mean it.

## Customizing

`HermesStack` accepts two optional props:

```ts
new HermesStack(app, 'HermesStack', {
  env: { region: 'us-east-1' },
  instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MEDIUM),
  volumeSizeGb: 100,
});
```

Defaults: `t3.large` / 60 GB.

## Project layout

```
bin/hermes.ts          # CDK app entry — instantiates HermesStack
lib/hermes-stack.ts    # The stack: VPC + SG + role + EC2 + outputs
test/hermes.test.ts    # (stub)
cdk.json               # CDK app config + feature flags
prd.md                 # Design contract and detailed runbook
```
