// Binary envelope for large local projects only. Keep raw bytes out of JSON strings.
const magic = 'FSPB0001';
const maxHeader = 32 * 1024 * 1024;
export const bundleThreshold = 256 * 1024 * 1024;

function mapAssets(assets, convert) {
  if (!assets || !assets.media || typeof assets.media !== 'object' || Array.isArray(assets.media))
    throw Error('Invalid FSP asset table');
  const model = assets.model == null ? null : convert(assets.model);
  const media = Object.fromEntries(Object.entries(assets.media).map(([k,v])=>[k,convert(v)]));
  return {model,media};
}

export function pack(snapshot, assets) {
  const parts = [];
  const table = mapAssets(assets, entry => {
    if (!(entry.data instanceof Blob)) throw Error('Missing FSP asset');
    parts.push(entry.data);
    return {...entry,data:entry.data.size};
  });
  const json = new TextEncoder().encode(JSON.stringify({...snapshot,assets:table}));
  if (json.length > maxHeader) throw Error('FSP metadata too large');
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0,json.length,true);
  return new Blob([magic,size,json,...parts],{type:'application/octet-stream'});
}

export async function unpack(blob) {
  const prefix = await blob.slice(0,12).arrayBuffer();
  const tag = new TextDecoder().decode(prefix.slice(0,8));
  if (!tag.startsWith('FSPB')) return null;
  if (tag !== magic || prefix.byteLength !== 12) throw Error('Unsupported or incomplete FSP bundle');
  const size = new DataView(prefix).getUint32(8,true);
  let offset = 12 + size;
  if (size > maxHeader || offset > blob.size) throw Error('Invalid FSP header length');
  const snapshot = JSON.parse(await blob.slice(12,offset).text());
  snapshot.assets = mapAssets(snapshot.assets, entry => {
    const length = entry.data;
    if (!Number.isSafeInteger(length) || length < 0 || length > blob.size-offset)
      throw Error('Invalid FSP asset length');
    const data = blob.slice(offset,offset+length,entry.type || '');
    offset += length;
    return {...entry,data};
  });
  if (offset !== blob.size) throw Error('Unexpected FSP trailing bytes');
  return snapshot;
}
