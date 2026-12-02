import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {dirname,join} from 'node:path';
import {selectBestTrack} from '../functions/_lib/music-match.js';

const apply=process.argv.includes('--apply');
const root=join(dirname(fileURLToPath(import.meta.url)),'..');
const wrangler=join(root,'node_modules','wrangler','bin','wrangler.js');
const namespace='e601d8a7dc07430fbfdd38b225edaba5';
const snapshotKey='top-global:public:v1';
const endpoint='https://moovibe.pages.dev/api/top-global';
const quote=value=>`'${String(value).replaceAll("'","''")}'`;
const artwork=async track=>{
  if(/^https:\/\/(?:[^/]*\.mzstatic\.com\/|(?:i\.scdn\.co|image-cdn-ak\.spotifycdn\.com)\/image\/)/i.test(track.cover||''))return track.cover;
  for(const country of ['US','BR','GB','CA','AU']){
    const url=new URL('https://itunes.apple.com/search');
    url.searchParams.set('term',`${track.title} ${track.artist}`);url.searchParams.set('entity','song');
    url.searchParams.set('limit','50');url.searchParams.set('country',country);
    const response=await fetch(url,{signal:AbortSignal.timeout(10000)});if(!response.ok)continue;
    const data=await response.json();
    const best=selectBestTrack(track,(data.results||[]).map(item=>({...item,title:item.trackName,artist:item.artistName,album:item.collectionName,duration:item.trackTimeMillis?item.trackTimeMillis/1000:null})));
    const cover=String(best?.artworkUrl100||'').replace(/\d+x\d+bb(?=\.[a-z]+(?:\?|$))/i,'600x600bb');
    if(/^https:\/\/[^/]*\.mzstatic\.com\//i.test(cover))return cover;
  }
  const spotify=await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${track.spotify_id}`)}`,{signal:AbortSignal.timeout(10000)}).then(r=>r.ok?r.json():null).catch(()=>null);
  return /^https:\/\/(?:i\.scdn\.co\/image|image-cdn-ak\.spotifycdn\.com\/image)\/[a-f\d]{40}$/i.test(spotify?.thumbnail_url||'')?spotify.thumbnail_url:null;
};
const enrich=async tracks=>{
  const result=[];for(let offset=0;offset<tracks.length;offset+=5)result.push(...await Promise.all(tracks.slice(offset,offset+5).map(async track=>({...track,cover:await artwork(track).catch(()=>null)}))));
  return result;
};

const current=await fetch(endpoint,{headers:{'cache-control':'no-cache'}}).then(response=>{
  if(!response.ok)throw Error(`ranking HTTP ${response.status}`);
  return response.json();
});
if(!Array.isArray(current?.tracks)||current.tracks.length!==50)throw Error('expected current 50-track snapshot');

const tracks=await enrich(current.tracks);
const matched=tracks.filter(track=>track.cover).length;
console.log(JSON.stringify({tracks:tracks.length,matched,missing:tracks.length-matched,apply}));
if(!apply)process.exit(0);
if(matched<40)throw Error(`unsafe artwork coverage: ${matched}/50`);

const statements=tracks.filter(track=>track.cover).map(track=>
  `UPDATE top_global_tracks SET cover=${quote(track.cover)} WHERE spotify_id=${quote(track.spotify_id)} AND position=${Number(track.position)}`
);
const d1=spawnSync(process.execPath,[wrangler,'d1','execute','moovibe-library','--remote','--yes','--command',statements.join(';')],{cwd:root,encoding:'utf8'});
if(d1.status!==0)throw Error(`D1 update failed: ${d1.stderr||d1.stdout}`);

const snapshot=JSON.stringify({...current,tracks});
const kv=spawnSync(process.execPath,[wrangler,'kv','key','put',snapshotKey,snapshot,'--namespace-id',namespace,'--remote'],{cwd:root,encoding:'utf8'});
if(kv.status!==0)throw Error(`KV publish failed: ${kv.stderr||kv.stdout}`);
console.log(JSON.stringify({published:true,matched,bytes:Buffer.byteLength(snapshot)}));
