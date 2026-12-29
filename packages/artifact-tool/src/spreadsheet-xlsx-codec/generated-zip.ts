/** ExcelJS stamps ZIP headers with wall-clock time; normalize package metadata only. */
export function normalizeGeneratedZip(input: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minimumEocdBytes = 22;
  if (bytes.byteLength < minimumEocdBytes) {
    throw new Error("Generated XLSX ZIP has no end-of-central-directory record");
  }
  const firstCandidate = Math.max(0, bytes.byteLength - 65_557);
  let eocdOffset = -1;
  for (let offset = bytes.byteLength - minimumEocdBytes; offset >= firstCandidate; offset -= 1) {
    if (
      view.getUint32(offset, true) === 0x06054b50 &&
      offset + minimumEocdBytes + view.getUint16(offset + 20, true) === bytes.byteLength
    ) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Generated XLSX ZIP has an invalid end-of-central-directory record");
  }
  const disk = view.getUint16(eocdOffset + 4, true);
  const centralDisk = view.getUint16(eocdOffset + 6, true);
  const diskEntries = view.getUint16(eocdOffset + 8, true);
  const entries = view.getUint16(eocdOffset + 10, true);
  const centralBytes = view.getUint32(eocdOffset + 12, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  if (
    disk !== 0 ||
    centralDisk !== 0 ||
    diskEntries !== entries ||
    entries === 0xffff ||
    centralBytes === 0xffff_ffff ||
    centralOffset === 0xffff_ffff ||
    centralOffset + centralBytes !== eocdOffset
  ) {
    throw new Error("Generated XLSX ZIP uses an unsupported central-directory layout");
  }
  let offset = centralOffset;
  for (let index = 0; index < entries; index += 1) {
    if (offset + 46 > eocdOffset || view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error("Generated XLSX ZIP central directory is malformed");
    }
    const nameBytes = view.getUint16(offset + 28, true);
    const extraBytes = view.getUint16(offset + 30, true);
    const commentBytes = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const nextOffset = offset + 46 + nameBytes + extraBytes + commentBytes;
    if (
      nextOffset > eocdOffset ||
      localOffset + 30 > centralOffset ||
      view.getUint32(localOffset, true) !== 0x04034b50
    ) {
      throw new Error("Generated XLSX ZIP entry offsets are malformed");
    }
    const localNameBytes = view.getUint16(localOffset + 26, true);
    const localExtraBytes = view.getUint16(localOffset + 28, true);
    const localExtraOffset = localOffset + 30 + localNameBytes;
    if (localExtraOffset + localExtraBytes > centralOffset) {
      throw new Error("Generated XLSX ZIP local metadata is malformed");
    }
    // Portable DOS 1980-01-01 00:00. File bytes and CRCs are untouched.
    view.setUint16(offset + 12, 0, true);
    view.setUint16(offset + 14, 0x21, true);
    view.setUint16(localOffset + 10, 0, true);
    view.setUint16(localOffset + 12, 0x21, true);
    normalizeZipTimestampExtras(view, offset + 46 + nameBytes, extraBytes);
    normalizeZipTimestampExtras(view, localExtraOffset, localExtraBytes);
    offset = nextOffset;
  }
  if (offset !== eocdOffset) {
    throw new Error("Generated XLSX ZIP central-directory size is inconsistent");
  }
  return bytes;
}

function normalizeZipTimestampExtras(view: DataView, start: number, length: number): void {
  const end = start + length;
  let offset = start;
  while (offset < end) {
    if (offset + 4 > end) throw new Error("Generated XLSX ZIP extra field is malformed");
    const kind = view.getUint16(offset, true);
    const fieldBytes = view.getUint16(offset + 2, true);
    const dataStart = offset + 4;
    const dataEnd = dataStart + fieldBytes;
    if (dataEnd > end) throw new Error("Generated XLSX ZIP extra field is malformed");
    if (kind === 0x5455 && fieldBytes > 0) {
      const flags = view.getUint8(dataStart);
      let timestampOffset = dataStart + 1;
      for (const flag of [1, 2, 4]) {
        if ((flags & flag) === 0) continue;
        if (timestampOffset + 4 > dataEnd) {
          throw new Error("Generated XLSX ZIP timestamp field is malformed");
        }
        view.setUint32(timestampOffset, 315_532_800, true);
        timestampOffset += 4;
      }
    }
    offset = dataEnd;
  }
}
