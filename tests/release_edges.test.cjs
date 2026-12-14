const assert=require('node:assert/strict');
const test=require('node:test');
const zlib=require('node:zlib');
const {validateSprite}=require('../package/lib/atlas.cjs');
const {crc32}=require('../package/lib/zip.cjs');
const {fetchBytes}=require('../package/lib/transport.cjs');
const redirect=location=>({status:302,headers:{location}});
test('production transport follows only the approved hosts; rejects cross-site, retired and looping redirects',async()=>{
  const origin='https://codex-pets.net/api/pets/guga/download',dest='https://codex-pets.net/api/pets/guga/download?sig=2'; const seen=[];
  const b=await fetchBytes(async r=>{seen.push(r.url);assert.equal(r.redirect,'manual');return seen.length===1?redirect(dest):{status:200,bodyBase64:'YQ=='};},origin,1);
  assert.deepEqual(seen,[origin,dest]);assert.equal(b.toString(),'a');
  let calls=0;await assert.rejects(fetchBytes(async()=>{calls++;return redirect('https://petdex.dev/other');},origin,1),/Unapproved/);assert.equal(calls,1);
  await assert.rejects(fetchBytes(async()=>{calls++;return redirect('https://codex-pet.org/other');},origin,1),/Unapproved/);
  await assert.rejects(fetchBytes(async()=>redirect(origin),origin,1),/Too many/);
  await assert.rejects(fetchBytes(async()=>({status:200,bodyBase64:'YWJj'}),origin,1),/too large/i);
  // The retired Codex hosts and every other origin are refused before net.fetch is called.
  await assert.rejects(fetchBytes(async()=>({status:200,bodyBase64:'YQ=='}),'https://codex-pet.org/api/pets/guga',1),/Unapproved/);
  await assert.rejects(fetchBytes(async()=>({status:200,bodyBase64:'YQ=='}),'https://assets.codex-pet.org/pet',1),/Unapproved/);
  await assert.rejects(fetchBytes(async()=>({status:200,bodyBase64:'YQ=='}),'http://codex-pets.net/x',1),/Unapproved/);
});
test('WebP inner dimensions must match VP8X canvas',()=>{
  const x=Buffer.alloc(18);x.write('VP8X');x.writeUInt32LE(10,4);x.writeUIntLE(1535,12,3);x.writeUIntLE(1871,15,3);
  const inner=Buffer.alloc(16);inner.write('VP8L');inner.writeUInt32LE(8,4);inner[8]=47;inner.writeUInt32LE(0,9);
  const header=Buffer.alloc(12);header.write('RIFF');header.writeUInt32LE(4+x.length+inner.length,4);header.write('WEBP',8);
  assert.throws(()=>validateSprite(Buffer.concat([header,x,inner])),/differs from canvas/);
});
test('16-bit RGBA validation is bounded by declared atlas geometry, not an 8-bit limit',()=>{
  function chunk(type,data){const pre=Buffer.alloc(8),post=Buffer.alloc(4);pre.writeUInt32BE(data.length);pre.write(type,4);post.writeUInt32BE(crc32(Buffer.concat([pre.subarray(4),data])));return Buffer.concat([pre,data,post]);}
  const h=Buffer.alloc(13);h.writeUInt32BE(1536);h.writeUInt32BE(2288,4);h[8]=16;h[9]=6;
  const png=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',h),chunk('IDAT',zlib.deflateSync(Buffer.alloc(2288*(1536*8+1)))),chunk('IEND',Buffer.alloc(0))]);
  assert.deepEqual(validateSprite(png),{width:1536,height:2288,mime:'image/png'});
});
