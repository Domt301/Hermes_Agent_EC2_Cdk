#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib/core';
import { HermesStack } from '../lib/hermes-stack';

const app = new cdk.App();

new HermesStack(app, 'HermesStack', {
  env: { region: 'us-east-1' },
});
