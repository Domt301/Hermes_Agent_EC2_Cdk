import * as cdk from 'aws-cdk-lib/core';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export interface HermesStackProps extends cdk.StackProps {
  readonly instanceType?: ec2.InstanceType;
  readonly volumeSizeGb?: number;
}

export class HermesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: HermesStackProps = {}) {
    super(scope, id, props);

    const instanceType =
      props.instanceType ??
      ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.LARGE);
    const volumeSizeGb = props.volumeSizeGb ?? 60;

    // 6.1 Networking — public subnets only, no NAT. The isolated subnet is
    // reserved for a future RDS or a hardened host move; it costs nothing while empty.
    // To harden later: move HermesHost into `private`, set `natGateways: 1`,
    // and drop associatePublicIpAddress on the instance.
    const vpc = new ec2.Vpc(this, 'HermesVpc', {
      maxAzs: 2,
      natGateways: 0,
      ipAddresses: ec2.IpAddresses.cidr('10.42.0.0/16'),
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    // 6.2 Security group — egress only, zero inbound rules.
    const sg = new ec2.SecurityGroup(this, 'HermesSg', {
      vpc,
      allowAllOutbound: true,
      description: 'Hermes agent host - egress only, no inbound',
    });

    // 6.3 IAM role — SSM Session Manager access only by default.
    const role = new iam.Role(this, 'HermesInstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });
    // Extension point: attach additional policies here if Hermes is later
    // granted AWS API access (S3, Bedrock, etc).

    // First-boot user data: install OS prereqs + run the Hermes installer as
    // a non-root user. `|| true` keeps cloud-init green even if the installer
    // hiccups — the operator can re-run it interactively over SSM.
    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -euxo pipefail',
      // AL2023 ships curl-minimal; installing the full `curl` package fails
      // with a conflict unless --allowerasing is passed. curl-minimal is
      // sufficient for the installer's `curl -fsSL ...` call, so we just
      // skip swapping it.
      'dnf update -y --allowerasing',
      'dnf install -y git tar gzip',
      'id hermes >/dev/null 2>&1 || useradd -m -s /bin/bash hermes',
      "su - hermes -c 'curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh | bash' || true",
    );

    // 6.4 EC2 instance.
    const instance = new ec2.Instance(this, 'HermesHost', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      instanceType,
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      securityGroup: sg,
      role,
      requireImdsv2: true,
      associatePublicIpAddress: true,
      userData,
      // User data only runs on first boot. Without this, editing the script
      // updates the launch template but leaves the running instance untouched
      // and the new commands never execute.
      userDataCausesReplacement: true,
      blockDevices: [
        {
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(volumeSizeGb, {
            encrypted: true,
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            deleteOnTermination: true,
          }),
        },
      ],
    });

    // 7. Outputs — the handoff into the runbook.
    new cdk.CfnOutput(this, 'InstanceId', {
      value: instance.instanceId,
    });
    new cdk.CfnOutput(this, 'Region', {
      value: this.region,
    });
    new cdk.CfnOutput(this, 'SsmConnectCommand', {
      value: `aws ssm start-session --target ${instance.instanceId}`,
    });
    new cdk.CfnOutput(this, 'QuickStart', {
      value: [
        `aws ssm start-session --target ${instance.instanceId}`,
        'sudo su - hermes',
        'hermes model            # pick OpenAI + a model with >=64k context',
        'hermes gateway setup    # paste Telegram bot token, add your numeric user ID',
        'hermes gateway start    # then make it persistent via systemd (see runbook)',
      ].join('\n'),
    });
  }
}
