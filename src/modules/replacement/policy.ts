import { BadRequestException } from '@nestjs/common';

export function eligible(delivered: Date | null, now = Date.now()) {
  if (!delivered) return false;
  const elapsed = now - delivered.getTime();
  return elapsed >= 0 && elapsed < 72 * 3600000;
}

export function evidence(files: { buffer: Buffer }[]) {
  let photos = 0,
    videos = 0;
  const result = files.map(({ buffer: content }) => {
    const signature = content.toString('ascii', 4, 8);
    const mime =
      content.subarray(0, 3).toString('hex') === 'ffd8ff'
        ? 'image/jpeg'
        : content.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
          ? 'image/png'
          : content.toString('ascii', 0, 4) === 'RIFF' &&
              content.toString('ascii', 8, 12) === 'WEBP'
            ? 'image/webp'
            : signature === 'ftyp' &&
                /^(isom|iso[2-9]|mp4[12]|avc1|M4V |qt {2})$/.test(
                  content.toString('ascii', 8, 12),
                )
              ? content.toString('ascii', 8, 12) === 'qt  '
                ? 'video/quicktime'
                : 'video/mp4'
              : null;
    if (!mime) throw new BadRequestException('Unsupported evidence file');
    if (mime.startsWith('image')) {
      photos++;
      if (content.length > 5 * 1024 ** 2)
        throw new BadRequestException('Maximum photo size is 5 MB');
    } else videos++;
    return { mime, content: new Uint8Array(content) };
  });
  if (!photos || photos > 5 || videos > 1)
    throw new BadRequestException('Include 1–5 photos and at most one video');
  return result;
}
