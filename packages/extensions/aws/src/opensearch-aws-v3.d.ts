declare module '@opensearch-project/opensearch/aws-v3' {
  export interface AwsSigv4SignerOptions {
    readonly region: string;
    readonly service?: 'es' | 'aoss';
    readonly getCredentials?: () => Promise<{
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken?: string;
    }>;
  }

  export interface AwsSigv4SignerResponse {
    readonly Connection: unknown;
    readonly Transport: unknown;
  }

  export function AwsSigv4Signer(options: AwsSigv4SignerOptions): AwsSigv4SignerResponse;
}
