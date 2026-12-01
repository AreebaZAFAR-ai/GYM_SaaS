import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { afterAll, describe, expect, it } from 'vitest';
import { CloudinaryBackend, type FetchLike, FileStore, LocalDiskBackend, S3Backend, type S3Like } from '../src/files/file-store';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

/** In-memory stand-in for an S3-compatible bucket (no network). */
function fakeBucket() {
  const objects = new Map<string, { body: Buffer; type?: string }>();
  const calls: unknown[] = [];
  const client: S3Like = {
    async send(command) {
      calls.push(command);
      if (command instanceof PutObjectCommand) {
        const { Key, Body, ContentType, IfNoneMatch } = command.input;
        if (IfNoneMatch === '*' && objects.has(Key!)) throw Object.assign(new Error('exists'), { name: 'PreconditionFailed' });
        objects.set(Key!, { body: Body as Buffer, type: ContentType });
        return {};
      }
      const found = objects.get((command as GetObjectCommand).input.Key!);
      if (!found) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
      return { Body: { transformToByteArray: async () => new Uint8Array(found.body) } };
    },
  };
  return { client, objects, calls };
}

describe('§8 file storage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gym-files-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('S3-compatible bucket: private objects with the image type, never overwritten, missing keys read as null', async () => {
    const bucket = fakeBucket();
    const store = FileStore.with(new S3Backend(bucket.client, 'gym-proofs'));
    await store.save('proofs/ironhouse/a1.png', PNG);
    expect(bucket.objects.get('proofs/ironhouse/a1.png')).toMatchObject({ type: 'image/png' });
    expect((bucket.calls[0] as PutObjectCommand).input).toMatchObject({ Bucket: 'gym-proofs', IfNoneMatch: '*' });
    expect((bucket.calls[0] as PutObjectCommand).input).not.toHaveProperty('ACL');
    await expect(store.save('proofs/ironhouse/a1.png', PNG)).rejects.toThrow();
    expect(await store.read('proofs/ironhouse/a1.png')).toEqual({ data: PNG, contentType: 'image/png' });
    expect(await store.read('proofs/ironhouse/none.png')).toBeNull();
  });

  it('Cloudinary: private signed uploads, never overwritten, signed downloads, missing keys read as null', async () => {
    const config = { cloudName: 'demo', apiKey: '1234', apiSecret: 'shh', folder: 'gym' };
    const assets = new Map<string, Buffer>();
    const calls: { url: string; params: Record<string, string> }[] = [];
    const verify = (p: Record<string, string>) => {
      const { signature, api_key, file: _file, ...rest } = p;
      const toSign = Object.keys(rest).sort().map((k) => `${k}=${rest[k]}`).join('&');
      expect(api_key).toBe('1234');
      expect(signature).toBe(createHash('sha1').update(toSign + 'shh').digest('hex'));
    };
    const fetchFn: FetchLike = async (url, init) => {
      if (init?.method === 'POST') {
        const form = init.body!;
        const params = Object.fromEntries([...form.entries()].filter(([, v]) => typeof v === 'string')) as Record<string, string>;
        calls.push({ url, params });
        verify(params);
        if (assets.has(params.public_id)) return Response.json({ existing: true });
        assets.set(params.public_id, Buffer.from(await (form.get('file') as Blob).arrayBuffer()));
        return Response.json({ existing: false });
      }
      const params = Object.fromEntries(new URL(url).searchParams);
      calls.push({ url, params });
      verify(params);
      const found = assets.get(params.public_id);
      return found ? new Response(new Uint8Array(found)) : new Response('', { status: 404 });
    };
    const store = FileStore.with(new CloudinaryBackend(config, fetchFn));
    await store.save('proofs/ironhouse/c1.png', PNG);
    expect(calls[0].url).toBe('https://api.cloudinary.com/v1_1/demo/image/upload');
    expect(calls[0].params).toMatchObject({ public_id: 'gym/proofs/ironhouse/c1', type: 'authenticated', overwrite: 'false' });
    await expect(store.save('proofs/ironhouse/c1.png', PNG)).rejects.toThrow();
    expect(await store.read('proofs/ironhouse/c1.png')).toEqual({ data: PNG, contentType: 'image/png' });
    expect(calls[2].params).toMatchObject({ public_id: 'gym/proofs/ironhouse/c1', format: 'png', type: 'authenticated' });
    expect(await store.read('proofs/ironhouse/none.png')).toBeNull();
  });

  it('local disk (development): same behaviour', async () => {
    const store = FileStore.with(new LocalDiskBackend(dir));
    await store.save('proofs/ironhouse/b1.png', PNG);
    await expect(store.save('proofs/ironhouse/b1.png', PNG)).rejects.toThrow();
    expect(await store.read('proofs/ironhouse/b1.png')).toEqual({ data: PNG, contentType: 'image/png' });
  });

  it('refuses keys that are not image paths or try to leave the store', async () => {
    const store = FileStore.with(new S3Backend(fakeBucket().client, 'b'));
    await expect(store.save('../etc/passwd.png', PNG)).rejects.toThrow('Invalid file key');
    await expect(store.save('proofs/x/file.exe', PNG)).rejects.toThrow('Invalid file key');
    expect(await store.read('proofs/../../x.png')).toBeNull();
  });
});
