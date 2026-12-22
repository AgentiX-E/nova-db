import {
  DEFAULT_AWS_CREDENTIALS,
  awsCredentialDescriptor,
  parseAwsCredentialsUpdate,
  type AwsCredentialsConfig,
} from './credentials.ts';

export interface AwsHttpContext {
  readonly tenant: string;
  readonly body: unknown;
}

export interface AwsHttpReply {
  readonly status: number;
  readonly results: unknown;
  readonly applied: number;
}

export interface AwsGatewayHost {
  add(method: string, pattern: string, handler: (ctx: AwsHttpContext) => AwsHttpReply): void;
  lsn(): number;
}

export interface AwsGateway {
  readonly capability: 'aws';
  readonly connectors: readonly string[];
  register(host: AwsGatewayHost): void;
}

export function createAwsGateway(): AwsGateway {
  let credentials: AwsCredentialsConfig = DEFAULT_AWS_CREDENTIALS;
  return {
    capability: 'aws',
    connectors: ['sqs', 'aurora', 'opensearch', 'dynamodb', 'cloudwatch-logs', 'cloudwatch-metrics', 'kinesis', 'sns', 's3'],
    register(host: AwsGatewayHost): void {
      host.add('GET', '/admin/aws/credentials', () => ({
        status: 200,
        results: awsCredentialDescriptor(credentials),
        applied: host.lsn(),
      }));
      host.add('POST', '/admin/aws/credentials', (ctx) => {
        credentials = parseAwsCredentialsUpdate(ctx.body);
        return { status: 200, results: awsCredentialDescriptor(credentials), applied: host.lsn() };
      });
    },
  };
}
