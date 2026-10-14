import { describe, expect, it, vi } from 'vitest';
import { withTransferLock } from '../../services/transfer-lock';

describe('transfer locks', () => {
  it('serializes storage writes across callers and releases after a failed write', async () => {
    let release!: () => void;
    const first = withTransferLock(
      'storage-test',
      () =>
        new Promise<void>((done) => {
          release = done;
        }),
      true
    );
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const write = vi.fn(async () => {});
    const second = withTransferLock('storage-test', write, true);
    await Promise.resolve();
    expect(write).not.toHaveBeenCalled();
    release();
    await Promise.all([first, second]);
    expect(write).toHaveBeenCalledTimes(1);
    await expect(
      withTransferLock(
        'storage-test',
        async () => {
          throw new Error('write failed');
        },
        true
      )
    ).rejects.toThrow('write failed');
    await withTransferLock('storage-test', write, true);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('uses browser locks for cross-window execution and storage coordination', async () => {
    const request = vi.fn(async (_name, options, callback) => callback(options.ifAvailable ? null : {}));
    vi.stubGlobal('navigator', { locks: { request } });
    try {
      const payment = vi.fn(async () => 'hash');
      await expect(withTransferLock('execution-test', payment)).rejects.toThrow('already being confirmed');
      expect(payment).not.toHaveBeenCalled();
      expect(await withTransferLock('storage-test', payment, true)).toBe('hash');
      expect(request).toHaveBeenCalledWith('execution-test', { ifAvailable: true }, expect.any(Function));
      expect(request).toHaveBeenCalledWith('storage-test', { ifAvailable: false }, expect.any(Function));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
