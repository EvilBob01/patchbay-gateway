/**
 * Patchbay: the transfer root under the gateway. The gateway makes a private
 * folder and sets PATCHBAY_SSH_TRANSFER_ROOT; that wins over
 * `defaults.transferRoot`, and a config reload does not change it. With
 * PATCHBAY_SSH_HOST set and no root, the gateway has none (a Windows gateway),
 * and sftp-upload-file and sftp-download-file are not offered. Without the
 * gateway, the config decides, as upstream.
 */
export interface TransferRootChoice {
  transferRoot: string | undefined;
  /** Set by the gateway: config reloads leave it alone, and without one the file tools are not offered. */
  fixedByGateway: boolean;
}

export function transferRootFor(configured: string | undefined, env: NodeJS.ProcessEnv = process.env): TransferRootChoice {
  const root = env.PATCHBAY_SSH_TRANSFER_ROOT?.trim();
  if (root) return { transferRoot: root, fixedByGateway: true };
  if (env.PATCHBAY_SSH_HOST?.trim()) return { transferRoot: undefined, fixedByGateway: true };
  return { transferRoot: configured, fixedByGateway: false };
}

/** The gateway's largest file: MAX_FILE_BYTES in its src/transferFolder.ts, which holds room for one download of this size. */
export const GATEWAY_MAX_FILE_BYTES = 268_435_456;

/** The largest file the two file tools move: the profile's limit, and under the gateway never more than the gateway's. */
export function fileTransferLimit(ctx: { fixedByGateway?: boolean }, profileLimit: number): number {
  return ctx.fixedByGateway ? Math.min(profileLimit, GATEWAY_MAX_FILE_BYTES) : profileLimit;
}

/**
 * Under the gateway, the two file tools say what `localPath` is there: a file name in
 * the caller's own transfer folder. Without the gateway, upstream's words stand.
 */
export const GATEWAY_FILE_TOOL_TEXT = {
  'sftp-upload-file': {
    description: 'Upload a file from your transfer folder on the gateway to the remote host over SFTP, streaming it without passing the contents through model context. '
      + 'localPath is a file name in that folder, not a path on your own computer: to send a file from your computer, first get an upload link with the gateway\'s transfer_link tool and upload the file to it. '
      + 'Use this for binary or large files; use sftp-upload for short text you already have.',
    localPath: 'File name in your transfer folder on the gateway, such as build.tar.gz or logs/app.log',
  },
  'sftp-download-file': {
    description: 'Download a remote file over SFTP into your transfer folder on the gateway, streaming it without passing the contents through model context. '
      + 'localPath is a file name in that folder; to get the file onto your own computer afterwards, get a download link with the gateway\'s transfer_link tool. '
      + 'Use this for binary or large files; use sftp-download when you need to read the contents.',
    localPath: 'File name in your transfer folder on the gateway, such as build.tar.gz or logs/app.log',
  },
} as const;
